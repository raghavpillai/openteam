import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readdir, readFile, rename, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ApiError, type AssetRef } from "@openteam/contracts";
import {
  ASSET_UPLOAD_ID,
  ASSET_UPLOAD_SESSION_TTL_MS,
  attachmentLimitForName,
  attachmentRejectionMessage,
} from "@openteam/contracts/media-input";
import { type AssetStore, safeFileName } from "./asset-store";

/**
 * Uploads kept at once: those in progress, and finished ones kept to answer a repeated
 * request. Only unfinished uploads can fill it; a client holds one per attached file.
 */
export const MAX_ASSET_UPLOAD_SESSIONS = 512;

/** How long a refusal to store a finished file is repeated before the store is tried again. */
const UNSTORED_ANSWER_MS = 10_000;

const SHA256 = /^[a-f0-9]{64}$/;

interface SessionRecord {
  fileName: string;
  mimeType: string;
  length: number;
  sha256?: string;
  /** Set once the file is complete and stored. */
  asset?: AssetRef;
}

export interface AssetUploadAppend {
  id: string;
  offset: number;
  length: number;
  fileName: string;
  mimeType: string;
  sha256?: string;
  body: ReadableStream<Uint8Array> | null;
  /** The request's own signal: the client went away. */
  signal?: AbortSignal;
}

export type AssetUploadResult =
  | { status: "partial"; offset: number }
  | { status: "complete"; offset: number; asset: AssetRef }
  /** The request starts past what the server holds; the client continues from `offset`. */
  | { status: "mismatch"; offset: number };

class Superseded extends Error {}

/**
 * Attachment uploads that arrive in pieces. Each upload is a file that only grows; its size
 * is the offset, so a restart or a request cut off part-way loses nothing already written.
 * A finished file goes into the content-addressed store like any other upload.
 */
export class AssetUploadSessions {
  private readonly root: string;
  /** One request at a time writes an upload; a newer request ends the one before it. */
  private readonly writers = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  /** Uploads whose every byte arrived and that the store just refused, and until when that answer stands. */
  private readonly unstored = new Map<string, { until: number; error: ApiError }>();

  constructor(
    private readonly assets: AssetStore,
    private readonly options: { ttlMs?: number; now?: () => number } = {}
  ) {
    this.root = join(assets.root, "uploads");
  }

