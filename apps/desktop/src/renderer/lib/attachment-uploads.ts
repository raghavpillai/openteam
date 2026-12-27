import { useCallback, useSyncExternalStore } from "react";
import type { AssetRef } from "@openteam/contracts";
import { ASSET_UPLOAD_ID } from "@openteam/contracts/media-input";
import { MAX_PARALLEL_UPLOADS } from "@openteam/client-core";
import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";
import { api } from "../client/openteam-api";

/**
 * Attachment bytes start uploading when they are attached, so by the time the
 * message is sent most of the wait has already passed. A send reuses that upload.
 * An upload keeps trying through a bad connection until its file is removed.
 * The server prunes assets no message references after 24 hours, so an upload
 * older than half that is asked for again rather than trusted.
 */
export const PREUPLOAD_REUSE_MS = 12 * 60 * 60_000;

/** "retrying": waiting for the connection, or between tries. "failed": the server refused the file. */
type UploadState = "waiting" | "uploading" | "retrying" | "done" | "failed";

/** What a staged file's chip shows while its upload is unfinished. */
export interface AttachmentUploadView {
  state: Exclude<UploadState, "done">;
  /** Whole percent of the file the server holds or is being sent, short of 100. */
  percent: number;
}

interface Upload {
  /** Account scope and credential generation that started the upload. */
  owner: string;
  /** Names the upload on the server, so it continues after a dropped connection or a restart. */
  uploadId: string;
  state: UploadState;
  sent: number;
  total: number;
  settledAtMs: number | null;
  promise: Promise<AssetRef>;
  controller: AbortController;
  /** Sends currently waiting on this upload; discarding must not cancel it under them. */
  waiters: number;
  /** Those sends, told whenever the upload gets further than it had. */
  watchers: Set<() => void>;
  /** Starts an upload that is waiting its turn. */
  skipQueue?: () => void;
  view?: AttachmentUploadView;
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
const queue: Array<() => void> = [];
let recoveryListener: (() => void) | undefined;

/** Called when a stuck upload moves again or an upload finishes: a send waiting on it can go. */
export const setAttachmentUploadRecoveryListener = (listener: (() => void) | undefined) => {
  recoveryListener = listener;
};

const onRecovered = () => {
  try {
    recoveryListener?.();
  } catch {
    // A listener's trouble is not the upload's.
  }
};

const notify = () => {
  if (notifyScheduled) return;
  notifyScheduled = true;
  // Progress events arrive many times a second; repaint at most once per task.
  queueMicrotask(() => {
    notifyScheduled = false;
    for (const listener of listeners) listener();
  });
};

/** Publishes an upload's state; its view object changes only when what a chip shows does. */
const changed = (upload: Omit<Upload, "promise">) => {
  const percent = Math.min(99, Math.floor((upload.sent / upload.total) * 100));
  if (upload.state === "done") upload.view = undefined;
  else if (upload.view?.state !== upload.state || upload.view.percent !== percent) {
    upload.view = { state: upload.state, percent };
  }
  notify();
};

/**
 * Waits for one of the parallel upload slots. Resolves false for an upload told to start
 * without one.
 */
const acquire = (upload: Pick<Upload, "skipQueue">): Promise<boolean> => {
  if (active < MAX_PARALLEL_UPLOADS) {
    active += 1;
    return Promise.resolve(true);
  }
  // A finished upload hands its slot straight to the next waiter, so a new upload started in
  // between can't slip past the limit.
  return new Promise<boolean>((resolve) => {
    const start = () => resolve(true);
    queue.push(start);
    upload.skipQueue = () => {
      const index = queue.indexOf(start);
      if (index < 0) return;
      queue.splice(index, 1);
      resolve(false);
    };
  });
};

const release = () => {
  const next = queue.shift();
  if (next) next();
  else active -= 1;
};

const online = (signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const done = () => {
      window.removeEventListener("online", done);
      signal.removeEventListener("abort", done);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    window.addEventListener("online", done);
    signal.addEventListener("abort", done);
  });

const begin = (
  source: AttachmentUploadSource,
  file: () => Promise<Blob>,
  owner: string,
  { limited, resume }: { limited: boolean; resume: boolean }
): Upload => {
  const controller = new AbortController();
  const named = ASSET_UPLOAD_ID.test(source.stagingId);
  const upload: Omit<Upload, "promise"> = {
    owner,
    uploadId: named ? source.stagingId : crypto.randomUUID(),
    state: "waiting",
    sent: 0,
    total: Math.max(1, source.byteSize),
    settledAtMs: null,
    controller,
    waiters: 0,
    watchers: new Set(),
  };
  const promise = (async () => {
    if (navigator.onLine === false) {
      // Offline, it takes no slot and reads no file until the connection is back.
      upload.state = "retrying";
      changed(upload);
      await online(controller.signal);
      upload.state = "waiting";
      changed(upload);
    }
    const slot = limited && (await acquire(upload));
    try {
      controller.signal.throwIfAborted();
      const blob = await file();
      controller.signal.throwIfAborted();
      upload.state = "uploading";
      changed(upload);
      return await api.uploadAttachment(blob, source.fileName, source.mimeType, {
        signal: controller.signal,
        uploadId: upload.uploadId,
        // Only an ID the server may have seen before is worth asking about.
        resume: resume && named,
        ...(source.voiceNote ? { voiceNote: true } : {}),
        onProgress: (sent, total, advanced) => {
          upload.sent = sent;
          upload.total = Math.max(1, total);
          if (advanced) for (const watcher of upload.watchers) watcher();
          changed(upload);
        },
        onRetrying: (retrying) => {
          upload.state = retrying ? "retrying" : "uploading";
          changed(upload);
          if (!retrying) onRecovered();
        },
      });
    } finally {
      if (slot) release();
    }
  })().then(
    (asset) => {
      upload.state = "done";
      upload.sent = upload.total;
      upload.settledAtMs = Date.now();
      changed(upload);
      onRecovered();
      return asset;
    },
    (cause: unknown) => {
      upload.state = "failed";
      upload.settledAtMs = Date.now();
      changed(upload);
      throw cause;
    }
  );
  // A background upload nobody awaits must not surface as an unhandled rejection.
  promise.catch(() => undefined);
  const started = Object.assign(upload, { promise });
  uploads.set(source.stagingId, started);
  changed(started);
  return started;
};

const reusable = (upload: Upload | undefined, owner: string, now: number): upload is Upload =>
  upload !== undefined &&
  upload.owner === owner &&
  upload.state !== "failed" &&
  (upload.settledAtMs === null || now - upload.settledAtMs < PREUPLOAD_REUSE_MS);

/** Forgets an upload; `discard` when its file is gone for good, rather than about to be sent again. */
const drop = (stagingId: string, discard: boolean) => {
  const upload = uploads.get(stagingId);
  if (!upload || upload.waiters > 0) return;
  uploads.delete(stagingId);
  const { state } = upload;
  if (state !== "done" && state !== "failed") upload.controller.abort();
  // The server can forget what it holds of an unfinished upload. A finished one is an asset
  // a message may already use.
  if (discard && state !== "done" && state !== "waiting" && navigator.onLine !== false) {
    api.discardAttachmentUpload(upload.uploadId);
  }
  notify();
};

/** Starts uploading a newly attached file in the background. */
export const preuploadAttachment = (source: AttachmentUploadSource, file: Blob, owner: string) => {
  if (reusable(uploads.get(source.stagingId), owner, Date.now())) return;
  drop(source.stagingId, false);
  begin(source, async () => file, owner, { limited: true, resume: false });
};

export interface SendUploadOptions {
  /** The send's attempt ended: stop waiting. The upload itself carries on for the next attempt. */
  signal?: AbortSignal;
  /** Called whenever the file gets further than it had. */
  onProgress?: () => void;
}

const until = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
};

