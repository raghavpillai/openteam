// Nightly dreams: what a review reads, how it retries, what it may change, and what
// its log keeps.
import { expect } from "bun:test";
import { dbIt, type Harness, type SeededBot } from "./harness";
import { exchange, kit, lines, minute, quiet, reviewer } from "./memory-journey-kit";

const at = (iso: string) => new Date(iso);
const plus = (date: Date, minutes: number) => new Date(date.getTime() + minutes * minute);

async function utc(h: Harness) {
  const { db } = h;
  const previous = await db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
  h.onClose(async () => {
    await db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
    if (previous) await db.userTimeZoneSettings.create({ data: previous as never });
  });
  await db.userTimeZoneSettings.upsert({ where: { id: "global" }, create: { id: "global", detected: "UTC" }, update: { detected: "UTC", override: null } });
}
const tag = (n: number) => `[${String(n).padStart(2, "0")}]`;
const read = (prompt: string) => [...new Set([...prompt.matchAll(/Night exchange \[(\d\d)\]/g)].map((match) => Number(match[1])))];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const pending = (h: Harness, bot: SeededBot) => h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } });

dbIt(
  "a night of unusable answers releases what its last attempt read, a night of provider errors keeps the queue, and a working night reviews the rest and logs no chat text",
  async (h) => {
    await utc(h);
    const { db } = h;
    const bot = await h.bot("Night bot");
    const { typed } = kit(h, [bot]);
    const first = at("2032-05-09T08:00:00Z");
    for (let n = 1; n <= 30; n++) await exchange(h, bot, `Night exchange ${tag(n)}. The owner said the secret phrase PLUM-${n}.`, { completedAt: plus(first, n), reply: `Reply to ${tag(n)}.` });
    const calls: Array<{ at: string; read: number[] }> = [];
    let mode: "prose" | "error" | "work" = "prose";
    let clock = "";
    const memory = reviewer(h, ({ prompt, kind }) => {
      if (kind !== "dream") return "NONE";
      calls.push({ at: clock, read: read(prompt) });
      if (mode === "prose") return "I am not sure what to do with: Night exchange [01]. The owner said the secret phrase PLUM-1.";
      if (mode === "error") throw new Error("upstream provider timeout");
      return JSON.stringify([{ action: "add", type: "behavior", fact: "The owner decided to ship on Friday." }]);
    });
    const tick = async (night: string, offset: number) => {
      clock = `${night}+${offset}`;
      await quiet(() => memory.reviewMemoryDreams(plus(at(`${night}T02:00:00Z`), offset)).catch(() => undefined));
    };
    const attemptsAt = (night: string) => calls.filter((call) => call.at.startsWith(night)).map((call) => call.at.split("+")[1]);

    // Night one: the model's answer is unusable every time.
    for (const offset of [0, 1, 14, 15, 16, 29, 30, 31, 32, 45, 46, 47, 60, 120, 239]) await tick("2032-05-10", offset);
    const one = calls.filter((call) => call.at.startsWith("2032-05-10"));
    // A review reads up to 24 exchanges, oldest first, and each retry reads half as many.
    expect(one.map((call) => call.read)).toEqual([range(1, 24), range(1, 12), range(1, 6)]);
    // A failed review retries after 15 minutes, up to three attempts that night.
    const times = attemptsAt("2032-05-10").map(Number);
    expect(times[0]).toBe(0);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(15);
    expect(times[1]! - times[0]!).toBeLessThanOrEqual(16);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(15);
    expect(times[2]! - times[1]!).toBeLessThanOrEqual(16);
    // The exchanges the last attempt read are released without changes so newer ones are not held up.
    expect(await pending(h, bot)).toBe(24);
    expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);

    // Night two: a provider error. The exchanges stay queued for the next night.
    mode = "error";
    for (const offset of [0, 16, 32, 48, 64, 200]) await tick("2032-05-11", offset);
    const two = calls.filter((call) => call.at.startsWith("2032-05-11"));
    expect(two[0]!.read).toEqual(range(7, 30));
    // One attempt may call the provider more than once; count the attempts by their minute.
    expect([...new Set(two.map((call) => call.at))]).toEqual(["2032-05-11+0", "2032-05-11+16", "2032-05-11+32"]);
    expect(await pending(h, bot)).toBe(24);
    expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);

    // Night three: the reviewer works.
    mode = "work";
    for (const offset of [0, 16, 32]) await tick("2032-05-12", offset);
    const three = calls.filter((call) => call.at.startsWith("2032-05-12"));
    expect(three.map((call) => call.read)).toEqual([range(7, 30)]);
    expect(await pending(h, bot)).toBe(0);
    // Night four: no new exchanges, so no new review.
    for (const offset of [0, 16]) await tick("2032-05-13", offset);
    expect(calls.filter((call) => call.at.startsWith("2032-05-13"))).toEqual([]);

    // The fact carries its provenance, and the log has dates, outcomes and counts but no chat text.
    const call = await typed(bot);
    const found = await call("RecallMemory", { query: "ship Friday" });
    expect(lines(found)).toHaveLength(1);
    expect(found).toContain("saved by a dream");
    const dreams = await call("RecallMemory", { action: "dreams", limit: 10 });
    for (const date of ["2032-05-10", "2032-05-11", "2032-05-12"]) expect([date, dreams.includes(date)]).toEqual([date, true]);
    expect(dreams).not.toContain("2032-05-13");
    expect(dreams).not.toContain("PLUM");
    expect(dreams).not.toContain("Night exchange");
    expect(dreams).not.toContain("not sure what to do");
    const rows = await db.memoryDream.findMany({ where: { botId: bot.id }, orderBy: { localDay: "asc" } });
    expect(JSON.stringify(rows)).not.toContain("PLUM");
    expect(JSON.stringify(rows)).not.toContain("Night exchange");
    expect(rows.map((row) => [row.localDay, row.status, row.attempts])).toEqual([
      ["2032-05-10", "failed", 3],
      ["2032-05-11", "failed", 3],
      ["2032-05-12", "completed", 1],
    ]);
    expect(rows[2]).toMatchObject({ turns: 24, added: 1, corrected: 0, retired: 0 });
    // The successful night's line reports its counts.
    const line = dreams.split("\n").find((entry) => entry.includes("2032-05-12"))!;
    expect(line).toMatch(/24/);
    expect(line).toMatch(/completed/i);
  },
  900_000
);

