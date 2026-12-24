import { describe, expect, test } from "bun:test";
import type { AssetRef, MarkChannelReadView } from "@openteam/contracts";
import {
  classifyDurableSendError,
  createDurableSendController,
  DURABLE_SEND_SCHEMA_VERSION,
  type DurableSendJournal,
  type DurableSendRecord,
  DURABLE_SEND_RESEND_DELAYS_MS,
  DURABLE_SEND_RESEND_WINDOW_MS,
  DURABLE_SEND_UNSENT_CODE,
  DURABLE_SEND_UPLOAD_IDLE_TIMEOUT_MS,
  durableSendAwaitsConnection,
  durableSendIsInFlight,
  durableSendPromptDigest,
  durableSendResendsAtMs,
  durableSendMessage,
  durableSendVisualState,
  isVoiceNoteTranscriptOf,
  messageDeliveryAcceptance,
  parseDurableSendJournal,
} from "../src/durable-delivery";
import { projectOutgoingMessages } from "../src/outgoing-messages";
import { formatOfflineDeliveryLabel } from "../src/timestamps";
import { attachmentUploadBudgetMs } from "@openteam/contracts/media-input";
import { appendVoiceTranscript, VOICE_NOTE_SUBMIT_TIMEOUT_MS } from "@openteam/contracts/transcription";
import { createReadReceiptController } from "../src/read-receipts";
import { view } from "./fixtures";

