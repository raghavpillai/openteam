import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { attachmentUploadBudgetMs } from "@openteam/contracts/media-input";
import { OpenTeamClientError } from "@openteam/client-core";
import { bytesOf, clock, network, online, reset, sha256, type ServerRequest } from "./upload-harness";

// A message with an attachment, end to end on a bad connection: the desktop send adapter,
// the durable outbox, the upload manager and the uploader are all real. Only the server
// and the clock are stand-ins.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: Object.assign(new EventTarget(), { visibilityState: "visible" }),
});
let generation = 1;
mock.module("../../src/renderer/client/auth", () => ({
  AUTH_CREDENTIALS_CHANGED_EVENT: "test-credentials",
  getAuthCredentialGeneration: () => generation,
  getAuthSnapshot: () => ({ mode: "required", user: { id: "owner" } }),
  subscribeAuthSnapshot: () => () => {},
  getAuthToken: () => "token-1",
  expireAuthToken: () => {},
}));
mock.module("../../src/renderer/client/http", () => ({ API_BASE: "https://server.invalid" }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));
const uploader = await import("../../src/renderer/lib/asset-upload");

/** The message endpoints. `down` cuts them off along with the uploads. */
const chat = {
  down: false,
  /**
   * What becomes of a message request. `refuse`: answered 503, the message not taken.
   * `take-silently`: taken, and never answered. `silence`: neither it nor a lookup is ever
   * answered, and the message is not taken.
   */
  fault: "none" as "none" | "refuse" | "take-silently" | "silence",
  messages: [] as Array<Record<string, any>>,
  submissions: [] as string[],
  /** When each message request arrived, answered or not. */
  requests: [] as number[],
  lookups: [] as string[],
  /** Requests the app gave up waiting on. */
  givenUp: 0,
  reach() {
    if (chat.down) throw new OpenTeamClientError("OpenTeam server is unreachable", "offline");
  },
};
/** No reply ever comes: only the caller giving the request up ends it. */
const unanswered = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) =>
    signal?.addEventListener("abort", () => {
      chat.givenUp += 1;
      reject(signal.reason);
    }, { once: true })
  );
const submit = async (
  channelId: string,
  content: string,
  attachments: unknown[],
  _reply: unknown,
  options: { clientId: string; signal?: AbortSignal }
) => {
  chat.reach();
  chat.requests.push(clock.now());
  if (chat.fault === "refuse") throw new OpenTeamClientError("Request failed (503)", "request_failed", 503);
  if (chat.fault === "silence") await unanswered(options.signal);
  // One message per client id, however often it is submitted.
  const taken = chat.messages.find((candidate) => candidate.clientId === options.clientId);
  if (taken) return { message: taken };
  chat.submissions.push(options.clientId);
  const message = {
    id: `message-${chat.messages.length + 1}`, sequence: String(chat.messages.length + 1), channelId,
    sender: "user", senderBotId: null, sourceRunId: null, content, clientId: options.clientId,
    createdAt: new Date(clock.now()).toISOString(),
    metadata: { type: "text", ...(attachments.length ? { attachments } : {}) },
  };
  chat.messages.push(message);
  if (chat.fault === "take-silently") await unanswered(options.signal);
  return { message };
};
mock.module("../../src/renderer/client/openteam-api", () => ({
  api: {
    uploadAttachment: uploader.uploadAttachment,
    discardAttachmentUpload: uploader.discardAttachmentUpload,
    sendChannelMessage: submit,
    sendMessage: submit,
    messageDeliveryStatus: async (_channelId: string, nonce: string, signal?: AbortSignal) => {
      chat.reach();
      if (chat.fault === "silence") await unanswered(signal);
      chat.lookups.push(nonce);
      const message = chat.messages.find((candidate) => candidate.clientId === nonce);
      return message ? { status: "accepted", message, acceptedAtMs: clock.now() } : { status: "not_found" };
    },
  },
}));
const sends = await import("../../src/renderer/lib/durable-sends");
const uploads = await import("../../src/renderer/lib/attachment-uploads");
const { durableSendAwaitsConnection, durableSendResendsAtMs } = await import("@openteam/product-core/durable-delivery");

