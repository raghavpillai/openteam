import { beforeEach, expect, mock, test } from "bun:test";
import { bytesOf, clock, network, online, reset, sha256, type ServerRequest } from "./upload-harness";

// The uploader against a server that follows the resumable upload contract, over a
// connection the tests slow down, cut, stall and refuse. Time is virtual.
let token: string | null = "token-1";
let expired: Array<string | null> = [];
mock.module("../../src/renderer/client/auth", () => ({
  getAuthToken: () => token,
  expireAuthToken: (value: string | null) => expired.push(value),
}));
mock.module("../../src/renderer/client/http", () => ({ API_BASE: "https://server.invalid" }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));
const { discardAttachmentUpload, setResumableUploads, uploadAttachment, uploadLink, UPLOAD_TUNING } =
  await import("../../src/renderer/lib/asset-upload");

const KIB = 1024;
const MIB = 1024 * KIB;
const server = () => network.server;
const uploadIdOf = (request: ServerRequest) => request.path.split("/").at(-1)!;
const offsetOf = (request: ServerRequest) => Number(request.query.get("offset"));

interface Run {
  id: string;
  bytes: Uint8Array;
  file: Blob;
  result: Promise<{ assetId: string }>;
  controller: AbortController;
  progress: Array<{ sent: number; total: number; advanced: boolean; held: number }>;
  retrying: boolean[];
  outcome: () => "pending" | "done" | "failed";
}

const start = (
  size: number,
  options: { name?: string; type?: string; voiceNote?: boolean; resume?: boolean; id?: string; seed?: number } = {}
): Run => {
  const bytes = bytesOf(size, options.seed);
  const file = new Blob([bytes], { type: options.type ?? "image/png" });
  const id = options.id ?? crypto.randomUUID();
  const controller = new AbortController();
  started.push(controller);
  const progress: Run["progress"] = [];
  const retrying: boolean[] = [];
  let outcome: "pending" | "done" | "failed" = "pending";
  const result = uploadAttachment(file, options.name ?? "photo.png", options.type ?? "image/png", {
    uploadId: id,
    signal: controller.signal,
    ...(options.voiceNote ? { voiceNote: true } : {}),
    ...(options.resume ? { resume: true } : {}),
    onProgress: (sent, total, advanced) =>
      progress.push({ sent, total, advanced, held: server().heldBytes(id) }),
    onRetrying: (value) => retrying.push(value),
  });
  result.then(() => { outcome = "done"; }, () => { outcome = "failed"; });
  return { id, bytes, file, result, controller, progress, retrying, outcome: () => outcome };
};

/** The stored asset is the file, byte for byte. */
const expectStored = async (run: Run) => {
  const asset = await clock.result(run.result);
  expect(asset.assetId).toBe(sha256(run.bytes));
  expect(sha256(server().assets.get(asset.assetId)!.bytes)).toBe(sha256(run.bytes));
  return asset;
};

/** Progress never reports the file whole before the server stored it, and never runs backwards past an acknowledgement. */
const expectHonestProgress = (run: Run, maxChunk = UPLOAD_TUNING.largeFileMaxChunkBytes) => {
  const total = run.bytes.length;
  const reports = run.progress;
  expect(reports.length).toBeGreaterThan(0);
  expect(reports.at(-1)).toMatchObject({ sent: total, total });
  for (const report of reports.slice(0, -1)) {
    expect(report.total).toBe(total);
    expect(report.sent).toBeLessThan(total);
    // Acknowledged bytes plus at most the chunk in flight.
    expect(report.sent).toBeLessThanOrEqual(report.held + maxChunk);
  }
};

/** A fresh server, a healthy network, and nothing learned from an earlier link. */
const fresh = () => {
  reset();
  UPLOAD_TUNING.firstChunkBytes = 64 * KIB;
  uploadLink.chunkBytes = 0;
};

