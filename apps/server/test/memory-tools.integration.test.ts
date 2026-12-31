import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { UPDATE_MEMORY_TOOL } from "@openteam/contracts";
import { AgentDataStore } from "@openteam/messaging";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, gate, interceptTransactions, type Db } from "./harness";

const SHARED_REFUSAL = "Not saved: Shared profile edits require the owner's direct chat. A group allows only forgetting on the owner's own turn.";

dbIt("memory tools save by type and withhold shared memory in rooms without an owner delivery", async h => {
  const { db: prisma, store } = h;
  const bot = await h.bot("Memory tool route"), peer = await h.bot("Peer", {}, { dm: false });
  const botId = bot.id, conversationId = bot.conversationId;
  h.onClose(() => prisma.memoryFact.deleteMany({ where: { writtenByBotId: { in: [botId, peer.id] } } }));
  const group = await h.channel({ kind: "group", name: "Tool room", members: { create: [{ botId, ordinal: 0 }, { botId: peer.id, ordinal: 1 }] } });
  const service = new InternalToolService(prisma, { agentData: store } as never, new DurableStateService(prisma, {} as never, store, {} as never), async () => {}, {} as never, {} as never, {} as never, {} as never);
  const runIn = async (channelId: string) => {
    const run = await h.run(bot, { channelId });
    return { id: run.id, call: (tool: string, args: unknown, callId: string = crypto.randomUUID()) =>
      Effect.runPromise(service.execute({ runId: run.id, botId, conversationId, channelId, deliveryId: null, tool, arguments: args, callId })) };
  };
  {
      // A group room: the bot's own memory works; the owner's shared memory is off limits.
      const room = await runIn(group.id);
      const request = { action: "write", type: "behavior", fact: "COBALT delivery uses amber." };
      const callId = crypto.randomUUID();
      const saved = await room.call("UpdateMemory", request, callId);
      expect(saved).toBe(`Remembered in your memory (behavior /bot/rules): ${request.fact}`);
      expect(await room.call("UpdateMemory", request, callId)).toEqual(saved);
      expect(
        await prisma.memoryFact.findMany({
          where: { namespace: `agent:${botId}` },
          select: { fact: true, scope: true, tier: true, origin: true, turnId: true },
        })
      ).toEqual([{ fact: request.fact, scope: "agent", tier: "profile", origin: "tool", turnId: room.id }]);
      // A duplicate names the fact that already holds the text.
      const recorded = await prisma.memoryFact.findFirstOrThrow({ where: { namespace: `agent:${botId}`, fact: request.fact } });
      expect(await room.call("UpdateMemory", { ...request, fact: "cobalt  DELIVERY uses amber." })).toBe(
        `Not saved: that fact is already recorded in your memory [id: ${recorded.id.slice(0, 4)}]. Use RecallMemory list or search for its full id before replacing it. To remove it, call forget with its exact text.`
      );
      expect(await room.call("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/rollout", fact: "Shipped the COBALT beta." })).toBe(
        "Remembered in your memory (workstream /bot/workstream/rollout): Shipped the COBALT beta."
      );
      expect(await room.call("UpdateMemory", { ...request, type: "user_profile", fact: "Lives in Lyon." })).toBe(SHARED_REFUSAL);
      expect(await room.call("UpdateMemory", { action: "forget", type: "user_profile", fact: "Lives in Lyon." })).toBe(SHARED_REFUSAL);
      await store.writeMemory(botId, { scope: "user", tier: "profile", fact: "Personal heliotrope choice." });
      expect((await room.call("RecallMemory", { query: "COBALT" }) as string).replace(/ \[id: [^\]]+\]/g, "")).toBe(
        [
          'Top 2 matches for "COBALT" in your memory (2 facts searched):',
          `- (${new Date().toISOString().slice(0, 10)}) [workstream] /bot/workstream/rollout Shipped the COBALT beta.`,
          `- (${new Date().toISOString().slice(0, 10)}) [behavior] /bot/rules COBALT delivery uses amber.`,
        ].join("\n")
      );
      expect(await room.call("RecallMemory", { query: "heliotrope" })).toStartWith("No facts in your memory");
      expect(await room.call("UpdateMemory", { action: "forget", type: "behavior", fact: request.fact })).toBe(
        `Forgot from your memory: ${request.fact}`
      );
      expect(await room.call("UpdateMemory", { action: "forget", type: "behavior", fact: request.fact })).toBe(
        "Not saved: no fact with exactly that text is recorded in your memory. Call RecallMemory for the exact wording first."
      );
      // Spacing is tidied before the 500 character limit is applied.
      const multiline = "Normalized\n  spacing\t" + "x".repeat(481);
      expect(await room.call("UpdateMemory", { ...request, fact: multiline })).toBe(
        `Remembered in your memory (behavior /bot/rules): Normalized spacing ${"x".repeat(481)}`
      );
      // One character over is refused whole, never cut, and nothing is saved.
      expect(await room.call("UpdateMemory", { ...request, fact: `${multiline}y` })).toBe(
        "Not saved: the fact is 501 characters and the limit is 500. Split it into shorter facts that each make sense alone, then save each one."
      );
      expect(await prisma.memoryFact.count({ where: { namespace: `agent:${botId}`, fact: { startsWith: "Normalized" } } })).toBe(1);
      await expect(room.call("UpdateMemory", { ...request, type: "note" })).rejects.toThrow(
        "UpdateMemory: pick the memory type it belongs in: behavior, user_profile, workstream, world."
      );
      await expect(room.call("UpdateMemory", { action: "write", fact: "No type." })).rejects.toThrow("pick the memory type");
      // A NUL character cannot be stored. It is dropped, and text made only of it is no fact.
      const nul = String.fromCharCode(0);
      for (const action of ["write", "forget"])
        await expect(room.call("UpdateMemory", { ...request, action, fact: nul })).rejects.toThrow(`UpdateMemory ${action} requires fact`);
      expect(await room.call("UpdateMemory", { ...request, fact: `Keeps${nul} a spare key.` })).toBe("Remembered in your memory (behavior /bot/rules): Keeps a spare key.");
      expect(await room.call("UpdateMemory", { ...request, action: "forget", fact: `Keeps a spare${nul} key.` })).toBe("Forgot from your memory: Keeps a spare key.");

      // The owner's own chat writes the bot's shard of shared user memory.
      const home = await runIn(bot.channelId!);
      const shared = { action: "write", type: "user_profile", fact: "Lives in Lyon." };
      expect(await home.call("UpdateMemory", shared)).toBe("Remembered in shared user memory (user_profile /me/profile): Lives in Lyon.");
      const lyon = await prisma.memoryFact.findFirstOrThrow({ where: { namespace: `user:agent:${botId}`, fact: shared.fact } });
      expect(await home.call("UpdateMemory", shared)).toBe(
        `Not saved: that fact is already recorded in shared user memory [id: ${lyon.id.slice(0, 4)}]. Use RecallMemory list or search for its full id before replacing it. To remove it, call forget with its exact text.`
      );
      expect(await home.call("UpdateMemory", { action: "write", type: "user_profile", fact: "Started at Acme." })).toBe(
        "Remembered in shared user memory (user_profile /me/profile): Started at Acme."
      );
      expect(
        await prisma.memoryFact.findMany({
          where: { namespace: `user:agent:${botId}`, fact: { in: ["Lives in Lyon.", "Started at Acme."] } },
          orderBy: { sourceOrdinal: "asc" },
          select: { fact: true, scope: true, tier: true },
        })
      ).toEqual([
        { fact: "Lives in Lyon.", scope: "user", tier: "profile" },
        { fact: "Started at Acme.", scope: "user", tier: "profile" },
      ]);
      expect(await home.call("RecallMemory", { query: "Lyon Acme" })).toContain("[user_profile via Memory tool route] /me/profile Lives in Lyon.");
      expect(await home.call("RecallMemory", { query: "Acme" })).toContain("[user_profile via Memory tool route] /me/profile Started at Acme.");
      expect(await home.call("RecallMemory", { query: "heliotrope" })).toContain("[shared_profile via Memory tool route] Personal heliotrope choice.");
      expect(await home.call("UpdateMemory", { action: "forget", type: "user_profile", fact: "lives in  LYON." })).toBe(
        "Forgot from shared user memory: lives in LYON."
      );
      expect(await home.call("UpdateMemory", { action: "forget", type: "user_profile", fact: "Lives in Lyon." })).toBe(
        "Not saved: no fact with exactly that text is recorded in shared user memory. Call RecallMemory for the exact wording first."
      );

      // Corrections are atomic tool operations; recall supplies the stable revision id.
      await home.call("UpdateMemory", { action: "write", type: "behavior", fact: "My favourite football player is Ronaldo." });
      const old = await prisma.memoryFact.findFirstOrThrow({ where: { namespace: `agent:${botId}`, fact: "My favourite football player is Ronaldo." } });
      const corrected = { action: "replace", type: "behavior", id: old.id, fact: "My favourite player is now Messi." };
      const correctionCallId = crypto.randomUUID();
      const result = await home.call("UpdateMemory", corrected, correctionCallId);
      // The fact ends its own sentence: no second period.
      expect(result).toBe("Corrected in your memory (behavior): My favourite player is now Messi. The previous fact is superseded and excluded from current recall.");
      expect(await home.call("UpdateMemory", corrected, correctionCallId)).toBe(result);
      // A correction over the limit is refused whole, and the fact stays as it was.
      const messi = await prisma.memoryFact.findFirstOrThrow({ where: { namespace: `agent:${botId}`, supersededAt: null, fact: corrected.fact } });
      expect(await home.call("UpdateMemory", { ...corrected, id: messi.id, fact: "y".repeat(501) })).toBe(
        "Not saved: the fact is 501 characters and the limit is 500. Split it into shorter facts that each make sense alone, then save each one."
      );
      // New capitals for the same sentence are a correction, not "unchanged".
      expect(await home.call("UpdateMemory", { ...corrected, id: messi.id, fact: "My Favourite Player is now Messi." })).toBe(
        "Corrected in your memory (behavior): My Favourite Player is now Messi. The previous fact is superseded and excluded from current recall."
      );
      expect((await prisma.memoryFact.findMany({ where: { namespace: `agent:${botId}`, supersededAt: null, fact: { contains: "messi", mode: "insensitive" } }, select: { fact: true } }))).toEqual([{ fact: "My Favourite Player is now Messi." }]);
      const recalled = await home.call("RecallMemory", { query: "favourite football player", limit: 1 });
      expect(recalled).toContain("Messi");
      expect(recalled).not.toContain("Ronaldo");
      expect(await home.call("RecallMemory", { query: "favourite", includeHistory: true })).toContain("superseded");
      await expect(home.call("UpdateMemory", { ...corrected, id: undefined })).rejects.toThrow("id");
      expect(await room.call("UpdateMemory", { ...corrected, type: "user_profile" })).toBe(SHARED_REFUSAL);
      expect(await room.call("RecallMemory", { query: "Lyon", includeHistory: true })).not.toContain("user_profile");

      await expect(room.call("RecallMemory", { query: " " })).rejects.toThrow("RecallMemory search requires a query");
      await expect(room.call("RequestMemory", { query: "COBALT" })).rejects.toThrow("Unknown tool");
      await expect(room.call("update_state", { target: "memory", ...request })).rejects.toThrow("Unknown tool update_state");
      await prisma.run.update({ where: { id: room.id }, data: { status: "completed" } });
      await expect(room.call("RecallMemory", { query: "COBALT" })).rejects.toThrow("not active");
      const schema = UPDATE_MEMORY_TOOL.inputSchema as { properties: { type: { enum: string[] } } };
      expect(schema.properties.type.enum).toEqual(["behavior", "user_profile", "workstream", "world"]);
  }
});

