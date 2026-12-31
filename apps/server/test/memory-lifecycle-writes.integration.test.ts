// Writes through the memory tools: unfiled and named profile copies, odd
// characters, case-only corrections and facts over the length limit.
import { expect } from "bun:test";
import { Effect } from "effect";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, type Harness, type SeededBot } from "./harness";

const toolService = ({ db, store }: Harness) =>
  new InternalToolService(
    db,
    { agentData: store } as never,
    new DurableStateService(db, {} as never, store, {} as never),
    async () => {},
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

const turn = (h: Harness, bot: SeededBot, { origin = "user", type = "user.message", payload = {} as Record<string, unknown> } = {}) =>
  h.run(bot, {
    origin,
    inboxEvents: { create: { botId: bot.id, conversationId: bot.conversationId, type, payload, idempotencyKey: crypto.randomUUID() } },
  });

const setup = (h: Harness, bots: SeededBot[]) => {
  const ids = bots.map((bot) => bot.id);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { OR: [{ writtenByBotId: { in: ids } }, { namespace: { in: ids.flatMap((id) => [`agent:${id}`, `user:agent:${id}`]) } }] } }));
  h.onClose(() => h.db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } }));
  const service = toolService(h);
  return async (bot: SeededBot, tool: string, args: unknown) => {
    const run = await turn(h, bot);
    return Effect.runPromise(
      service.execute({ runId: run.id, botId: bot.id, conversationId: bot.conversationId, channelId: bot.channel.id, deliveryId: null, tool, arguments: args, callId: crypto.randomUUID() })
    ).then(String, (error) => `THROW ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
  };
};
const me = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };

dbIt("forget user_profile X removes every live X in /me/profile, including an unfiled copy", async (h) => {
  const { db } = h;
  const a = await h.bot("Twin A");
  const call = setup(h, [a]);
  const X = "Lives in OSPREY-Lyon.";
  // user_profile X, corrected to Y: X stays as history in /me/profile.
  expect(await call(a, "UpdateMemory", { action: "write", type: "user_profile", fact: X })).toContain("Remembered");
  const first = await db.memoryFact.findFirstOrThrow({ where: { namespace: `user:agent:${a.id}`, fact: X } });
  expect(await call(a, "UpdateMemory", { action: "replace", type: "user_profile", id: first.id, fact: "Lives in OSPREY-Paris." })).toContain("Corrected");
  // The owner moves back and saves X again.
  expect(await call(a, "UpdateMemory", { action: "write", type: "user_profile", fact: X })).toContain("Remembered");
  expect(await call(a, "RecallMemory", { query: "OSPREY-Lyon" })).toContain(X);
  // Forget X through the address RecallMemory shows for that file.
  const forgot = await call(a, "UpdateMemory", { action: "forget", type: "user_profile", fact: X });
  expect(forgot).toContain("Forgot from shared user memory");
  const left = await db.memoryFact.findMany({ where: { namespace: `user:agent:${a.id}`, fact: X }, select: { path: true, supersededAt: true } });
  const recalled = await call(a, "RecallMemory", { query: "OSPREY-Lyon" });
  expect({ left, recalled: recalled.includes(X) }).toEqual({ left: [], recalled: false });
}, 300_000);

dbIt("forget user_profile X also removes the historical X kept under /me/profile", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Twin A2");
  const call = setup(h, [a]);
  const X = "Lives in OSPREY-Turin.";
  const first = await store.writeMemory(a.id, { ...me, fact: X });
  await store.replaceMemory(a.id, { ...me, id: first.id!, fact: "Lives in OSPREY-Milan." });
  expect((await store.writeMemory(a.id, { scope: "user", tier: "profile", fact: X })).saved).toBe(true);
  expect(await call(a, "UpdateMemory", { action: "forget", type: "user_profile", fact: X })).toContain("Forgot");
  expect(await db.memoryFact.count({ where: { namespace: `user:agent:${a.id}`, fact: X } })).toBe(0);
  expect(await call(a, "RecallMemory", { query: "OSPREY-Turin", includeHistory: true })).not.toContain(X);
}, 300_000);

dbIt("correcting a user_profile fact to wording a shared_profile fact already holds merges instead of crashing", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Twin merge");
  const call = setup(h, [a]);
  await store.writeMemory(a.id, { scope: "user", tier: "profile", fact: "Prefers OSPREY-tea." });
  const coffee = await store.writeMemory(a.id, { ...me, fact: "Prefers OSPREY-coffee." });
  const out = await call(a, "UpdateMemory", { action: "replace", type: "user_profile", id: coffee.id, fact: "Prefers OSPREY-tea." });
  const active = await db.memoryFact.findMany({ where: { namespace: `user:agent:${a.id}`, supersededAt: null }, select: { fact: true, path: true } });
  expect({ out: out.startsWith("THROW") ? out : "ok", active: active.map((row) => row.fact).sort() }).toEqual({ out: "ok", active: ["Prefers OSPREY-tea."] });
}, 300_000);

dbIt("correcting a shared_profile fact to wording a user_profile fact already holds merges instead of crashing", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Twin merge 2");
  const call = setup(h, [a]);
  await store.writeMemory(a.id, { ...me, fact: "Prefers OSPREY-oolong." });
  const legacy = await store.writeMemory(a.id, { scope: "user", tier: "profile", fact: "Prefers OSPREY-mate." });
  const out = await call(a, "UpdateMemory", { action: "replace", type: "user_profile", id: legacy.id, fact: "Prefers OSPREY-oolong." });
  const active = await db.memoryFact.findMany({ where: { namespace: `user:agent:${a.id}`, supersededAt: null }, select: { fact: true } });
  expect({ out: out.startsWith("THROW") ? out : "ok", active: active.map((row) => row.fact).sort() }).toEqual({ out: "ok", active: ["Prefers OSPREY-oolong."] });
}, 300_000);

dbIt("a fact containing a NUL character is saved or refused cleanly, never a database error", async (h) => {
  const a = await h.bot("Nul A");
  const call = setup(h, [a]);
  const outcomes: Record<string, string> = {};
  outcomes.write = await call(a, "UpdateMemory", { action: "write", type: "behavior", fact: "OSPREY nul \u0000 inside." });
  outcomes.workstream = await call(a, "UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/nul", fact: "OSPREY\u0000nul." });
  outcomes.forget = await call(a, "UpdateMemory", { action: "forget", type: "behavior", fact: "OSPREY nul \u0000 inside." });
  outcomes.recall = await call(a, "RecallMemory", { query: "OSPREY\u0000nul" });
  for (const [key, value] of Object.entries(outcomes)) expect([key, /prisma|invalid byte|22021|ConnectorError|PrismaClient/i.test(value)]).toEqual([key, false]);
}, 300_000);

dbIt("a correction that only changes capitalisation or spacing is applied", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Case A");
  const call = setup(h, [a]);
  const saved = await store.writeMemory(a.id, { scope: "agent", tier: "log", path: "/bot/person/ada", fact: "ada works at acme hq." });
  const out = await call(a, "UpdateMemory", { action: "replace", type: "world", id: saved.id, fact: "Ada works at ACME HQ." });
  const active = await db.memoryFact.findMany({ where: { namespace: `agent:${a.id}`, supersededAt: null }, select: { fact: true } });
  expect({ out, active: active.map((row) => row.fact) }).toEqual({ out: expect.stringContaining("Corrected"), active: ["Ada works at ACME HQ."] });
}, 300_000);

dbIt("two long facts that differ after 500 characters are both kept in full or both refused whole, never cut silently", async (h) => {
  const { db } = h;
  const a = await h.bot("Long A");
  const call = setup(h, [a]);
  const prefix = "OSPREY ".padEnd(505, "k");
  const one = await call(a, "UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/long", fact: `${prefix} The launch code is 1111.` });
  const two = await call(a, "UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/long", fact: `${prefix} The launch code is 2222.` });
  const rows = await db.memoryFact.findMany({ where: { namespace: `agent:${a.id}` }, select: { fact: true } });
  // A fact over the limit is refused whole, with the limit named, and nothing is saved.
  // Keeping both in full would also do; a silent cut would not.
  const kept = (code: string) => rows.some((row) => row.fact.includes(code));
  const refusedWhole = (reply: string) => reply.startsWith("Not saved") && /limit/i.test(reply) && /split/i.test(reply);
  expect((kept("1111") && kept("2222")) || (rows.length === 0 && refusedWhole(one) && refusedWhole(two))).toBe(true);
}, 300_000);

dbIt("forget user_profile removes only the requested file when a project contains the same sentence", async (h) => {
  const { db } = h;
  const a = await h.bot("Twin A3");
  const call = setup(h, [a]);
  const fact = "Works at OSPREY-Acme.";
  const path = "/bot/workstream/launch";
  expect(await call(a, "UpdateMemory", { action: "write", type: "workstream", path, fact })).toContain("Remembered");
  expect(await call(a, "UpdateMemory", { action: "write", type: "user_profile", fact })).toContain("Remembered");
  expect(await call(a, "UpdateMemory", { action: "forget", type: "user_profile", fact })).toContain("Forgot from shared user memory");
  const left = await db.memoryFact.findMany({ where: { writtenByBotId: a.id, fact, supersededAt: null }, select: { path: true, tier: true } });
  expect(left).toEqual([{ path, tier: "log" }]);
  expect(await call(a, "RecallMemory", { action: "open", path: "/me/profile" })).not.toContain(fact);
  expect(await call(a, "RecallMemory", { action: "open", path })).toContain(fact);
}, 300_000);
