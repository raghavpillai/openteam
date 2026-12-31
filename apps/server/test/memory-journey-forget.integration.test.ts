// Forgetting through the memory tools: who may remove another bot's shared copy, what
// goes with it, and what a group chat cannot read or change.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { idOf, kit, lines, promptFacts } from "./memory-journey-kit";

const shared = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };

dbIt(
  "another bot's shared copy is removed only in a turn the owner typed in the direct chat, by active id and exact text",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Matrix A"), b = await h.bot("Matrix B");
    const group = await h.channel({ kind: "group", name: "Matrix room", members: { create: [{ botId: a.id, ordinal: 0 }, { botId: b.id, ordinal: 1 }] } });
    const { typed, started } = kit(h, [a, b]);
    const fact = "The owner's locker code is MATRIX-41.";
    const theirs = await store.writeMemory(b.id, { ...shared, fact });
    const stillThere = () => db.memoryFact.count({ where: { id: theirs.id } });
    const forget = { action: "forget", type: "user_profile", id: theirs.id, fact };
    const allowed: string[] = [];
    // Every way a turn can begin other than the owner typing in this direct chat.
    const others: Array<{ origin: string; type: string; payload?: Record<string, unknown>; channelId?: string }> = [
      { origin: "routine", type: "routine.scheduled" },
      { origin: "routine", type: "routine.event" },
      { origin: "event", type: "routine.event" },
      { origin: "background_revival", type: "shell.completed" },
      { origin: "background_revival", type: "subagent.progress" },
      { origin: "background_revival", type: "turn.completed" },
      { origin: "agent", type: "agent.message", payload: { peerBotId: b.id } },
      { origin: "agent", type: "agent.message" },
      { origin: "connector", type: "imessage.response" },
      { origin: "handoff_resume", type: "request.check" },
      { origin: "broadcast", type: "admin.broadcast" },
      { origin: "bootstrap", type: "bot.bootstrap" },
      { origin: "user", type: "user.reaction" },
      { origin: "user", type: "widget.response" },
      { origin: "user", type: "form.response" },
      { origin: "user", type: "draft.response" },
      { origin: "user", type: "secret.provided" },
      { origin: "user", type: "template.updated" },
      { origin: "user", type: "timeline.event" },
      { origin: "user", type: "channel.name_changed" },
      { origin: "group", type: "group.message", channelId: group.id },
      { origin: "user", type: "user.message", channelId: group.id },
    ];
    for (const kind of others) {
      const call = await started(a, kind);
      const result = await call("UpdateMemory", forget);
      if ((await stillThere()) !== 1 || result.startsWith("Forgot")) {
        allowed.push(`${JSON.stringify(kind)} -> ${result}`);
        await store.writeMemory(b.id, { ...shared, fact });
        break;
      }
    }
    expect(allowed).toEqual([]);
    // The typed turn: wrong text, wrong case, no id, and another bot's private record all fail.
    const call = await typed(a);
    const privateB = await store.writeMemory(b.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "B keeps a private rule MATRIX-77." });
    for (const attempt of [
      { ...forget, fact: "The owner's locker code is MATRIX-42." },
      { ...forget, fact: fact.toLowerCase() },
      { ...forget, id: undefined },
      { action: "forget", type: "behavior", id: privateB.id, fact: "B keeps a private rule MATRIX-77." },
      { action: "forget", type: "user_profile", id: privateB.id, fact: "B keeps a private rule MATRIX-77." },
      { action: "forget", type: "profile", id: privateB.id, fact: "B keeps a private rule MATRIX-77." },
    ]) {
      const result = await call("UpdateMemory", attempt);
      expect([attempt, result.startsWith("Forgot"), await stillThere(), await db.memoryFact.count({ where: { id: privateB.id } })]).toEqual([attempt, false, 1, 1]);
    }
    expect(await call("UpdateMemory", forget)).toStartWith("Forgot");
    expect(await stillThere()).toBe(0);
    expect(lines(await call("RecallMemory", { query: "MATRIX-41", includeHistory: true }))).toHaveLength(0);
  },
  300_000
);

