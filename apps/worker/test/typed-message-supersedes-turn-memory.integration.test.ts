// A typed message that arrives while the bot is still answering an earlier one supersedes
// that turn. The superseded turn never completes, so it is never reviewed for memory on its
// own; the turn that answers both must be reviewed with both messages, by the per-turn
// learner and by the overnight dream. Otherwise a fact in the first message is never learned.
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { createPrismaClient } from "@openteam/db";
import { earlierTypedMessagesAnswered } from "@openteam/messaging";
import { databaseUrl, startStack } from "./fixtures/stack";

test.skipIf(!databaseUrl)(
  "only unfinished typed turns this turn took over supply earlier text, oldest first",
  async () => {
    const db = createPrismaClient(databaseUrl!);
    const bot = await db.bot.create({
      data: { name: "Answered messages", status: "active", defaultDirectory: "/tmp/answered-messages", conversation: { create: {} } },
      include: { conversation: true },
    });
    const conversationId = bot.conversation!.id;
    const channels = await Promise.all(
      ["dm", "other"].map((name) =>
        db.channel.create({
          data: {
            kind: name === "dm" ? "bot_dm" : "group",
            name: `Answered ${name}`,
            ...(name === "dm" ? { directKey: `bot:${bot.id}` } : {}),
            members: { create: { botId: bot.id, ordinal: 0 } },
          },
        })
      )
    );
    const [dm, other] = channels.map((channel) => channel.id) as [string, string];
    try {
      /** A turn and, unless `visible` is false, the chat message the owner typed for it. */
      const turn = async (
        text: string,
        status: "completed" | "cancelled" | "interrupted" | "failed",
        options: {
          takesOver?: { interruptedRunId?: string; replayedRunIds?: string[] };
          type?: string;
          channelId?: string;
          suppressed?: boolean;
          visible?: boolean;
        } = {}
      ) => {
        const clientId = crypto.randomUUID();
        const channelId = options.channelId ?? dm;
        const run = await db.run.create({
          data: {
            botId: bot.id, conversationId, channelId, userMessageId: crypto.randomUUID(), origin: "user", status,
            memoryLearningSuppressed: !!options.suppressed,
          },
        });
        await db.inboxEvent.create({
          data: {
            botId: bot.id, conversationId, runId: run.id, idempotencyKey: `answered:${clientId}`,
            type: options.type ?? "user.message", status: status === "completed" ? "completed" : "failed",
            payload: { clientId, channelId, content: `[internal prompt] ${text}`, ...options.takesOver },
          },
        });
        if (options.visible !== false)
          await db.channelMessage.create({ data: { channelId, sender: "user", content: text, clientId } });
        return run.id;
      };
      // A chain of supersessions, oldest first: each typed message cut off the turn before it.
      const beforeChain = await turn("a finished routine check", "cancelled", { type: "runtime.reconcile" });
      const first = await turn("first typed", "interrupted", { takesOver: { interruptedRunId: beforeChain } });
      const second = await turn("second typed", "cancelled", { takesOver: { interruptedRunId: first } });
      // Turns that must supply nothing, although this turn names them.
      const finished = await turn("answered and reviewed on its own", "completed");
      const behindSuppressed = await turn("typed before a memory request", "cancelled");
      const suppressed = await turn("forget what I said", "cancelled", {
        suppressed: true,
        takesOver: { interruptedRunId: behindSuppressed },
      });
      const card = await turn("an option a bot wrote on a card", "cancelled", { type: "widget.response" });
      const deleted = await turn("typed, then deleted from the chat", "failed", { visible: false });
      const elsewhere = await turn("typed in another conversation", "failed", { channelId: other });
      // An unfinished typed turn nothing links to this one supplies nothing either.
      await turn("stopped by the owner earlier", "cancelled");
      const replayed = await turn("typed during an outage", "failed");
      const own = await turn("the message this turn was started by", "completed", {
        takesOver: {
          interruptedRunId: second,
          replayedRunIds: [replayed, finished, suppressed, card, deleted, elsewhere, crypto.randomUUID()],
        },
      });

      const earlier = await earlierTypedMessagesAnswered(db, bot.id, own);
      expect(earlier.messages.map((message) => message.content)).toEqual([
        "first typed",
        "second typed",
        "typed during an outage",
      ]);
      // A turn that took over nothing has no earlier text, and a turn nobody typed has none.
      expect((await earlierTypedMessagesAnswered(db, bot.id, finished)).messages).toEqual([]);
      expect((await earlierTypedMessagesAnswered(db, bot.id, card)).messages).toEqual([]);
    } finally {
      await db.bot.deleteMany({ where: { id: bot.id } });
      await db.channel.deleteMany({ where: { id: { in: [dm, other] } } });
      await db.$disconnect();
    }
  },
  120_000
);

