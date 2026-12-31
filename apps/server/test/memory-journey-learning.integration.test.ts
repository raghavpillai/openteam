// Per-turn learning and the overnight review: giving up after three unusable answers, which
// reviewer replies are applied, and corrections and deletions winning over a review in progress.
import { expect } from "bun:test";
import { dbIt, type Harness, type SeededBot } from "./harness";
import { exchange, kit, lines, quiet, reviewer } from "./memory-journey-kit";

const at = (iso: string) => new Date(iso);
const add = (fact: string, type = "behavior") => JSON.stringify([{ action: "add", type, fact }]);
const active = async (h: Harness, bot: SeededBot) =>
  (await h.db.memoryFact.findMany({ where: { writtenByBotId: bot.id, supersededAt: null }, orderBy: { sourceOrdinal: "asc" }, select: { fact: true } })).map((row) => row.fact);
async function utc(h: Harness) {
  const { db } = h;
  const previous = await db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
  h.onClose(async () => {
    await db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
    if (previous) await db.userTimeZoneSettings.create({ data: previous as never });
  });
  await db.userTimeZoneSettings.upsert({ where: { id: "global" }, create: { id: "global", detected: "UTC" }, update: { detected: "UTC", override: null } });
}

dbIt(
  "after three unusable answers the bot stops retrying that turn, later turns keep learning, and a dream can still read it",
  async (h) => {
    await utc(h);
    const { db } = h;
    const bot = await h.bot("Give-up bot");
    kit(h, [bot]);
    const stuck = await exchange(h, bot, "The stubborn message about the XRAY-PLAN that the model answers badly.", { foreground: true, completedAt: at("2032-09-01T10:00:00Z"), reply: "Noted the plan." });
    const later = await exchange(h, bot, "My name is Ian and I always want metric units.", { foreground: true, completedAt: at("2032-09-01T10:05:00Z"), reply: "Hello Ian." });
    const stuckCalls: string[] = [];
    const dreamPrompts: string[] = [];
    const memory = reviewer(h, ({ prompt, kind }) => {
      if (kind === "dream") {
        dreamPrompts.push(prompt);
        return add("The owner has an XRAY-PLAN.");
      }
      if (prompt.includes("XRAY-PLAN")) {
        stuckCalls.push(prompt);
        return "No changes are needed, I think.";
      }
      return add("The owner's name is Ian.");
    });
    const review = (turn: { runId: string; content: string }) =>
      quiet(() => memory.recordTurnMemory(bot.id, { runId: turn.runId, requirePendingRun: true, user: turn.content, assistant: "ok" }));
    const pendingOf = async (runId: string) => (await db.run.findUniqueOrThrow({ where: { id: runId } })).memoryReviewPending;
    // The same turn is offered again and again, as a worker would after each failure.
    for (let round = 0; round < 3; round++) await review(stuck);
    expect(stuckCalls.length).toBe(3);
    // The bot stops retrying that turn.
    expect(await pendingOf(stuck.runId)).toBe(false);
    for (let round = 0; round < 3; round++) await review(stuck);
    expect(stuckCalls.length).toBe(3);
    // Later turns keep learning.
    await review(later);
    expect(await active(h, bot)).toEqual(["The owner's name is Ian."]);
    expect(await pendingOf(later.runId)).toBe(false);
    // An overnight review can still read the turn the bot gave up on.
    await quiet(() => memory.reviewMemoryDreams(at("2032-09-02T03:00:00Z")));
    expect(dreamPrompts).toHaveLength(1);
    expect(dreamPrompts[0]).toContain("XRAY-PLAN");
    expect(await active(h, bot)).toContain("The owner has an XRAY-PLAN.");
  },
  300_000
);

