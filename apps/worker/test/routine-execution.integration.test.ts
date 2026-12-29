import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { createRoutineHarness } from "../../../packages/messaging/test/fixtures/routines";
import { RoutineService } from "../../../packages/messaging/src/routines";
import { WakeWorker } from "../src/worker";
import { errorResponse } from "../../server/src/http";
import { RoutineWebhooksService } from "../../server/src/services/routine-webhooks";
import { RunService } from "../../server/src/services/run-service";
import { SubagentService } from "../../server/src/services/subagent/service";

let harness: Awaited<ReturnType<typeof createRoutineHarness>>;
beforeAll(async () => {
  if (process.env.OPENTEAM_TEST_DATABASE_URL) harness = await createRoutineHarness();
});
afterAll(async () => {
  await harness?.close();
});
const integration = test.skipIf(!process.env.OPENTEAM_TEST_DATABASE_URL);
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A routine fixture with a database-backed worker around its messaging and routine service. */
async function fixture() {
  const f = await harness.fixture();
  const worker: any = Object.assign(Object.create(WakeWorker.prototype), {
    prisma: harness.db, messaging: f.messaging, routines: f.service, agentData: f.store, workspaceRoot: harness.root,
  });
  return { ...f, worker };
}
const callback = (f: Fixture, runId: string, path = `/tmp/routine-${randomUUID()}.log`) =>
  f.messaging.completeShell({
    id: randomUUID(),
    scope: f.botId,
    channelId: f.channelId,
    automationRunId: runId,
    outputPath: path,
    exitCode: 0,
    title: "Finished",
  });
function stops(f: Fixture) {
  const fetch = async () => Response.json({ stopped: true });
  return new SubagentService(
    harness.db,
    f.messaging,
    new RunService(harness.db, fetch),
    harness.root,
    fetch,
    f.store
  );
}
async function execute(f: Fixture) {
  const receipt = await f.service.runNow(f.botId, f.routineId, randomUUID());
  return harness.db.routineExecution.findUniqueOrThrow({ where: { id: receipt.id } });
}
async function start(f: Fixture) {
  const root = (await execute(f)).runId!;
  expect((await f.worker.claim(f.botId))?.runId).toBe(root);
  return root;
}
async function terminal(runId: string, status: "completed" | "failed" = "completed") {
  await harness.db.run.update({ where: { id: runId }, data: { status, completedAt: new Date() } });
  await harness.db.inboxEvent.updateMany({
    where: { runId },
    data: { status: "completed", completedAt: new Date() },
  });
  await harness.db.botRunLease.deleteMany({ where: { runId } });
}

