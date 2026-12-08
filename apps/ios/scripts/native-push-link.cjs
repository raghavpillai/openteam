/** Loopback-only HTTP link for native notification QA. Run with Node. */
const http = require("node:http");
const { pipeline } = require("node:stream/promises");
const { setTimeout: wait } = require("node:timers/promises");

const port = Number(process.env.SWIFT_PUSH_LINK_PORT || 20017);
const upstreamPort = Number(process.env.SWIFT_PUSH_QA_PORT || 20016);
let profile = { downBytesPerSecond: 12000, upBytesPerSecond: 4000, rttMs: 600, offline: false };
const active = new Set();
const requests = [];
const next = { up: 0, down: 0 };

async function* pace(source, direction, rate, signal) {
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; offset += 1024) {
      const piece = chunk.subarray(offset, offset + 1024);
      if (rate) {
        next[direction] =
          Math.max(performance.now(), next[direction]) + (piece.length * 1000) / rate;
        await wait(Math.max(0, next[direction] - performance.now()), undefined, { signal });
      }
      yield piece;
    }
  }
}

function isProfile(value) {
  return (
    typeof value.offline === "boolean" &&
    [value.downBytesPerSecond, value.upBytesPerSecond, value.rttMs].every(
      (number) => Number.isFinite(number) && number >= 0
    )
  );
}

http
  .createServer(async (request, response) => {
    const path = request.url;
    if (path === "/__link/state" || path === "/__link/control") {
      if (request.headers.origin) {
        response.writeHead(403).end();
        return;
      }
      try {
        if (path === "/__link/control" && request.method === "POST") {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const proposed = { ...profile, ...JSON.parse(Buffer.concat(chunks)) };
          if (!isProfile(proposed)) {
            response.writeHead(400).end();
            return;
          }
          profile = proposed;
          if (profile.offline) {
            for (const socket of active) socket.destroy();
          }
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ profile, requests }));
      } catch {
        response.writeHead(400).end();
      }
      return;
    }

    const shaped = path.startsWith("/api/");
    const config = profile;
    const entry = { path, method: request.method, state: "started", bytes: 0 };
    if (shaped) {
      requests.push(entry);
      if (requests.length > 512) requests.shift();
      active.add(request.socket);
    }
    const controller = new AbortController();
    const { signal } = controller;
    response.on("close", () => {
      if (!response.writableFinished) {
        if (entry.state === "started") entry.state = "cancelled";
        controller.abort();
      }
      active.delete(request.socket);
    });

    try {
      if (shaped && config.offline) {
        entry.state = "offline";
        request.socket.destroy();
        return;
      }
      if (shaped) await wait(config.rttMs / 2, undefined, { signal });
      const headers = { ...request.headers, host: `127.0.0.1:${upstreamPort}` };
      delete headers.connection;
      const upstream = http.request({
        host: "127.0.0.1",
        port: upstreamPort,
        path,
        headers,
        method: request.method,
        signal,
      });
      const reply = new Promise((resolve, reject) => {
        upstream.once("response", resolve);
        upstream.once("error", reject);
      });
      const [answer] = await Promise.all([
        reply,
        pipeline(
          shaped ? pace(request, "up", config.upBytesPerSecond, signal) : request,
          upstream,
          { signal }
        ),
      ]);
      if (shaped) await wait(config.rttMs / 2, undefined, { signal });
      const responseHeaders = { ...answer.headers };
      delete responseHeaders.connection;
      response.writeHead(answer.statusCode, responseHeaders);
      async function* count(source) {
        for await (const chunk of source) {
          entry.bytes += chunk.length;
          yield chunk;
        }
      }
      await pipeline(
        count(shaped ? pace(answer, "down", config.downBytesPerSecond, signal) : answer),
        response,
        { signal }
      );
      entry.state = "complete";
    } catch {
      if (entry.state === "started") entry.state = signal.aborted ? "cancelled" : "error";
      response.destroy();
    }
  })
  .listen(port, "127.0.0.1", () => console.log(`Native push link at http://127.0.0.1:${port}`));
