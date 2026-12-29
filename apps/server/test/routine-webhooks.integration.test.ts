import { expect } from "bun:test";
import { createHmac } from "node:crypto";
import { ROUTINE_WEBHOOK_HISTORY_LIMIT } from "@openteam/contracts";
import { RoutineService } from "@openteam/messaging";
import { RoutineWebhooksService } from "../src/services/routine-webhooks";
import { DurableStateService } from "../src/update-state";
import { errorResponse } from "../src/http";
import { dbIt } from "./harness";

dbIt("a private URL wakes only its routine, reports delivery, and can require signatures", async (h) => {
  const { id: botId } = await h.bot("Webhook QA");
  const routines = new RoutineService(h.db, h.messaging, h.store);
  const hooks = new RoutineWebhooksService(h.db, routines.dispatchRoutineWebhook.bind(routines),
    "synthetic-root-key-for-routine-webhook-integration");
  const create = (name: string, trigger: unknown) => routines.mutate(botId, crypto.randomUUID(), null,
    { action: "create", name, prompt: "Summarize the result.", trigger });
  const one = await create("Build failure", { type: "webhook", where: { path: ["build", "status"], equals: "failed" } });
  const other = await create("All builds", { type: "webhook" });
  const oneId = String(one.id);
  const otherId = String(other.id);
  h.onClose(() => h.db.routineWebhookSettings.deleteMany());
  expect(await hooks.view(oneId)).toEqual({
    url: null, signingKey: null, mode: "url", lastDelivery: null, recentDeliveries: [],
    filterDescriptions: ['"build" → "status" equals "failed"'],
  });
  await expect(hooks.setAddress({ origin: "https://hooks.example.test", provider: "existing" }))
    .rejects.toMatchObject({ code: "invalid_webhook_provider" });
  await expect(hooks.setAddress({ origin: "https://example.test/path", provider: "cloudflare" }))
    .rejects.toMatchObject({ code: "invalid_webhook_url" });
  await expect(hooks.setAddress({ origin: "https://hooks.example.test", provider: "funnel" }))
    .rejects.toMatchObject({ code: "invalid_webhook_url" });
  await expect(hooks.setAddress({ origin: "https://hooks.example.test:8443", provider: "cloudflare" }))
    .rejects.toMatchObject({ code: "invalid_webhook_url" });
  const funnel = await hooks.setAddress({ origin: "https://build.tailnet.ts.net:8443", provider: "funnel" });
  expect((await hooks.view(oneId))?.url).toStartWith(`${funnel?.origin}/api/v0/automation-hooks/rt_${oneId}_`);
  await hooks.setAddress({ origin: "https://hooks.example.test", provider: "cloudflare" });
  const original = (await hooks.view(oneId))!.url!;
  expect(original).toStartWith(`https://hooks.example.test/api/v0/automation-hooks/rt_${oneId}_`);
  expect((await hooks.view(otherId))?.url).not.toBe(original);
  await hooks.setAddress({ origin: null, provider: "funnel" });
  expect((await hooks.view(oneId))?.url).toBe(original);
  await routines.mutate(botId, crypto.randomUUID(), null,
    { action: "update", id: oneId, prompt: "Explain the result in one sentence." });
  expect((await hooks.view(oneId))?.url).toBe(original);

  const payload = JSON.stringify({ build: { status: "failed" }, number: 91 });
  const send = (url: string, body: string, headers: Record<string, string> = {}) =>
    hooks.receive(new URL(url).pathname.split("/").at(-1)!, new Request(url, { method: "POST", body, headers }));
  const executions = (routineId: string) => h.db.routineExecution.findMany({ where: { routineId } });
  const discardedValue = "fixture-private-body-value";
  const missed = await send(original, JSON.stringify({ build: { status: discardedValue } }), { "x-fixture-secret": "fixture-header-secret" });
  expect(missed?.status).toBe(200);
  expect(await missed?.json()).toMatchObject({ reason: "value_mismatch" });
  expect((await hooks.view(oneId))?.lastDelivery).toMatchObject({ status: "filtered", runStatus: null });
  expect(await executions(oneId)).toHaveLength(0);
  const state = new DurableStateService(h.db, routines, h.store, h.messaging);
  const inspect = () => state.executeTool(botId, crypto.randomUUID(), "UpdateRoutine", { action: "get", id: oneId });
  const filtered = await inspect();
  expect(filtered).toMatchObject({ recent_runs: [], webhook: {
    provider: "cloudflare", mode: "url", lastDelivery: { status: "filtered", runStatus: null },
  } });
  expect(filtered.webhook).not.toHaveProperty("url");
  expect(filtered.webhook).not.toHaveProperty("signingKey");
  expect(JSON.stringify(filtered)).not.toContain(new URL(original).pathname);
  const duplicateResponses = await Promise.all(Array.from({ length: 8 }, () =>
    send(original, payload, { "idempotency-key": "build-91" })));
  expect(duplicateResponses.map((response) => response?.status)).toEqual(Array(8).fill(202));
  expect(await executions(oneId)).toMatchObject([{ events: [{ id: "build-91", body: JSON.parse(payload) }] }]);
  expect(await executions(otherId)).toHaveLength(0);
  const afterRetries = await inspect();
  expect(afterRetries).toMatchObject({
    recent_runs: [{ status: "queued" }], webhook: { lastDelivery: { runStatus: "queued" } },
  });
  const receipts = (await hooks.view(oneId))!.recentDeliveries;
  expect(receipts.filter(({ status }) => status === "duplicate")).toHaveLength(7);
  const originalRun = receipts.find(({ status }) => status === "queued")?.executionId;
  expect(originalRun).toBeString();
  expect(receipts.filter(({ status }) => status === "duplicate").every(({ executionId }) => executionId === originalRun)).toBe(true);
  expect(receipts).toContainEqual(expect.objectContaining({ status: "filtered", filterReason: "value_mismatch" }));
  expect(JSON.stringify(afterRetries)).not.toContain(discardedValue);
  expect(JSON.stringify(afterRetries)).not.toContain("fixture-header-secret");
  expect(JSON.stringify(afterRetries)).not.toContain("build-91");
  expect(JSON.stringify(afterRetries)).not.toContain((await h.db.routine.findUniqueOrThrow({ where: { id: oneId } })).webhookKeyVersion!);

  await routines.mutate(botId, crypto.randomUUID(), null, { action: "pause", id: oneId });
  expect((await send(original, payload))?.status).toBe(409);
  expect((await hooks.view(oneId))?.lastDelivery).toMatchObject({ status: "paused" });
  await routines.mutate(botId, crypto.randomUUID(), null, { action: "resume", id: oneId });
  let finishBody!: (value: Uint8Array) => void;
  const reading = Promise.withResolvers<void>();
  const inFlight = hooks.receive(new URL(original).pathname.split("/").at(-1)!, new Request(original, {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        reading.resolve();
        return new Promise<void>((resolve) => {
          finishBody = (chunk) => { controller.enqueue(chunk); controller.close(); resolve(); };
        });
      },
    }, { highWaterMark: 0 }),
  }));
  await reading.promise;
  const rotated = (await hooks.rotate(oneId, "url"))!.url!;
  finishBody(new TextEncoder().encode(payload));
  await expect(inFlight).rejects.toMatchObject({ status: 404 });
  expect(rotated).not.toBe(original);
  await expect(send(original, payload)).rejects.toMatchObject({ status: 404 });
  expect((await hooks.view(oneId))?.lastDelivery).toBeNull();
  expect((await hooks.view(oneId))?.recentDeliveries).toHaveLength(10);
  expect((await hooks.view(oneId))?.recentDeliveries.every(({ previousCredentials }) => previousCredentials)).toBe(true);
  await expect(send(rotated, "not JSON")).rejects.toMatchObject({ status: 400 });
  expect((await hooks.view(oneId))?.lastDelivery).toMatchObject({ status: "failed", failure: "invalid_json" });
  await expect(send(rotated, " ".repeat(32_001))).rejects.toMatchObject({ status: 413 });
  expect(await inspect()).toMatchObject({ webhook: { lastDelivery: { status: "failed", failure: "body_too_large", runStatus: null } } });

  // Let an older request finish after a newer delivery; its error shouldn't replace the receipt.
  const bodyGate = Promise.withResolvers<void>();
  const malformed = Promise.withResolvers<Uint8Array>();
  const late = hooks.receive(new URL(rotated).pathname.split("/").at(-1)!, new Request(rotated, {
    method: "POST",
    body: new ReadableStream({ async pull(controller) {
      bodyGate.resolve();
      controller.enqueue(await malformed.promise);
      controller.close();
    } }, { highWaterMark: 0 }),
  }));
  await bodyGate.promise;
  await Bun.sleep(5);
  expect((await send(rotated, payload, { "idempotency-key": "recovery-after-invalid-body" }))?.status).toBe(202);
  malformed.resolve(new TextEncoder().encode("invalid JSON"));
  await expect(late).rejects.toMatchObject({ status: 400 });
  expect((await hooks.view(oneId))?.lastDelivery).toMatchObject({ status: "queued", runStatus: "queued" });
  expect((await hooks.view(oneId))?.lastDelivery).not.toHaveProperty("failure");
  expect((await hooks.view(oneId))?.recentDeliveries.slice(0, 2)).toMatchObject([
    { status: "queued" }, { status: "failed", failure: "invalid_json" },
  ]);

  const signed = (await hooks.rotate(oneId, "signed"))!;
  expect(signed.url).toBe(`https://hooks.example.test/api/v0/automation-hooks/rt_${oneId}`);
  expect(signed.signingKey).toBeTruthy();
  await expect(send(rotated, payload)).rejects.toMatchObject({ status: 404 });
  await expect(send(signed.url!, payload)).rejects.toMatchObject({ status: 401 });
  expect((await hooks.view(oneId))?.lastDelivery).toBeNull();
  const signature = createHmac("sha256", signed.signingKey!).update(payload).digest("hex");
  expect((await send(signed.url!, payload, { "x-openteam-signature-256": "sha256=" + signature }))?.status).toBe(202);
  const signedState = await inspect();
  expect(signedState).toMatchObject({ webhook: { provider: "cloudflare", mode: "signed" } });
  expect(JSON.stringify(signedState)).not.toContain(signed.signingKey!);
  await routines.mutate(botId, crypto.randomUUID(), null, { action: "delete", id: oneId });
  await expect(send(signed.url!, payload, { "x-openteam-signature-256": "sha256=" + signature }))
    .rejects.toMatchObject({ status: 404 });
});

