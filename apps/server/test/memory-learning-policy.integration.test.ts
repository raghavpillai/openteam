import { expect } from "bun:test";
import skills from "../../../packages/messaging/src/prompts/managed-skills.json";
import { dbIt, type Harness } from "./harness";
import { exchange, idOf, kit, lines, reviewer } from "./memory-journey-kit";

const night = new Date("2033-03-03T03:00:00Z");
async function setup(h: Harness) {
  const bot = await h.bot("Memory policy");
  const { typed } = kit(h, [bot]);
  const zone = await h.db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
  h.onClose(async () => {
    await h.db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
    if (zone) await h.db.userTimeZoneSettings.create({ data: zone });
  });
  await h.db.userTimeZoneSettings.upsert({
    where: { id: "global" },
    create: { id: "global", detected: "UTC" },
    update: { detected: "UTC", override: null },
  });
  return { bot, typed };
}

dbIt(
  "shipped purchase, budget and grocery examples write through the real tool and are retrievable",
  async (h) => {
    const bot = await h.bot("Shopping");
    const call = await kit(h, [bot]).typed(bot);
    const examples = skills.skills.flatMap((skill) =>
      [...skill.content.matchAll(/`(\{"action":"write","type":"[^"]+",[^\n`]+\})`/g)].map(
        (match) =>
          JSON.parse(match[1]!) as { type: string; path?: string; fact: string; action: string }
      )
    );
    expect(examples.map((input) => input.path ?? input.type)).toEqual(
      expect.arrayContaining([
        "/bot/workstream/groceries-fresh-basket",
        "behavior",
        "/bot/workstream/purchases",
      ])
    );
    for (const example of examples) {
      expect(await call("UpdateMemory", example)).toStartWith("Remembered");
      const stored = await call("RecallMemory", {
        action: "open",
        path: example.path ?? "/bot/rules",
      });
      expect(stored).toContain(example.fact);
    }
    expect(
      await call("RecallMemory", { query: "Spendlog 202603", path: "/bot/workstream/purchases" })
    ).toContain("order FB107");
  }
);

dbIt(
  "private contacts get secure-form guidance and are absent from tool, turn and dream writes",
  async (h) => {
    const { bot, typed } = await setup(h);
    const sample = [
      "Phone: 202-555-0101.",
      "Home address: 123 Example Lane.",
      "Email: local@example.test.",
    ];
    let calls = 0;
    const memory = reviewer(h, () => {
      calls++;
      return "NONE";
    });
    for (const text of sample) {
      const e = await exchange(h, bot, text, { foreground: true });
      await memory.recordTurnMemory(bot.id, {
        runId: e.runId,
        requirePendingRun: true,
        user: text,
        assistant: "OK",
      });
      await exchange(h, bot, text);
      await exchange(h, bot, "What is the delivery destination on the receipt?", { reply: text });
    }
    await memory.reviewMemoryDreams(night);
    expect(calls).toBe(0);
    expect(
      await h.db.run.count({
        where: { botId: bot.id, OR: [{ memoryDreamPending: true }, { memoryReviewPending: true }] },
      })
    ).toBe(0);

    const call = await typed(bot);
    for (const type of ["behavior", "user_profile"]) {
      const fact = "Keep proposals concise.";
      expect(await call("UpdateMemory", { action: "write", type, fact })).toStartWith("Remembered");
      const id = idOf(await call("RecallMemory", { action: "list", type }), fact);
      expect(id).toBeTruthy();
      for (const contact of sample) {
        for (const mutation of [{ action: "write" }, { action: "replace", id }]) {
          const response = await call("UpdateMemory", { ...mutation, type, fact: contact });
          expect(response).toContain("secure form");
          expect(response).toContain("form vault");
          expect(response).not.toContain(contact);
        }
      }
    }
    const denied = await call("UpdateMemory", {
      action: "write",
      type: "world",
      path: "/bot/person/owner@example.test",
      fact: "Prefers a paper receipt.",
    });
    expect(denied).toContain("secure form");
    const records = await h.db.memoryFact.findMany({ where: { writtenByBotId: bot.id } });
    expect(records.map((row) => row.fact)).toEqual([
      "Keep proposals concise.",
      "Keep proposals concise.",
    ]);
  }
);

dbIt(
  "automatic extraction keeps approval rules and an overnight review can log a confirmed outcome",
  async (h) => {
    const { bot } = await setup(h);
    const rule = "Never share external estimates before I approve them.";
    const e = await exchange(h, bot, rule, { foreground: true });
    const completedAt = new Date("2033-03-02T10:00:00Z");
    const outcome = "Booked a two-day conference pass on 2033-03-02.";
    const log = "/bot/workstream/work-log";
    const memory = reviewer(h, ({ kind, prompt }) => {
      if (kind === "extraction" && prompt.includes(rule))
        return JSON.stringify([{ action: "add", type: "behavior", fact: rule }]);
      if (
        kind === "dream" &&
        prompt.includes("I booked the two-day pass.") &&
        prompt.includes(completedAt.toISOString())
      )
        return JSON.stringify([{ action: "add", type: "workstream", path: log, fact: outcome }]);
      return "NONE";
    });
    expect(
      await memory.recordTurnMemory(bot.id, {
        user: rule,
        assistant: "OK",
        runId: e.runId,
        requirePendingRun: true,
      })
    ).toBe(true);
    await exchange(h, bot, "Book my conference pass.", {
      reply: "I booked the two-day pass.",
      completedAt,
    });
    await memory.reviewMemoryDreams(night);
    const open = (path: string) =>
      h.store.recallMemory(bot.id, { action: "open", path }, bot.channel.id);
    expect(await open("/bot/rules")).toContain(rule);
    const results = lines(await open(log));
    expect(results).toHaveLength(1);
    expect(results[0]).toContain(outcome);
    expect(results[0]).toContain("saved by a dream");
  }
);

dbIt(
  "one atomic correction preserves a dated past value, then a retraction removes it from active recall",
  async (h) => {
    const bot = await h.bot("Binder");
    const call = await kit(h, [bot]).typed(bot);
    const type = "workstream",
      path = "/bot/workstream/binders";
    const find = (query: string) => call("RecallMemory", { query, path });
    const change = async (previous: string, fact: string) => {
      const id = idOf(await find(previous), previous);
      expect(await call("UpdateMemory", { type, action: "replace", id, fact })).toStartWith(
        "Corrected"
      );
    };
    expect(
      await call("UpdateMemory", { type, action: "write", path, fact: "The binder is violet." })
    ).toStartWith("Remembered");
    await change("violet", "The binder is green and was violet through December 30.");
    expect(lines(await find("violet"))).toHaveLength(1);
    expect(await find("violet")).toContain("green");
    await change("green", "The binder has always been amber.");
    expect(lines(await find("violet"))).toHaveLength(0);
    expect(lines(await find("green"))).toHaveLength(0);
    expect(lines(await find("amber"))).toHaveLength(1);
  }
);