const started: AbortController[] = [];
beforeEach(() => {
  // An upload a failed test left behind must not reach the next test's server.
  for (const controller of started.splice(0)) controller.abort();
  fresh();
  token = "token-1";
  expired = [];
  setResumableUploads(true);
});

test("a small file goes up in one request, verified by its digest", async () => {
  const run = start(10 * KIB, { name: "Été 1.png" });
  const asset = await expectStored(run);
  const requests = server().requests;
  expect(requests).toHaveLength(1);
  const [post] = requests;
  expect(post).toMatchObject({ method: "POST", path: `/api/v0/asset-uploads/${run.id}`, status: 201 });
  expect(Object.fromEntries(post!.query)).toEqual({ offset: "0", length: String(10 * KIB), sha256: sha256(run.bytes) });
  expect(post!.headers).toMatchObject({
    authorization: "Bearer token-1",
    "content-type": "image/png",
    "x-file-name": encodeURIComponent("Été 1.png"),
    accept: "application/json",
  });
  expect(post!.headers["x-openteam-voice-note"]).toBeUndefined();
  expect(server().assets.get(asset.assetId)).toMatchObject({ fileName: "Été 1.png", mimeType: "image/png", voiceNote: false });
  expectHonestProgress(run);
  expect(run.retrying).toEqual([]);
});

test("a larger file goes up in sequential chunks that grow on a fast link", async () => {
  const run = start(5 * MIB);
  await expectStored(run);
  const posts = server().posts(run.id);
  // Each chunk starts where the server's acknowledgement of the last one ended.
  let expected = 0;
  const sizes: number[] = [];
  for (const post of posts) {
    expect(offsetOf(post)).toBe(expected);
    expect(post.query.get("length")).toBe(String(5 * MIB));
    expected += post.received;
    sizes.push(post.received);
  }
  expect(expected).toBe(5 * MIB);
  expect(server().requests.every((request) => request.method === "POST")).toBe(true);
  // 64 KiB, then fourfold a step up to the 2 MiB cap for a file this size.
  expect(sizes.slice(0, 4)).toEqual([64 * KIB, 256 * KIB, MIB, 2 * MIB]);
  expect(Math.max(...sizes)).toBe(2 * MIB);
  expectHonestProgress(run, 2 * MIB);
  // The next upload starts from what this one learned.
  const next = start(3 * MIB);
  await expectStored(next);
  expect(server().posts(next.id)[0]!.received).toBe(2 * MIB);
});

test("chunks are sized to take a few seconds on the link at hand", async () => {
  // 8 KiB/s: the first 64 KiB chunk takes 8 s, more than the 6 s wanted.
  network.link = () => ({ bytesPerMs: (8 * KIB) / 1000 });
  const slow = start(300 * KIB);
  await expectStored(slow);
  const slowSizes = server().posts(slow.id).map((post) => post.received);
  expect(slowSizes[0]).toBe(64 * KIB);
  // Then about 4 s worth, and it stays there while that takes 2–6 s.
  expect(slowSizes[1]).toBe(32 * KIB);
  expect(new Set(slowSizes.slice(1, -1))).toEqual(new Set([32 * KIB]));
  const elapsed = server().posts(slow.id).slice(1, -1).map((post, index, all) => (all[index + 1]?.at ?? post.at) - post.at);
  for (const ms of elapsed.slice(0, -1)) expect(ms).toBeWithin(2_000, 6_001);

});

test("a link too slow for even the smallest chunk still gets the 16 KiB floor", async () => {
  network.link = () => ({ bytesPerMs: KIB / 1000 });
  const crawl = start(200 * KIB);
  await expectStored(crawl);
  const crawlSizes = server().posts(crawl.id).map((post) => post.received);
  expect(Math.min(...crawlSizes.slice(0, -1))).toBe(UPLOAD_TUNING.minChunkBytes);
  expect(crawl.retrying).toEqual([]);
  expectHonestProgress(crawl);

}, 30_000);

