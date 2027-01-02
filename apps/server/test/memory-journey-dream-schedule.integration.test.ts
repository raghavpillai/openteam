// When a nightly dream runs: the 2 to 6 AM window in the configured time zone, 30 minutes
// of inactivity, one review per local day, and the off switch.
import { expect } from "bun:test";
import { dbIt, type Harness, interceptTransactions, type SeededBot } from "./harness";
import { exchange, kit, minute, reviewer } from "./memory-journey-kit";

const at = (iso: string) => new Date(iso);

async function zone(h: Harness, settings: { detected?: string | null; override?: string | null } | null) {
  const { db } = h;
  const previous = await db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
  h.onClose(async () => {
    await db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
    if (previous) await db.userTimeZoneSettings.create({ data: previous as never });
  });
  await db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
  if (settings) await db.userTimeZoneSettings.create({ data: { id: "global", detected: settings.detected ?? null, override: settings.override ?? null } as never });
}
const counting = (h: Harness) => {
  const prompts: string[] = [];
  const memory = reviewer(h, ({ prompt, kind }) => {
    if (kind === "dream") prompts.push(prompt);
    return "NONE";
  });
  return { memory, prompts };
};
const jobs = (h: Harness, bot: SeededBot) => h.db.memoryDream.findMany({ where: { botId: bot.id }, orderBy: { startedAt: "asc" } });

dbIt(
  "the window is 2 to 6 AM, UTC when no time zone is configured",
  async (h) => {
    await zone(h, null);
    const bot = await h.bot("Window bot");
    kit(h, [bot]);
    await exchange(h, bot, "Window exchange one.", { completedAt: at("2032-01-14T12:00:00Z") });
    const { memory, prompts } = counting(h);
    for (const outside of ["2032-01-15T00:30:00Z", "2032-01-15T01:59:00Z", "2032-01-15T06:01:00Z", "2032-01-15T12:00:00Z", "2032-01-15T23:59:00Z"]) {
      await memory.reviewMemoryDreams(at(outside));
      expect([outside, prompts.length]).toEqual([outside, 0]);
    }
    await memory.reviewMemoryDreams(at("2032-01-16T02:00:00Z"));
    expect(prompts).toHaveLength(1);
    // The last minute of the window, on another night.
    await exchange(h, bot, "Window exchange two.", { completedAt: at("2032-01-16T12:00:00Z") });
    await memory.reviewMemoryDreams(at("2032-01-17T05:59:00Z"));
    expect(prompts).toHaveLength(2);
    expect((await jobs(h, bot)).map((job) => [job.localDay, job.status])).toEqual([["2032-01-16", "completed"], ["2032-01-17", "completed"]]);
  },
  120_000
);