const accepted = (id: string, overrides = {}) => view({ id, metadata: { type: "text" }, ...overrides });
const input = { target: { channelId: "chat", conversationId: "conversation-1" }, payload: { content: "hello", attachments: [] } };
const waitFor = async (predicate: () => boolean) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error("condition did not settle");
};
/** For waits on real timers: allows for a busy machine. */
const eventually = async (predicate: () => boolean, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition did not settle");
    await Bun.sleep(5);
  }
};
const never = <T,>() => new Promise<T>(() => undefined);
const memoryStorage = () => {
  let value: unknown = null;
  const writes: DurableSendJournal[] = [];
  return {
    storage: {
      read: async () => value,
      write: async (journal: DurableSendJournal) => { value = structuredClone(journal); writes.push(structuredClone(journal)); },
    },
    writes,
  };
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("durable send controller", () => {
  test("journals before dispatch, accepts with one nonce, and retires on transcript echo", async () => {
    const memory = memoryStorage();
    const dispatches: DurableSendRecord[] = [];
    const controller = createDurableSendController("account-1", memory.storage, {
      createNonce: () => "nonce-accepted-1",
      dispatch: async (record) => {
        dispatches.push(record);
        expect(memory.writes.at(-1)?.records[0]?.phase).toBe("dispatching");
        return { message: accepted("message-1") };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    expect((await controller.enqueue(input)).nonce).toBe("nonce-accepted-1");
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(dispatches).toHaveLength(1);
    expect(controller.getSnapshot()[0]?.acceptedMessage?.id).toBe("message-1");
    expect(durableSendVisualState(controller.getSnapshot()[0]!)).toBe("accepted");
    await controller.reconcile([accepted("message-1")]);
    expect(controller.getSnapshot()).toEqual([]);
    expect(memory.writes.at(-1)?.records).toEqual([]);
  });

  test("a send without files publishes one snapshot per phase, its start with its dispatch", async () => {
    // Every snapshot re-renders the conversation on desktop.
    const controller = createDurableSendController("account-1", memoryStorage().storage, {
      createNonce: () => "nonce-snapshots-1",
      dispatch: async () => ({ message: accepted("message-snapshots-1") }),
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.restore();
    const seen: string[] = [];
    controller.subscribe(() => {
      const record = controller.getSnapshot()[0];
      seen.push(record ? `${record.phase}${record.sendStartedAtMs === undefined ? "" : "+started"}` : "none");
    });
    await controller.enqueue(input);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(seen).toEqual(["prepared", "dispatching+started", "accepted-awaiting-echo"]);
    controller.dispose();
  });

  test("expires an unconfirmed send and resends it with a fresh linked nonce", async () => {
    let clock = 1_000;
    let nonceIndex = 0;
    const controller = createDurableSendController("account-1", memoryStorage().storage, {
      now: () => clock,
      ackTimeoutMs: 100,
      createNonce: () => `nonce-retry-${++nonceIndex}`,
      dispatch: async (record) => ({ message: accepted(`message-${record.nonce}`) }),
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "ambiguous",
    });
    await controller.enqueue(input);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(durableSendIsInFlight(controller.getSnapshot()[0]!)).toBe(false);
    clock += 101;
    await controller.expireAcknowledgements();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    const failed = controller.getSnapshot()[0]!;
    expect(failed.failure?.code).toBe("ack_expired");
    const resent = await controller.resendFailed(failed.nonce);
    expect(resent?.nonce).not.toBe(failed.nonce);
    expect(resent?.priorNonces).toContain(failed.nonce);
  });

  test("server acceptance wins at the retry deadline and no extra submission is made", async () => {
    let clock = 1_000, posts = 0, onServer = false;
    const controller = createDurableSendController("deadline-acceptance", memoryStorage().storage, {
      now: () => clock, retryTimeoutMs: 10_000, createNonce: () => "accepted-on-server",
      classifyError: () => "ambiguous",
      resolveAcceptance: async () => onServer ? { status: "accepted", message: accepted("accepted-late"), acceptedAtMs: clock } : { status: "not_found" },
      dispatch: async () => { posts++; throw Error("Response lost"); },
    });
    await controller.enqueue(input);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    clock = 11_001; onServer = true;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.phase).toBe("accepted-awaiting-echo");
    expect(posts).toBe(1);
    controller.dispose();
  });

  test("a success reply that is not OpenTeam's leaves the outcome unknown: the server is asked, then the send repeats", async () => {
    // A hotspot sign-in page or a proxy's own page answers 200 with something that is not ours.
    const page = () => Object.assign(new Error("OpenTeam returned an invalid response"), { code: "invalid_response" });
    expect(classifyDurableSendError(page())).toBe("ambiguous");
    // A server that holds a whole file and cannot store it has said something definite.
    expect(classifyDurableSendError({ code: "upload_store_failed", status: 500 })).toBe("fatal");
    expect(classifyDurableSendError({ code: "internal_error", status: 500 })).toBe("ambiguous");
    // The message did arrive; only the reply was replaced.
    let posts = 0;
    const taken = createDurableSendController("page-taken", memoryStorage().storage, {
      createNonce: () => "nonce-page-taken", retryTimeoutMs: 60_000,
      classifyError: classifyDurableSendError,
      resolveAcceptance: async () => ({ status: "accepted", message: accepted("message-page-taken"), acceptedAtMs: 1 }),
      dispatch: async () => { posts += 1; throw page(); },
    });
    await taken.enqueue(input);
    await waitFor(() => taken.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(posts).toBe(1);
    taken.dispose();
    // The message never arrived: it stays queued, not failed, and goes out on the next try.
    posts = 0;
    const lost = createDurableSendController("page-lost", memoryStorage().storage, {
      createNonce: () => "nonce-page-lost", retryTimeoutMs: 60_000,
      classifyError: classifyDurableSendError,
      resolveAcceptance: async () => ({ status: "not_found" }),
      dispatch: async () => {
        posts += 1;
        if (posts === 1) throw page();
        return { message: accepted("message-page-lost") };
      },
    });
    await lost.enqueue(input);
    await waitFor(() => lost.getSnapshot()[0]?.phase === "queued");
    expect(lost.getSnapshot()[0]?.failure).toBeNull();
    void lost.flush();
    await waitFor(() => lost.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(posts).toBe(2);
    lost.dispose();
  });

  test("a message request that never answers is given up: it is aborted, the server is asked, and the send repeats", async () => {
    const signals: AbortSignal[] = [];
    const nonces: string[] = [];
    let lookups = 0;
    const controller = createDurableSendController("request-unanswered", memoryStorage().storage, {
      createNonce: () => "nonce-unanswered", requestTimeoutMs: 60, retryTimeoutMs: 60_000,
      classifyError: classifyDurableSendError,
      resolveAcceptance: async () => { lookups += 1; return { status: "not_found" }; },
      dispatch: (record, signal) => {
        signals.push(signal);
        nonces.push(record.nonce);
        return signals.length === 1 ? never() : Promise.resolve({ message: accepted("message-unanswered") });
      },
    });
    await controller.enqueue(input);
    await eventually(() => controller.getSnapshot()[0]?.phase === "queued");
    expect(signals[0]?.aborted).toBe(true);
    expect(lookups).toBe(1);
    // Still on its way as far as the person can tell, and not a failure.
    expect(controller.getSnapshot()[0]?.failure).toBeNull();
    void controller.flush();
    await eventually(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    // The same nonce, so a first request the server did take is not a second message.
    expect(nonces).toEqual(["nonce-unanswered", "nonce-unanswered"]);
    expect(signals[1]?.aborted).toBe(false);
    controller.dispose();
  }, 35_000);

  test("a message request that was taken but never answered is not sent twice", async () => {
    let posts = 0;
    const controller = createDurableSendController("request-taken-unanswered", memoryStorage().storage, {
      createNonce: () => "nonce-taken-unanswered", requestTimeoutMs: 60, retryTimeoutMs: 60_000,
      classifyError: classifyDurableSendError,
      resolveAcceptance: async () => ({ status: "accepted", message: accepted("message-taken-unanswered"), acceptedAtMs: 1 }),
      dispatch: () => { posts += 1; return never(); },
    });
    await controller.enqueue(input);
    await eventually(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(posts).toBe(1);
    controller.dispose();
  }, 35_000);

  test("one unanswered message request does not hold the sends queued in other conversations", async () => {
    let down = false, nonce = 0;
    const delivered: string[] = [];
    const controller = createDurableSendController("request-unanswered-others", memoryStorage().storage, {
      createNonce: () => `nonce-others-${nonce += 1}`, requestTimeoutMs: 150, retryTimeoutMs: 60_000,
      isTransportDown: () => down,
      classifyError: classifyDurableSendError,
      resolveAcceptance: async () => ({ status: "not_found" }),
      dispatch: (record) => {
        if (record.target.channelId === "chat") return never();
        delivered.push(record.target.channelId);
        return Promise.resolve({ message: accepted(`message-${record.nonce}`) });
      },
    });
    const stuck = await controller.enqueue(input);
    await eventually(() => controller.getSnapshot()[0]?.phase === "dispatching");
    // A flush now waits on the request that will never answer.
    void controller.flush();
    down = true;
    const other = await controller.enqueue({ ...input, target: { channelId: "other", conversationId: "conversation-2" } });
    expect(other.phase).toBe("queued");
    down = false;
    void controller.flush();
    await eventually(() => delivered.includes("other"));
    await eventually(() => controller.getSnapshot().find(({ nonce }) => nonce === other.nonce)?.phase === "accepted-awaiting-echo");
    expect(controller.getSnapshot().find(({ nonce }) => nonce === stuck.nonce)?.failure).toBeNull();
    controller.dispose();
  }, 35_000);

  test("asking the server what became of a send has a time limit, and nothing waits on it after", async () => {
    let clock = 1_000;
    const signals: AbortSignal[] = [];
    const controller = createDurableSendController("lookup-unanswered", memoryStorage().storage, {
      now: () => clock, createNonce: () => "nonce-lookup-unanswered", lookupTimeoutMs: 60, retryTimeoutMs: 10_000,
      classifyError: classifyDurableSendError,
      resolveAcceptance: (_record, signal) => { signals.push(signal); return never(); },
      dispatch: async () => { throw Object.assign(new Error("Bad gateway"), { status: 502 }); },
    });
    await controller.enqueue(input);
    // The request failed and the lookup after it never answers: the send is queued all the same.
    await eventually(() => controller.getSnapshot()[0]?.phase === "queued");
    expect(signals[0]?.aborted).toBe(true);
    // The retry window ends with the server still silent. The outcome is unknown, and said so.
    clock += 10_001;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.phase).toBe("failed");
    expect(controller.getSnapshot()[0]?.failure).toMatchObject({ code: "retry_exhausted", uncertain: true });
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    // Retry cannot confirm either, and says so instead of waiting for ever or sending twice.
    await expect(controller.resendFailed("nonce-lookup-unanswered")).rejects.toThrow("Delivery is still unconfirmed");
    await controller.flush();
    controller.dispose();
  }, 35_000);

  test("fails closed on a corrupt or cross-account journal", () => {
    expect(parseDurableSendJournal({ schemaVersion: 1, scope: "other", records: [] }, "mine")).toEqual({ schemaVersion: DURABLE_SEND_SCHEMA_VERSION, scope: "mine", records: [] });
    expect(parseDurableSendJournal({ schemaVersion: 1, scope: "mine", records: [{}] }, "mine").records).toEqual([]);
  });

  test("durably commits staged attachments before dispatch and then discards local bytes", async () => {
    const memory = memoryStorage();
    const committed: AssetRef = { assetId: "a".repeat(64), fileName: "offline.png", mimeType: "image/png", byteSize: 128, kind: "image" };
    const alreadyUploaded: AssetRef = { assetId: "b".repeat(64), fileName: "already.txt", mimeType: "text/plain", byteSize: 32, kind: "text" };
    const discarded: string[] = [];
    const controller = createDurableSendController("account-1", memory.storage, {
      createNonce: () => "nonce-staged-1",
      commitStagedAttachments: async (record) => {
        expect(record.payload.stagedAttachments?.[0]?.stagingId).toBe("stage-file-1");
        return [committed];
      },
      discardStagedAttachments: async (attachments) => { discarded.push(...attachments.map(({ stagingId }) => stagingId)); },
      dispatch: async (record) => {
        expect(record.payload.stagedAttachments).toEqual([]);
        expect(record.payload.attachments).toEqual([committed, alreadyUploaded]);
        expect(memory.writes.at(-1)?.records[0]?.payload.attachments).toEqual([committed, alreadyUploaded]);
        return { message: accepted("message-staged", { metadata: { type: "text", attachments: [committed, alreadyUploaded] } }) };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.enqueue({ ...input, payload: { ...input.payload, attachments: [alreadyUploaded], stagedAttachments: [{
      stagingId: "stage-file-1", fileName: "offline.png", mimeType: "image/png", byteSize: 128, kind: "image", position: 0, previewUri: "file:///durable/stage-file-1",
    }] } });
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(discarded).toEqual(["stage-file-1"]);
  });

  test("a send keeps its start through attachment upload and retries, but not offline", async () => {
    const memory = memoryStorage();
    let clock = 5_000;
    const commit = deferred<AssetRef[]>();
    let dispatchFailures = 1;
    const committed: AssetRef = { assetId: "c".repeat(64), fileName: "slow.png", mimeType: "image/png", byteSize: 4_000_000, kind: "image" };
    const controller = createDurableSendController("account-send-start", memory.storage, {
      now: () => clock,
      createNonce: () => "nonce-send-start",
      commitStagedAttachments: () => commit.promise,
      dispatch: async () => {
        if (dispatchFailures-- > 0) throw Object.assign(new Error("lost"), { status: 503 });
        return { message: accepted("message-send-start", { metadata: { type: "text", attachments: [committed] } }) };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "ambiguous",
    });
    await controller.enqueue({ ...input, payload: { ...input.payload, stagedAttachments: [{
      stagingId: "stage-slow", fileName: "slow.png", mimeType: "image/png", byteSize: 4_000_000, kind: "image", position: 0,
    }] } });
    await waitFor(() => controller.getSnapshot()[0]?.sendStartedAtMs !== undefined);
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "prepared", sendStartedAtMs: 5_000, dispatchStartedAtMs: null });
    expect(memory.writes.every(({ records }) => records.every((record) => !("sendStartedAtMs" in record)))).toBe(true);
    clock = 9_000;
    commit.resolve([committed]);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    expect(controller.getSnapshot()[0]?.sendStartedAtMs).toBe(5_000);
    await controller.flush();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(controller.getSnapshot()[0]?.sendStartedAtMs).toBeUndefined();
    controller.dispose();

    const offline = createDurableSendController("account-send-offline", memoryStorage().storage, {
      createNonce: () => "nonce-send-offline",
      dispatch: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); },
      resolveAcceptance: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); },
      classifyError: () => "offline",
    });
    await offline.enqueue(input);
    await waitFor(() => offline.getSnapshot()[0]?.phase === "queued");
    expect(offline.getSnapshot()[0]?.sendStartedAtMs).toBeUndefined();
    offline.dispose();
  });

  test("a retried upload still moving is not cut short by the retry window", async () => {
    let clock = 1_000;
    let commits = 0;
    const second = deferred<AssetRef[]>();
    const committed: AssetRef = { assetId: "d".repeat(64), fileName: "big.mov", mimeType: "video/quicktime", byteSize: 20_000_000, kind: "video" };
    let dispatched: DurableSendRecord | undefined;
    const controller = createDurableSendController("account-upload-retry", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-upload-retry",
      commitStagedAttachments: () => {
        commits += 1;
        if (commits === 1) return Promise.reject(Object.assign(new Error("timed out"), { status: 408 }));
        return second.promise;
      },
      dispatch: async (record) => {
        dispatched = record;
        return { message: accepted("message-upload-retry", { metadata: { type: "text", attachments: [committed] } }) };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue({ ...input, payload: { ...input.payload, stagedAttachments: [{
      stagingId: "stage-big", fileName: "big.mov", mimeType: "video/quicktime", byteSize: 20_000_000, kind: "video", position: 0,
    }] } });
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    expect(controller.getSnapshot()[0]?.retryStartedAtMs).toBe(1_000);
    void controller.flush();
    await waitFor(() => commits === 2);
    clock += 60_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.phase).toBe("queued");
    second.resolve([committed]);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(dispatched?.retryStartedAtMs).toBeUndefined();
    controller.dispose();
  });

  const stagedVideo = { stagingId: "stage-budget", fileName: "big.mov", mimeType: "video/quicktime", byteSize: 20 * 1024 * 1024, kind: "video" as const, position: 0 };
  const videoAsset: AssetRef = { assetId: "e".repeat(64), fileName: "big.mov", mimeType: "video/quicktime", byteSize: stagedVideo.byteSize, kind: "video" };
  const videoInput = { ...input, payload: { ...input.payload, stagedAttachments: [stagedVideo] } };
  const videoEcho = (id: string) => accepted(id, { metadata: { type: "text", attachments: [videoAsset] } });

  test("an upload has no time limit while it moves: only the wait for progress is bounded", async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, Math.min(ms ?? 0, 5));
    }) as typeof setTimeout;
    try {
      const idle = createDurableSendController("account-budget", memoryStorage().storage, {
        createNonce: () => "nonce-budget",
        commitStagedAttachments: () => new Promise<AssetRef[]>(() => {}),
        dispatch: async () => { throw new Error("unreachable"); },
        resolveAcceptance: async () => ({ status: "not_found" }),
        classifyError: () => "ambiguous",
      });
      await idle.enqueue(videoInput);
      await waitFor(() => idle.getSnapshot()[0]?.phase === "queued");
      // The same wait whatever the file's size, and no size-scaled cap on the whole upload.
      expect(delays).toContain(DURABLE_SEND_UPLOAD_IDLE_TIMEOUT_MS);
      expect(delays).not.toContain(attachmentUploadBudgetMs(stagedVideo.byteSize));
      idle.dispose();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    // Three times the idle timeout, but a byte moves every few milliseconds.
    let attempts = 0;
    const slow = createDurableSendController("account-slow", memoryStorage().storage, {
      createNonce: () => "nonce-slow",
      attachmentCommitTimeoutMs: 200,
      commitStagedAttachments: async (_record, { onProgress }) => {
        attempts += 1;
        for (let tick = 0; tick < 40; tick += 1) {
          await Bun.sleep(15);
          onProgress();
        }
        return [videoAsset];
      },
      dispatch: async () => ({ message: videoEcho("message-slow") }),
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await slow.enqueue(videoInput);
    await Bun.sleep(400);
    expect(slow.getSnapshot()[0]).toMatchObject({ phase: "prepared", failure: null });
    expect(slow.getSnapshot()[0]?.retryStartedAtMs).toBeUndefined();
    await eventually(() => slow.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(attempts).toBe(1);
    slow.dispose();
  }, 35_000);

  test("an attempt is given up, retryably, only after no byte has moved; its upload carries on and is reused", async () => {
    // The platform's upload outlives attempts: each attempt only waits on it.
    const upload = deferred<AssetRef[]>();
    const attempts: AbortSignal[] = [];
    const causes: unknown[] = [];
    let dispatches = 0;
    const controller = createDurableSendController("account-stall", memoryStorage().storage, {
      createNonce: () => "nonce-stall",
      attachmentCommitTimeoutMs: (record) => (record.nonce === "nonce-stall" ? 150 : 1),
      commitStagedAttachments: (_record, { signal, onProgress }) => {
        attempts.push(signal);
        // The first attempt moves for a while, then stalls.
        if (attempts.length === 1) for (const delay of [40, 80, 120]) setTimeout(onProgress, delay);
        return upload.promise;
      },
      dispatch: async () => { dispatches += 1; return { message: videoEcho("message-stall") }; },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: (cause) => { causes.push(cause); return classifyDurableSendError(cause); },
    });
    const startedAt = Date.now();
    await controller.enqueue(videoInput);
    await Bun.sleep(200);
    // Past the 150 ms wait, but bytes moved until 120 ms: still sending.
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "prepared", failure: null });
    await Bun.sleep(40);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    // 120 ms of progress, then the 150 ms wait.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(265);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject({ code: "attachment_commit_timeout", status: 408 });
    expect(classifyDurableSendError(causes[0])).toBe("ambiguous");
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "queued", failure: null, attemptCount: 0 });
    // The attempt stopped waiting; nothing told the platform to cancel its upload.
    expect(attempts[0]?.aborted).toBe(true);
    // The next attempt waits on the same upload, which finishes.
    void controller.flush();
    await waitFor(() => attempts.length === 2);
    expect(attempts[1]?.aborted).toBe(false);
    upload.resolve([videoAsset]);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(dispatches).toBe(1);
    expect(attempts).toHaveLength(2);
    controller.dispose();
  });

  test("the retry window never fails a send whose upload is moving, and starts over after progress", async () => {
    let clock = 1_000;
    const commits: Array<{ onProgress: () => void; settle: ReturnType<typeof deferred<AssetRef[]>> }> = [];
    const controller = createDurableSendController("account-window", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      attachmentCommitTimeoutMs: 150,
      createNonce: () => "nonce-window",
      commitStagedAttachments: (_record, { onProgress }) => {
        const settle = deferred<AssetRef[]>();
        commits.push({ onProgress, settle });
        return settle.promise;
      },
      dispatch: async () => ({ message: videoEcho("message-window") }),
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue(videoInput);
    // The first attempt stalls from the start.
    await Bun.sleep(100);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    expect(controller.getSnapshot()[0]?.retryStartedAtMs).toBe(1_000);
    // The second moves for far longer than the retry window.
    clock = 5_000;
    void controller.flush();
    await waitFor(() => commits.length === 2);
    commits[1]!.onProgress();
    const moving = setInterval(() => commits[1]!.onProgress(), 10);
    clock = 600_000;
    await Bun.sleep(400);
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "queued", failure: null });
    // Then it stalls too. Having moved, it earns a fresh window rather than failing at once.
    clearInterval(moving);
    await Bun.sleep(100);
    await waitFor(() => controller.getSnapshot()[0]?.retryStartedAtMs === 600_000);
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "queued", failure: null });
    // The window ending does not fail it either: its upload may be moving between attempts.
    clock = 611_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "queued", failure: null });
    expect(commits).toHaveLength(2);
    // One more attempt in which nothing moves, and the send gives up for now.
    void controller.flush();
    await Bun.sleep(100);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    expect(commits).toHaveLength(3);
    expect(controller.getSnapshot()[0]).toMatchObject({
      phase: "failed",
      attemptCount: 0,
      failure: { code: DURABLE_SEND_UNSENT_CODE, uncertain: false },
    });
    controller.dispose();
  });

  test("only a send with files is sent again by itself; text alone is left to the person", () => {
    const failure = { code: DURABLE_SEND_UNSENT_CODE, message: "", uncertain: false };
    const unsent = (payload: Record<string, unknown>) =>
      durableSendAwaitsConnection({
        phase: "failed",
        attemptCount: 0,
        failure,
        payload: { content: "words", attachments: [], ...payload },
      } as Parameters<typeof durableSendAwaitsConnection>[0]);
    expect(unsent({})).toBe(false);
    expect(unsent({ stagedAttachments: [] })).toBe(false);
    expect(unsent({ stagedAttachments: [stagedVideo] })).toBe(true);
    expect(unsent({ attachments: [videoAsset] })).toBe(true);
    expect(unsent({ voiceNote: { durationMs: 3_000 } })).toBe(true);
    // Submitted at least once, or refused: never by itself.
    expect(
      durableSendAwaitsConnection({
        phase: "failed",
        attemptCount: 1,
        failure: { ...failure, uncertain: true },
        payload: { content: "", attachments: [videoAsset] },
      })
    ).toBe(false);
    expect(
      durableSendAwaitsConnection({
        phase: "failed",
        attemptCount: 0,
        failure: { code: "asset_too_large", message: "", uncertain: false },
        payload: { content: "", attachments: [videoAsset] },
      })
    ).toBe(false);
  });

  test("a send that gave up waiting for the connection goes out by itself when it returns, once", async () => {
    let clock = 1_000;
    let connected = false;
    let nonces = 0;
    const lookups: string[] = [];
    const dispatched: string[] = [];
    const memory = memoryStorage();
    const controller = createDurableSendController("account-reconnect", memory.storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      attachmentCommitTimeoutMs: 20,
      createNonce: () => `nonce-reconnect-${++nonces}`,
      commitStagedAttachments: () => (connected ? Promise.resolve([videoAsset]) : new Promise<AssetRef[]>(() => {})),
      dispatch: async (record) => {
        dispatched.push(record.nonce);
        return { message: videoEcho(`message-${record.nonce}`) };
      },
      resolveAcceptance: async (record) => { lookups.push(record.nonce); return { status: "not_found" }; },
      classifyError: classifyDurableSendError,
    });
    const sent = await controller.enqueue(videoInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    clock += 11_000;
    void controller.flush();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    const failed = controller.getSnapshot()[0]!;
    expect(failed).toMatchObject({ phase: "failed", nonce: sent.nonce, attemptCount: 0 });
    expect(failed.failure).toEqual({
      code: DURABLE_SEND_UNSENT_CODE,
      message: "Couldn't reach the server. This will send when the connection is back.",
      uncertain: false,
    });
    expect(durableSendAwaitsConnection(failed)).toBe(true);
    // It stays in the timeline: a copy restored to the draft could be sent a second time.
    expect(controller.getRecoverySnapshot()).toEqual([]);
    expect(dispatched).toEqual([]);

    connected = true;
    lookups.length = 0;
    // Several signs of the connection arrive together.
    await Promise.all([controller.retryUnsent(), controller.retryUnsent(), controller.retryUnsent()]);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    await controller.retryUnsent();
    await controller.flush();
    // The same send, looked up on the server before it was submitted, and submitted once.
    expect(dispatched).toEqual([sent.nonce]);
    expect(lookups[0]).toBe(sent.nonce);
    expect(controller.getSnapshot()).toHaveLength(1);
    expect(parseDurableSendJournal(memory.writes.at(-1), "account-reconnect").records).toHaveLength(1);
    controller.dispose();
  });

  test("reconnecting leaves an unconfirmed send alone until it is due, and looks a retried one's whole lineage up first", async () => {
    let clock = 1_000;
    let nonces = 0;
    let stalled = false;
    const events: string[] = [];
    const controller = createDurableSendController("account-reconnect-lineage", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      attachmentCommitTimeoutMs: 20,
      createNonce: () => `nonce-lineage-${++nonces}`,
      commitStagedAttachments: () => (stalled ? new Promise<AssetRef[]>(() => {}) : Promise.resolve([videoAsset])),
      dispatch: async (record) => {
        events.push(`submit:${record.nonce}`);
        if (record.target.channelId === "chat") throw Object.assign(new Error("Response lost"), { status: 503 });
        return { message: videoEcho(`message-${record.nonce}`) };
      },
      resolveAcceptance: async (record) => { events.push(`lookup:${record.nonce}`); return { status: "not_found" }; },
      classifyError: classifyDurableSendError,
    });
    // Submitted, the response lost: unconfirmed, so reconnecting alone does not submit it again
    // before its own wait is over.
    const first = await controller.enqueue(videoInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    clock += 11_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]).toMatchObject({ phase: "failed", failure: { code: "retry_exhausted", uncertain: true } });
    expect(durableSendAwaitsConnection(controller.getSnapshot()[0]!)).toBe(false);
    await controller.retryUnsent();
    expect(controller.getSnapshot()[0]?.phase).toBe("failed");
    expect(events.filter((event) => event.startsWith("submit:"))).toEqual([`submit:${first.nonce}`]);

    // Another send gives up before submitting anything; the user retries it by hand and that
    // copy gives up too.
    stalled = true;
    const second = await controller.enqueue({ ...videoInput, target: { channelId: "other-chat", conversationId: null } });
    const unsent = () => controller.getSnapshot().find((record) => record.target.channelId === "other-chat")!;
    const giveUp = async () => {
      await waitFor(() => unsent().phase === "queued" && unsent().retryStartedAtMs !== undefined);
      clock += 11_000;
      void controller.flush();
      await waitFor(() => unsent().phase === "failed");
      expect(durableSendAwaitsConnection(unsent())).toBe(true);
    };
    await giveUp();
    const resent = await controller.resendFailed(second.nonce);
    expect(resent?.priorNonces).toEqual([second.nonce]);
    await giveUp();
    // The connection returns: both nonces are looked up on the server before one submission.
    stalled = false;
    events.length = 0;
    await controller.retryUnsent();
    await waitFor(() => unsent().phase === "accepted-awaiting-echo");
    expect(events.filter((event) => !event.endsWith(first.nonce)))
      .toEqual([`lookup:${second.nonce}`, `lookup:${resent!.nonce}`, `submit:${resent!.nonce}`]);
    expect(unsent().nonce).toBe(resent!.nonce);
    controller.dispose();
  });

  test("a send with files whose delivery could not be confirmed is asked about and sent again by itself, under the same nonce", async () => {
    let clock = 1_000, lost = 2, onServer = false;
    const events: string[] = [];
    const controller = createDurableSendController("account-resend-files", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-resend-files",
      commitStagedAttachments: async () => [videoAsset],
      dispatch: async (record) => {
        events.push(`submit:${record.nonce}`);
        if (lost-- > 0) throw Object.assign(new Error("Response lost"), { status: 503 });
        return { message: videoEcho("message-resend-files") };
      },
      resolveAcceptance: async (record) => {
        events.push(`lookup:${record.nonce}`);
        return onServer ? { status: "accepted", message: videoEcho("message-resend-files"), acceptedAtMs: clock } : { status: "not_found" };
      },
      classifyError: classifyDurableSendError,
    });
    const record = () => controller.getSnapshot()[0]!;
    let submitted = 0;
    const giveUp = async () => {
      // Queued by another request that failed, not merely queued to be tried.
      submitted += 1;
      await waitFor(() => record().phase === "queued" && events.filter((event) => event.startsWith("submit:")).length >= submitted);
      clock += 11_000;
      await controller.expireAcknowledgements();
      expect(record()).toMatchObject({ phase: "failed", failure: { code: "retry_exhausted", uncertain: true } });
      expect(record().failure?.message).toContain("by itself");
    };
    await controller.enqueue(videoInput);
    await giveUp();
    // Not tried by itself yet: the first wait. Not before it is over, whatever the connection does.
    expect(durableSendResendsAtMs(record())).toBe(clock + DURABLE_SEND_RESEND_DELAYS_MS[0]!);
    clock += DURABLE_SEND_RESEND_DELAYS_MS[0]! - 1;
    await controller.retryUnsent();
    expect(record().phase).toBe("failed");
    // Due: the server is asked first, and the message goes out again as the same one.
    events.length = 0;
    submitted = 0;
    clock += 1;
    await controller.retryUnsent();
    await giveUp();
    expect(events.slice(0, 3)).toEqual(["lookup:nonce-resend-files", "lookup:nonce-resend-files", "submit:nonce-resend-files"]);
    expect(record().priorNonces).toEqual([]);
    // Tried once by itself: a longer wait. This time the server has it, so nothing is sent.
    expect(durableSendResendsAtMs(record())).toBe(clock + DURABLE_SEND_RESEND_DELAYS_MS[1]!);
    clock += DURABLE_SEND_RESEND_DELAYS_MS[1]!;
    onServer = true;
    events.length = 0;
    await controller.retryUnsent();
    await waitFor(() => record().phase === "accepted-awaiting-echo");
    expect(events.filter((event) => event.startsWith("submit:"))).toEqual([]);
    controller.dispose();
  });

  test("an unconfirmed send with files stays unconfirmed, holding nothing up, while the server cannot say or is still handling it", async () => {
    let clock = 1_000, nonce = 0, answer: "unreachable" | "pending" | "unknown_durability" | "not_found" = "not_found";
    const submissions: string[] = [];
    const controller = createDurableSendController("account-resend-waits", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => `nonce-resend-waits-${nonce += 1}`,
      commitStagedAttachments: async () => [videoAsset],
      dispatch: async (record) => {
        submissions.push(record.payload.content);
        if (record.payload.content === "hello") throw Object.assign(new Error("Response lost"), { status: 503 });
        return { message: accepted(`message-${record.nonce}`, { content: record.payload.content }) };
      },
      resolveAcceptance: async () => {
        if (answer === "unreachable") throw Object.assign(new Error("offline"), { code: "offline" });
        return { status: answer };
      },
      classifyError: classifyDurableSendError,
    });
    const first = () => controller.getSnapshot().find((record) => record.payload.content === "hello")!;
    await controller.enqueue(videoInput);
    await waitFor(() => first().phase === "queued" && submissions.length === 1);
    clock += 11_000;
    await controller.expireAcknowledgements();
    expect(first()).toMatchObject({ phase: "failed", failure: { uncertain: true } });
    // Each try that learns nothing leaves it failed, and makes the next wait longer.
    for (const [index, reply] of (["pending", "unknown_durability", "unreachable"] as const).entries()) {
      answer = reply;
      clock = durableSendResendsAtMs(first())!;
      await controller.retryUnsent();
      await controller.flush();
      await controller.expireAcknowledgements();
      expect(first()).toMatchObject({ phase: "failed", failure: { uncertain: true }, resendCount: index + 1 });
      expect(durableSendResendsAtMs(first())).toBe(clock + DURABLE_SEND_RESEND_DELAYS_MS[index + 1]!);
    }
    expect(submissions).toEqual(["hello"]);
    // Meanwhile another message in the same conversation goes straight out.
    answer = "pending";
    clock = durableSendResendsAtMs(first())!;
    await controller.retryUnsent();
    const second = await controller.enqueue({ ...input, payload: { content: "after", attachments: [] } });
    await waitFor(() => controller.getSnapshot().find(({ nonce }) => nonce === second.nonce)?.phase === "accepted-awaiting-echo");
    expect(first().phase).toBe("failed");
    // Sent again by hand, it starts from the first wait.
    answer = "not_found";
    const resent = await controller.resendFailed(first().nonce);
    expect(resent?.resendCount).toBeUndefined();
    controller.dispose();
  });

  test("an accepted send with files the server cannot confirm later is asked about again, and its journal stays readable", async () => {
    // Accepted, but no echo arrives and the server cannot be asked: delivery is unconfirmed.
    let clock = 1_000, answer: "accepted" | "unreachable" | "not_found" = "accepted", posts = 0;
    const unreachable = () => Object.assign(new Error("offline"), { code: "offline" });
    const memory = memoryStorage();
    const controller = createDurableSendController("account-resend-accepted", memory.storage, {
      now: () => clock,
      ackTimeoutMs: 100,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-resend-accepted",
      commitStagedAttachments: async () => [videoAsset],
      dispatch: async () => {
        if (answer === "unreachable") throw unreachable();
        posts += 1;
        return { message: videoEcho("message-resend-accepted") };
      },
      resolveAcceptance: async () => {
        if (answer === "unreachable") throw unreachable();
        return answer === "accepted"
          ? { status: "accepted", message: videoEcho("message-resend-accepted"), acceptedAtMs: clock }
          : { status: "not_found" };
      },
      classifyError: classifyDurableSendError,
    });
    const record = () => controller.getSnapshot()[0]!;
    await controller.enqueue(videoInput);
    await waitFor(() => record().phase === "accepted-awaiting-echo");
    answer = "unreachable";
    clock += 200;
    await controller.expireAcknowledgements();
    expect(record()).toMatchObject({ phase: "failed", failure: { code: "ack_expired", uncertain: true } });
    // Due, and still unreachable: it stays as it is.
    clock = durableSendResendsAtMs(record())!;
    await controller.retryUnsent();
    expect(record()).toMatchObject({ phase: "failed", resendCount: 1 });
    // The server answers that it has no such message after all: the send goes out again, with
    // the acceptance it once had put aside. Every journal written on the way reads back whole.
    answer = "not_found";
    clock = durableSendResendsAtMs(record())!;
    await controller.retryUnsent();
    await waitFor(() => record().phase === "accepted-awaiting-echo");
    expect(posts).toBe(2);
    expect(memory.writes.some((journal) => journal.records[0]?.phase === "queued" && journal.records[0].acceptedMessage === null)).toBe(true);
    for (const journal of memory.writes) {
      expect(parseDurableSendJournal(journal, "account-resend-accepted").records).toHaveLength(journal.records.length);
    }
    // The count of tries survives a reload.
    expect(parseDurableSendJournal(memory.writes.find((journal) => journal.records[0]?.phase === "failed" && journal.records[0].resendCount === 1), "account-resend-accepted").records[0]?.resendCount).toBe(1);
    controller.dispose();
  });

  test("the wait before an unconfirmed send is tried again grows with each try and ends after a day; text alone waits for the person", async () => {
    const failed = { phase: "failed" as const, failure: { code: "retry_exhausted", message: "", uncertain: true }, createdAtMs: 0, failedAtMs: 100_000 };
    const files = { content: "", attachments: [videoAsset] };
    const waits = [undefined, 1, 2, 3, 4, 5, 6, 40].map((resendCount) => durableSendResendsAtMs({ ...failed, resendCount, payload: files })! - failed.failedAtMs);
    expect(waits).toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
    expect(durableSendResendsAtMs({ ...failed, resendCount: 3, payload: { content: "", attachments: [], voiceNote: { durationMs: 3_000 } } })).not.toBeNull();
    // Text alone, a refusal, and a send not failed at all are not sent again by themselves.
    expect(durableSendResendsAtMs({ ...failed, payload: { content: "hello", attachments: [] } })).toBeNull();
    expect(durableSendResendsAtMs({ ...failed, payload: files, failure: { ...failed.failure, uncertain: false } })).toBeNull();
    expect(durableSendResendsAtMs({ ...failed, payload: files, phase: "queued", failure: null, failedAtMs: null })).toBeNull();
    // A day after it was written, it waits for the person.
    const old = { ...failed, resendCount: 9, payload: files, failedAtMs: DURABLE_SEND_RESEND_WINDOW_MS - 300_000 };
    expect(durableSendResendsAtMs({ ...old, failedAtMs: old.failedAtMs - 1 })).not.toBeNull();
    expect(durableSendResendsAtMs(old)).toBeNull();

    // In the outbox: an unconfirmed send of text stays failed however long the connection is back.
    let clock = 1_000, posts = 0;
    const controller = createDurableSendController("account-resend-text", memoryStorage().storage, {
      now: () => clock, retryTimeoutMs: 10_000, createNonce: () => "nonce-resend-text",
      dispatch: async () => { posts += 1; throw Object.assign(new Error("Response lost"), { status: 503 }); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue(input);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    clock += 11_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.failure).toMatchObject({ uncertain: true, message: "Delivery could not be confirmed. Check your connection and retry." });
    clock += 600_000;
    await controller.retryUnsent();
    expect(controller.getSnapshot()[0]?.phase).toBe("failed");
    expect(posts).toBe(1);
    controller.dispose();
  });

  test("a refused upload still fails for good, and returns to the draft", async () => {
    const controller = createDurableSendController("account-refused", memoryStorage().storage, {
      createNonce: () => "nonce-refused",
      retryTimeoutMs: 10_000,
      commitStagedAttachments: async () => { throw Object.assign(new Error("Too large"), { code: "asset_too_large", status: 413 }); },
      dispatch: async () => { throw new Error("unreachable"); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue(videoInput);
    await waitFor(() => controller.getRecoverySnapshot().length === 1);
    const refused = controller.getRecoverySnapshot()[0]!;
    expect(refused.failure).toMatchObject({ code: "asset_too_large", uncertain: false });
    expect(durableSendAwaitsConnection(refused)).toBe(false);
    await controller.retryUnsent();
    expect(controller.getRecoverySnapshot()).toHaveLength(1);
    controller.dispose();
  });

  test("labels a message written offline with when it was written", () => {
    const label = formatOfflineDeliveryLabel(Date.UTC(2026, 11, 21, 12, 0), "en-US");
    expect(label).toStartWith("Sent while offline · Dec 21");
  });

  test("shares durable transport classification and delivery-status mapping", () => {
    expect(classifyDurableSendError({ code: "offline", status: 0 })).toBe("offline");
    expect(classifyDurableSendError({ status: 503 })).toBe("ambiguous");
    expect(classifyDurableSendError({ status: 400 })).toBe("fatal");
    expect(classifyDurableSendError(new Error("connection lost"))).toBe("ambiguous");
    const message = view({ clientId: "client-1" });
    expect(messageDeliveryAcceptance({ clientId: "client-1", status: "accepted", acceptedAtMs: null, message }))
      .toEqual({ status: "accepted", acceptedAtMs: Date.parse(message.createdAt), message });
    expect(messageDeliveryAcceptance({ clientId: "client-2", status: "accepted", acceptedAtMs: null, message: null })).toEqual({ status: "unknown_durability" });
  });
});

describe("voice notes in the durable outbox", () => {
  const recording = {
    stagingId: "stage-voice-1", fileName: "voice-note.weba", mimeType: "audio/webm", byteSize: 48_000, kind: "audio" as const, voiceNote: true as const,
  };
  const photo = {
    stagingId: "stage-photo-1", fileName: "photo.png", mimeType: "image/png", byteSize: 2_000, kind: "image" as const, position: 0,
  };
  const voiceAsset: AssetRef = { assetId: "d".repeat(64), fileName: "voice-note.weba", mimeType: "audio/webm", byteSize: 48_000, kind: "audio" };
  const photoAsset: AssetRef = { assetId: "e".repeat(64), fileName: "photo.png", mimeType: "image/png", byteSize: 2_000, kind: "image" };
  const voiceInput = {
    ...input,
    payload: { content: "Note:  ", attachments: [], richText: '{"type":"doc"}', stagedAttachments: [photo, recording], voiceNote: { durationMs: 12_400 } },
  };
  const transcriptEcho = (overrides = {}) => accepted("message-voice", {
    clientId: "nonce-voice-1",
    content: appendVoiceTranscript("Note:  ", "pick up milk"),
    metadata: { type: "text", attachments: [photoAsset] },
    ...overrides,
  });

  test("uploads the recording with the attachments, then submits it as the voice note, not an attachment", async () => {
    const memory = memoryStorage();
    const dispatched: DurableSendRecord[] = [];
    const discarded: string[][] = [];
    const controller = createDurableSendController("account-voice", memory.storage, {
      createNonce: () => "nonce-voice-1",
      discardStagedAttachments: async (staged) => { discarded.push(staged.map(({ stagingId }) => stagingId)); },
      commitStagedAttachments: async (record) => {
        expect(record.payload.stagedAttachments?.map(({ stagingId }) => stagingId)).toEqual(["stage-photo-1", "stage-voice-1"]);
        return [photoAsset, voiceAsset];
      },
      dispatch: async (record) => {
        dispatched.push(record);
        return { message: transcriptEcho() };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    const enqueued = await controller.enqueue(voiceInput);
    // Before upload, the pending row shows the note, not an audio attachment.
    const pending = durableSendMessage(enqueued).metadata as Record<string, unknown>;
    expect(pending.clientVoiceNote).toEqual({ durationMs: 12_400 });
    expect((pending.clientStagedAttachments as unknown[]).length).toBe(1);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(dispatched[0]?.payload.attachments).toEqual([photoAsset]);
    // The recording stays on the device until the message is accepted.
    expect(dispatched[0]?.payload.voiceNote).toEqual({ durationMs: 12_400, asset: voiceAsset, recording });
    expect(dispatched[0]?.payload.stagedAttachments).toEqual([]);
    expect(discarded).toEqual([["stage-photo-1"], ["stage-voice-1"]]);
    // The journal written after acceptance restores, transcript and all.
    const restored = parseDurableSendJournal(memory.writes.at(-1), "account-voice");
    expect(restored.records[0]?.phase).toBe("accepted-awaiting-echo");
    expect(restored.records[0]?.payload.voiceNote).toEqual({ durationMs: 12_400, asset: voiceAsset });
    // The transcript echo retires the send.
    await controller.reconcile([transcriptEcho()]);
    expect(controller.getSnapshot()).toEqual([]);
    controller.dispose();
  });

  test("matches an echo only when it carries the typed text and then a transcript", async () => {
    expect(isVoiceNoteTranscriptOf("", "hello")).toBe(true);
    expect(isVoiceNoteTranscriptOf("  ", "")).toBe(false);
    expect(isVoiceNoteTranscriptOf("Note:  ", "Note: pick up milk")).toBe(true);
    expect(isVoiceNoteTranscriptOf("Note:", "Note:")).toBe(false);
    expect(isVoiceNoteTranscriptOf("Note:", "Other pick up milk")).toBe(false);

    const controller = createDurableSendController("account-voice-mismatch", memoryStorage().storage, {
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: async () => ({ message: transcriptEcho({ content: "Something else entirely" }) }),
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    expect(controller.getSnapshot()[0]?.failure?.code).toBe("delivery_digest_mismatch");
    controller.dispose();
  });

  test("the digest covers the voice note but leaves older payloads unchanged", () => {
    const plain = { content: "hello", attachments: [] };
    expect(durableSendPromptDigest({ ...plain, voiceNote: undefined })).toBe(durableSendPromptDigest(plain));
    const short = durableSendPromptDigest({ ...plain, voiceNote: { durationMs: 1_000, asset: voiceAsset } });
    expect(short).not.toBe(durableSendPromptDigest(plain));
    expect(durableSendPromptDigest({ ...plain, voiceNote: { durationMs: 2_000, asset: voiceAsset } })).not.toBe(short);
    expect(durableSendPromptDigest({ ...plain, voiceNote: { durationMs: 1_000, asset: { ...voiceAsset, assetId: "f".repeat(64) } } })).not.toBe(short);
  });

  test("rejects a journal whose voice note and recording disagree", async () => {
    const memory = memoryStorage();
    const controller = createDurableSendController("account-voice-journal", memory.storage, {
      createNonce: () => "nonce-voice-journal",
      dispatch: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); },
      resolveAcceptance: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); },
      classifyError: () => "offline",
      isTransportDown: () => true,
    });
    await controller.enqueue(voiceInput);
    controller.dispose();
    const journal = memory.writes.at(-1)!;
    expect(parseDurableSendJournal(journal, "account-voice-journal").records[0]?.payload.voiceNote).toEqual({ durationMs: 12_400 });
    const tamper = (change: (payload: Record<string, unknown>) => void) => {
      const copy = structuredClone(journal) as unknown as { records: Array<{ payload: Record<string, unknown> }> };
      change(copy.records[0]!.payload);
      return parseDurableSendJournal(copy, "account-voice-journal").records;
    };
    // A recording without its voice note, a voice note without its recording, or two recordings.
    expect(tamper((payload) => { delete payload.voiceNote; })).toEqual([]);
    expect(tamper((payload) => { payload.stagedAttachments = [photo]; })).toEqual([]);
    expect(tamper((payload) => { payload.stagedAttachments = [photo, recording, { ...recording, stagingId: "stage-voice-2" }]; })).toEqual([]);
    expect(tamper((payload) => { payload.voiceNote = { durationMs: "long" }; })).toEqual([]);
    // Enqueue refuses the same inconsistencies.
    const strict = createDurableSendController("account-voice-strict", memoryStorage().storage, {
      dispatch: async () => { throw new Error("unreachable"); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await expect(strict.enqueue({ ...voiceInput, payload: { ...voiceInput.payload, voiceNote: undefined } })).rejects.toThrow();
    strict.dispose();
  });

  test("uploads the kept recording again when the server pruned the first upload", async () => {
    const memory = memoryStorage();
    const uploads: string[][] = [];
    const submissions: Array<DurableSendRecord["payload"]> = [];
    const discarded: string[][] = [];
    const controller = createDurableSendController("account-voice-pruned", memory.storage, {
      createNonce: () => "nonce-voice-1",
      retryTimeoutMs: 60_000,
      commitStagedAttachments: async (record) => {
        const staged = record.payload.stagedAttachments ?? [];
        uploads.push(staged.map(({ stagingId }) => stagingId));
        return staged.map((attachment) => (attachment.voiceNote ? voiceAsset : photoAsset));
      },
      discardStagedAttachments: async (staged) => { discarded.push(staged.map(({ stagingId }) => stagingId)); },
      dispatch: async (record) => {
        submissions.push(record.payload);
        if (submissions.length === 1) {
          throw Object.assign(new Error("Attachment is missing"), { code: "asset_not_found", status: 404 });
        }
        return { message: transcriptEcho() };
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    // Put back to upload, not failed: the 404 would otherwise be fatal.
    const queued = controller.getSnapshot()[0]!;
    expect(queued.payload.stagedAttachments).toEqual([recording]);
    expect(queued.payload.voiceNote).toEqual({ durationMs: 12_400 });
    expect(queued.payload.attachments).toEqual([photoAsset]);
    expect(parseDurableSendJournal(memory.writes.at(-1), "account-voice-pruned").records[0]?.payload).toEqual(queued.payload);
    await controller.flush();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(uploads).toEqual([["stage-photo-1", "stage-voice-1"], ["stage-voice-1"]]);
    expect(submissions.map((payload) => payload.voiceNote)).toEqual([
      { durationMs: 12_400, asset: voiceAsset, recording },
      { durationMs: 12_400, asset: voiceAsset, recording },
    ]);
    expect(submissions[1]?.attachments).toEqual([photoAsset]);
    // The photo after its upload; the recording only once the message was accepted.
    expect(discarded).toEqual([["stage-photo-1"], ["stage-voice-1"]]);
    controller.dispose();
  });

  test("does not loop when the kept recording is gone or the 404 means something else", async () => {
    const attempts: string[] = [];
    const controller = createDurableSendController("account-voice-gone", memoryStorage().storage, {
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async (record) =>
        (record.payload.stagedAttachments ?? []).map((attachment) => (attachment.voiceNote ? voiceAsset : photoAsset)),
      dispatch: async () => {
        attempts.push("dispatch");
        throw Object.assign(new Error("Conversation not found"), { code: "not_found", status: 404 });
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    expect(attempts).toEqual(["dispatch"]);
    expect(controller.getSnapshot()[0]?.failure?.message).toBe("Conversation not found");
    controller.dispose();

    // A server that still can't find the recording after it uploads again gets one more try.
    const uploads: number[] = [];
    const stubborn = createDurableSendController("account-voice-stubborn", memoryStorage().storage, {
      createNonce: () => "nonce-voice-2",
      retryTimeoutMs: 60_000,
      commitStagedAttachments: async (record) => {
        const staged = record.payload.stagedAttachments ?? [];
        uploads.push(staged.length);
        return staged.map((attachment) => (attachment.voiceNote ? voiceAsset : photoAsset));
      },
      dispatch: async () => { throw Object.assign(new Error("Attachment is missing"), { code: "asset_not_found", status: 404 }); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await stubborn.enqueue(voiceInput);
    await waitFor(() => stubborn.getSnapshot()[0]?.phase === "queued");
    await stubborn.flush();
    await waitFor(() => stubborn.getSnapshot()[0]?.phase === "failed");
    expect(uploads).toEqual([2, 1]);
    expect(stubborn.getSnapshot()[0]?.failure?.code).toBe("asset_not_found");
    stubborn.dispose();
  });

  test("a kept recording survives a restart and is discarded with a failed send", async () => {
    const memory = memoryStorage();
    const controller = createDurableSendController("account-voice-kept", memory.storage, {
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: async () => { throw Object.assign(new Error("Too long"), { code: "voice_note_too_long", status: 413 }); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    controller.dispose();
    const journal = memory.writes.at(-1)!;
    const restoredRecord = parseDurableSendJournal(journal, "account-voice-kept").records[0];
    expect(restoredRecord?.payload.voiceNote).toEqual({ durationMs: 12_400, asset: voiceAsset, recording });
    // A kept recording needs its upload, and must be the voice recording.
    const tamper = (change: (voiceNote: Record<string, unknown>) => void) => {
      const copy = structuredClone(journal) as unknown as { records: Array<{ payload: { voiceNote: Record<string, unknown> } }> };
      change(copy.records[0]!.payload.voiceNote);
      return parseDurableSendJournal(copy, "account-voice-kept").records;
    };
    expect(tamper((voiceNote) => { delete voiceNote.asset; })).toEqual([]);
    expect(tamper((voiceNote) => { voiceNote.recording = { ...recording, voiceNote: undefined }; })).toEqual([]);
    expect(tamper((voiceNote) => { voiceNote.recording = { stagingId: 1 }; })).toEqual([]);

    const discarded: string[][] = [];
    const reopened = createDurableSendController("account-voice-kept", memory.storage, {
      dispatch: async () => { throw new Error("unreachable"); },
      discardStagedAttachments: async (staged) => { discarded.push(staged.map(({ stagingId }) => stagingId)); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "fatal",
    });
    await reopened.restore();
    await reopened.deleteFailed("nonce-voice-1");
    expect(discarded).toEqual([["stage-voice-1"]]);
    reopened.dispose();
  });

  test("waits for the transcript past the usual acknowledgement timeout", async () => {
    let clock = 1_000;
    const submission = deferred<{ message: ReturnType<typeof transcriptEcho> }>();
    let lookups = 0;
    const controller = createDurableSendController("account-voice-ack", memoryStorage().storage, {
      now: () => clock,
      ackTimeoutMs: 100,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: () => submission.promise,
      resolveAcceptance: async () => { lookups += 1; return { status: "not_found" }; },
      classifyError: () => "ambiguous",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "dispatching");
    clock += VOICE_NOTE_SUBMIT_TIMEOUT_MS - 1_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.phase).toBe("dispatching");
    expect(lookups).toBe(0);
    submission.resolve({ message: transcriptEcho() });
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    controller.dispose();
  });

  test("a voice note's request is not given up at the usual limit while the server transcribes", async () => {
    const submission = deferred<{ message: ReturnType<typeof transcriptEcho> }>();
    let posts = 0, aborted = false;
    const controller = createDurableSendController("account-voice-request", memoryStorage().storage, {
      requestTimeoutMs: 20,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: (_record, signal) => {
        posts += 1;
        signal.addEventListener("abort", () => { aborted = true; });
        return submission.promise;
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: () => "ambiguous",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "dispatching");
    await Bun.sleep(300);
    expect(controller.getSnapshot()[0]?.phase).toBe("dispatching");
    expect(aborted).toBe(false);
    submission.resolve({ message: transcriptEcho() });
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    expect(posts).toBe(1);
    controller.dispose();
  });

  test("a retried submission is not cut short by the retry window while transcribing", async () => {
    let clock = 1_000;
    let attempts = 0;
    const second = deferred<{ message: ReturnType<typeof transcriptEcho> }>();
    const controller = createDurableSendController("account-voice-retry", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(Object.assign(new Error("busy"), { status: 429, code: "transcription_busy" }));
        return second.promise;
      },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "queued");
    void controller.flush();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "dispatching" && attempts === 2);
    clock += 30_000;
    await controller.expireAcknowledgements();
    expect(controller.getSnapshot()[0]?.phase).toBe("dispatching");
    second.resolve({ message: transcriptEcho() });
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    controller.dispose();
  });

  test("a dropped submission the server is still transcribing waits: never failed, cancelled or resent", async () => {
    let clock = 1_000;
    let status: { status: "pending" } | { status: "accepted"; message: ReturnType<typeof transcriptEcho>; acceptedAtMs: number } = { status: "pending" };
    let attempts = 0;
    const controller = createDurableSendController("account-voice-pending", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: async () => {
        attempts += 1;
        throw Object.assign(new Error("connection reset"), { code: "offline" });
      },
      resolveAcceptance: async () => status,
      classifyError: () => "ambiguous",
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => attempts >= 1 && controller.getSnapshot()[0]?.phase === "queued");
    // Long past the retry window, the server still reports the transcription under way.
    clock += 60_000;
    await controller.expireAcknowledgements();
    const record = controller.getSnapshot()[0]!;
    expect(record.phase).toBe("queued");
    // The recording is not submitted again while it is being transcribed.
    void controller.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attempts).toBe(1);
    await expect(controller.cancelQueued(record.nonce)).rejects.toThrow(/unconfirmed/);
    expect(controller.getSnapshot()[0]?.phase).toBe("queued");
    expect(controller.getRecoverySnapshot()).toEqual([]);
    // Once it is accepted, the lookup settles it with the transcript.
    status = { status: "accepted", message: transcriptEcho(), acceptedAtMs: clock };
    clock += 10_000;
    await controller.expireAcknowledgements();
    await waitFor(() => controller.getSnapshot()[0]?.phase === "accepted-awaiting-echo");
    controller.dispose();

    // Pending for longer than the server would spend on a submission is not believed.
    const stuck = createDurableSendController("account-voice-stuck", memoryStorage().storage, {
      now: () => clock,
      retryTimeoutMs: 10_000,
      createNonce: () => "nonce-voice-2",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: async () => { throw Object.assign(new Error("connection reset"), { code: "offline" }); },
      resolveAcceptance: async () => ({ status: "pending" }),
      classifyError: () => "ambiguous",
    });
    await stuck.enqueue(voiceInput);
    await waitFor(() => stuck.getSnapshot()[0]?.phase === "queued");
    clock += VOICE_NOTE_SUBMIT_TIMEOUT_MS + 1_000;
    await stuck.expireAcknowledgements();
    expect(stuck.getSnapshot()[0]?.failure).toMatchObject({ code: "retry_exhausted", uncertain: true });
    stuck.dispose();
  });

  test("no speech fails in the timeline instead of returning to the draft", async () => {
    const controller = createDurableSendController("account-voice-no-speech", memoryStorage().storage, {
      createNonce: () => "nonce-voice-1",
      commitStagedAttachments: async () => [photoAsset, voiceAsset],
      dispatch: async () => { throw Object.assign(new Error("No speech was detected. Try recording again."), { status: 422, code: "no_speech" }); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await controller.enqueue(voiceInput);
    await waitFor(() => controller.getSnapshot()[0]?.phase === "failed");
    expect(controller.getSnapshot()[0]?.failure).toMatchObject({ code: "no_speech", uncertain: false });
    expect(controller.getRecoverySnapshot()).toEqual([]);
    controller.dispose();

    // Even a failure before any submission (the recording is gone) stays visible.
    const missing = createDurableSendController("account-voice-missing", memoryStorage().storage, {
      createNonce: () => "nonce-voice-2",
      commitStagedAttachments: async () => { throw Object.assign(new Error("gone"), { status: 422, code: "staged_attachment_missing" }); },
      dispatch: async () => { throw new Error("unreachable"); },
      resolveAcceptance: async () => ({ status: "not_found" }),
      classifyError: classifyDurableSendError,
    });
    await missing.enqueue(voiceInput);
    await waitFor(() => missing.getSnapshot()[0]?.phase === "failed");
    expect(missing.getSnapshot()[0]?.attemptCount).toBe(0);
    expect(missing.getRecoverySnapshot()).toEqual([]);
    missing.dispose();
  });
});

describe("shared outgoing message projection", () => {
  const record = (extra: Partial<DurableSendRecord> = {}): DurableSendRecord => {
    const target = { channelId: "chat", conversationId: null };
    const payload = { content: "hello", attachments: [] };
    return {
      nonce: "nonce", lineageId: "nonce", priorNonces: [], target, payload, promptDigest: durableSendPromptDigest(payload, target), phase: "queued",
      createdAtMs: Date.parse("2026-09-01T12:00:00.000Z"), updatedAtMs: 1, attemptCount: 0, dispatchStartedAtMs: null, queuedAtMs: 1,
      acceptedAtMs: null, acceptedMessage: null, failedAtMs: null, failure: null, ...extra,
    };
  };

  test("a lost response or old resend nonce produces one acknowledged row", () => {
    const delivery = record({ nonce: "replacement", priorNonces: ["original"] });
    const echo = accepted("server", { clientId: "original", createdAt: "2026-09-01T12:00:00.000Z" });
    const desktop = projectOutgoingMessages([echo], [delivery]);
    expect(desktop).toHaveLength(1);
    expect(desktop[0]!.message).toBe(echo);
    expect(desktop[0]!.renderKey).toBe("optimistic:original");
    expect(desktop[0]).toMatchObject({ pending: false, delivery: { phase: "accepted-awaiting-echo", acceptedAtMs: Date.parse(echo.createdAt) } });
    expect(delivery.phase).toBe("queued");
  });

  test("does not mistake a different-channel echo for the send", () => {
    expect(projectOutgoingMessages([accepted("other", { channelId: "other-chat", clientId: "nonce" })], [record()])).toHaveLength(2);
  });
});

describe("shared desktop/native read receipts", () => {
  const receipt = (sequence: string): MarkChannelReadView => ({ channelId: "chat", lastReadSequence: sequence, unreadCount: 0 });

  test("serializes each channel and coalesces to the highest pending sequence", async () => {
    const controller = createReadReceiptController();
    const first = deferred<MarkChannelReadView>();
    const sends: Array<string | undefined> = [];
    const acknowledgements: string[] = [];
    const options = {
      send: async (_id: string, through?: string) => { sends.push(through); return sends.length === 1 ? first.promise : receipt(through!); },
      onAcknowledged: (value: MarkChannelReadView) => { acknowledgements.push(value.lastReadSequence); },
    };
    const request = controller.request("chat", "10", options);
    await Promise.resolve();
    controller.request("chat", "20", options);
    controller.request("chat", "15", options);
    expect(sends).toEqual(["10"]);
    first.resolve(receipt("10"));
    await request;
    expect(sends).toEqual(["10", "20"]);
    expect(acknowledgements).toEqual(["10", "20"]);
    await controller.request("chat", "19", options);
    expect(sends).toHaveLength(2);
  });

  test("discarded account leases cannot publish results or clear a newer request", async () => {
    const controller = createReadReceiptController();
    const old = deferred<MarkChannelReadView>();
    const published: string[] = [];
    const previous = controller.request("chat", "100", { send: () => old.promise, onAcknowledged: () => { published.push("old"); } });
    await Promise.resolve();
    controller.clear();
    await controller.request("chat", "1", { send: async () => receipt("1"), onAcknowledged: () => { published.push("new"); } });
    old.resolve(receipt("100"));
    await previous;
    expect(published).toEqual(["new"]);
    expect(controller.acknowledgedThrough("chat")).toBe("1");
  });
});
