// Per-turn learning through the real worker: a restart in the middle, a deletion made while a
// review was outstanding, a turn the reviewer keeps answering badly, and what a dream reads.
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl } from "./fixtures/stack";
import { nightAt, openJourney } from "./memory-journey-kit";

const add = (...facts: string[]) => JSON.stringify(facts.map((fact) => ({ action: "add", type: "behavior", fact })));
const activeFacts = async (j: Awaited<ReturnType<typeof openJourney>>, botId: string) =>
  (await j.db.memoryFact.findMany({ where: { writtenByBotId: botId, supersededAt: null }, orderBy: { sourceOrdinal: "asc" }, select: { fact: true } })).map((row) => row.fact);

test.skipIf(!databaseUrl)(
  "learning from a completed turn resumes after a restart, and a deletion made in between takes precedence",
  async () => {
    const j = await openJourney();
    try {
      const [bot] = await j.createBots("Restart learner");
      const { db } = j;
      const pending = async (runId: string) => (await db.run.findUniqueOrThrow({ where: { id: runId } })).memoryReviewPending;
      // The provider is down: the turn completes but its review cannot.
      await j.useProxy();
      j.outage.status = 503;
      let answer = "NONE";
      j.state.infer = (body) => (body.kind === "extraction" ? answer : "NONE");
      const lyon = await j.say(bot!, "I moved to Lyon last month, so plan around that.", async () => undefined, { wait: false });
      await Bun.sleep(1500);
      expect(j.outage.refused).toBeGreaterThan(0);
      expect(await pending(lyon.runId)).toBe(true);
      expect(await activeFacts(j, bot!.id)).toEqual([]);
      // Restart with the provider back.
      await j.stack.stopWorker();
      j.outage.status = 0;
      answer = add("The owner lives in Lyon.");
      await j.stack.startWorker();
      await j.stack.until(async () => !(await pending(lyon.runId)), "the outstanding review resuming after the restart", 120_000);
      expect(await activeFacts(j, bot!.id)).toEqual(["The owner lives in Lyon."]);
      const resumed = j.reviews.filter((review) => review.kind === "extraction").at(-1)!;
      expect(resumed.prompt).toContain("I moved to Lyon last month");

      // Again, with a deletion in the Memories panel while the review is outstanding.
      j.outage.status = 503;
      const cedar = await j.say(bot!, "My badge is cedar. I still live in Lyon, as you know.", async () => undefined, { wait: false });
      await Bun.sleep(1500);
      expect(await pending(cedar.runId)).toBe(true);
      await j.stack.stopWorker();
      const listed = await j.app.agentData.listBotMemories(bot!.id);
      const entry = (listed.memories as Array<{ id: string; content: string }>).find((memory) => memory.content.includes("Lyon"))!;
      await j.app.agentData.deleteBotMemories(bot!.id, entry.id);
      expect(await activeFacts(j, bot!.id)).toEqual([]);
      j.outage.status = 0;
      answer = add("The owner lives in Lyon.", "The owner's badge is cedar.");
      await j.stack.startWorker();
      await j.stack.until(async () => !(await pending(cedar.runId)), "the second outstanding review settling", 120_000);
      await Bun.sleep(1000);
      // A later deletion takes precedence over an interrupted review.
      expect((await activeFacts(j, bot!.id)).filter((fact) => fact.includes("Lyon"))).toEqual([]);
    } finally {
      await j.close();
    }
  },
  900_000
);