dbIt("a group webhook routine gets a copy action in its room", async (h) => {
  const bot = await h.bot("Release agent");
  const group = await h.channel({
    kind: "group", name: "Release room", members: { create: { botId: bot.id, ordinal: 0 } },
  });
  const routines = new RoutineService(h.db, h.messaging, h.store);
  const created = await routines.mutateOwner({ kind: "group", id: group.id }, crypto.randomUUID(),
    null, { action: "create", name: "Check release", prompt: "Report the result", trigger: { type: "webhook" } });
  const message = await h.db.channelMessage.findFirstOrThrow({ where: { channelId: group.id, sender: "system" } });
  expect(message.metadata).toMatchObject({
    type: "event", event: { type: "automation-changed", action: "created", automationId: created.id, webhook: true },
  });
});

dbIt("signed deliveries to an agent-authored webhook survive a lost response and respect pause", async (h) => {
  const { id: botId } = await h.bot("Signed webhook QA");
  const routines = new RoutineService(h.db, h.messaging, h.store);
  const state = new DurableStateService(h.db, routines, h.store, h.messaging);
  const tool = (args: unknown) => state.executeTool(botId, crypto.randomUUID(), "UpdateRoutine", args);
  const routine = await tool({
    action: "create", name: "Build alerts", prompt: "Summarize the completed build.",
    trigger: { type: "webhook" },
  });
  expect(routine).toMatchObject({ created: true, enabled: true });
  const routineId = String(routine.id);
  let dropAcknowledgement = true;
  let queueOffline = true;
  const hooks = new RoutineWebhooksService(h.db, async (id, version, event, receivedAt, receiptId) => {
    if (event.id === "queued-after-recovery" && queueOffline) throw new Error("Fixture queue outage");
    const execution = await routines.dispatchRoutineWebhook(id, version, event, receivedAt, receiptId);
    if (event.id === "lost-response" && dropAcknowledgement) {
      dropAcknowledgement = false;
      throw new Error("Fixture lost the response after persisting the event");
    }
    return execution;
  }, "synthetic-root-key-for-routine-webhook-integration");
  h.onClose(() => h.db.routineWebhookSettings.deleteMany());
  await hooks.setAddress({ origin: "https://fixture.example.test", provider: "cloudflare" });
  const signed = (await hooks.rotate(routineId, "signed"))!;
  const url = signed.url!;
  const key = signed.signingKey!;
  const segment = new URL(url).pathname.split("/").at(-1)!;
  const receive = (id: string, signingSecret = key) => {
    const body = JSON.stringify({ kind: "build-completed", text: "Build 42 finished" });
    const digest = createHmac("sha256", signingSecret).update(body).digest("hex");
    return hooks.receive(segment, new Request(url, {
      method: "POST", body, headers: { "x-openteam-signature-256": `sha256=${digest}`, "idempotency-key": id },
    }));
  };
  const executions = () => h.db.routineExecution.findMany({ where: { routineId } });
  await expect(receive("first", "incorrect-key")).rejects.toMatchObject({ status: 401 });
  expect(await executions()).toHaveLength(0);

  const responses = await Promise.all(Array.from({ length: 48 }, () => receive("first")));
  expect(responses.map((response) => response?.status)).toEqual(Array(48).fill(202));
  const saved = await executions();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ status: "queued", events: [{ id: "first", source: "webhook" }] });
  const message = await h.db.message.findFirstOrThrow({ where: { runId: saved[0]!.runId! } });
  expect(message.content).toContain("Build 42 finished");
  expect(message.content).toContain("Summarize the completed build.");
  expect((await hooks.view(routineId))?.recentDeliveries).toHaveLength(ROUTINE_WEBHOOK_HISTORY_LIMIT);
  expect((await hooks.view(routineId))?.recentDeliveries.filter(({ status }) => status === "duplicate").length)
    .toBeGreaterThanOrEqual(ROUTINE_WEBHOOK_HISTORY_LIMIT - 1);

  await expect(receive("lost-response")).rejects.toMatchObject({ status: 503 });
  expect((await hooks.view(routineId))?.lastDelivery).toMatchObject({ status: "queued", runStatus: "queued" });
  expect((await hooks.view(routineId))?.recentDeliveries.some(({ status }) => status === "failed")).toBe(false);
  expect((await receive("lost-response"))?.status).toBe(202);
  const receivedIds = async () =>
    (await executions()).flatMap(({ events }) => (Array.isArray(events) ? events : []))
      .map((event) => (event as { id: string }).id).sort();
  expect(await receivedIds()).toEqual(["first", "lost-response"]);
  await expect(receive("queued-after-recovery")).rejects.toMatchObject({ status: 503 });
  expect((await hooks.view(routineId))?.lastDelivery).toMatchObject({ status: "failed", failure: "retry_delivery" });
  queueOffline = false;
  expect((await receive("queued-after-recovery"))?.status).toBe(202);
  expect((await hooks.view(routineId))?.lastDelivery).not.toHaveProperty("failure");
  expect((await hooks.view(routineId))?.recentDeliveries).toContainEqual(expect.objectContaining({ status: "failed", failure: "retry_delivery" }));

  expect(await tool({ action: "pause", id: routine.folder })).toMatchObject({ paused: true });
  expect((await receive("while-paused"))?.status).toBe(409);
  expect(await receivedIds()).toEqual(["first", "lost-response", "queued-after-recovery"]);
});

