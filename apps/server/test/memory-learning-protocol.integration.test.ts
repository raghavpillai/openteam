// The reviewer's reply protocol, the dream off switch, and the overnight schedule.
import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { dbItInUTC, type Harness, type SeededBot } from "./harness";

const night = new Date("2032-04-01T03:00:00Z");
const minute = 60000;
const day = 86400000;

function reviewer(h: Harness, infer: (prompt: string, kind: string) => Promise<string>) {
  return new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: ({ prompt, kind }) => infer(prompt, kind),
  });
}
/** Skip the six seconds of retry backoff an outage costs; the dream code under test is unchanged. */
function fastOutages(memory: AgentDataStore, answer: (prompt: string) => string) {
  (memory as unknown as { inferMemory: (request: { prompt: string }) => Promise<string | null> }).inferMemory =
    async ({ prompt }) => answer(prompt);
  return memory;
}

async function revisionOf(h: Harness, botId: string) {
  const bot = await h.db.bot.findUniqueOrThrow({ where: { id: botId } });
  const shared = (await h.db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  return bot.memoryRevision + shared;
}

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

const setup = async (h: Harness, name = "Protocol bot") => {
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

// The prompt asks for NONE or one JSON array. These are prose refusals, not facts.
for (const reply of [
  "note: nothing new to save here.",
  "profile: nothing worth keeping from this exchange.",
  "log: reviewed, no change needed.",
])
  dbItInUTC(
    `the prose reply ${JSON.stringify(reply)} is not stored as a memory`,
    async (h) => {
      const bot = await setup(h);
      await quiet(() =>
        reviewer(h, async () => reply).recordTurnMemory(bot.id, {
          user: "Please plan the quarterly review for the team.",
          assistant: "Done.",
        })
      );
      expect(await activeFacts(h, bot.id)).toEqual([]);
    },
    30000
  );

dbItInUTC(
  "a provider error on the oldest queued exchange does not hold the dream queue forever",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 25; i++) await queue(h, bot, i);
    const prompts: string[] = [];
    // Every review that reads the oldest exchange times out, night after night.
    const memory = fastOutages(
      reviewer(h, async () => "NONE"),
      (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("[1]")) throw new Error("Provider timed out");
        return "NONE";
      }
    );
    for (let n = 0; n < 4; n++)
      for (let attempt = 0; attempt < 4; attempt++)
        await quiet(() =>
          memory.reviewMemoryDreams(new Date(night.getTime() + n * day + attempt * 16 * minute))
        );
    // The newest exchange, which sits behind the failing one, still reaches a review.
    expect(prompts.some((prompt) => prompt.includes("[25]"))).toBe(true);
  },
  60000
);

dbItInUTC(
  "every retry that night reads half as many exchanges, also after a discarded attempt",
  async (h) => {
    const bot = await setup(h);
    for (let i = 1; i <= 30; i++) await queue(h, bot, i);
    const sizes: number[] = [];
    let call = 0;
    let visitor: string | undefined;
    const memory = reviewer(h, async (prompt) => {
      sizes.push(new Set(prompt.match(/Test exchange \[\d+\]/g)).size);
      call++;
      if (call === 2) {
        // The owner sends a message while the second attempt is thinking: that attempt is discarded.
        visitor = (await h.run(bot, { status: "running" })).id;
      }
      return "I could not decide.";
    });
    await quiet(() => memory.reviewMemoryDreams(night));
    await quiet(() => memory.reviewMemoryDreams(new Date(night.getTime() + 16 * minute)));
    const second = await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } });
    await h.db.run.delete({ where: { id: visitor! } });
    await quiet(() => memory.reviewMemoryDreams(new Date(night.getTime() + 32 * minute)));
    expect({ second: second.status, sizes }).toEqual({ second: "discarded", sizes: [24, 12, 6] });
  },
  60000
);

dbItInUTC(
  "with OPENTEAM_MEMORY_DREAMING=false nothing is queued for a dream and no dream runs",
  async (h) => {
    const bot = await setup(h);
    const previous = process.env.OPENTEAM_MEMORY_DREAMING;
    process.env.OPENTEAM_MEMORY_DREAMING = "false";
    try {
      await queue(h, bot, 1);
      const turn = await queue(h, bot, 2, {
        foreground: true,
        content: "Please remember that I prefer the aisle seat on long flights.",
      });
      const kinds: string[] = [];
      const memory = reviewer(h, async (_prompt, kind) => {
        kinds.push(kind);
        return "NONE";
      });
      expect(
        await memory.recordTurnMemory(bot.id, {
          runId: turn.runId,
          requirePendingRun: true,
          user: turn.content,
          assistant: "Noted.",
        })
      ).toBe(true);
      await memory.reviewMemoryDreams(night);
      const row = await h.db.run.findUniqueOrThrow({ where: { id: turn.runId } });
      expect({
        kinds,
        review: row.memoryReviewPending,
        dream: row.memoryDreamPending,
        jobs: await h.db.memoryDream.count({ where: { botId: bot.id } }),
      }).toEqual({ kinds: ["extraction"], review: false, dream: false, jobs: 0 });
    } finally {
      if (previous === undefined) delete process.env.OPENTEAM_MEMORY_DREAMING;
      else process.env.OPENTEAM_MEMORY_DREAMING = previous;
    }
  },
  30000
);

dbItInUTC(
  "a dream waits for 30 idle minutes, for the 02:00-06:00 window in the owner's zone, and 15 minutes between attempts",
  async (h) => {
    const bot = await setup(h);
    // 03:00 in Tokyo is 18:00 UTC the day before.
    await h.db.userTimeZoneSettings.upsert({
      where: { id: "global" },
      create: { id: "global", detected: "UTC", override: "Asia/Tokyo" },
      update: { override: "Asia/Tokyo" },
    });
    const tokyoNight = new Date("2032-04-01T18:00:00Z");
    await queue(h, bot, 1, { completedAt: new Date(tokyoNight.getTime() - 10 * minute) });
    let calls = 0;
    const memory = reviewer(h, async () => {
      calls++;
      return "I could not decide.";
    });
    const at = async (when: Date) => {
      await quiet(() => memory.reviewMemoryDreams(when));
      return calls;
    };
    // 03:00 UTC is noon in Tokyo.
    expect(await at(night)).toBe(0);
    // In the window, but the owner was active ten minutes ago.
    expect(await at(tokyoNight)).toBe(0);
    expect(await at(new Date(tokyoNight.getTime() + 19 * minute))).toBe(0);
    expect(await at(new Date(tokyoNight.getTime() + 21 * minute))).toBe(1);
    // Fourteen minutes after a failed attempt is too soon; fifteen is not.
    expect(await at(new Date(tokyoNight.getTime() + 35 * minute - 1))).toBe(1);
    expect(await at(new Date(tokyoNight.getTime() + 36 * minute))).toBe(2);
    expect(await at(new Date(tokyoNight.getTime() + 52 * minute))).toBe(3);
    // Three attempts is the limit for the night; the next night starts again.
    expect(await at(new Date(tokyoNight.getTime() + 70 * minute))).toBe(3);
    const job = await h.db.memoryDream.findFirstOrThrow({ where: { botId: bot.id } });
    expect({ day: job.localDay, attempts: job.attempts, status: job.status }).toEqual({
      day: "2032-04-02",
      attempts: 3,
      status: "failed",
    });
  },
  60000
);
