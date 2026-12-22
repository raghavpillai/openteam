import { useCallback, useSyncExternalStore } from "react";
import type { AssetRef } from "@openteam/contracts";
import { MAX_PARALLEL_UPLOADS } from "@openteam/client-core";
import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";
import { api } from "../client/openteam-api";

/**
 * Attachment bytes start uploading when they are attached, so by the time the
 * message is sent most of the wait has already passed. A send reuses that upload.
 * The server prunes assets no message references after 24 hours, so an upload
 * older than half that is sent again rather than trusted.
 */
export const PREUPLOAD_REUSE_MS = 12 * 60 * 60_000;

type UploadState = "waiting" | "uploading" | "done" | "failed";

interface Upload {
  /** Account scope and credential generation that started the upload. */
  owner: string;
  state: UploadState;
  sent: number;
  total: number;
  settledAtMs: number | null;
  promise: Promise<AssetRef>;
  controller: AbortController;
  /** Sends currently waiting on this upload; discarding must not cancel it under them. */
  waiters: number;
}

export interface AttachmentUploadSource {
  stagingId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  /** A voice note's recording, uploaded so the server can transcribe it right away. */
  voiceNote?: boolean;
}

const uploads = new Map<string, Upload>();
/** Each send's attachments and those finished for it, so its bar stays full after commit. */
const sends = new Map<string, { items: { stagingId: string; byteSize: number }[]; done: Set<string> }>();
const listeners = new Set<() => void>();
let notifyScheduled = false;
let active = 0;
const slots: Array<() => void> = [];

const notify = () => {
  if (notifyScheduled) return;
  notifyScheduled = true;
  // Progress events arrive many times a second; repaint at most once per task.
  queueMicrotask(() => {
    notifyScheduled = false;
    for (const listener of listeners) listener();
  });
};

const acquire = async (signal: AbortSignal) => {
  // A finished upload hands its slot straight to the next waiter, so a new upload started in
  // between can't slip past the limit.
  if (active >= MAX_PARALLEL_UPLOADS) await new Promise<void>((resolve) => slots.push(resolve));
  else active += 1;
  if (signal.aborted) {
    release();
    throw signal.reason;
  }
};

const release = () => {
  const next = slots.shift();
  if (next) next();
  else active -= 1;
};

const begin = (
  source: AttachmentUploadSource,
  file: () => Promise<Blob>,
  owner: string,
  limited: boolean
): Upload => {
  const controller = new AbortController();
  const upload: Omit<Upload, "promise"> = {
    owner,
    state: "waiting",
    sent: 0,
    total: Math.max(1, source.byteSize),
    settledAtMs: null,
    controller,
    waiters: 0,
  };
  const promise = (async () => {
    if (limited) await acquire(controller.signal);
    try {
      const blob = await file();
      controller.signal.throwIfAborted();
      upload.state = "uploading";
      notify();
      return await api.uploadAssetWithProgress(blob, source.fileName, source.mimeType, {
        signal: controller.signal,
        ...(source.voiceNote ? { voiceNote: true } : {}),
        onProgress: (sent, total) => {
          upload.sent = sent;
          upload.total = Math.max(1, total);
          notify();
        },
      });
    } finally {
      if (limited) release();
    }
  })().then(
    (asset) => {
      upload.state = "done";
      upload.sent = upload.total;
      upload.settledAtMs = Date.now();
      notify();
      return asset;
    },
    (cause: unknown) => {
      upload.state = "failed";
      upload.settledAtMs = Date.now();
      notify();
      throw cause;
    }
  );
  // A background upload nobody awaits must not surface as an unhandled rejection.
  promise.catch(() => undefined);
  const started = Object.assign(upload, { promise });
  uploads.set(source.stagingId, started);
  notify();
  return started;
};

const reusable = (upload: Upload | undefined, owner: string, now: number): upload is Upload =>
  upload !== undefined &&
  upload.owner === owner &&
  upload.state !== "failed" &&
  (upload.settledAtMs === null || now - upload.settledAtMs < PREUPLOAD_REUSE_MS);

