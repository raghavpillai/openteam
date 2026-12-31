import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { dbItInUTC, type Harness, type SeededBot } from "./harness";

const night = new Date("2032-04-01T03:00:00Z");
const nextNight = new Date(night.getTime() + 86400000);
const minute = 60000;
const add = (fact: string) => JSON.stringify([{ action: "add", type: "behavior", fact }]);

async function setup(h: Harness) {
  const bot = await h.bot("Review cases");
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } }));
  return bot;
}

function reviewer(h: Harness, infer: (prompt: string) => Promise<string>) {
  return new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: ({ prompt }) => infer(prompt),
  });
}

async function queue(h: Harness, bot: SeededBot, index = 0, foreground = false) {
  const { db } = h;
  const clientId = crypto.randomUUID();
  const userMessageId = crypto.randomUUID();
  const content = `Test exchange [${index}].`;
  const common = { botId: bot.id, conversationId: bot.conversationId };
  const revision =
    (await db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  const run = await db.run.create({
    data: {
      ...common,
      userMessageId,
      origin: "user",
      status: "completed",
      channelId: bot.channel.id,
      completedAt: new Date(night.getTime() - (100 - index) * minute),
      memoryDreamPending: !foreground,
      memoryReviewPending: foreground,
      memoryReviewRevision: revision,
      messages: {
        create: {
          ...common,
          id: userMessageId,
          clientId,
          role: "user",
          status: "completed",
          content,
        },
      },
      inboxEvents: {
        create: {
          ...common,
          type: "user.message",
          payload: { clientId },
          status: "completed",
          idempotencyKey: clientId,
        },
      },
    },
  });
  const message = await db.channelMessage.create({
    data: { channelId: bot.channel.id, sender: "user", content, clientId },
  });
  return { runId: run.id, messageId: message.id, content };
}

dbItInUTC(
  "a dream correction preserves later queued turns across the 24-turn boundary",
  async (h) => {
    const bot = await setup(h);
    const original = await h.store.writeMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      fact: "Launch is Tuesday.",
    });
    for (let i = 1; i <= 25; i++) await queue(h, bot, i);
    const prompts: string[] = [];
    const memory = reviewer(h, async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? JSON.stringify([
            { action: "replace", id: original.id, fact: "Launch moved to Wednesday." },
          ])
        : add("Bring the posters.");
    });
    await memory.reviewMemoryDreams(night);
    expect(prompts[0]).toContain("[24]");
    expect(prompts[0]).not.toContain("[25]");
    await memory.reviewMemoryDreams(nextNight);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[25]");
    expect(prompts[1]).not.toContain("[24]");
    expect(await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })).toBe(0);
  },
  30000
);

dbItInUTC(
  "a completed run without an inbox receipt cannot starve a later dream",
  async (h) => {
    const bot = await setup(h);
    await h.run(bot, { status: "completed", memoryReviewPending: true });
    await queue(h, bot);
    await reviewer(h, async () => "NONE").reviewMemoryDreams(night);
    expect(await h.db.memoryDream.count({ where: { botId: bot.id, status: "completed" } })).toBe(1);
  },
  15000
);

for (const change of ["forget", "edit", "assistant removal"] as const) {
  dbItInUTC(
    `discard dream output after concurrent ${change} even if no matching fact exists yet`,
    async (h) => {
      const bot = await setup(h);
      const { messageId, runId } = await queue(h, bot);
      const reply = await h.db.channelMessage.create({
        data: {
          channelId: bot.channel.id,
          sender: "agent",
          senderBotId: bot.id,
          sourceRunId: runId,
          content: "Confirmed.",
        },
      });
      const fact = "The confidential badge is cedar.";
      const memory = reviewer(h, async () => {
        if (change === "forget") await h.store.forgetMemory(bot.id, { scope: "agent", fact });
        if (change === "edit")
          await h.db.channelMessage.update({
            where: { id: messageId },
            data: { content: "Retracted." },
          });
        if (change === "assistant removal")
          await h.db.channelMessage.delete({ where: { id: reply.id } });
        return add(fact);
      });
      await memory.reviewMemoryDreams(night);
      expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
      expect((await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).status).toBe(
        "discarded"
      );
    },
    15000
  );
}

dbItInUTC(
  "a forget request beats a first save that is still being inferred",
  async (h) => {
    const bot = await setup(h);
    const fact = "Badge code is cedar.";
    const memory = reviewer(h, async () => {
      await h.store.forgetMemory(bot.id, { scope: "agent", fact });
      return add(fact);
    });
    await memory.recordTurnMemory(bot.id, { user: fact, assistant: "Yes." });
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  },
  15000
);

dbItInUTC(
  "a worker cannot replay a held turn after its original inbox receipt was removed",
  async (h) => {
    const bot = await setup(h);
    const orphan = await queue(h, bot, 1, true);
    const active = await queue(h, bot, 2, true);
    await h.db.inboxEvent.deleteMany({ where: { runId: orphan.runId } });
    await h.db.bot.update({
      where: { id: bot.id },
      data: {
        pendingMemoryExchanges: [
          { id: orphan.runId, user: "Revoked material", agent: "Old answer." },
        ],
      },
    });
    let prompt = "";
    const memory = reviewer(h, async (p) => {
      prompt = p;
      return "NONE";
    });
    expect(
      await memory.recordTurnMemory(bot.id, {
        runId: active.runId,
        requirePendingRun: true,
        user: active.content,
        assistant: "Current answer.",
      })
    ).toBe(true);
    expect(prompt).toContain(active.content);
    expect(prompt).not.toContain("Revoked material");
    expect(
      (await h.db.bot.findUniqueOrThrow({ where: { id: bot.id } })).pendingMemoryExchanges
    ).toEqual([]);
  },
  15000
);