const KIB = 1024;
const SECOND = 1_000;
const server = () => network.server;
let channel = 0;

beforeEach(() => {
  reset();
  chat.down = false;
  chat.fault = "none";
  chat.messages = [];
  chat.submissions = [];
  chat.requests = [];
  chat.givenUp = 0;
  chat.lookups = [];
  store.clear();
  uploader.setResumableUploads(true);
  uploader.uploadLink.chunkBytes = 0;
  channel += 1;
});
afterEach(() => {
  // A new sign-in: the next test gets a fresh outbox.
  generation += 1;
  online.window.dispatchEvent(new Event("test-credentials"));
});

const cutOff = (down: boolean) => {
  chat.down = down;
  network.link = down ? () => ({ unreachable: true }) : slow;
};
let slow = (): { bytesPerMs?: number; stepMs?: number } => ({});

/** Attaches a file to a draft, as the composer does. */
const attach = async (size: number, name = "report.bin") => {
  const bytes = bytesOf(size, size);
  const staged = await sends.stageDesktopDeliveryFile(new File([bytes], name, { type: "application/octet-stream" }), name);
  return { bytes, staged };
};

const send = async (staged: Awaited<ReturnType<typeof attach>>["staged"], content = "Here it is") => {
  const controller = sends.desktopDurableSendController();
  const record = await controller.enqueue({
    target: { channelId: `channel-${channel}`, conversationId: null },
    payload: { content, attachments: [], stagedAttachments: [{ ...staged, position: 0 }] },
  });
  const current = () => controller.getSnapshot().find(({ lineageId }) => lineageId === record.lineageId);
  return { controller, record, current };
};

const uploadRequests = (id: string) => server().requests.filter((request: ServerRequest) => request.path.endsWith(id));
const bytesPosted = (id: string) =>
  uploadRequests(id).filter(({ method }) => method === "POST").reduce((sum, post) => sum + post.received, 0);

/** The message arrived once, carrying the file byte for byte. */
const expectDelivered = (bytes: Uint8Array, content = "Here it is") => {
  expect(chat.messages).toHaveLength(1);
  expect(chat.submissions).toHaveLength(1);
  expect(chat.messages[0]).toMatchObject({ content });
  const [asset] = chat.messages[0]!.metadata.attachments;
  expect(asset.assetId).toBe(sha256(bytes));
  expect(sha256(server().assets.get(asset.assetId)!.bytes)).toBe(sha256(bytes));
};

test("a slow upload that keeps moving is never timed out, however long it takes", async () => {
  // 1 KiB/s: 400 KiB takes far longer than the 127 s the old size-scaled limit allowed.
  slow = () => ({ bytesPerMs: KIB / SECOND, stepMs: SECOND });
  network.link = slow;
  const size = 400 * KIB;
  const { bytes, staged } = await attach(size);
  const startedAt = clock.now();
  const { current } = await send(staged);
  const seen = new Set<string>();
  while (current()?.phase !== "accepted-awaiting-echo") {
    await clock.advance(10 * SECOND);
    const record = current()!;
    seen.add(record.phase);
    // Never failed, never parked behind a retry window.
    expect(record.failure).toBeNull();
    expect(record.retryStartedAtMs).toBeUndefined();
    if (clock.now() - startedAt > 30 * 60 * SECOND) throw new Error("The send never finished");
  }
  expect(clock.now() - startedAt).toBeGreaterThan(attachmentUploadBudgetMs(size) * 2);
  expect(seen.has("failed") || seen.has("queued")).toBe(false);
  expectDelivered(bytes);
  // One pass over the file: nothing was restarted along the way.
  expect(bytesPosted(staged.stagingId)).toBe(size);
  expect(uploadRequests(staged.stagingId).every(({ method }) => method === "POST")).toBe(true);
}, 60_000);