const receiptStatus = async (db: Db, botId: string, callId: string) =>
  (await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: `state:${botId}`, key: callId } } })).status;

dbIt("retrying a correction after an interrupted projection reuses the committed revision", async h => {
  const { db, store } = h;
  const { id: botId } = await h.bot("Receipt recovery", {}, { dm: false });
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope: `state:${botId}` } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const old = await store.writeMemory(botId, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "Preferred editor is Vim." });
  const args = { action: "replace", type: "behavior", id: old.id!, fact: "Preferred editor is Emacs." };
  const callId = crypto.randomUUID();
  const interrupted = new AgentDataStore(db, { root: join(h.dir, "data"), workspaceRoot: h.dir });
  interrupted.projectBot = async () => { throw new Error("simulated interruption after receipt commit"); };
  await expect(new DurableStateService(db, {} as never, interrupted, {} as never).executeTool(botId, callId, "UpdateMemory", args)).rejects.toThrow("simulated interruption");
  const active = await db.memoryFact.findFirstOrThrow({ where: { namespace: `agent:${botId}`, supersededAt: null } });
  expect(active.fact).toBe(args.fact);
  const revision = (await db.bot.findUniqueOrThrow({ where: { id: botId } })).memoryRevision;
  const events = await db.event.count({ where: { topic: "memory.changed", entityId: botId } });
  const recovered = new DurableStateService(db, {} as never, store, {} as never);
  const result = await recovered.executeTool(botId, callId, "UpdateMemory", args);
  expect(result).toMatchObject({ id: active.id, saved: true });
  expect(await recovered.executeTool(botId, callId, "UpdateMemory", args)).toEqual(result);
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(2);
  expect((await db.bot.findUniqueOrThrow({ where: { id: botId } })).memoryRevision).toBe(revision);
  expect(await db.event.count({ where: { topic: "memory.changed", entityId: botId } })).toBe(events);
  expect(await receiptStatus(db, botId, callId)).toBe("completed");
});