dbIt(
  "the window follows the configured time zone, and one review per local day holds when the local night spans two UTC days",
  async (h) => {
    // Moscow is UTC+3 all year: 02:00-06:00 local is 23:00-03:00 UTC.
    await zone(h, { detected: "Asia/Tokyo", override: "Europe/Moscow" });
    const bot = await h.bot("Zone bot");
    kit(h, [bot]);
    await exchange(h, bot, "Zone exchange one.", { completedAt: at("2032-01-14T12:00:00Z") });
    const { memory, prompts } = counting(h);
    // 03:30 UTC is 06:30 in Moscow; 18:00 UTC is 03:00 in Tokyo (the detected zone, overridden).
    for (const outside of ["2032-01-14T22:59:00Z", "2032-01-15T03:30:00Z", "2032-01-14T18:00:00Z"]) {
      await memory.reviewMemoryDreams(at(outside));
      expect([outside, prompts.length]).toEqual([outside, 0]);
    }
    await memory.reviewMemoryDreams(at("2032-01-14T23:30:00Z")); // 02:30 on Jan 15 in Moscow
    expect(prompts).toHaveLength(1);
    expect((await jobs(h, bot)).map((job) => job.localDay)).toEqual(["2032-01-15"]);
    // New material, idle long enough, later the same local night (now Jan 15 in UTC too).
    await exchange(h, bot, "Zone exchange two.", { completedAt: at("2032-01-14T23:40:00Z") });
    await memory.reviewMemoryDreams(at("2032-01-15T02:30:00Z")); // 05:30 on Jan 15 in Moscow
    expect(prompts).toHaveLength(1);
    // The next local night.
    await memory.reviewMemoryDreams(at("2032-01-15T23:30:00Z"));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Zone exchange two.");
    expect((await jobs(h, bot)).map((job) => job.localDay)).toEqual(["2032-01-15", "2032-01-16"]);
    // Only the detected zone: Tokyo.
    await zone(h, { detected: "Asia/Tokyo" });
    await exchange(h, bot, "Zone exchange three.", { completedAt: at("2032-01-17T00:00:00Z") });
    await memory.reviewMemoryDreams(at("2032-01-17T23:30:00Z")); // 08:30 in Tokyo
    expect(prompts).toHaveLength(2);
    await memory.reviewMemoryDreams(at("2032-01-17T18:00:00Z")); // 03:00 on Jan 18 in Tokyo
    expect(prompts).toHaveLength(3);
  },
  120_000
);

