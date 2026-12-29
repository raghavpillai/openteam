import type { AssetRef } from "@openteam/contracts";
import { ASSET_UPLOAD_ID } from "@openteam/contracts/media-input";
import { VOICE_NOTE_UPLOAD_HEADER } from "@openteam/contracts/transcription";
import { OpenTeamClientError } from "@openteam/client-core";
import { expireAuthToken, getAuthToken } from "../client/auth";
import { API_BASE } from "../client/http";
import { recordPerformance } from "./performance";

export interface AssetUploadOptions {
  signal?: AbortSignal;
  /** Bytes of the body handed to the network so far, out of `total`. */
  onProgress?: (sent: number, total: number) => void;
  /** A voice note's recording: the server starts transcribing it as soon as it lands. */
  voiceNote?: boolean;
}

export interface AttachmentUploadOptions extends Omit<AssetUploadOptions, "onProgress"> {
  /**
   * Bytes the server holds plus those of the request in flight, out of `total`; `total` only
   * once the file is stored. `advanced` is false for bytes that were sent before and are
   * being sent again after a failure.
   */
  onProgress?: (sent: number, total: number, advanced: boolean) => void;
  /** Names the upload on a server with resumable uploads, so a retry or a later run continues it. */
  uploadId?: string;
  /** The server may already hold part of this upload: ask before sending. */
  resume?: boolean;
  /** Told when the upload starts waiting to try again, and when bytes move again. */
  onRetrying?: (retrying: boolean) => void;
}

const KIB = 1024;
const MIB = 1024 * KIB;

/** Timings and sizes of the resumable uploader. Tests shorten the waits. */
export const UPLOAD_TUNING = {
  /** Waits between attempts; the last repeats. Progress starts over at the first. */
  backoffMs: [1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
  /** How often the server may say it cannot store a whole file before the upload gives up. */
  storeFailureLimit: 6,
  /** A request with no byte moving for this long is abandoned and retried. */
  idleMs: 30_000,
  /** A chunk should take about this long: short enough to lose little, long enough to be efficient. */
  chunkMs: { min: 2_000, target: 4_000, max: 6_000 },
  firstChunkBytes: 64 * KIB,
  minChunkBytes: 16 * KIB,
  maxChunkBytes: 2 * MIB,
  /** Files this large may use bigger chunks once the link has shown it is fast. */
  largeFileBytes: 32 * MIB,
  largeFileMaxChunkBytes: 8 * MIB,
  /** Files up to this size are hashed so the server can verify what it stored. */
  maxDigestBytes: 32 * MIB,
};

let resumable = false;
/** What the last upload learned about the link: the chunk size the next one starts at. */
export const uploadLink = { chunkBytes: 0 };

/** Whether the server takes resumable uploads (`capabilities.resumableUploads`). */
export const setResumableUploads = (supported: boolean): void => {
  resumable = supported;
};

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("The upload was cancelled.", "AbortError");

const unreachable = () => new OpenTeamClientError("OpenTeam server is unreachable", "offline");

interface Reply {
  status: number;
  /** The parsed JSON body; null when it is not JSON. */
  body: (Record<string, unknown> & { error?: { code?: string; message?: string } }) | null;
}

interface RequestOptions {
  signal?: AbortSignal;
  token: string | null;
  headers?: Record<string, string>;
  body?: Blob;
  onProgress?: (loaded: number, total: number | null) => void;
  /** Abandon the request, as unreachable, when nothing has moved for this long. */
  idleMs?: number;
  onSettled?: (status: number, failed: boolean) => void;
}

/**
 * fetch reports no request-body progress, so uploads use XMLHttpRequest with the
 * transport's auth and error semantics.
 */
const send = (
  method: string,
  path: string,
  { signal, token, headers, body, onProgress, idleMs, onSettled }: RequestOptions
): Promise<Reply> =>
  new Promise<Reply>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const request = new XMLHttpRequest();
    request.open(method, `${API_BASE}${path}`);
    for (const [name, value] of Object.entries(headers ?? {})) request.setRequestHeader(name, value);
    request.setRequestHeader("accept", "application/json");
    if (token) request.setRequestHeader("authorization", `Bearer ${token}`);
    let idle: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const watch = () => {
      if (idleMs === undefined) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        stalled = true;
        request.abort();
      }, idleMs);
    };
    const onAbort = () => request.abort();
    const cleanup = () => {
      clearTimeout(idle);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.upload.onprogress = (event) => {
      watch();
      onProgress?.(event.loaded, event.lengthComputable ? event.total : null);
    };
    request.onerror = () => {
      cleanup();
      onSettled?.(0, true);
      reject(unreachable());
    };
    request.ontimeout = request.onerror;
    request.onabort = () => {
      cleanup();
      if (stalled) {
        onSettled?.(0, true);
        reject(unreachable());
      } else {
        reject(signal ? abortError(signal) : new OpenTeamClientError("Upload cancelled", "offline"));
      }
    };
    request.onload = () => {
      cleanup();
      const status = request.status;
      onSettled?.(status, status < 200 || status >= 300);
      if (status === 401) expireAuthToken(token);
      let parsed: Reply["body"] = null;
      try {
        parsed = request.responseText ? JSON.parse(request.responseText) : {};
      } catch {
        // Reported below with the status.
      }
      resolve({ status, body: parsed });
    };
    watch();
    request.send(body ?? null);
  });

