import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore } from "../../../../packages/messaging/src/asset-store";
import { AssetUploadSessions } from "../../../../packages/messaging/src/asset-upload-sessions";
import { errorResponse } from "../../../server/src/http";
import { clientRoutes } from "../../../server/src/routes/client";
import type { RouteContext } from "../../../server/src/routes/context";
import { SocketXHR, sockets } from "./socket-xhr";

// The desktop uploader against the server's own upload routes, over real sockets and in real
// time. A proxy between them slows uploads, drops their connections part-way and goes silent.
// (resumable-upload.ts covers the uploader's rules against a stand-in server on virtual time;
// this file checks that the two real halves agree.)

const KIB = 1024;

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

// The server: the real routes over a throwaway asset folder.
const root = mkdtempSync(join(tmpdir(), "openteam-desktop-upload-"));
const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
const assetUploads = new AssetUploadSessions(assets);
const prefetched: string[] = [];
const app = { assetUploads, prefetchVoiceNote: (asset: { assetId: string }) => void prefetched.push(asset.assetId) };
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

// The connection: every request on its own socket, so each can be slowed or dropped alone.
const link = {
  bytesPerSecond: 0,
  /** Drop an upload's connection once this much of its body went through; for `cuts` uploads. */
  cutAfterBytes: 0,
  cuts: 0,
  /** Take bytes in and pass nothing on, like a link that has gone dead without closing. */
  silent: false,
  log: [] as Array<{ method: string; path: string; offset: number | null; forwarded: number; cut: boolean }>,
  uploadBytes: 0,
};
const proxy = createServer((client) => {
  const upstream = connect(server.port!, "127.0.0.1");
  sockets.add(client).add(upstream);
  const close = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
  client.on("error", close).on("close", close);
  upstream.on("error", close).on("close", close);
  upstream.pipe(client);
  let entry: (typeof link.log)[number] | undefined;
  let head = Buffer.alloc(0);
  let queue = Promise.resolve();
  client.on("data", (data: Buffer) => {
    client.pause();
    queue = queue.then(async () => {
      let body = data;
      if (!entry) {
        // The request line and headers pass at once; only the body is the upload.
        head = Buffer.concat([head, data]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) { client.resume(); return; }
        const [method = "", target = ""] = head.subarray(0, head.indexOf("\r\n")).toString().split(" ");
        const url = new URL(target, "http://x");
        const offset = url.searchParams.get("offset");
        entry = { method, path: url.pathname, offset: offset === null ? null : Number(offset), forwarded: 0, cut: false };
        link.log.push(entry);
        upstream.write(head.subarray(0, end + 4));
        body = head.subarray(end + 4);
      }
      const upload = entry.method === "POST" && entry.path.startsWith("/api/v0/asset-uploads/");
      for (let at = 0; at < body.length; at += 8 * KIB) {
        const piece = body.subarray(at, at + 8 * KIB);
        while (link.silent && !client.destroyed) await Bun.sleep(20);
        if (client.destroyed) return;
        if (upload && link.bytesPerSecond > 0) await Bun.sleep((piece.length / link.bytesPerSecond) * 1000);
        if (upload && link.cuts > 0 && !entry.cut && entry.forwarded + piece.length > link.cutAfterBytes) {
          link.cuts -= 1;
          entry.cut = true;
          // Let what went through reach the server before the connection goes.
          await Bun.sleep(60);
          close();
          return;
        }
        entry.forwarded += piece.length;
        if (upload) link.uploadBytes += piece.length;
        upstream.write(piece);
      }
      client.resume();
    });
  });
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = (proxy.address() as { port: number }).port;

// The renderer: just enough of a browser for the uploader (see socket-xhr.ts).
const events = new EventTarget();
Object.assign(globalThis, {
  XMLHttpRequest: SocketXHR,
  window: { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) },
});

mock.module("../../src/renderer/client/auth", () => ({ getAuthToken: () => null, expireAuthToken() {} }));
mock.module("../../src/renderer/client/http", () => ({ API_BASE: `http://127.0.0.1:${proxyPort}` }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));
const { discardAttachmentUpload, setResumableUploads, uploadAttachment, uploadLink, UPLOAD_TUNING } =
  await import("../../src/renderer/lib/asset-upload");

const direct = `http://127.0.0.1:${server.port}/api/v0/asset-uploads`;
const status = async (id: string) => {
  const response = await fetch(`${direct}/${id}`);
  return { status: response.status, body: (await response.json()) as { offset: number; asset?: { assetId: string } } };
};
const stored = (assetId: string) => readFileSync(assets.contentPath(assetId));
const uploadsOf = (id: string) => link.log.filter((entry) => entry.path.endsWith(id));

beforeEach(() => {
  Object.assign(link, { bytesPerSecond: 0, cutAfterBytes: 0, cuts: 0, silent: false, uploadBytes: 0 });
  link.log.length = 0;
  prefetched.length = 0;
  setResumableUploads(true);
  uploadLink.chunkBytes = 0;
  // Real time: short waits between tries, and a short silence before a request is given up.
  Object.assign(UPLOAD_TUNING, { backoffMs: [60, 120, 250], idleMs: 1_500, chunkMs: { min: 150, target: 300, max: 450 } });
});

afterAll(() => {
  for (const socket of sockets) socket.destroy();
  proxy.close();
  void server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("a file goes up in chunks and is stored byte for byte", async () => {
  const bytes = bytesOf(900 * KIB);
  const id = randomUUID();
  link.bytesPerSecond = 1024 * KIB;
  const progress: Array<[number, boolean]> = [];
  const asset = await uploadAttachment(new Blob([bytes]), "Résumé final.pdf", "application/pdf", {
    uploadId: id,
    onProgress: (sent, _total, advanced) => progress.push([sent, advanced]),
  });
  expect(asset).toMatchObject({ assetId: digest(bytes), byteSize: bytes.length, fileName: "Résumé final.pdf" });
  expect(stored(asset.assetId).equals(bytes)).toBe(true);
  const posts = uploadsOf(id).filter((entry) => entry.method === "POST");
  expect(posts.length).toBeGreaterThan(2);
  expect(posts[0]!.offset).toBe(0);
  // Each request starts where the server's answer to the one before left off.
  let at = 0;
  for (const post of posts) {
    expect(post.offset).toBe(at);
    at += post.forwarded;
  }
  expect(at).toBe(bytes.length);
  // Never whole before the server stored it, and whole at the end.
  expect(progress.at(-1)).toEqual([bytes.length, true]);
  for (const [sent] of progress.slice(0, -1)) expect(sent).toBeLessThan(bytes.length);
  expect((await status(id)).body).toMatchObject({ offset: bytes.length, asset: { assetId: asset.assetId } });
});

test("dropped connections cost only the bytes that had not arrived", async () => {
  const bytes = bytesOf(700 * KIB, 11);
  const id = randomUUID();
  Object.assign(link, { bytesPerSecond: 800 * KIB, cutAfterBytes: 40 * KIB, cuts: 4 });
  const retrying: boolean[] = [];
  const asset = await uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", {
    uploadId: id,
    onRetrying: (value) => retrying.push(value),
  });
  expect(asset.assetId).toBe(digest(bytes));
  expect(stored(asset.assetId).equals(bytes)).toBe(true);
  const log = uploadsOf(id);
  expect(log.filter((entry) => entry.cut)).toHaveLength(4);
  // After each drop the uploader asks the server what it holds, then continues from there.
  expect(log.filter((entry) => entry.method === "GET").length).toBeGreaterThanOrEqual(4);
  const offsets = log.filter((entry) => entry.method === "POST").map((entry) => entry.offset!);
  expect([...offsets].sort((first, second) => first - second)).toEqual(offsets);
  expect(link.uploadBytes).toBeGreaterThanOrEqual(bytes.length);
  expect(link.uploadBytes).toBeLessThan(bytes.length * 1.15);
  expect(retrying[0]).toBe(true);
  expect(retrying.at(-1)).toBe(false);
});

test("a link that goes silent is given up and the upload continues when it works again", async () => {
  const bytes = bytesOf(300 * KIB, 13);
  const id = randomUUID();
  link.bytesPerSecond = 600 * KIB;
  let done = false;
  const upload = uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id });
  void upload.then(() => { done = true; });
  await Bun.sleep(150);
  link.silent = true;
  // Longer than the idle limit, so the stuck request is abandoned at least once.
  await Bun.sleep(UPLOAD_TUNING.idleMs + 800);
  expect(done).toBe(false);
  link.silent = false;
  const asset = await upload;
  expect(asset.assetId).toBe(digest(bytes));
  expect(stored(asset.assetId).equals(bytes)).toBe(true);
});

