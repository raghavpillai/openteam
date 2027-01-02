// Automatic learning when the model answers badly, late, or against a newer
// record: one bad exchange must not block the rest, and nothing retired returns.
import { expect, test } from "bun:test";
import { AgentDataStore, memoryDreamingEnabled } from "@openteam/messaging";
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
  options: { foreground?: boolean; content?: string; completedAt?: Date } = {}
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
      completedAt: options.completedAt ?? new Date(night.getTime() - (1000 - index) * minute),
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

const setup = async (h: Harness, name = "Learning failures") => {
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
  "dream: a batch the model keeps answering badly does not hold the queue forever",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 25; i++) await queue(h, bot, i);
    const prompts: string[] = [];
    const memory = reviewer(h, async (prompt) => {
      prompts.push(prompt);
      // Any unusable answer behaves the same: prose, 17 changes, an id that was not shown.
      // A timeout or provider error does not: those exchanges stay queued (see the provider tests below).
      return prompt.includes("[1]") ? "I could not decide." : "NONE";
    });
    for (let n = 0; n < 4; n++)
      for (let attempt = 0; attempt < 4; attempt++)
        await memory.reviewMemoryDreams(
          new Date(night.getTime() + n * day + attempt * 16 * minute)
        );
    // Four nights and twelve model calls later the 25th exchange should have been read once.
    expect(prompts.some((prompt) => prompt.includes("[25]"))).toBe(true);
  },
  60000
);

dbItInUTC(
  "per-turn: one exchange the model keeps answering badly does not block later turns",
  async (h) => {
    const bot = await setup(h);
    const first = await queue(h, bot, 1, {
      foreground: true,
      content: "The first long message that the model answers badly every time.",
    });
    const second = await queue(h, bot, 2, {
      foreground: true,
      content: "My name is Ian and I always want metric units.",
    });
    const memory = reviewer(h, async (prompt) =>
      prompt.includes("answers badly") ? "No changes are needed." : add("The user's name is Ian.")
    );
    await quiet(async () => {
      for (let round = 0; round < 4; round++) {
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
      }
    });
    expect(await activeFacts(h, bot.id)).toContain("The user's name is Ian.");
  },
  60000
);

dbItInUTC(
  "per-turn: an exchange stuck in validation does not keep the bot from dreaming",
  async (h) => {
    const bot = await setup(h);
    await queue(h, bot, 1);
    const stuck = await queue(h, bot, 2, {
      foreground: true,
      content: "A long message that the model answers badly every single time.",
    });
    let dreamed = 0;
    const memory = reviewer(h, async (_prompt, kind) => {
      if (kind === "dream") dreamed++;
      return kind === "dream" ? "NONE" : "No changes are needed.";
    });
    await quiet(async () => {
      for (let n = 0; n < 3; n++) {
        await memory.recordTurnMemory(bot.id, {
          runId: stuck.runId,
          requirePendingRun: true,
          user: stuck.content,
          assistant: "ok",
        });
        await memory.reviewMemoryDreams(new Date(night.getTime() + n * day));
      }
    });
    expect(dreamed).toBeGreaterThan(0);
  },
  60000
);

/** One provider call per try instead of three with six seconds of backoff, so counts are exact. */
function withoutRetries(
  memory: AgentDataStore,
  infer: (request: { kind: string; prompt: string }) => Promise<string>
) {
  type FastInfer = (request: Parameters<typeof infer>[0], current: unknown, deadline: unknown, failed?: () => void) => Promise<string>;
  (memory as unknown as { inferMemory: FastInfer }).inferMemory = async (request, _current, _deadline, failed) => {
    try {
      return await infer(request);
    } catch (error) {
      failed?.();
      throw error;
    }
  };
  return memory;
}

