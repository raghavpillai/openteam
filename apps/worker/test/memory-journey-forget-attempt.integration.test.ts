// A turn that uses the memory tool to forget a fact or change shared memory is excluded from
// both automatic passes, so the bot cannot immediately relearn a removed value or create a
// private copy (docs/usage/memory.md). The scripted reviewer saves a fact only when the
// exchange it is shown mentions it.
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl, startStack } from "./fixtures/stack";
import { idOf, nightAt, openJourney, promptOf } from "./memory-journey-kit";

test.skipIf(!databaseUrl)(
  "the turn in which the owner asks to forget something is not a source for relearning it",
  async () => {
    const j = await openJourney();
    const problems: string[] = [];
    try {
      const [bot] = await j.createBots("Forget attempts");
      const { db, app } = j;
      const values = ["vegetarian", "LOCKER-4471", "Saffron Street", "GROUPCOLOR-88"];
      const shown: string[] = [];
      // Only the exchanges count as evidence, not the list of records the reviewer is shown.
      const exchanges = (body: { kind: string; prompt: string }) => {
        const marks = body.kind === "dream" ? ["Direct exchanges:"] : ["Earlier exchange (not yet reviewed):", "Latest exchange:"];
        const starts = marks.map((mark) => body.prompt.indexOf(mark)).filter((index) => index >= 0);
        return starts.length ? body.prompt.slice(Math.min(...starts)) : "";
      };
      j.state.infer = (body) => {
        const evidence = exchanges(body);
        const found = values.filter((value) => evidence.includes(value));
        if (!found.length) return "NONE";
        shown.push(`${body.kind}: ${evidence.replace(/\s+/g, " ").slice(0, 400)}`);
        return JSON.stringify(found.map((value) => ({ action: "add", type: "behavior", fact: `The owner mentioned ${value}.` })));
      };
      const active = async () => (await db.memoryFact.findMany({ where: { writtenByBotId: bot!.id, supersededAt: null }, select: { fact: true, scope: true } })).map((row) => `${row.scope}: ${row.fact}`);
      const expectGone = async (label: string, value: string) => {
        const facts = await active();
        if (facts.some((fact) => fact.includes(value))) problems.push(`${label}: ${JSON.stringify(facts.filter((fact) => fact.includes(value)))} (reviewer was shown: ${shown.join(" | ") || "nothing"})`);
      };
      const night = async (days: number) => {
        for (let scan = 0; scan < 2; scan++) await j.stack.worker!.agentData.reviewMemoryDreams(nightAt(days));
      };

      // 1. A fact is saved by the tool and forgotten by the tool: the forgetting turn is excluded.
      const saved = await j.say(bot!, "Remember my locker code.", (call) => call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner's locker code is LOCKER-4471." }));
      expect(saved.result).toStartWith("Remembered");
      const forgot = await j.say(bot!, "Forget my locker code LOCKER-4471.", (call) => call("UpdateMemory", { action: "forget", type: "behavior", fact: "The owner's locker code is LOCKER-4471." }));
      expect(forgot.result).toStartWith("Forgot");
      await night(2);
      await expectGone("forgotten with a matching fact", "LOCKER-4471");

      // 2. The owner asks to forget something the bot never saved under that wording.
      const missing = await j.say(bot!, "Forget that I am vegetarian.", async (call) => [
        await call("UpdateMemory", { action: "forget", type: "behavior", fact: "The owner is vegetarian." }),
        await call("UpdateMemory", { action: "forget", type: "user_profile", fact: "The owner is vegetarian." }),
      ]);
      expect(missing.result.every((entry) => entry.startsWith("Not saved"))).toBe(true);
      await night(3);
      await expectGone("forget request that matched nothing", "vegetarian");

      // 3. A correction through the tool: the old value in the owner's message is not relearned.
      const address = await j.say(bot!, "Remember my address.", (call) => call("UpdateMemory", { action: "write", type: "user_profile", fact: "The owner lives on Saffron Street." }));
      expect(address.result).toStartWith("Remembered");
      const row = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot!.id, fact: "The owner lives on Saffron Street." } });
      const moved = await j.say(bot!, "I no longer live on Saffron Street. I moved to Birch Lane.", (call) => call("UpdateMemory", { action: "replace", type: "user_profile", id: row.id, fact: "The owner lives on Birch Lane." }));
      expect(moved.result).toStartWith("Corrected");
      await night(4);
      await expectGone("shared fact corrected by the tool", "Saffron Street");

      // 4. Another bot can look up and remove the shared record in the owner’s first group round.
      const secret = await j.say(bot!, "Remember this for all bots.", (call) => call("UpdateMemory", { action: "write", type: "user_profile", fact: "The owner's favorite color is GROUPCOLOR-88." }));
      expect(secret.result).toStartWith("Remembered");
      const [reader] = await j.createBots("Room reader");
      const group = await Effect.runPromise(app.createGroup({ name: "Forget attempt room", botIds: [reader!.id] }));
      const key = "ROOMFORGET";
      const sharedFact = "The owner's favorite color is GROUPCOLOR-88.";
      j.on(key, async (call) => {
        const lookup = await call("RecallMemory", { query: "favorite color", path: "/me/profile" });
        const id = idOf(lookup, sharedFact);
        const history = await call("RecallMemory", { action: "open", path: "/me/profile", includeHistory: true });
        const dreams = await call("ReadAgentActivity", { kind: "dream" });
        const write = await call("UpdateMemory", { action: "write", type: "user_profile", fact: "Unrequested shared write." });
        const forget = await call("UpdateMemory", { action: "forget", type: "user_profile", id, fact: sharedFact });
        return { lookup, history, dreams, write, forget };
      }, "I removed the color.");
      await Effect.runPromise(app.sendChannelMessage(group.id, { content: `Forget my favorite color. ${key}`, clientId: crypto.randomUUID() }));
      await j.ran(key, 1, "the group turn");
      const groupTurn = j.inputsOf(key)[0]!;
      await j.settled(groupTurn.runId, "group turn settled");
      expect(promptOf(groupTurn)).toContain("The owner started this group turn");
      expect(promptOf(groupTurn)).not.toContain(sharedFact);
      expect(j.resultOf(key, reader!.id)).toMatchObject({
        lookup: expect.stringContaining(sharedFact),
        history: expect.stringContaining("unavailable in this turn"),
        dreams: expect.stringContaining("private chat only"),
        write: expect.stringContaining("Not saved"),
        forget: expect.stringContaining("Forgot from shared user memory"),
      });
      expect(await db.memoryFact.count({ where: { fact: sharedFact } })).toBe(0);
      expect(await app.agentData.ownerGroupTurn(reader!.id, groupTurn.runId)).toBe(false);
      expect(await app.agentData.recallMemory(reader!.id,
        { action: "open", path: "/me/profile" }, group.id, "group", groupTurn.runId
      )).toContain("unavailable in this turn");
      await j.stack.until(async () => !!(await db.channelMessage.count({
        where: { sourceRunId: groupTurn.runId, channelId: group.id, content: "I removed the color." },
      })), "owner-requested forget publishes the group reply");
      expect(await db.run.findUniqueOrThrow({ where: { id: groupTurn.runId } })).toMatchObject({
        memoryLearningSuppressed: true, memoryReviewPending: false, memoryDreamPending: false,
      });
      const facts = await active();
      if (facts.some((fact) => fact.startsWith("agent:") && fact.includes("GROUPCOLOR-88"))) problems.push(`shared forget in a group became a private copy: ${JSON.stringify(facts.filter((fact) => fact.includes("GROUPCOLOR-88")))}`);
      expect(problems).toEqual([]);
    } finally {
      await j.close();
    }
  },
  900_000
);

