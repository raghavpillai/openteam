// Overnight reviews across workers and restarts: one dream per bot under concurrent
// scans, and a killed worker's late answer is ignored.
import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { dbItInUTC, type Harness, type SeededBot } from "./harness";

const night = new Date("2032-04-01T03:00:00Z");
const minute = 60000;

function reviewer(h: Harness, infer: (prompt: string, kind: string) => Promise<string>) {
  return new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: ({ prompt, kind }) => infer(prompt, kind),
  });
}

async function queue(h: Harness, bot: SeededBot, index: number) {
  const { db } = h;
  const clientId = crypto.randomUUID();
  const userMessageId = crypto.randomUUID();
  const content = `Test exchange [${index}].`;
  const common = { botId: bot.id, conversationId: bot.conversationId };
  const owner = await db.bot.findUniqueOrThrow({ where: { id: bot.id } });
  const shared = (await db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  await db.run.create({
    data: {
      ...common,
      userMessageId,
      origin: "user",
      status: "completed",
      channelId: bot.channel.id,
      completedAt: new Date(night.getTime() - (1000 - index) * minute),
      memoryDreamPending: true,
      memoryReviewRevision: owner.memoryRevision + shared,
      messages: {
        create: { ...common, id: userMessageId, clientId, role: "user", status: "completed", content },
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
  await db.channelMessage.create({
    data: { channelId: bot.channel.id, sender: "user", content, clientId },
  });
}

const setup = async (h: Harness, name: string) => {
  const bot = await h.bot(name);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } }));
  return bot;
};

dbItInUTC(
  "two workers with slightly different clocks produce one dream per bot, and three bots all get theirs within two scans",
  async (h) => {
    const bots = [
      await setup(h, "Worker bot one"),
      await setup(h, "Worker bot two"),
      await setup(h, "Worker bot three"),
    ];
    for (const bot of bots) for (let i = 1; i <= 2; i++) await queue(h, bot, i);
    let calls = 0;
    const answer = async () => {
      calls++;
      await Bun.sleep(50);
      return JSON.stringify([{ action: "add", type: "behavior", fact: "The user likes tea." }]);
    };
    const first = reviewer(h, answer);
    const second = reviewer(h, answer);
    const scan = (offset: number) =>
      Promise.all([
        first.reviewMemoryDreams(new Date(night.getTime() + offset)),
        second.reviewMemoryDreams(new Date(night.getTime() + offset + 20_000)),
      ]);
    await scan(0);
    await scan(minute);
    const jobs = await h.db.memoryDream.findMany({ where: { botId: { in: bots.map((b) => b.id) } } });
    expect({
      calls,
      jobs: jobs.map((job) => ({ status: job.status, attempts: job.attempts, added: job.added })),
      facts: await h.db.memoryFact.count({ where: { writtenByBotId: { in: bots.map((b) => b.id) } } }),
    }).toEqual({
      calls: 3,
      jobs: bots.map(() => ({ status: "completed", attempts: 1, added: 1 })),
      facts: 3,
    });
  },
  120000
);

dbItInUTC(
  "a dream left running by a killed worker is retried fifteen minutes later and its late answer is ignored",
  async (h) => {
    const bot = await setup(h, "Worker restart bot");
    for (let i = 1; i <= 3; i++) await queue(h, bot, i);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const add = (fact: string) => JSON.stringify([{ action: "add", type: "behavior", fact }]);
    // The first worker never finishes its model call before it is "killed".
    const dying = reviewer(h, async () => {
      entered.resolve();
      return release.promise;
    }).reviewMemoryDreams(night);
    await entered.promise;
    expect((await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).status).toBe("running");
    const restarted = reviewer(h, async () => add("Saved by the restarted worker."));
    await restarted.reviewMemoryDreams(new Date(night.getTime() + 14 * minute));
    expect((await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).attempts).toBe(1);
    await restarted.reviewMemoryDreams(new Date(night.getTime() + 15 * minute));
    release.resolve(add("Saved by the dead worker."));
    await dying;
    const job = await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } });
    expect({
      status: job.status,
      attempts: job.attempts,
      facts: (
        await h.db.memoryFact.findMany({ where: { writtenByBotId: bot.id }, select: { fact: true } })
      ).map((row) => row.fact),
      pending: await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } }),
    }).toEqual({
      status: "completed",
      attempts: 2,
      facts: ["Saved by the restarted worker."],
      pending: 0,
    });
  },
  120000
);