dbIt(
  "a dream can add, correct and merge within a file; its changes are labeled; it cannot use an invalid destination or merge across files",
  async (h) => {
    await utc(h);
    const { db, store } = h;
    const bot = await h.bot("Dream changes");
    const { typed } = kit(h, [bot]);
    const stamp = { at: at("2032-06-01T08:00:00Z") };
    const keep = await store.writeMemory(bot.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "Start reports with dates.", ...stamp });
    const duplicate = await store.writeMemory(bot.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "Begin reports with dates.", ...stamp });
    const colour = await store.writeMemory(bot.id, { scope: "agent", tier: "log", path: "/bot/workstream/green-finch", fact: "Launch colour is jade.", ...stamp });
    await exchange(h, bot, "Green Finch launches at Alder Grove. We changed jade to amber.", { completedAt: at("2032-06-01T09:00:00Z"), reply: "Understood." });
    let reply = JSON.stringify([
      { action: "merge", id: duplicate.id, into: keep.id },
      { action: "replace", id: colour.id, fact: "Launch colour is amber." },
      { action: "add", type: "world", path: "/bot/place/Alder Grove", fact: "Alder Grove hosts the launch." },
    ]);
    const memory = reviewer(h, ({ kind }) => (kind === "dream" ? reply : "NONE"));
    await memory.reviewMemoryDreams(at("2032-06-02T03:00:00Z"));
    const job = await db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } });
    expect(job).toMatchObject({ status: "completed", turns: 1, added: 1, corrected: 1, retired: 1 });
    const call = await typed(bot);
    const file = lines(await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" }));
    expect(file).toHaveLength(1);
    expect(file[0]).toContain("Launch colour is amber.");
    expect(file[0]).toContain("saved by a dream");
    const place = lines(await call("RecallMemory", { action: "open", path: "/bot/place/alder-grove" }));
    expect(place).toHaveLength(1);
    expect(place[0]).toContain("saved by a dream");
    const rules = lines(await call("RecallMemory", { action: "open", path: "/bot/rules" }));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toContain("Start reports with dates.");
    expect(rules[0]).not.toContain("saved by a dream");
    const history = lines(await call("RecallMemory", { action: "list", includeHistory: true }));
    expect(history.find((line) => line.includes("jade")) ?? "").toMatch(/superseded/i);
    expect(history.find((line) => line.includes("Begin reports")) ?? "").toMatch(/superseded/i);
    // Listed facts include their paths and dream attribution.
    const listedFacts = (await store.listBotMemories(bot.id)).memories as Array<{ content: string; path?: string; origin?: string }>;
    expect(listedFacts.map((entry) => entry.content).sort()).toEqual(["Alder Grove hosts the launch.", "Launch colour is amber.", "Start reports with dates."]);
    expect(listedFacts.find((entry) => entry.content.includes("amber"))).toMatchObject({ path: "/bot/workstream/green-finch", origin: "dream" });
    expect(listedFacts.find((entry) => entry.content.includes("Alder"))).toMatchObject({ path: "/bot/place/alder-grove", origin: "dream" });
    expect(listedFacts.find((entry) => entry.content.includes("Start reports"))?.origin).not.toBe("dream");

    // The owner's turn above is over; the bot is idle again.
    await db.run.updateMany({ where: { botId: bot.id, status: "running" }, data: { status: "completed", completedAt: at("2032-06-02T04:00:00Z") } });
    // Later nights: plans with invalid destinations are refused as a whole.
    const refused: Record<string, unknown[]> = {
      "retired profile type": [{ action: "add", type: "profile", fact: "The owner likes amber." }],
      "legacy shared profile": [{ action: "add", type: "shared_profile", fact: "The owner likes amber." }],
      "a shared path": [{ action: "add", type: "world", path: "/me/profile", fact: "The owner likes amber." }],
      "merge across files": [{ action: "merge", id: keep.id, into: (await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: "Launch colour is amber." } })).id }],
      "one valid and one invalid change": [{ action: "add", type: "behavior", fact: "A valid new fact REFUSED-1." }, { action: "add", type: "user_profile", path: "/bot/rules", fact: "An invalid shared fact REFUSED-2." }],
    };
    let night = at("2032-06-03T03:00:00Z");
    const before = await db.memoryFact.findMany({ where: { writtenByBotId: bot.id }, select: { id: true, fact: true, supersededAt: true }, orderBy: { id: "asc" } });
    for (const [name, plan] of Object.entries(refused)) {
      await exchange(h, bot, `Another exchange for ${name}.`, { completedAt: plus(night, -600), reply: "Understood." });
      reply = JSON.stringify(plan);
      await quiet(() => memory.reviewMemoryDreams(night));
      const after = await db.memoryFact.findMany({ where: { writtenByBotId: bot.id }, select: { id: true, fact: true, supersededAt: true }, orderBy: { id: "asc" } });
      expect([name, after]).toEqual([name, before]);
      const latest = await db.memoryDream.findFirstOrThrow({ where: { botId: bot.id }, orderBy: { startedAt: "desc" } });
      expect([name, latest.status, latest.added]).toEqual([name, "failed", 0]);
      night = plus(night, 24 * 60);
    }
    expect(await db.memoryFact.count({ where: { scope: "user", writtenByBotId: bot.id } })).toBe(0);
  },
  300_000
);