test.skipIf(!databaseUrl)(
  "a typed message superseded by a newer one is learned with the turn that answers both",
  async () => {
    const first = "My sister Priya moved to Lisbon in March. FACT-A-551";
    const second = "Also remind me what we planned for Friday. ASK-B-220";
    const reply = "Noted about Priya, and Friday is the budget review. REPLY-B-907";
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held: string[] = [];
    const prompts: Array<{ kind: string; prompt: string }> = [];
    const stack = await startStack({
      streaming: true,
      infer(body) {
        prompts.push(body);
        return "NONE";
      },
      async turn(input, call) {
        if (input.content.includes("FACT-A-551")) {
          // Still answering when the second message arrives, then cut off by it.
          held.push(input.runId);
          await gate;
          return {
            complete: false,
            events: [{ type: "turn.completed", turnId: input.runId, status: "interrupted" }],
          };
        }
        await call("SendToUser", {
          type: "text",
          content: input.content.includes("ASK-B-220") ? reply : "Ready.",
        });
      },
    });
    try {
      const { app } = stack;
      const db = app.prisma;
      const bot = await Effect.runPromise(
        app.createBot({ clientRequestId: crypto.randomUUID(), name: "Superseded learning" })
      );
      await stack.until(
        async () =>
          !!(await db.bot.count({ where: { id: bot.id, status: "active", onboardingStatus: "completed" } })),
        "onboarding",
        240_000
      );
      const send = (content: string) =>
        Effect.runPromise(
          app.sendMessage(bot.conversationId, { content, clientId: crypto.randomUUID(), timeZone: "UTC" })
        ) as Promise<{ run: { id: string } }>;

      const earlier = await send(first);
      await stack.until(() => held.includes(earlier.run.id), "the first turn to be running", 240_000);
      const later = await send(second);
      release();
      expect(later.run.id).not.toBe(earlier.run.id);
      await stack.until(
        async () =>
          !!(await db.run.count({
            where: { id: later.run.id, status: "completed", memoryReviewPending: false, memoryDreamPending: true },
          })),
        "the second turn to be reviewed and queued for a dream",
        240_000
      );

      // The first turn was superseded: it never completed and is not reviewed on its own.
      const superseded = await db.run.findUniqueOrThrow({
        where: { id: earlier.run.id },
        select: { status: true, memoryReviewPending: true, memoryDreamPending: true },
      });
      expect(superseded).toEqual({ status: "cancelled", memoryReviewPending: false, memoryDreamPending: false });
      const wake = await db.inboxEvent.findFirstOrThrow({ where: { runId: later.run.id }, select: { payload: true } });
      expect((wake.payload as { interruptedRunId?: string }).interruptedRunId).toBe(earlier.run.id);

      // Per-turn learner: one review, of the turn that answered, with both typed messages
      // oldest first as the user's side and nothing the owner did not type.
      const extractions = prompts.filter((entry) => entry.kind === "extraction").map((entry) => entry.prompt);
      expect(extractions).toHaveLength(1);
      const latest = extractions[0]!.slice(extractions[0]!.indexOf("Latest exchange:"));
      expect(latest).toContain(`${first}\n${second}`);
      expect(latest).toContain(reply);
      expect(extractions[0]).not.toContain("SAND_HIDDEN_PROMPT");
      expect(extractions[0]).not.toContain("system_reminder");

      // Overnight dream: the exchange it reads for that turn carries both messages too.
      if (!stack.worker) throw new Error("Expected a running worker");
      await db.userTimeZoneSettings.upsert({
        where: { id: "global" },
        create: { id: "global", detected: "UTC" },
        update: { detected: "UTC", override: null },
      });
      const night = new Date(Date.now() + 2 * 86_400_000);
      night.setUTCHours(3, 0, 0, 0);
      await stack.worker.agentData.reviewMemoryDreams(night);
      const dreams = prompts.filter((entry) => entry.kind === "dream").map((entry) => entry.prompt);
      expect(dreams).toHaveLength(1);
      const exchanges = JSON.parse(dreams[0]!.slice(dreams[0]!.indexOf("Direct exchanges: ") + 18)) as Array<{
        user: string;
        assistant: string;
      }>;
      expect(exchanges).toHaveLength(1);
      expect(exchanges[0]).toMatchObject({ user: `${first}\n${second}`, assistant: reply });
    } finally {
      release();
      await stack.close();
    }
  },
  900_000
);