dbIt("simultaneous identical memory tool calls do not expose database uniqueness failures", async h => {
  const { db } = h;
  const { id: botId } = await h.bot("Concurrent receipt", {}, { dm: false });
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope: `state:${botId}` } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const callId = crypto.randomUUID(), contenders = 4, allRead = gate();
  let reads = 0;
  // Hold every contender after it finds no receipt, so all of them race to create one.
  const racing = new Proxy(db, { get(owner, key) {
    if (key !== "idempotencyRecord") return Reflect.get(owner, key);
    return { ...owner.idempotencyRecord, findUnique: async (args: any) => {
      const result = await owner.idempotencyRecord.findUnique(args);
      if (args.where?.scope_key?.key === callId && result === null) {
        if (++reads === contenders) allRead.resolve();
        await allRead.promise;
      }
      return result;
    } };
  } }) as Db;
  const store = new AgentDataStore(racing, { root: join(h.dir, "data"), workspaceRoot: h.dir });
  const args = { action: "write", type: "behavior", fact: "Prefers tea with breakfast." };
  try {
    const attempts = await Promise.allSettled(Array.from({ length: contenders }, () =>
      new DurableStateService(racing, {} as never, store, {} as never).executeTool(botId, callId, "UpdateMemory", args)));
    expect(reads).toBe(contenders);
    expect(attempts.flatMap(result => result.status === "rejected" && result.reason?.status !== 409 ? [String(result.reason?.code ?? result.reason)] : [])).toEqual([]);
  } finally { allRead.resolve(); }
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(1);
  expect(await receiptStatus(db, botId, callId)).toBe("completed");
  const record = await db.idempotencyRecord.findUniqueOrThrow({ where: { scope_key: { scope: `state:${botId}`, key: callId } } });
  expect(record.response).not.toHaveProperty("fact");
  const replay = await new DurableStateService(db, {} as never, h.store, {} as never).executeTool(botId, callId, "UpdateMemory", args);
  expect(replay).toEqual({ ...record.response as object, path: "/bot/rules", fact: args.fact });
});

