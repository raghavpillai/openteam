import { expect, mock, test } from "bun:test";

// Attaching starts the upload; sending reuses it. The uploader is a controllable fake.
type Call = {
  name: string;
  uploadId?: string;
  resume?: boolean;
  signal?: AbortSignal;
  progress?: (sent: number, total: number, advanced: boolean) => void;
  retrying?: (retrying: boolean) => void;
  voiceNote?: boolean;
  resolve: (value: unknown) => void;
  reject: (cause: unknown) => void;
};
const calls: Call[] = [];
const discarded: string[] = [];
mock.module("../../src/renderer/client/openteam-api", () => ({ api: {
  uploadAttachment: (
    _file: Blob,
    name: string,
    _mime: string,
    options: {
      uploadId?: string;
      resume?: boolean;
      signal?: AbortSignal;
      onProgress?: Call["progress"];
      onRetrying?: Call["retrying"];
      voiceNote?: boolean;
    } = {}
  ) =>
    new Promise((resolve, reject) => {
      const call: Call = {
        name, uploadId: options.uploadId, resume: options.resume, signal: options.signal,
        progress: options.onProgress, retrying: options.onRetrying, voiceNote: options.voiceNote, resolve, reject,
      };
      calls.push(call);
      options.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    }),
  discardAttachmentUpload: (uploadId: string) => void discarded.push(uploadId),
} }));
const uploads = await import("../../src/renderer/lib/attachment-uploads");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let next = 0;
const source = (byteSize = 100) => {
  next += 1;
  return { stagingId: crypto.randomUUID(), fileName: `File ${next}.png`, mimeType: "image/png", byteSize };
};
const asset = (id: string) => ({ assetId: id.padStart(64, "0"), fileName: "f", mimeType: "image/png", byteSize: 1, kind: "image" });
const blob = () => new Blob([new Uint8Array([1])]);
const fresh = () => Promise.resolve(blob());
const refused = () => Object.assign(new Error("Too large"), { code: "asset_too_large", status: 413 });
const settle = async () => {
  for (const call of calls.splice(0)) call.reject(new Error("cleanup"));
  await tick();
};

test("a finished attach-time upload is reused without another request", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  expect(calls).toHaveLength(1);
  calls[0]!.progress?.(40, 100, true);
  await tick();
  expect(uploads.sendUploadFraction({ nonce: "send-a", payload: { content: "", attachments: [], stagedAttachments: [{ ...file, kind: "image" }] } })).toBe(0.4);
  calls.shift()!.resolve(asset("a"));
  uploads.trackSendUploads("send-a", [file]);
  expect(await uploads.uploadStagedAttachment("send-a", file, fresh, "owner")).toEqual(asset("a"));
  expect(calls).toHaveLength(0);
  // The controller discards the staged bytes after commit; the bar stays full.
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(uploads.sendUploadFraction({ nonce: "send-a", payload: { content: "", attachments: [] } })).toBe(1);
  // A finished upload is the message's asset: the server is not told to drop it.
  expect(discarded).toEqual([]);
});

test("a send waits for an attach-time upload still in flight, and discard cannot cancel it", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  const committed = uploads.uploadStagedAttachment("send-b", file, fresh, "owner");
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(calls[0]!.signal?.aborted).toBe(false);
  expect(discarded).toEqual([]);
  calls.shift()!.resolve(asset("b"));
  expect(await committed).toEqual(asset("b"));
  expect(calls).toHaveLength(0);
});

test("removing an attachment cancels its upload and has the server drop what it holds", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  const call = calls.shift()!;
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(call.signal?.aborted).toBe(true);
  expect(discarded.splice(0)).toEqual([file.stagingId]);
  expect(uploads.attachmentUploadView(file.stagingId)).toBeUndefined();

  // One that was retrying is dropped the same way.
  const stuck = source();
  uploads.preuploadAttachment(stuck, blob(), "owner");
  await tick();
  calls[0]!.retrying?.(true);
  uploads.discardAttachmentUploads([stuck.stagingId]);
  expect(calls.shift()!.signal?.aborted).toBe(true);
  expect(discarded.splice(0)).toEqual([stuck.stagingId]);

  // One still waiting its turn never reached the server: there is nothing to drop.
  const files = [source(), source(), source()];
  for (const each of files) uploads.preuploadAttachment(each, blob(), "owner");
  await tick();
  uploads.discardAttachmentUploads([files[2]!.stagingId]);
  expect(discarded).toEqual([]);
  await settle();
  await tick();
  expect(calls).toHaveLength(0);
});

