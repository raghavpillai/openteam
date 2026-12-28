import { expect, test } from "bun:test";
import { Effect } from "effect";
import { turnRejectedNotice } from "../src/worker";
import { databaseUrl, startStack, type Stack, type Turn } from "./fixtures/stack";

const REASON = "fixture/text-only is configured without image input and cannot inspect screenshots. Choose an image-capable model in model settings, then retry.";
const refusal = (status = 400) => Response.json({ error: REASON }, { status });

const setup = async (stack: Stack) => {
  const db = stack.app.prisma;
  const bot = await Effect.runPromise(stack.app.createBot({ clientRequestId: crypto.randomUUID(), name: "Rejection fixture" }));
  await stack.until(async () => (await db.bot.findUnique({ where: { id: bot.id } }))?.onboardingStatus === "completed", "onboarding");
  return {
    db, bot,
    send: (content: string) => Effect.runPromise(stack.app.sendMessage(bot.conversationId, { clientId: crypto.randomUUID(), content })),
    replies: async () => (await db.channelMessage.findMany({ where: { senderBotId: bot.id, sender: "agent" }, orderBy: { sequence: "asc" } })).map((message) => message.content),
  };
};

test.skipIf(!databaseUrl)("a helper task the computer turns down fails with the reason and wakes its parent", async () => {
  const taskTurns: Turn[] = [];
  const stack = await startStack({
    streaming: true,
    refuse(input) {
      if (input.runtimeProfile !== "subagent") return;
      taskTurns.push(input);
      return refusal();
    },
    async turn(input, call) {
      if (input.content.includes("Check the page"))
        return void (await call("Task", { description: "Page check", subagent_type: "executor", prompt: "Open the page and look." }));
      // The parent is told why its task failed, and passes that on.
      const heard = input.content.includes("without image input");
      await call("SendToUser", { type: "text", content: heard ? "The helper needs an image-capable model." : "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send, replies } = await setup(stack);
    await send("Check the page");
    const task = () => db.subagent.findFirstOrThrow({ where: { parentBotId: bot.id } });
    await stack.until(async () => (await db.subagent.findFirst({ where: { parentBotId: bot.id } }))?.status === "failed", "the failed task");
    expect(await task()).toMatchObject({ status: "failed", recoveriesScheduled: 0, error: { code: "turn_rejected" } });
    expect((await task()).result).toContain(REASON);
    await stack.until(async () => (await replies()).includes("The helper needs an image-capable model."), "the parent's answer");
    // Not tried again: the same turn would get the same answer.
    await Bun.sleep(3_000);
    expect(taskTurns).toHaveLength(1);
    expect(await db.event.count({ where: { topic: "subagent.recovery_scheduled", entityId: (await task()).id } })).toBe(0);
    expect(stack.errors).toEqual([]);
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a main turn the computer turns down fails with the reason, and the chat says so", async () => {
  const refused: Turn[] = [];
  const stack = await startStack({
    refuse(input) {
      if (!input.content.includes("Book the table") && !refused.length) return;
      refused.push(input);
      return refusal();
    },
    async turn(_input, call) {
      await call("SendToUser", { type: "text", content: "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send } = await setup(stack);
    const notices = () => db.channelMessage.findMany({ where: { sender: "system", channel: { members: { some: { botId: bot.id } } } } });
    await send("Book the table");
    await stack.until(async () => (await notices()).length === 1, "the notice");
    expect((await notices())[0]).toMatchObject({
      content: turnRejectedNotice(REASON),
      metadata: { type: "event", event: { type: "turn-interrupted", reason: "rejected" } },
    });
    const run = await db.run.findUniqueOrThrow({ where: { id: refused[0]!.runId } });
    expect(run).toMatchObject({ status: "failed", error: { code: "turn_rejected" } });
    expect((run.error as { message: string }).message).toContain(REASON);
    // No nudge to reply and no retry follows: either would be turned down the same way.
    await Bun.sleep(3_000);
    expect(refused).toHaveLength(1);
    expect(await db.inboxEvent.count({ where: { botId: bot.id, status: { in: ["pending", "processing"] } } })).toBe(0);
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a wake nobody is waiting to resend is not sent again after it is turned down", async () => {
  const refused: Turn[] = [];
  const stack = await startStack({
    streaming: true,
    refuse(input) {
      // The helper's turn is turned down, and then the parent's turn about that failure too.
      if (input.runtimeProfile !== "subagent" && !refused.length) return;
      refused.push(input);
      return refusal();
    },
    async turn(input, call) {
      if (input.content.includes("Check the page"))
        return void (await call("Task", { description: "Page check", subagent_type: "executor", prompt: "Open the page and look." }));
      await call("SendToUser", { type: "text", content: "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send } = await setup(stack);
    const notices = () => db.channelMessage.findMany({ where: { sender: "system", channel: { members: { some: { botId: bot.id } } } } });
    await send("Check the page");
    // Said at once, not after the retries an outage would be given.
    await stack.until(async () => (await notices()).length === 1, "the notice", 15_000);
    expect((await notices())[0]!.content).toBe(turnRejectedNotice(REASON));
    await Bun.sleep(3_000);
    expect(refused.slice(0, 2).map((turn) => turn.runtimeProfile)).toEqual(["subagent", "agent"]);
    // The request's own later checks are separate wakes, each turned down once. None is sent twice.
    expect(new Set(refused.map((turn) => turn.runId)).size).toBe(refused.length);
    expect(await db.event.count({ where: { topic: "run.retry_queued", entityId: { in: refused.map((turn) => turn.runId) } } })).toBe(0);
    expect((await db.inboxEvent.findMany({ where: { botId: bot.id }, select: { attempts: true } })).every((wake) => wake.attempts <= 1)).toBeTrue();
    expect(await notices()).toHaveLength(1);
  } finally {
    await stack.close();
  }
}, 60_000);

// 429: busy. 500: the computer's own trouble starting the turn, such as a file it could not read.
test.skipIf(!databaseUrl).each([429, 500])("a turn the computer cannot take right now (%i) is still recovered", async (status) => {
  let attempts = 0;
  const stack = await startStack({
    streaming: true,
    refuse(input) {
      // Not unwilling: the first attempt is turned away and the next one is taken.
      if (input.runtimeProfile === "subagent" && ++attempts === 1) return refusal(status);
    },
    async turn(input, call) {
      if (input.runtimeProfile === "subagent") {
        await call("ReportTaskProgress", { key: "checked", state: "complete", summary: "Page checked", evidence: ["page"], remaining: [] });
        return { events: [{ type: "item.completed", turnId: input.runId, item: { id: `final-${input.runId}`, type: "agentMessage", text: "Status: done\nPAGE_CHECKED" } }] };
      }
      if (input.content.includes("Check the page"))
        return void (await call("Task", { description: "Page check", subagent_type: "executor", prompt: "Open the page and look." }));
      await call("SendToUser", { type: "text", content: input.content.includes("PAGE_CHECKED") ? "The page is fine." : "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send, replies } = await setup(stack);
    await send("Check the page");
    await stack.until(async () => (await db.subagent.findFirst({ where: { parentBotId: bot.id } }))?.status === "completed", "the recovered task");
    await stack.until(async () => (await replies()).includes("The page is fine."), "the parent's answer");
    expect(attempts).toBe(2);
    expect(stack.errors).toEqual([]);
  } finally {
    await stack.close();
  }
}, 120_000);