dbIt("webhook lookup and receipt storage outages return a safe, retryable HTTP error", async (h) => {
  const { id: botId } = await h.bot("Webhook storage QA");
  const routines = new RoutineService(h.db, h.messaging, h.store);
  const dispatch = routines.dispatchRoutineWebhook.bind(routines);
  const secret = "synthetic-root-key-for-routine-webhook-integration";
  const hooks = new RoutineWebhooksService(h.db, dispatch, secret);
  h.onClose(() => h.db.routineWebhookSettings.deleteMany());
  await hooks.setAddress({ provider: "cloudflare", origin: "https://fixture.example.test" });
  const routine = await routines.mutate(botId, crypto.randomUUID(), null, {
    action: "create", name: "Failure test", prompt: "Read the event.", trigger: { type: "webhook" },
  });
  const id = String(routine.id);
  const url = (await hooks.view(id))!.url!;
  const segment = new URL(url).pathname.split("/").at(-1)!;
  const request = (body: string) => new Request(url, { method: "POST", body });
  for (const method of ["findFirst", "$executeRaw"]) {
    const outage = new Proxy(h.db, { get(db, key, receiver) {
      if (key === "$executeRaw" && method === "$executeRaw")
        return async () => { throw new Error("Fixture DB connection details"); };
      if (key !== "routine") return Reflect.get(db, key, receiver);
      return new Proxy(db.routine, { get(delegate, field, delegateReceiver) {
        if (field === method) return async () => { throw new Error("Fixture DB connection details"); };
        return Reflect.get(delegate, field, delegateReceiver);
      } });
    } });
    const failed = new RoutineWebhooksService(outage, dispatch, secret);
    const response = await failed.receive(segment, request("not JSON")).catch(errorResponse);
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: { code: "routine_webhook_delivery_failed", message: "Webhook delivery is temporarily unavailable. Retry with the same event ID." },
    });
    expect((await hooks.view(id))?.lastDelivery).toBeNull();
  }
  expect((await hooks.receive(segment, request("{}")))?.status).toBe(202);
});

