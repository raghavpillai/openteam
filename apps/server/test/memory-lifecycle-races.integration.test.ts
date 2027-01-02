// Concurrent memory writers: racing saves, corrections, forgets and deletions by ID keep
// the storage invariants the rest of the code relies on.
import { expect } from "bun:test";
import { DurableStateService } from "../src/update-state";
import { dbIt, type Harness, type SeededBot } from "./harness";

const track = (h: Harness, bots: SeededBot[]) => {
  const ids = bots.map((bot) => bot.id);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { OR: [{ writtenByBotId: { in: ids } }, { namespace: { in: ids.flatMap((id) => [`agent:${id}`, `user:agent:${id}`]) } }] } }));
  h.onClose(() => h.db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } }));
};
const settle = async <T>(work: Promise<T>[]) =>
  (await Promise.allSettled(work)).map((result) => (result.status === "fulfilled" ? { ok: result.value } : { error: String((result.reason as Error)?.message ?? result.reason).slice(0, 160) }));
const file = { scope: "agent" as const, tier: "log" as const, path: "/bot/workstream/race" };
const me = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };

dbIt("concurrent saves of one sentence keep one row; concurrent distinct saves get distinct ordinals", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race A");
  track(h, [a]);
  const same = await settle(Array.from({ length: 12 }, (_, i) => store.writeMemory(a.id, { ...file, fact: i % 2 ? "RACE one  sentence." : "race ONE sentence." })));
  expect(same.filter((result) => "ok" in result && (result.ok as { saved: boolean }).saved).length).toBe(1);
  expect(same.filter((result) => "error" in result)).toEqual([]);
  expect(await db.memoryFact.count({ where: { namespace: `agent:${a.id}` } })).toBe(1);
  const distinct = await settle(Array.from({ length: 16 }, (_, i) => store.writeMemory(a.id, { ...file, fact: `RACE distinct ${i}.` })));
  expect(distinct.filter((result) => "error" in result)).toEqual([]);
  const ordinals = (await db.memoryFact.findMany({ where: { namespace: `agent:${a.id}` }, select: { sourceOrdinal: true } })).map((row) => row.sourceOrdinal).sort((x, y) => x - y);
  expect(ordinals).toEqual(Array.from({ length: 17 }, (_, i) => i));
}, 300_000);

dbIt("concurrent corrections of one fact leave exactly one live version and no orphaned history", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race B");
  track(h, [a]);
  for (let round = 0; round < 4; round += 1) {
    const base = await store.writeMemory(a.id, { ...file, fact: `RACE colour ${round} is red.` });
    const results = await settle(["blue", "green", "amber", "violet", "blue"].map((colour) => store.replaceMemory(a.id, { ...file, id: base.id!, fact: `RACE colour ${round} is ${colour}.` })));
    const rows = await db.memoryFact.findMany({ where: { namespace: `agent:${a.id}`, fact: { contains: `colour ${round} ` } }, select: { id: true, fact: true, supersededAt: true, supersededById: true } });
    const live = rows.filter((row) => !row.supersededAt);
    expect({ round, live: live.length, results: results.map((result) => ("ok" in result ? "ok" : result.error.includes("superseded") ? "409" : result.error)) }).toMatchObject({ live: 1 });
    // Every retired row points at a row that still exists.
    for (const row of rows.filter((entry) => entry.supersededAt)) expect(rows.some((entry) => entry.id === row.supersededById)).toBe(true);
    // No winner was told "saved" for wording that is not live.
    for (const [index, result] of results.entries())
      if ("ok" in result && (result.ok as { saved: boolean }).saved) expect([index, (result.ok as { content: string }).content]).toEqual([index, live[0]!.fact]);
  }
}, 300_000);

dbIt("a save racing a forget of the same sentence never ends 'forgotten' with the sentence live and unfenced", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race C");
  track(h, [a]);
  for (let round = 0; round < 6; round += 1) {
    const fact = `RACE secret ${round}.`;
    await store.writeMemory(a.id, { ...file, fact });
    const before = (await db.bot.findUniqueOrThrow({ where: { id: a.id } })).memoryRevision;
    const [forgot, saved] = await Promise.all([
      store.forgetMemory(a.id, { scope: "agent", path: file.path, fact }),
      store.writeMemory(a.id, { ...file, fact }),
    ]);
    const live = await db.memoryFact.count({ where: { namespace: `agent:${a.id}`, fact, supersededAt: null } });
    // forget-then-save leaves it live (an explicit later save); save-then-forget leaves nothing.
    expect([round, forgot.forgotten, live === (saved.saved ? 1 : 0)]).toEqual([round, true, true]);
    expect((await db.bot.findUniqueOrThrow({ where: { id: a.id } })).memoryRevision).toBeGreaterThan(before);
  }
}, 300_000);