dbIt("a forgotten sentence and its file name never enter state events or replay receipts", async h => {
  const { db, store } = h;
  const { id: botId } = await h.bot("Private receipts");
  const scope = `state:${botId}`;
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const service = new DurableStateService(db, {} as never, store, {} as never);
  const uniquePath = "/bot/person/mariner-x72";
  const first = "LANTERN-X72    uses  cherry.";
  const second = "LANTERN-X73 & mandarin.";
  const requests: Array<{ callId: string; args: Record<string, unknown>; reply: Record<string, unknown> }> = [];
  const perform = async (args: Record<string, unknown>) => {
    const callId = crypto.randomUUID();
    const reply = await service.executeTool(botId, callId, "UpdateMemory", args);
    requests.push({ callId, args, reply });
    return reply;
  };
  const write = { action: "write", type: "world", path: uniquePath, fact: first };
  expect(await perform(write)).toMatchObject({ fact: "LANTERN-X72 uses cherry.", saved: true });
  const duplicate = await perform(write);
  expect(duplicate.saved).toBe(false);
  // An existing id locates a correction, but cannot redirect a new write into its file.
  await expect(service.executeTool(botId, crypto.randomUUID(), "UpdateMemory", {
    action: "write", type: "world", id: duplicate.existing_id, fact: second,
  })).rejects.toThrow("Invalid path");
  const corrected = await perform({ action: "replace", type: "world", id: duplicate.existing_id, fact: second });
  expect(corrected.fact).toBe(second);
  expect(await perform({ ...write, path: "/bot/person/wrong-x72", action: "forget", fact: second })).toHaveProperty("refused");
  expect(await perform({ ...write, action: "forget", fact: "LANTERN-X73 &amp; mandarin." })).toMatchObject({ forgotten: true, fact: second });
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(0);
  for (const { callId, args, reply } of requests) {
    expect(await service.executeTool(botId, callId, "UpdateMemory", args)).toEqual(reply);
    await expect(service.executeTool(botId, callId, "UpdateMemory", { ...args, fact: "Other text." })).rejects.toThrow("different arguments");
  }
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(0);
  const events = await db.event.findMany({ where: { topic: "bot.state.updated", entityId: botId }, select: { payload: true } });
  const receipts = await db.idempotencyRecord.findMany({ where: { scope } });
  expect(events).toHaveLength(requests.length);
  expect(receipts).toHaveLength(requests.length);
  expect(JSON.stringify({ events, receipts })).not.toMatch(/lantern-x7|mariner-x72|wrong-x72|mandarin|cherry/i);
});

