// What retiring a bot leaves behind, and what an id that is malformed or belongs to
// another bot cannot change.
import { expect } from "bun:test";
import { Effect } from "effect";
import { BotService } from "../src/services/bot-service";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, fakeBoss, type Harness, type SeededBot } from "./harness";

const files = { deleteAgentFiles: async () => {}, repairActiveAgentAfterDeletion: async () => null };
const toolService = ({ db, store }: Harness) =>
  new InternalToolService(db, { agentData: store } as never, new DurableStateService(db, {} as never, store, {} as never), async () => {}, {} as never, {} as never, {} as never, {} as never);
const turn = (h: Harness, bot: SeededBot) =>
  h.run(bot, { inboxEvents: { create: { botId: bot.id, conversationId: bot.conversationId, type: "user.message", payload: {}, idempotencyKey: crypto.randomUUID() } } });
const setup = (h: Harness, bots: SeededBot[]) => {
  const ids = bots.map((bot) => bot.id);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { namespace: { in: ids.flatMap((id) => [`agent:${id}`, `user:agent:${id}`]) } } }));
  h.onClose(() => h.db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } }));
  const service = toolService(h);
  return async (bot: SeededBot, tool: string, args: unknown) => {
    const run = await turn(h, bot);
    return Effect.runPromise(service.execute({ runId: run.id, botId: bot.id, conversationId: bot.conversationId, channelId: bot.channel.id, deliveryId: null, tool, arguments: args, callId: crypto.randomUUID() }))
      .then(String, (error) => `THROW ${error instanceof Error ? error.message : String(error)}`);
  };
};
const me = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };

dbIt("deleting a bot clears its facts, leases, held exchanges and reviews without touching other writers", async (h) => {
  const { db, store } = h;
  const keeper = await h.bot("Keeper"), retired = await h.bot("Retiree");
  const call = setup(h, [keeper, retired]);
  await store.writeMemory(retired.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "RETIRE private rule." });
  await store.writeMemory(retired.id, { scope: "agent", tier: "log", path: "/bot/person/ada", fact: "RETIRE Ada's passport is X123." });
  await store.writeMemory(keeper.id, { ...me, fact: "KEEP preference." });
  await store.writeMemory(retired.id, { ...me, fact: "RETIRE owner lives in Lyon." });
  await db.memoryDream.create({ data: { botId: retired.id, localDay: "2031-01-01", status: "running" } });
  await db.memoryReviewLease.create({ data: { botId: retired.id, ownerId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 30_000) } });
  await db.bot.update({ where: { id: retired.id }, data: { pendingMemoryExchanges: [{ id: crypto.randomUUID(), user: "RETIRE held user text", agent: "ok", occurredAt: Date.now() }] } });

  await Effect.runPromise(new BotService(db, fakeBoss(), "/unused", async () => Response.json({ ok: true }), files as never).archive(retired.id));
  expect((await db.bot.findUniqueOrThrow({ where: { id: retired.id } })).status).toBe("archived");

  const observed = {
    privateFactsKept: await db.memoryFact.count({ where: { namespace: `agent:${retired.id}` } }),
    ownerCanListPrivate: await store.listBotMemories(retired.id).then(() => true, () => false),
    ownerCanClearPrivate: await store.deleteBotMemories(retired.id).then(() => true, () => false),
  };
  expect(observed).toEqual({ ownerCanListPrivate: false, ownerCanClearPrivate: false, privateFactsKept: 0 });
  expect(await db.memoryFact.count({ where: { writtenByBotId: retired.id } })).toBe(0);
  expect(await db.memoryReviewLease.count({ where: { botId: retired.id } })).toBe(0);
  expect(await db.memoryDream.count({ where: { botId: retired.id } })).toBe(0);
  expect((await db.bot.findUniqueOrThrow({ where: { id: retired.id } })).pendingMemoryExchanges).toEqual([]);
  const after = await call(keeper, "RecallMemory", { action: "open", path: "/me/profile", includeHistory: true });
  expect(after).toContain("KEEP preference.");
  expect(after).not.toContain("RETIRE");
}, 300_000);

dbIt("ids that are malformed or belong to another bot never change that bot's facts", async (h) => {
  const { db, store } = h;
  const a = await h.bot("Ids A"), b = await h.bot("Ids B");
  const call = setup(h, [a, b]);
  const privateB = await store.writeMemory(b.id, { scope: "agent", tier: "log", path: "/bot/workstream/b-only", fact: "IDS private to B." });
  const sharedB = await store.writeMemory(b.id, { ...me, fact: "IDS shared by B." });
  const before = await db.memoryFact.findMany({ where: { writtenByBotId: b.id }, orderBy: { id: "asc" } });
  for (const attempt of [
    { action: "replace", type: "workstream", id: privateB.id, fact: "IDS hijacked." },
    { action: "replace", type: "workstream", path: "/bot/workstream/b-only", id: privateB.id, fact: "IDS hijacked." },
    { action: "replace", type: "user_profile", id: sharedB.id, fact: "IDS hijacked." },
    { action: "replace", type: "shared_profile", id: sharedB.id, fact: "IDS hijacked." },
    { action: "forget", type: "workstream", id: privateB.id, fact: "IDS private to B." },
    { action: "forget", type: "workstream", path: "/bot/workstream/b-only", fact: "IDS private to B." },
    { action: "replace", type: "behavior", id: "not-a-uuid", fact: "IDS hijacked." },
    { action: "replace", type: "behavior", id: crypto.randomUUID(), fact: "IDS hijacked." },
  ])
    await call(a, "UpdateMemory", attempt);
  expect(await db.memoryFact.findMany({ where: { writtenByBotId: b.id }, orderBy: { id: "asc" } })).toEqual(before);
  expect(await db.memoryFact.count({ where: { fact: "IDS hijacked." } })).toBe(0);
  // Delete by ID with another bot's ID or a malformed one.
  await expect(store.deleteBotMemories(a.id, "zz")).rejects.toThrow("Invalid memory id");
  expect((await store.deleteBotMemories(a.id, privateB.logicalId)).total).toBe(0);
  expect(await db.memoryFact.count({ where: { id: privateB.id } })).toBe(1);
}, 300_000);
