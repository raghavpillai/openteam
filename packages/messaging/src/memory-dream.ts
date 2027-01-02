import type { Prisma, PrismaClient } from "@openteam/db";
import { lockAgentLifecycle } from "./agent-lifecycle";
import {
  directMemoryRunFilter,
  earlierTypedMessagesAnswered,
  isOwnerText,
  retryTypedSource,
} from "./answered-messages";
import { excludeReviewEvidence, learningTokens, reviewPrefix } from "./memory-learning";
import { MemoryPlanRejected, parseMemoryPlan, reviewRecords } from "./memory-plan";
import { readUserTimeZone } from "./user-time-zone";

type Tx = Prisma.TransactionClient;
type Effects = {
  revision(db: Tx, botId: string): Promise<number | null>;
  lock(tx: Tx): Promise<void>;
  infer(prompt: string, current: () => Promise<boolean>): Promise<string | null>;
  apply(
    tx: Tx,
    botId: string,
    plan: ReturnType<typeof parseMemoryPlan>,
    dreamId: string,
    at: Date,
    asOf: Date
  ): Promise<{ added: number; corrected: number; retired: number }>;
};

const idleMs = 30 * 60_000;
const retryMs = 15 * 60_000;
const attemptsPerNight = 3;
const batchSize = 24;
// Failed nights in a row before the exchanges the last attempt read are released.
const failedNightsPerBatch = 3;

// Two words for a failed attempt, so the row can say whether a batch may be
// released without a new column. Before a night's last attempt, "failed" means
// every attempt so far got an answer that could not be used. "unanswered" means
// the night also had a provider error, a timeout, a stopped worker or a
// discarded attempt, so its exchanges stay queued. A night's last attempt always
// ends "failed", and the dream log shows that one word for both.
const UNANSWERED = "unanswered";
const failedStatuses = ["failed", UNANSWERED];
export const dreamLogStatus = (status: string) =>
  failedStatuses.includes(status) ? "failed" : status;