  async append(input: AssetUploadAppend): Promise<AssetUploadResult> {
    const id = uploadId(input.id);
    let fileName: string;
    try {
      fileName = safeFileName(input.fileName);
    } catch (error) {
      drop(input.body);
      throw error;
    }
    const limit = attachmentLimitForName(fileName);
    if (!Number.isSafeInteger(input.length) || input.length <= 0) {
      drop(input.body);
      throw new ApiError(400, "invalid_upload", "Upload length must be a positive whole number");
    }
    if (input.length > limit) {
      drop(input.body);
      throw new ApiError(413, "asset_too_large", attachmentRejectionMessage(fileName, "too-large"));
    }
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > input.length) {
      drop(input.body);
      throw new ApiError(400, "invalid_upload", "Upload offset is outside the file");
    }
    const sha256 = input.sha256?.toLowerCase();
    if (sha256 !== undefined && !SHA256.test(sha256)) {
      drop(input.body);
      throw new ApiError(400, "invalid_upload", "Upload digest must be a SHA-256 hex string");
    }
    return this.exclusive(id, async (superseded) => {
      let record = await this.read(id);
      // The same ID for a different file is a new upload: nothing held can belong to it,
      // whether the earlier file was part-way or already stored.
      const known = record?.asset?.assetId ?? record?.sha256;
      if (record && (record.length !== input.length || (sha256 && known && known !== sha256))) {
        await this.remove(id);
        record = null;
      }
      if (record?.asset) {
        const stored = await this.stored(id, record);
        if (stored) {
          drop(input.body);
          return stored;
        }
        record = null;
      }
      if (!record) {
        // Bytes with no record (it was lost or unreadable) cannot be trusted to be this file's.
        await rm(this.partPath(id), { force: true });
        await this.admit();
        record = {
          fileName,
          mimeType: input.mimeType,
          length: input.length,
          ...(sha256 ? { sha256 } : {}),
        };
        await this.write(id, record);
      }
      const held = await this.held(id, record);
      if (input.offset > held) {
        drop(input.body);
        return { status: "mismatch", offset: held };
      }
      const counted = await this.receive(id, held, held - input.offset, record.length, input, superseded);
      // What the file holds now is the offset, not what this request counted: the file may
      // have been removed or cut while it was written (the folder was cleared, a disk fault).
      const offset = await this.held(id, record);
      if (offset < counted) return { status: "mismatch", offset };
      if (offset < record.length) return { status: "partial", offset };
      return (
        (await this.finish(id, { ...record, fileName, mimeType: input.mimeType, ...(sha256 ? { sha256 } : {}) }))
        ?? { status: "mismatch", offset: await this.held(id, record) }
      );
    });
  }

  /** Where an upload stands. Ends a request still writing it, so the offset is settled. */
  async status(rawId: string): Promise<AssetUploadResult> {
    const id = uploadId(rawId);
    return this.exclusive(id, async () => {
      const record = await this.read(id);
      if (!record) return { status: "partial", offset: 0 };
      if (record.asset) {
        return (await this.stored(id, record)) ?? { status: "partial", offset: 0 };
      }
      const offset = await this.held(id, record);
      // Every byte arrived but the reply to the last request was lost.
      if (offset >= record.length) {
        return (await this.finish(id, record)) ?? { status: "partial", offset: await this.held(id, record) };
      }
      return { status: "partial", offset };
    });
  }

  async discard(rawId: string): Promise<void> {
    const id = uploadId(rawId);
    await this.exclusive(id, () => this.remove(id));
  }

  /** Drops uploads nobody has touched for a day. */
  async prune(): Promise<number> {
    const cutoff = this.now() - (this.options.ttlMs ?? ASSET_UPLOAD_SESSION_TTL_MS);
    const entries = await readdir(this.root).catch(() => [] as string[]);
    const newest = new Map<string, number>();
    for (const entry of entries) {
      const match = entry.match(/^([0-9a-f-]{36})\.(?:json|part)$/);
      const info = await stat(join(this.root, entry)).catch(() => null);
      if (!info) continue;
      if (!match?.[1]) {
        // A record's own temporary file, left by a crash.
        if (entry.endsWith(".tmp") && info.mtimeMs < cutoff) {
          await rm(join(this.root, entry), { force: true }).catch(() => undefined);
        }
        continue;
      }
      newest.set(match[1], Math.max(newest.get(match[1]) ?? 0, info.mtimeMs));
    }
    let removed = 0;
    for (const [id, touched] of newest) {
      if (touched >= cutoff || this.writers.has(id)) continue;
      await this.remove(id);
      removed += 1;
    }
    return removed;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private partPath(id: string) {
    return join(this.root, `${id}.part`);
  }

  private recordPath(id: string) {
    return join(this.root, `${id}.json`);
  }

  private async exclusive<T>(
    id: string,
    work: (superseded: AbortSignal) => Promise<T>
  ): Promise<T> {
    const previous = this.writers.get(id);
    previous?.abort.abort(new Superseded());
    const abort = new AbortController();
    const done = (async () => {
      await previous?.done.catch(() => undefined);
      return work(abort.signal);
    })();
    const entry = { abort, done };
    this.writers.set(id, entry);
    try {
      return await done;
    } catch (error) {
      if (error instanceof Superseded) {
        throw new ApiError(409, "upload_superseded", "A newer request took over this upload");
      }
      throw error;
    } finally {
      if (this.writers.get(id) === entry) this.writers.delete(id);
    }
  }

  private async read(id: string): Promise<SessionRecord | null> {
    try {
      const parsed = JSON.parse(await readFile(this.recordPath(id), "utf8")) as SessionRecord;
      return typeof parsed.fileName === "string" && Number.isSafeInteger(parsed.length) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async write(id: string, record: SessionRecord): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = `${this.recordPath(id)}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(record));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.recordPath(id));
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async remove(id: string): Promise<void> {
    this.unstored.delete(id);
    await Promise.all([
      rm(this.partPath(id), { force: true }),
      rm(this.recordPath(id), { force: true }),
    ]);
  }

  private async size(id: string): Promise<number> {
    return (await stat(this.partPath(id)).catch(() => null))?.size ?? 0;
  }

  /** How much of an upload is held. More than the whole file is damage: it starts over. */
  private async held(id: string, record: SessionRecord): Promise<number> {
    const size = await this.size(id);
    if (size <= record.length) return size;
    await rm(this.partPath(id), { force: true });
    return 0;
  }

  /**
   * Refuses a new upload when too many are open. Expired uploads are dropped first, then the
   * oldest finished ones: their record only answers a repeated request, and a client that
   * asks about one that is gone uploads the file again into the same stored asset.
   */
  private async admit(): Promise<void> {
    const records = async () =>
      (await readdir(this.root).catch(() => [] as string[])).filter((entry) => entry.endsWith(".json"));
    if ((await records()).length < MAX_ASSET_UPLOAD_SESSIONS) return;
    await this.prune();
    const left = await records();
    let open = left.length;
    if (open >= MAX_ASSET_UPLOAD_SESSIONS) {
      const finished: Array<{ id: string; touched: number }> = [];
      for (const entry of left) {
        const id = entry.slice(0, -".json".length);
        if (this.writers.has(id) || !(await this.read(id))?.asset) continue;
        const info = await stat(this.recordPath(id)).catch(() => null);
        if (info) finished.push({ id, touched: info.mtimeMs });
      }
      finished.sort((first, second) => first.touched - second.touched);
      // Room for a batch of new uploads, so the records are not read again for each one.
      const target = Math.floor(MAX_ASSET_UPLOAD_SESSIONS * 0.75);
      for (const { id } of finished) {
        if (open <= target) break;
        await this.remove(id);
        open -= 1;
      }
    }
    if (open >= MAX_ASSET_UPLOAD_SESSIONS) {
      throw new ApiError(429, "too_many_uploads", "Too many uploads are in progress. Try again shortly.");
    }
  }

  /** A finished upload's asset, while the store still has it. */
  private async stored(id: string, record: SessionRecord): Promise<AssetUploadResult | null> {
    if (record.asset && (await stat(this.assets.contentPath(record.asset.assetId)).catch(() => null))) {
      return { status: "complete", offset: record.length, asset: record.asset };
    }
    // The store pruned it (no message used it for a day): the file is uploaded again.
    await this.remove(id);
    return null;
  }

  /**
   * Appends the request's bytes after skipping the `skip` the server already holds. Returns
   * the new offset. Bytes written before a failure stay.
   */
  private async receive(
    id: string,
    held: number,
    skip: number,
    length: number,
    input: AssetUploadAppend,
    superseded: AbortSignal
  ): Promise<number> {
    if (!input.body) return held;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    let handle: FileHandle | null = await open(this.partPath(id), "a", 0o600);
    // The file was measured before it was opened. If it was removed or changed in between,
    // these bytes would land at the wrong place: nothing is written, and the caller reports
    // what is really held.
    const opened = await handle.stat().then((info) => info.size, () => -1);
    if (opened !== held) {
      await handle.close().catch(() => undefined);
      drop(input.body);
      return held;
    }
    const reader = input.body.getReader();
    let offset = held;
    let failure: unknown;
    // A client that goes away is expected here, not a server fault to log.
    const interrupted = (): never => {
      throw new ApiError(400, "upload_interrupted", "The connection closed before the upload finished");
    };
    const stop = new Promise<never>((_, reject) => {
      const watch = (signal: AbortSignal | undefined, reason: () => unknown) => {
        if (!signal) return;
        if (signal.aborted) reject(reason());
        else signal.addEventListener("abort", () => reject(reason()), { once: true });
      };
      watch(superseded, () => superseded.reason ?? new Superseded());
      watch(input.signal, () => new ApiError(400, "upload_interrupted", "The connection closed before the upload finished"));
    });
    stop.catch(() => undefined);
    try {
      while (true) {
        const { value, done } = await Promise.race([reader.read().catch(interrupted), stop]);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        let chunk = value;
        if (skip > 0) {
          const dropped = Math.min(skip, chunk.byteLength);
          skip -= dropped;
          chunk = chunk.subarray(dropped);
          if (chunk.byteLength === 0) continue;
        }
        if (offset + chunk.byteLength > length) {
          throw new ApiError(400, "upload_overflow", "Upload carries more bytes than its length");
        }
        let written = 0;
        while (written < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written, null);
          if (bytesWritten <= 0) throw new Error("Upload file could not be written");
          written += bytesWritten;
          offset += bytesWritten;
        }
      }
    } catch (error) {
      failure = error;
      drop(reader, error);
    } finally {
      await handle.sync().catch(() => undefined);
      await handle.close().catch(() => undefined);
      handle = null;
      try {
        reader.releaseLock?.();
      } catch {
        // Bun's request body reader has no releaseLock; the stream is request-owned.
      }
    }
    if (failure instanceof ApiError && failure.code === "upload_overflow") {
      // Nothing from a malformed request is kept.
      await truncate(this.partPath(id), held).catch(() => undefined);
    }
    if (failure) throw failure;
    return offset;
  }

  /**
   * Stores a file whose every byte arrived. Null when the held file is no longer whole (it
   * was removed or cut since it was measured): the caller reports what is held instead.
   */
  private async finish(id: string, record: SessionRecord): Promise<AssetUploadResult | null> {
    const part = this.partPath(id);
    // A client asks again within seconds. The whole file is not read again that soon just to
    // fail the same way (a full disk, a damaged store).
    const refused = this.unstored.get(id);
    if (refused && this.now() < refused.until) throw refused.error;
    this.unstored.delete(id);
    const handle = await open(part, "r").catch(() => null);
    if (!handle) return null;
    let asset: AssetRef;
    try {
      if ((await handle.stat()).size !== record.length) return null;
      asset = await this.assets.ingestStream({
        fileName: record.fileName,
        mimeType: record.mimeType,
        stream: wholeFile(handle, record.length),
      });
    } catch (cause) {
      let error: ApiError;
      if (cause instanceof ApiError) error = cause;
      else {
        console.error(cause);
        // Named, so a client can tell this from a passing fault on the way and stop after a
        // few tries instead of asking for ever.
        error = new ApiError(500, "upload_store_failed", "The server could not store this file. Try again later.");
      }
      this.unstored.set(id, { until: this.now() + UNSTORED_ANSWER_MS, error });
      throw error;
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (record.sha256 && asset.assetId !== record.sha256) {
      await this.remove(id);
      throw new ApiError(
        422,
        "upload_corrupt",
        "The uploaded file did not match what was sent. Upload it again."
      );
    }
    await this.write(id, { ...record, asset });
    await rm(part, { force: true }).catch(() => undefined);
    return { status: "complete", offset: record.length, asset };
  }
}

/**
 * An open file's bytes, one piece at a time. The store takes each piece before asking for
 * the next, so one buffer serves. A file that ends early is an error, never a shorter asset.
 */
async function* wholeFile(handle: FileHandle, length: number): AsyncIterable<Uint8Array> {
  const buffer = Buffer.allocUnsafe(Math.min(length, 1024 * 1024));
  let position = 0;
  while (position < length) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.byteLength, length - position), position);
    if (bytesRead <= 0) throw new Error("Upload file ended before its length");
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/**
 * Stops reading a request's body without waiting for that to finish. A connection that never
 * finishes closing must not hold up this answer, or the requests for the same upload that
 * wait behind this one.
 */
const drop = (body: { cancel(reason?: unknown): Promise<unknown> } | null, reason?: unknown): void => {
  try {
    void body?.cancel(reason).catch(() => undefined);
  } catch {
    // Already released.
  }
};

const uploadId = (value: string): string => {
  if (!ASSET_UPLOAD_ID.test(value)) {
    throw new ApiError(400, "invalid_upload_id", "Upload id must be a UUID");
  }
  return value.toLowerCase();
};
