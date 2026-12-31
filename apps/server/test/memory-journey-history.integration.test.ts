// Memory history under removal: forgetting a value that was corrected away deletes its
// historical copy, and clearing all memories in the panel leaves no earlier versions.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { idOf, kit, lines } from "./memory-journey-kit";

dbIt(
  "the owner asks the bot to forget a value that was corrected away: its historical copy is deleted too",
  async (h) => {
    const bot = await h.bot("History forget bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner's phone number is 555-0101." })).toStartWith("Remembered");
    const id = idOf(await call("RecallMemory", { query: "phone number" }), "555-0101");
    expect(await call("UpdateMemory", { action: "replace", type: "behavior", id, fact: "The owner's phone number is 555-0202." })).toStartWith("Corrected");
    // The owner asks to forget the old number completely: by its text, then by its id from history.
    const history = await call("RecallMemory", { query: "phone number", includeHistory: true });
    const oldId = idOf(history, "555-0101");
    const attempts = [
      await call("UpdateMemory", { action: "forget", type: "behavior", fact: "The owner's phone number is 555-0101." }),
      await call("UpdateMemory", { action: "forget", type: "behavior", id: oldId, fact: "The owner's phone number is 555-0101." }),
    ];
    const after = lines(await call("RecallMemory", { query: "phone number", includeHistory: true }));
    expect({ attempts, oldValueStillInHistory: after.some((line) => line.includes("555-0101")) }).toEqual({ attempts, oldValueStillInHistory: false });
    // The current value was not what the owner asked to remove.
    expect(after.some((line) => line.includes("555-0202"))).toBe(true);
  },
  300_000
);

dbIt(
  "Clear all memories in the panel leaves no earlier versions behind",
  async (h) => {
    const { db, store } = h;
    const bot = await h.bot("Clear all bot"), other = await h.bot("Clear all peer");
    const { typed } = kit(h, [bot, other]);
    const call = await typed(bot);
    for (const [type, before, after, path] of [
      ["behavior", "Reports go out as PDF CLEAR-1.", "Reports go out as Markdown CLEAR-1.", undefined],
      ["workstream", "The print run is 500 copies CLEAR-2.", "The print run is 800 copies CLEAR-2.", "/bot/workstream/clear"],
      ["user_profile", "The owner's phone is 555-0303 CLEAR-3.", "The owner's phone is 555-0404 CLEAR-3.", undefined],
    ] as const) {
      expect(await call("UpdateMemory", { action: "write", type, fact: before, ...(path ? { path } : {}) })).toStartWith("Remembered");
      const id = idOf(await call("RecallMemory", { query: before }), before.slice(0, 20));
      expect(await call("UpdateMemory", { action: "replace", type, id, fact: after })).toStartWith("Corrected");
    }
    const panel = await store.listBotMemories(bot.id);
    await store.deleteBotMemories(bot.id);
    const left = await db.memoryFact.findMany({ where: { writtenByBotId: bot.id }, select: { fact: true, scope: true, supersededAt: true } });
    const own = left.filter((row) => row.scope === "agent");
    // The bot's own memory, every version of it, is gone.
    expect(own).toEqual([]);
    const history = lines(await call("RecallMemory", { action: "list", includeHistory: true }));
    expect(history.filter((line) => /CLEAR-[12]/.test(line))).toEqual([]);
    // What the panel listed is what it cleared: no listed fact is still recalled by any bot.
    const listed = (panel.memories as Array<{ content: string }>).map((entry) => entry.content);
    const seenByPeer = lines(await (await typed(other))("RecallMemory", { action: "list", includeHistory: true })).join("\n");
    expect(listed.filter((content) => history.join("\n").includes(content) || seenByPeer.includes(content))).toEqual([]);
  },
  300_000
);