test("an upload is named after its staged file, so a later try or run continues it", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  // Newly attached: the server cannot hold any of it, so there is nothing to ask.
  expect(calls[0]).toMatchObject({ uploadId: file.stagingId, resume: false });
  calls.shift()!.reject(refused());
  await tick();
  // Started by a send (after a restart, or to replace a failed one): ask what the server holds.
  const restored = source();
  const sending = uploads.uploadStagedAttachment("send-named", restored, fresh, "owner");
  await tick();
  expect(calls[0]).toMatchObject({ uploadId: restored.stagingId, resume: true });
  calls.shift()!.resolve(asset("n"));
  await sending;
  // A staging ID that is not a UUID cannot name an upload; it gets one of its own.
  const legacy = { ...source(), stagingId: "stage-legacy-1" };
  const other = uploads.uploadStagedAttachment("send-legacy", legacy, fresh, "owner");
  await tick();
  expect(calls[0]!.uploadId).toMatch(UUID);
  expect(calls[0]!.resume).toBe(false);
  calls.shift()!.resolve(asset("l"));
  await other;
});

test("an upload that is retrying is kept and shown, and sends wait on it", async () => {
  const recovered: number[] = [];
  uploads.setAttachmentUploadRecoveryListener(() => recovered.push(recovered.length));
  try {
    const file = source(1_000);
    uploads.preuploadAttachment(file, blob(), "owner");
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "waiting", percent: 0 });
    await tick();
    const call = calls[0]!;
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "uploading", percent: 0 });
    call.progress?.(256, 1_000, true);
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "uploading", percent: 25 });
    // The chip's view only changes when what it shows does.
    const view = uploads.attachmentUploadView(file.stagingId);
    call.progress?.(259, 1_000, true);
    expect(uploads.attachmentUploadView(file.stagingId)).toBe(view);
    call.retrying?.(true);
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "retrying", percent: 25 });
    expect(recovered).toEqual([]);
    // Sending now neither fails nor starts a second upload.
    const sending = uploads.uploadStagedAttachment("send-retrying", file, fresh, "owner");
    await tick();
    expect(calls).toHaveLength(1);
    call.retrying?.(false);
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "uploading", percent: 25 });
    expect(recovered).toEqual([0]);
    // Every byte handed over is still not the server's reply.
    call.progress?.(999, 1_000, true);
    expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "uploading", percent: 99 });
    call.progress?.(1_000, 1_000, true);
    expect(uploads.attachmentUploadView(file.stagingId)?.percent).toBe(99);
    calls.shift()!.resolve(asset("r"));
    expect(await sending).toEqual(asset("r"));
    // Done: nothing on the chip, and the send that waited is told.
    expect(uploads.attachmentUploadView(file.stagingId)).toBeUndefined();
    expect(recovered).toEqual([0, 1]);

    // A file the server refused says so.
    const bad = source();
    uploads.preuploadAttachment(bad, blob(), "owner");
    await tick();
    calls.shift()!.reject(refused());
    await tick();
    expect(uploads.attachmentUploadView(bad.stagingId)).toEqual({ state: "failed", percent: 0 });
  } finally {
    uploads.setAttachmentUploadRecoveryListener(undefined);
  }
});

test("a listener that throws does not fail the upload", async () => {
  uploads.setAttachmentUploadRecoveryListener(() => { throw new Error("listener"); });
  try {
    const file = source();
    const sending = uploads.uploadStagedAttachment("send-listener", file, fresh, "owner");
    await tick();
    calls.shift()!.resolve(asset("t"));
    expect(await sending).toEqual(asset("t"));
  } finally {
    uploads.setAttachmentUploadRecoveryListener(undefined);
  }
});

