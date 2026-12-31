// Corrections through the memory tools: what a replace supersedes, how history reads,
// who may replace a record, and what a forget removes.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { cursorOf, editableIdOf, idOf, kit, lines, promptFacts, type Tool } from "./memory-journey-kit";

/** Every fact line reachable by paging `request` two at a time. */
async function pages(call: Tool, request: Record<string, unknown>) {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const text = await call("RecallMemory", { ...request, limit: 2, ...(cursor ? { cursor } : {}) });
    out.push(...lines(text));
    cursor = cursorOf(text);
    if (!cursor) break;
  }
  return out;
}

dbIt(
  "a chain of corrections: only the newest version is recalled, prompted or listed; history is labeled; forget removes every version",
  async (h) => {
    const { store, db } = h;
    const bot = await h.bot("Chain bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const versions = ["Reports are sent as PDF.", "Reports are sent as Markdown.", "Reports are sent as HTML.", "Reports are sent as plain text."];
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact: versions[0] })).toStartWith("Remembered");
    for (let i = 1; i < versions.length; i++) {
      const found = await call("RecallMemory", { action: "list", path: "/bot/rules" });
      const id = idOf(found, versions[i - 1]!);
      expect(id).toBeTruthy();
      expect(await call("UpdateMemory", { action: "replace", type: "behavior", id, fact: versions[i] })).toStartWith("Corrected");
    }
    const current = versions.at(-1)!;
    // Normal recall, on every page of every action: the newest version only.
    for (const request of [{ action: "open", path: "/bot/rules" }, { action: "list" }, { action: "list", path: "/bot" }, { query: "reports sent" }, { query: "PDF Markdown HTML plain" }]) {
      const seen = await pages(call, request);
      expect([request, seen.filter((line) => line.includes("Reports are sent")).length, seen.some((line) => line.includes(current))]).toEqual([request, 1, true]);
    }
    // Memory history: the earlier versions come back, each explicitly labeled.
    const history = await pages(call, { action: "open", path: "/bot/rules", includeHistory: true });
    for (const old of versions.slice(0, -1)) {
      const line = history.find((entry) => entry.includes(old));
      expect([old, !!line, /superseded/i.test(line ?? "")]).toEqual([old, true, true]);
    }
    expect(/superseded/i.test(history.find((entry) => entry.includes(current)) ?? "superseded")).toBe(false);
    const searchedHistory = await pages(call, { query: "PDF", includeHistory: true });
    expect(searchedHistory.some((line) => line.includes(versions[0]!) && /superseded/i.test(line))).toBe(true);
    // Future memory prompts and the list of bot facts exclude the earlier versions.
    const prompt = await promptFacts(h, bot);
    expect(prompt).toContain(current);
    for (const old of versions.slice(0, -1)) expect(prompt).not.toContain(old);
    const listedFacts = JSON.stringify(await store.listBotMemories(bot.id));
    expect(listedFacts).toContain(current);
    for (const old of versions.slice(0, -1)) expect(listedFacts).not.toContain(old);
    // A superseded id cannot be corrected again.
    const stale = await db.memoryFact.findFirstOrThrow({ where: { writtenByBotId: bot.id, fact: versions[1] } });
    expect(await call("UpdateMemory", { action: "replace", type: "behavior", id: stale.id, fact: "Reports are sent by fax." })).toMatch(/^THROW|Not saved/);
    // A forget permanently deletes the matching fact, its historical copies and the earlier versions it replaced.
    expect(await call("UpdateMemory", { action: "forget", type: "behavior", fact: current })).toStartWith("Forgot");
    expect(await pages(call, { action: "open", path: "/bot/rules", includeHistory: true })).toEqual([]);
    expect(await pages(call, { query: "reports sent PDF Markdown HTML plain text", includeHistory: true })).toEqual([]);
    expect(await db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  },
  300_000
);

