// A dream saves nothing when the exchanges it read, or the bot's memory, change while it
// is still thinking.
import { expect } from "bun:test";
import { dbIt, type Harness } from "./harness";
import { exchange, kit, reviewer } from "./memory-journey-kit";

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

const changes = ["nothing", "the owner's message is deleted", "the owner's message is edited", "the bot's reply is deleted", "the bot's reply is edited", "a fact is corrected", "a fact is forgotten", "a fact is deleted in the panel"] as const;

dbIt(
  "a dream that was thinking while its evidence or the bot's memory changed saves nothing",
  async (h) => {
    await utc(h);
    const { db, store } = h;
    const outcome: Record<string, { saved: number; reviewerAsked: boolean }> = {};
    let night = at("2032-04-02T03:00:00Z");
    for (const change of changes) {
      const bot = await h.bot(`Evidence ${change}`);
      kit(h, [bot]);
      const seed = await store.writeMemory(bot.id, { scope: "agent", tier: "profile", fact: "The owner's desk is by the window.", at: at("2032-04-01T00:00:00Z") });
      const turn = await exchange(h, bot, "The confidential badge is cedar.", { completedAt: at("2032-04-01T10:00:00Z"), reply: "Confirmed, cedar." });
      const reply = await db.channelMessage.findFirstOrThrow({ where: { sourceRunId: turn.runId, sender: "agent" } });
      let asked = false;
      const memory = reviewer(h, async ({ kind }) => {
        if (kind !== "dream") return "NONE";
        asked = true;
        if (change === "the owner's message is deleted") await db.channelMessage.delete({ where: { id: turn.messageId } });
        if (change === "the owner's message is edited") await db.channelMessage.update({ where: { id: turn.messageId }, data: { content: "Retracted." } });
        if (change === "the bot's reply is deleted") await db.channelMessage.delete({ where: { id: reply.id } });
        if (change === "the bot's reply is edited") await db.channelMessage.update({ where: { id: reply.id }, data: { content: "Confirmed." } });
        if (change === "a fact is corrected") await store.replaceMemory(bot.id, { scope: "agent", tier: "profile", id: seed.id!, fact: "The owner's desk is by the door." });
        if (change === "a fact is forgotten") await store.forgetMemory(bot.id, { scope: "agent", fact: "The owner's desk is by the window." });
        if (change === "a fact is deleted in the panel") {
          const listed = await store.listBotMemories(bot.id);
          await store.deleteBotMemories(bot.id, (listed.memories as Array<{ id: string }>)[0]!.id);
        }
        return JSON.stringify([{ action: "add", type: "behavior", fact: "The owner's badge is cedar." }]);
      });
      for (let scan = 0; scan < 4; scan++) await memory.reviewMemoryDreams(night);
      outcome[change] = {
        saved: await db.memoryFact.count({ where: { writtenByBotId: bot.id, fact: "The owner's badge is cedar." } }),
        reviewerAsked: asked,
      };
      // This bot is done; keep it out of the next night's scans.
      await db.run.updateMany({ where: { botId: bot.id }, data: { memoryDreamPending: false } });
      night = new Date(night.getTime() + 86400000);
    }
    expect(outcome).toEqual({
      nothing: { saved: 1, reviewerAsked: true },
      ...Object.fromEntries(changes.slice(1).map((change) => [change, { saved: 0, reviewerAsked: true }])),
    } as never);
  },
  600_000
);

dbIt("a provider retry never resends an exchange deleted during the outage", async (h) => {
  await utc(h);
  const bot = await h.bot("Retracted message");
  kit(h, [bot]);
  const turn = await exchange(h, bot, "My appointment is Monday.", { completedAt: at("2032-04-01T10:00:00Z") });
  const prompts: string[] = [];
  const memory = reviewer(h, async ({ prompt }) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      await h.db.channelMessage.delete({ where: { id: turn.messageId } });
      throw new Error("Disconnected before response");
    }
    return "NONE";
  });
  await memory.reviewMemoryDreams(at("2032-04-02T03:00:00Z"));
  expect(prompts).toHaveLength(1);
  expect(await h.db.memoryDream.findFirst({ where: { botId: bot.id } })).toMatchObject({ status: "discarded" });
}, 15_000);

dbIt("edits beyond the dream prompt's truncation boundary invalidate a late answer", async (h) => {
  await utc(h);
  const bot = await h.bot("Long edit");
  kit(h, [bot]);
  const prefix = "Monday ".repeat(500);
  const turn = await exchange(h, bot, prefix + "Confirmed.", { completedAt: at("2032-04-01T10:00:00Z") });
  let sent = "";
  const memory = reviewer(h, async ({ prompt }) => {
    sent = prompt;
    await h.db.channelMessage.update({ where: { id: turn.messageId }, data: { content: prefix + "Cancelled." } });
    return JSON.stringify([{ action: "add", type: "behavior", fact: "Schedule on Monday." }]);
  });
  await memory.reviewMemoryDreams(at("2032-04-02T03:00:00Z"));
  expect(sent).toContain("Monday");
  expect(sent).not.toContain("Confirmed.");
  expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  expect(await h.db.memoryDream.findFirst({ where: { botId: bot.id } })).toMatchObject({ status: "discarded" });
});
