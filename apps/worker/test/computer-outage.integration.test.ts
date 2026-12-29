import { expect, test } from "bun:test";
import { Effect } from "effect";
import { COMPUTER_OUTAGE_NOTICE, TURN_FAILED_NOTICE } from "../src/worker";
import { databaseUrl, startStack, type Stack } from "./fixtures/stack";

const setup = async (stack: Stack) => {
  const db = stack.app.prisma;
  const bot = await Effect.runPromise(stack.app.createBot({ clientRequestId: crypto.randomUUID(), name: "Outage fixture" }));
  await stack.until(async () => (await db.bot.findUnique({ where: { id: bot.id } }))?.onboardingStatus === "completed", "onboarding");
  return {
    db, bot,
    send: (content: string) => Effect.runPromise(stack.app.sendMessage(bot.conversationId, { clientId: crypto.randomUUID(), content })),
    replies: async () => (await db.channelMessage.findMany({ where: { senderBotId: bot.id, sender: "agent" }, orderBy: { sequence: "asc" } })).map((message) => message.content),
  };
};

test.skipIf(!databaseUrl)("an outage costs a worker one recovery, and work and messages from it run once the computer is back", async () => {
  let workerTurns = 0;
  const stack = await startStack({
    streaming: true,
    async turn(input, call) {
      if (input.runtimeProfile === "subagent") {
        // The computer freezes in the middle of the task's first turn.
        if (++workerTurns === 1) return (stack.computerDown = true), { complete: false };
        await call("ReportTaskProgress", { key: "found", state: "complete", summary: "Flight found", evidence: ["search"], remaining: [] });
        return { events: [{ type: "item.completed", turnId: input.runId, item: { id: `final-${input.runId}`, type: "agentMessage", text: "Status: done\nFLIGHT_FOUND" } }] };
      }
      if (input.content.includes("Find a flight"))
        return void (await call("Task", { description: "Flight search", subagent_type: "executor", prompt: "Search flights." }));
      const reply = ["FLIGHT_FOUND", "Are you there"].find((marker) => input.content.includes(marker));
      await call("SendToUser", { type: "text", content: reply ?? "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send, replies } = await setup(stack);
    await send("Find a flight");
    const task = () => db.subagent.findFirstOrThrow({ where: { parentBotId: bot.id } });
    await stack.until(async () => stack.computerDown && (await task()).status === "waiting", "the cut-off task");
    await send("Are you there");
    const turnsBefore = stack.turns.length;
    // Long enough for the three recoveries that used to be spent one second apart.
    await Bun.sleep(9_000);
    expect(stack.turns.length).toBe(turnsBefore);
    expect(await task()).toMatchObject({ recoveryAttempts: 1 });
    stack.computerDown = false;
    await stack.until(async () => (await task()).status === "completed", "the resumed task");
    // The whole outage was one recovery, however long it lasted.
    expect(await task()).toMatchObject({ recoveriesScheduled: 1 });
    await stack.until(async () => (await replies()).includes("FLIGHT_FOUND") && (await replies()).includes("Are you there"), "both answers");
    expect((await replies()).filter((text) => text === "Are you there")).toHaveLength(1);
    expect(workerTurns).toBe(2);
    expect(stack.errors).toEqual([]);
  } finally {
    await stack.close();
  }
}, 120_000);

test.skipIf(!databaseUrl)("a task that has used all its recoveries is handed to its parent, not recovered again", async () => {
  let workerTurns = 0;
  let started = false;
  const stack = await startStack({
    streaming: true,
    async turn(input, call) {
      if (input.runtimeProfile === "subagent") {
        workerTurns++;
        // Twelve recoveries in all, spread out so that no three ran in a row.
        await stack.app.prisma.subagent.updateMany({ data: { recoveriesScheduled: 12, recoveryAttempts: 0 } });
        return { complete: false };
      }
      if (input.content.includes("Find a flight") && !started) {
        started = true;
        return void (await call("Task", { description: "Flight search", subagent_type: "executor", prompt: "Search flights." }));
      }
      await call("SendToUser", { type: "text", content: input.content.includes("need a decision") ? "The search keeps being interrupted." : "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send, replies } = await setup(stack);
    await send("Find a flight");
    const task = () => db.subagent.findFirstOrThrow({ where: { parentBotId: bot.id } });
    await stack.until(async () => ((await db.subagent.findFirst({ where: { parentBotId: bot.id } }))?.progress as { state?: string } | null)?.state === "blocked", "the blocked task");
    expect(await task()).toMatchObject({ status: "waiting", nextCheckAt: null, recoveriesScheduled: 12, progress: { state: "blocked", blockSource: "runtime" } });
    // Its parent hears of it and can tell the user.
    await stack.until(async () => (await replies()).includes("The search keeps being interrupted."), "the parent's answer");
    await Bun.sleep(3_000);
    expect(workerTurns).toBe(1);
    expect(await db.event.count({ where: { topic: "subagent.recovery_scheduled", entityId: (await task()).id } })).toBe(0);
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a turn cut off after it already answered the user is continued, not dropped or repeated", async () => {
  let cut = false;
  const stack = await startStack({
    streaming: true,
    async turn(input, call) {
      if (input.content.includes("Original pending request")) {
        expect(input.content).toContain("Book the table");
        return void (await call("SendToUser", { type: "text", content: "Booked.", end_turn: true }));
      }
      if (input.content.includes("Book the table") && !cut) {
        cut = true;
        await call("SendToUser", { type: "text", content: "On it." });
        return { complete: false };
      }
      await call("SendToUser", { type: "text", content: "Ready.", end_turn: true });
    },
  });
  try {
    const { send, replies } = await setup(stack);
    await send("Book the table");
    await stack.until(async () => (await replies()).includes("Booked."), "the continued turn");
    expect((await replies()).filter((text) => text !== "Ready.")).toEqual(["On it.", "Booked."]);
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a long outage is announced once per chat with a waiting message", async () => {
  const stack = await startStack({ async turn(_input, call) { await call("SendToUser", { type: "text", content: "Ready.", end_turn: true }); } });
  try {
    const { db, bot, send } = await setup(stack);
    await stack.until(async () => (await db.run.count({ where: { status: { in: ["queued", "running"] } } })) === 0, "idle");
    const worker = stack.worker!;
    const count = () => db.channelMessage.count({ where: { sender: "system", content: COMPUTER_OUTAGE_NOTICE, channel: { members: { some: { botId: bot.id } } } } });
    await worker.announceComputerOutage(1);
    expect(await count()).toBe(0);
    stack.computerDown = true;
    await Bun.sleep(2_100); // The last good health answer expires.
    await send("Hello?");
    await worker.announceComputerOutage(1);
    await worker.announceComputerOutage(1);
    expect(await count()).toBe(1);
    // Open chats hear of the notice through an event.
    const notice = await db.channelMessage.findFirstOrThrow({ where: { sender: "system", content: COMPUTER_OUTAGE_NOTICE, channel: { members: { some: { botId: bot.id } } } } });
    expect(await db.event.count({ where: { topic: "channel.message.updated", entityId: notice.id } })).toBe(1);
    // A second worker, or a later wave of the same freeze, adds nothing while the notice is the last word.
    await worker.announceComputerOutage(2);
    expect(await count()).toBe(1);
    stack.computerDown = false;
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a frozen computer that still answers its checks does not use up a message's retries", async () => {
  const stack = await startStack({ async turn(input, call) { await call("SendToUser", { type: "text", content: input.content.includes("Hello") ? "Hi." : "Ready.", end_turn: true }); } });
  try {
    const { db, bot, send, replies } = await setup(stack);
    await stack.until(async () => (await db.run.count({ where: { status: { in: ["queued", "running"] } } })) === 0, "idle");
    stack.computerFrozen = true;
    await send("Hello");
    const wake = () => db.inboxEvent.findFirstOrThrow({ where: { type: "user.message", payload: { path: ["content"], string_contains: "Hello" } }, include: { run: true } });
    // The turn's first request to the computer times out after 10 seconds.
    await stack.until(async () => (await db.event.count({ where: { topic: "inbox.claimed", entityId: (await wake()).id } })) > 0 && (await wake()).status === "pending", "the turn put back", 30_000);
    // It is offered again each time the computer answers its checks, and put back each time.
    // Being put back is counted, so a wake only this computer refuses does not wait for ever.
    const requeues = async () => Number(((await wake()).payload as { unsentRequeues?: number }).unsentRequeues ?? 0);
    await stack.until(async () => (await requeues()) >= 2 && (await wake()).status === "pending", "the turn put back twice", 90_000);
    expect(await wake()).toMatchObject({ status: "pending", attempts: 0, run: { status: "queued", error: null } });
    expect(await db.inboxEvent.count({ where: { type: "ack.redrive" } })).toBe(0);
    stack.computerFrozen = false;
    await stack.until(async () => (await replies()).includes("Hi."), "the answer");
    expect((await db.channelMessage.findMany({ where: { sender: "system", channel: { members: { some: { botId: bot.id } } } } })).map((message) => message.content)).toEqual([]);
    expect(stack.errors).toEqual([]);
  } finally {
    await stack.close();
  }
}, 240_000);

test.skipIf(!databaseUrl)("a turn that fails for good after it spoke says so in the chat, once", async () => {
  const stack = await startStack({
    async turn(input, call) {
      if (!input.content.includes("Book")) return void (await call("SendToUser", { type: "text", content: "Ready.", end_turn: true }));
      await call("SendToUser", { type: "text", content: "On it." });
      return { complete: false, events: [{ type: "turn.completed", turnId: input.runId, status: "failed", error: { message: "The model provider is unavailable" } }] };
    },
  });
  try {
    const { db, bot, send } = await setup(stack);
    const notices = () => db.channelMessage.findMany({ where: { sender: "system", content: TURN_FAILED_NOTICE, channel: { members: { some: { botId: bot.id } } } } });
    await send("Book the table");
    await stack.until(async () => (await notices()).length === 1, "the notice");
    await send("Book it again");
    await stack.until(async () => (await db.run.count({ where: { botId: bot.id, status: "failed" } })) === 2, "the second failure");
    // The first notice is no longer the last thing in the chat, so the second failure is announced too.
    await stack.until(async () => (await notices()).length === 2, "the second notice");
    expect((await notices())[0]!.metadata).toMatchObject({ type: "event", event: { type: "turn-interrupted", reason: "failed" } });
  } finally {
    await stack.close();
  }
}, 60_000);

test.skipIf(!databaseUrl)("a transcript copy that failed during an outage is made once the computer is back", async () => {
  const stack = await startStack({
    async turn(input, call) {
      // The computer goes down as the bot's last words are stored, so only their copy is left to do.
      if (input.content.includes("Wrap up")) stack.computerRestarting = true;
      await call("SendToUser", { type: "text", content: input.content.includes("Wrap up") ? "All wrapped up." : "Ready.", end_turn: true });
    },
  });
  try {
    const { db, bot, send, replies } = await setup(stack);
    const copied = (text: string) => JSON.stringify(stack.transcripts.get(bot.id) ?? null).includes(text);
    const copies = () => db.$queryRaw<Array<{ state: string }>>`SELECT state::text AS state FROM pgboss.job WHERE name = 'transcript-project' AND data->>'botId' = ${bot.id}`;
    await send("Wrap up");
    await stack.until(async () => (await replies()).includes("All wrapped up."), "the last words");
    // Stands in for an outage that outlasts the copy's retries, which take a few minutes.
    await stack.until(async () => {
      await db.$executeRaw`UPDATE pgboss.job SET retry_limit = 0 WHERE name = 'transcript-project' AND data->>'botId' = ${bot.id} AND state IN ('created', 'retry', 'active')`;
      const states = (await copies()).map((copy) => copy.state);
      return states.includes("failed") && states.every((state) => state === "failed" || state === "completed");
    }, "the copy to run out of retries");
    expect(copied("All wrapped up.")).toBeFalse();
    stack.computerRestarting = false;
    await stack.until(() => copied("All wrapped up."), "the copy after the outage", 30_000);
    expect(stack.errors).toEqual([]);
  } finally {
    await stack.close();
  }
}, 180_000);

test.skipIf(!databaseUrl)("a worker that restarts during an outage copies transcripts when it is back", async () => {
  const stack = await startStack({
    async turn(input, call) {
      if (input.content.includes("Wrap up")) stack.computerRestarting = true;
      await call("SendToUser", { type: "text", content: input.content.includes("Wrap up") ? "All wrapped up." : "Ready.", end_turn: true });
    },
  });
  try {
    const { bot, send, replies } = await setup(stack);
    const copied = (text: string) => JSON.stringify(stack.transcripts.get(bot.id) ?? null).includes(text);
    await send("Wrap up");
    await stack.until(async () => (await replies()).includes("All wrapped up."), "the last words");
    await stack.stopWorker();
    expect(copied("All wrapped up.")).toBeFalse();
    // A worker cannot finish starting while the computer is down, so the next one starts after.
    stack.computerRestarting = false;
    await stack.startWorker();
    await stack.until(() => copied("All wrapped up."), "the copy after the restart", 30_000);
  } finally {
    await stack.close();
  }
}, 180_000);