const drop = (stagingId: string) => {
  const upload = uploads.get(stagingId);
  if (!upload || upload.waiters > 0) return;
  uploads.delete(stagingId);
  if (upload.state === "waiting" || upload.state === "uploading") upload.controller.abort();
  notify();
};

/** Starts uploading a newly attached file in the background. */
export const preuploadAttachment = (source: AttachmentUploadSource, file: Blob, owner: string) => {
  if (reusable(uploads.get(source.stagingId), owner, Date.now())) return;
  drop(source.stagingId);
  begin(source, async () => file, owner, true);
};

/**
 * The asset for a staged file at send time: a finished or running upload from when it
 * was attached, or a new one. A failed, stale or other-account upload is replaced.
 */
export const uploadStagedAttachment = async (
  nonce: string,
  source: AttachmentUploadSource,
  file: () => Promise<Blob>,
  owner: string
): Promise<AssetRef> => {
  let upload = uploads.get(source.stagingId);
  if (!reusable(upload, owner, Date.now())) {
    drop(source.stagingId);
    upload = begin(source, file, owner, false);
  }
  upload.waiters += 1;
  try {
    const asset = await upload.promise;
    sends.get(nonce)?.done.add(source.stagingId);
    notify();
    return asset;
  } finally {
    upload.waiters -= 1;
  }
};

/** Forget uploads whose staged files were removed from the composer or sent. */
export const discardAttachmentUploads = (stagingIds: readonly string[]) => {
  for (const id of stagingIds) drop(id);
};

/** Records which staged files a send is uploading, for its progress bar. */
export const trackSendUploads = (
  nonce: string,
  staged: readonly Pick<AttachmentUploadSource, "stagingId" | "byteSize">[]
) => {
  if (staged.length === 0) return;
  const done = sends.get(nonce)?.done ?? new Set<string>();
  sends.set(nonce, {
    items: staged.map(({ stagingId, byteSize }) => ({ stagingId, byteSize })),
    done,
  });
  notify();
};

/** Drop progress for sends the delivery journal no longer holds. */
export const pruneSendUploads = (liveNonces: ReadonlySet<string>) => {
  let changed = false;
  for (const nonce of sends.keys()) {
    if (!liveNonces.has(nonce)) {
      sends.delete(nonce);
      changed = true;
    }
  }
  if (changed) notify();
};

/**
 * Share of a send's attachment bytes on the server, in hundredths, or undefined when
 * the send has no attachments to upload.
 */
export const sendUploadFraction = (
  record: Pick<DurableSendRecord, "nonce" | "payload">
): number | undefined => {
  const tracked = sends.get(record.nonce);
  const items = tracked?.items ?? record.payload.stagedAttachments ?? [];
  if (items.length === 0) return undefined;
  let total = 0;
  let sent = 0;
  for (const { stagingId, byteSize } of items) {
    const size = Math.max(1, byteSize);
    total += size;
    const upload = uploads.get(stagingId);
    if (tracked?.done.has(stagingId) || upload?.state === "done") sent += size;
    // Progress counts bytes handed to the OS, which buffers a small file whole on a slow
    // link; only the server's reply makes a file done, so the bar can't fill (or, for a
    // voice note, read "Transcribing…") while the bytes are still in flight.
    else if (upload) sent += size * Math.min(0.99, upload.sent / upload.total);
  }
  return Math.floor((sent / total) * 100) / 100;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useSendUploadFraction = (
  record: Pick<DurableSendRecord, "nonce" | "payload"> | null
): number | undefined => {
  const snapshot = useCallback(() => (record ? sendUploadFraction(record) : undefined), [record]);
  return useSyncExternalStore(record ? subscribe : noopSubscribe, snapshot, snapshot);
};

const noopSubscribe = () => () => undefined;
