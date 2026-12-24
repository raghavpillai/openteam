import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, chmod, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore, AssetUploadSessions } from "@openteam/messaging";
import { errorResponse } from "../src/http";
import { clientRoutes } from "../src/routes/client";
import type { RouteContext } from "../src/routes/context";

// Resumable uploads under abuse: random sequences of good, late, repeated, cut-off, racing and
// malformed requests, damage to the files on disk, restarts and a killed server process. What
// must hold throughout: the server never stores a file that differs from what was sent, what it
// holds of an unfinished file is always the file's first bytes, it never answers a client's
// mistake with a 5xx, and a client that asks where the upload stands and sends the rest always
// finishes. asset-uploads.test.ts covers each rule on its own.
//
//   UPLOAD_CHAOS_SEED=1234 bun test test/asset-uploads-chaos.test.ts    one sequence again
//   UPLOAD_CHAOS_SEEDS=500 bun test test/asset-uploads-chaos.test.ts    a longer run

const KIB = 1024;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const seeded = (seed: number) => {
  let state = (seed >>> 0) || 1;
  const next = () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x1_0000_0000;
  };
  const int = (limit: number) => Math.floor(next() * Math.max(1, limit));
  return {
    int,
    chance: (probability: number) => next() < probability,
    pick: <T>(list: readonly T[]) => list[int(list.length)]!,
  };
};
type Random = ReturnType<typeof seeded>;

const bytesOf = (length: number, seed: number) => {
  const bytes = Buffer.alloc(length);
  let state = seed || 1;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[index] = state >>> 16;
  }
  return bytes;
};
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Reply = { status: number; body: any };

const routes = (app: { assetUploads: AssetUploadSessions; prefetchVoiceNote(asset: unknown): void }, faults: string[]) =>
  async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
    let response: Response;
    try {
      response =
        (await clientRoutes({ app, request, url, path, authMode: "disabled", authenticatedSessionId: null } as unknown as RouteContext))
        ?? new Response("Not found", { status: 404 });
    } catch (error) {
      response = errorResponse(error);
      if (response.status >= 500) faults.push(`${request.method} ${url.pathname}${url.search} → ${response.status} ${String(error)}`);
    }
    return response;
  };