/** The server found the bytes it holds damaged, and threw them away. */
const corrupt = ({ status, body }: Reply): boolean => status === 422 && body?.error?.code === "upload_corrupt";

/** The reply's JSON, or the error the JSON transport would throw for it. */
const accepted = ({ status, body }: Reply): Record<string, unknown> => {
  const ok = status >= 200 && status < 300;
  if (!body) {
    throw ok
      ? new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response")
      : new OpenTeamClientError(`Request failed (${status})`, undefined, status);
  }
  if (!ok) {
    throw new OpenTeamClientError(
      body.error?.message ?? `Request failed (${status})`,
      body.error?.code,
      status
    );
  }
  return body;
};

const assetHeaders = (fileName: string, mimeType: string, file: Blob, voiceNote?: boolean) => ({
  "content-type": mimeType || file.type || "application/octet-stream",
  "x-file-name": encodeURIComponent(fileName),
  ...(voiceNote ? { [VOICE_NOTE_UPLOAD_HEADER]: "1" } : {}),
});

/** One POST /api/v0/assets of the whole file, with upload progress. */
export const uploadAssetWithProgress = async (
  file: Blob,
  fileName: string,
  mimeType: string,
  { signal, onProgress, voiceNote }: AssetUploadOptions = {}
): Promise<AssetRef> => {
  const startedAt = performance.now();
  const reply = await send("POST", "/api/v0/assets", {
    signal,
    token: getAuthToken()?.trim() || null,
    headers: assetHeaders(fileName, mimeType, file, voiceNote),
    body: file,
    onProgress: (loaded, total) => onProgress?.(loaded, total ?? file.size),
    onSettled: (status, failed) =>
      recordPerformance("api.ttfb", performance.now() - startedAt, {
        path: "/api/v0/assets",
        status,
        bytes: file.size,
        serverTiming: "",
        failed,
      }),
  });
  const asset = accepted(reply) as unknown as AssetRef;
  onProgress?.(file.size, file.size);
  return asset;
};

/** Worth another try: the network, a timeout, or a server that is busy or briefly broken. */
const transient = (cause: unknown): boolean => {
  if (!(cause instanceof OpenTeamClientError)) return false;
  const { code, status } = cause;
  return (
    code === "offline" ||
    code === "invalid_response" ||
    code === "upload_interrupted" ||
    status === 408 ||
    // A conflict is about the upload's place and passes; a damaged store does not.
    (status === 409 && code !== "asset_corrupt") ||
    status === 429 ||
    status >= 500
  );
};

/** Resolves after `ms`, or sooner when the connection comes back. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("online", wake);
      signal?.removeEventListener("abort", aborted);
    };
    const wake = () => {
      cleanup();
      resolve();
    };
    const aborted = () => {
      cleanup();
      reject(abortError(signal!));
    };
    const timer = setTimeout(wake, ms);
    window.addEventListener("online", wake);
    signal?.addEventListener("abort", aborted, { once: true });
  });

const sha256Hex = async (file: Blob): Promise<string | undefined> => {
  if (file.size > UPLOAD_TUNING.maxDigestBytes || !globalThis.crypto?.subtle) return undefined;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
};

const uploadPath = (id: string) => `/api/v0/asset-uploads/${id}`;

/** Where the server says an upload stands, from a 2xx or 409 reply. */
const heldOffset = (body: Record<string, unknown> | null, total: number): number | null => {
  const offset = body?.offset;
  return typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 && offset <= total
    ? offset
    : null;
};