dbIt("the first shared invalidations ever, from several bots at once, all succeed", async (h) => {
  const { db, store } = h;
  const bots = await Promise.all(Array.from({ length: 6 }, (_, i) => h.bot(`Race shared ${i}`)));
  track(h, bots);
  const firsts = await Promise.all(bots.map((bot, i) => store.writeMemory(bot.id, { ...me, fact: `RACE shared ${i} old.` })));
  // A database that has never corrected or forgotten shared memory has no revision row.
  const previous = await db.memoryRevision.findUnique({ where: { scope: "user" } });
  await db.memoryRevision.deleteMany({ where: { scope: "user" } });
  h.onClose(async () => { if (previous) await db.memoryRevision.upsert({ where: { scope: "user" }, create: previous, update: { revision: { increment: previous.revision } } }); });
  const results = await settle(bots.map((bot, i) => store.replaceMemory(bot.id, { ...me, id: firsts[i]!.id!, fact: `RACE shared ${i} new.` })));
  expect(results.filter((result) => "error" in result)).toEqual([]);
  expect((await db.memoryRevision.findUniqueOrThrow({ where: { scope: "user" } })).revision).toBe(bots.length);
}, 300_000);

dbIt("two bots removing each other's shared record at once neither deadlock nor lose a removal", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race X"), b = await h.bot("Race Y");
  track(h, [a, b]);
  for (let round = 0; round < 5; round += 1) {
    const ofA = await store.writeMemory(a.id, { ...me, fact: `RACE of A ${round}.` });
    const ofB = await store.writeMemory(b.id, { ...me, fact: `RACE of B ${round}.` });
    const runA = await h.run(a, { inboxEvents: { create: { botId: a.id, conversationId: a.conversationId, type: "user.message", payload: {}, idempotencyKey: crypto.randomUUID() } } });
    const runB = await h.run(b, { inboxEvents: { create: { botId: b.id, conversationId: b.conversationId, type: "user.message", payload: {}, idempotencyKey: crypto.randomUUID() } } });
    const results = await settle([
      store.forgetMemory(a.id, { scope: "user", path: "/me/profile", aliasPath: "", fact: `RACE of B ${round}.`, sharedId: ofB.id, ownerRunId: runA.id }),
      store.forgetMemory(b.id, { scope: "user", path: "/me/profile", aliasPath: "", fact: `RACE of A ${round}.`, sharedId: ofA.id, ownerRunId: runB.id }),
    ]);
    expect(results.map((result) => ("ok" in result ? (result.ok as { forgotten: boolean }).forgotten : result.error))).toEqual([true, true]);
    expect(await db.memoryFact.count({ where: { id: { in: [ofA.id!, ofB.id!] } } })).toBe(0);
  }
}, 300_000);

dbIt("simultaneous tool saves of one sentence under different call ids record it once", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race tool");
  track(h, [a]);
  const service = new DurableStateService(db, {} as never, store, {} as never);
  const args = { action: "write", type: "workstream", path: "/bot/workstream/Race Tool", fact: "RACE tool sentence." };
  const results = await settle(Array.from({ length: 6 }, () => service.executeTool(a.id, crypto.randomUUID(), "UpdateMemory", args)));
  expect(results.filter((result) => "error" in result)).toEqual([]);
  expect(results.filter((result) => "ok" in result && (result.ok as { saved: boolean }).saved).length).toBe(1);
  expect(await db.memoryFact.count({ where: { namespace: `agent:${a.id}` } })).toBe(1);
}, 300_000);

dbIt("a correction racing the owner's delete in the app never resurrects the deleted fact", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Race panel");
  track(h, [a]);
  for (let round = 0; round < 6; round += 1) {
    const base = await store.writeMemory(a.id, { ...file, fact: `RACE panel ${round} old.` });
    const results = await settle<unknown>([
      store.deleteBotMemories(a.id, base.logicalId),
      store.replaceMemory(a.id, { ...file, id: base.id!, fact: `RACE panel ${round} new.` }),
    ]);
    const rows = await db.memoryFact.findMany({ where: { namespace: `agent:${a.id}`, fact: { contains: `panel ${round} ` } }, select: { fact: true, supersededAt: true } });
    const corrected = "ok" in results[1]!;
    // delete-first: the correction is refused and nothing remains. correct-first: the
    // owner's delete named the old wording, whose history goes; the new wording stays.
    expect([round, rows.filter((row) => row.fact.endsWith("old.")).length, rows.filter((row) => !row.supersededAt).length]).toEqual([round, 0, corrected ? 1 : 0]);
  }
}, 300_000);