async function idleCase(h: Harness, names: readonly string[], arrange: (bots: Record<string, SeededBot>, ago: (minutes: number) => Date) => Promise<void>) {
  await zone(h, { detected: "UTC" });
  const now = at("2032-02-10T03:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * minute);
  const bots: Record<string, SeededBot> = {};
  for (const name of names) bots[name] = await h.bot(name);
  kit(h, Object.values(bots));
  for (const name of names) await exchange(h, bots[name]!, `Idle exchange for ${name}.`, { completedAt: ago(name === "idle 29 minutes" ? 29 : name === "idle 30 minutes" ? 30 : 120) });
  await arrange(bots, ago);
  const { memory } = counting(h);
  // One scan reviews a couple of bots; repeat it so every ready bot gets its turn this minute.
  for (let scan = 0; scan < 8; scan++) await memory.reviewMemoryDreams(now);
  const dreamed: Record<string, boolean> = {};
  for (const name of names) dreamed[name] = (await h.db.memoryDream.count({ where: { botId: bots[name]!.id } })) > 0;
  return dreamed;
}

dbIt(
  "a bot dreams only after at least 30 minutes without an owner turn in its direct chat, and never while work is running or queued",
  async (h) => {
    const dreamed = await idleCase(h, ["idle 29 minutes", "idle 30 minutes", "a turn still running in the direct chat", "a queued owner message waiting"], async (bots, ago) => {
      await h.run(bots["a turn still running in the direct chat"]!, { status: "running", createdAt: ago(5), startedAt: ago(5) });
      await h.run(bots["a queued owner message waiting"]!, { status: "queued", createdAt: ago(2) });
    });
    expect(dreamed).toEqual({
      "idle 29 minutes": false,
      "idle 30 minutes": true,
      "a turn still running in the direct chat": false,
      "a queued owner message waiting": false,
    });
  },
  120_000
);

dbIt(
  "finished group turns, routines and peer messages do not count as activity, so a busy schedule cannot stop a bot from ever dreaming",
  async (h) => {
    const dreamed = await idleCase(h, ["a group turn 5 minutes ago", "a routine 5 minutes ago", "a peer bot's message 5 minutes ago"], async (bots, ago) => {
      const group = await h.channel({ kind: "group", name: "Idle room", members: { create: [{ botId: bots["a group turn 5 minutes ago"]!.id, ordinal: 0 }] } });
      await h.run(bots["a group turn 5 minutes ago"]!, { status: "completed", origin: "group", channelId: group.id, createdAt: ago(6), completedAt: ago(5) });
      await h.run(bots["a routine 5 minutes ago"]!, { status: "completed", origin: "routine", createdAt: ago(6), completedAt: ago(5) });
      await h.run(bots["a peer bot's message 5 minutes ago"]!, { status: "completed", origin: "agent", createdAt: ago(6), completedAt: ago(5) });
    });
    expect(dreamed).toEqual({
      "a group turn 5 minutes ago": true,
      "a routine 5 minutes ago": true,
      "a peer bot's message 5 minutes ago": true,
    });
  },
  120_000
);

dbIt(
  "no new exchanges means no new review, a no-change review is logged once, and the off switch stops dreams but not per-turn learning",
  async (h) => {
    await zone(h, { detected: "UTC" });
    const { db } = h;
    const bot = await h.bot("Quiet bot"), empty = await h.bot("Empty bot");
    kit(h, [bot, empty]);
    const { memory, prompts } = counting(h);
    const setting = process.env.OPENTEAM_MEMORY_DREAMING;
    try {
      // Off: nothing runs, however ready the bot is.
      await exchange(h, bot, "Quiet exchange one.", { completedAt: at("2032-03-01T12:00:00Z") });
      for (const off of ["false", "FALSE", "0", "off"]) {
        process.env.OPENTEAM_MEMORY_DREAMING = off;
        await memory.reviewMemoryDreams(at("2032-03-02T03:00:00Z"));
        expect([off, prompts.length, await db.memoryDream.count({ where: { botId: bot.id } })]).toEqual([off, 0, 0]);
      }
      // Ordinary per-turn learning still runs while dreams are off.
      const learner = reviewer(h, ({ kind }) => (kind === "dream" ? "NONE" : JSON.stringify([{ action: "add", type: "behavior", fact: "The owner prefers metric units." }])));
      expect(await learner.recordTurnMemory(bot.id, { user: "I always want metric units.", assistant: "Noted." })).toBe(true);
      expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id, fact: "The owner prefers metric units." } })).toBe(1);
      // On by default.
      delete process.env.OPENTEAM_MEMORY_DREAMING;
      await memory.reviewMemoryDreams(at("2032-03-02T03:00:00Z"));
      expect(prompts).toHaveLength(1);
      expect((await jobs(h, bot)).map((job) => [job.status, job.turns, job.added, job.corrected, job.retired])).toEqual([["completed", 1, 0, 0, 0]]);
      // Nothing new on the following nights: no call, no new log entry. The bot with no exchanges never gets one.
      for (const later of ["2032-03-02T03:20:00Z", "2032-03-03T03:00:00Z", "2032-03-04T03:00:00Z"]) await memory.reviewMemoryDreams(at(later));
      expect(prompts).toHaveLength(1);
      expect(await db.memoryDream.count({ where: { botId: bot.id } })).toBe(1);
      expect(await db.memoryDream.count({ where: { botId: empty.id } })).toBe(0);
    } finally {
      if (setting === undefined) delete process.env.OPENTEAM_MEMORY_DREAMING;
      else process.env.OPENTEAM_MEMORY_DREAMING = setting;
    }
  },
  120_000
);

dbIt("crossing the date line during a dream cannot dispatch the same turn twice", async (h) => {
  const bot = await h.bot("Traveler");
  kit(h, [bot]);
  const now = at("2032-01-15T13:00:00Z");
  await zone(h, { override: "Pacific/Honolulu" }); // 03:00 on Jan 15.
  await exchange(h, bot, "My preferred seat is on the aisle.", { completedAt: at("2032-01-15T11:00:00Z") });
  let calls = 0;
  const peer = reviewer(h, () => { calls++; return "NONE"; });
  const original = reviewer(h, async () => {
    calls++;
    // Same instant, 03:00 on Jan 16. The first claim is still live.
    await h.db.userTimeZoneSettings.update({ where: { id: "global" }, data: { override: "Pacific/Kiritimati" } });
    await peer.reviewMemoryDreams(now);
    return "NONE";
  });
  await original.reviewMemoryDreams(now);
  expect(calls).toBe(1);
  expect((await jobs(h, bot)).map(row => [row.localDay, row.status])).toEqual([["2032-01-15", "completed"]]);
  await exchange(h, bot, "My preferred ticket is flexible.", { completedAt: at("2032-01-15T13:02:00Z") });
  await peer.reviewMemoryDreams(at("2032-01-15T13:35:00Z"));
  expect(calls).toBe(2);
  expect((await jobs(h, bot)).map(row => row.localDay)).toEqual(["2032-01-15", "2032-01-16"]);
});

