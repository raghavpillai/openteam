// When a running conversation's pinned memory reflects a change, and the Memories panel
// acting on exactly the row it shows.
import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { Effect } from "effect";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, type Harness, type SeededBot } from "./harness";

const tools = async (h: Harness, bot: SeededBot, channelId = bot.channel.id) => {
  const svc = new InternalToolService(
    h.db,
    { agentData: h.store } as never,
    new DurableStateService(h.db, {} as never, h.store, {} as never),
    async () => {},
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
  const runId = (await h.turn(bot, "Check test memories.", { channelId })).runId;
  return async (tool: "RecallMemory" | "UpdateMemory", args: unknown) =>
    String(
      await Effect.runPromise(
        svc.execute({ botId: bot.id, runId, conversationId: bot.conversationId, channelId, deliveryId: null, callId: crypto.randomUUID(), tool, arguments: args } as never)
      )
    );
};

const session = (h: Harness, botId: string) =>
  h.db.contextSession.create({ data: { botId, scope: "fork", scopeId: crypto.randomUUID() } });

/** One turn's prompt preparation for a session, as the worker does it. */
const turn = async (h: Harness, bot: SeededBot, contextId: string, channelId: string = bot.channel.id) => {
  const live = await h.store.promptContext(bot.id, contextId, channelId);
  const prepared = await h.store.preparePlatformSections(bot.id, contextId, live.compactionEpoch, {}, live.memory);
  if (prepared.memory?.receipt) await h.store.acknowledgePlatformSections(bot.id, contextId, [], prepared.memory.receipt);
  return { facts: prepared.memory!.facts, update: prepared.memory!.update ?? "" };
};

dbIt(
  "an already-pinned conversation shows rules, forgets, corrections and deletions on its next turn, and never shows shared memory in a room",
  async (h) => {
    const a = await h.bot("Matrix A"),
      b = await h.bot("Matrix B");
    h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
    const group = await h.channel({ kind: "group", name: "Matrix room", members: { create: [{ botId: a.id, ordinal: 0 }, { botId: b.id, ordinal: 1 }] } });
    const home = await tools(h, a),
      peer = await tools(h, b);
    const dm = await session(h, a.id),
      room = await session(h, a.id);
    const see = async (label: string, needle: string) => {
      const d = await turn(h, a, dm.id),
        r = await turn(h, a, room.id, group.id);
      return { label, dm: d.facts.includes(needle), dmNote: d.update.includes(needle), room: r.facts.includes(needle) };
    };
    await home("UpdateMemory", { action: "write", type: "behavior", fact: "Seed fact alpha." });
    expect((await see("seed", "Seed fact alpha.")).dm).toBe(true);

    // The same session sees a newly shared profile fact, while the room cannot.
    await home("UpdateMemory", { action: "write", type: "user_profile", fact: "Own later profile beta." });
    expect(await see("own profile write (same epoch)", "Own later profile beta.")).toMatchObject({ dm: true, room: false });
    // Own rule: refreshes at once.
    await home("UpdateMemory", { action: "write", type: "behavior", fact: "Own rule gamma." });
    expect(await see("own rule write", "Own rule gamma.")).toMatchObject({ dm: true, room: true });
    // Own forget: gone from every session of this bot.
    await home("UpdateMemory", { action: "forget", type: "behavior", fact: "Seed fact alpha." });
    expect(await see("own forget", "Seed fact alpha.")).toMatchObject({ dm: false, room: false });
    // A peer's shared profile fact: shown in the DM, never in the room.
    await peer("UpdateMemory", { action: "write", type: "user_profile", fact: "Peer shared delta." });
    expect(await see("peer user_profile write", "Peer shared delta.")).toMatchObject({ dm: true, room: false });
    // A second shared preference must also arrive in this session.
    await peer("UpdateMemory", { action: "write", type: "user_profile", fact: "Peer shared profile epsilon." });
    const note = await see("peer user_profile write", "Peer shared profile epsilon.");
    expect(note.dm || note.dmNote).toBe(true);
    expect(note.room).toBe(false);
    // The peer forgets its shared fact: gone here too.
    await peer("UpdateMemory", { action: "forget", type: "user_profile", fact: "Peer shared delta." });
    expect(await see("peer forget", "Peer shared delta.")).toMatchObject({ dm: false, dmNote: false, room: false });
    // The peer corrects its shared profile fact: the old value must not linger.
    const preference = await h.db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: b.id, fact: "Peer shared profile epsilon." } });
    await peer("UpdateMemory", { action: "replace", type: "user_profile", id: preference.id, fact: "Peer shared profile zeta." });
    expect(await see("peer replace (old)", "Peer shared profile epsilon.")).toMatchObject({ dm: false, room: false });
    expect((await see("peer replace (new)", "Peer shared profile zeta.")).dm).toBe(true);
    // The owner deletes a rule in the desktop panel.
    const listed = await h.store.listBotMemories(a.id);
    const rule = listed.memories.find((memory) => memory.content === "Own rule gamma.")!;
    expect(rule.path).toBe("/bot/rules");
    await h.store.deleteBotMemories(a.id, rule.id);
    expect(await see("owner deletes in panel", "Own rule gamma.")).toMatchObject({ dm: false, room: false });

    // The automatic learner adds two rules and then corrects one.
    const learner = (reply: string) => new AgentDataStore(h.db, { root: h.dir, workspaceRoot: h.dir, memoryInference: async () => reply });
    await learner(JSON.stringify([
      { action: "add", type: "behavior", fact: "Learned rule eta." },
      { action: "add", type: "behavior", fact: "Learned rule theta." },
    ])).recordTurnMemory(a.id, { user: "I always want the eta option and theta style in reports going forward.", assistant: "Understood." });
    expect((await see("learner adds a rule", "Learned rule theta.")).dm).toBe(true);
    expect(await see("learner adds another rule", "Learned rule eta.")).toMatchObject({ dm: true, room: true });
    const eta = await h.db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: a.id, fact: "Learned rule eta." } });
    await learner(JSON.stringify([{ action: "replace", id: eta.id, fact: "Learned rule iota." }]))
      .recordTurnMemory(a.id, { user: "Actually change the eta option to the iota option for every report.", assistant: "Updated." });
    expect(await see("learner corrects (old)", "Learned rule eta.")).toMatchObject({ dm: false, room: false });
    expect((await see("learner corrects (new)", "Learned rule iota.")).dm).toBe(true);
  },
  240000
);