integration("signed webhook bursts survive a busy worker and drain in bounded batches after restart", async () => {
  const f = await fixture();
  const webhooks = new RoutineWebhooksService(harness.db,
    f.service.dispatchRoutineWebhook.bind(f.service), "synthetic-routine-burst-fixture-root-secret");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      try {
        const id = new URL(request.url).pathname.split("/").at(-1)!;
        return await webhooks.receive(id, request) ?? new Response(null, { status: 404 });
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
  try {
    const routineId = await f.create({ trigger: { type: "webhook" } });
    await webhooks.setAddress({ provider: "cloudflare", origin: "https://fixture.example.test" });
    const signed = (await webhooks.rotate(routineId, "signed"))!;
    const endpoint = new URL(new URL(signed.url!).pathname, server.url);
    const receive = async (id: string) => {
      const body = JSON.stringify({ kind: "research", text: `Research report ${id}` });
      const signature = createHmac("sha256", signed.signingKey!).update(body).digest("hex");
      const response = await fetch(endpoint, { method: "POST", body, headers: {
        "x-openteam-signature-256": `sha256=${signature}`,
        "idempotency-key": id,
      } });
      await response.text();
      expect(response.status).toBe(202);
    };

    const ids = Array.from({ length: 76 }, (_, i) => `report-${i}`);
    await receive(ids[0]!);
    const first = await f.worker.claim(f.botId);
    expect(first).not.toBeNull();

    for (let i = 1; i < ids.length; i += 15) {
      await Promise.all(ids.slice(i, i + 15).map(receive));
    }
    await Promise.all(ids.slice(-6).map(receive));

    const executions = await harness.db.routineExecution.findMany({ where: { routineId } });
    expect(executions.map(({ events }) => (events as unknown[]).length).sort((a, b) => a - b))
      .toEqual([1, 25, 25, 25]);
    const restarted = Object.assign(Object.create(WakeWorker.prototype), {
      prisma: harness.db, messaging: f.messaging, routines: f.service, agentData: f.store, workspaceRoot: harness.root,
    });
    await restarted.recoverRoutineExecutions();
    expect(await harness.db.routineExecution.count({ where: { routineId, runId: { not: null } } })).toBe(1);

    await terminal(first!.runId);
    const delivered = [ids[0]!];
    for (let i = 0; i < 3; i++) {
      await restarted.recoverRoutineExecutions();
      const claimed = await restarted.claim(f.botId);
      expect(claimed).not.toBeNull();
      const { events } = await harness.db.routineExecution.findUniqueOrThrow({ where: { runId: claimed!.runId } });
      const batch = (events as Array<{ id: string }>).map(({ id }) => id);
      expect(batch).toHaveLength(25);
      const message = await harness.db.message.findFirstOrThrow({ where: { runId: claimed!.runId } });
      for (const id of batch) expect(message.content).toContain(JSON.stringify(id));
      delivered.push(...batch);
      await terminal(claimed!.runId);
    }
    await restarted.recoverRoutineExecutions();
    expect(delivered.sort()).toEqual(ids.sort());
    expect(await restarted.claim(f.botId)).toBeNull();
    expect(await harness.db.routineExecution.count({ where: { routineId, status: "completed" } })).toBe(4);
  } finally {
    await server.stop(true);
    await webhooks.setAddress({ provider: "cloudflare", origin: null });
    await f.cleanup();
  }
}, 20_000);

integration("queued group webhooks batch before the first claim and drain after each room turn", async () => {
  const f = await fixture();
  try {
    const { routineId } = await f.group({ type: "webhook" });
    const { webhookKeyVersion } = await f.read(routineId);
    expect(webhookKeyVersion).toBeString();
    const ids = Array.from({ length: 52 }, (_, i) => `room-report-${i}`);
    for (const id of [...ids, ids[25]!, ids[51]!]) {
      await f.service.dispatchRoutineWebhook(routineId, webhookKeyVersion!,
        { id, source: "webhook", kind: "research", text: id }, new Date());
    }

    const delivered: string[] = [];
    for (const size of [25, 25, 2]) {
      const admitted = await harness.db.routineExecution.findMany({
        where: { routineId, channelMessageId: { not: null }, status: "queued" },
      });
      expect(admitted).toHaveLength(1);
      const { channelMessageId, events } = admitted[0]!;
      const batch = (events as Array<{ id: string }>).map(({ id }) => id);
      expect(batch).toHaveLength(size);
      expect(batch).toEqual(ids.slice(delivered.length, delivered.length + size));
      const message = await harness.db.channelMessage.findUniqueOrThrow({ where: { id: channelMessageId! } });
      for (const id of batch) expect(message.content).toContain(JSON.stringify(id));
      delivered.push(...batch);

      const claimed = await f.worker.claim(f.botId);
      expect(claimed).not.toBeNull();
      const round = await harness.db.channelRound.findFirstOrThrow({ where: { rootMessageId: message.id } });
      await terminal(claimed!.runId);
      await harness.db.channelDelivery.updateMany({ where: { roundId: round.id }, data: { status: "completed" } });
      await harness.db.channelRound.update({ where: { id: round.id }, data: { status: "completed", completedAt: new Date() } });
      await f.worker.recoverRoutineExecutions();
    }
    expect(delivered).toEqual(ids);
    expect(await f.worker.claim(f.botId)).toBeNull();
    expect(await harness.db.routineExecution.count({ where: { routineId, status: "completed" } })).toBe(3);
  } finally {
    await f.cleanup();
  }
}, 20_000);

integration(
  "actual Stop during a routine continuation stops its original context and fences later callbacks",
  async () => {
    const f = await fixture();
    try {
      const root = await start(f);
      await terminal(root);
      await callback(f, root);
      const continuation = await f.worker.claim(f.botId);
      expect(continuation?.origin).toBe("routine");
      await Effect.runPromise(stops(f).stopRun(continuation!.runId));
      expect(
        (await harness.db.run.findUniqueOrThrow({ where: { id: root } })).requestStoppedAt
      ).not.toBeNull();
      expect((await callback(f, root)).delivered).toBe(false);
      expect(await f.worker.claim(f.botId)).toBeNull();
      await f.worker.recoverRoutineExecutions();
      expect(
        (await harness.db.routineExecution.findUniqueOrThrow({ where: { runId: root } })).status
      ).toBe("cancelled");
    } finally {
      await f.cleanup();
    }
  }
);

integration(
  "periodic recovery retries a committed group round after its handoff failed and settles its failed delivery",
  async () => {
    const f = await fixture();
    try {
      const g = await f.group({ type: "cron", schedule: "@every 5m" });
      const row = await harness.db.routine.findUniqueOrThrow({ where: { id: g.routineId } });
      const fault = new RoutineService(
        harness.db,
        {
          enqueueWake: f.messaging.enqueueWake.bind(f.messaging),
          createGroupRound: f.messaging.createGroupRound.bind(f.messaging) as never,
          advanceRound: async () => {
            throw new Error("Transient handoff failure");
          },
        },
        f.store
      );
      expect(await fault.dispatchDue(row.nextRunAt!)).toBe(1);
      await f.worker.recoverRoutineExecutions();
      const execution = await harness.db.routineExecution.findFirstOrThrow({
        where: { routineId: g.routineId },
      });
      const round = await harness.db.channelRound.findFirstOrThrow({
        where: { rootMessageId: execution.channelMessageId! },
      });
      expect(round.status).toBe("running");
      expect(await harness.db.run.count({ where: { channelId: g.channelId } })).toBe(1);
      // Once the room settles with a failed delivery, recovery fails the execution and its ledger.
      await harness.db.run.updateMany({ where: { channelId: g.channelId }, data: { status: "failed", completedAt: new Date() } });
      await harness.db.channelDelivery.updateMany({ where: { roundId: round.id }, data: { status: "failed" } });
      await harness.db.channelRound.update({ where: { id: round.id }, data: { status: "completed", completedAt: new Date() } });
      await f.worker.recoverRoutineExecutions();
      expect(await harness.db.routineExecution.findUniqueOrThrow({ where: { id: execution.id } }))
        .toMatchObject({ status: "failed", error: { code: "group_routine_delivery_failed" } });
      const { runLedger } = await harness.db.routine.findUniqueOrThrow({ where: { id: g.routineId } });
      expect((runLedger as any[]).at(-1)).toMatchObject({ id: execution.id, trigger: "schedule", status: "error", errorKind: "group_routine_delivery_failed" });
      expect(await harness.db.event.count({ where: { topic: "routine.execution.failed", entityId: execution.id } })).toBe(1);
    } finally {
      await f.cleanup();
    }
  }
);