test.skipIf(!databaseUrl)(
  "a turn the reviewer keeps answering badly is tried at most three times, later turns keep learning, and the dream still reads it",
  async () => {
    const j = await openJourney();
    try {
      const [bot] = await j.createBots("Stuck learner");
      const { db } = j;
      const stuckPrompts = () => j.reviews.filter((review) => review.kind === "extraction" && review.prompt.includes("STUCKTOKEN")).length;
      j.state.infer = (body) => {
        if (body.kind === "dream") return "NONE";
        if (body.prompt.includes("STUCKTOKEN")) return "I could not decide what to keep.";
        const seen = [...new Set(body.prompt.match(/LEARN-\d/g) ?? [])];
        return seen.length ? add(...seen.map((token) => `The owner mentioned ${token}.`)) : "NONE";
      };
      const stuck = await j.say(bot!, "A long and confusing message STUCKTOKEN that the reviewer cannot handle.", async () => undefined, { wait: false });
      for (let n = 1; n <= 4; n++) await j.say(bot!, `Please note LEARN-${n} for later.`, async () => undefined, { wait: false });
      // Give the worker time, and a restart, to work through what is outstanding.
      const outstanding = () => db.run.count({ where: { botId: bot!.id, memoryReviewPending: true } });
      await j.stack.until(async () => (await outstanding()) === 0, "reviews settling", 60_000).catch(() => undefined);
      if (await outstanding()) {
        await j.stack.stopWorker();
        await j.stack.startWorker();
        await j.stack.until(async () => (await outstanding()) === 0, "reviews settling after a restart", 120_000).catch(() => undefined);
      }
      const facts = await activeFacts(j, bot!.id);
      // The bot stops retrying that turn,
      expect(stuckPrompts()).toBeLessThanOrEqual(3);
      expect((await db.run.findUniqueOrThrow({ where: { id: stuck.runId } })).memoryReviewPending).toBe(false);
      // so later turns keep learning.
      expect(facts.sort()).toEqual([1, 2, 3, 4].map((n) => `The owner mentioned LEARN-${n}.`));
      // An overnight review can still read it.
      const night = nightAt(2);
      await j.stack.worker!.agentData.reviewMemoryDreams(night);
      const dream = j.reviews.filter((review) => review.kind === "dream").map((review) => review.prompt).join("\n");
      expect(dream).toContain("STUCKTOKEN");
    } finally {
      await j.close();
    }
  },
  900_000
);

test.skipIf(!databaseUrl)(
  "a dream reads visible direct exchanges, not group chats, reactions or routine runs",
  async () => {
    const j = await openJourney();
    try {
      const [bot] = await j.createBots("Dream reader");
      const { db, app } = j;
      await j.say(bot!, "Direct message DMTOKEN about the launch.", async () => undefined, { reply: "Direct reply DMREPLY." });
      const group = await Effect.runPromise(app.createGroup({ name: "Dream room", botIds: [bot!.id] }));
      const groupKey = "GROUPTOKEN";
      j.on(groupKey, async () => undefined, "Group reply GROUPREPLY.");
      await Effect.runPromise(app.sendChannelMessage(group.id, { content: `Group message ${groupKey} about the launch.`, clientId: crypto.randomUUID() }));
      await j.ran(groupKey, 1, "the group turn");
      const reply = await db.channelMessage.findFirstOrThrow({ where: { content: "Direct reply DMREPLY." } });
      await Effect.runPromise(app.reactToMessage(reply.id, { emoji: "👍", clientId: crypto.randomUUID(), timeZone: "UTC" } as never));
      await Bun.sleep(1500);
      // A routine the owner set up runs in the direct chat.
      const routineKey = "ROUTINETOKEN";
      j.on(routineKey, async () => undefined, "Routine reply ROUTINEREPLY.");
      const made = await j.say(bot!, "Please set up my morning digest.", (call) => call("UpdateRoutine", { action: "create", name: "Morning digest", prompt: `${routineKey} Summarise the launch status.`, schedule: "0 8 * * *" }), { reply: "Your digest is set up." });
      expect(String(made.result)).not.toStartWith("THROW");
      const routine = await db.routine.findFirstOrThrow({ where: { botId: bot!.id, deletedAt: null } });
      await Effect.runPromise(app.runRoutineNow(routine.id, crypto.randomUUID()));
      await j.ran(routineKey, 1, "the routine run");
      await j.stack.until(async () => (await db.run.count({ where: { botId: bot!.id, OR: [{ status: { in: ["queued", "running"] } }, { memoryReviewPending: true }] } })) === 0, "everything settled", 240_000);
      const night = nightAt(2);
      for (let scan = 0; scan < 3; scan++) await j.stack.worker!.agentData.reviewMemoryDreams(night);
      const dreams = j.reviews.filter((review) => review.kind === "dream").map((review) => review.prompt);
      expect(dreams).toHaveLength(1);
      expect(dreams[0]).toContain("DMTOKEN");
      expect(dreams[0]).toContain("Direct reply DMREPLY.");
      expect(dreams[0]).not.toContain("GROUPTOKEN");
      expect(dreams[0]).not.toContain("GROUPREPLY");
      expect(dreams[0]).not.toContain("👍");
      expect(dreams[0]).toContain("Please set up my morning digest.");
      expect(dreams[0]).not.toContain("ROUTINETOKEN");
      expect(dreams[0]).not.toContain("ROUTINEREPLY");
      const job = await db.memoryDream.findFirstOrThrow({ where: { botId: bot!.id } });
      expect(job).toMatchObject({ status: "completed", turns: 2 });
    } finally {
      await j.close();
    }
  },
  900_000
);