dbItInUTC(
  "per-turn: a turn the provider fails on eight times in a row is given up, so later turns learn and the bot dreams",
  async (h) => {
    const bot = await setup(h);
    await queue(h, bot, 0);
    const stuck = await queue(h, bot, 1, {
      foreground: true,
      content: "A long message that the provider refuses to process every single time.",
    });
    const later = await queue(h, bot, 2, {
      foreground: true,
      content: "My name is Ian and I always want metric units.",
    });
    let stuckCalls = 0;
    const dreams: string[] = [];
    const memory = withoutRetries(
      reviewer(h, async () => "NONE"),
      async ({ kind, prompt }) => {
        if (kind === "dream") {
          dreams.push(prompt);
          return "NONE";
        }
        if (!prompt.includes("provider refuses")) return add("The user's name is Ian.");
        // The eighth call is answered, with prose: the failures before it no longer count.
        if (++stuckCalls === 8) return "I could not decide.";
        throw new Error(`400 invalid_prompt: ${prompt}`);
      }
    );
    const review = async (turn: { runId: string; content: string }) => {
      const warnings: unknown[][] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => void warnings.push(args);
      try {
        const reviewed = await memory.recordTurnMemory(bot.id, {
          runId: turn.runId,
          requirePendingRun: true,
          user: turn.content,
          assistant: "ok",
        });
        return { reviewed, warnings };
      } finally {
        console.warn = warn;
      }
    };
    const row = (runId: string) =>
      h.db.run.findUniqueOrThrow({
        where: { id: runId },
        select: { memoryReviewPending: true, memoryDreamPending: true },
      });
    // Seven failures, one unusable answer, seven more failures: never eight failures in a row.
    for (let attempt = 1; attempt <= 15; attempt++) {
      const result = await review(stuck);
      expect([attempt, result.reviewed]).toEqual([attempt, false]);
      // A provider can echo the prompt in any error, including the first one.
      for (const warning of result.warnings.flat())
        expect(String(warning)).not.toContain(stuck.content);
    }
    expect(await row(stuck.runId)).toEqual({ memoryReviewPending: true, memoryDreamPending: false });
    // Reviews run oldest first, so the later turn and the dream are still waiting.
    expect((await review(later)).reviewed).toBe(false);
    await memory.reviewMemoryDreams(night);
    expect(dreams).toEqual([]);
    // The eighth failure in a row gives the turn up. Its warning has the count and no chat text.
    expect(await review(stuck)).toEqual({
      reviewed: true,
      warnings: [[`memory review for ${bot.id} dropped after 8 failed provider tries`]],
    });
    // Like a turn the model answered badly, it stays eligible for the overnight review.
    expect(await row(stuck.runId)).toEqual({ memoryReviewPending: false, memoryDreamPending: true });
    expect(stuckCalls).toBe(16);
    expect((await review(later)).reviewed).toBe(true);
    expect(await activeFacts(h, bot.id)).toEqual(["The user's name is Ian."]);
    await memory.reviewMemoryDreams(night);
    expect(dreams).toHaveLength(1);
    expect(dreams[0]).toContain("metric units");
    expect(dreams[0]).toContain("provider refuses");
  },
  120000
);

dbItInUTC(
  "dream: exchanges the provider keeps failing on stay queued, and every third failed night releases the six read last",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 25; i++) await queue(h, bot, i);
    const prompts: string[] = [];
    const memory = withoutRetries(
      reviewer(h, async () => "NONE"),
      async ({ prompt }) => {
        prompts.push(prompt);
        // The provider fails on any batch that holds the first or the seventh exchange.
        if (/\[(1|7)\]/.test(prompt)) throw new Error("Provider timed out");
        return "NONE";
      }
    );
    const queuedAfterNight = async (n: number) => {
      for (let attempt = 0; attempt < 4; attempt++)
        await quiet(() =>
          memory.reviewMemoryDreams(new Date(night.getTime() + n * day + attempt * 16 * minute))
        );
      return h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } });
    };
    const queued: number[] = [];
    for (let n = 0; n < 7; n++) queued.push(await queuedAfterNight(n));
    // Two failed nights keep everything; the third releases the six its last attempt read. The
    // next batch gets its own three nights, and the rest is read on the seventh.
    expect(queued).toEqual([25, 25, 19, 19, 19, 13, 0]);
    expect(prompts.at(-1)).toContain("[25]");
    const rows = await h.db.memoryDream.findMany({
      where: { botId: bot.id },
      orderBy: { localDay: "asc" },
    });
    expect(rows.map((row) => [row.status, row.attempts])).toEqual([
      ...Array.from({ length: 6 }, () => ["failed", 3]),
      ["completed", 1],
    ]);
    expect(await activeFacts(h, bot.id)).toEqual([]);
  },
  120000
);