test("a big video on a fast link may use chunks past 2 MiB, and is too big to hash first", async () => {
  const video = start(33 * MIB, { name: "clip.mp4", type: "video/mp4" });
  await expectStored(video);
  const videoPosts = server().posts(video.id);
  expect(Math.max(...videoPosts.map((post) => post.received))).toBe(UPLOAD_TUNING.largeFileMaxChunkBytes);
  expect(videoPosts.every((post) => !post.query.has("sha256"))).toBe(true);
  // What it learned is capped for the smaller files that follow.
  const after = start(4 * MIB);
  await expectStored(after);
  expect(server().posts(after.id)[0]!.received).toBe(2 * MIB);
}, 30_000);

test("a voice note says so on every request", async () => {
  let cut = true;
  network.link = (request) =>
    request.method === "POST" && offsetOf(request) > 0 && cut ? ((cut = false), { cutAfter: 1_000 }) : {};
  const run = start(200 * KIB, { name: "voice-note.weba", type: "audio/webm", voiceNote: true });
  const asset = await expectStored(run);
  expect(server().requests.some((request) => request.method === "GET")).toBe(true);
  for (const request of server().requests) expect(request.headers["x-openteam-voice-note"]).toBe("1");
  expect(server().assets.get(asset.assetId)?.voiceNote).toBe(true);
});

test("a dropped chunk continues from what the server kept, after asking it", async () => {
  let dropped: ServerRequest | undefined;
  network.link = (request) => {
    if (request.method === "POST" && offsetOf(request) === 64 * KIB && !dropped) {
      dropped = request;
      return { cutAfter: 100_000 };
    }
    return {};
  };
  const run = start(MIB);
  await expectStored(run);
  const requests = server().requests.filter((request) => uploadIdOf(request) === run.id);
  const index = requests.indexOf(dropped!);
  // The server kept the 100,000 bytes that arrived before the drop.
  expect(dropped!.received).toBe(100_000);
  const [probe, resumed] = [requests[index + 1]!, requests[index + 2]!];
  expect(probe.method).toBe("GET");
  expect(probe.at - dropped!.at).toBe(1_000);
  expect(resumed.method).toBe("POST");
  expect(offsetOf(resumed)).toBe(64 * KIB + 100_000);
  // The failed chunk was 256 KiB; the next is half that.
  expect(resumed.received).toBe(128 * KIB);
  // Nothing the server held was sent twice.
  expect(server().posts(run.id).reduce((sum, post) => sum + post.received, 0)).toBe(MIB);
  expect(run.retrying).toEqual([true, false]);
  expectHonestProgress(run);
  // Bytes shown in flight for the dropped chunk are not counted as new when sent again.
  const peak = Math.max(...run.progress.filter((report) => report.held <= 64 * KIB + 100_000).map((report) => report.sent));
  const resent = run.progress.find((report) => !report.advanced);
  expect(resent).toBeDefined();
  expect(resent!.sent).toBeLessThanOrEqual(peak);
});

test("a lost reply to the last chunk is settled by asking, without sending the file again", async () => {
  let lost = false;
  network.link = (request) => (request.method === "POST" && !lost ? ((lost = true), { loseReply: true }) : {});
  const run = start(40 * KIB);
  const asset = await expectStored(run);
  expect(server().requests.map((request) => request.method)).toEqual(["POST", "GET"]);
  expect(asset.assetId).toBe(sha256(run.bytes));
  // Until the server's answer, the file is not reported whole.
  expect(run.progress.slice(0, -1).every((report) => report.sent < 40 * KIB)).toBe(true);
});

