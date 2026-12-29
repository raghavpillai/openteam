import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WakeWorker } from "../src/worker";

const databaseUrl = process.env.OPENTEAM_TEST_DATABASE_URL;
for (const status of ["completed", "failed", "cancelled", "interrupted", "running"] as const) {
  test.skipIf(!databaseUrl)(`a ${status} run's unexpired lease ${["running"].includes(status) ? "protects active work" : "does not block the next message after a crash"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "terminal-lease-"));
    const keys = ["DATABASE_URL", "OPENTEAM_WORKSPACE_ROOT", "OPENTEAM_AGENT_DATA_ROOT"] as const;
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    Object.assign(process.env, { DATABASE_URL: databaseUrl, OPENTEAM_WORKSPACE_ROOT: root, OPENTEAM_AGENT_DATA_ROOT: join(root, "data") });
    const worker = new WakeWorker();
    const db = worker.prisma;
    const botId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    try {
      await db.bot.create({ data: { id: botId, name: "Crash recovery", defaultDirectory: root, status: "active", onboardingStatus: "completed", conversation: { create: { id: conversationId } } } });
      await db.channel.create({ data: { id: channelId, kind: "bot_dm", name: "Crash recovery", directKey: `bot:${botId}`, members: { create: { botId, ordinal: 0 } } } });
      const old = await db.run.create({ data: { botId, conversationId, channelId, userMessageId: crypto.randomUUID(), status } });
      await db.botRunLease.create({ data: { botId, runId: old.id, ownerId: "prior-worker", expiresAt: new Date(Date.now() + 120_000) } });
      const next = await db.run.create({ data: { botId, conversationId, channelId, userMessageId: crypto.randomUUID(), status: "queued" } });
      await db.inboxEvent.create({ data: { botId, conversationId, runId: next.id, idempotencyKey: crypto.randomUUID(), type: "user.message", payload: { content: "Continue after restart", clientId: crypto.randomUUID(), channelId } } });
      const claimed = await (worker as unknown as { claim(id: string): Promise<{ runId: string } | null> }).claim(botId);
      if (["running"].includes(status)) {
        expect(claimed).toBeNull();
        expect(await db.botRunLease.findFirst({ where: { botId } })).toMatchObject({ runId: old.id, ownerId: "prior-worker" });
      } else {
        expect(claimed?.runId).toBe(next.id);
        expect(await db.botRunLease.findFirst({ where: { botId } })).toMatchObject({ runId: next.id });
      }
    } finally {
      await db.bot.deleteMany({ where: { id: botId } });
      await db.channel.deleteMany({ where: { id: channelId } });
      await worker.stop();
      for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
      await rm(root, { recursive: true, force: true });
    }
  });
}

test.skipIf(!databaseUrl)("settling a finished turn waits for a claim that is clearing its lease instead of deadlocking", async () => {
  const root = await mkdtemp(join(tmpdir(), "settlement-claim-"));
  const keys = ["DATABASE_URL", "OPENTEAM_WORKSPACE_ROOT", "OPENTEAM_AGENT_DATA_ROOT"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { DATABASE_URL: databaseUrl, OPENTEAM_WORKSPACE_ROOT: root, OPENTEAM_AGENT_DATA_ROOT: join(root, "data") });
  const worker = new WakeWorker();
  const internals = worker as unknown as { claim(id: string): Promise<{ runId: string; inboxId: string } | null>; settleCompletedWake(claimed: unknown): Promise<void> };
  const db = worker.prisma;
  const botId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const gate = `bot-run-claim:${botId}`;
  try {
    await worker.boss.start();
    await worker.boss.createQueue("transcript-project");
    await db.bot.create({ data: { id: botId, name: "Settlement order", defaultDirectory: root, status: "active", onboardingStatus: "completed", conversation: { create: { id: conversationId } } } });
    await db.channel.create({ data: { id: channelId, kind: "bot_dm", name: "Settlement order", directKey: `bot:${botId}`, members: { create: { botId, ordinal: 0 } } } });
    const run = await db.run.create({ data: { botId, conversationId, channelId, userMessageId: crypto.randomUUID(), status: "queued" } });
    await db.inboxEvent.create({ data: { botId, conversationId, runId: run.id, idempotencyKey: crypto.randomUUID(), type: "user.message", payload: { content: "Finish this", clientId: crypto.randomUUID(), channelId } } });
    const claimed = (await internals.claim(botId))!;
    // The computer reported the turn complete; its lease is now a finished run's lease.
    await db.run.update({ where: { id: run.id }, data: { status: "completed", completedAt: new Date() } });
    let settlement: Promise<void> | undefined;
    // Another worker's claim holds the bot's claim gate, then clears finished runs' leases.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${gate}))`;
      settlement = internals.settleCompletedWake(claimed);
      for (const deadline = Date.now() + 10_000; ; await Bun.sleep(20)) {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = (hashtext(${gate})::bigint & 4294967295)`;
        if (waiting) break;
        if (Date.now() > deadline) throw new Error("Settlement never waited for the claim gate");
      }
      await tx.botRunLease.deleteMany({ where: { botId, run: { status: { in: ["completed", "failed", "cancelled", "interrupted"] } } } });
    });
    await settlement;
    expect(await db.inboxEvent.findUniqueOrThrow({ where: { id: claimed.inboxId } })).toMatchObject({ status: "completed" });
    expect(await db.botRunLease.count({ where: { botId } })).toBe(0);
  } finally {
    await db.bot.deleteMany({ where: { id: botId } });
    await db.channel.deleteMany({ where: { id: channelId } });
    await worker.stop();
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