for (const forget of [false, true]) test.skipIf(!databaseUrl)(
  forget
    ? "deleting a fact before replay keeps its failed input out of extraction and dreams"
    : "a typed message whose turn failed before delivery is learned with the turn that replays it",
  async () => {
    const first = "My dentist is Dr. Okafor on Elm Street. FACT-C-318";
    const second = "Please book me a cleaning for next week. ASK-D-642";
    // Even a reply that quotes the old message must not reintroduce it into learning.
    const reply = `You said "${first}" I will check availability. REPLY-D-175`;
    const prompts: Array<{ kind: string; prompt: string }> = [];
    const replayed: string[] = [];
    const stack = await startStack({
      streaming: true,
      infer(body) {
        prompts.push(body);
        return body.kind === "dream" && body.prompt.includes(first)
          ? JSON.stringify([{ action: "add", type: "behavior", fact: first }])
          : "NONE";
      },
      async turn(input, call) {
        const answers = input.content.includes("ASK-D-642");
        if (answers) replayed.push(JSON.stringify(input.prependMessages ?? []));
        await call("SendToUser", { type: "text", content: answers ? reply : "Ready." });
      },
    });
    try {
      const { app } = stack;
      const db = app.prisma;
      const bot = await Effect.runPromise(
        app.createBot({ clientRequestId: crypto.randomUUID(), name: "Replayed learning" })
      );
      await stack.until(
        async () =>
          !!(await db.bot.count({ where: { id: bot.id, status: "active", onboardingStatus: "completed" } })),
        "onboarding",
        240_000
      );
      const send = (content: string) =>
        Effect.runPromise(
          app.sendMessage(bot.conversationId, { content, clientId: crypto.randomUUID(), timeZone: "UTC" })
        ) as Promise<{ run: { id: string } }>;

      // With no worker running, the first message's turn ends failed before the model ever
      // received it, as after an outage.
      await stack.stopWorker();
      const saved = forget ? await app.agentData.writeMemory(bot.id, {
        scope: "agent", tier: "profile", path: "/bot/rules", fact: first,
      }) : null;
      const earlier = await send(first);
      const failedAt = new Date();
      await db.inboxEvent.updateMany({
        where: { runId: earlier.run.id },
        data: { status: "failed", completedAt: failedAt, error: { code: "runtime_interrupted" } },
      });
      await db.run.update({
        where: { id: earlier.run.id },
        data: { status: "failed", completedAt: failedAt, error: { code: "runtime_interrupted" } },
      });
      if (saved) expect((await app.agentData.deleteBotMemories(bot.id, saved.logicalId)).total).toBe(0);
      const later = await send(second);
      await stack.startWorker();
      await stack.until(
        async () =>
          !!(await db.run.count({
            where: { id: later.run.id, status: "completed", memoryReviewPending: false, memoryDreamPending: true },
          })),
        "the second turn to be reviewed and queued for a dream",
        240_000
      );

      // The second turn carried the first message to the model, and says so on its wake.
      expect(replayed).toHaveLength(1);
      expect(replayed[0]).toContain("FACT-C-318");
      const wake = await db.inboxEvent.findFirstOrThrow({ where: { runId: later.run.id }, select: { payload: true } });
      expect((wake.payload as { replayedRunIds?: string[] }).replayedRunIds).toEqual([earlier.run.id]);

      const extractions = prompts.filter((entry) => entry.kind === "extraction").map((entry) => entry.prompt);
      expect(extractions).toHaveLength(1);
      const latest = extractions[0]!.slice(extractions[0]!.indexOf("Latest exchange:"));
      expect(latest).toContain(second);
      expect(latest.includes(first)).toBe(!forget);
      expect(latest.includes(reply)).toBe(!forget);
      expect(extractions[0]).not.toContain("SAND_HIDDEN_PROMPT");
      expect(extractions[0]).not.toContain("Earlier user input whose delivery was interrupted");
      if (forget) {
        if (!stack.worker) throw new Error("Expected a running worker");
        const night = new Date(Date.now() + 2 * 86_400_000);
        night.setUTCHours(3, 0, 0, 0);
        await stack.worker.agentData.reviewMemoryDreams(night);
        const dreams = prompts.filter(entry => entry.kind === "dream");
        expect(dreams).toHaveLength(1);
        expect(dreams[0]!.prompt).toContain(second);
        expect(dreams[0]!.prompt).not.toContain(first);
        expect((await app.agentData.listBotMemories(bot.id)).total).toBe(0);
      }
    } finally {
      await stack.close();
    }
  },
  900_000
);