const finishedAsset = (body: Record<string, unknown>): AssetRef | null => {
  const asset = body.asset as AssetRef | undefined;
  return asset && typeof asset.assetId === "string" ? asset : null;
};

/**
 * Uploads an attachment and keeps at it until it is stored, the server refuses it, or
 * `signal` says it is no longer wanted. On a server with resumable uploads the file goes
 * in chunks sized to the link (see `ASSET_UPLOAD_ID` in contracts for the protocol), and a
 * dropped connection continues from what the server holds; otherwise each try is one POST.
 */
export const uploadAttachment = async (
  file: Blob,
  fileName: string,
  mimeType: string,
  { signal, onProgress, voiceNote, uploadId, resume, onRetrying }: AttachmentUploadOptions = {}
): Promise<AssetRef> => {
  const tuning = UPLOAD_TUNING;
  const total = file.size;
  const token = getAuthToken()?.trim() || null;
  const headers = assetHeaders(fileName, mimeType, file, voiceNote);
  const startedAt = performance.now();
  // Decided again for every try: the server's capabilities may arrive after the upload starts.
  let wholeFileOnly = total === 0 || uploadId === undefined || !ASSET_UPLOAD_ID.test(uploadId);
  let chunked = false;
  // Bytes the server has acknowledged. Nothing short of the final reply reports the file whole.
  let held = 0;
  let probe = resume === true;
  let failures = 0;
  let conflicts = 0;
  let corruptions = 0;
  let unstored = 0;
  let retrying = false;
  let digest: Promise<string | undefined> | undefined;
  const maxChunk =
    total >= tuning.largeFileBytes ? tuning.largeFileMaxChunkBytes : tuning.maxChunkBytes;
  const clampChunk = (bytes: number) =>
    Math.min(maxChunk, Math.max(tuning.minChunkBytes, Math.floor(bytes)));
  let chunk = clampChunk(uploadLink.chunkBytes || tuning.firstChunkBytes);
  // The furthest the upload has got. Sending the same bytes again is not progress.
  let peak = 0;
  const report = (sent: number) => {
    const advanced = sent > peak;
    if (advanced) peak = sent;
    onProgress?.(Math.min(sent, Math.max(0, total - 1)), total, advanced);
  };
  const resumed = () => {
    if (!retrying) return;
    retrying = false;
    onRetrying?.(false);
  };
  /** The server holds more than before: the next failure starts the waits over. */
  const moving = () => {
    failures = 0;
    conflicts = 0;
    resumed();
  };
  const request = (method: string, query = "", body?: Blob, inFlight?: (loaded: number) => void) =>
    send(method, `${uploadPath(uploadId!)}${query}`, {
      signal,
      token,
      idleMs: tuning.idleMs,
      ...(body ? { headers, body } : voiceNote ? { headers: { [VOICE_NOTE_UPLOAD_HEADER]: "1" } } : {}),
      ...(inFlight ? { onProgress: (loaded) => inFlight(loaded) } : {}),
    });

  /** One pass over the file; returns the asset or throws what stopped it. */
  const attempt = async (): Promise<AssetRef> => {
    chunked = resumable && !wholeFileOnly;
    if (!chunked) {
      // Each try sends the whole file, so its bytes are all newly on their way.
      peak = 0;
      return uploadAssetWithProgress(file, fileName, mimeType, {
        signal,
        voiceNote,
        onProgress: (sent) => {
          // A whole-file POST has no acknowledgements; bytes leaving in bulk show it is moving.
          if (sent >= Math.min(total, 512 * KIB)) resumed();
          report(sent);
        },
      });
    }
    digest ??= sha256Hex(file);
    const sha256 = await digest;
    for (;;) {
      signal?.throwIfAborted();
      if (probe) {
        const reply = await request("GET");
        if (reply.status === 404 || reply.status === 405) {
          wholeFileOnly = true;
          return attempt();
        }
        if (corrupt(reply) && (corruptions += 1) <= 2) {
          // Asking is what found the damage (the reply to the last chunk was lost): start over.
          held = 0;
          probe = false;
          report(0);
          continue;
        }
        const body = accepted(reply);
        const asset = finishedAsset(body);
        if (asset) return asset;
        const offset = heldOffset(body, total);
        if (offset === null) {
          throw new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response");
        }
        if (offset > held) moving();
        held = offset;
        probe = false;
        report(held);
      }
      const from = held;
      const size = Math.min(chunk, total - from);
      const sentAt = performance.now();
      const query = `?offset=${from}&length=${total}${sha256 ? `&sha256=${sha256}` : ""}`;
      const reply = await request("POST", query, file.slice(from, from + size), (loaded) =>
        report(from + Math.min(loaded, size))
      );
      const { status } = reply;
      if (status === 404 || status === 405) {
        // The server stopped taking resumable uploads; send the file the old way.
        wholeFileOnly = true;
        return attempt();
      }
      if (status === 409) {
        const offset = heldOffset(reply.body, total);
        // Told where to continue. Anything else (another request took over) asks first.
        if (offset === null || (conflicts += 1) > 2) accepted(reply);
        held = offset!;
        report(held);
        continue;
      }
      if (corrupt(reply) && (corruptions += 1) <= 2) {
        // The server threw the damaged bytes away: send the file again from the start.
        held = 0;
        report(0);
        continue;
      }
      const body = accepted(reply);
      const asset = finishedAsset(body);
      if (asset) return asset;
      const offset = heldOffset(body, total);
      if (offset === null || offset <= from || offset >= total) {
        // No progress, or every byte held without the asset: ask where the upload stands.
        throw new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response");
      }
      held = offset;
      moving();
      report(held);
      if (size === chunk) {
        const elapsed = Math.max(1, performance.now() - sentAt);
        if (elapsed < tuning.chunkMs.min || elapsed > tuning.chunkMs.max) {
          // Aim for the target time, growing at most fourfold a step: a tiny chunk's time
          // is mostly latency and says little about the link.
          chunk = clampChunk(Math.min(chunk * 4, (chunk * tuning.chunkMs.target) / elapsed));
          uploadLink.chunkBytes = Math.min(chunk, tuning.maxChunkBytes);
        }
      }
    }
  };

  for (;;) {
    signal?.throwIfAborted();
    // Another account signed in: its credentials must not finish this account's upload.
    if ((getAuthToken()?.trim() || null) !== token) {
      throw new OpenTeamClientError("Sign-in changed during the upload", "offline");
    }
    try {
      if (navigator.onLine === false) throw unreachable();
      const asset = await attempt();
      if (chunked) {
        recordPerformance("api.ttfb", performance.now() - startedAt, {
          path: "/api/v0/asset-uploads",
          status: 201,
          bytes: total,
          serverTiming: "",
          failed: false,
        });
      }
      resumed();
      onProgress?.(total, total, true);
      return asset;
    } catch (cause) {
      if (signal?.aborted) throw abortError(signal);
      if (!transient(cause)) throw cause;
      // The server has every byte and cannot keep the file. Asking for ever would never show
      // that to anyone.
      if (
        cause instanceof OpenTeamClientError &&
        cause.code === "upload_store_failed" &&
        (unstored += 1) >= tuning.storeFailureLimit
      ) {
        throw cause;
      }
      // After any failed request the server is asked what it holds; it keeps partial chunks.
      probe = true;
      chunk = clampChunk(chunk / 2);
      uploadLink.chunkBytes = chunk;
      if (!retrying) {
        retrying = true;
        onRetrying?.(true);
      }
      const waits = tuning.backoffMs;
      await pause(waits[Math.min(failures, waits.length - 1)]!, signal);
      failures += 1;
      // Offline, there is nothing to try until the connection returns.
      while (navigator.onLine === false) await pause(tuning.backoffMs.at(-1)!, signal);
    }
  }
};

/** Best-effort: tells the server to drop an upload nobody wants any more. */
export const discardAttachmentUpload = (uploadId: string): void => {
  if (!resumable || !ASSET_UPLOAD_ID.test(uploadId)) return;
  const token = getAuthToken()?.trim() || null;
  void fetch(`${API_BASE}${uploadPath(uploadId)}`, {
    method: "DELETE",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    keepalive: true,
  }).catch(() => undefined);
};