test("a server that holds less than the client thought says where to continue (409)", async () => {
  let wiped = false;
  network.link = (request) => {
    // The server loses the upload between two chunks.
    if (!wiped && request.method === "POST" && offsetOf(request) >= 300 * KIB) {
      wiped = true;
      server().sessions.clear();
    }
    return {};
  };
  const run = start(MIB);
  await expectStored(run);
  const posts = server().posts(run.id);
  const conflict = posts.findIndex((post) => post.status === 409);
  expect(conflict).toBeGreaterThan(0);
  // Straight back to the offset the server gave, with no wait and no extra question.
  expect(offsetOf(posts[conflict + 1]!)).toBe(0);
  expect(posts[conflict + 1]!.at).toBe(posts[conflict]!.at);
  expect(server().requests.some((request) => request.method === "GET")).toBe(false);
  expect(run.retrying).toEqual([]);
});

test("a 409 with no offset, as when another request took the upload over, asks first", async () => {
  server().refuse({ status: 409, body: { error: { code: "upload_superseded", message: "taken over" } } }, 1, (request) => request.method === "POST" && offsetOf(request) > 0);
  const run = start(300 * KIB);
  await expectStored(run);
  const methods = server().requests.map((request) => `${request.method}:${request.status}`);
  expect(methods.slice(0, 4)).toEqual(["POST:200", "POST:409", "GET:200", "POST:200"]);
  expect(run.retrying).toEqual([true, false]);
});

test("a damaged upload starts over from the beginning (422), and gives up if it keeps happening", async () => {
  let damaged = 0;
  network.link = (request) => (request.method === "POST" && offsetOf(request) === 0 && damaged++ === 0 ? { corrupt: true } : {});
  const run = start(200 * KIB);
  await expectStored(run);
  const posts = server().posts(run.id);
  const corrupt = posts.findIndex((post) => post.status === 422);
  expect(corrupt).toBeGreaterThan(0);
  expect(offsetOf(posts[corrupt + 1]!)).toBe(0);
  expect(posts.at(-1)!.status).toBe(201);
  // The bar goes back to nothing rather than staying near full.
  const restart = run.progress.findIndex((report) => report.sent === 0);
  expect(restart).toBeGreaterThan(0);
  expectHonestProgress(run);

  fresh();
  network.link = (request) => (request.method === "POST" && offsetOf(request) === 0 ? { corrupt: true } : {});
  const hopeless = start(100 * KIB);
  await expect(clock.result(hopeless.result)).rejects.toMatchObject({ code: "upload_corrupt", status: 422 });
  expect(server().posts(hopeless.id).filter((post) => post.status === 422)).toHaveLength(3);
});

test("an upload found damaged only when asked about, after a lost reply, starts over too", async () => {
  // Every byte arrived, damaged, on a connection that died before the server looked at
  // them. It is the question that follows which finds the damage and is told "corrupt".
  let lost = false;
  network.link = (request) => (request.method === "POST" && !lost ? ((lost = true), { loseReply: true }) : {});
  server().refuse({ status: 422, body: { error: { code: "upload_corrupt", message: "damaged" } } }, 1, (request) => {
    if (request.method !== "GET") return false;
    // The server threw the damaged bytes away.
    server().sessions.clear();
    return true;
  });
  const run = start(40 * KIB);
  await expectStored(run);
  const statuses = server().requests.map((request) => `${request.method}:${request.status}`);
  expect(statuses.slice(0, 2)).toEqual(["POST:201", "GET:422"]);
  expect(statuses.filter((status) => status.endsWith(":422"))).toHaveLength(1);
  // From the beginning again (in smaller pieces, after a failure), and the bar goes back to nothing.
  expect(offsetOf(server().requests[2]!)).toBe(0);
  expect(run.progress.some((report) => report.sent === 0 && !report.advanced)).toBe(true);

  // Like damage found on a chunk, it is not tried for ever.
  fresh();
  network.link = (request) => (request.method === "POST" ? { loseReply: true } : {});
  server().refuse({ status: 422, body: { error: { code: "upload_corrupt", message: "damaged" } } }, 5, (request) => request.method === "GET");
  const hopeless = start(40 * KIB);
  await expect(clock.result(hopeless.result)).rejects.toMatchObject({ code: "upload_corrupt", status: 422 });
  expect(server().requests.filter((request) => request.status === 422)).toHaveLength(3);
});