/** Requests against a server on `port`, each on its own connection. */
const clientFor = (port: number) => {
  const base = `http://127.0.0.1:${port}/api/v0/asset-uploads`;
  const head = (id: string, query: string, declared: number, name = "photo.bin") =>
    `POST /api/v0/asset-uploads/${id}?${query} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n`
    + `content-type: application/octet-stream\r\nx-file-name: ${name}\r\ncontent-length: ${declared}\r\n\r\n`;
  /** The reply once all of it has arrived (`closed`: whatever arrived is all there will be). */
  const read = (received: Buffer, closed: boolean): Reply | null => {
    const end = received.indexOf("\r\n\r\n");
    if (end < 0) return null;
    const headers = received.subarray(0, end).toString("latin1");
    const status = Number(headers.split(" ")[1]);
    const declared = /\r\ncontent-length: *(\d+)/i.exec(headers)?.[1];
    if (!closed && (declared === undefined || received.length - end - 4 < Number(declared))) return null;
    const text = received.subarray(end + 4).toString("utf8");
    try {
      return { status, body: text ? JSON.parse(text) : null };
    } catch {
      return null;
    }
  };
  return {
    base,
    async post(id: string, offset: number | string, length: number | string, body: Uint8Array, sha256?: string): Promise<Reply> {
      const query = new URLSearchParams({ offset: String(offset), length: String(length) });
      if (sha256) query.set("sha256", sha256);
      const response = await fetch(`${base}/${id}?${query}`, {
        method: "POST",
        body: body as unknown as BodyInit,
        headers: { "content-type": "application/octet-stream", "x-file-name": "photo.bin" },
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    async status(id: string): Promise<Reply> {
      const response = await fetch(`${base}/${id}`);
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    async discard(id: string): Promise<number> {
      return (await fetch(`${base}/${id}`, { method: "DELETE" })).status;
    },
    /** Sends `sent` of a body declared as `declared` bytes, then drops the connection after `lingerMs`. */
    cut(id: string, offset: number, length: number, declared: number, sent: Uint8Array, lingerMs: number) {
      return new Promise<void>((resolve) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(head(id, `offset=${offset}&length=${length}`, declared));
          socket.write(sent, () => setTimeout(() => { socket.destroy(); resolve(); }, lingerMs));
        });
        socket.on("error", () => resolve());
      });
    },
    /**
     * A body that leaves in pieces with a pause between them. Resolves with the server's reply,
     * or null when the connection ended without one. `silentAfter` stops sending part-way and
     * holds the connection open, like a link that died without closing.
     */
    slow(
      id: string, offset: number, length: number, bytes: Uint8Array,
      options: { pauseMs: number; piece?: number; sha256?: string; silentAfter?: number }
    ) {
      let socket!: ReturnType<typeof connect>;
      const reply = new Promise<Reply | null>((resolve) => {
        let received = Buffer.alloc(0);
        let over = false;
        const end = (value: Reply | null) => {
          if (over) return;
          over = true;
          socket.destroy();
          resolve(value);
        };
        socket = connect(port, "127.0.0.1", async () => {
          const query = `offset=${offset}&length=${length}${options.sha256 ? `&sha256=${options.sha256}` : ""}`;
          socket.write(head(id, query, bytes.length));
          const piece = options.piece ?? 16 * KIB;
          for (let at = 0; at < bytes.length && !over; at += piece) {
            if (options.silentAfter !== undefined && at >= options.silentAfter) return;
            socket.write(bytes.subarray(at, at + piece));
            await Bun.sleep(options.pauseMs);
          }
        });
        socket.on("data", (data: Buffer) => {
          received = Buffer.concat([received, data]);
          // The server may answer before the body has all left, as when a newer request took over.
          const reply = read(received, false);
          if (reply) end(reply);
        });
        socket.on("error", () => end(null));
        socket.on("close", () => end(read(received, true)));
      });
      return { reply, drop: () => socket.destroy() };
    },
  };
};

const fixture = async (options: { idleTimeout?: number; now?: () => number } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "openteam-upload-chaos-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
  const app = { assetUploads: new AssetUploadSessions(assets, options), prefetchVoiceNote() {} };
  /** Every 5xx the server produced: there should never be one for something a client did. */
  const faults: string[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: options.idleTimeout ?? 30, fetch: routes(app, faults),
  });
  cleanups.push(() => server.stop(true));
  const uploads = join(root, "assets", "uploads");
  return {
    root, assets, app, faults, uploads, ...clientFor(server.port!),
    /** The process restarted: nothing in memory survives, the files do. */
    restart() { app.assetUploads = new AssetUploadSessions(assets, options); },
    part: (id: string) => join(uploads, `${id}.part`),
    record: (id: string) => join(uploads, `${id}.json`),
    async leftovers() {
      const found: string[] = [];
      const walk = async (folder: string) => {
        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
          if (entry.isDirectory()) await walk(join(folder, entry.name));
          else if (entry.name.endsWith(".tmp") || entry.name.endsWith(".part")) found.push(entry.name);
        }
      };
      await walk(join(root, "assets"));
      return found;
    },
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

const SIZES = [1, 2, 999, 16 * KIB - 1, 16 * KIB, 16 * KIB + 1, 64 * KIB, 100_000, 180_000, 257_123];

interface Upload {
  id: string;
  /** Files this ID has been used for, each a different length; the last is the current one. */
  files: Array<{ bytes: Buffer; sha256: string; hashed: boolean; sent: number }>;
  /** The lowest offset the server may report: what it last said, unless the upload was reset. */
  floor: number;
  trail: string[];
}

const fileFor = (random: Random, taken: number[]) => {
  let length = random.pick(SIZES) + random.int(3);
  while (taken.includes(length)) length += 1;
  const bytes = bytesOf(length, 1 + random.int(1_000_000));
  return { bytes, sha256: digest(bytes), hashed: random.chance(0.6), sent: 0 };
};

const current = (upload: Upload) => upload.files.at(-1)!;

/**
 * Checks what the server holds of one upload against what was sent to it, and returns the
 * offset to continue from (the file's length once it is stored).
 */
const inspect = async (f: Fixture, upload: Upload, note: string): Promise<number> => {
  const reply = await f.status(upload.id);
  const where = `${note} [${upload.trail.slice(-6).join(" · ")}]`;
  expect([200, 201], where).toContain(reply.status);
  const record = await readFile(f.record(upload.id), "utf8").then((text) => JSON.parse(text)).catch(() => null);
  // A late request may have put the ID back onto an earlier file; whichever it is, the bytes must be that file's.
  const file = record ? upload.files.find((candidate) => candidate.bytes.length === record.length) : current(upload);
  expect(file, `${where}: the record belongs to no file that was sent`).toBeDefined();
  if (reply.status === 201) {
    expect(reply.body.asset.assetId, where).toBe(file!.sha256);
    expect(reply.body.offset, where).toBe(file!.bytes.length);
    expect((await readFile(f.assets.contentPath(file!.sha256))).equals(file!.bytes), `${where}: stored bytes differ`).toBe(true);
    upload.floor = file === current(upload) ? file!.bytes.length : 0;
    return upload.floor;
  }
  const offset = reply.body.offset as number;
  expect(Number.isSafeInteger(offset) && offset >= 0, `${where}: offset ${offset}`).toBe(true);
  if (!record) {
    // Nothing is known about the upload; bytes left without a record are not counted.
    expect(offset, where).toBe(0);
    upload.floor = 0;
    return 0;
  }
  if (file !== current(upload)) {
    upload.floor = 0;
    return 0;
  }
  expect(offset, `${where}: went back from ${upload.floor}`).toBeGreaterThanOrEqual(upload.floor);
  expect(offset, `${where}: holds more than was ever sent`).toBeLessThanOrEqual(Math.min(file!.sent, file!.bytes.length));
  expect(offset, `${where}: a whole file is never left unfinished`).toBeLessThan(file!.bytes.length);
  const held = await readFile(f.part(upload.id)).catch(() => Buffer.alloc(0));
  expect(held.equals(file!.bytes.subarray(0, held.length)), `${where}: held bytes are not the file's first ${held.length}`).toBe(true);
  expect(held.length, where).toBeGreaterThanOrEqual(offset);
  upload.floor = offset;
  return offset;
};

const step = async (f: Fixture, random: Random, upload: Upload, number: number) => {
  const file = current(upload);
  const { bytes } = file;
  const length = bytes.length;
  const sha = file.hashed ? file.sha256 : undefined;
  const from = upload.floor;
  const done = from >= length;
  const remaining = length - from;
  const sending = (start: number, count: number) => {
    file.sent = Math.max(file.sent, start + count);
    return bytes.subarray(start, start + count);
  };
  const roll = random.int(100);
  const say = (text: string) => upload.trail.push(`${number}:${text}`);
  const goodReply = (reply: Reply, atLeast: number, what: string) => {
    const where = `${what} [${upload.trail.slice(-6).join(" · ")}]`;
    expect([200, 201], `${where}: ${JSON.stringify(reply)}`).toContain(reply.status);
    if (reply.status === 201) expect(reply.body.asset.assetId, where).toBe(file.sha256);
    else {
      expect(reply.body.offset, where).toBeGreaterThanOrEqual(atLeast);
      expect(reply.body.offset, where).toBeLessThan(length);
    }
  };

  if (roll < 30) {
    // The well-behaved request: the next bytes from where the server stands.
    const count = done ? 0 : 1 + random.int(Math.min(remaining, 80_000));
    say(`append ${from}+${count}`);
    goodReply(await f.post(upload.id, done ? 0 : from, length, sending(done ? 0 : from, count), sha), from + count, "append");
  } else if (roll < 38) {
    // A client working from an older offset: the server skips what it already holds.
    const start = random.int(from + 1);
    const count = random.int(Math.min(length - start, 90_000) + 1);
    say(`stale ${start}+${count}`);
    goodReply(await f.post(upload.id, start, length, sending(start, count), sha), Math.max(from, start + count), "stale");
  } else if (roll < 44 && remaining > 1) {
    // A client ahead of the server is told where to continue; nothing it sent is kept.
    const start = from + 1 + random.int(remaining - 1);
    say(`ahead ${start}`);
    const reply = await f.post(upload.id, start, length, bytes.subarray(start, start + 1 + random.int(5_000)), sha);
    expect(reply.status, JSON.stringify(reply)).toBe(409);
    expect(reply.body.error.code).toBe("upload_offset_mismatch");
    expect(reply.body.offset).toBeGreaterThanOrEqual(from);
    expect(reply.body.offset).toBeLessThan(start);
  } else if (roll < 58 && !done) {
    // The connection drops part-way through a body.
    const start = random.chance(0.3) ? random.int(from + 1) : from;
    const count = random.int(Math.min(length - start, 70_000) + 1);
    say(`cut ${start}+${count}`);
    await f.cut(upload.id, start, length, length - start, sending(start, count), random.int(60));
  } else if (roll < 66 && !done) {
    // Several requests for the same upload at once, as from two windows or a retry that
    // overlaps the request it gave up on.
    const racers = 2 + random.int(3);
    say(`race x${racers}`);
    const replies = await Promise.all(Array.from({ length: racers }, () => {
      const start = random.chance(0.5) ? from : random.int(from + 1);
      const count = random.int(Math.min(length - start, 60_000) + 1);
      return f.post(upload.id, start, length, sending(start, count), sha);
    }));
    for (const reply of replies) {
      expect([200, 201, 409], JSON.stringify(reply)).toContain(reply.status);
      if (reply.status === 409) expect(reply.body.error.code).toBe("upload_superseded");
    }
  } else if (roll < 72 && !done) {
    // Asking where the upload stands while a request is still writing it.
    say(`status mid-write from ${from}`);
    const writing = f.slow(upload.id, from, length, sending(from, remaining), { pauseMs: 4, sha256: sha });
    await Bun.sleep(random.int(40));
    const asked = await f.status(upload.id);
    expect([200, 201], JSON.stringify(asked)).toContain(asked.status);
    const reply = await writing.reply;
    if (reply) expect([200, 201, 409], JSON.stringify(reply)).toContain(reply.status);
  } else if (roll < 76) {
    say("discard");
    expect(await f.discard(upload.id)).toBe(204);
    upload.floor = 0;
  } else if (roll < 79 && !done) {
    // The file is removed while a request is still sending it.
    say("discard mid-write");
    const writing = f.slow(upload.id, from, length, sending(from, remaining), { pauseMs: 4, sha256: sha });
    await Bun.sleep(random.int(30));
    expect(await f.discard(upload.id)).toBe(204);
    await writing.reply;
    upload.floor = 0;
  } else if (roll < 86) {
    // Requests that make no sense: refused, and nothing they carried is kept.
    const kind = random.int(8);
    say(`garbage ${kind}`);
    const some = bytes.subarray(0, Math.min(length, 2_000));
    const refused = async (reply: Promise<Reply>, status: number, code: string) => {
      const got = await reply;
      expect(got.status, `${code}: ${JSON.stringify(got)}`).toBe(status);
      expect(got.body.error.code).toBe(code);
    };
    if (kind === 0) await refused(f.post(upload.id, "-1", length, some), 400, "invalid_upload");
    if (kind === 1) await refused(f.post(upload.id, "abc", length, some), 400, "invalid_upload");
    if (kind === 2) await refused(f.post(upload.id, 0, 0, some), 400, "invalid_upload");
    if (kind === 3) await refused(f.post(upload.id, length + 1, length, some), 400, "invalid_upload");
    if (kind === 4) await refused(f.post(upload.id, 0, length, some, "not-a-digest"), 400, "invalid_upload");
    if (kind === 5) await refused(f.post(upload.id, 0, "9999999999999", some), 413, "asset_too_large");
    if (kind === 6) await refused(f.post(`${upload.id}x`, 0, length, some), 400, "invalid_upload_id");
    if (kind === 7 && !done) {
      // More bytes than the file has left.
      const over = Buffer.concat([bytes.subarray(from), Buffer.from("extra bytes")]);
      await refused(f.post(upload.id, from, length, over, sha), 400, "upload_overflow");
    }
  } else if (roll < 93) {
    // The files on disk are damaged or lost between requests.
    await f.status(upload.id);
    await Bun.sleep(30);
    const kind = random.int(5);
    say(`disk ${kind}`);
    if (kind === 0) await rm(f.part(upload.id), { force: true });
    if (kind === 1) await truncate(f.part(upload.id), random.int(from + 1)).catch(() => undefined);
    // (Nothing to damage when no upload has made the folder yet.)
    if (kind === 2) await writeFile(f.record(upload.id), random.chance(0.5) ? "" : "{\"fileName\":").catch(() => undefined);
    if (kind === 3) await rm(f.record(upload.id), { force: true });
    if (kind === 4 && !done && (await stat(f.part(upload.id)).catch(() => null))) {
      await appendFile(f.part(upload.id), bytesOf(remaining + 1 + random.int(500), 3));
    }
    upload.floor = 0;
  } else if (roll < 97) {
    // The same ID is used for another file.
    const next = random.chance(0.3) && upload.files.length > 1
      ? upload.files.splice(random.int(upload.files.length - 1), 1)[0]!
      : fileFor(random, upload.files.map((each) => each.bytes.length));
    upload.files.push(next);
    upload.floor = 0;
    const count = 1 + random.int(Math.min(next.bytes.length, 40_000));
    say(`another file ${next.bytes.length}, 0+${count}`);
    next.sent = Math.max(next.sent, count);
    const reply = await f.post(upload.id, 0, next.bytes.length, next.bytes.subarray(0, count), next.hashed ? next.sha256 : undefined);
    expect([200, 201], JSON.stringify(reply)).toContain(reply.status);
    if (reply.status === 201) expect(reply.body.asset.assetId).toBe(next.sha256);
  } else if (file.hashed && !done) {
    // The last bytes arrive damaged: the digest catches it and the upload starts over.
    say(`damaged tail from ${from}`);
    const tail = Buffer.from(sending(from, remaining));
    tail[tail.length - 1]! ^= 0xff;
    const reply = await f.post(upload.id, from, length, tail, sha);
    expect([422, 201], JSON.stringify(reply)).toContain(reply.status);
    if (reply.status === 422) {
      expect(reply.body.error.code).toBe("upload_corrupt");
      upload.floor = 0;
    } else {
      expect(reply.body.asset.assetId).toBe(file.sha256);
    }
  }
};

/** What a client does: ask where the upload stands, send the rest, until the server has it all. */
const finishPolitely = async (f: Pick<Fixture, "post" | "status">, id: string, bytes: Buffer, sha256: string | undefined, random: Random) => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const stands = await f.status(id);
    if (stands.status === 201) return stands.body.asset.assetId as string;
    const offset = stands.body.offset as number;
    const count = random.chance(0.5) ? bytes.length - offset : 1 + random.int(bytes.length - offset);
    const reply = await f.post(id, offset, bytes.length, bytes.subarray(offset, offset + count), sha256);
    if (reply.status === 201) return reply.body.asset.assetId as string;
    expect([200, 409, 422], JSON.stringify(reply)).toContain(reply.status);
  }
  throw new Error(`upload ${id} did not finish`);
};