dbItInUTC(
  "dream: one provider error keeps the night's batch queued whatever the later answers are, and the log says failed throughout",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 4; i++) await queue(h, bot, i);
    const outcomes = ["error", "prose", "prose"];
    const memory = withoutRetries(
      reviewer(h, async () => "NONE"),
      async () => {
        if (outcomes.shift() === "error") throw new Error("Provider timed out");
        return "I could not decide.";
      }
    );
    const logged = async () =>
      /^- dream \S+ (\S+) started /m.exec(await h.store.recallMemory(bot.id, { action: "dreams" }))?.[1];
    await quiet(() => memory.reviewMemoryDreams(night));
    // The row marks this attempt as one the model never answered, which is what keeps the batch
    // queued. The bot and its owner still read one word for a failed review, however it failed.
    expect((await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).status).not.toBe("failed");
    expect(await logged()).toBe("failed");
    for (const offset of [16, 32])
      await quiet(() => memory.reviewMemoryDreams(new Date(night.getTime() + offset * minute)));
    expect(outcomes).toEqual([]);
    expect(await logged()).toBe("failed");
    expect(await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).toMatchObject({
      status: "failed",
      attempts: 3,
    });
    // Two unusable answers do not make three: the exchanges wait for the next night.
    expect(await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })).toBe(4);
  },
  60000
);

for (const reply of ["None", "none", "NONE.", " "]) {
  dbItInUTC(
    `per-turn: ${JSON.stringify(reply)} means no change, not a failed review`,
    async (h) => {
      const bot = await setup(h);
      const reviewed = await quiet(() =>
        reviewer(h, async () => reply).recordTurnMemory(bot.id, {
          user: "Please plan the quarterly review for the team.",
          assistant: "Done.",
        })
      );
      expect(reviewed).toBe(true);
    },
    30000
  );
}
for (const reply of ["None", "NONE.", ""]) {
  dbItInUTC(
    `dream: ${JSON.stringify(reply)} means no change, not a failed attempt`,
    async (h) => {
      const bot = await setup(h);
      await queue(h, bot, 1);
      await reviewer(h, async () => reply).reviewMemoryDreams(night);
      expect((await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } })).status).toBe(
        "completed"
      );
    },
    30000
  );
}

dbItInUTC(
  "forget: a shared-profile forget beats a first save that is still being inferred",
  async (h) => {
    const bot = await setup(h);
    const fact = "The user is vegetarian.";
    const memory = reviewer(h, async () => {
      await h.store.forgetMemory(bot.id, { scope: "user", path: "/me/profile", fact });
      return add(fact);
    });
    await memory.recordTurnMemory(bot.id, {
      user: "I am vegetarian, keep that in mind.",
      assistant: "Yes.",
    });
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: bot.id } })).toBe(0);
  },
  30000
);
dbItInUTC(
  "forget: a shared-profile forget fences the earlier exchange still queued for a dream",
  async (h) => {
    const bot = await setup(h);
    await queue(h, bot, 1, { content: "I am vegetarian, please keep that in mind." });
    // The later turn where the owner says "forget that". The bot aims at /me/profile; nothing is there.
    const forgetTurn = await h.run(bot, { status: "running" });
    await h.store.forgetMemory(bot.id, {
      scope: "user",
      path: "/me/profile",
      fact: "The user is vegetarian.",
      ownerRunId: forgetTurn.id,
    });
    await h.db.run.update({
      where: { id: forgetTurn.id },
      data: { status: "completed", completedAt: new Date(night.getTime() - 500 * minute) },
    });
    const prompts: string[] = [];
    await reviewer(h, async (prompt) => {
      prompts.push(prompt);
      // A model shown the earlier exchange could not know better: the forget turn is suppressed.
      return add("The user is vegetarian.");
    }).reviewMemoryDreams(night);
    // So the forget takes the earlier exchange out of the queue, and no review is asked for at all.
    expect(prompts).toEqual([]);
    expect(await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })).toBe(0);
    expect(await activeFacts(h, bot.id)).toEqual([]);
  },
  30000
);

dbItInUTC(
  "per-turn: a prose reply that starts with Note: is not saved as a memory",
  async (h) => {
    const bot = await setup(h);
    await reviewer(h, async () => "Note: nothing to save.").recordTurnMemory(bot.id, {
      user: "Please plan the quarterly review for the team.",
      assistant: "Done.",
    });
    expect(await activeFacts(h, bot.id)).toEqual([]);
  },
  30000
);