test("busy or broken servers are retried with growing waits that start over after progress", async () => {
  const statuses = [503, 429, 408, 500, 502, 504, 503, 503];
  for (const status of statuses) server().refuse({ status, body: { error: { code: "busy", message: "Try again" } } });
  const run = start(400 * KIB);
  await expectStored(run);
  const requests = server().requests;
  const failed = requests.slice(0, statuses.length);
  expect(failed.map((request) => request.status)).toEqual(statuses);
  // 1, 2, 4, 8, 15, 30 s, and 30 s from then on. Each wait is followed by asking the offset.
  const waits = failed.map((request, index) => requests[index + 1]!.at - request.at);
  expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000]);
  expect(failed.slice(1).every((request) => request.method === "GET")).toBe(true);
  expect(run.retrying).toEqual([true, false]);

  // After bytes get through, the next failure waits one second again.
  fresh();
  server().refuse({ status: 503 }, 3);
  server().refuse({ status: 503 }, 1, (request) => request.method === "POST" && offsetOf(request) > 0);
  const again = start(400 * KIB);
  await expectStored(again);
  const all = server().requests;
  const late = all.findIndex((request, index) => index >= 3 && request.status === 503);
  expect(late).toBeGreaterThan(3);
  expect(all[late + 1]!.at - all[late]!.at).toBe(1_000);
  expect(again.retrying).toEqual([true, false, true, false]);
});

test("a refusal is final: nothing is retried", async () => {
  server().maxBytes = 50 * KIB;
  const tooLarge = start(100 * KIB);
  await expect(clock.result(tooLarge.result)).rejects.toMatchObject({ code: "asset_too_large", status: 413 });
  expect(server().requests).toHaveLength(1);
  expect(tooLarge.retrying).toEqual([]);
  expect(tooLarge.progress.every((report) => report.sent < 100 * KIB)).toBe(true);

  fresh();
  server().refuse({ status: 400, body: { error: { code: "invalid_upload", message: "No" } } });
  const invalid = start(10 * KIB);
  await expect(clock.result(invalid.result)).rejects.toMatchObject({ code: "invalid_upload", status: 400, message: "No" });
  expect(server().requests).toHaveLength(1);

  fresh();
  server().token = "another-token";
  const signedOut = start(10 * KIB);
  await expect(clock.result(signedOut.result)).rejects.toMatchObject({ status: 401 });
  expect(expired).toEqual(["token-1"]);
  expect(server().requests).toHaveLength(1);
  await clock.advance(120_000);
  expect(server().requests).toHaveLength(1);
});

test("a file the server holds and cannot store is given up after a few tries, with the server's reason", async () => {
  // Every byte arrives; storing the file fails each time (a full disk).
  const failed = { status: 500, body: { error: { code: "upload_store_failed", message: "The server could not store this file. Try again later." } } };
  server().refuse(failed, 99);
  const run = start(40 * KIB);
  await expect(clock.result(run.result)).rejects.toMatchObject({
    code: "upload_store_failed",
    status: 500,
    message: "The server could not store this file. Try again later.",
  });
  expect(server().requests.filter((request) => request.status === 500)).toHaveLength(UPLOAD_TUNING.storeFailureLimit);
  const settled = server().requests.length;
  await clock.advance(300_000);
  expect(server().requests).toHaveLength(settled);

  // A store that recovers in time is not given up on.
  fresh();
  server().refuse(failed, UPLOAD_TUNING.storeFailureLimit - 1);
  await expectStored(start(40 * KIB));

  // The store refusing the file itself is final at once: it is no conflict over the upload's place.
  fresh();
  server().refuse({ status: 409, body: { error: { code: "asset_corrupt", message: "Attachment metadata is corrupt" } } }, 99);
  const refused = start(40 * KIB);
  await expect(clock.result(refused.result)).rejects.toMatchObject({ code: "asset_corrupt", status: 409 });
  expect(server().requests).toHaveLength(1);
});