dbIt(
  "a correction cannot move a fact between files or into a retired journal type",
  async (h) => {
    const bot = await h.bot("Move bot");
    const call = await kit(h, [bot]).typed(bot);
    const path = "/bot/place/lisbon";
    const fact = "The owner is visiting Lisbon.";
    expect(await call("UpdateMemory", { action: "write", type: "world", path, fact })).toStartWith("Remembered");
    const id = idOf(await call("RecallMemory", { query: "Lisbon" }), "Lisbon");
    for (const type of ["behavior", "journal", "profile", "shared_profile", "shared_journal"]) {
      const moved = await call("UpdateMemory", { action: "replace", type, id, fact: "The owner visited Lisbon in December." });
      expect(moved).toMatch(/^THROW|Not saved/);
    }
    const history = lines(await call("RecallMemory", { query: "Lisbon", includeHistory: true }));
    expect(history).toHaveLength(1);
    expect(history[0]).toContain(fact);
    expect(history[0]).toContain(path);
    expect(await call("UpdateMemory", { action: "forget", type: "world", id, fact })).toStartWith("Forgot");
    expect(lines(await call("RecallMemory", { query: "Lisbon", includeHistory: true }))).toHaveLength(0);
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  },
  300_000
);

dbIt(
  "two unrelated writes do not supersede one another, and write is not a correction",
  async (h) => {
    const bot = await h.bot("Contradiction bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const path = "/bot/workstream/marker";
    for (const fact of ["The marker colour is amber.", "The marker colour is violet."])
      expect(await call("UpdateMemory", { action: "write", type: "workstream", path, fact })).toStartWith("Remembered");
    const listed = lines(await call("RecallMemory", { action: "list", path }));
    expect(listed).toHaveLength(2);
    expect(listed.every((line) => line.includes("active") && !/superseded/i.test(line))).toBe(true);
    // Correct amber by id: violet stays, amber leaves normal recall.
    const id = idOf(listed.join("\n"), "amber");
    expect(await call("UpdateMemory", { action: "replace", type: "workstream", id, fact: "The marker colour is teal." })).toStartWith("Corrected");
    const after = lines(await call("RecallMemory", { action: "open", path })).map((line) => line.match(/colour is (\w+)\./)?.[1]);
    expect(after.sort()).toEqual(["teal", "violet"]);
  },
  120_000
);

dbIt(
  "an assistant can replace only facts in its own memory or its own shard of shared user memory",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Replace A"), b = await h.bot("Replace B");
    const { typed } = kit(h, [a, b]);
    const callA = await typed(a), callB = await typed(b);
    const privateB = await store.writeMemory(b.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: "B always signs off with a haiku." });
    const sharedB = await store.writeMemory(b.id, { scope: "user", tier: "profile", path: "/me/profile", fact: "The owner's dog is called Miso." });
    const unchanged = async () =>
      (await db.memoryFact.findMany({ where: { id: { in: [privateB.id!, sharedB.id!] } }, select: { fact: true, supersededAt: true }, orderBy: { fact: "asc" } }));
    const before = await unchanged();
    for (const [type, id] of [["behavior", privateB.id], ["profile", privateB.id], ["user_profile", privateB.id], ["user_profile", sharedB.id], ["shared_profile", sharedB.id], ["behavior", sharedB.id]] as const) {
      const result = await callA("UpdateMemory", { action: "replace", type, id, fact: "Overwritten by A." });
      expect([type, /^THROW|Not saved/.test(result)]).toEqual([type, true]);
    }
    expect(await unchanged()).toEqual(before);
    expect(await db.memoryFact.count({ where: { fact: "Overwritten by A." } })).toBe(0);
    // B corrects both of its own records.
    expect(await callB("UpdateMemory", { action: "replace", type: "user_profile", id: sharedB.id, fact: "The owner's dog is called Nori." })).toStartWith("Corrected");
    expect(await callB("UpdateMemory", { action: "replace", type: "behavior", id: privateB.id, fact: "B always signs off with a limerick." })).toStartWith("Corrected");
    // A sees the shared correction at once, and not the old value.
    const seen = await callA("RecallMemory", { query: "dog called" });
    expect(lines(seen)).toHaveLength(1);
    expect(seen).toContain("Nori");
    const promptA = await promptFacts(h, a);
    expect(promptA).toContain("Nori");
    expect(promptA).not.toContain("Miso");
    // History of the shared profile is labeled for the other bot too.
    const history = lines(await callA("RecallMemory", { action: "open", path: "/me/profile", includeHistory: true }));
    expect(history.find((line) => line.includes("Miso")) ?? "").toMatch(/superseded/i);
  },
  300_000
);