test("a stalled send gives up only after no byte has moved, keeps its upload, and sends itself when the connection returns", async () => {
  slow = () => ({ bytesPerMs: (20 * KIB) / SECOND, stepMs: 500 });
  network.link = slow;
  const size = 2 * 1024 * KIB;
  const { bytes, staged } = await attach(size);
  const { controller, record, current } = await send(staged);
  // A third of the way in, the connection dies without the OS noticing.
  await clock.until(() => server().heldBytes(staged.stagingId) > size / 3);
  const stalledAt = clock.now();
  const heldAtStall = server().heldBytes(staged.stagingId);
  cutOff(true);
  // 85 s without a byte: still sending, nothing given up.
  await clock.advance(85 * SECOND);
  expect(current()).toMatchObject({ phase: "prepared", failure: null });
  expect(current()!.retryStartedAtMs).toBeUndefined();
  expect(uploads.attachmentUploadView(staged.stagingId)?.state).toBe("retrying");
  // Then the attempt is given up as a timeout to retry, not as a failure.
  await clock.until(() => current()?.retryStartedAtMs !== undefined, 60 * SECOND);
  const gaveUpAfter = clock.now() - stalledAt;
  expect(gaveUpAfter).toBeGreaterThanOrEqual(90 * SECOND);
  expect(gaveUpAfter).toBeLessThan(125 * SECOND);
  expect(current()).toMatchObject({ phase: "queued", failure: null, attemptCount: 0 });
  // With the connection still dead, the send stops trying for now. It stays in the timeline
  // as not delivered instead of going back to the draft, where it could be sent twice.
  await clock.until(() => current()?.phase === "failed", 5 * 60 * SECOND);
  expect(current()!.failure).toMatchObject({ uncertain: false });
  expect(durableSendAwaitsConnection(current()!)).toBe(true);
  expect(controller.getRecoverySnapshot()).toEqual([]);
  expect(chat.submissions).toEqual([]);
  // None of this cancelled the upload or dropped what the server holds.
  await clock.advance(10 * 60 * SECOND);
  expect(uploads.attachmentUploadView(staged.stagingId)?.state).toBe("retrying");
  expect(server().heldBytes(staged.stagingId)).toBeGreaterThanOrEqual(heldAtStall);
  expect(server().requests.some(({ method }) => method === "DELETE")).toBe(false);
  expect(current()!.phase).toBe("failed");

  // The connection comes back. Nobody presses Retry.
  const held = server().heldBytes(staged.stagingId);
  const mark = server().requests.length;
  cutOff(false);
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 10 * 60 * SECOND);
  expectDelivered(bytes);
  // The same send, not a copy: one nonce, looked up on the server before it was submitted.
  expect(current()!.nonce).toBe(record.nonce);
  expect(chat.submissions).toEqual([record.nonce]);
  expect(chat.lookups).toContain(record.nonce);
  // The upload picked up where it was: it asked the server, then sent only the rest.
  const after = server().requests.slice(mark).filter(({ path }) => path.endsWith(staged.stagingId));
  expect(after[0]).toMatchObject({ method: "GET" });
  expect(Number(after[1]!.query.get("offset"))).toBe(held);
  expect(after.filter(({ method }) => method === "POST").reduce((sum, post) => sum + post.received, 0)).toBe(size - held);
  expect(bytesPosted(staged.stagingId)).toBe(size);
  expect(uploads.attachmentUploadView(staged.stagingId)).toBeUndefined();
}, 60_000);