test("a chunk that stalls is abandoned after 30 s without a byte, and the upload goes on", async () => {
  let stalled: ServerRequest | undefined;
  network.link = (request) => {
    if (request.method === "POST" && offsetOf(request) > 0 && !stalled) {
      stalled = request;
      return { stallAfter: 50_000 };
    }
    return {};
  };
  const run = start(MIB);
  await clock.until(() => stalled !== undefined);
  const hung = network.open[0]!;
  await clock.advance(29_000);
  expect(hung.aborted).toBe(false);
  expect(run.outcome()).toBe("pending");
  await clock.advance(1_500);
  expect(hung.aborted).toBe(true);
  expect(run.retrying).toEqual([true]);
  await expectStored(run);
  const requests = server().requests;
  const index = requests.indexOf(stalled!);
  // One second after giving up, it asks; the server kept the 50,000 bytes that arrived.
  expect(requests[index + 1]).toMatchObject({ method: "GET" });
  expect(requests[index + 1]!.at - stalled!.at).toBe(31_000);
  expect(offsetOf(requests[index + 2]!)).toBe(64 * KIB + 50_000);
  expect(run.retrying).toEqual([true, false]);

  // A slow chunk that keeps moving is not a stalled one: 16 KiB at 256 B/s takes 64 s.
  fresh();
  UPLOAD_TUNING.firstChunkBytes = 16 * KIB;
  network.link = () => ({ bytesPerMs: 256 / 1000 });
  const slow = start(20 * KIB);
  await expectStored(slow);
  expect(slow.retrying).toEqual([]);
  expect(server().requests.every((request) => request.method === "POST")).toBe(true);
});

test("an upload that cannot start offline starts when the connection returns", async () => {
  online.set(false);
  const run = start(100 * KIB);
  await clock.advance(10 * 60_000);
  expect(server().requests).toEqual([]);
  expect(run.outcome()).toBe("pending");
  expect(run.retrying).toEqual([true]);
  online.set(true);
  await expectStored(run);
  // It starts at once, not at the end of a wait.
  expect(server().requests[0]!.at).toBe(clock.now());
  expect(run.retrying).toEqual([true, false]);
});

test("losing the connection mid-upload waits for it instead of trying over and over", async () => {
  let lost = false;
  network.link = (request) => {
    if (!lost && request.method === "POST" && offsetOf(request) > 0) {
      lost = true;
      online.set(false);
      return { cutAfter: 10_000 };
    }
    return navigator.onLine === false ? { unreachable: true } : {};
  };
  const run = start(MIB);
  await clock.until(() => lost);
  const before = server().requests.length;
  await clock.advance(30 * 60_000);
  expect(server().requests).toHaveLength(before);
  expect(run.outcome()).toBe("pending");
  online.set(true);
  await expectStored(run);
  expect(server().requests[before]).toMatchObject({ method: "GET" });
  expect(offsetOf(server().requests[before + 1]!)).toBe(64 * KIB + 10_000);
});

test("an unreachable server is retried for as long as the file is wanted", async () => {
  let attempts = 0;
  network.link = () => ((attempts += 1), { unreachable: true });
  const run = start(100 * KIB);
  await clock.advance(60 * 60_000);
  expect(run.outcome()).toBe("pending");
  // An hour at the 30 s cap, after the shorter waits at the start.
  expect(attempts).toBeWithin(120, 127);
  network.link = () => ({});
  await expectStored(run);
});