dbIt(
  "a dream reads at most 100 active facts including shared profile facts but no peer-private records",
  async (h) => {
    await utc(h);
    const { store } = h;
    const bot = await h.bot("Reader bot"), other = await h.bot("Other bot");
    kit(h, [bot, other]);
    const ids: string[] = [];
    for (let n = 1; n <= 115; n++) {
      const row = await store.writeMemory(bot.id, { scope: "agent", tier: "log", path: `/bot/workstream/file-${n % 7}`, fact: `Own fact number ${n} OWNFACT.`, at: plus(at("2032-07-01T00:00:00Z"), n) });
      ids.push(row.id!);
    }
    await store.writeMemory(other.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "Other bot's private rule OTHERPRIVATE." });
    await store.writeMemory(other.id, { scope: "user", tier: "profile", path: "/me/profile", fact: "Shared fact saved by the other bot OTHERSHARED." });
    await exchange(h, bot, "Tell me about file three.", { completedAt: at("2032-07-02T09:00:00Z"), reply: "Here it is." });
    let prompt = "";
    const memory = reviewer(h, (input) => {
      if (input.kind === "dream") prompt = input.prompt;
      return "NONE";
    });
    await memory.reviewMemoryDreams(at("2032-07-03T03:00:00Z"));
    expect(prompt).toContain("Tell me about file three.");
    expect(prompt).toContain("Here it is.");
    const shown = ids.filter((id) => prompt.includes(id)).length;
    const texts = new Set([...prompt.matchAll(/Own fact number (\d+) OWNFACT/g)].map((match) => match[1])).size;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThanOrEqual(100);
    expect(texts).toBeLessThanOrEqual(100);
    expect(prompt).not.toContain("OTHERPRIVATE");
    expect(prompt).toContain("OTHERSHARED");
    expect(prompt).toContain('"peer":true');
    expect(shown).toBeLessThanOrEqual(99);
  },
  900_000
);

