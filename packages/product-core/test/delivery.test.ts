import { describe, expect, test } from "bun:test";
import type { AssetRef, MarkChannelReadView } from "@openteam/contracts";
import {
  classifyDurableSendError,
  createDurableSendController,
  DURABLE_SEND_SCHEMA_VERSION,
  type DurableSendJournal,
  type DurableSendRecord,
  durableSendIsInFlight,
  durableSendPromptDigest,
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

  test("bounds an attachment upload by its size, or by the platform's own budget", async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, Math.min(ms ?? 0, 5));
    }) as typeof setTimeout;
    const staged = { stagingId: "stage-budget", fileName: "big.mov", mimeType: "video/quicktime", byteSize: 20 * 1024 * 1024, kind: "video" as const, position: 0 };
    try {
      const sized = createDurableSendController("account-budget", memoryStorage().storage, {
        createNonce: () => "nonce-budget",
        commitStagedAttachments: () => new Promise<AssetRef[]>(() => {}),
        dispatch: async () => { throw new Error("unreachable"); },
        resolveAcceptance: async () => ({ status: "not_found" }),
        classifyError: () => "ambiguous",
      });
      await sized.enqueue({ ...input, payload: { ...input.payload, stagedAttachments: [staged] } });
      await waitFor(() => sized.getSnapshot()[0]?.phase === "queued");
      expect(delays).toContain(attachmentUploadBudgetMs(staged.byteSize));
      sized.dispose();

      const seen: string[] = [];
      const custom = createDurableSendController("account-budget-custom", memoryStorage().storage, {
        createNonce: () => "nonce-budget-custom",
        attachmentCommitTimeoutMs: (record) => { seen.push(record.nonce); return 1; },
        commitStagedAttachments: () => new Promise<AssetRef[]>(() => {}),
        dispatch: async () => { throw new Error("unreachable"); },
        resolveAcceptance: async () => ({ status: "not_found" }),
        classifyError: () => "ambiguous",
      });
      await custom.enqueue({ ...input, payload: { ...input.payload, stagedAttachments: [staged] } });
      await waitFor(() => custom.getSnapshot()[0]?.phase === "queued");
      expect(seen).toEqual(["nonce-budget-custom"]);
      expect(custom.getSnapshot()[0]?.failure).toBeNull();
      custom.dispose();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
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