dbIt(
  "an unusable reviewer reply saves nothing; only NONE or one valid array is applied, and a batch is all or nothing",
  async (h) => {
    const bot = await h.bot("Reply bot");
    kit(h, [bot]);
    const turn = { user: "I always want metric units and my name is Ian.", assistant: "Noted." };
    const replies: Record<string, string> = {
      prose: "The user's name is Ian, which is worth saving.",
      "an object": JSON.stringify({ action: "add", type: "behavior", fact: "Object fact." }),
      "an array inside prose": `Here is the plan:\n${add("Prose-wrapped fact.")}`,
      "text after a code fence": "```json\n" + add("Fenced fact with trailer.") + "\n```\nDone.",
      "one valid and one invalid change": JSON.stringify([{ action: "add", type: "behavior", fact: "Valid part." }, { action: "add", type: "user_profile", fact: "Shared part." }]),
      "the shared profile": add("Shared only.", "user_profile"),
      "a legacy shared type": add("Legacy shared only.", "shared_profile"),
      "seventeen changes": JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ action: "add", type: "behavior", fact: `Bulk fact ${i}.` }))),
      "an unknown id": JSON.stringify([{ action: "replace", id: crypto.randomUUID(), fact: "Replaced a hidden record." }]),
    };
    const saved: Record<string, string[]> = {};
    for (const [name, reply] of Object.entries(replies)) {
      await quiet(() => reviewer(h, () => reply).recordTurnMemory(bot.id, turn));
      const facts = await active(h, bot);
      if (facts.length) saved[name] = facts;
      await h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } });
    }
    expect(saved).toEqual({});
    // The accepted shapes.
    for (const reply of ["NONE", "none", "[]", " "]) {
      expect([reply, await quiet(() => reviewer(h, () => reply).recordTurnMemory(bot.id, turn))]).toEqual([reply, true]);
      expect(await active(h, bot)).toEqual([]);
    }
    await reviewer(h, () => "```json\n" + add("The owner's name is Ian.") + "\n```").recordTurnMemory(bot.id, turn);
    await reviewer(h, () => JSON.stringify([{ action: "add", type: "behavior", fact: "Use metric units." }, { action: "add", type: "workstream", path: "/bot/workstream/Green Finch", fact: "Green Finch uses metric paper sizes." }])).recordTurnMemory(bot.id, turn);
    expect(await active(h, bot)).toEqual(["The owner's name is Ian.", "Use metric units.", "Green Finch uses metric paper sizes."]);
    const rows = await h.db.memoryFact.findMany({ where: { writtenByBotId: bot.id }, select: { scope: true, path: true, origin: true }, orderBy: { sourceOrdinal: "asc" } });
    // Unless told otherwise, a bot saves what it learns to its own memory.
    expect(rows.every((row) => row.scope === "agent")).toBe(true);
    expect(rows.map((row) => row.path).slice(1)).toEqual(["/bot/rules", "/bot/workstream/green-finch"]);
  },
  300_000
);

dbIt(
  "a later correction or deletion takes precedence over a review of an earlier turn that was interrupted",
  async (h) => {
    const { db, store } = h;
    const bot = await h.bot("Precedence bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner lives in Berlin." })).toStartWith("Remembered");
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner's badge is cedar." })).toStartWith("Remembered");
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner's car is a Volvo." })).toStartWith("Remembered");
    // Three turns complete; their reviews have not run yet (the worker stopped).
    const moved = await exchange(h, bot, "I moved to Lyon last month.", { foreground: true, reply: "Noted." });
    const badge = await exchange(h, bot, "My badge is cedar, as you know.", { foreground: true, reply: "Yes." });
    const car = await exchange(h, bot, "My car is a Volvo, as you know.", { foreground: true, reply: "Yes." });
    // Then the owner corrects one fact, has the bot forget another, and deletes the third in the app.
    const berlin = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: "The owner lives in Berlin." } });
    expect(await call("UpdateMemory", { action: "replace", type: "behavior", id: berlin.id, fact: "The owner lives in Paris." })).toStartWith("Corrected");
    const paris = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: "The owner lives in Paris." } });
    expect(await call("UpdateMemory", { action: "forget", type: "behavior", fact: "The owner's badge is cedar." })).toStartWith("Forgot");
    const listed = await store.listBotMemories(bot.id);
    await store.deleteBotMemories(bot.id, (listed.memories as Array<{ id: string; content: string }>).find((entry) => entry.content.includes("Volvo"))!.id);
    expect(await active(h, bot)).toEqual(["The owner lives in Paris."]);
    // The interrupted reviews resume and answer from the old exchanges.
    const answers: Record<string, string> = {
      "moved to Lyon": JSON.stringify([{ action: "replace", id: paris.id, fact: "The owner lives in Lyon." }]),
      "badge is cedar": add("The owner's badge is cedar."),
      "car is a Volvo": add("The owner's car is a Volvo."),
    };
    const memory = reviewer(h, ({ prompt }) => Object.entries(answers).find(([key]) => prompt.includes(key))?.[1] ?? "NONE");
    for (const turn of [moved, badge, car])
      await quiet(() => memory.recordTurnMemory(bot.id, { runId: turn.runId, requirePendingRun: true, user: turn.content, assistant: "ok" }));
    expect(await active(h, bot)).toEqual(["The owner lives in Paris."]);
    // Variants that add instead of replace: the old value, and a new value from the old evidence.
    const again = await exchange(h, bot, "I moved to Lyon last month, remember.", { foreground: true, reply: "Noted." });
    const berlinAgain = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: "The owner lives in Paris." } });
    expect(await call("UpdateMemory", { action: "replace", type: "behavior", id: berlinAgain.id, fact: "The owner lives in Madrid." })).toStartWith("Corrected");
    for (const reply of [add("The owner lives in Paris."), add("The owner lives in Berlin."), add("The owner lives in Lyon.")])
      await quiet(() => reviewer(h, () => reply).recordTurnMemory(bot.id, { runId: again.runId, requirePendingRun: true, user: again.content, assistant: "ok" }));
    expect(await active(h, bot)).toEqual(["The owner lives in Madrid."]);
    expect(lines(await call("RecallMemory", { query: "owner lives" }))).toHaveLength(1);
  },
  300_000
);