test("a message with a file whose delivery could not be confirmed is sent again by itself, with no reconnect and no tap", async () => {
  const { bytes, staged } = await attach(40 * KIB);
  // The file uploads; the message is answered 503 every time, and the server does not have it.
  chat.fault = "refuse";
  const { controller, record, current } = await send(staged);
  await clock.until(() => current()?.phase === "failed", 5 * 60 * SECOND);
  expect(current()!.failure).toMatchObject({ code: "retry_exhausted", uncertain: true });
  expect(durableSendResendsAtMs(current()!)).not.toBeNull();
  expect(controller.getRecoverySnapshot()).toEqual([]);
  // Nothing else happens for half an hour: no reconnect, no focus, no other send. Its own
  // timer tries it again, after waits that grow to five minutes.
  const before = chat.requests.length;
  const from = clock.now();
  await clock.advance(30 * 60 * SECOND);
  const later = chat.requests.slice(before);
  expect(later.length).toBeGreaterThanOrEqual(5);
  expect(later[0]! - from).toBeLessThanOrEqual(31 * SECOND);
  // Not hammered: once the waits have grown, at most a few requests in any five minutes.
  expect(later.filter((at) => at > clock.now() - 5 * 60 * SECOND).length).toBeLessThanOrEqual(4);
  expect(chat.messages).toEqual([]);
  // The server recovers, and nothing tells the app so.
  chat.fault = "none";
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 6 * 60 * SECOND);
  expectDelivered(bytes);
  expect(current()!.nonce).toBe(record.nonce);
  expect(current()!.priorNonces).toEqual([]);
}, 60_000);

test("a file the server cannot store returns its message to the composer with the server's reason, and it sends once the server can", async () => {
  const reason = "The server could not store this file. Try again later.";
  server().refuse({ status: 500, body: { error: { code: "upload_store_failed", message: reason } } }, 999);
  const { bytes, staged } = await attach(40 * KIB);
  const { controller, record, current } = await send(staged);
  const recovered = () => controller.getRecoverySnapshot().find(({ nonce }) => nonce === record.nonce);
  await clock.until(() => recovered() !== undefined, 10 * 60 * SECOND);
  // Like any upload the server refuses: back in the composer, saying why. Not left in the
  // timeline waiting for a connection, which is not what is wrong.
  expect(recovered()).toMatchObject({
    phase: "failed",
    failure: { code: "upload_store_failed", message: reason, uncertain: false },
  });
  expect(current()).toBeUndefined();
  expect(uploads.attachmentUploadView(staged.stagingId)?.state).toBe("failed");
  expect(chat.submissions).toEqual([]);
  // Nothing goes on asking by itself.
  const asked = server().requests.length;
  expect(asked).toBe(uploader.UPLOAD_TUNING.storeFailureLimit);
  await clock.advance(30 * 60 * SECOND);
  expect(server().requests).toHaveLength(asked);
  // The server is repaired, and the person presses Send again. As in the composer, the old
  // send is let go once the new one is in the outbox, which keeps the file.
  server().refusals.length = 0;
  const again = await send(staged);
  await clock.result(controller.acknowledgeRecovery(record.nonce));
  await clock.until(() => again.current()?.phase === "accepted-awaiting-echo", 5 * 60 * SECOND);
  expectDelivered(bytes);
}, 60_000);

test("a message the server took without ever answering arrives once, and the unanswered request is given up", async () => {
  const { bytes, staged } = await attach(40 * KIB);
  chat.fault = "take-silently";
  const { record, current } = await send(staged);
  // Asking the server finds the message long before the request is given up.
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 30 * SECOND);
  expect(chat.lookups).toContain(record.nonce);
  expect(chat.givenUp).toBe(0);
  // The request itself is ended after a minute, and nothing is sent or failed because of it.
  await clock.advance(2 * 60 * SECOND);
  expect(chat.givenUp).toBe(1);
  expect(current()).toMatchObject({ phase: "accepted-awaiting-echo", failure: null });
  expectDelivered(bytes);
  expect(chat.requests).toHaveLength(1);
}, 60_000);