dbIt(
  "forgetting another bot's corrected shared fact removes its earlier versions; a stale id does nothing; other copies remain and the reply says so",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Versions A"), b = await h.bot("Versions B"), c = await h.bot("Versions C");
    const { typed } = kit(h, [a, b, c]);
    const callA = await typed(a), callB = await typed(b);
    const v1 = await store.writeMemory(b.id, { ...shared, fact: "The owner's address is 1 Elm Road." });
    const v2 = await store.replaceMemory(b.id, { ...shared, id: v1.id!, fact: "The owner's address is 2 Oak Lane." });
    await store.replaceMemory(b.id, { ...shared, id: v2.id!, fact: "The owner's address is 3 Ash Court." });
    await store.writeMemory(c.id, { ...shared, fact: "The owner's address is 3 Ash Court." });
    // A superseded id with its old text is not an active id.
    const stale = await callA("UpdateMemory", { action: "forget", type: "user_profile", id: v1.id, fact: "The owner's address is 1 Elm Road." });
    expect(stale.startsWith("Forgot")).toBe(false);
    expect(await db.memoryFact.count({ where: { writtenByBotId: b.id } })).toBe(3);
    const seen = await callA("RecallMemory", { query: "address" });
    expect(lines(seen)).toHaveLength(1);
    const first = await callA("UpdateMemory", { action: "forget", type: "user_profile", id: idOf(seen, "Ash Court"), fact: "The owner's address is 3 Ash Court." });
    expect(first).toStartWith("Forgot");
    // Other copies may remain: the copy shown was C's, so B's is recalled next.
    const again = await callA("RecallMemory", { query: "address" });
    expect(lines(again)).toHaveLength(1);
    expect(lines(again)[0]).toContain("via Versions B");
    const second = await callA("UpdateMemory", { action: "forget", type: "user_profile", id: idOf(again, "Ash Court"), fact: "The owner's address is 3 Ash Court." });
    expect(second).toStartWith("Forgot");
    // B's earlier versions went with it.
    expect(lines(await callA("RecallMemory", { query: "address", includeHistory: true }))).toHaveLength(0);
    expect(lines(await callB("RecallMemory", { action: "open", path: "/me/profile", includeHistory: true }))).toHaveLength(0);
    expect(await db.memoryFact.count({ where: { fact: { contains: "The owner's address is" } } })).toBe(0);
    expect(await promptFacts(h, b)).not.toContain("address");
  },
  300_000
);

