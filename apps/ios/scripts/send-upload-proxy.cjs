/** Loopback-only upload backpressure fixture for hosted ActionFailureTests.
 * Run beside parity-server.ts; Node must own this socket because Bun eagerly
 * buffers loopback bodies before its Request reader can apply backpressure.
 *   SWIFT_PARITY_PORT=20084 bun apps/ios/scripts/parity-server.ts
 *   node apps/ios/scripts/send-upload-proxy.cjs
 */
const http = require("node:http");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");

const port = Number(process.env.SWIFT_UPLOAD_PROXY_PORT || 20086);
const upstreamPort = Number(process.env.SWIFT_PARITY_PORT || 20084);
const startRate = Number(process.env.SWIFT_UPLOAD_BYTES_PER_SECOND || 1024 * 1024);
const chunkBytes = 16 * 1024;
if (!(startRate > 0)) throw new Error("Upload fixture rate must be positive");
// Set by POST /__qa/proxy-control, for tests of a bad connection:
//   bytesPerSecond     the upload rate
//   cutAfterBytes      drop an upload's connection once this much of its body went upstream
//   cutCount           how many uploads to drop that way (then they pass again)
//   chaos              { seed, rate, messages?, stallMs? }: a `rate` share of upload requests
//                      (and of message posts, with `messages`) meets a fault picked by `seed`;
//                      null turns it off. The faults are listed under FAULTS.
//   silentUploads      how many uploads go silent half-way: nothing more is taken or said, and
//                      the connection stays open for `silentMs` (default 60 s)
//   garbleMessagePosts   how many message posts the server handles and whose reply is then
//                      replaced by a web page (as a proxy's error page would)
//   hotspotMessagePosts  how many message posts get a web page back and never reach the server
//                      (as a hotspot's sign-in page does)
//   reset              back to the starting rate, no drops, no chaos, counters at zero
let bytesPerSecond = startRate;
let cutAfterBytes = 0;
let cutCount = 0;
let chaos = null;
let garbleMessagePosts = 0;
let hotspotMessagePosts = 0;
let silentUploads = 0;
let silentMs = 60_000;
const stats = { uploadRequests: 0, uploadBytes: 0, cuts: 0, faults: {} };
const resetControl = () => {
  bytesPerSecond = startRate; cutAfterBytes = 0; cutCount = 0; chaos = null;
  garbleMessagePosts = 0; hotspotMessagePosts = 0; silentUploads = 0; silentMs = 60_000;
  stats.uploadRequests = 0; stats.uploadBytes = 0; stats.cuts = 0; stats.faults = {};
};

// What a bad connection does to one request:
//   cut         the connection drops part-way through the body
//   stall       the body stops part-way and nothing more happens until the connection drops
//   refused     a 5xx or 429 comes back and the server never sees the request
//   lostReply   the server handles the request; the connection drops before its reply
//   lateStatus  the server handles the request; the client is told 503
//   garbled     the server handles the request; the reply is not JSON
//   truncated   the server handles the request; the reply stops half-way
//   duplicate   the request reaches the server twice
const FAULTS = {
  body: ["cut", "stall", "refused", "lostReply", "lateStatus", "garbled", "truncated", "duplicate"],
  bare: ["stall", "refused", "lostReply", "lateStatus", "garbled", "truncated"],
  // A message post is small: its faults are in what happens to the reply, or a second delivery.
  message: ["refused", "lostReply", "lateStatus", "garbled", "duplicate"],
};
const seeded = seed => {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
};
const faultFor = (request, upload, resumable) => {
  const posted = request.method === "POST" && request.url.split("?")[0].endsWith("/messages");
  if (posted && hotspotMessagePosts > 0) { hotspotMessagePosts -= 1; return { kind: "hotspot" }; }
  if (posted && garbleMessagePosts > 0) { garbleMessagePosts -= 1; return { kind: "garbled" }; }
  if (upload && silentUploads > 0) { silentUploads -= 1; return { kind: "stall", roll: 0.5, stallMs: silentMs }; }
  if (!chaos) return null;
  const message = chaos.messages && posted;
  if (!upload && !resumable && !message) return null;
  if (chaos.random() >= chaos.rate) return null;
  const kinds = message ? FAULTS.message : upload ? FAULTS.body : FAULTS.bare;
  const kind = kinds[Math.floor(chaos.random() * kinds.length)];
  stats.faults[kind] = (stats.faults[kind] || 0) + 1;
  return { kind, roll: chaos.random(), stallMs: chaos.stallMs };
};

