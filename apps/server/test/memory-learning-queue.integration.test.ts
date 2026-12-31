// The per-turn learner and the overnight review queue: what stays queued, what is
// released, and what an automatic change may not undo.
import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { dbItInUTC, type Harness, type SeededBot } from "./harness";

const night = new Date("2032-04-01T03:00:00Z");
const minute = 60000;
const day = 86400000;
const add = (fact: string) => JSON.stringify([{ action: "add", type: "behavior", fact }]);

function reviewer(h: Harness, infer: (prompt: string, kind: string) => Promise<string>) {
  return new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: ({ prompt, kind }) => infer(prompt, kind),
  });
}

async function revisionOf(h: Harness, botId: string) {
  const bot = await h.db.bot.findUniqueOrThrow({ where: { id: botId } });
  const shared = (await h.db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  return bot.memoryRevision + shared;
}

/** A completed direct exchange: queued for a dream, or (foreground) awaiting its per-turn review. */
async function queue(
  h: Harness,
  bot: SeededBot,
  index = 0,
  options: { foreground?: boolean; content?: string } = {}
) {
  const { db } = h;
  const clientId = crypto.randomUUID();
  const userMessageId = crypto.randomUUID();
  const content = options.content ?? `Test exchange [${index}].`;
  const common = { botId: bot.id, conversationId: bot.conversationId };
  const run = await db.run.create({
    data: {
      ...common,
      userMessageId,
      origin: "user",
      status: "completed",
      channelId: bot.channel.id,
      completedAt: new Date(night.getTime() - (1000 - index) * minute),
      memoryDreamPending: !options.foreground,
      memoryReviewPending: !!options.foreground,
      memoryReviewRevision: await revisionOf(h, bot.id),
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
  return { runId: run.id, content };
}

const setup = async (h: Harness, name = "Learning bot") => {
  const bot = await h.bot(name);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } }));
  return bot;
};
const activeFacts = async (h: Harness, botId: string) =>
  (
    await h.db.memoryFact.findMany({
      where: { writtenByBotId: botId, supersededAt: null },
      orderBy: { sourceOrdinal: "asc" },
      select: { fact: true },
    })
  ).map((row) => row.fact);
const quiet = async <T>(work: () => Promise<T>) => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await work();
  } finally {
    console.warn = warn;
  }
};

dbItInUTC(
  "the per-turn learner's own correction does not throw away exchanges already queued for tonight's dream",
  async (h) => {
    const bot = await setup(h);
    const original = await h.store.writeMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      fact: "Launch is Tuesday.",
    });
    // Three earlier turns: reviewed per turn already, waiting for the overnight review.
    for (let i = 1; i <= 3; i++) await queue(h, bot, i);
    const latest = await queue(h, bot, 4, {
      foreground: true,
      content: "Launch moved to Wednesday, please keep that in mind.",
    });
    const dreamPrompts: string[] = [];
    const memory = reviewer(h, async (prompt, kind) => {
      if (kind === "dream") {
        dreamPrompts.push(prompt);
        return "NONE";
      }
      return JSON.stringify([{ action: "replace", id: original.id, fact: "Launch is Wednesday." }]);
    });
    expect(
      await memory.recordTurnMemory(bot.id, {
        runId: latest.runId,
        requirePendingRun: true,
        user: latest.content,
        assistant: "Noted.",
      })
    ).toBe(true);
    expect(await activeFacts(h, bot.id)).toEqual(["Launch is Wednesday."]);
    const queuedBefore = await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } });
    await memory.reviewMemoryDreams(night);
    const read = [1, 2, 3].filter((i) => dreamPrompts.join("\n").includes(`[${i}]`));
    expect({ queuedBefore, dreams: dreamPrompts.length, read }).toEqual({
      queuedBefore: 4,
      dreams: 1,
      read: [1, 2, 3],
    });
  },
  60000
);

dbItInUTC(
  "a provider error that repeats for one exchange does not stop later turns from learning or the bot from dreaming",
  async (h) => {
    const bot = await setup(h);
    await queue(h, bot, 0);
    const first = await queue(h, bot, 1, {
      foreground: true,
      content: "A long message that the provider refuses to process every single time.",
    });
    const second = await queue(h, bot, 2, {
      foreground: true,
      content: "My name is Ian and I always want metric units.",
    });
    let dreams = 0;
    const memory = reviewer(h, async (prompt, kind) => {
      if (kind === "dream") {
        dreams++;
        return "NONE";
      }
      if (prompt.includes("provider refuses")) throw new Error("400 invalid_prompt");
      return add("The user's name is Ian.");
    });
    await quiet(async () => {
      // Eight failed tries in a row give the turn up (MEMORY_REVIEW_PROVIDER_FAILURE_LIMIT).
      for (let round = 0; round < 8; round++) {
        await memory.recordTurnMemory(bot.id, {
          runId: first.runId,
          requirePendingRun: true,
          user: first.content,
          assistant: "ok",
        });
        await memory.recordTurnMemory(bot.id, {
          runId: second.runId,
          requirePendingRun: true,
          user: second.content,
          assistant: "ok",
        });
        await memory.reviewMemoryDreams(new Date(night.getTime() + round * day));
      }
    });
    expect({
      facts: await activeFacts(h, bot.id),
      stillPending: await h.db.run.count({ where: { botId: bot.id, memoryReviewPending: true } }),
    }).toEqual({
      facts: ["The user's name is Ian."],
      stillPending: 0,
    });
    expect(dreams).toBeGreaterThan(0);
  },
  120000
);

dbItInUTC(
  "an automatic replace cannot bring back the exact text an owner correction retired",
  async (h) => {
    const bot = await setup(h);
    const original = await h.store.writeMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      fact: "Launch is Tuesday.",
    });
    const corrected = await h.store.replaceMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      id: original.id!,
      fact: "Launch is Wednesday.",
    });
    await queue(h, bot, 1, { content: "We had said launch is Tuesday at first, remember?" });
    // The dream answers with a replace rather than an add: the retired text must not return that way either.
    await reviewer(h, async () =>
      JSON.stringify([{ action: "replace", id: corrected.id, fact: "Launch is Tuesday." }])
    ).reviewMemoryDreams(night);
    expect(await activeFacts(h, bot.id)).toEqual(["Launch is Wednesday."]);
  },
  30000
);

dbItInUTC(
  "exchanges are released only when the answer was unusable on all three attempts",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 8; i++) await queue(h, bot, i);
    let attempt = 0;
    const memory = reviewer(h, async () => {
      // Each attempt may call the model up to three times; fail fast on the first two attempts.
      throw new Error("unused");
    });
    // Replace the retrying inference wrapper so an outage attempt does not take six seconds of backoff.
    const outcomes = ["outage", "outage", "prose"];
    (memory as unknown as { inferMemory: (...args: unknown[]) => Promise<string | null> }).inferMemory =
      async () => {
        const outcome = outcomes[attempt++];
        if (outcome === "outage") throw new Error("Provider timed out");
        return "I could not decide.";
      };
    for (let n = 0; n < 3; n++)
      await quiet(() => memory.reviewMemoryDreams(new Date(night.getTime() + n * 16 * minute)));
    const job = await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } });
    expect({ attempts: job.attempts, status: job.status }).toEqual({ attempts: 3, status: "failed" });
    // Two timeouts and one bad answer: the exchanges stay queued for the next night.
    expect(await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })).toBe(8);
  },
  60000
);