test("an upload no longer wanted stops at once, mid-chunk or mid-wait, and can be dropped", async () => {
  network.link = (request) => (request.method === "POST" && offsetOf(request) > 0 ? { stallAfter: 1_000 } : {});
  const run = start(MIB);
  await clock.until(() => network.open.length === 1 && server().posts(run.id).length === 2);
  const inFlight = network.open[0]!;
  run.controller.abort(new Error("removed"));
  await expect(clock.result(run.result)).rejects.toThrow("removed");
  expect(inFlight.aborted).toBe(true);
  const requests = server().requests.length;
  await clock.advance(5 * 60_000);
  expect(server().requests).toHaveLength(requests);
  // The server kept part of it until told to drop it.
  expect(server().heldBytes(run.id)).toBe(64 * KIB + 1_000);
  discardAttachmentUpload(run.id);
  await clock.settle();
  expect(server().requests.at(-1)).toMatchObject({ method: "DELETE", path: `/api/v0/asset-uploads/${run.id}` });
  expect(server().requests.at(-1)!.headers.authorization).toBe("Bearer token-1");
  expect(server().sessions.has(run.id)).toBe(false);

  // Between tries.
  fresh();
  network.link = () => ({ unreachable: true });
  const waiting = start(10 * KIB);
  await clock.advance(20_000);
  waiting.controller.abort(new Error("discarded"));
  await expect(clock.result(waiting.result)).rejects.toThrow("discarded");
  // Before it started.
  const never = new AbortController();
  never.abort(new Error("never"));
  await expect(uploadAttachment(new Blob([bytesOf(10)]), "a.png", "image/png", { uploadId: crypto.randomUUID(), signal: never.signal })).rejects.toThrow("never");
  expect(server().requests).toEqual([]);
});

test("an upload begun in an earlier run continues from what the server holds", async () => {
  // The first run got part of the way and then the app quit.
  network.link = (request) => (request.method === "POST" && offsetOf(request) > 0 ? { stallAfter: 77_777 } : {});
  const first = start(MIB, { seed: 3 });
  await clock.until(() => server().heldBytes(first.id) === 64 * KIB + 77_777);
  first.controller.abort();
  await first.result.catch(() => undefined);
  network.link = () => ({});
  const mark = server().requests.length;
  const second = start(MIB, { seed: 3, id: first.id, resume: true });
  await expectStored(second);
  const requests = server().requests.slice(mark);
  expect(requests[0]).toMatchObject({ method: "GET" });
  expect(offsetOf(requests[1]!)).toBe(64 * KIB + 77_777);
  expect(requests.slice(1).reduce((sum, post) => sum + post.received, 0)).toBe(MIB - 64 * KIB - 77_777);
  // The bar starts from what was already there.
  expect(second.progress[0]).toMatchObject({ sent: 64 * KIB + 77_777, total: MIB });

  // Already finished there: the asset comes back without a byte sent.
  const third = start(MIB, { seed: 3, id: first.id, resume: true });
  const again = server().requests.length;
  await expectStored(third);
  expect(server().requests.slice(again).map((request) => request.method)).toEqual(["GET"]);
});