test("a later run continues what an earlier one left with the server", async () => {
  const bytes = bytesOf(400 * KIB, 17);
  const id = randomUUID();
  const half = 200 * KIB;
  // The earlier run got half-way and was closed.
  const first = await fetch(`${direct}/${id}?offset=0&length=${bytes.length}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", "x-file-name": "photo.jpg" },
    body: bytes.subarray(0, half) as unknown as BodyInit,
  });
  expect(await first.json()).toEqual({ offset: half });
  const asset = await uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id, resume: true });
  expect(asset.assetId).toBe(digest(bytes));
  const log = uploadsOf(id);
  expect(log[0]).toMatchObject({ method: "GET" });
  expect(log.filter((entry) => entry.method === "POST")[0]!.offset).toBe(half);
  expect(link.uploadBytes).toBe(bytes.length - half);
  expect(stored(asset.assetId).equals(bytes)).toBe(true);
});

test("an upload that already finished is not sent again", async () => {
  const bytes = bytesOf(50 * KIB, 19);
  const id = randomUUID();
  const first = await uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id });
  link.log.length = 0;
  link.uploadBytes = 0;
  // The reply was lost with the window; the next run only has the ID.
  const again = await uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id, resume: true });
  expect(again.assetId).toBe(first.assetId);
  expect(link.log.map((entry) => entry.method)).toEqual(["GET"]);
  expect(link.uploadBytes).toBe(0);
});

test("a bad chunk size guess from a stale offset is corrected by the server", async () => {
  const bytes = bytesOf(200 * KIB, 23);
  const id = randomUUID();
  // The server holds less than a client believes: it answers with where to continue.
  const ahead = await fetch(`${direct}/${id}?offset=${100 * KIB}&length=${bytes.length}`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", "x-file-name": "photo.jpg" },
    body: bytes.subarray(100 * KIB, 120 * KIB) as unknown as BodyInit,
  });
  expect(ahead.status).toBe(409);
  expect(((await ahead.json()) as { offset: number }).offset).toBe(0);
  const asset = await uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id });
  expect(asset.assetId).toBe(digest(bytes));
});

test("a file the server refuses fails at once and is not tried again", async () => {
  // 30 MiB is over the limit for a regular file; only the first small chunk is ever sent.
  const bytes = new Uint8Array(30 * 1024 * KIB);
  const id = randomUUID();
  const failure = await uploadAttachment(new Blob([bytes]), "notes.txt", "text/plain", { uploadId: id }).then(
    () => null,
    (cause: { status?: number; code?: string }) => cause
  );
  expect(failure).toMatchObject({ status: 413 });
  expect(uploadsOf(id).filter((entry) => entry.method === "POST")).toHaveLength(1);
  expect(link.uploadBytes).toBeLessThan(200 * KIB);
});

test("a voice note starts transcribing only once it is whole", async () => {
  const bytes = bytesOf(120 * KIB, 29);
  const id = randomUUID();
  Object.assign(link, { bytesPerSecond: 600 * KIB, cutAfterBytes: 30 * KIB, cuts: 1 });
  const asset = await uploadAttachment(new Blob([bytes]), "voice-note.m4a", "audio/mp4", { uploadId: id, voiceNote: true });
  expect(prefetched).toEqual([asset.assetId]);
});

test("removing a file drops what the server holds of it", async () => {
  const bytes = bytesOf(500 * KIB, 31);
  const id = randomUUID();
  link.bytesPerSecond = 200 * KIB;
  const controller = new AbortController();
  const upload = uploadAttachment(new Blob([bytes]), "photo.jpg", "image/jpeg", { uploadId: id, signal: controller.signal });
  upload.catch(() => undefined);
  await Bun.sleep(700);
  expect((await status(id)).body.offset).toBeGreaterThan(0);
  controller.abort();
  discardAttachmentUpload(id);
  await expect(upload).rejects.toBeDefined();
  await Bun.sleep(400);
  expect((await status(id)).body).toEqual({ offset: 0 });
});

test("several uploads at once do not disturb each other", async () => {
  Object.assign(link, { bytesPerSecond: 900 * KIB, cutAfterBytes: 60 * KIB, cuts: 3 });
  const files = Array.from({ length: 5 }, (_, index) => bytesOf((150 + index * 40) * KIB, 40 + index));
  const assets = await Promise.all(
    files.map((bytes, index) =>
      uploadAttachment(new Blob([bytes]), `photo-${index}.jpg`, "image/jpeg", { uploadId: randomUUID() })
    )
  );
  assets.forEach((asset, index) => {
    expect(asset.assetId).toBe(digest(files[index]!));
    expect(stored(asset.assetId).equals(files[index]!)).toBe(true);
  });
});