dbIt("forget never matches a truncated prefix and handles long escaped text on replay", async h => {
  const { db, store } = h;
  const { id: botId } = await h.bot("Exact forget");
  const scope = `state:${botId}`;
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const service = new DurableStateService(db, {} as never, store, {} as never);
  const call = (action: string, fact: string, id: string = crypto.randomUUID()) =>
    service.executeTool(botId, id, "UpdateMemory", { action, type: "behavior", fact });
  const sentence = `${"A".repeat(499)}&`;
  expect(await call("write", sentence)).toMatchObject({ saved: true });
  expect(await call("forget", `${sentence}B`)).toHaveProperty("refused");
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(1);
  const id = crypto.randomUUID();
  const escaped = sentence.replace("&", "&amp;");
  const deleted = await call("forget", escaped, id);
  expect(deleted).toMatchObject({ forgotten: true, fact: sentence });
  expect(await call("forget", escaped, id)).toEqual(deleted);
  expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(0);
});

dbIt("an escaped fact is decoded only once when its prompt representation exceeds the limit", async h => {
  const { db, store } = h;
  const { id: botId } = await h.bot("Nested entities");
  const scope = `state:${botId}`;
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const service = new DurableStateService(db, {} as never, store, {} as never);
  const call = (action: string, fact: string) =>
    service.executeTool(botId, crypto.randomUUID(), "UpdateMemory", { action, type: "behavior", fact });
  const prefix = "A".repeat(496);
  expect(await call("write", `${prefix}<`)).toMatchObject({ saved: true });
  expect(await call("forget", `${prefix}&amp;lt;`)).toMatchObject({ forgotten: false });
  expect(await call("write", `${prefix}&lt;`)).toMatchObject({ saved: true });
  expect(await call("forget", `${prefix}&amp;lt;`)).toMatchObject({ forgotten: true, fact: `${prefix}&lt;` });
  expect(await db.memoryFact.findMany({ where: { writtenByBotId: botId }, select: { fact: true } })).toEqual([{ fact: `${prefix}<` }]);
});