dbIt(
  "exchanges are released only when the answer was unusable on all three attempts; a night that also had provider errors keeps them queued",
  async (h) => {
    await utc(h);
    const bot = await h.bot("Mixed night bot");
    kit(h, [bot]);
    const first = at("2032-08-09T08:00:00Z");
    for (let n = 1; n <= 30; n++) await exchange(h, bot, `Night exchange ${tag(n)}.`, { completedAt: plus(first, n), reply: "Understood." });
    const sizes: number[] = [];
    let answer: "error" | "prose" = "error";
    const memory = reviewer(h, ({ prompt, kind }) => {
      if (kind !== "dream") return "NONE";
      sizes.push(read(prompt).length);
      if (answer === "error") throw new Error("upstream provider timeout");
      return "I could not decide.";
    });
    for (const offset of [0, 16, 32, 48]) {
      answer = offset < 32 ? "error" : "prose";
      await quiet(() => memory.reviewMemoryDreams(plus(at("2032-08-10T02:00:00Z"), offset)).catch(() => undefined));
    }
    expect([...new Set(sizes)]).toEqual([24, 12, 6]);
    // Only an unusable answer on all three attempts releases the exchanges it read; after a
    // timeout or provider error they stay queued for the next night.
    expect(await pending(h, bot)).toBe(30);
  },
  900_000
);

dbIt("a long project history cannot crowd the shared profile and rules out of a dream", async (h) => {
  await utc(h);
  const bot = await h.bot("Chronicle writer");
  kit(h, [bot]);
  const start = at("2032-07-01T00:00:00Z");
  const original = await h.store.writeMemory(bot.id, {
    scope: "user", tier: "profile", path: "/me/profile", at: start,
    fact: "The owner prefers compact reports.",
  });
  const rule = await h.store.writeMemory(bot.id, {
    scope: "agent", tier: "profile", path: "/bot/rules", at: start,
    fact: "Show decisions first.",
  });
  for (let n = 1; n <= 510; n++) {
    await h.store.writeMemory(bot.id, {
      scope: "agent", tier: "log", path: "/bot/workstream/chronicle", at: plus(start, n),
      fact: `Chronicle review notes, session number ${n}.`,
    });
  }
  await exchange(h, bot, "Chronicle review notes for this session. I now prefer detailed reports. Show risks first.", {
    completedAt: plus(start, 600), reply: "Understood.",
  });
  let shown: { id: string }[] = [];
  const review = reviewer(h, ({ prompt }) => {
    shown = JSON.parse(prompt.split("\n")[0]!.slice("Active records: ".length));
    return JSON.stringify([
      { action: "replace", id: original.id, fact: "The owner prefers detailed reports." },
      { action: "replace", id: rule.id, fact: "Show risks first." },
    ]);
  });
  await review.reviewMemoryDreams(at("2032-07-02T03:00:00Z"));
  expect(shown).toHaveLength(100);
  expect(new Set(shown.map((row) => row.id)).size).toBe(100);
  expect(shown.some((row) => row.id === original.id)).toBe(true);
  expect(shown.some((row) => row.id === rule.id)).toBe(true);
  expect(await h.db.memoryDream.findFirst({ where: { botId: bot.id } })).toMatchObject({
    status: "completed", corrected: 2,
  });
}, 60000);

dbIt("three nights of lost workers release only the exact final batch, even when the queue changes", async (h) => {
  await utc(h);
  const bot = await h.bot("Interrupted nights");
  kit(h, [bot]);
  const first = at("2032-06-10T03:00:00Z");
  const turns = [];
  for (let i = 0; i < 9; i++) {
    turns.push(await exchange(h, bot, "Interrupted batch " + i, { completedAt: plus(first, i - 110) }));
  }
  for (let day = 0; day < 3; day++) {
    const start = plus(first, day * 1440);
    const sizes: number[] = [];
    const stuck = reviewer(h, async ({ prompt }) => {
      sizes.push(JSON.parse(prompt.split("Direct exchanges: ")[1]!).length);
      if (sizes.length === 3 && day === 2) {
        // A delayed receipt sorts before all six turns the stalled worker saw.
        await exchange(h, bot, "Late receipt.", { completedAt: plus(first, -120) });
      }
      // Each worker outlives its attempt. The final sweep is outside the window.
      await stuck.reviewMemoryDreams(plus(start, sizes.length === 3 ? 190 : sizes.length * 16));
      return JSON.stringify([{ action: "add", type: "behavior", fact: "Late answer." }]);
    });
    await stuck.reviewMemoryDreams(start);
    expect(sizes).toEqual([9, 9, 6]);
    expect(await pending(h, bot)).toBe(day < 2 ? 9 : 4);
  }
  const remaining = await h.db.run.findMany({
    where: { botId: bot.id, memoryDreamPending: true }, orderBy: { completedAt: "asc" }, select: { id: true },
  });
  expect(remaining.slice(1).map(r => r.id)).toEqual(turns.slice(6).map(t => t.runId));
  expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  const log = await h.store.recallMemory(bot.id, { action: "dreams" });
  expect(log).not.toContain(turns[0]!.runId);
  expect(await h.db.memoryDream.count({ where: { botId: bot.id, claimedRunIds: { isEmpty: false } } })).toBe(0);
  expect(await h.db.memoryDream.count({ where: { botId: bot.id, status: "failed", attempts: 3 } })).toBe(3);
}, 30_000);