test("refused, stale and other-account uploads are sent again", async () => {
  const failed = source();
  uploads.preuploadAttachment(failed, blob(), "owner");
  await tick();
  calls.shift()!.reject(refused());
  await tick();
  const retried = uploads.uploadStagedAttachment("send-c", failed, fresh, "owner");
  await tick();
  expect(calls).toHaveLength(1);
  calls.shift()!.resolve(asset("c"));
  expect(await retried).toEqual(asset("c"));

  const other = source();
  uploads.preuploadAttachment(other, blob(), "previous-account");
  await tick();
  const previous = calls.shift()!;
  previous.resolve(asset("old"));
  await tick();
  const replaced = uploads.uploadStagedAttachment("send-d", other, fresh, "owner");
  await tick();
  expect(calls).toHaveLength(1);
  calls.shift()!.resolve(asset("d"));
  expect(await replaced).toEqual(asset("d"));

  const stale = source();
  uploads.preuploadAttachment(stale, blob(), "owner");
  await tick();
  calls.shift()!.resolve(asset("stale"));
  await tick();
  const realNow = Date.now;
  Date.now = () => realNow() + uploads.PREUPLOAD_REUSE_MS + 1;
  try {
    const renewed = uploads.uploadStagedAttachment("send-e", stale, fresh, "owner");
    await tick();
    expect(calls).toHaveLength(1);
    // The server is asked: it returns the asset if it still has it, or takes the file again.
    expect(calls[0]).toMatchObject({ uploadId: stale.stagingId, resume: true });
    calls.shift()!.resolve(asset("e"));
    expect(await renewed).toEqual(asset("e"));
  } finally {
    Date.now = realNow;
  }
  // Replacing an upload is not dropping its file.
  expect(discarded).toEqual([]);
});

test("attach-time uploads run two at a time", async () => {
  const files = [source(), source(), source()];
  for (const file of files) uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  expect(calls.map(({ name }) => name)).toEqual([files[0]!.fileName, files[1]!.fileName]);
  calls.shift()!.resolve(asset("1"));
  await tick();
  await tick();
  expect(calls.map(({ name }) => name)).toEqual([files[1]!.fileName, files[2]!.fileName]);
  await settle();
});

test("an upload started just as another finishes still waits its turn", async () => {
  // Start the new upload at every point in the hand-over to the next waiting upload.
  for (let yields = 0; yields < 12; yields++) {
    const files = [source(), source(), source()];
    for (const file of files) uploads.preuploadAttachment(file, blob(), "owner");
    await tick();
    calls.shift()!.resolve(asset(`hand-over-${yields}`));
    for (let i = 0; i < yields; i++) await Promise.resolve();
    uploads.preuploadAttachment(source(), blob(), "owner");
    await tick();
    await tick();
    expect(calls).toHaveLength(2);
    await settle();
    await tick();
    await settle();
  }
});

test("a send's file does not wait its turn behind the uploads of other drafts", async () => {
  const drafts = [source(), source()];
  for (const file of drafts) uploads.preuploadAttachment(file, blob(), "owner");
  const mine = source();
  const later = source();
  uploads.preuploadAttachment(mine, blob(), "owner");
  uploads.preuploadAttachment(later, blob(), "owner");
  await tick();
  expect(calls.map(({ name }) => name)).toEqual(drafts.map(({ fileName }) => fileName));
  const sending = uploads.uploadStagedAttachment("send-promoted", mine, fresh, "owner");
  await tick();
  expect(calls.map(({ name }) => name)).toEqual([...drafts.map(({ fileName }) => fileName), mine.fileName]);
  calls[2]!.resolve(asset("m"));
  expect(await sending).toEqual(asset("m"));
  // It ran outside the two slots, so finishing it does not let a third draft upload start.
  await tick();
  expect(calls.map(({ name }) => name)).toEqual([...drafts.map(({ fileName }) => fileName), mine.fileName]);
  // The slots themselves still hand over in turn.
  calls[0]!.resolve(asset("d"));
  await tick();
  await tick();
  expect(calls.at(-1)!.name).toBe(later.fileName);
  calls.splice(0, 1);
  await settle();
  await tick();
  await settle();
});

