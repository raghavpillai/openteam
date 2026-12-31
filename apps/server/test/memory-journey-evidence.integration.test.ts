// Which memory changes make queued exchanges stale for the overnight review, and a few
// tool behaviours beside it: cross-writer profile removal, correction by id, search, the dream log's limit.
import { expect } from "bun:test";
import { dbIt, type Harness, type SeededBot } from "./harness";
import { exchange, idOf, kit, lines, reviewer } from "./memory-journey-kit";

const at = (iso: string) => new Date(iso);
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
  "a correction, a forget or a panel deletion makes older queued exchanges stale for the overnight review; a plain save does not",
  async (h) => {
    await utc(h);
    const { db, store } = h;
    const names = ["control", "own plain save", "another bot's plain shared save", "own correction", "another bot's shared correction", "own forget", "deleted in the panel"] as const;
    const bots: Record<string, SeededBot> = {};
    for (const name of names) bots[name] = await h.bot(name);
    const helper = await h.bot("Helper bot");
    const { typed } = kit(h, [...Object.values(bots), helper]);
    // Each bot starts with one fact; the helper holds a shared fact.
    for (const name of names) await store.writeMemory(bots[name]!.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: `Seed fact for ${name}.`, at: at("2032-03-01T00:00:00Z") });
    const sharedSeed = await store.writeMemory(helper.id, { scope: "user", tier: "profile", path: "/me/profile", fact: "The owner's seed shared fact.", at: at("2032-03-01T00:00:00Z") });
    // An exchange completes in every direct chat and waits for the night.
    for (const name of names) await exchange(h, bots[name]!, `First exchange for ${name} EVIDENCE-ONE.`, { completedAt: at("2032-03-10T10:00:00Z"), reply: "Noted." });
    // Later the same day, memory changes in different ways.
    const finish = (bot: SeededBot) => db.run.updateMany({ where: { botId: bot.id, status: "running" }, data: { status: "completed", completedAt: at("2032-03-10T12:00:00Z") } });
    const tool = async (bot: SeededBot, args: Record<string, unknown>) => {
      const call = await typed(bot);
      const result = await call("UpdateMemory", args);
      await finish(bot);
      return result;
    };
    const seedId = async (bot: SeededBot) => String(idOf(await (await typed(bot))("RecallMemory", { query: "Seed fact" }), "Seed fact"));
    expect(await tool(bots["own plain save"]!, { action: "write", type: "behavior", fact: "A new unrelated rule." })).toStartWith("Remembered");
    expect(await tool(helper, { action: "write", type: "user_profile", fact: "A new unrelated shared fact." })).toStartWith("Remembered");
    const correctionBot = bots["own correction"]!;
    const correctionId = await seedId(correctionBot);
    await finish(correctionBot);
    expect(await tool(correctionBot, { action: "replace", type: "behavior", id: correctionId, fact: "Seed fact for own correction, corrected." })).toStartWith("Corrected");
    expect(await tool(bots["own forget"]!, { action: "forget", type: "behavior", fact: "Seed fact for own forget." })).toStartWith("Forgot");
    const panel = await store.listBotMemories(bots["deleted in the panel"]!.id);
    await store.deleteBotMemories(bots["deleted in the panel"]!.id, (panel.memories as Array<{ id: string }>)[0]!.id);
    // A second exchange after the change.
    for (const name of names) await exchange(h, bots[name]!, `Second exchange for ${name} EVIDENCE-TWO.`, { completedAt: at("2032-03-10T14:00:00Z"), reply: "Noted." });

    const read: Record<string, string> = {};
    const memory = reviewer(h, ({ prompt, kind }) => {
      if (kind !== "dream") return "NONE";
      const name = names.find((entry) => prompt.includes(`exchange for ${entry} EVIDENCE`));
      if (name) read[name] = [prompt.includes("EVIDENCE-ONE") ? "one" : "", prompt.includes("EVIDENCE-TWO") ? "two" : ""].filter(Boolean).join("+");
      return "NONE";
    });
    for (let scan = 0; scan < 10; scan++) await memory.reviewMemoryDreams(at("2032-03-11T03:00:00Z"));
    const first = { ...read };
    // The helper's shared correction happens the next day; a third night shows its effect.
    for (const name of ["control", "another bot's shared correction"] as const) await exchange(h, bots[name]!, `Third exchange for ${name} EVIDENCE-ONE.`, { completedAt: at("2032-03-11T10:00:00Z"), reply: "Noted." });
    expect(await tool(helper, { action: "replace", type: "user_profile", id: sharedSeed.id, fact: "The owner's seed shared fact, corrected." })).toStartWith("Corrected");
    for (const name of names) delete read[name];
    for (let scan = 0; scan < 10; scan++) await memory.reviewMemoryDreams(at("2032-03-12T03:00:00Z"));
    expect({ first, afterSharedCorrection: { ...read } }).toEqual({
      first: {
        control: "one+two",
        "own plain save": "one+two",
        "another bot's plain shared save": "one+two",
        "own correction": "two",
        "another bot's shared correction": "one+two",
        "own forget": "two",
        "deleted in the panel": "two",
      },
      // Shared memory is every bot's: a correction there makes older evidence stale for all of them.
      afterSharedCorrection: {},
    });
  },
  600_000
);