dbIt("replaying an interrupted write or forget never reverses a later owner decision", async h => {
  const { db, store } = h;
  const writer = await h.bot("Writer"), reader = await h.bot("Reader");
  const scope = `state:${writer.id}`;
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: writer.id } }));
  const broken = new AgentDataStore(db, { root: join(h.dir, "data"), workspaceRoot: h.dir });
  broken.projectBot = async () => { throw new Error("projection interrupted"); };
  const interrupted = new DurableStateService(db, {} as never, broken, {} as never);
  const recovered = new DurableStateService(db, {} as never, store, {} as never);
  const results = [];
  for (const action of ["write", "forget"]) {
    const id = crypto.randomUUID();
    const args = { action, type: "user_profile", fact: `The owner prefers a lake view ${action}.` };
    const visible = async () => (await store.recallMemory(reader.id, { action: "open", path: "/me/profile" })).includes(args.fact);
    const change = async (next: string) => recovered.executeTool(writer.id, crypto.randomUUID(), "UpdateMemory",
      { ...args, action: next }, (await h.turn(writer)).runId);
    if (action === "forget") await change("write");
    const { runId } = await h.turn(writer);
    await expect(interrupted.executeTool(writer.id, id, "UpdateMemory", args, runId)).rejects.toThrow("projection interrupted");
    expect(await visible()).toBe(action === "write");
    await change(action === "write" ? "forget" : "write");
    expect(await visible()).toBe(action === "forget");
    const replay = await recovered.executeTool(writer.id, id, "UpdateMemory", args, runId);
    results.push({ visible: await visible(), success: replay.saved ?? replay.forgotten });
  }
  expect(results).toEqual([{ visible: false, success: true }, { visible: true, success: true }]);
});

dbIt("a failed receipt rolls back the change and event but not the attempt's learning suppression", async h => {
  const { db, store } = h;
  const bot = await h.bot("Atomic receipt");
  const { runId } = await h.turn(bot);
  const scope = `state:${bot.id}`;
  h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope } }));
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } }));
  const id = crypto.randomUUID();
  const args = { action: "write", type: "user_profile", fact: "The owner prefers an aisle seat." };
  const broken = interceptTransactions(db, (tx, property) => property === "idempotencyRecord"
    ? { ...tx.idempotencyRecord, update: async () => { throw new Error("receipt unavailable"); } }
    : undefined);
  const attempt = (client: Db) => new DurableStateService(client, {} as never, store, {} as never)
    .executeTool(bot.id, id, "UpdateMemory", args, runId);
  await expect(attempt(broken)).rejects.toThrow("receipt unavailable");
  expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  expect(await db.idempotencyRecord.count({ where: { scope } })).toBe(0);
  expect(await db.event.count({ where: { entityId: bot.id, topic: "bot.state.updated" } })).toBe(0);
  expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).memoryLearningSuppressed).toBe(true);
  expect(await attempt(db)).toMatchObject({ saved: true });
  expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(1);
  expect(await receiptStatus(db, bot.id, id)).toBe("completed");
});