dbIt(
  "identical shared text from two bots: recall keeps the newer peer copy's date and provenance and exposes the caller's editable id; a correction leaves no trace of the old value in normal recall",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Twin A"), b = await h.bot("Twin B");
    const { typed } = kit(h, [a, b]);
    const callA = await typed(a), callB = await typed(b);
    const text = "The owner's office is on Alder Street.";
    const mine = await store.writeMemory(a.id, { scope: "user", tier: "profile", path: "/me/profile", fact: text, at: new Date("2026-11-02T10:00:00Z") });
    const theirs = await store.writeMemory(b.id, { scope: "user", tier: "profile", path: "/me/profile", fact: text, at: new Date("2026-11-20T10:00:00Z") });
    const seen = await callA("RecallMemory", { action: "list", path: "/me/profile" });
    const line = lines(seen).find((entry) => entry.includes("Alder Street"))!;
    expect(lines(seen)).toHaveLength(1);
    expect(line).toContain("(2026-11-20)");
    expect(line).toContain("via Twin B");
    expect(line).toContain(`[id: ${theirs.id}`);
    expect(line).toContain(`editable id: ${mine.id}`);
    // B owns the newest copy: no separate editable id is needed.
    const seenByB = lines(await callB("RecallMemory", { action: "list", path: "/me/profile" }));
    expect(seenByB).toHaveLength(1);
    expect(seenByB[0]).toContain(`[id: ${theirs.id}`);
    // A corrects with the editable id it was shown.
    const corrected = await callA("UpdateMemory", { action: "replace", type: "user_profile", id: editableIdOf(seen, "Alder Street"), fact: "The owner's office is on Birch Street." });
    expect(corrected).toStartWith("Corrected");
    // An assistant replaces only its own copy. B still holds the old sentence, so the reply must not
    // claim it left recall; it says the other copy remains and how to remove it.
    expect(corrected).toContain("another assistant's copy of it remains and is still recalled");
    expect(corrected).not.toContain("excluded from current recall");
    // The owner asked in this direct chat, so A removes B's copy with its id and exact text.
    const between = await callA("RecallMemory", { action: "list", path: "/me/profile" });
    expect(idOf(between, "Alder Street")).toBe(theirs.id);
    expect(await callA("UpdateMemory", { action: "forget", type: "user_profile", id: theirs.id, fact: text })).toBe(`Forgot from shared user memory: ${text}`);
    // The previous version is now excluded from normal recall and from both bots' future memory prompts.
    const after = await callA("RecallMemory", { action: "list", path: "/me/profile" });
    const problems: string[] = [];
    if (!after.includes("Birch Street")) problems.push("recall lacks the corrected value");
    if (lines(after).some((entry) => entry.includes("Alder Street"))) problems.push(`normal recall still shows the old value: ${lines(after).filter((entry) => entry.includes("Alder")).join(" | ")}`);
    const prompt = await promptFacts(h, a);
    if (prompt.includes("Alder Street")) problems.push(`A's next prompt still shows the old value: ${prompt.split("\n").filter((entry) => entry.includes("Alder")).join(" | ")}`);
    const promptB = await promptFacts(h, b);
    if (promptB.includes("Alder Street")) problems.push(`B's next prompt still shows the old value: ${promptB.split("\n").filter((entry) => entry.includes("Alder")).join(" | ")}`);
    expect(problems).toEqual([]);
  },
  300_000
);
