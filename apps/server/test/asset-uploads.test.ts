import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { AssetStore, AssetUploadSessions, MAX_ASSET_UPLOAD_SESSIONS } from "@openteam/messaging";
import { errorResponse } from "../src/http";
import { clientRoutes } from "../src/routes/client";
import type { RouteContext } from "../src/routes/context";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A file whose every byte depends on its position, so a misplaced chunk changes the digest. */
const bytesOf = (length: number, seed = 7) => {
  const bytes = Buffer.alloc(length);
  let state = seed;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[index] = state >>> 16;
  }
  return bytes;
};
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Waits until the server has written this much of an upload, without asking it (asking ends the writer). */
const written = async (uploads: string, id: string, bytes: number) => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const size = await stat(join(uploads, `${id}.part`)).then((entry) => entry.size, () => 0);
    if (size >= bytes) return;
    await Bun.sleep(10);
  }
  throw new Error(`The server never wrote ${bytes} bytes of ${id}`);
};

const fixture = async (options: { ttlMs?: number; now?: () => number } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "openteam-asset-uploads-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
  const assetUploads = new AssetUploadSessions(assets, options);
  const prefetched: string[] = [];
  const app = {
    assetUploads,
    prefetchVoiceNote: (asset: { assetId: string }) => void prefetched.push(asset.assetId),
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
      try {
        return (
          (await clientRoutes({ app, request, url, path, authMode: "disabled", authenticatedSessionId: null } as unknown as RouteContext))
          ?? new Response("Not found", { status: 404 })
        );
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
  cleanups.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}/api/v0/asset-uploads`;
  const post = async (
    id: string,
    offset: number,
    length: number,
    body: Uint8Array,
    extra: { sha256?: string; name?: string; type?: string; headers?: Record<string, string> } = {}
  ) => {
    const query = new URLSearchParams({ offset: String(offset), length: String(length) });
    if (extra.sha256) query.set("sha256", extra.sha256);
    const response = await fetch(`${base}/${id}?${query}`, {
      method: "POST",
      body: body as unknown as BodyInit,
      headers: {
        "content-type": extra.type ?? "application/octet-stream",
        "x-file-name": encodeURIComponent(extra.name ?? "photo.bin"),
        ...extra.headers,
      },
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const status = async (id: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/${id}`, { headers });
    return { status: response.status, body: (await response.json()) as any };
  };
  /** Sends the request's headers and only `sent` bytes of a body declared as `declared`, then drops the connection. */
  /** `kept`: hold the connection until the server has written this many bytes, however slow the machine. */
  const cutOff = (id: string, offset: number, length: number, declared: number, sent: Uint8Array, kept = 0) =>
    new Promise<void>((resolve, reject) => {
      const socket = connect(server.port!, "127.0.0.1", () => {
        socket.write(
          `POST /api/v0/asset-uploads/${id}?offset=${offset}&length=${length} HTTP/1.1\r\n`
            + `host: 127.0.0.1\r\ncontent-type: application/octet-stream\r\nx-file-name: photo.bin\r\n`
            + `content-length: ${declared}\r\n\r\n`
        );
        socket.write(sent, () => {
          const wait = kept > 0 ? written(join(root, "assets", "uploads"), id, kept) : Bun.sleep(150);
          void wait.then(() => { socket.destroy(); resolve(); }, reject);
        });
      });
      socket.on("error", reject);
    });
  return { root, assets, assetUploads, prefetched, base, post, status, cutOff, uploads: join(root, "assets", "uploads") };
};