const server = http.createServer({ highWaterMark: chunkBytes }, (request, response) => {
  if (request.url === "/__qa/proxy-health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ bytesPerSecond, upstreamPort, cutAfterBytes, cutCount, chaos: Boolean(chaos), ...stats }));
    return;
  }
  if (request.url === "/__qa/proxy-control" && request.method === "POST") {
    const parts = [];
    request.on("data", part => parts.push(part));
    request.on("end", () => {
      let input = {};
      try { input = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"); } catch {}
      if (input.reset) resetControl();
      if (input.bytesPerSecond > 0) bytesPerSecond = Number(input.bytesPerSecond);
      if (input.cutAfterBytes >= 0) cutAfterBytes = Number(input.cutAfterBytes);
      if (input.cutCount >= 0) cutCount = Number(input.cutCount);
      if (input.silentUploads >= 0) silentUploads = Number(input.silentUploads);
      if (input.silentMs > 0) silentMs = Number(input.silentMs);
      if (input.garbleMessagePosts >= 0) garbleMessagePosts = Number(input.garbleMessagePosts);
      if (input.hotspotMessagePosts >= 0) hotspotMessagePosts = Number(input.hotspotMessagePosts);
      if (input.chaos === null) chaos = null;
      else if (input.chaos) {
        chaos = {
          random: seeded(Number(input.chaos.seed) || 1),
          rate: Number(input.chaos.rate) || 0,
          messages: Boolean(input.chaos.messages),
          stallMs: Number(input.chaos.stallMs) || 2500,
        };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  // Uploads of either kind are slowed: one request for the file, or resumable pieces.
  const resumable = request.url.startsWith("/api/v0/asset-uploads/");
  const upload = request.method === "POST" && (request.url === "/api/v0/assets" || resumable);
  const fault = faultFor(request, upload, resumable);
  const drop = () => { request.socket.destroy(); };
  const answer = (status, text, headers = {}) => {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, { "content-type": "application/json", connection: "close", ...headers });
    response.end(text);
  };
  const page = "<html><body>Sign in to this network</body></html>";
  if (fault?.kind === "hotspot") {
    request.resume();
    answer(200, page, { "content-type": "text/html" });
    return;
  }
  if (fault?.kind === "refused") {
    const status = [500, 502, 503, 429][Math.floor(fault.roll * 4)];
    request.resume();
    answer(status, JSON.stringify({ error: { code: "fixture_fault", message: "The connection fixture refused this request" } }));
    return;
  }
  const forward = onReply => {
    const upstream = http.request({
      hostname: "127.0.0.1", port: upstreamPort, path: request.url,
      method: request.method, headers: { ...request.headers, host: `127.0.0.1:${upstreamPort}` },
      highWaterMark: chunkBytes,
    }, onReply);
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    return upstream;
  };
  const relay = incoming => {
    if (!fault || fault.kind === "cut" || fault.kind === "stall" || fault.kind === "duplicate") {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(response);
      return;
    }
    // The server did its part; what happens to the reply is the fault.
    const parts = [];
    incoming.on("data", part => parts.push(part));
    incoming.on("end", () => {
      const body = Buffer.concat(parts);
      if (fault.kind === "lostReply") return drop();
      if (fault.kind === "lateStatus") {
        return answer(503, JSON.stringify({ error: { code: "fixture_fault", message: "The reply was replaced" } }));
      }
      if (fault.kind === "garbled") {
        return answer(incoming.statusCode, page, { "content-type": "text/html" });
      }
      // truncated: the reply promises all of its bytes and stops half-way.
      response.writeHead(incoming.statusCode, { "content-type": "application/json", "content-length": Math.max(2, body.length) });
      response.write(body.subarray(0, Math.floor(body.length / 2)));
      setTimeout(drop, 30);
    });
  };
  if (fault?.kind === "duplicate") {
    // The whole request is delivered, then delivered again; the second reply is the one relayed.
    const parts = [];
    request.on("data", part => parts.push(part));
    request.on("end", () => {
      const body = Buffer.concat(parts);
      forward(incoming => {
        incoming.resume();
        incoming.on("end", () => forward(relay).end(body));
      }).end(body);
    });
    return;
  }
  if (fault?.kind === "stall" && !upload) {
    // A request with no body to stall in: it never reaches the server and nothing comes back.
    request.resume();
    setTimeout(drop, fault.stallMs);
    return;
  }
  const upstream = forward(relay);
  request.on("aborted", () => upstream.destroy());
  response.on("close", () => { if (!response.writableEnded) upstream.destroy(); });
  if (!upload) {
    request.pipe(upstream);
    return;
  }
  // Reading only one small chunk at a time pauses Node's request stream and
  // eventually fills the actual TCP receive window. URLSession then reports
  // increasing sent-body bytes over time instead of just a delayed response.
  stats.uploadRequests += 1;
  let forwarded = 0;
  const declared = Number(request.headers["content-length"] || 0);
  const faultAt = fault?.kind === "cut" || fault?.kind === "stall" ? Math.floor(fault.roll * declared) : -1;
  void (async () => {
    try {
      for await (const received of request) {
        for (let offset = 0; offset < received.length; offset += chunkBytes) {
          const chunk = received.subarray(offset, offset + chunkBytes);
          await sleep(Math.ceil(chunk.length / bytesPerSecond * 1000));
          if (upstream.destroyed) return;
          const scripted = cutCount > 0 && forwarded + chunk.length > cutAfterBytes;
          if (scripted || (faultAt >= 0 && forwarded + chunk.length > faultAt)) {
            // The connection drops part-way through the body, as a phone leaving coverage does.
            if (scripted) cutCount -= 1;
            stats.cuts += 1;
            // A stalled link takes nothing more and says nothing until something gives up on
            // it. Otherwise let what was forwarded reach the server before its side closes.
            await sleep(!scripted && fault.kind === "stall" ? fault.stallMs : 50);
            upstream.destroy();
            request.socket.destroy();
            return;
          }
          forwarded += chunk.length;
          stats.uploadBytes += chunk.length;
          if (!upstream.write(chunk)) await once(upstream, "drain");
        }
      }
      upstream.end();
    } catch {
      upstream.destroy();
    }
  })();
});
server.requestTimeout = 180_000;
server.listen(port, "127.0.0.1", () => {
  console.log(`Upload backpressure fixture http://127.0.0.1:${port} → :${upstreamPort} (${bytesPerSecond} bytes/s)`);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
}