test("without resumable uploads the file is one POST to /api/v0/assets, retried whole", async () => {
  setResumableUploads(false);
  const run = start(300 * KIB, { name: "plain.png" });
  const asset = await expectStored(run);
  expect(server().requests).toHaveLength(1);
  expect(server().requests[0]).toMatchObject({ method: "POST", path: "/api/v0/assets", received: 300 * KIB });
  expect(server().requests[0]!.query.toString()).toBe("");
  expect(server().assets.get(asset.assetId)?.fileName).toBe("plain.png");
  expectHonestProgress(run, 300 * KIB);

  // A failed POST is retried by the uploader itself, from the first byte.
  fresh();
  setResumableUploads(false);
  let cuts = 2;
  network.link = () => (cuts-- > 0 ? { cutAfter: 100 * KIB } : {});
  const retried = start(300 * KIB);
  await expectStored(retried);
  const posts = server().requests;
  expect(posts.map((post) => [post.path, post.received])).toEqual([
    ["/api/v0/assets", 100 * KIB], ["/api/v0/assets", 100 * KIB], ["/api/v0/assets", 300 * KIB],
  ]);
  expect([posts[1]!.at - posts[0]!.at, posts[2]!.at - posts[1]!.at]).toEqual([1_000, 2_000]);
  expect(retried.retrying[0]).toBe(true);
  expect(retried.retrying.at(-1)).toBe(false);
  // Each whole-file try's bytes are newly on their way.
  expect(retried.progress.filter((report) => report.sent === 100 * KIB).every((report) => report.advanced)).toBe(true);

  // A refusal is still final.
  fresh();
  setResumableUploads(false);
  server().maxBytes = 10;
  const refused = start(KIB);
  await expect(clock.result(refused.result)).rejects.toMatchObject({ code: "asset_too_large", status: 413 });
  expect(server().requests).toHaveLength(1);

  // An ID that is not a UUID cannot name a resumable upload.
  fresh();
  const unnamed = start(KIB, { id: "stage-1" });
  await expectStored(unnamed);
  expect(server().requests.map((request) => request.path)).toEqual(["/api/v0/assets"]);
});

test("a server that advertised resumable uploads but lacks the route gets the whole file instead", async () => {
  server().resumable = false;
  const run = start(200 * KIB);
  await expectStored(run);
  expect(server().requests.map((request) => [request.path.replace(run.id, ":id"), request.status])).toEqual([
    ["/api/v0/asset-uploads/:id", 404],
    ["/api/v0/assets", 201],
  ]);
  expect(run.retrying).toEqual([]);
});

test("capabilities that arrive while an upload is retrying switch it to chunks", async () => {
  setResumableUploads(false);
  network.link = () => ({ unreachable: true });
  const run = start(200 * KIB);
  await clock.advance(5_000);
  setResumableUploads(true);
  network.link = () => ({});
  await expectStored(run);
  expect(server().requests[0]).toMatchObject({ method: "GET", path: `/api/v0/asset-uploads/${run.id}` });
  expect(server().posts(run.id).length).toBeGreaterThan(0);
});

test("another account signing in ends the upload rather than finishing it under its credentials", async () => {
  network.link = () => ({ unreachable: true });
  const run = start(100 * KIB);
  await clock.advance(3_000);
  token = "token-2";
  network.link = () => ({});
  await expect(clock.result(run.result)).rejects.toMatchObject({ code: "offline" });
  expect(server().requests).toEqual([]);
});

test("progress through a rough upload only ever counts what the server holds plus the chunk in flight", async () => {
  // Every third request is cut, stalled or answered with an error, at 40 KiB/s.
  let count = 0;
  network.link = (request) => {
    count += 1;
    const rate = { bytesPerMs: (40 * KIB) / 1000 };
    if (request.method !== "POST" || count % 3 !== 0) return rate;
    const kind = (count / 3) % 3;
    if (kind === 0) return { ...rate, cutAfter: 5_000 };
    if (kind === 1) return { ...rate, stallAfter: 9_000 };
    server().refuse({ status: 503 });
    return rate;
  };
  const run = start(2 * MIB);
  await expectStored(run);
  expectHonestProgress(run, 2 * MIB);
  // The acknowledged part never shrinks, and the bar never gets ahead of acknowledged + in flight.
  let held = 0;
  for (const report of run.progress.slice(0, -1)) {
    expect(report.held).toBeGreaterThanOrEqual(held);
    held = report.held;
  }
  expect(run.retrying.length).toBeGreaterThan(2);
  expect(run.retrying.at(-1)).toBe(false);
  // Sent twice only where a request died before the server confirmed what it had.
  const sent = server().posts(run.id).reduce((sum, post) => sum + post.received, 0);
  expect(sent).toBe(2 * MIB);
}, 30_000);