// The clock is a product choice. A local calendar key also handles repeated
// hours at daylight saving transitions and concurrent workers.
export function dreamDay(now: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  if (Number(parts.hour) < 2 || Number(parts.hour) >= 6) return null;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function eligible(botId: string): Prisma.RunWhereInput {
  return {
    botId,
    memoryDreamPending: true,
    memoryReviewPending: false,
    memoryLearningSuppressed: false,
    status: "completed",
    ...directMemoryRunFilter,
    channel: { kind: "bot_dm", archivedAt: null, members: { some: { botId } } },
  };
}

const busy = (now: Date): Prisma.RunWhereInput => ({
  OR: [
    { status: { in: ["queued", "running"] } },
    {
      memoryReviewPending: true,
      status: "completed",
      inboxEvents: { some: { status: "completed" } },
    },
    {
      OR: [{ origin: "user" }, directMemoryRunFilter],
      completedAt: { gt: new Date(now.getTime() - idleMs) },
    },
  ],
});

// Resolve both sides from visible records at claim time and again immediately
// before publishing. A still-existing run alone does not prove its text survived.
async function loadExchanges(tx: Tx, botId: string, where: Prisma.RunWhereInput, take = batchSize) {
  const runs = await tx.run.findMany({
    where,
    orderBy: [{ completedAt: "asc" }, { id: "asc" }],
    take,
    select: {
      id: true,
      origin: true,
      channelId: true,
      userMessageId: true,
      messages: {
        where: { role: "user", status: "completed" },
        select: { id: true, clientId: true },
      },
      visibleMessages: {
        where: { sender: "agent", senderBotId: botId },
        orderBy: { sequence: "asc" },
        select: { channelId: true, content: true, metadata: true },
      },
    },
  });
  // Only user-visible text. Do not replay internal prompts, tool calls, attachment
  // context or hidden wakes. Missing/deleted messages no longer supply evidence.
  const refs = [];
  for (const run of runs) {
    const retry =
      run.origin === "handoff_resume" ? await retryTypedSource(tx, botId, run.id) : null;
    const clientId =
      run.origin === "handoff_resume"
        ? retry?.clientId
        : run.messages.find((m) => m.id === run.userMessageId)?.clientId;
    if (clientId && run.channelId) refs.push({ clientId, channelId: run.channelId, run, retry });
  }
  const messages = refs.length
    ? await tx.channelMessage.findMany({
        where: {
          sender: "user",
          senderBotId: null,
          OR: refs.map(({ clientId, channelId }) => ({ clientId, channelId })),
        },
        select: {
          id: true,
          channelId: true,
          clientId: true,
          createdAt: true,
          sender: true,
          senderBotId: true,
          content: true,
          metadata: true,
        },
      })
    : [];
  // A turn that took over from typed turns which never finished answered their messages
  // too. Those turns are never read on their own, so their text belongs to this exchange.
  const earlier = new Map<string, Awaited<ReturnType<typeof earlierTypedMessagesAnswered>>>();
  for (const { run, retry } of refs)
    earlier.set(run.id, await earlierTypedMessagesAnswered(tx, botId, retry?.runId ?? run.id, retry?.replayed));
  const turns = refs.flatMap(({ clientId, channelId, run }) => {
    const user = messages.find((m) => m.clientId === clientId && m.channelId === channelId);
    if (!user || !isOwnerText(user)) return [];
    const history = earlier.get(run.id);
    const typed = [...(history?.messages.map(m => m.content) ?? []), user.content]
      .filter((text) => text.trim())
      .join("\n");
    const assistant = history?.omitReply ? "" : run.visibleMessages
      // A direct SendToAgent also projects a sender copy onto the bot's home channel.
      .filter(
        (m) =>
          m.channelId === channelId &&
          !(m.metadata && typeof m.metadata === "object" && "toAgent" in m.metadata)
      )
      .map((m) => m.content)
      .join("\n");
    if (!typed || excludeReviewEvidence(typed, assistant)) return [];
    return [
      {
        runId: run.id,
        messageId: user.id,
        at: user.createdAt,
        user: typed,
        assistant,
      },
    ];
  });
  return { runs, turns };
}

// The daily cap uses the local date. A live attempt and the retry delay
// follow the bot even if the owner crosses the international date line.
const blocked = (now: Date): Prisma.MemoryDreamWhereInput => ({
  OR: [
    { status: "running" },
    { status: { not: "completed" }, startedAt: { gt: new Date(now.getTime() - retryMs) } },
  ],
});

async function claim(db: PrismaClient, botId: string, day: string, now: Date, effects: Effects) {
  return db.$transaction(async (tx) => {
    await lockAgentLifecycle(tx, botId);
    if (
      !(await tx.bot.count({
        where: { id: botId, status: "active", subagentIdentity: { is: null } },
      })) ||
      (await tx.run.count({ where: { botId, ...busy(now) } }))
    )
      return;
    // The previous bot in this scan may have taken minutes. The local window
    // may have closed, or a different worker may own this bot on another date.
    if (dreamDay(now, await readUserTimeZone(tx)) !== day) return;
    if (await tx.memoryDream.count({ where: { botId, ...blocked(now) } })) return;
    const previous = await tx.memoryDream.findUnique({
      where: { botId_localDay: { botId, localDay: day } },
    });
    if (previous && (previous.status === "completed" || previous.attempts >= attemptsPerNight))
      return;

    const revision = await effects.revision(tx, botId);
    if (revision === null) return;
    // A correction or deletion after a turn invalidates the older evidence.
    const where = { ...eligible(botId), memoryReviewRevision: revision };
    await tx.run.updateMany({
      where: {
        botId,
        memoryDreamPending: true,
        OR: [{ memoryReviewRevision: null }, { NOT: where }],
      },
      data: { memoryDreamPending: false },
    });
    // An earlier attempt may have been too much to answer in time. Halve the
    // batch on each retry that night, however the attempt before it ended, so a
    // large backlog cannot block itself.
    const earlier = previous?.attempts ?? 0;
    const { runs, turns } = await loadExchanges(
      tx,
      botId,
      where,
      Math.max(1, Math.floor(batchSize / 2 ** earlier))
    );
    const ids = turns.map((t) => t.runId);
    const skipped = runs.filter((r) => !ids.includes(r.id)).map((r) => r.id);
    if (skipped.length)
      await tx.run.updateMany({
        where: { botId, id: { in: skipped } },
        data: { memoryDreamPending: false },
      });
    if (!turns.length) return;

    const data = {
      status: "running",
      startedAt: now,
      finishedAt: null,
      turns: turns.length,
      claimedRunIds: earlier + 1 === attemptsPerNight ? ids : [],
    };
    const job = await tx.memoryDream.upsert({
      where: { botId_localDay: { botId, localDay: day } },
      create: { botId, localDay: day, ...data },
      update: { ...data, attempts: { increment: 1 } },
    });
    // True while no attempt tonight has ended any other way than an unusable answer.
    const unusableSoFar = !previous || previous.status === "failed";
    return { turns, revision, job, ids, unusableSoFar };
  });
}

/** Nights before this one that ended failed after every attempt, back to the last night that did not. */
async function failedNightsBefore(tx: Tx, botId: string, day: string) {
  const failedNight = { status: { in: failedStatuses }, attempts: { gte: attemptsPerNight } };
  const other = await tx.memoryDream.findFirst({
    where: { botId, localDay: { lt: day }, NOT: failedNight },
    orderBy: { localDay: "desc" },
    select: { localDay: true },
  });
  return tx.memoryDream.count({
    where: { botId, localDay: { lt: day, gt: other?.localDay }, ...failedNight },
  });
}

// A long project history can crowd out even the last preference the owner
// corrected. Bound the candidate sets separately, then keep up to ten places
// each for rules and owner facts. Unused places go back to the common ranking.
async function selectDreamRecords(db: PrismaClient, botId: string, text: string) {
  const limit = 100;
  const reserve = 10;
  const own = { namespace: `agent:${botId}` };
  const candidates = (where: Prisma.MemoryFactWhereInput, take: number) =>
    db.memoryFact.findMany({
      where: { ...where, supersededAt: null },
      orderBy: [{ createdAt: "desc" }, { sourceOrdinal: "desc" }],
      select: { id: true, fact: true, tier: true, path: true, createdAt: true, writtenByBotId: true },
      take,
    });
  const [rules, profile, notes] = await Promise.all([
    candidates({ ...own, path: "/bot/rules" }, limit),
    candidates({ namespace: { startsWith: "user:agent:" }, scope: "user", path: "/me/profile" }, limit),
    candidates({ ...own, path: { not: "/bot/rules" } }, 500),
  ]);
  const terms = learningTokens(text);
  const ranked = [...rules, ...profile, ...notes]
    .map((row) => ({
      row,
      score: [...learningTokens(`${row.path} ${row.fact}`)].filter((w) => terms.has(w)).length,
    }))
    .sort((a, b) => b.score - a.score || b.row.createdAt.getTime() - a.row.createdAt.getTime())
    .map(({ row }) => row);
  const selected = new Set([
    ...ranked.filter((row) => row.path === "/bot/rules").slice(0, reserve),
    ...ranked.filter((row) => row.path === "/me/profile").slice(0, reserve),
  ]);
  for (const row of ranked) {
    if (selected.size === limit) break;
    selected.add(row);
  }
  return ranked.filter((row) => selected.has(row)).map(row => ({
    ...row, peer: row.path === "/me/profile" && row.writtenByBotId !== botId,
  }));
}

async function review(db: PrismaClient, botId: string, day: string, now: Date, effects: Effects) {
  const started = Date.now();
  const finish = () => new Date(now.getTime() + Date.now() - started);
  const batch = await claim(db, botId, day, now, effects);
  if (!batch) return;
  const { turns, revision, job, ids } = batch;
  const owner = { id: job.id, attempts: job.attempts, status: "running" };
  // Retry backoff is long enough for a deletion, suppression or new turn.
  // Recheck visible evidence before sending it as well as before publishing.
  const current = async (tx: Tx) => {
    if ((await effects.revision(tx, botId)) !== revision) return false;
    if (await tx.run.count({ where: { botId, ...busy(now) } })) return false;
    const latest = await loadExchanges(tx, botId, {
      ...eligible(botId),
      id: { in: ids },
      memoryReviewRevision: revision,
    });
    // Compare the entire source, including edits past the prompt limit.
    return (
      latest.turns.length === turns.length &&
      latest.turns.every((turn, i) => {
        const original = turns[i]!;
        return (
          turn.runId === original.runId &&
          turn.messageId === original.messageId &&
          turn.at.getTime() === original.at.getTime() &&
          turn.user === original.user &&
          turn.assistant === original.assistant
        );
      })
    );
  };
  try {
    const excerpts = turns.map(({ at, user, assistant }) => ({
      at,
      user: reviewPrefix(user, 3000),
      assistant: reviewPrefix(assistant, 1500),
    }));
    const shown = await selectDreamRecords(db, botId, excerpts.map((turn) => turn.user).join(" "));
    const prompt = `Active records: ${reviewRecords(shown)}\nDirect exchanges: ${JSON.stringify(excerpts)}`;
    const response = await effects.infer(
      prompt,
      async () =>
        !!(await db.memoryDream.count({ where: { ...owner, bot: { status: "active" } } })) &&
        (await current(db))
    );
    await db.$transaction(
      async (tx) => {
        await lockAgentLifecycle(tx, botId);
        await effects.lock(tx);
        // Take the job row lock before touching any facts. A lease expiry scan
        // must not replace this attempt while it is publishing its changes.
        if (!(await tx.memoryDream.updateMany({ where: owner, data: { status: "running" } })).count)
          return;
        const bot = await tx.bot.findUnique({
          where: { id: botId },
          select: { status: true, memoryRevision: true },
        });
        if (response === null || bot?.status !== "active" || !(await current(tx))) {
          await tx.memoryDream.updateMany({
            where: owner,
            data: { status: "discarded", finishedAt: finish(), claimedRunIds: [] },
          });
          return;
        }
        // Stale output belongs to a discarded attempt even if it would conflict
        // with records shown before an owner edit. Only validate current output.
        // A backlog can be days old. It must not rewrite a record learned since.
        const asOf = new Date(Math.max(...turns.map((turn) => turn.at.getTime())));
        const plan = parseMemoryPlan(response, shown, {
          allowUserProfile: true,
          ownerEvidence: excerpts.map(turn => turn.user),
          asOf,
        });
        const counts = await effects.apply(tx, botId, plan, job.id, now, asOf);
        await tx.run.updateMany({
          where: { botId, id: { in: ids } },
          data: { memoryDreamPending: false },
        });
        if (counts.corrected || counts.retired) {
          // Only advance later receipts across this review's own changes.
          // Keep the shared revision observed at claim, so a concurrent owner
          // correction on another bot still fences every older receipt.
          const updated = await tx.bot.findUniqueOrThrow({
            where: { id: botId },
            select: { memoryRevision: true },
          });
          const delta = updated.memoryRevision - bot.memoryRevision;
          if (delta)
            await tx.run.updateMany({
              where: { ...eligible(botId), memoryReviewRevision: revision },
              data: { memoryReviewRevision: { increment: delta } },
            });
        }
        await tx.memoryDream.update({
          where: { id: job.id },
          data: { ...counts, status: "completed", finishedAt: finish(), claimedRunIds: [] },
        });
      },
      { timeout: 15000 }
    );
  } catch (error) {
    // Errors may embed private text. Store only retry metadata and never log the prompt.
    await failAttempt(
      db,
      job,
      finish(),
      error instanceof MemoryPlanRejected && batch.unusableSoFar
    );
  }
}

// A worker lost on the final attempt must follow the same release policy as a
// provider timeout. Never reconstruct a batch from a queue that may have changed.
async function failAttempt(
  db: PrismaClient,
  job: { id: string; botId: string; attempts: number; localDay: string; claimedRunIds: string[] },
  finishedAt: Date,
  unusable: boolean
) {
  const { id, botId, attempts, localDay, claimedRunIds } = job;
  const last = attempts >= attemptsPerNight;
  await db.$transaction(async (tx) => {
    await lockAgentLifecycle(tx, botId);
    const failed = await tx.memoryDream.updateMany({
      where: { id, attempts, status: "running" },
      data: { status: last || unusable ? "failed" : UNANSWERED, finishedAt, claimedRunIds: [] },
    });
    if (!failed.count || !last || !claimedRunIds.length) return;
    if (
      unusable ||
      ((await failedNightsBefore(tx, botId, localDay)) + 1) % failedNightsPerBatch === 0
    )
      await tx.run.updateMany({
        where: { botId, id: { in: claimedRunIds }, memoryDreamPending: true },
        data: { memoryDreamPending: false },
      });
  });
}

export async function reviewDreams(
  db: PrismaClient,
  injectedTime: Date | undefined,
  effects: Effects,
  cursor?: string
) {
  const now = injectedTime ?? new Date();
  const recent = new Date(now.getTime() - retryMs);
  // Recover interrupted jobs without retaining a running status forever, also
  // outside the nightly window. A restarted attempt receives a new attempt
  // number, fencing the old result. An attempt that stopped gave no answer.
  const stale = { status: "running", startedAt: { lte: recent } };
  await db.memoryDream.updateMany({
    where: { ...stale, attempts: { lt: attemptsPerNight } },
    data: { status: UNANSWERED, finishedAt: now },
  });
  const interrupted = await db.memoryDream.findMany({
    where: { ...stale, attempts: { gte: attemptsPerNight } },
    orderBy: { startedAt: "asc" },
    take: 32,
  });
  for (const job of interrupted) {
    try {
      await failAttempt(db, job, now, false);
    } catch {
      // Recovery is retried on the next scan. Never log provider or database text.
      console.warn(`Could not recover interrupted dream ${job.id}`);
    }
  }
  const day = dreamDay(now, await readUserTimeZone(db));
  if (!day) return;
  // Advance even when both claim transactions fail and leave no job row.
  // Otherwise the same two bots can consume every scan for the whole night.
  const candidates = (id: Prisma.BotWhereInput["id"], take: number) =>
    db.bot.findMany({
      where: {
        id,
        status: "active",
        subagentIdentity: { is: null },
        runs: { some: { memoryDreamPending: true }, none: busy(now) },
        memoryDreams: {
          none: {
            OR: [
              blocked(now),
              { localDay: day, status: "completed" },
              { localDay: day, attempts: { gte: attemptsPerNight } },
            ],
          },
        },
      },
      orderBy: { id: "asc" },
      select: { id: true },
      take,
    });
  const bots = await candidates(cursor ? { gt: cursor } : undefined, 2);
  if (cursor && bots.length < 2) bots.push(...(await candidates({ lte: cursor }, 2 - bots.length)));
  // Bound worker shutdown and concurrency even when the provider is unavailable.
  for (const bot of bots) {
    try {
      await review(db, bot.id, day, injectedTime ?? new Date(), effects);
    } catch {
      // One bot's failure must not cost the other its turn tonight.
    }
  }
  return bots.at(-1)?.id;
}