dbIt("concurrent filter misses cap receipt history and distinguish missing fields from different values", async (h) => {
  const { id: botId } = await h.bot("Webhook retention QA");
  const routines = new RoutineService(h.db, h.messaging, h.store);
  const hooks = new RoutineWebhooksService(h.db, routines.dispatchRoutineWebhook.bind(routines), "synthetic-root-key-for-routine-webhook-integration");
  h.onClose(() => h.db.routineWebhookSettings.deleteMany());
  await hooks.setAddress({ provider: "cloudflare", origin: "https://fixture.example.test" });
  const created = await routines.mutate(botId, crypto.randomUUID(), null, {
    action: "create", name: "Match builds", prompt: "Summarize.", trigger: {
      type: "webhook", where: { path: ["build", "passed"], equals: true },
    },
  });
  const routineId = String(created.id);
  const url = (await hooks.view(routineId))!.url!;
  const segment = new URL(url).pathname.split("/").at(-1)!;
  const send = (body: object) => hooks.receive(segment, new Request(url, { method: "POST", body: JSON.stringify(body) }));
  const missing = await send({ build: {} });
  expect(await missing?.json()).toMatchObject({ reason: "field_missing" });
  const mismatch = await send({ build: { passed: "true" } });
  expect(await mismatch?.json()).toMatchObject({ reason: "value_mismatch" });
  const received = (await hooks.view(routineId))!.recentDeliveries;
  expect(received.map(({ filterReason }) => filterReason).sort()).toEqual(["field_missing", "value_mismatch"]);

  const responses = await Promise.all(Array.from({ length: 32 }, () => send({ build: { passed: false } })));
  expect(responses.map((response) => response?.status)).toEqual(Array(32).fill(200));
  const capped = (await hooks.view(routineId))!.recentDeliveries;
  expect(capped).toHaveLength(ROUTINE_WEBHOOK_HISTORY_LIMIT);
  expect(new Set(capped.map(({ id }) => id)).size).toBe(ROUTINE_WEBHOOK_HISTORY_LIMIT);
  expect(capped.every(({ filterReason }) => filterReason === "value_mismatch")).toBe(true);
  const storage = await h.db.routine.findUniqueOrThrow({ where: { id: routineId } });
  expect(storage.webhookDeliveries).toHaveLength(ROUTINE_WEBHOOK_HISTORY_LIMIT);
  expect(await h.db.routineExecution.count({ where: { routineId } })).toBe(0);
});