/**
 * The asset for a staged file at send time: a finished or running upload from when it
 * was attached, or a new one that continues whatever the server already holds. A failed,
 * stale or other-account upload is replaced.
 */
export const uploadStagedAttachment = async (
  nonce: string,
  source: AttachmentUploadSource,
  file: () => Promise<Blob>,
  owner: string,
  { signal, onProgress }: SendUploadOptions = {}
): Promise<AssetRef> => {
  let upload = uploads.get(source.stagingId);
  if (!reusable(upload, owner, Date.now())) {
    drop(source.stagingId, false);
    upload = begin(source, file, owner, { limited: false, resume: true });
  }
  // A send does not wait its turn behind the uploads of other drafts.
  upload.skipQueue?.();
  upload.waiters += 1;
  if (onProgress) upload.watchers.add(onProgress);
  try {
    const asset = await until(upload.promise, signal);
    sends.get(nonce)?.done.add(source.stagingId);
    notify();
    return asset;
  } finally {
    upload.waiters -= 1;
    if (onProgress) upload.watchers.delete(onProgress);
  }
};

/** Forget uploads whose staged files were removed from the composer or sent. */
export const discardAttachmentUploads = (stagingIds: readonly string[]) => {
  for (const id of stagingIds) drop(id, true);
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
  let pruned = false;
  for (const nonce of sends.keys()) {
    if (!liveNonces.has(nonce)) {
      sends.delete(nonce);
      pruned = true;
    }
  }
  if (pruned) notify();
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

/** The state of a staged file's upload, for its chip in the composer; undefined once it is done. */
export const attachmentUploadView = (stagingId: string | undefined): AttachmentUploadView | undefined =>
  stagingId ? uploads.get(stagingId)?.view : undefined;

export const useAttachmentUpload = (stagingId: string | undefined): AttachmentUploadView | undefined => {
  const snapshot = useCallback(() => attachmentUploadView(stagingId), [stagingId]);
  return useSyncExternalStore(stagingId ? subscribe : noopSubscribe, snapshot, snapshot);
};

const noopSubscribe = () => () => undefined;