const runSequence = async (seed: number) => {
  const random = seeded(seed);
  const f = await fixture();
  const uploads: Upload[] = Array.from({ length: 5 }, () => ({
    id: randomUUID(), files: [fileFor(random, [])], floor: 0, trail: [],
  }));
  let number = 0;
  try {
    for (let epoch = 0; epoch < 6; epoch += 1) {
      // The uploads run side by side; each one's own requests come one after another, apart
      // from the steps that race on purpose.
      const plans = uploads.map((upload) => ({ upload, random: seeded(seed * 7919 + epoch * 131 + uploads.indexOf(upload)) }));
      await Promise.all(plans.map(async (plan) => {
        for (let turn = 0; turn < 7; turn += 1) {
          await step(f, plan.random, plan.upload, (number += 1));
          await inspect(f, plan.upload, `seed ${seed} after step`);
        }
      }));
      if (random.chance(0.5)) {
        for (const upload of uploads) upload.trail.push("restart");
        f.restart();
        for (const upload of uploads) await inspect(f, upload, `seed ${seed} after restart`);
      }
    }
    // Whatever happened, a client that asks and sends the rest ends with its file stored whole.
    for (const upload of uploads) {
      const file = current(upload);
      const assetId = await finishPolitely(f, upload.id, file.bytes, file.hashed ? file.sha256 : undefined, random);
      expect(assetId, `seed ${seed} [${upload.trail.slice(-8).join(" · ")}]`).toBe(file.sha256);
      expect((await readFile(f.assets.contentPath(file.sha256))).equals(file.bytes)).toBe(true);
      expect((await f.status(upload.id)).status).toBe(201);
    }
    expect(f.faults, `seed ${seed}: server faults`).toEqual([]);
    expect(await f.leftovers(), `seed ${seed}: files left behind`).toEqual([]);
  } catch (error) {
    (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
    throw error;
  }
};

const seeds = process.env.UPLOAD_CHAOS_SEED
  ? [Number(process.env.UPLOAD_CHAOS_SEED)]
  : Array.from({ length: Number(process.env.UPLOAD_CHAOS_SEEDS ?? 12) }, (_, index) => 1_000 + index * 37);

describe("resumable uploads under random abuse", () => {
  test(`${seeds.length} random request sequences never damage or lose a file`, async () => {
    for (const seed of seeds) {
      await runSequence(seed);
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
  }, 60_000 + seeds.length * 20_000);
});

describe("resumable uploads and damage on disk", () => {
  test("a finished ID used for a different file stores the new file, not the old asset", async () => {
    const f = await fixture();
    const id = randomUUID();
    const first = bytesOf(40_000, 1);
    expect((await f.post(id, 0, first.length, first, digest(first))).body.asset.assetId).toBe(digest(first));
    // Same length, different bytes: only the digest tells them apart.
    const second = bytesOf(40_000, 2);
    const replaced = await f.post(id, 0, second.length, second, digest(second));
    expect(replaced.status).toBe(201);
    expect(replaced.body.asset.assetId).toBe(digest(second));
    // A different length needs no digest to be seen as another file.
    const third = bytesOf(50_000, 3);
    const part = await f.post(id, 0, third.length, third.subarray(0, 10_000));
    expect(part).toEqual({ status: 200, body: { offset: 10_000 } });
    expect((await f.post(id, 10_000, third.length, third.subarray(10_000))).body.asset.assetId).toBe(digest(third));
    // The same file again is still answered from the record.
    expect((await f.post(id, 0, third.length, third.subarray(0, 5))).body.asset.assetId).toBe(digest(third));
  });

  test("bytes whose record was lost are not continued as if they were this file's", async () => {
    const f = await fixture();
    const id = randomUUID();
    const old = bytesOf(60_000, 4);
    await f.post(id, 0, old.length, old.subarray(0, 30_000));
    await rm(f.record(id));
    expect((await f.status(id)).body).toEqual({ offset: 0 });
    // Another file of the same length, without a digest: the leftover bytes would pass unnoticed.
    const file = bytesOf(60_000, 5);
    const ahead = await f.post(id, 30_000, file.length, file.subarray(30_000));
    expect(ahead.status).toBe(409);
    expect(ahead.body.offset).toBe(0);
    const done = await f.post(id, 0, file.length, file);
    expect(done.body.asset.assetId).toBe(digest(file));
    expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
  });

  test("an unreadable record starts the upload over instead of failing it", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(60_000, 6);
    await f.post(id, 0, file.length, file.subarray(0, 30_000));
    for (const damage of ["", "{\"fileName\":", "null", "[]", "{\"fileName\":7,\"length\":\"x\"}"]) {
      await writeFile(f.record(id), damage);
      expect((await f.status(id)).body).toEqual({ offset: 0 });
      expect((await f.post(id, 0, file.length, file.subarray(0, 30_000))).body).toEqual({ offset: 30_000 });
    }
    expect((await f.post(id, 30_000, file.length, file.subarray(30_000))).body.asset.assetId).toBe(digest(file));
    expect(f.faults).toEqual([]);
  });

  test("held bytes longer than the file are thrown away, never stored", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(20_000, 7);
    await f.post(id, 0, file.length, file.subarray(0, 10_000));
    await appendFile(f.part(id), bytesOf(15_000, 8));
    expect((await f.status(id)).body).toEqual({ offset: 0 });
    expect((await f.post(id, 0, file.length, file)).body.asset.assetId).toBe(digest(file));
    expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
  });

  test("a body longer than the file, arriving in pieces, leaves none of its bytes behind", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(300_000, 13);
    expect((await f.post(id, 0, file.length, file.subarray(0, 50_000))).body).toEqual({ offset: 50_000 });
    // The first pieces fit and are written as they arrive; only the last shows the request is wrong.
    const tooLong = Buffer.concat([file.subarray(50_000), bytesOf(40_000, 14)]);
    const reply = await f.slow(id, 50_000, file.length, tooLong, { pauseMs: 15, piece: 32 * KIB }).reply;
    expect(reply?.status).toBe(400);
    expect(reply?.body.error.code).toBe("upload_overflow");
    expect((await f.status(id)).body).toEqual({ offset: 50_000 });
    expect((await stat(f.part(id))).size).toBe(50_000);
    expect((await f.post(id, 50_000, file.length, file.subarray(50_000))).body.asset.assetId).toBe(digest(file));
  });

  // The upload folder cleared under a running server (a cleanup script, a volume remounted).
  for (const cleared of ["the upload's file", "the whole upload folder"]) {
    test(`${cleared} removed while the last bytes arrive: the file is asked for again, nothing crashes`, async () => {
      const f = await fixture();
      const id = randomUUID();
      const file = bytesOf(80_000, 30);
      const uncaught: unknown[] = [];
      const note = (error: unknown) => void uncaught.push(error);
      process.on("uncaughtException", note);
      process.on("unhandledRejection", note);
      cleanups.push(() => { process.off("uncaughtException", note); process.off("unhandledRejection", note); });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const reply = f.app.assetUploads.append({
        id, offset: 0, length: file.length, fileName: "photo.bin", mimeType: "application/octet-stream",
        body: new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(file.subarray(0, 50_000));
            await gate;
            controller.enqueue(file.subarray(50_000));
            controller.close();
          },
        }),
      });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !(await stat(f.part(id)).then((entry) => entry.size >= 50_000, () => false))) {
        await Bun.sleep(5);
      }
      await rm(cleared === "the upload's file" ? f.part(id) : f.uploads, { recursive: true, force: true });
      release();
      // Every byte was received, none is held: the client is told to start again.
      expect(await reply).toEqual({ status: "mismatch", offset: 0 });
      await Bun.sleep(50);
      expect(uncaught).toEqual([]);
      expect((await f.status(id)).body).toEqual({ offset: 0 });
      const done = await f.post(id, 0, file.length, file);
      expect(done.status).toBe(201);
      expect(done.body.asset.assetId).toBe(digest(file));
      expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
      expect(f.faults).toEqual([]);
    }, 60_000);
  }

  test("a file removed between being measured and being written to is not continued at the wrong place", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(60_000, 31);
    expect((await f.post(id, 0, file.length, file.subarray(0, 30_000))).body).toEqual({ offset: 30_000 });
    // The file disappears right after the server looked at its size, once.
    const sessions = f.app.assetUploads as unknown as { held(id: string, record: unknown): Promise<number> };
    const measure = sessions.held.bind(sessions);
    let removed = false;
    sessions.held = async (upload, record) => {
      const size = await measure(upload, record);
      if (!removed) {
        removed = true;
        await rm(f.part(id));
      }
      return size;
    };
    // No digest: the second half written alone at the front would otherwise be stored as the file.
    const reply = await f.post(id, 30_000, file.length, file.subarray(30_000));
    expect(reply.status).toBe(409);
    expect(reply.body.offset).toBe(0);
    const done = await f.post(id, 0, file.length, file);
    expect(done.status).toBe(201);
    expect(done.body.asset.assetId).toBe(digest(file));
    expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
    expect(f.faults).toEqual([]);
  });

  test("held bytes that were damaged are caught by the digest when the file finishes", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(50_000, 9);
    await f.post(id, 0, file.length, file.subarray(0, 25_000), digest(file));
    const held = await readFile(f.part(id));
    held[100]! ^= 0x01;
    await writeFile(f.part(id), held);
    const refused = await f.post(id, 25_000, file.length, file.subarray(25_000), digest(file));
    expect(refused.status).toBe(422);
    expect(await stat(f.assets.contentPath(digest(file))).catch(() => null)).toBeNull();
    expect((await f.status(id)).body).toEqual({ offset: 0 });
    expect((await f.post(id, 0, file.length, file, digest(file))).body.asset.assetId).toBe(digest(file));
  });

  test.skipIf(process.getuid?.() === 0)("a folder that cannot be written fails the request, and the upload goes on once it can", async () => {
    const f = await fixture();
    const id = randomUUID();
    const file = bytesOf(90_000, 10);
    expect((await f.post(id, 0, file.length, file.subarray(0, 30_000))).body).toEqual({ offset: 30_000 });
    await chmod(f.uploads, 0o500);
    try {
      // What is already held can still be appended to; a new upload cannot be recorded.
      const blocked = await f.post(randomUUID(), 0, file.length, file.subarray(0, 10));
      expect(blocked.status).toBe(500);
    } finally {
      await chmod(f.uploads, 0o700);
    }
    expect((await f.status(id)).body).toEqual({ offset: 30_000 });
    expect((await f.post(id, 30_000, file.length, file.subarray(30_000))).body.asset.assetId).toBe(digest(file));
    expect(await f.leftovers()).toEqual([]);
  });
});