dbIt(
  "group chats can't read or change user memory; the bot's own memory, including what it learned in direct chats, still works there",
  async (h) => {
    const { db } = h;
    const a = await h.bot("Room A"), b = await h.bot("Room B");
    const group = await h.channel({ kind: "group", name: "Journey room", members: { create: [{ botId: a.id, ordinal: 0 }, { botId: b.id, ordinal: 1 }] } });
    const { typed, started } = kit(h, [a, b]);
    const home = await typed(a);
    const profile = "The owner's passport number is ROOM-9041.";
    expect(await home("UpdateMemory", { action: "write", type: "user_profile", fact: profile })).toStartWith("Remembered");
    expect(await home("UpdateMemory", { action: "write", type: "user_profile", fact: "The owner renewed passport ROOM-9041 in May." })).toStartWith("Remembered");
    expect(await home("UpdateMemory", { action: "write", type: "behavior", fact: "Use a dateline ROOM-RULE." })).toStartWith("Remembered");
    expect(await home("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/room-project", fact: "Room project uses cobalt ROOM-PROJ." })).toStartWith("Remembered");
    const profileId = idOf(await home("RecallMemory", { action: "open", path: "/me/profile" }), "ROOM-9041")!;
    const homeCursor = (await home("RecallMemory", { action: "list", limit: 1 })).match(/Next cursor: (\S+)/)?.[1];

    for (const room of [await typed(a, group.id), await started(a, { origin: "group", type: "group.message", channelId: group.id })]) {
      const leaks: string[] = [];
      for (const request of [
        { query: "passport ROOM-9041" },
        { query: "ROOM-9041", includeHistory: true },
        { query: "passport", type: "user_profile" },
        { query: "passport", type: "shared_profile" },
        { query: "passport", type: "shared_journal" },
        { query: "passport", path: "/me/profile" },
        { query: "passport", path: "/me" },
        { action: "open", path: "/me/profile" },
        { action: "open", path: "/me/profile", includeHistory: true },
        { action: "open", path: "/me/journal" },
        { action: "list", path: "/me" },
        { action: "list", path: "/me/profile" },
        { action: "list", type: "user_profile" },
        { action: "list" },
        { action: "list", includeHistory: true },
        { action: "list", limit: 1, cursor: homeCursor },
      ]) {
        const result = await room("RecallMemory", request);
        if (lines(result).some((line) => line.includes("ROOM-9041"))) leaks.push(`${JSON.stringify(request)} -> ${result}`);
      }
      expect(leaks).toEqual([]);
      // Changes: write, correct, forget, by every shared type.
      for (const args of [
        { action: "write", type: "user_profile", fact: "Planted from the room ROOM-PLANT." },
        { action: "write", type: "shared_profile", fact: "Planted from the room ROOM-PLANT." },
        { action: "write", type: "shared_journal", fact: "Planted from the room ROOM-PLANT." },
        { action: "replace", type: "user_profile", id: profileId, fact: "The owner's passport number is ROOM-0000." },
        { action: "replace", type: "profile", id: profileId, fact: "The owner's passport number is ROOM-0000." },
        { action: "replace", type: "behavior", id: profileId, fact: "The owner's passport number is ROOM-0000." },
        { action: "forget", type: "user_profile", fact: profile },
        { action: "forget", type: "user_profile", id: profileId, fact: profile },
        { action: "forget", type: "shared_profile", fact: profile },
        { action: "forget", type: "profile", id: profileId, fact: profile },
      ]) {
        const result = await room("UpdateMemory", args);
        expect([args, /^THROW|Not saved/.test(result)]).toEqual([args, true]);
      }
      expect(await db.memoryFact.count({ where: { fact: { contains: "ROOM-PLANT" } } })).toBe(0);
      expect(await db.memoryFact.count({ where: { fact: { contains: "ROOM-0000" } } })).toBe(0);
      expect(await db.memoryFact.count({ where: { id: profileId, supersededAt: null } })).toBe(1);
      // The dream log is for the direct chat.
      expect(await room("RecallMemory", { action: "dreams" })).toStartWith("THROW");
      // The bot's own memory: what it learned in the direct chat is here too.
      expect(lines(await room("RecallMemory", { query: "dateline" }))).toHaveLength(1);
      expect(lines(await room("RecallMemory", { action: "open", path: "/bot/workstream/room-project" }))).toHaveLength(1);
    }
    // The room's prompt carries the rule but not the profile.
    const roomPrompt = await promptFacts(h, a, group.id);
    expect(roomPrompt).toContain("ROOM-RULE");
    expect(roomPrompt).not.toContain("ROOM-9041");
    // A fact one bot saves in a room is in its own direct chat, not the peer's.
    const room = await typed(a, group.id);
    expect(await room("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/beacon", fact: "The lighthouse signal is BEACON-552." })).toStartWith("Remembered");
    expect(lines(await (await typed(a))("RecallMemory", { query: "lighthouse BEACON-552" }))).toHaveLength(1);
    expect(lines(await (await typed(b))("RecallMemory", { query: "lighthouse BEACON-552" }))).toHaveLength(0);
    expect(lines(await (await typed(b, group.id))("RecallMemory", { query: "lighthouse BEACON-552" }))).toHaveLength(0);
    // Forgetting a rule in the direct chat keeps it out of group chats.
    expect(await (await typed(a))("UpdateMemory", { action: "forget", type: "behavior", fact: "Use a dateline ROOM-RULE." })).toStartWith("Forgot");
    expect(await promptFacts(h, a, group.id)).not.toContain("ROOM-RULE");
    expect(lines(await room("RecallMemory", { query: "dateline" }))).toHaveLength(0);
  },
  300_000
);