describe("resumable attachment uploads", () => {
  test("the server advertises them", () => {
    expect(CLIENT_CAPABILITIES.resumableUploads).toBe(true);
  });

  test("a file sent in one request is stored like any other upload", async () => {
    const f = await fixture();
    const file = bytesOf(40_000);
    const id = randomUUID();
    const done = await f.post(id, 0, file.length, file, { name: "Résumé final.txt", type: "text/plain" });
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ offset: file.length, asset: { assetId: digest(file), byteSize: file.length, fileName: "Résumé final.txt" } });
    expect(await readFile(f.assets.contentPath(digest(file)))).toEqual(file);
    // Nothing of the upload is left but its record.
    expect((await readdir(f.uploads)).filter((entry) => entry.endsWith(".part"))).toEqual([]);
  });

  test("a file sent in many requests arrives whole, and reports its offset after each", async () => {
    const f = await fixture();
    const file = bytesOf(300_001);
    const id = randomUUID();
    let offset = 0;
    for (const size of [1, 4_096, 65_536, 100_000, 130_368]) {
      const reply = await f.post(id, offset, file.length, file.subarray(offset, offset + size));
      offset += size;
      expect(reply.body.offset).toBe(offset);
      expect(reply.status).toBe(offset === file.length ? 201 : 200);
      if (offset < file.length) expect(reply.body.asset).toBeUndefined();
      else expect(reply.body.asset.assetId).toBe(digest(file));
    }
    expect(await readFile(f.assets.contentPath(digest(file)))).toEqual(file);
  });

  test("an unknown upload stands at zero, and a partial one at what it holds", async () => {
    const f = await fixture();
    const id = randomUUID();
    expect(await f.status(id)).toEqual({ status: 200, body: { offset: 0 } });
    const file = bytesOf(10_000);
    await f.post(id, 0, file.length, file.subarray(0, 2_500));
    expect(await f.status(id)).toEqual({ status: 200, body: { offset: 2_500 } });
  });

  test("a request past the server's offset is refused with the offset to continue from", async () => {
    const f = await fixture();
    const file = bytesOf(10_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 1_000));
    const gap = await f.post(id, 4_000, file.length, file.subarray(4_000));
    expect(gap.status).toBe(409);
    expect(gap.body).toMatchObject({ error: { code: "upload_offset_mismatch" }, offset: 1_000 });
    // Nothing from the refused request was kept.
    expect((await f.status(id)).body.offset).toBe(1_000);
    const rest = await f.post(id, 1_000, file.length, file.subarray(1_000));
    expect(rest.status).toBe(201);
    expect(rest.body.asset.assetId).toBe(digest(file));
  });

  test("a request that starts before the server's offset skips what the server already holds", async () => {
    const f = await fixture();
    const file = bytesOf(50_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 30_000));
    // The client only heard about the first 10,000 and sends from there.
    const overlap = await f.post(id, 10_000, file.length, file.subarray(10_000, 40_000));
    expect(overlap).toEqual({ status: 200, body: { offset: 40_000 } });
    // A repeat that adds nothing leaves the upload where it was.
    const repeat = await f.post(id, 0, file.length, file.subarray(0, 20_000));
    expect(repeat).toEqual({ status: 200, body: { offset: 40_000 } });
    const done = await f.post(id, 35_000, file.length, file.subarray(35_000));
    expect(done.status).toBe(201);
    expect(done.body.asset.assetId).toBe(digest(file));
  });

  test("bytes received before a connection drops are kept", async () => {
    const f = await fixture();
    const file = bytesOf(200_000);
    const id = randomUUID();
    await f.cutOff(id, 0, file.length, file.length, file.subarray(0, 70_000), 1);
    // The status request ends the cut-off one, so the offset is settled.
    const after = await f.status(id);
    expect(after.status).toBe(200);
    expect(after.body.offset).toBeGreaterThan(0);
    expect(after.body.offset).toBeLessThanOrEqual(70_000);
    const held = after.body.offset as number;
    expect(await readFile(join(f.uploads, `${id}.part`))).toEqual(file.subarray(0, held));
    const done = await f.post(id, held, file.length, file.subarray(held));
    expect(done.status).toBe(201);
    expect(done.body.asset.assetId).toBe(digest(file));
  });

  test("survives being dropped again and again at random points", async () => {
    const f = await fixture();
    const file = bytesOf(400_000, 99);
    const id = randomUUID();
    let random = 12345;
    const next = (limit: number) => {
      random = (random * 1103515245 + 12345) & 0x7fffffff;
      return random % limit;
    };
    let held = 0;
    for (let round = 0; round < 12 && held < file.length; round += 1) {
      // The client resumes from the offset it was told, or sometimes from an older one.
      const from = Math.max(0, held - (round % 3 === 0 ? next(20_000) : 0));
      const remaining = file.length - from;
      await f.cutOff(id, from, file.length, remaining, file.subarray(from, from + 1 + next(Math.min(remaining, 60_000))));
      const now = (await f.status(id)).body.offset as number;
      expect(now).toBeGreaterThanOrEqual(held);
      held = now;
    }
    const done = await f.post(id, held, file.length, file.subarray(held));
    expect(done.status).toBe(201);
    expect(done.body.asset.assetId).toBe(digest(file));
    expect(await readFile(f.assets.contentPath(digest(file)))).toEqual(file);
  });

  test("a new request for an upload ends the one still writing it", async () => {
    const f = await fixture();
    const file = bytesOf(100_000);
    const id = randomUUID();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    // A request whose body stalls after its first bytes.
    const stalled = f.assetUploads.append({
      id, offset: 0, length: file.length, fileName: "photo.bin", mimeType: "application/octet-stream",
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(file.subarray(0, 20_000)); },
        pull() { return hold; },
      }),
    });
    const refused = stalled.then(() => null, (error) => error as { code?: string; status?: number });
    await written(f.uploads, id, 20_000);
    expect((await f.status(id)).body.offset).toBe(20_000);
    expect(await refused).toMatchObject({ code: "upload_superseded", status: 409 });
    release();
    const done = await f.post(id, 20_000, file.length, file.subarray(20_000));
    expect(done.status).toBe(201);
    expect(done.body.asset.assetId).toBe(digest(file));
  });

  test("two requests racing for the same bytes store them once", async () => {
    const f = await fixture();
    const file = bytesOf(120_000);
    const id = randomUUID();
    const replies = await Promise.all([
      f.post(id, 0, file.length, file),
      f.post(id, 0, file.length, file),
      f.post(id, 0, file.length, file),
    ]);
    // Each is superseded, finishes the file, or finds it finished: never a damaged file.
    for (const reply of replies) expect([201, 409]).toContain(reply.status);
    const settled = await f.status(id);
    const final = settled.body.asset ? settled : await f.post(id, settled.body.offset, file.length, file.subarray(settled.body.offset));
    expect(final.body.asset.assetId).toBe(digest(file));
    expect(await readFile(f.assets.contentPath(digest(file)))).toEqual(file);
  });

  test("a finished upload answers again with its asset, for a client that missed the reply", async () => {
    const f = await fixture();
    const file = bytesOf(9_000);
    const id = randomUUID();
    const first = await f.post(id, 0, file.length, file);
    expect(await f.status(id)).toEqual({ status: 201, body: first.body });
    expect(await f.post(id, 0, file.length, file)).toEqual({ status: 201, body: first.body });
    expect(await f.post(id, file.length, file.length, new Uint8Array())).toEqual({ status: 201, body: first.body });
  });

  test("every byte arrived but the reply was lost: asking for the status finishes the file", async () => {
    const f = await fixture();
    const file = bytesOf(30_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 10_000));
    // The last bytes land without the finishing step running, as when the server stops mid-request.
    await writeFile(join(f.uploads, `${id}.part`), file);
    const settled = await f.status(id);
    expect(settled.status).toBe(201);
    expect(settled.body.asset.assetId).toBe(digest(file));
  });

  test("an upload continues after the server restarts", async () => {
    const f = await fixture();
    const file = bytesOf(80_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 33_000));
    const restarted = new AssetUploadSessions(f.assets);
    expect(await restarted.status(id)).toEqual({ status: "partial", offset: 33_000 });
    const done = await restarted.append({
      id, offset: 33_000, length: file.length, fileName: "photo.bin", mimeType: "application/octet-stream",
      body: new Response(file.subarray(33_000)).body,
    });
    expect(done).toMatchObject({ status: "complete", asset: { assetId: digest(file) } });
  });

  test("a digest that doesn't match the finished file starts the upload over", async () => {
    const f = await fixture();
    const file = bytesOf(20_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 5_000), { sha256: digest(file) });
    const damaged = Buffer.from(file.subarray(5_000));
    damaged[100] = (damaged[100] ?? 0) ^ 0xff;
    const refused = await f.post(id, 5_000, file.length, damaged, { sha256: digest(file) });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("upload_corrupt");
    expect((await f.status(id)).body).toEqual({ offset: 0 });
    const again = await f.post(id, 0, file.length, file, { sha256: digest(file) });
    expect(again.status).toBe(201);
    // A matching digest in upper case is the same digest.
    const other = randomUUID();
    expect((await f.post(other, 0, file.length, file, { sha256: digest(file).toUpperCase() })).status).toBe(201);
  });

  test("the same ID for a different file starts a new upload", async () => {
    const f = await fixture();
    const id = randomUUID();
    const first = bytesOf(10_000, 1);
    await f.post(id, 0, first.length, first.subarray(0, 6_000));
    const second = bytesOf(12_000, 2);
    expect(await f.post(id, 6_000, second.length, second.subarray(6_000))).toMatchObject({ status: 409, body: { offset: 0 } });
    const done = await f.post(id, 0, second.length, second);
    expect(done.body.asset.assetId).toBe(digest(second));
  });

  test("refuses malformed requests and keeps nothing from them", async () => {
    const f = await fixture();
    const file = bytesOf(1_000);
    const id = randomUUID();
    expect((await f.post("not-a-uuid", 0, file.length, file)).body.error.code).toBe("invalid_upload_id");
    expect((await f.post(id, 0, 0, new Uint8Array())).body.error.code).toBe("invalid_upload");
    expect((await f.post(id, 2_000, file.length, file)).body.error.code).toBe("invalid_upload");
    expect((await f.post(id, 0, file.length, file, { sha256: "abc" })).body.error.code).toBe("invalid_upload");
    expect((await f.post(id, 0, file.length, file, { name: "../escape.txt" })).body.error.code).toBe("invalid_asset_filename");
    const missing = await fetch(`${f.base}/${id}?length=${file.length}`, { method: "POST", body: file as unknown as BodyInit, headers: { "x-file-name": "a.bin" } });
    expect(((await missing.json()) as any).error.code).toBe("invalid_upload");
    // More bytes than the declared length: refused, and the earlier bytes stay as they were.
    await f.post(id, 0, file.length, file.subarray(0, 400));
    const overflow = await f.post(id, 400, file.length, Buffer.concat([file.subarray(400), Buffer.from("extra")]));
    expect(overflow.status).toBe(400);
    expect(overflow.body.error.code).toBe("upload_overflow");
    expect((await f.status(id)).body).toEqual({ offset: 400 });
    expect((await f.post(id, 400, file.length, file.subarray(400))).status).toBe(201);
  });

  test("enforces the size limit for the file's kind before reading any bytes", async () => {
    const f = await fixture();
    const limit = CLIENT_CAPABILITIES.uploads.maxRegularBytes;
    const tooLarge = await f.post(randomUUID(), 0, limit + 1, bytesOf(10), { name: "big.zip" });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe("asset_too_large");
    // The same length is allowed for a video.
    const video = await f.post(randomUUID(), 0, limit + 1, bytesOf(10), { name: "clip.mp4", type: "video/mp4" });
    expect(video).toEqual({ status: 200, body: { offset: 10 } });
    expect((await readdir(f.uploads)).filter((entry) => entry.endsWith(".json")).length).toBe(1);
  });

  test("a discarded upload is forgotten", async () => {
    const f = await fixture();
    const file = bytesOf(5_000);
    const id = randomUUID();
    await f.post(id, 0, file.length, file.subarray(0, 2_000));
    const response = await fetch(`${f.base}/${id}`, { method: "DELETE" });
    expect(response.status).toBe(204);
    expect(await readdir(f.uploads)).toEqual([]);
    expect((await f.status(id)).body).toEqual({ offset: 0 });
  });

  test("uploads nobody has touched for a day are dropped; active ones are kept", async () => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    const stale = randomUUID();
    const fresh = randomUUID();
    const finished = randomUUID();
    await f.post(stale, 0, 9_000, bytesOf(3_000));
    await f.post(fresh, 0, 9_000, bytesOf(3_000));
    await f.post(finished, 0, 500, bytesOf(500, 3));
    const old = new Date(now - 25 * 60 * 60_000);
    for (const name of [`${stale}.part`, `${stale}.json`, `${finished}.json`]) await utimes(join(f.uploads, name), old, old);
    expect(await f.assetUploads.prune()).toBe(2);
    expect((await readdir(f.uploads)).sort()).toEqual([`${fresh}.json`, `${fresh}.part`].sort());
    // Writing to an upload keeps it alive.
    for (const name of [`${fresh}.part`, `${fresh}.json`]) await utimes(join(f.uploads, name), old, old);
    await f.post(fresh, 3_000, 9_000, bytesOf(9_000).subarray(3_000, 4_000));
    expect(await f.assetUploads.prune()).toBe(0);
    now += 25 * 60 * 60_000;
    expect(await f.assetUploads.prune()).toBe(1);
  });

  test("a finished upload whose asset the store pruned is uploaded again", async () => {
    const f = await fixture();
    const file = bytesOf(4_000);
    const id = randomUUID();
    const first = await f.post(id, 0, file.length, file);
    const old = new Date(Date.now() - 48 * 60 * 60_000);
    for (const suffix of ["blob", "json"]) await utimes(join(f.root, "assets", `${first.body.asset.assetId}.${suffix}`), old, old);
    expect(await f.assets.prune(new Set())).toBe(1);
    expect((await f.status(id)).body).toEqual({ offset: 0 });
    expect((await f.post(id, 0, file.length, file)).status).toBe(201);
    expect((await stat(f.assets.contentPath(digest(file)))).size).toBe(file.length);
  });

  test("refuses new uploads past the limit, after dropping expired ones", async () => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(f.uploads, { recursive: true });
    const record = JSON.stringify({ fileName: "a.bin", mimeType: "application/octet-stream", length: 10 });
    const ids = Array.from({ length: MAX_ASSET_UPLOAD_SESSIONS }, () => randomUUID());
    await Promise.all(ids.map((id) => writeFile(join(f.uploads, `${id}.json`), record)));
    const refused = await f.post(randomUUID(), 0, 10, bytesOf(5));
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe("too_many_uploads");
    // An upload already open is still served.
    expect((await f.post(ids[0]!, 0, 10, bytesOf(5))).status).toBe(200);
    now += 25 * 60 * 60_000;
    expect((await f.post(randomUUID(), 0, 10, bytesOf(5))).status).toBe(200);
  }, 60_000);

  test("finished uploads make room for new ones, oldest first", async () => {
    const f = await fixture();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(f.uploads, { recursive: true });
    // A day of heavy use: every slot holds an upload that finished within the last hours.
    const file = bytesOf(2_000);
    const stored = await f.post(randomUUID(), 0, file.length, file);
    expect(stored.status).toBe(201);
    const record = JSON.stringify({
      fileName: "a.bin", mimeType: "application/octet-stream", length: file.length, asset: stored.body.asset,
    });
    const ids = Array.from({ length: MAX_ASSET_UPLOAD_SESSIONS }, () => randomUUID());
    await Promise.all(ids.map(async (id, index) => {
      await writeFile(join(f.uploads, `${id}.json`), record);
      const touched = new Date(Date.now() - (ids.length - index) * 1_000);
      await utimes(join(f.uploads, `${id}.json`), touched, touched);
    }));
    // One upload is still in progress; it must survive whatever is dropped.
    const unfinished = ids[0]!;
    await writeFile(join(f.uploads, `${unfinished}.json`), JSON.stringify({
      fileName: "b.bin", mimeType: "application/octet-stream", length: 9_000,
    }));
    await writeFile(join(f.uploads, `${unfinished}.part`), bytesOf(9_000).subarray(0, 3_000));

    const next = bytesOf(5_000);
    const accepted = await f.post(randomUUID(), 0, next.length, next);
    expect(accepted.status).toBe(201);
    expect((await f.status(unfinished)).body).toEqual({ offset: 3_000 });
    // The newest finished upload still answers; the oldest was dropped and reads as unknown.
    expect((await f.status(ids.at(-1)!)).status).toBe(201);
    expect((await f.status(ids[1]!)).body).toEqual({ offset: 0 });
    // A client that asks about a dropped one sends the file again and gets the same asset.
    const again = await f.post(ids[1]!, 0, file.length, file);
    expect(again.status).toBe(201);
    expect(again.body.asset.assetId).toBe(stored.body.asset.assetId);
  }, 60_000);

  test("a finished voice note starts transcribing; an unfinished one does not", async () => {
    const f = await fixture();
    const file = bytesOf(6_000);
    const id = randomUUID();
    const voice = { headers: { "x-openteam-voice-note": "1" }, name: "voice-note.m4a", type: "audio/mp4" };
    await f.post(id, 0, file.length, file.subarray(0, 3_000), voice);
    expect(f.prefetched).toEqual([]);
    await f.post(id, 3_000, file.length, file.subarray(3_000), voice);
    expect(f.prefetched).toEqual([digest(file)]);
  });

  test("a voice note that finishes on a status request starts transcribing too", async () => {
    const f = await fixture();
    const file = bytesOf(6_000);
    const id = randomUUID();
    const voice = { "x-openteam-voice-note": "1" };
    await f.post(id, 0, file.length, file.subarray(0, 3_000), { headers: voice, name: "voice-note.m4a", type: "audio/mp4" });
    // The last bytes land without the finishing step running: the reply to them was lost.
    await writeFile(join(f.uploads, `${id}.part`), file);
    expect((await f.status(id, voice)).status).toBe(201);
    expect(f.prefetched).toEqual([digest(file)]);
    // Any other file that finishes this way is not transcribed.
    const other = bytesOf(6_000, 3);
    const otherId = randomUUID();
    await f.post(otherId, 0, other.length, other.subarray(0, 3_000));
    await writeFile(join(f.uploads, `${otherId}.part`), other);
    expect((await f.status(otherId)).status).toBe(201);
    expect(f.prefetched).toEqual([digest(file)]);
  });

  test("a finished file the store cannot take is refused by name, and not read again on every request", async () => {
    let clock = 1_000_000;
    const f = await fixture({ now: () => clock });
    const file = bytesOf(40_000);
    const id = randomUUID();
    const ingest = f.assets.ingestStream.bind(f.assets);
    let tries = 0;
    let broken = true;
    f.assets.ingestStream = async (input) => {
      tries += 1;
      if (broken) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return ingest(input);
    };
    const logged = console.error;
    console.error = () => undefined;
    try {
      const refused = await f.post(id, 0, file.length, file);
      expect(refused.status).toBe(500);
      expect(refused.body.error.code).toBe("upload_store_failed");
      expect(tries).toBe(1);
      // Asked again at once, by a status request or by sending the last piece again: the
      // same answer, without reading the file again.
      expect((await f.status(id)).body.error.code).toBe("upload_store_failed");
      expect((await f.post(id, file.length, file.length, new Uint8Array())).body.error.code).toBe("upload_store_failed");
      expect(tries).toBe(1);
      // Later the store is tried again; the bytes were kept, so nothing is sent again.
      clock += 10_000;
      expect((await f.status(id)).status).toBe(500);
      expect(tries).toBe(2);
      broken = false;
      clock += 10_000;
      const stored = await f.status(id);
      expect(stored.status).toBe(201);
      expect(stored.body.asset.assetId).toBe(digest(file));
      expect(tries).toBe(3);
    } finally {
      console.error = logged;
    }
  });

  test("a refusal to store is forgotten with the upload it was about", async () => {
    const f = await fixture();
    const file = bytesOf(20_000);
    const id = randomUUID();
    const ingest = f.assets.ingestStream.bind(f.assets);
    let broken = true;
    f.assets.ingestStream = async (input) => {
      if (broken) throw new ApiError(409, "asset_corrupt", "Attachment metadata is corrupt");
      return ingest(input);
    };
    // The store's own refusal reaches the client as it is.
    expect((await f.post(id, 0, file.length, file)).body.error.code).toBe("asset_corrupt");
    broken = false;
    // The same ID for a different file is a new upload, with no memory of the old answer.
    const other = bytesOf(21_000, 5);
    const stored = await f.post(id, 0, other.length, other);
    expect(stored.status).toBe(201);
    expect(stored.body.asset.assetId).toBe(digest(other));
  });

  test("an image keeps its detected type and size when it arrives in pieces", async () => {
    const f = await fixture();
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(3, 16);
    png.writeUInt32BE(2, 20);
    const id = randomUUID();
    await f.post(id, 0, png.length, png.subarray(0, 10), { name: "shot.png", type: "application/octet-stream" });
    const done = await f.post(id, 10, png.length, png.subarray(10), { name: "shot.png", type: "application/octet-stream" });
    expect(done.body.asset).toMatchObject({ mimeType: "image/png", kind: "image", width: 3, height: 2 });
  });
});