describe("resumable uploads and connections", () => {
  test("a connection that goes silent is ended by the server's idle timeout and its bytes are kept", async () => {
    let now = Date.now();
    const f = await fixture({ idleTimeout: 2, now: () => now });
    const id = randomUUID();
    const file = bytesOf(200_000, 11);
    const silent = f.slow(id, 0, file.length, file, { pauseMs: 1, silentAfter: 64 * KIB });
    // Nothing closes the connection from the client's side.
    const reply = await silent.reply;
    expect(reply === null || reply.status === 400, JSON.stringify(reply)).toBe(true);
    await Bun.sleep(200);
    // No request is left holding the upload: an expired one would otherwise never be dropped.
    now += 25 * 60 * 60_000;
    expect(await f.app.assetUploads.prune()).toBe(1);
    now -= 25 * 60 * 60_000;
    expect(await f.leftovers()).toEqual([]);
    expect(f.faults).toEqual([]);
  }, 30_000);

  test("a silent connection's bytes are there for the request that follows it", async () => {
    const f = await fixture({ idleTimeout: 30 });
    const id = randomUUID();
    const file = bytesOf(300_000, 12);
    const silent = f.slow(id, 0, file.length, file, { pauseMs: 1, silentAfter: 96 * KIB });
    // Wait for the server to have written some of it, without asking (asking ends the writer).
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(await stat(join(f.uploads, `${id}.part`)).then((entry) => entry.size > 0, () => false))) {
      await Bun.sleep(10);
    }
    await Bun.sleep(100);
    // The client gave up on the silent request and asks, while that connection is still open.
    const stands = await f.status(id);
    expect(stands.body.offset).toBeGreaterThan(0);
    expect(stands.body.offset).toBeLessThanOrEqual(96 * KIB);
    const done = await f.post(id, stands.body.offset, file.length, file.subarray(stands.body.offset), digest(file));
    expect(done.body.asset.assetId).toBe(digest(file));
    silent.drop();
    expect(f.faults).toEqual([]);
  }, 60_000);

  test("a request whose body never finishes closing does not hold up the requests after it", async () => {
    const f = await fixture();
    const file = bytesOf(90_000, 40);
    const never = new Promise<void>(() => undefined);
    const within = async <T>(work: Promise<T>, what: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer in 5 s`)), 5_000); });
      try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
    };
    /** A body that delivers `sent` bytes, then nothing, and whose cancellation never completes. */
    const stuck = (sent: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) { if (sent.length > 0) controller.enqueue(sent); },
      pull() { return never; },
      cancel() { return never; },
    });
    const common = { length: file.length, fileName: "photo.bin", mimeType: "application/octet-stream" };

    // Part-way through a write.
    const id = randomUUID();
    const first = f.app.assetUploads.append({ ...common, id, offset: 0, body: stuck(file.subarray(0, 40_000)) }).catch((error) => error);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(await stat(f.part(id)).then((entry) => entry.size >= 40_000, () => false))) {
      await Bun.sleep(5);
    }
    expect(await within(f.app.assetUploads.status(id), "status behind a stuck writer")).toEqual({ status: "partial", offset: 40_000 });
    expect(await within(first, "the stuck writer itself")).toMatchObject({ code: "upload_superseded" });
    // Refused for starting past what is held.
    expect(await within(
      f.app.assetUploads.append({ ...common, id, offset: 70_000, body: stuck(file.subarray(70_000)) }), "a request ahead of the offset"
    )).toEqual({ status: "mismatch", offset: 40_000 });
    const done = await within(f.post(id, 40_000, file.length, file.subarray(40_000)), "the rest of the file");
    expect(done.body.asset.assetId).toBe(digest(file));
    // Already stored, and sent again.
    expect(await within(
      f.app.assetUploads.append({ ...common, id, offset: 0, body: stuck(file) }), "a finished upload sent again"
    )).toMatchObject({ status: "complete" });
    // Refused before anything is read.
    expect(await within(
      f.app.assetUploads.append({ ...common, id: randomUUID(), offset: 0, length: 900_000_000, body: stuck(file) }).catch((error) => error),
      "a file over the limit"
    )).toMatchObject({ code: "asset_too_large" });
    expect((await within(f.status(id), "status afterwards")).status).toBe(201);
    expect(f.faults).toEqual([]);
  }, 60_000);

  // One request at a time writes an upload. A newer one waits until the one before it has
  // written its last byte, so the offset it reports or continues from is final.
  test("nothing is written to an upload after a later request has reported its offset", async () => {
    const f = await fixture();
    const piece = bytesOf(1024 * 1024, 41);
    const length = 24 * 1024 * 1024;
    let late = 0;
    for (let round = 0; round < 60; round += 1) {
      const id = randomUUID();
      let produced = 0;
      // Bytes as fast as the server takes them, so its writer is nearly always mid-write.
      const writing = f.app.assetUploads.append({
        id, offset: 0, length, fileName: "clip.bin", mimeType: "application/octet-stream",
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (produced >= length) return controller.close();
            produced += piece.length;
            controller.enqueue(piece);
          },
        }, { highWaterMark: 0 }),
      }).catch(() => null);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !(await stat(f.part(id)).then((entry) => entry.size >= piece.length, () => false))) {
        await Bun.sleep(1);
      }
      const reported = await f.app.assetUploads.status(id);
      if (reported.status === "partial") {
        const at = (await stat(f.part(id)).catch(() => null))?.size ?? 0;
        await Bun.sleep(15);
        const after = (await stat(f.part(id)).catch(() => null))?.size ?? 0;
        if (at !== reported.offset || after !== reported.offset) late += 1;
      }
      await writing;
      await f.app.assetUploads.discard(id);
    }
    expect(late).toBe(0);
    expect(await f.leftovers()).toEqual([]);
    expect(f.faults).toEqual([]);
  }, 240_000);

  // Each request for an upload ends the one before it, so clients that answered "a newer request
  // took over" by asking again at once could keep ending each other. Both apps wait before
  // trying again (1 s and up); here the waits are scaled down.
  test("six clients pushing the same upload at once still finish it, undamaged", async () => {
    const f = await fixture();
    for (let round = 0; round < 4; round += 1) {
      const id = randomUUID();
      const file = bytesOf(400_000 + round, 20 + round);
      const sha = round % 2 ? digest(file) : undefined;
      const results = await Promise.all(Array.from({ length: 6 }, async (_, client) => {
        const own = seeded(1_000 + round * 10 + client);
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const stands = await f.status(id);
          if (stands.status === 201) return stands.body.asset.assetId as string;
          const offset = stands.body.offset as number;
          const count = 1 + own.int(Math.min(file.length - offset, 64 * KIB));
          const reply = await f.post(id, offset, file.length, file.subarray(offset, offset + count), sha);
          if (reply.status === 201) return reply.body.asset.assetId as string;
          expect([200, 409], JSON.stringify(reply)).toContain(reply.status);
          if (reply.status === 409) await Bun.sleep(10 + own.int(150));
        }
        throw new Error("did not finish");
      }));
      expect(new Set(results)).toEqual(new Set([digest(file)]));
      expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
    }
    expect(f.faults).toEqual([]);
    expect(await f.leftovers()).toEqual([]);
  }, 60_000);

  test("sixty uploads at once over connections that keep dropping all arrive whole", async () => {
    const f = await fixture();
    const files = Array.from({ length: 60 }, (_, index) => bytesOf(30_000 + index * 4_001, 100 + index));
    await Promise.all(files.map(async (file, index) => {
      const random = seeded(5_000 + index);
      const id = randomUUID();
      const sha = index % 3 ? digest(file) : undefined;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const stands = await f.status(id);
        if (stands.status === 201) return;
        const offset = stands.body.offset as number;
        const count = 1 + random.int(Math.min(file.length - offset, 48 * KIB));
        if (random.chance(0.35)) {
          await f.cut(id, offset, file.length, file.length - offset, file.subarray(offset, offset + count), random.int(20));
          continue;
        }
        const from = random.chance(0.2) ? random.int(offset + 1) : offset;
        const reply = await f.post(id, from, file.length, file.subarray(from, offset + count), sha);
        expect([200, 201, 409], JSON.stringify(reply)).toContain(reply.status);
      }
      throw new Error(`upload ${index} did not finish`);
    }));
    for (const file of files) {
      expect((await readFile(f.assets.contentPath(digest(file)))).equals(file)).toBe(true);
    }
    expect(f.faults).toEqual([]);
    expect(await f.leftovers()).toEqual([]);
  }, 120_000);
});

describe("resumable uploads and a server process that dies", () => {
  const launch = async (root: string) => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures", "asset-upload-server.ts")], {
      env: { ...process.env, ASSET_UPLOAD_ROOT: root },
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("upload server did not start");
      text += Buffer.from(value).toString("utf8");
    }
    reader.releaseLock();
    const port = Number(text.trim().split("\n")[0]);
    return {
      ...clientFor(port),
      async kill() {
        child.kill("SIGKILL");
        await child.exited;
      },
    };
  };

  /** Every stored file is exactly one of the files sent: a kill never leaves a damaged asset. */
  const storeIsSound = async (root: string, sent: Buffer[]) => {
    const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
    for (const file of sent) {
      const stored = await readFile(assets.contentPath(digest(file))).catch(() => null);
      if (stored) expect(stored.equals(file), "a stored file differs from what was sent").toBe(true);
    }
    return assets;
  };

  test("killed at random moments mid-upload, the next process continues from what reached the disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "openteam-upload-kill-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const random = seeded(Number(process.env.UPLOAD_CHAOS_SEED ?? 4242));
    const sent: Buffer[] = [];
    let resumed = 0;
    for (let round = 0; round < 8; round += 1) {
      const file = bytesOf(600_000 + random.int(400_000), 200 + round);
      sent.push(file);
      const id = randomUUID();
      const sha = round % 2 ? digest(file) : undefined;
      let server = await launch(root);
      cleanups.push(() => server.kill());
      // The body trickles in; the process dies somewhere along the way.
      const writing = server.slow(id, 0, file.length, file, { pauseMs: 12, piece: 8 * KIB, sha256: sha });
      const part = join(root, "assets", "uploads", `${id}.part`);
      if (round % 4 === 3) {
        // Killed at any moment, perhaps before a byte was written.
        await Bun.sleep(random.int(400));
      } else {
        // Killed once some of the file is on disk, however slow this machine is today.
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && !(await stat(part).then((entry) => entry.size > 0, () => false))) {
          await Bun.sleep(5);
        }
        await Bun.sleep(random.int(400));
      }
      await server.kill();
      expect(await writing.reply).toBeNull();
      const held = await readFile(part).catch(() => Buffer.alloc(0));
      expect(held.equals(file.subarray(0, held.length)), "bytes on disk are not the file's first bytes").toBe(true);

      server = await launch(root);
      cleanups.push(() => server.kill());
      const stands = await server.status(id);
      expect(stands.status).toBe(200);
      expect(stands.body.offset).toBe(held.length);
      if (held.length > 0) resumed += 1;
      expect(await finishPolitely(server, id, file, sha, random)).toBe(digest(file));
      await server.kill();
      await storeIsSound(root, sent);
    }
    // The point of the test: kills that land after bytes were written, and those bytes counting.
    expect(resumed).toBeGreaterThanOrEqual(5);
  }, 240_000);

  test("killed while storing the finished file, the next process stores it without a second upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "openteam-upload-kill-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const random = seeded(Number(process.env.UPLOAD_CHAOS_SEED ?? 99));
    const sent: Buffer[] = [];
    for (let round = 0; round < 8; round += 1) {
      // Big enough that storing it takes a while.
      const file = bytesOf(24 * KIB * KIB + round, 300 + round);
      sent.push(file);
      const id = randomUUID();
      let server = await launch(root);
      cleanups.push(() => server.kill());
      const head = file.length - 1_000;
      expect((await server.post(id, 0, file.length, file.subarray(0, head))).body).toEqual({ offset: head });
      // The last bytes arrive and the process dies before, during or just after storing the file.
      const last = server.post(id, head, file.length, file.subarray(head), digest(file)).catch(() => null);
      await Bun.sleep(random.int(120));
      await server.kill();
      await last;
      const assets = await storeIsSound(root, sent);

      server = await launch(root);
      cleanups.push(() => server.kill());
      const stands = await server.status(id);
      // Either every byte had arrived, and asking finishes the file, or the tail is sent again.
      if (stands.status === 200) {
        expect(stands.body.offset).toBeGreaterThanOrEqual(head);
        expect(stands.body.offset).toBeLessThan(file.length);
      }
      expect(await finishPolitely(server, id, file, digest(file), random)).toBe(digest(file));
      expect((await readFile(assets.contentPath(digest(file)))).equals(file)).toBe(true);
      await server.kill();
    }
    await storeIsSound(root, sent);
  }, 180_000);
});