test("a message request and a lookup that never answer end as unconfirmed, and hold nothing else up; text alone waits for Retry", async () => {
  chat.fault = "silence";
  const controller = sends.desktopDurableSendController();
  const text = await controller.enqueue({
    target: { channelId: `channel-${channel}`, conversationId: null },
    payload: { content: "Only words", attachments: [] },
  });
  const current = () => controller.getSnapshot().find(({ lineageId }) => lineageId === text.lineageId);
  const sentAt = clock.now();
  await clock.until(() => current()?.phase === "failed", 5 * 60 * SECOND);
  // The request was given up after a minute and the lookups after it shortly after.
  expect(clock.now() - sentAt).toBeLessThan(2 * 60 * SECOND);
  expect(current()!.failure).toMatchObject({ code: "retry_exhausted", uncertain: true });
  expect(durableSendResendsAtMs(current()!)).toBeNull();
  // The server works again. A send in another conversation, written meanwhile, is not held up.
  chat.fault = "none";
  const other = await controller.enqueue({
    target: { channelId: `channel-${channel}-other`, conversationId: null },
    payload: { content: "Elsewhere", attachments: [] },
  });
  await clock.until(
    () => controller.getSnapshot().find(({ lineageId }) => lineageId === other.lineageId)?.phase === "accepted-awaiting-echo",
    30 * SECOND
  );
  // Text alone is not sent again by itself, however long the connection has been back.
  await clock.advance(30 * 60 * SECOND);
  expect(current()!.phase).toBe("failed");
  expect(chat.messages.map(({ content }) => content)).toEqual(["Elsewhere"]);
  // Retry asks the server, finds nothing, and sends it.
  await clock.result(controller.resendFailed(text.nonce));
  await clock.until(() => chat.messages.length === 2, 30 * SECOND);
  expect(chat.messages.map(({ content }) => content)).toEqual(["Elsewhere", "Only words"]);
}, 60_000);

test("a file attached offline starts uploading when the connection returns, and can be sent meanwhile", async () => {
  online.set(false);
  const { bytes, staged } = await attach(300 * KIB);
  await clock.advance(60 * SECOND);
  expect(server().requests).toEqual([]);
  expect(uploads.attachmentUploadView(staged.stagingId)).toEqual({ state: "retrying", percent: 0 });
  // Sent while offline: queued, not failed.
  const { current } = await send(staged, "Written offline");
  await clock.advance(5 * 60 * SECOND);
  expect(current()).toMatchObject({ phase: "queued", failure: null });
  expect(current()!.queuedAtMs).not.toBeNull();
  expect(server().requests).toEqual([]);
  expect(chat.submissions).toEqual([]);
  online.set(true);
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 60 * SECOND);
  expectDelivered(bytes, "Written offline");
  expect(bytesPosted(staged.stagingId)).toBe(300 * KIB);
});

test("going offline and back mid-upload continues the same upload and send", async () => {
  slow = () => ({ bytesPerMs: (10 * KIB) / SECOND, stepMs: 500 });
  network.link = slow;
  const size = 600 * KIB;
  const { bytes, staged } = await attach(size);
  const { record, current } = await send(staged);
  await clock.until(() => server().heldBytes(staged.stagingId) > size / 2);
  online.set(false);
  cutOff(true);
  await clock.advance(20 * 60 * SECOND);
  // Offline is a wait, not a failure, and no request is made while it lasts.
  const requests = server().requests.length;
  await clock.advance(20 * 60 * SECOND);
  expect(server().requests).toHaveLength(requests);
  expect(chat.submissions).toEqual([]);
  const held = server().heldBytes(staged.stagingId);
  cutOff(false);
  online.set(true);
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 10 * 60 * SECOND);
  expectDelivered(bytes);
  expect(chat.submissions).toEqual([record.nonce]);
  expect(bytesPosted(staged.stagingId)).toBeLessThanOrEqual(size + 64 * KIB);
  expect(bytesPosted(staged.stagingId) - size).toBeLessThanOrEqual(size - held);
}, 60_000);

