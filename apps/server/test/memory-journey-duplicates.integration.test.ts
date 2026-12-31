// Saving through the memory tools: duplicates within a file, names that normalize to one
// file, and where a save lands by default.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { idOf, kit, lines, promptFacts } from "./memory-journey-kit";

dbIt(
  "duplicates: one sentence is one fact per file; case and spaces do not matter, a missing period does; other files accept it",
  async (h) => {
    const bot = await h.bot("Duplicate bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const path = "/bot/workstream/larch";
    const fact = "The Larch ticket is KEL-371.";
    const write = (target: string, text: string, type = "workstream") => call("UpdateMemory", { action: "write", type, path: target, fact: text });
    expect(await write(path, fact)).toStartWith("Remembered");
    for (const variant of [fact, "the larch TICKET is kel-371.", "The   Larch  ticket is   KEL-371.", "  The Larch ticket is KEL-371.  ", "The Larch ticket\nis KEL-371."]) {
      const again = await write(path, variant);
      expect([variant, again.startsWith("Not saved")]).toEqual([variant, true]);
    }
    // A missing period makes it a distinct fact.
    expect(await write(path, "The Larch ticket is KEL-371")).toStartWith("Remembered");
    expect(lines(await call("RecallMemory", { action: "open", path }))).toHaveLength(2);
    // The same sentence in another project, a place, a person and the rules: all accepted.
    expect(await write("/bot/workstream/maple", fact)).toStartWith("Remembered");
    expect(await write("/bot/place/larch", fact, "world")).toStartWith("Remembered");
    expect(await write("/bot/person/larch", fact, "world")).toStartWith("Remembered");
    expect(await call("UpdateMemory", { action: "write", type: "behavior", fact })).toStartWith("Remembered");
    // Removing one leaves the others accessible.
    expect(await call("UpdateMemory", { action: "forget", type: "workstream", path, fact })).toStartWith("Forgot");
    const left = lines(await call("RecallMemory", { query: "KEL-371." }));
    expect(left.filter((line) => line.includes(fact))).toHaveLength(4);
    expect(lines(await call("RecallMemory", { action: "open", path })).map((line) => line.includes("KEL-371 ["))).toEqual([true]);
    // Forgetting a file's only fact by its lowercased text leaves the file with no facts.
    expect(await call("UpdateMemory", { action: "forget", type: "workstream", path: "/bot/workstream/maple", fact: fact.toLowerCase() })).toStartWith("Forgot");
    expect(lines(await call("RecallMemory", { action: "open", path: "/bot/workstream/maple" }))).toHaveLength(0);
    expect(lines(await call("RecallMemory", { action: "list", path: "/bot/workstream" })).some((line) => line.includes("/bot/workstream/maple"))).toBe(false);
  },
  300_000
);

dbIt(
  "names normalize to one file: Fog Finch and Fog-Finch, Café / Étude 42 and Cafe Etude 42; a person and a place stay separate",
  async (h) => {
    const bot = await h.bot("Names bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const save = (type: string, path: string, fact: string) => call("UpdateMemory", { action: "write", type, path, fact });
    expect(await save("workstream", "/bot/workstream/Fog Finch", "Fog fact one.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/Fog-Finch", "Fog fact two.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/fog_finch", "Fog fact three.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/Café / Étude 42", "Cafe fact one.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/Cafe Etude 42", "Cafe fact two.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/Café Étude 42", "Cafe fact three.")).toStartWith("Remembered");
    const fog = lines(await call("RecallMemory", { action: "open", path: "/bot/workstream/FOG FINCH" }));
    expect(fog.length).toBeGreaterThanOrEqual(2);
    expect(fog.filter((line) => /Fog fact (one|two)\./.test(line))).toHaveLength(2);
    const cafe = lines(await call("RecallMemory", { action: "open", path: "/bot/workstream/cafe-etude-42" }));
    expect(cafe).toHaveLength(3);
    // The same sentence written through either spelling of the name is a duplicate.
    expect(await save("workstream", "/bot/workstream/Fog-Finch", "FOG  fact one.")).toStartWith("Not saved");
    // Composed and decomposed accents are the same text.
    expect(await save("workstream", "/bot/workstream/unicode", "Café opens at nine.")).toStartWith("Remembered");
    expect(await save("workstream", "/bot/workstream/unicode", "Café opens at nine.")).toStartWith("Not saved");
    // A person and a place both named Rin Vale stay separate; organizations have their own folder.
    expect(await save("world", "/bot/person/Rin Vale", "Rin Vale is the printer's contact.")).toStartWith("Remembered");
    expect(await save("world", "/bot/place/Rin Vale", "Rin Vale is a town near the coast.")).toStartWith("Remembered");
    expect(await save("world", "/bot/organization/Rin Vale", "Rin Vale is a paper supplier.")).toStartWith("Remembered");
    const person = lines(await call("RecallMemory", { action: "open", path: "/bot/person/rin-vale" }));
    const place = lines(await call("RecallMemory", { action: "open", path: "/bot/place/rin-vale" }));
    const organization = lines(await call("RecallMemory", { action: "open", path: "/bot/organization/rin-vale" }));
    expect([person.length, place.length, organization.length]).toEqual([1, 1, 1]);
    expect(person[0]).toContain("contact");
    expect(place[0]).toContain("town");
    expect(organization[0]).toContain("supplier");
    // Folders list their files only.
    const people = lines(await call("RecallMemory", { action: "list", path: "/bot/person" }));
    expect(people).toHaveLength(1);
    const world = lines(await call("RecallMemory", { action: "list", type: "world" }));
    expect(world).toHaveLength(3);
    // Named files are retrieved on demand: none of this is in the next prompt.
    const prompt = await promptFacts(h, bot);
    expect(prompt).not.toContain("Rin Vale");
    expect(prompt).not.toContain("Fog fact");
  },
  300_000
);

dbIt(
  "defaults: a save without sharing goes to the bot's own memory; standing instructions land in /bot/rules; the profile is shared",
  async (h) => {
    const a = await h.bot("Default A"), b = await h.bot("Default B");
    const { typed } = kit(h, [a, b]);
    const callA = await typed(a), callB = await typed(b);
    expect(await callA("UpdateMemory", { action: "write", type: "behavior", fact: "Lead with decisions, then blockers." })).toStartWith("Remembered");
    expect(await callA("UpdateMemory", { action: "write", type: "user_profile", fact: "The owner is in the Pacific time zone." })).toStartWith("Remembered");
    const rules = lines(await callA("RecallMemory", { action: "open", path: "/bot/rules" }));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toContain("Lead with decisions");
    // B: the profile yes, A's rule no.
    expect(lines(await callB("RecallMemory", { action: "open", path: "/bot/rules" }))).toHaveLength(0);
    expect(lines(await callB("RecallMemory", { query: "decisions blockers" }))).toHaveLength(0);
    const profile = lines(await callB("RecallMemory", { action: "open", path: "/me/profile" }));
    expect(profile).toHaveLength(1);
    expect(profile[0]).toContain("Pacific time zone");
    expect(profile[0]).toContain("via Default A");
    const promptA = await promptFacts(h, a), promptB = await promptFacts(h, b);
    expect(promptA).toContain("Lead with decisions");
    expect(promptA).toContain("Pacific time zone");
    expect(promptB).toContain("Pacific time zone");
    expect(promptB).not.toContain("Lead with decisions");

    // Both bots save the same shared sentence through the tool: recall shows it once.
    const twin = "The owner's office is on Alder Street.";
    await callA("UpdateMemory", { action: "write", type: "user_profile", fact: twin });
    await callB("UpdateMemory", { action: "write", type: "user_profile", fact: twin });
    const seen = lines(await callA("RecallMemory", { action: "open", path: "/me/profile" })).filter((line) => line.includes("Alder"));
    expect(seen).toHaveLength(1);
  },
  300_000
);

dbIt(
  "a repeated sentence is rejected with a short identifier of the record that already holds it",
  async (h) => {
    const bot = await h.bot("Duplicate id bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const path = "/bot/workstream/larch";
    const fact = "The Larch ticket is KEL-371.";
    expect(await call("UpdateMemory", { action: "write", type: "workstream", path, fact })).toStartWith("Remembered");
    const id = idOf(await call("RecallMemory", { action: "open", path }), "KEL-371")!;
    const again = await call("UpdateMemory", { action: "write", type: "workstream", path, fact });
    expect(again).toStartWith("Not saved");
    // Any identifier of the existing record would do: the full id or a prefix of it.
    expect({ reply: again, namesTheRecord: again.includes(id) || again.includes(id.slice(0, 8)) }).toEqual({ reply: again, namesTheRecord: true });
  },
  120_000
);
