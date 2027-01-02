// The owner corrects a shared profile fact through a bot that did not save it: the old
// value leaves normal recall and both bots' next prompts.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { editableIdOf, kit, lines, promptFacts } from "./memory-journey-kit";

dbIt(
  "a shared fact corrected through a bot that did not save it leaves only the corrected value in recall and the next prompts, and a refused replace says who may replace it",
  async (h) => {
    const a = await h.bot("Writer bot"), b = await h.bot("Other bot");
    const { typed } = kit(h, [a, b]);
    const callA = await typed(a), callB = await typed(b);
    const old = "The owner's office is on Alder Street.";
    const corrected = "The owner's office is on Birch Street.";
    expect(await callA("UpdateMemory", { action: "write", type: "user_profile", fact: old })).toStartWith("Remembered");

    // B recalls the active fact's id (the editable id when one is shown), then replaces by
    // that id with the corrected fact and its memory type.
    const seen = await callB("RecallMemory", { query: "office" });
    expect(lines(seen)).toHaveLength(1);
    expect(lines(seen)[0]).toContain("active");
    const id = editableIdOf(seen, "Alder Street");
    const replaced = await callB("UpdateMemory", { action: "replace", type: "user_profile", id, fact: corrected });
    const notes: string[] = [];
    if (!replaced.startsWith("Corrected")) {
      // An assistant can replace only its own records, so a refusal is allowed. It must say so:
      // the id it was given is the active one RecallMemory just returned.
      if (/unavailable or already superseded/.test(replaced)) notes.push(`the refusal misdescribes an active fact another assistant saved: ${replaced}`);
      if (!/another assistant recorded that fact and only that assistant can replace it/.test(replaced)) notes.push(`the refusal does not say who can replace the fact: ${replaced}`);
      // What the refusal and the bot's own instructions tell it to do next, because the owner asked
      // in this direct chat: forget the other copy with its id and exact text, then save the
      // corrected fact as its own user_profile.
      expect(await callB("UpdateMemory", { action: "forget", type: "user_profile", id, fact: old })).toBe(`Forgot from shared user memory: ${old}`);
      expect(await callB("UpdateMemory", { action: "write", type: "user_profile", fact: corrected })).toStartWith("Remembered");
    }
    // Whatever route was taken, the owner corrected the fact. Normal recall and the next prompts:
    const recallA = lines(await callA("RecallMemory", { action: "open", path: "/me/profile" }));
    const recallB = lines(await callB("RecallMemory", { query: "office" }));
    const promptA = await promptFacts(h, a), promptB = await promptFacts(h, b);
    expect({
      notes,
      correctedIsRecalled: recallA.some((line) => line.includes("Birch Street")) && recallB.some((line) => line.includes("Birch Street")),
      oldStillRecalled: [...recallA, ...recallB].filter((line) => line.includes("Alder Street")).length > 0,
      oldStillInNextPrompts: promptA.includes("Alder Street") || promptB.includes("Alder Street"),
    }).toEqual({ notes: [], correctedIsRecalled: true, oldStillRecalled: false, oldStillInNextPrompts: false });
  },
  300_000
);