dbItInUTC(
  "dream: cannot re-add the exact text an owner correction retired",
  async (h) => {
    const bot = await setup(h);
    const original = await h.store.writeMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      fact: "Launch is Tuesday.",
    });
    await h.store.replaceMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      id: original.id!,
      fact: "Launch is Wednesday.",
    });
    await queue(h, bot, 1, { content: "We had said launch is Tuesday at first, remember?" });
    await reviewer(h, async () => add("Launch is Tuesday.")).reviewMemoryDreams(night);
    expect(await activeFacts(h, bot.id)).toEqual(["Launch is Wednesday."]);
  },
  30000
);
dbItInUTC(
  "dream: an old backlog batch cannot replace a record newer than everything it read",
  async (h) => {
    const bot = await setup(h);
    // Exchange 25+ of a busy day, read weeks later because one batch runs per night.
    await queue(h, bot, 1, {
      content: "My manager is Alice.",
      completedAt: new Date(night.getTime() - 20 * day),
    });
    await h.db.channelMessage.updateMany({
      where: { channelId: bot.channel.id },
      data: { createdAt: new Date(night.getTime() - 20 * day) },
    });
    const newer = await h.store.writeMemory(bot.id, {
      scope: "agent",
      tier: "profile",
      fact: "The user's manager is Bob.",
      at: new Date(night.getTime() - 2 * day),
    });
    let prompt = "";
    await reviewer(h, async (p) => {
      prompt = p;
      return JSON.stringify([
        { action: "replace", id: newer.id, fact: "The user's manager is Alice." },
      ]);
    }).reviewMemoryDreams(night);
    // The prompt gives each exchange a date but no date for any record.
    expect({
      recordDated: prompt.includes(new Date(night.getTime() - 2 * day).toISOString().slice(0, 10)),
      active: await activeFacts(h, bot.id),
    }).toEqual({ recordDated: true, active: ["The user's manager is Bob."] });
  },
  30000
);

test("overnight review is on unless the setting says off in a usual spelling", () => {
  for (const value of ["false", "FALSE", " False ", "0", "off", "no"])
    expect(memoryDreamingEnabled(value)).toBe(false);
  for (const value of [undefined, "", "true", "1", "on"]) expect(memoryDreamingEnabled(value)).toBe(true);
});

dbItInUTC(
  "dream: retries read half as many exchanges, and a batch refused three times is released",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 30; i++) await queue(h, bot, i);
    const sizes: number[] = [];
    const memory = reviewer(h, async (prompt) => {
      sizes.push(new Set(prompt.match(/Test exchange \[\d+\]/g)).size);
      return "I could not decide.";
    });
    for (let attempt = 0; attempt < 4; attempt++)
      await quiet(() => memory.reviewMemoryDreams(new Date(night.getTime() + attempt * 16 * minute)));
    expect(sizes).toEqual([24, 12, 6]);
    // The six read last are released unchanged; the rest wait for the next night.
    expect(
      await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })
    ).toBe(24);
    expect(await activeFacts(h, bot.id)).toEqual([]);
  },
  60000
);

for (const failure of ["unusable reply", "provider error"] as const) {
  dbItInUTC(`per-turn: restarts cannot reset the ${failure} limit and block later exchanges`, async (h) => {
    const bot = await setup(h);
    const stuck = await queue(h, bot, 1, { foreground: true });
    const later = await queue(h, bot, 2, { foreground: true });
    const limit = failure === "provider error" ? 8 : 3;
    const input = (turn: typeof stuck) => ({
      runId: turn.runId,
      requirePendingRun: true,
      user: turn.content,
      assistant: "Understood.",
    });
    for (let attempt = 1; attempt <= limit; attempt++) {
      const restarted = withoutRetries(reviewer(h, async () => "NONE"), async () => {
        if (failure === "provider error") throw new Error("Simulated transient outage");
        return "Unusable response";
      });
      const done = await quiet(() => restarted.recordTurnMemory(bot.id, input(stuck)));
      expect([attempt, done]).toEqual([attempt, attempt === limit]);
    }
    const next = reviewer(h, async () => add("Lead reports with decisions."));
    expect(await next.recordTurnMemory(bot.id, input(later))).toBe(true);
    expect(await activeFacts(h, bot.id)).toEqual(["Lead reports with decisions."]);
    expect(await h.db.run.count({ where: { botId: bot.id, memoryReviewPending: true } })).toBe(0);
    expect(await h.db.run.count({ where: { botId: bot.id, memoryDreamPending: true } })).toBe(2);
    expect((await h.db.bot.findUniqueOrThrow({ where: { id: bot.id } })).pendingMemoryExchanges).toEqual([]);
  });
}
