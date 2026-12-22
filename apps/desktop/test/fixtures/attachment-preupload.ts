import { expect, mock, test } from "bun:test";

// Attaching starts the upload; sending reuses it. The network is a controllable fake.
type Call = {
  name: string;
  signal?: AbortSignal;
  progress?: (sent: number, total: number) => void;
  voiceNote?: boolean;
  resolve: (value: unknown) => void;
  reject: (cause: unknown) => void;
};
const calls: Call[] = [];
mock.module("../../src/renderer/client/openteam-api", () => ({ api: {
  uploadAssetWithProgress: (
    _file: Blob,
    name: string,
    _mime: string,
    options: { signal?: AbortSignal; onProgress?: (sent: number, total: number) => void; voiceNote?: boolean } = {}
  ) =>
    new Promise((resolve, reject) => {
      const call: Call = { name, signal: options.signal, progress: options.onProgress, voiceNote: options.voiceNote, resolve, reject };
      calls.push(call);
      options.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    }),
} }));
const uploads = await import("../../src/renderer/lib/attachment-uploads");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let next = 0;
const source = (byteSize = 100) => {
  next += 1;
  return { stagingId: `stage-${next}`, fileName: `File ${next}.png`, mimeType: "image/png", byteSize };
};
const asset = (id: string) => ({ assetId: id.padStart(64, "0"), fileName: "f", mimeType: "image/png", byteSize: 1, kind: "image" });
const blob = () => new Blob([new Uint8Array([1])]);
const fresh = () => Promise.resolve(blob());
const settle = async () => {
  for (const call of calls.splice(0)) call.reject(new Error("cleanup"));
  await tick();
};

test("a finished attach-time upload is reused without another request", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  expect(calls).toHaveLength(1);
  calls[0]!.progress?.(40, 100);
  await tick();
  expect(uploads.sendUploadFraction({ nonce: "send-a", payload: { content: "", attachments: [], stagedAttachments: [{ ...file, kind: "image" }] } })).toBe(0.4);
  calls.shift()!.resolve(asset("a"));
  uploads.trackSendUploads("send-a", [file]);
  expect(await uploads.uploadStagedAttachment("send-a", file, fresh, "owner")).toEqual(asset("a"));
  expect(calls).toHaveLength(0);
  // The controller discards the staged bytes after commit; the bar stays full.
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(uploads.sendUploadFraction({ nonce: "send-a", payload: { content: "", attachments: [] } })).toBe(1);
});

test("a send waits for an attach-time upload still in flight, and discard cannot cancel it", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  const committed = uploads.uploadStagedAttachment("send-b", file, fresh, "owner");
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(calls[0]!.signal?.aborted).toBe(false);
  calls.shift()!.resolve(asset("b"));
  expect(await committed).toEqual(asset("b"));
  expect(calls).toHaveLength(0);
});

test("removing an attachment cancels its upload", async () => {
  const file = source();
  uploads.preuploadAttachment(file, blob(), "owner");
  await tick();
  const call = calls.shift()!;
  uploads.discardAttachmentUploads([file.stagingId]);
  expect(call.signal?.aborted).toBe(true);
});

test("failed, stale and other-account uploads are sent again", async () => {
  const failed = source();
  uploads.preuploadAttachment(failed, blob(), "owner");
  await tick();
  calls.shift()!.reject(Object.assign(new Error("offline"), { code: "offline" }));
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
    calls.shift()!.resolve(asset("e"));
    expect(await renewed).toEqual(asset("e"));
  } finally {
    Date.now = realNow;
  }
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

test("fraction weighs files by size and prunes finished sends", async () => {
  const small = source(100), large = source(300);
  uploads.trackSendUploads("send-f", [small, large]);
  const committed = Promise.all([
    uploads.uploadStagedAttachment("send-f", small, fresh, "owner"),
    uploads.uploadStagedAttachment("send-f", large, fresh, "owner"),
  ]);
  await tick();
  calls[0]!.resolve(asset("small"));
  calls[1]!.progress?.(150, 300);
  await tick();
  const record = { nonce: "send-f", payload: { content: "", attachments: [] } };
  expect(uploads.sendUploadFraction(record)).toBe(0.62);
  // Every byte handed off is not yet uploaded: the bar holds short of full until the reply.
  calls[1]!.progress?.(300, 300);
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
