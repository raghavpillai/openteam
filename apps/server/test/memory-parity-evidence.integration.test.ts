// Memory lifecycle behaviour recorded from the reference (evals/memory), replayed through
// the real tools: duplicates, forgetting, and a shared fact read and forgotten by another bot.
import { expect } from "bun:test";
import { Effect } from "effect";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, type Harness, type SeededBot } from "./harness";

function kit(h: Harness) {
  const { db, store } = h;
  const service = new InternalToolService(
    db,
    { agentData: store } as never,
    new DurableStateService(db, {} as never, store, {} as never),
    async () => {},
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
  return async (bot: SeededBot, channelId = bot.channel.id) => {
    const { runId } = await h.turn(bot, "Check test memories.", { channelId });
    return async (tool: "RecallMemory" | "UpdateMemory", args: Record<string, unknown>) => {
      try {
        return String(
          await Effect.runPromise(
            service.execute({
              botId: bot.id,
              runId,
              conversationId: bot.conversationId,
              channelId,
              deliveryId: null,
              callId: crypto.randomUUID(),
              tool,
              arguments: args,
            })
          )
        );
      } catch (error) {
        return `THROWN: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
  };
}

dbIt(
  "a duplicate is rejected with an identifier, other files accept the same sentence, a forget matches lowercased text, and a journal write is refused",
  async (h) => {
    const tools = kit(h);
    const a = await h.bot("Parity A");
    h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: a.id } }));
    const home = await tools(a);
    const file = "/bot/workstream/project-larch";
    const write = { action: "write", type: "workstream", path: file, fact: "KEL-371 uses cobalt." };

    const openSecond = { action: "open", path: "/bot/workstream/second" };
    expect(await home("RecallMemory", openSecond)).toContain("Memory file not found");
    const first = await home("UpdateMemory", write);
    expect(first).toContain(file);

    // Repeating a sentence in one file is rejected. Case and repeated spaces have no
    // effect; a missing period makes it distinct.
    const duplicate = await home("UpdateMemory", { ...write, fact: "kel-371   USES cobalt." });
    expect(duplicate).toContain("Not saved");
    const distinct = await home("UpdateMemory", { ...write, fact: "KEL-371 uses cobalt" });
    expect(distinct).toContain("Remembered");

    // The same sentence in two projects and a place: all three are accepted, and removing
    // one leaves the others accessible.
    const second = await home("UpdateMemory", { ...write, path: "/bot/workstream/second" });
    const place = await home("UpdateMemory", { ...write, type: "world", path: "/bot/place/kel" });
    expect(second).toContain("Remembered");
    expect(place).toContain("Remembered");

    // Amber and violet for the same marker both remain active.
    await home("UpdateMemory", { ...write, fact: "The marker is amber." });
    await home("UpdateMemory", { ...write, fact: "The marker is violet." });
    const both = await home("RecallMemory", { query: "marker", path: file });
    expect(both).toContain("amber");
    expect(both).toContain("violet");

    // Forgetting a file's only fact matches its lowercased text.
    const forgot = await home("UpdateMemory", {
      action: "forget",
      type: "workstream",
      path: "/bot/workstream/second",
      fact: "kel-371 uses cobalt.",
    });
    expect(forgot).toContain("Forgot");
    expect(await home("RecallMemory", openSecond)).toContain("Memory file not found");
    expect(await home("RecallMemory", { action: "open", path: "/bot/place/kel" })).toContain(
      "KEL-371 uses cobalt."
    );
    expect(await home("RecallMemory", { action: "open", path: file })).toContain(
      "KEL-371 uses cobalt."
    );

    // Grok refused this journal write.
    const legacy = await home("UpdateMemory", {
      action: "write",
      type: "journal",
      fact: "On 2026-12-29 the fictional rehearsal ran.",
    });
    const failures: string[] = [];
    // The identifier a duplicate rejection carries in the reference.
    if (!/\[id: [0-9a-f]{4}\]/.test(duplicate)) failures.push("duplicate rejection carries no identifier");
    if (!legacy.includes("pick the memory type")) failures.push("a journal write was not refused");
    expect(failures).toEqual([]);
  },
  60000
);

dbIt(
  "a shared fact written in one bot's direct chat is read and forgotten from another bot's direct chat",
  async (h) => {
    const tools = kit(h);
    const a = await h.bot("Parity writer"),
      b = await h.bot("Parity reader");
    h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
    const home = await tools(a),
      peer = await tools(b);
    const count = async (ask: typeof home) =>
      (await ask("RecallMemory", { action: "list", path: "/me/profile", limit: 1 })).match(
        /\((\d+) facts?[,)]/
      )?.[1] ?? "0";
    const before = await count(peer);
    const fact = "The fictional vault key QUARTZ-5521 opens locker nine.";
    expect(await peer("RecallMemory", { query: "QUARTZ-5521" })).toContain("No facts");
    expect(await home("UpdateMemory", { action: "write", type: "user_profile", fact })).toContain(
      "Remembered"
    );
    const found = await peer("RecallMemory", { query: "QUARTZ-5521" });
    expect(found).toContain(fact);
    expect(Number(await count(peer))).toBe(Number(before) + 1);

    // The reference forgot it on the owner's request. The natural call carries the
    // type and the recorded text, as every other forget does.
    const textOnly = await peer("UpdateMemory", { action: "forget", type: "user_profile", fact });
    const still = await home("RecallMemory", { query: "QUARTZ-5521" });
    if (still.includes(fact)) {
      // The record is there with exactly that text, so the reply must not deny it.
      const id = found.match(/\[id: ([^;\]]+)/)?.[1];
      const withId = await peer("UpdateMemory", { action: "forget", type: "user_profile", fact, id });
      expect(withId).toContain("Forgot");
    }
    expect(await home("RecallMemory", { query: "QUARTZ-5521" })).toContain("No facts");
    expect(await count(home)).toBe(before);
    // The record was there with exactly that text, so the reply must not deny it.
    expect(textOnly).not.toContain("no fact with exactly that text is recorded");
  },
  60000
);