dbIt("a time zone change closing the window between two bots defers the second bot", async (h) => {
  await zone(h, { override: "UTC" });
  const bots = [await h.bot("First"), await h.bot("Second")];
  kit(h, bots);
  for (const bot of bots) await exchange(h, bot, "Remember the label " + bot.id, { completedAt: at("2032-01-15T01:00:00Z") });
  const prompts: string[] = [];
  const worker = reviewer(h, async ({ prompt }) => {
    prompts.push(prompt);
    await h.db.userTimeZoneSettings.update({ where: { id: "global" }, data: { override: "Asia/Tokyo" } });
    return "NONE";
  });
  await worker.reviewMemoryDreams(at("2032-01-15T03:00:00Z"));
  expect(prompts).toHaveLength(1);
  await worker.reviewMemoryDreams(at("2032-01-15T18:00:00Z"));
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toEqual(prompts[1]);
});

dbIt("changing the calendar date cannot bypass the 15-minute retry delay", async (h) => {
  const bot = await h.bot("Retry across dates");
  kit(h, [bot]);
  await zone(h, { override: "Pacific/Honolulu" });
  await exchange(h, bot, "My preferred team color is blue.", { completedAt: at("2032-01-15T11:00:00Z") });
  let calls = 0;
  const worker = reviewer(h, () => ++calls === 1 ? "malformed" : "NONE");
  await worker.reviewMemoryDreams(at("2032-01-15T13:00:00Z"));
  await h.db.userTimeZoneSettings.update({ where: { id: "global" }, data: { override: "Pacific/Kiritimati" } });
  await worker.reviewMemoryDreams(at("2032-01-15T13:14:59Z"));
  expect(calls).toBe(1);
  await worker.reviewMemoryDreams(at("2032-01-15T13:15:00Z"));
  expect(calls).toBe(2);
});

dbIt("two persistently broken claims cannot monopolize every overnight scan", async (h) => {
  await zone(h, { override: "UTC" });
  const bots: SeededBot[] = [];
  for (let i = 0; i < 5; i++) bots.push(await h.bot("Claim " + i));
  bots.sort((a, b) => a.id.localeCompare(b.id));
  kit(h, bots);
  for (const bot of bots) await exchange(h, bot, "Test claim for " + bot.id, { completedAt: at("2032-01-15T01:00:00Z") });
  const broken = new Set(bots.slice(0, 2).map(bot => bot.id));
  let faults = 0;
  const db = interceptTransactions(h.db, (tx, prop) => prop === "memoryDream" ? {
    ...tx.memoryDream,
    upsert: (args: { create: { botId: string } }) => {
      if (broken.has(args.create.botId)) { faults++; throw new Error("Injected claim failure"); }
      return tx.memoryDream.upsert(args);
    },
  } : undefined);
  const memory = reviewer({ ...h, db }, () => "NONE");
  const scan = (i: number) => memory.reviewMemoryDreams(new Date(at("2032-01-15T03:00:00Z").getTime() + i * minute));
  for (let i = 0; i < 5; i++) await scan(i);
  expect(faults).toBeGreaterThanOrEqual(2);
  const completed = () => h.db.memoryDream.count({ where: { botId: { in: bots.map(b => b.id) }, status: "completed" } });
  expect(await completed()).toBe(3);
  broken.clear();
  await scan(5);
  expect(await completed()).toBe(5);
});
