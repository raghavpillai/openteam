import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { type FileHandle, open, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { BotMessage } from "../bot-compaction";
import { withoutToolImages } from "../compaction/messages";

/*
 * Once a summary is adopted, every stored entry up to its boundary is replaced in the
 * model's context by that summary and the archive's own preserved tail. Those entries
 * are still counted, never sent. Their screenshots are the bulk of a conversation file,
 * so they are replaced by a note there and in the open session.
 */

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const IMAGE_MARKER = Buffer.from('"type":"image');

/** The stored entry without its tool-result images, or null when it has none. */
const withoutImages = (entry: unknown): Record<string, unknown> | null => {
  const record = entry as { type?: unknown; message?: BotMessage } | null;
  if (record?.type !== "message" || !record.message || typeof record.message !== "object") return null;
  const message = withoutToolImages(record.message);
  return message === record.message ? null : { ...record, message };
};

/** Drops the images of summarized tool results from the open session. Returns whether any were held. */
export function dropSummarizedImages(manager: SessionManager, leafId: string): boolean {
  const entries = manager.getEntries();
  const end = entries.findIndex((entry) => entry.id === leafId);
  let changed = false;
  for (const entry of entries.slice(0, end + 1)) {
    const redacted = withoutImages(entry);
    if (!redacted) continue;
    // In place: the agent's own message list holds this same object.
    (entry as unknown as { message: BotMessage }).message.content = (redacted.message as BotMessage).content;
    changed = true;
  }
  return changed;
}

/** Reads a file one line at a time, each with its newline, so unchanged lines copy byte for byte. */
class LineReader {
  private carry: Buffer = Buffer.alloc(0);
  private readonly chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  /** Bytes read from the file so far. */
  position = 0;

  constructor(private readonly handle: FileHandle) {}

  async next(): Promise<Buffer | null> {
    let searched = 0;
    for (;;) {
      const newline = this.carry.indexOf(NEWLINE, searched);
      if (newline >= 0) {
        const line = this.carry.subarray(0, newline + 1);
        this.carry = this.carry.subarray(newline + 1);
        return line;
      }
      searched = this.carry.length;
      const { bytesRead } = await this.handle.read(this.chunk, 0, CHUNK_BYTES, this.position);
      if (bytesRead === 0) {
        const rest = this.carry;
        this.carry = Buffer.alloc(0);
        return rest.length > 0 ? rest : null;
      }
      this.position += bytesRead;
      this.carry = Buffer.concat([this.carry, this.chunk.subarray(0, bytesRead)]);
    }
  }

  /** What was read past the last returned line. */
  rest(): Buffer {
    const rest = this.carry;
    this.carry = Buffer.alloc(0);
    return rest;
  }
}

const parseLine = (line: Buffer): unknown => {
  try {
    return JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
};

const isLeaf = (line: Buffer, marker: Buffer, leafId: string): boolean =>
  line.includes(marker) && (parseLine(line) as { id?: unknown } | null)?.id === leafId;

/** Whether the file holds the boundary entry and an image to drop at or before it. */
async function holdsSummarizedImages(handle: FileHandle, marker: Buffer, leafId: string): Promise<boolean> {
  const reader = new LineReader(handle);
  let found = false;
  for (let line = await reader.next(); line; line = await reader.next()) {
    if (!found && line.includes(IMAGE_MARKER)) found = withoutImages(parseLine(line)) !== null;
    if (isLeaf(line, marker, leafId)) return found;
  }
  return false;
}

/**
 * Rewrites a conversation file without the images of tool results at or before `leafId`.
 * The file is read in pieces, never whole, and replaced in one rename, so a crash leaves
 * either the old file or the new one. Returns the sizes when it rewrote, else null.
 */
export async function dropSummarizedImagesFromFile(
  path: string,
  leafId: string
): Promise<{ before: number; after: number } | null> {
  const source = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!source) return null;
  const marker = Buffer.from(`"id":${JSON.stringify(leafId)}`);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let target: FileHandle | null = null;
  try {
    if (!(await holdsSummarizedImages(source, marker, leafId))) return null;
    const original = await source.stat();
    // A rewrite that died part-way left its temporary file behind.
    const stale = `${basename(path)}.`;
    for (const name of await readdir(dirname(path))) {
      if (name.startsWith(stale) && name.endsWith(".tmp")) await unlink(join(dirname(path), name)).catch(() => undefined);
    }
    const output = await open(temporary, "wx", original.mode & 0o777);
    target = output;
    const reader = new LineReader(source);
    let batch: Buffer[] = [];
    let batched = 0;
    let written = 0;
    const flush = async () => {
      if (batched === 0) return;
      await output.write(Buffer.concat(batch, batched));
      written += batched;
      batch = [];
      batched = 0;
    };
    let reachedLeaf = false;
    for (let line = await reader.next(); line; line = await reader.next()) {
      const redacted = line.includes(IMAGE_MARKER) ? withoutImages(parseLine(line)) : null;
      // Copied, because a line is a view that would keep its whole read buffer alive until written.
      const bytes = Buffer.from(redacted ? `${JSON.stringify(redacted)}\n` : line);
      batch.push(bytes);
      batched += bytes.length;
      if (batched >= CHUNK_BYTES) await flush();
      if (isLeaf(line, marker, leafId)) {
        reachedLeaf = true;
        break;
      }
    }
    if (!reachedLeaf) return null;
    // Everything after the boundary is still sent to the model: copy it untouched.
    const rest = reader.rest();
    batch.push(rest);
    batched += rest.length;
    await flush();
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = reader.position;
    // Up to the size seen at the start only: chasing a file that keeps growing might never end.
    while (position < original.size) {
      const { bytesRead } = await source.read(chunk, 0, Math.min(CHUNK_BYTES, original.size - position), position);
      if (bytesRead === 0) break;
      await output.write(chunk.subarray(0, bytesRead));
      position += bytesRead;
      written += bytesRead;
    }
    // The session appends synchronously. From here to the rename nothing yields, so the
    // entries appended while the copy ran are carried over and none can land in between.
    if (statSync(path).ino !== original.ino) return null;
    for (;;) {
      const bytesRead = readSync(source.fd, chunk, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      writeSync(output.fd, chunk, 0, bytesRead);
      position += bytesRead;
      written += bytesRead;
    }
    fsyncSync(output.fd);
    renameSync(temporary, path);
    const directory = openSync(dirname(path), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    return { before: position, after: written };
  } finally {
    await target?.close().catch(() => undefined);
    await source.close().catch(() => undefined);
    try {
      unlinkSync(temporary);
    } catch {
      // Renamed into place, or never created.
    }
  }
}

/** Drops the images a summary now covers from the open session and from its file. */
export async function releaseSummarizedImages(
  manager: SessionManager,
  leafId: string | null | undefined
): Promise<void> {
  if (!leafId) return;
  try {
    if (!dropSummarizedImages(manager, leafId)) return;
    const path = manager.getSessionFile();
    if (path) await dropSummarizedImagesFromFile(path, leafId);
  } catch (error) {
    // Housekeeping only: the conversation is intact either way.
    console.warn("Could not drop summarized images from a conversation file", error);
  }
}
