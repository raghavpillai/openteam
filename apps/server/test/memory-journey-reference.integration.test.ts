// The example calls in the memory tool reference of docs/usage/memory.md, made in a typed
// owner turn in the bot's direct chat, and what the path layout refuses.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { cursorOf, idOf, kit, lines } from "./memory-journey-kit";

dbIt(
  "every example call in the memory tool reference works as written",
  async (h) => {
    const bot = await h.bot("Reference bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);

    // Save a standing instruction
    const rule = await call("UpdateMemory", { action: "write", type: "behavior", fact: "Lead with decisions." });
    expect(rule).not.toContain("THROW");
    expect(rule).not.toContain("Not saved");
    expect(rule).toContain("Lead with decisions.");
    expect(rule).toContain("/bot/rules");

    // Save a project fact
    const project = await call("UpdateMemory", {
      action: "write",
      type: "workstream",
      path: "/bot/workstream/green-finch",
      fact: "Print on recycled paper.",
    });
    expect(project).not.toContain("THROW");
    expect(project).toContain("/bot/workstream/green-finch");

    // Save a named entity
    const place = await call("UpdateMemory", {
      action: "write",
      type: "world",
      path: "/bot/place/alder-grove",
      fact: "Alder Grove hosts the launch.",
    });
    expect(place).not.toContain("THROW");
    expect(place).toContain("/bot/place/alder-grove");

    // List a folder
    const listed = await call("RecallMemory", { action: "list", path: "/bot/workstream", limit: 10 });
    expect(listed).not.toContain("THROW");
    expect(listed).toContain("Print on recycled paper.");
    expect(listed).not.toContain("Alder Grove hosts");
    expect(listed).not.toContain("Lead with decisions.");

    // Open a file
    const opened = await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" });
    expect(lines(opened)).toHaveLength(1);
    expect(opened).toContain("Print on recycled paper.");
    expect(opened).not.toMatch(/\[id:|; active|editable id:/);

    // Search by date (no action: search is the default)
    const today = new Date();
    const after = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const before = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const searched = await call("RecallMemory", { query: "paper", after, before });
    expect(searched).toContain("Print on recycled paper.");
    expect(lines(searched)).toHaveLength(1);

    // Correct a fact: id from RecallMemory, no path.
    const id = idOf(searched, "Print on recycled paper.");
    expect(id).toBeTruthy();
    const corrected = await call("UpdateMemory", {
      action: "replace",
      type: "workstream",
      id,
      fact: "Print on FSC paper.",
    });
    expect(corrected).not.toContain("THROW");
    expect(corrected).toContain("Print on FSC paper.");
    const reopened = await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" });
    expect(lines(reopened)).toHaveLength(1);
    expect(reopened).toContain("Print on FSC paper.");
    expect(reopened).not.toContain("recycled");

    // Forget a fact
    const forgot = await call("UpdateMemory", {
      action: "forget",
      type: "workstream",
      path: "/bot/workstream/green-finch",
      fact: "Print on FSC paper.",
    });
    expect(forgot).not.toContain("THROW");
    expect(forgot).not.toContain("Not saved");
    // Forgetting the last fact removes the named file.
    const empty = await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" });
    expect(empty).toContain("Memory file not found");
    expect(lines(empty)).toHaveLength(0);
    // A forget permanently deletes the matching fact and the earlier versions it replaced.
    const history = await call("RecallMemory", { query: "paper", includeHistory: true });
    expect(history).not.toContain("recycled");
    expect(history).not.toContain("FSC");

    // Inspect review history
    const dreams = await call("RecallMemory", { action: "dreams", limit: 10 });
    expect(dreams).not.toContain("THROW");
    expect(cursorOf(dreams)).toBeUndefined();
  },
  120_000
);

dbIt(
  "a path outside the layout is an error, and so is opening a folder",
  async (h) => {
    const bot = await h.bot("Layout bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    for (const path of ["/bot/workstreams/x", "/bot/unknown", "/etc/passwd", "/bot/workstream/a/b", "/me/other"]) {
      const opened = await call("RecallMemory", { action: "open", path });
      expect([path, opened.startsWith("THROW")]).toEqual([path, true]);
      const listed = await call("RecallMemory", { action: "list", path });
      expect([path, listed.startsWith("THROW")]).toEqual([path, true]);
      const searched = await call("RecallMemory", { query: "x", path });
      expect([path, searched.startsWith("THROW")]).toEqual([path, true]);
    }
    for (const folder of ["/bot", "/bot/workstream", "/bot/person", "/bot/organization", "/bot/place", "/me"]) {
      const opened = await call("RecallMemory", { action: "open", path: folder });
      expect([folder, opened.startsWith("THROW")]).toEqual([folder, true]);
    }
    // Writes outside the layout are errors too, and save nothing.
    for (const [type, path] of [
      ["workstream", "/bot/place/x"],
      ["workstream", "/bot/workstream"],
      ["world", "/bot/workstream/x"],
      ["world", "/bot/rules"],
      ["behavior", "/bot/workstream/x"],
      ["workstream", "/tmp/x"],
    ] as const) {
      const written = await call("UpdateMemory", { action: "write", type, path, fact: "Layout probe fact." });
      expect([type, path, /^THROW|Not saved/.test(written)]).toEqual([type, path, true]);
    }
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
    for (const path of ["/bot/workstream/none", "/bot/person/none", "/bot/organization/none", "/bot/place/none"]) {
      const result = await call("RecallMemory", { action: "open", path });
      expect(result).toContain(`Memory file not found: ${path}`);
    }
    // Built-in files retain their name when empty.
    for (const path of ["/bot/rules", "/me/profile"]) {
      const opened = await call("RecallMemory", { action: "open", path });
      expect([path, opened.startsWith("THROW"), lines(opened).length]).toEqual([path, false, 0]);
    }
  },
  120_000
);