dbIt(
  "the Memories panel lists one row per file and deletes exactly the row it shows",
  async (h) => {
    const a = await h.bot("Panel A"),
      b = await h.bot("Panel B");
    h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
    const home = await tools(h, a);
    const same = "Launch is on the ninth.";
    for (const [type, path] of [["workstream", "/bot/workstream/green-finch"], ["workstream", "/bot/workstream/red-kite"], ["world", "/bot/place/alder-grove"]] as const)
      await home("UpdateMemory", { action: "write", type, path, fact: same });
    await home("UpdateMemory", { action: "write", type: "behavior", fact: same });
    await home("UpdateMemory", { action: "write", type: "world", path: "/bot/person/rin", fact: same });
    await home("UpdateMemory", { action: "write", type: "user_profile", fact: "Shared: owner is in Lisbon." });
    await (await tools(h, b))("UpdateMemory", { action: "write", type: "user_profile", fact: "Shared by B: owner likes tea." });
    // A corrected fact keeps one visible row.
    const kite = await h.db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: a.id, path: "/bot/workstream/red-kite" } });
    await home("UpdateMemory", { action: "replace", type: "workstream", id: kite.id, fact: "Launch is on the tenth." });
    const list = await h.store.listBotMemories(a.id);
    expect(list.total).toBe(5);
    expect(new Set(list.memories.map((memory) => memory.id)).size).toBe(5);
    // Shared user memory is not in the panel at all (the dialog says it stays).
    expect(list.memories.some((memory) => memory.content.startsWith("Shared"))).toBe(false);
    // Deleting the green-finch row leaves the same sentence in the other files.
    const finch = list.memories.find((memory) => memory.path === "/bot/workstream/green-finch")!;
    const after = await h.store.deleteBotMemories(a.id, finch.id);
    expect(after.memories.map((memory) => memory.path ?? memory.kind).sort()).toEqual(["/bot/person/rin", "/bot/place/alder-grove", "/bot/rules", "/bot/workstream/red-kite"]);
    // Deleting the corrected row removes its superseded version as well.
    const tenth = after.memories.find((memory) => memory.path === "/bot/workstream/red-kite")!;
    await h.store.deleteBotMemories(a.id, tenth.id);
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: a.id, path: "/bot/workstream/red-kite" } })).toBe(0);
    // Clear removes own facts in every file and leaves this bot's shared shard.
    expect((await h.store.deleteBotMemories(a.id)).total).toBe(0);
    expect((await h.db.memoryFact.findMany({ where: { writtenByBotId: a.id }, select: { fact: true } })).map((row) => row.fact)).toEqual(["Shared: owner is in Lisbon."]);
  },
  120000
);