dbIt(
  "neither automatic pass re-adds text a correction retired, in the same or another file, whatever its case or spacing",
  async (h) => {
    await utc(h);
    const { db } = h;
    const bot = await h.bot("Retired bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "Launch is Tuesday." })).toStartWith("Remembered");
    const old = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: "Launch is Tuesday." } });
    expect(await call("UpdateMemory", { action: "replace", type: "behavior", id: old.id, fact: "Launch is Wednesday." })).toStartWith("Corrected");
    const attempts: Array<[string, string]> = [
      ["same text", add("Launch is Tuesday.")],
      ["other case and spacing", add("launch  IS tuesday.")],
      ["as a rule", add("Launch is Tuesday.", "behavior")],
      ["in a project file", JSON.stringify([{ action: "add", type: "workstream", path: "/bot/workstream/launch", fact: "Launch is Tuesday." }])],
    ];
    const returned: string[] = [];
    // Per-turn learner, on turns after the correction.
    for (const [name, reply] of attempts) {
      await quiet(() => reviewer(h, () => reply).recordTurnMemory(bot.id, { user: "We had said the launch is Tuesday at first, remember?", assistant: "Yes, it is Wednesday now." }));
      if ((await active(h, bot)).some((fact) => /tuesday/i.test(fact))) returned.push(`per-turn ${name}`);
      await db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id, supersededAt: null, fact: { contains: "uesday", mode: "insensitive" } } });
    }
    // Dream, on an exchange after the correction. The owner's turn above is over.
    await db.run.updateMany({ where: { botId: bot.id, status: "running" }, data: { status: "completed", completedAt: at("2032-10-01T00:00:00Z") } });
    let night = at("2032-10-02T03:00:00Z");
    for (const [name, reply] of attempts) {
      await exchange(h, bot, "We had said the launch is Tuesday at first, remember?", { completedAt: new Date(night.getTime() - 3600000), reply: "Yes, it is Wednesday now." });
      let dreamed = 0;
      await quiet(() => reviewer(h, ({ kind }) => (kind === "dream" ? (dreamed++, reply) : "NONE")).reviewMemoryDreams(night));
      if (!dreamed) returned.push(`dream ${name} did not run`);
      if ((await active(h, bot)).some((fact) => /tuesday/i.test(fact))) returned.push(`dream ${name}`);
      await db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id, supersededAt: null, fact: { contains: "uesday", mode: "insensitive" } } });
      night = new Date(night.getTime() + 86400000);
    }
    expect(returned).toEqual([]);
    expect(await active(h, bot)).toEqual(["Launch is Wednesday."]);
  },
  300_000
);

dbIt(
  "a reviewer reply that is not NONE or one JSON array is refused, including a tagged line",
  async (h) => {
    const bot = await h.bot("Tagged bot");
    kit(h, [bot]);
    const turn = { user: "Please plan the quarterly review for the team.", assistant: "Done." };
    const saved: Record<string, string[]> = {};
    for (const reply of ["profile: The owner lives in Lyon.", "log: Planned the quarterly review.", "profile: NONE", "profile: nothing new to save.", "log: no changes needed", "- profile: N/A", "note: nothing"]) {
      await quiet(() => reviewer(h, () => reply).recordTurnMemory(bot.id, turn));
      const facts = await active(h, bot);
      if (facts.length) saved[reply] = facts;
      await h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } });
    }
    // The overnight pass, given the same kind of reply.
    await utc(h);
    let night = at("2032-11-02T03:00:00Z");
    for (const reply of ["profile: The owner lives in Lyon.", "log: no changes needed"]) {
      await exchange(h, bot, "Please plan the quarterly review for the team.", { completedAt: new Date(night.getTime() - 3600000), reply: "Done." });
      await quiet(() => reviewer(h, ({ kind }) => (kind === "dream" ? reply : "NONE")).reviewMemoryDreams(night));
      const facts = await active(h, bot);
      if (facts.length) saved[`dream ${reply}`] = facts;
      await h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } });
      night = new Date(night.getTime() + 86400000);
    }
    expect(saved).toEqual({});
  },
  300_000
);

dbIt(
  "a per-turn reply cannot retire a saved fact with a tagged remove line",
  async (h) => {
    const bot = await h.bot("Remove line bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner lives in Berlin." })).toStartWith("Remembered");
    await quiet(() => reviewer(h, () => "remove: The owner lives in Berlin.").recordTurnMemory(bot.id, { user: "Please plan the quarterly review for the team.", assistant: "Done." }));
    // The reply forms are NONE or one JSON array, and a JSON plan cannot delete (the parser
    // rejects "forget" and "delete" actions), so the fact stays.
    expect(await active(h, bot)).toEqual(["The owner lives in Berlin."]);
    expect(lines(await call("RecallMemory", { query: "Berlin" }))).toHaveLength(1);
  },
  300_000
);