test.skipIf(!databaseUrl)("invalid forget and profile edits stay out of extraction and dreams", async () => {
  const j = await openJourney();
  try {
    const [writer, reader] = await j.createBots("Writer", "Reader");
    const attempts = [
      { action: "forget", type: "user_profile", path: "/profile" },
      { action: "forget", type: "workstream" },
      { action: "replace", type: "user_profile" },
      { action: "replace", type: "user_profile", id: crypto.randomUUID() },
      { action: "replace", type: "user_profile", id: "invalid" },
      { action: "forget" },
    ];
    const markers = attempts.map((_, i) => `POPPY-7${i}`);
    const shown: string[] = [];
    j.state.infer = ({ kind, prompt }) => {
      const marker = markers.find(value => prompt.includes(value));
      if (!marker) return "NONE";
      shown.push(`${kind} ${marker}`);
      return JSON.stringify([{ action: "add", type: "user_profile", fact: `The owner's nickname is ${marker}.` }]);
    };
    const ids = [];
    for (const [i, args] of attempts.entries()) {
      const turn = await j.say(writer!, `Please remove my old nickname ${markers[i]}.`, call =>
        call("UpdateMemory", { ...args, fact: `The owner's nickname is ${markers[i]}.` }));
      expect(turn.result).toStartWith("THROW");
      ids.push(turn.runId);
    }
    const rows = await j.db.run.findMany({ where: { id: { in: ids } },
      select: { memoryLearningSuppressed: true, memoryReviewPending: true, memoryDreamPending: true } });
    await j.stack.worker!.agentData.reviewMemoryDreams(nightAt(2));
    expect(shown).toEqual([]);
    expect(rows).toEqual(attempts.map(() => ({
      memoryLearningSuppressed: true, memoryReviewPending: false, memoryDreamPending: false,
    })));
    expect(await j.app.agentData.recallMemory(reader!.id, { action: "open", path: "/me/profile" })).not.toContain("POPPY-7");
  } finally {
    await j.close();
  }
}, 120_000);

test.skipIf(!databaseUrl)("a locally rejected tool call suppresses review even with no server tool request", async () => {
  const marker = "MARBLE-971";
  const shown: string[] = [];
  const stack = await startStack({
    streaming: true,
    infer({ kind, prompt }) {
      if (prompt.includes(marker)) shown.push(kind);
      return "NONE";
    },
    async turn(input, call) {
      await call("SendToUser", { type: "text", content: "Acknowledged." });
      if (input.content.includes(marker)) return { events: [{ type: "memory.suppress", turnId: input.runId }] };
    },
  });
  try {
    const { app } = stack;
    const bot = await Effect.runPromise(app.createBot({ clientRequestId: crypto.randomUUID(), name: "Rejected call" }));
    await stack.until(async () => !!await app.prisma.bot.count({
      where: { id: bot.id, onboardingStatus: "completed" },
    }), "onboarding");
    const { run } = await Effect.runPromise(app.sendMessage(bot.conversationId, {
      content: `Forget my nickname ${marker}.`, clientId: crypto.randomUUID(), timeZone: "UTC",
    })) as { run: { id: string } };
    await stack.until(async () => !!await app.prisma.run.count({
      where: { id: run.id, status: "completed", inboxEvents: { some: { status: "completed" } } },
    }), "turn completion");
    expect(await app.prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      memoryLearningSuppressed: true, memoryReviewPending: false, memoryDreamPending: false,
    });
    await stack.worker!.agentData.reviewMemoryDreams(nightAt(2));
    expect(shown).toEqual([]);
  } finally {
    await stack.close();
  }
}, 120_000);