dbIt(
  "a shared profile entry is removable across writers, a world fact is corrected by id alone, search matches path words and a literal fragment, and the dream log honours its limit",
  async (h) => {
    const { db, store } = h;
    const a = await h.bot("Misc A"), b = await h.bot("Misc B");
    const { typed } = kit(h, [a, b]);
    const call = await typed(a);
    // A profile entry another bot saved.
    const entry = await store.writeMemory(b.id, { scope: "user", tier: "profile", path: "/me/profile", fact: "The owner started at Acme in May MISC-1." });
    const seen = await call("RecallMemory", { query: "Acme MISC-1" });
    expect(lines(seen)).toHaveLength(1);
    const type = lines(seen)[0]!.match(/\[(\w+) via/)?.[1];
    expect(await call("UpdateMemory", { action: "forget", type, id: idOf(seen, "MISC-1"), fact: "The owner started at Acme in May MISC-1." })).toStartWith("Forgot");
    expect(await db.memoryFact.count({ where: { id: entry.id } })).toBe(0);
    // The id names the file, so correcting a project or entity fact needs no path.
    for (const [folder, name] of [["person", "Rin Vale"], ["place", "Alder Grove"], ["organization", "Paperworks"]] as const) {
      const path = `/bot/${folder}/${name}`;
      expect(await call("UpdateMemory", { action: "write", type: "world", path, fact: `${name} was first noted in March.` })).toStartWith("Remembered");
      const opened = await call("RecallMemory", { action: "open", path });
      expect(await call("UpdateMemory", { action: "replace", type: "world", id: idOf(opened, name), fact: `${name} was first noted in April.` })).toStartWith("Corrected");
      const after = lines(await call("RecallMemory", { action: "open", path }));
      expect(after).toHaveLength(1);
      expect(after[0]).toContain("April");
      expect(after[0]).toContain(`/bot/${folder}/`);
    }
    // Search ranks matching terms from the path and text, and falls back to a literal
    // substring when nothing scores.
    expect(await call("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/green-finch", fact: "Print on recycled paper." })).toStartWith("Remembered");
    expect(await call("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/tide-panel", fact: "Use cobalt ink." })).toStartWith("Remembered");
    const byPath = lines(await call("RecallMemory", { query: "green finch" }));
    expect(byPath).toHaveLength(1);
    expect(byPath[0]).toContain("recycled paper");
    const fragment = lines(await call("RecallMemory", { query: "ecycle" }));
    expect(fragment).toHaveLength(1);
    expect(fragment[0]).toContain("recycled paper");
    expect(lines(await call("RecallMemory", { query: "ecycle zxvv" }))).toHaveLength(0);
    expect(lines(await call("RecallMemory", { query: "COBALT INK" }))).toHaveLength(1);
    // The dream log returns as many nights as its limit asks for.
    for (let n = 1; n <= 25; n++)
      await db.memoryDream.create({ data: { botId: a.id, localDay: `2031-02-${String(n).padStart(2, "0")}`, status: "completed", turns: n, added: 1, startedAt: at(`2031-02-${String(n).padStart(2, "0")}T03:00:00Z`), finishedAt: at(`2031-02-${String(n).padStart(2, "0")}T03:01:00Z`) } });
    const ten = await call("RecallMemory", { action: "dreams", limit: 10 });
    const days = (text: string) => [...text.matchAll(/2031-02-(\d\d)/g)].map((match) => Number(match[1]));
    expect(new Set(days(ten)).size).toBe(10);
    // Newest first, like every other list.
    expect([...new Set(days(ten))]).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
    const standard = await call("RecallMemory", { action: "dreams" });
    expect(new Set(days(standard)).size).toBe(20);
    for (const limit of [0, 51, 1000]) expect([limit, new Set(days(await call("RecallMemory", { action: "dreams", limit }))).size]).toEqual([limit, 20]);
  },
  600_000
);
