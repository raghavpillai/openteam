// Helpers for the memory journey tests: a real AppService and WakeWorker (fixtures/stack)
// with a scripted computer. Each owner message carries a token; the script registered for
// that token plays the bot's turn and its return value is handed back to the test.
import { Effect } from "effect";
import { startStack, type Turn } from "./fixtures/stack";

export type SafeCall = (tool: string, args: unknown) => Promise<string>;
export type Script = (call: SafeCall, input: Turn) => Promise<unknown>;
export type Review = { kind: string; prompt: string };

export const promptOf = (input: Turn) =>
  [input.instructions, input.userInfo ?? "", ...(input.prependMessages ?? []).map((message) => message.content)].join("\n");
export const lines = (text: string) => String(text).split("\n").filter((line) => line.startsWith("- "));
export const cursorOf = (text: string) => String(text).match(/Next cursor: (\S+)/)?.[1];
export const idOf = (text: string, needle: string) =>
  lines(text).find((entry) => entry.includes(needle))?.match(/\[id: ([0-9a-f-]{36})/)?.[1];

export async function openJourney() {
  const scripts = new Map<string, { script: Script; reply?: string }>();
  const results = new Map<string, unknown>();
  const turns: Turn[] = [];
  const matched: Array<{ token: string; input: Turn }> = [];
  const reviews: Review[] = [];
  const state = { infer: (_body: Review): string => "NONE", counter: 0 };
  const stack = await startStack({
    streaming: true,
    infer(body) {
      reviews.push(body);
      return state.infer(body);
    },
    async turn(input, call) {
      turns.push(input);
      const safe: SafeCall = (tool, args) =>
        call(tool, args).then(String, (error) => `THROW ${error instanceof Error ? error.message : String(error)}`);
      let reply: string | undefined = "Acknowledged.";
      let outcome: unknown;
      for (const [token, entry] of scripts) {
        if (!input.content.includes(token)) continue;
        try {
          outcome = await entry.script(safe, input);
        } catch (error) {
          outcome = `SCRIPT THROW ${error instanceof Error ? error.stack : String(error)}`;
        }
        results.set(`${token}:${input.botId}:${input.runtimeProfile ?? "agent"}`, outcome);
        results.set(`${token}:any:${input.runtimeProfile ?? "agent"}`, outcome);
        matched.push({ token, input });
        if (entry.reply !== undefined) reply = entry.reply;
      }
      if (input.runtimeProfile === "subagent")
        return {
          events: [
            { type: "item.completed", turnId: input.runId, item: { id: `final-${input.runId}`, type: "agentMessage", text: "Status: done\nSUBAGENT-FINISHED" } },
          ],
        };
      if (reply) await safe("SendToUser", { type: "text", content: reply });
    },
  });
  const { app } = stack;
  const db = app.prisma;
  await db.userTimeZoneSettings.upsert({
    where: { id: "global" },
    create: { id: "global", detected: "UTC" },
    update: { detected: "UTC", override: null },
  });
  // A stand-in for a provider outage: the worker talks to this proxy, which forwards everything
  // to the scripted computer except memory inference while `outage.status` is set.
  const outage = { status: 0, refused: 0 };
  let proxy: ReturnType<typeof Bun.serve> | undefined;
  const useProxy = async () => {
    const origin = process.env.OPENTEAM_COMPUTER_URL!;
    proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
        if (url.pathname === "/v1/infer" && outage.status) {
          outage.refused++;
          return Response.json({ error: "provider unavailable" }, { status: outage.status });
        }
        return fetch(origin + url.pathname + url.search, { method: request.method, headers: request.headers, body });
      },
    });
    await stack.stopWorker();
    process.env.OPENTEAM_COMPUTER_URL = proxy.url.origin;
    await stack.startWorker();
  };
  const close = async () => {
    try {
      await stack.close();
    } finally {
      proxy?.stop(true);
    }
  };
  const token = () => `[ref ${(++state.counter).toString().padStart(3, "0")}-${crypto.randomUUID().slice(0, 6)}]`;

  const createBots = async (...names: string[]) => {
    const create = (name: string) => Effect.runPromise(app.createBot({ name, clientRequestId: crypto.randomUUID() }));
    const bots: Awaited<ReturnType<typeof create>>[] = [];
    for (const name of names) bots.push(await create(name));
    await stack.until(
      async () =>
        (await db.bot.count({ where: { id: { in: bots.map((bot) => bot.id) }, status: "active", onboardingStatus: "completed" } })) === bots.length,
      "onboarding",
      240_000
    );
    return bots;
  };
  const settled = (runId: string, label = "turn settlement") =>
    stack.until(
      async () =>
        !!(await db.run.count({
          where: { id: runId, status: "completed", memoryReviewPending: false, inboxEvents: { some: { status: "completed" } } },
        })),
      label,
      240_000
    );
  /** The turn finished and its message was acknowledged; its memory review may still be outstanding. */
  const completed = (runId: string, label = "turn completion") =>
    stack.until(
      async () => !!(await db.run.count({ where: { id: runId, status: "completed", inboxEvents: { some: { status: "completed" } } } })),
      label,
      240_000
    );
  /** The owner types `content` in the bot's direct chat; `script` plays the bot's turn. */
  const say = async <T>(
    bot: { id: string; conversationId: string },
    content: string,
    script: (call: SafeCall, input: Turn) => Promise<T> = async () => undefined as T,
    options: { reply?: string; wait?: boolean } = {}
  ): Promise<{ result: T; runId: string; token: string }> => {
    const key = token();
    scripts.set(key, { script, reply: options.reply });
    const sent = (await Effect.runPromise(
      app.sendMessage(bot.conversationId, { content: `${content} ${key}`, clientId: crypto.randomUUID(), timeZone: "UTC" })
    )) as { run: { id: string } };
    if (options.wait !== false) await settled(sent.run.id);
    else await completed(sent.run.id);
    const result = results.get(`${key}:${bot.id}:agent`) as T;
    if (typeof result === "string" && result.startsWith("SCRIPT THROW")) throw new Error(result);
    return { result, runId: sent.run.id, token: key };
  };
  /** Registers a script for any turn whose content contains `key` (peer messages, subagents, group turns). */
  const on = (key: string, script: Script, reply = "") => scripts.set(key, { script, reply });
  const resultOf = (key: string, botId: string, profile = "agent") => results.get(`${key}:${botId}:${profile}`);
  /** Waits until a script registered with `on` has run for `key` at least `count` times. */
  const ran = (key: string, count = 1, label = `script ${key}`) =>
    stack.until(() => matched.filter((entry) => entry.token === key).length >= count, label, 240_000);
  const inputsOf = (key: string) => matched.filter((entry) => entry.token === key).map((entry) => entry.input);
  return { stack, app, db, turns, reviews, state, say, on, ran, inputsOf, resultOf, createBots, settled, completed, token, results, outage, useProxy, close };
}
export type Journey = Awaited<ReturnType<typeof openJourney>>;

/** A night inside the 2-6 AM window (UTC), `daysAhead` days from now. */
export const nightAt = (daysAhead = 2, hour = 3) => {
  const now = new Date(Date.now() + daysAhead * 86400000);
  now.setUTCHours(hour, 0, 0, 0);
  return now;
};