test("a send attempt that ends stops waiting, and its upload carries on for the next attempt", async () => {
  const file = source(1_000);
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  const call = calls[0]!;
  const moved: number[] = [];
  const attempt = new AbortController();
  const first = uploads.uploadStagedAttachment("send-attempts", file, fresh, "owner", {
    signal: attempt.signal,
    onProgress: () => moved.push(moved.length),
  });
  // Only bytes the upload had not sent before count as progress for the send.
  call.progress?.(100, 1_000, true);
  call.progress?.(100, 1_000, false);
  call.progress?.(200, 1_000, true);
  expect(moved).toEqual([0, 1]);
  attempt.abort(new Error("attempt over"));
  await expect(first).rejects.toThrow("attempt over");
  // Nothing was cancelled, and the ended attempt hears no more.
  expect(call.signal?.aborted).toBe(false);
  expect(uploads.attachmentUploadView(file.stagingId)).toEqual({ state: "uploading", percent: 20 });
  call.progress?.(300, 1_000, true);
  expect(moved).toEqual([0, 1]);
  // The next attempt waits on the same upload.
  const second = uploads.uploadStagedAttachment("send-attempts", file, fresh, "owner", { signal: new AbortController().signal });
  await tick();
  expect(calls).toHaveLength(1);
  calls.shift()!.resolve(asset("s"));
  expect(await second).toEqual(asset("s"));

  // With no attempt waiting, a deleted message's upload can be cancelled.
  const doomed = source();
  uploads.preuploadAttachment(doomed, blob(), "owner");
  await tick();
  const ended = new AbortController();
  const waiting = uploads.uploadStagedAttachment("send-doomed", doomed, fresh, "owner", { signal: ended.signal });
  ended.abort(new Error("attempt over"));
  await expect(waiting).rejects.toThrow("attempt over");
  uploads.discardAttachmentUploads([doomed.stagingId]);
  expect(calls.shift()!.signal?.aborted).toBe(true);
  expect(discarded.splice(0)).toEqual([doomed.stagingId]);
  // An attempt that is already over never waits at all.
  const late = source();
  const over = new AbortController();
  over.abort(new Error("already over"));
  await expect(uploads.uploadStagedAttachment("send-late", late, fresh, "owner", { signal: over.signal })).rejects.toThrow("already over");
  await settle();
});

test("fraction weighs files by size and prunes finished sends", async () => {
  const small = source(100), large = source(300);
  uploads.trackSendUploads("send-f", [small, large]);
  const committed = Promise.all([
    uploads.uploadStagedAttachment("send-f", small, fresh, "owner"),
    uploads.uploadStagedAttachment("send-f", large, fresh, "owner"),
  ]);
  await tick();
  calls[0]!.resolve(asset("small"));
  calls[1]!.progress?.(150, 300, true);
  await tick();
  const record = { nonce: "send-f", payload: { content: "", attachments: [] } };
  expect(uploads.sendUploadFraction(record)).toBe(0.62);
  // Every byte handed off is not yet uploaded: the bar holds short of full until the reply.
  calls[1]!.progress?.(300, 300, true);
  await tick();
  expect(uploads.sendUploadFraction(record)).toBe(0.99);
  calls[1]!.resolve(asset("large"));
  calls.splice(0);
  await committed;
  expect(uploads.sendUploadFraction(record)).toBe(1);
  uploads.pruneSendUploads(new Set());
  expect(uploads.sendUploadFraction(record)).toBeUndefined();
});

test("a voice note's recording is uploaded as one, from attach time or at send", async () => {
  const recording = { ...source(), fileName: "voice-note.weba", mimeType: "audio/webm", voiceNote: true };
  uploads.preuploadAttachment(recording, blob(), "owner");
  await tick();
  expect(calls.at(-1)).toMatchObject({ name: "voice-note.weba", voiceNote: true });
  await settle();
  // A failed attach-time upload is replaced at send, still flagged.
  const sending = uploads.uploadStagedAttachment("send-voice", recording, fresh, "owner");
  await tick();
  expect(calls.at(-1)).toMatchObject({ name: "voice-note.weba", voiceNote: true });
  calls.shift()!.resolve(asset("v"));
  expect(await sending).toEqual(asset("v"));
  const photo = source();
  uploads.preuploadAttachment(photo, blob(), "owner");
  await tick();
  expect(calls.at(-1)?.voiceNote).toBeUndefined();
  await settle();
});

test("offline, an attached file is not started until the connection returns", async () => {
  (globalThis as { window?: unknown }).window ??= globalThis;
  let online = false;
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  try {
    const kept = source();
    const removed = source();
    const dropped = discarded.length;
    uploads.preuploadAttachment(kept, blob(), "owner");
    uploads.preuploadAttachment(removed, blob(), "owner");
    await tick();
    expect(calls).toHaveLength(0);
    expect(uploads.attachmentUploadView(kept.stagingId)).toMatchObject({ state: "retrying" });
    // Nothing can reach the server, so it is not asked to drop anything.
    uploads.discardAttachmentUploads([removed.stagingId]);
    expect(discarded).toHaveLength(dropped);
    online = true;
    dispatchEvent(new Event("online"));
    await tick();
    await tick();
    expect(calls.map((call) => call.name)).toEqual([kept.fileName]);
    expect(uploads.attachmentUploadView(kept.stagingId)).toMatchObject({ state: "uploading" });
  } finally {
    delete (navigator as { onLine?: boolean }).onLine;
    await settle();
  }
});