test("removing an attachment, or deleting a send that gave up, cancels the upload and drops it on the server", async () => {
  slow = () => ({ bytesPerMs: (10 * KIB) / SECOND, stepMs: 500 });
  network.link = slow;
  const removed = await attach(500 * KIB, "removed.bin");
  await clock.until(() => server().heldBytes(removed.staged.stagingId) > 100 * KIB);
  await sends.discardDesktopDeliveryStages([removed.staged]);
  await clock.settle();
  expect(server().requests.at(-1)).toMatchObject({ method: "DELETE", path: `/api/v0/asset-uploads/${removed.staged.stagingId}` });
  expect(server().sessions.has(removed.staged.stagingId)).toBe(false);
  const settled = server().requests.length;
  await clock.advance(5 * 60 * SECOND);
  expect(server().requests).toHaveLength(settled);

  const { staged } = await attach(500 * KIB, "doomed.bin");
  const { controller, record, current } = await send(staged);
  await clock.until(() => server().heldBytes(staged.stagingId) > 100 * KIB);
  cutOff(true);
  await clock.until(() => current()?.phase === "failed", 10 * 60 * SECOND);
  cutOff(false);
  // Deleted before it could send itself.
  await controller.deleteFailed(record.nonce);
  await clock.advance(10 * 60 * SECOND);
  expect(server().sessions.has(staged.stagingId)).toBe(false);
  expect(uploads.attachmentUploadView(staged.stagingId)).toBeUndefined();
  expect(chat.submissions).toEqual([]);
  expect(controller.getSnapshot()).toEqual([]);
}, 60_000);

test("a server without resumable uploads gets the same patience, one whole-file POST at a time", async () => {
  uploader.setResumableUploads(false);
  slow = () => ({ bytesPerMs: (4 * KIB) / SECOND, stepMs: 500 });
  network.link = slow;
  const size = 800 * KIB;
  const { bytes, staged } = await attach(size);
  const { record, current } = await send(staged);
  // 200 s at this speed, past the old limit, and still sending.
  await clock.advance(150 * SECOND);
  expect(current()).toMatchObject({ phase: "prepared", failure: null });
  cutOff(true);
  for (const request of [...network.open]) request.onerror?.();
  await clock.until(() => current()?.phase === "failed", 10 * 60 * SECOND);
  expect(durableSendAwaitsConnection(current()!)).toBe(true);
  cutOff(false);
  await clock.until(() => current()?.phase === "accepted-awaiting-echo", 20 * 60 * SECOND);
  expectDelivered(bytes);
  expect(chat.submissions).toEqual([record.nonce]);
  expect(server().requests.every(({ path }) => path === "/api/v0/assets")).toBe(true);
}, 60_000);

test("a held send that is cancelled, and its file then removed, stops uploading", async () => {
  slow = () => ({ bytesPerMs: (10 * KIB) / SECOND, stepMs: 500 });
  network.link = slow;
  const { staged } = await attach(600 * KIB, "second-thoughts.bin");
  await clock.until(() => server().heldBytes(staged.stagingId) > 100 * KIB);
  const { controller, record, current } = await send(staged);
  // Just then the browser says the connection is gone, so the outbox holds the send as
  // queued. Its upload was already under way and is still moving.
  online.set(false);
  online.window.dispatchEvent(new Event("focus"));
  await clock.until(() => current()?.phase === "queued", 30 * SECOND);
  const heldWhenQueued = server().heldBytes(staged.stagingId);
  await clock.advance(5 * SECOND);
  expect(server().heldBytes(staged.stagingId)).toBeGreaterThan(heldWhenQueued);
  // The person cancels it, which puts it back in the composer as a draft, and removes the file.
  const payload = await clock.result(controller.cancelQueued(record.nonce));
  expect(payload?.stagedAttachments).toHaveLength(1);
  online.set(true);
  await clock.result(sends.discardDesktopDeliveryStages(payload!.stagedAttachments!));
  await clock.settle();
  // The upload is cancelled and dropped there and then, not left to run to its end.
  expect(uploads.attachmentUploadView(staged.stagingId)).toBeUndefined();
  expect(server().sessions.has(staged.stagingId)).toBe(false);
  const settled = server().requests.length;
  await clock.advance(10 * 60 * SECOND);
  expect(server().requests).toHaveLength(settled);
  expect(server().assets.size).toBe(0);
  expect(chat.submissions).toEqual([]);
}, 60_000);