test.skipIf(!databaseUrl)(
  "an automatic reply after delivery failed learns the owner's visible message once in both passes",
  async () => {
    const text = "My rehearsal is on Tuesdays. REHEARSAL-403";
    const answer = "I noted your Tuesday rehearsal. ANSWER-567";
    const prompts: { kind: string; prompt: string }[] = [];
    const stack = await startStack({
      streaming: true,
      infer(input) {
        prompts.push(input);
        return "NONE";
      },
      async turn(input, call) {
        if (input.content.includes("REHEARSAL-403")) {
          return { complete: false, events: [{ type: "turn.completed", turnId: input.runId, status: "failed" }] };
        }
        await call("SendToUser", {
          type: "text",
          content: input.content.includes("Your previous turn left the user") ? answer : "Ready.",
        });
      },
    });
    try {
      const { app } = stack;
      const db = app.prisma;
      const bot = await Effect.runPromise(
        app.createBot({ clientRequestId: crypto.randomUUID(), name: "Recovered learning" })
      );
      await stack.until(async () => !!(await db.bot.count({
        where: { id: bot.id, status: "active", onboardingStatus: "completed" },
      })), "onboarding");
      await Effect.runPromise(app.sendMessage(bot.conversationId, {
        content: text, clientId: crypto.randomUUID(), timeZone: "UTC",
      }));
      await stack.until(async () => !!(await db.inboxEvent.count({
        where: {
          botId: bot.id, type: "ack.redrive", status: "completed",
          run: { status: "completed", memoryReviewPending: false },
        },
      })), "the replacement reply");
      const byKind = (kind: string) => prompts.filter((p) => p.kind === kind).map((p) => p.prompt);
      expect(byKind("extraction")).toHaveLength(1);
      const night = new Date(Date.now() + 2 * 86400000);
      night.setUTCHours(3, 0, 0, 0);
      if (!stack.worker) throw new Error("Expected a running worker");
      await stack.worker.agentData.reviewMemoryDreams(night);
      expect(byKind("dream")).toHaveLength(1);
      for (const prompt of [...byKind("extraction"), ...byKind("dream")]) {
        expect(prompt.split(text)).toHaveLength(2);
        expect(prompt).toContain(answer);
        expect(prompt).not.toContain("Your previous turn left the user");
      }
    } finally {
      await stack.close();
    }
  },
  120_000
);
