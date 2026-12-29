import { afterAll, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetStore } from "../../../../packages/messaging/src/asset-store";
import { AssetUploadSessions } from "../../../../packages/messaging/src/asset-upload-sessions";
import { errorResponse } from "../../../server/src/http";
import { clientRoutes } from "../../../server/src/routes/client";
import type { RouteContext } from "../../../server/src/routes/context";
import { SocketXHR, sockets } from "./socket-xhr";

// A seeded soak of the desktop uploader against the server's own upload routes, over real
// sockets. Each round uploads several files at once while a schedule drawn from the seed
// breaks things: connections cut and silenced, replies lost or replaced, requests delivered
// twice, the server restarted or its upload folder lost, the connection flapping, the same
// upload running in two windows, uploads cancelled, discarded and started again.
// (resumable-upload-server.ts checks each of the plain cases once; this looks for the
// combinations nobody thought of.)
//
//   UPLOAD_CHAOS_SEED=n       first round's seed (round k uses n + k)
//   UPLOAD_CHAOS_ROUNDS=n     how many rounds
//   UPLOAD_CHAOS_LIVE_WIPE=1  also remove the upload folder under the running server. Off unless
//                             asked for: a partial file that vanishes as its upload finishes makes
//                             the server raise an error nobody catches (finish() in
//                             asset-upload-sessions.ts reads it with a bare createReadStream),
//                             which fails whatever test is running. Without it the folder is
//                             only lost across a server restart.
//
// A failure names its seed: run it alone with UPLOAD_CHAOS_SEED=<seed> UPLOAD_CHAOS_ROUNDS=1.
// The seed fixes the files and the schedule; the order requests race in is the machine's.

const SEED = Number(process.env.UPLOAD_CHAOS_SEED ?? 20261223);
const ROUNDS = Number(process.env.UPLOAD_CHAOS_ROUNDS ?? 8);
/** A round that has not finished by now is hung. Generous: the machine may be busy. */
const ROUND_LIMIT_MS = Number(process.env.UPLOAD_CHAOS_ROUND_LIMIT_MS ?? 120_000);
const IDLE_MS = Number(process.env.UPLOAD_CHAOS_IDLE_MS ?? 1_500);
if (!Number.isSafeInteger(SEED) || !Number.isSafeInteger(ROUNDS) || ROUNDS < 1) {
  // A mistyped seed must not pass as a run of no rounds.
  throw new Error(`UPLOAD_CHAOS_SEED and UPLOAD_CHAOS_ROUNDS must be whole numbers, got ${process.env.UPLOAD_CHAOS_SEED} and ${process.env.UPLOAD_CHAOS_ROUNDS}`);
}
const LIVE_WIPE = process.env.UPLOAD_CHAOS_LIVE_WIPE === "1";
const VERBOSE = process.env.UPLOAD_CHAOS_VERBOSE === "1";

const KIB = 1024;
const MIB = 1024 * KIB;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const sleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** mulberry32: small, fast, and the same everywhere. */
const randomFrom = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return {
    next,
    int,
    chance: (probability: number) => next() < probability,
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    /** Chooses by weight. */
    weighted: <T>(choices: ReadonlyArray<readonly [number, T]>): T => {
      let at = next() * choices.reduce((sum, [weight]) => sum + weight, 0);
      for (const [weight, value] of choices) if ((at -= weight) < 0) return value;
      return choices.at(-1)![1];
    },
    hex: (length: number) => Array.from({ length }, () => int(0, 15).toString(16)).join(""),
  };
};
type Random = ReturnType<typeof randomFrom>;

// ---------------------------------------------------------------------------------------
// The server: the real routes over a throwaway asset folder, replaced for every round.

interface Served {
  method: string;
  path: string;
  status: number;
  code: string;
  startedAt: number;
  endedAt: number;
}
let folder = "";
let assets!: AssetStore;
const app = { assetUploads: null as unknown as AssetUploadSessions, prefetchVoiceNote() {} };
const served = { inFlight: 0, replies: [] as Served[] };
const freshBackend = () => {
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = mkdtempSync(join(tmpdir(), "openteam-upload-chaos-"));
  assets = new AssetStore({ root: join(folder, "assets"), allowedFileRoots: [folder] });
  app.assetUploads = new AssetUploadSessions(assets);
  served.replies = [];
};
const uploadsFolder = () => join(assets.root, "uploads");

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
    const entry: Served = { method: request.method, path: url.pathname, status: 0, code: "", startedAt: performance.now(), endedAt: 0 };
    served.inFlight += 1;
    let response: Response;
    try {
      response =
        (await clientRoutes({ app, request, url, path, authMode: "disabled", authenticatedSessionId: null } as unknown as RouteContext))
        ?? new Response("Not found", { status: 404 });
    } catch (error) {
      response = errorResponse(error);
    } finally {
      served.inFlight -= 1;
    }
    entry.status = response.status;
    entry.endedAt = performance.now();
    if (response.status >= 400) {
      const body = (await response.clone().json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      entry.code = `${body?.error?.code ?? ""}${response.status >= 500 ? `: ${body?.error?.message ?? ""}` : ""}`;
    }
    served.replies.push(entry);
    return response;
  },
});
const direct = `http://127.0.0.1:${server.port}/api/v0/asset-uploads`;

// ---------------------------------------------------------------------------------------
// What can go wrong with one request.

type Fault =
  | { kind: "pass" }
  /** The connection drops once this share of the body went through. */
  | { kind: "cut-body"; at: number }
  /** The whole body went up and the server answered, but the reply never arrives. */
  | { kind: "lost-reply" }
  /** The reply is cut off part-way. */
  | { kind: "cut-reply" }
  /** Nothing moves from this share of the body on, for `ms` or (null) until the client gives up. */
  | { kind: "silent-body"; at: number; ms: number | null }
  /** The server answered; the reply is held back. */
  | { kind: "silent-reply"; ms: number | null }
  /** Something in between answers instead. `reached`: the server handled the request first. */
  | { kind: "made-reply"; reached: boolean; status: number; body: string }
  /** The server gets the request twice: the copy alongside the original, or after its reply. */
  | { kind: "twice"; when: "with" | "after" };

const PASS: Fault = { kind: "pass" };

const MADE_REPLIES: ReadonlyArray<readonly [number, string]> = [
  [500, '{"error":{"code":"internal_error","message":"boom"}}'],
  [500, "<html><body>Internal Server Error</body></html>"],
  [502, "<html><body>502 Bad Gateway</body></html>"],
  [503, '{"error":{"code":"unavailable","message":"Service Unavailable"}}'],
  [503, ""],
  [429, '{"error":{"code":"too_many_uploads","message":"Too many uploads are in progress."}}'],
  [429, ""],
  // 200 with a body that is not the protocol's.
  [200, ""],
  [200, '{"offset":'],
  [200, '{"offs\u0000et":12,,}'],
  [200, "<html><body>Sign in to this network</body></html>"],
  [200, "null"],
  [200, "[]"],
  [200, "{}"],
  [200, '{"offset":"12"}'],
  [200, '{"offset":-1}'],
  [200, '{"offset":1.5}'],
  [200, '{"offset":1e300}'],
  [200, '{"asset":{}}'],
  [200, '{"asset":{"assetId":7}}'],
  // "Nothing held": true of no upload here, and harmless, since the server skips what it has.
  [200, '{"offset":0}'],
  [409, ""],
  [409, '{"error":{"code":"upload_superseded","message":"A newer request took over this upload"}}'],
  [409, '{"error":{"code":"upload_offset_mismatch","message":"Continue this upload from its offset"},"offset":"x"}'],
];

interface Entry {
  method: string;
  path: string;
  id: string | null;
  offset: number | null;
  length: number | null;
  contentLength: number;
  forwarded: number;
  fault: Fault;
  /** Throttle: bytes per second up to each body offset; unlimited after the last. */
  rates: Array<{ until: number; bytesPerSecond: number }>;
  /** A cancel waiting for this share of the body to go through. */
  actAt: number | null;
}

// ---------------------------------------------------------------------------------------
// A round: its files, what each does, and what happens around them.

type Script = "plain" | "two-windows" | "cancel-reupload" | "cancel-discard";

interface Call {
  window: number;
  controller: AbortController;
  promise: Promise<void>;
  state: "pending" | "done" | "failed";
  assetId: string | null;
  error: unknown;
  peak: number;
  whole: boolean;
  aborted: boolean;
  retrying: boolean[];
}

interface Actor {
  index: number;
  id: string;
  name: string;
  bytes: Uint8Array;
  digest: string;
  script: Script;
  /** The script acts at this request of the upload, at this share of its body (null: on arrival). */
  act: { request: number; fraction: number | null; discard: boolean; resume: boolean; delayMs: number } | null;
  acted: boolean;
  requests: number;
  faults: Random;
  faultsLeft: number;
  longSilences: number;
  duplicates: boolean;
  calls: Call[];
  /** The highest offset a server reply that reached the client has named. */
  delivered: number;
  /** Cancelled for good: nothing of it should stay on the server. */
  cancelled: boolean;
  cancelledAt: number | null;
  /** The server was told to drop it at some point, so what it holds may have gone back. */
  discarded: boolean;
  discardReached: boolean;
}

interface Round {
  seed: number;
  random: Random;
  startedAt: number;
  actors: Map<string, Actor>;
  requests: number;
  faultRate: number;
  events: Array<{ atRequest: number; kind: string; run: () => Promise<void> }>;
  tasks: Set<Promise<void>>;
  /** The upload folder was lost at some point: what the server holds may have gone back. */
  wiped: boolean;
  /** When the folder was being removed under a running server; a request caught in it may fail. */
  liveWipes: Array<[number, number]>;
  violations: string[];
  log: string[];
  counts: Record<string, number>;
  open: boolean;
}

let round: Round | null = null;
const totals: Record<string, number> = {};
const count = (name: string, by = 1) => {
  totals[name] = (totals[name] ?? 0) + by;
  if (round) round.counts[name] = (round.counts[name] ?? 0) + by;
};
const note = (text: string) => {
  if (!round) return;
  const line = `+${Math.round(performance.now() - round.startedAt)}ms ${text}`;
  round.log.push(line);
  if (VERBOSE) console.log(line);
};
const violation = (text: string) => {
  if (!round) return;
  note(`VIOLATION ${text}`);
  if (round.violations.length < 20) round.violations.push(text);
};
const short = (id: string | null) => (id ? id.slice(0, 8) : "-");

// ---------------------------------------------------------------------------------------
// The connection: every request on its own socket through a proxy that applies the faults.

const net = {
  /** Above zero, nothing gets through: connections are dropped as they arrive. */
  downs: 0,
  connections: new Set<() => void>(),
  replays: new Set<Promise<void>>(),
};
const dropConnections = () => {
  for (const close of [...net.connections]) close();
};

const madeReply = (status: number, body: string) =>
  Buffer.from(
    `HTTP/1.1 ${status} Made\r\ncontent-type: ${body.startsWith("<") ? "text/html" : "application/json"}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`
  );

/** A whole HTTP reply at the start of `received`, or null while it is still arriving. */
const wholeReply = (received: Buffer, ended: boolean): { status: number; body: Buffer } | null => {
  const end = received.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const head = received.subarray(0, end).toString("latin1");
  const status = Number(head.split(" ")[1]);
  const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? Number.NaN);
  const body = received.subarray(end + 4);
  if (Number.isFinite(length)) return body.length >= length ? { status, body: body.subarray(0, length) } : null;
  return status === 204 || ended ? { status, body } : null;
};

/** Sends a recorded request to the server again, as a network that delivers twice would. */
const replay = (request: Buffer, label: string) => {
  const task = new Promise<void>((resolve) => {
    const upstream = connect(server.port!, "127.0.0.1");
    sockets.add(upstream);
    let received = Buffer.alloc(0);
    const done = () => {
      sockets.delete(upstream);
      upstream.destroy();
      resolve();
    };
    upstream.on("connect", () => upstream.write(request));
    upstream.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      if (wholeReply(received, false)) done();
    });
    upstream.on("error", done).on("close", done);
    realSetTimeout(done, 15_000);
  }).finally(() => {
    net.replays.delete(task);
    note(`replayed ${label}`);
  });
  net.replays.add(task);
};

const proxy = createServer((client) => {
  sockets.add(client);
  let upstream: Socket | undefined;
  let closed = false;
  const closing: Array<() => void> = [];
  const close = () => {
    if (closed) return;
    closed = true;
    client.destroy();
    upstream?.destroy();
    sockets.delete(client);
    if (upstream) sockets.delete(upstream);
    net.connections.delete(close);
    for (const wake of closing.splice(0)) wake();
  };
  /** Waits `ms`, or (null) for as long as the client keeps the connection. */
  const hold = (ms: number | null) =>
    closed
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          closing.push(resolve);
          if (ms !== null) realSetTimeout(resolve, ms);
        });
  net.connections.add(close);
  client.on("error", close).on("close", close);

  let entry: Entry | undefined;
  let actor: Actor | undefined;
  let head = Buffer.alloc(0);
  let queue = Promise.resolve();
  let recorded: Buffer[] | null = null;
  let answered = false;

  const deliver = (reply: Buffer, fromServer: { status: number; body: Buffer } | null) => {
    if (closed || answered) return;
    answered = true;
    if (fromServer && actor) {
      const parsed = (() => {
        try {
          return JSON.parse(fromServer.body.toString("utf8")) as { offset?: unknown };
        } catch {
          return null;
        }
      })();
      if (typeof parsed?.offset === "number") actor.delivered = Math.max(actor.delivered, parsed.offset);
      if (entry?.method === "DELETE" && fromServer.status === 204) actor.discardReached = true;
    }
    client.end(reply, () => close());
  };

  /** The server's reply is in: what the client gets depends on the fault. */
  const onReply = async (reply: Buffer, parsed: { status: number; body: Buffer }) => {
    const fault = entry!.fault;
    if (fault.kind === "lost-reply") return close();
    if (fault.kind === "cut-reply") {
      client.write(reply.subarray(0, Math.max(1, reply.length >> 1)), () => close());
      return;
    }
    if (fault.kind === "silent-reply") {
      await hold(fault.ms);
      if (fault.ms === null) return close();
    }
    if (fault.kind === "made-reply") return deliver(madeReply(fault.status, fault.body), null);
    deliver(reply, parsed);
    if (fault.kind === "twice" && fault.when === "after" && recorded) {
      replay(Buffer.concat(recorded), `${entry!.method} ${short(entry!.id)} @${entry!.offset} after its reply`);
      recorded = null;
    }
  };

  /** Reads the request line and headers, decides the request's fate, and opens its way through. */
  const begin = (raw: Buffer): boolean => {
    const lines = raw.toString("latin1").split("\r\n");
    const [method = "", target = ""] = lines[0]!.split(" ");
    const url = new URL(target, "http://x");
    const id = /^\/api\/v0\/asset-uploads\/([^/]+)$/.exec(url.pathname)?.[1]?.toLowerCase() ?? null;
    const number = (name: string) => (url.searchParams.get(name) === null ? null : Number(url.searchParams.get(name)));
    entry = {
      method,
      path: url.pathname,
      id,
      offset: number("offset"),
      length: number("length"),
      contentLength: Number(/^content-length: *(\d+)/im.exec(raw.toString("latin1"))?.[1] ?? 0),
      forwarded: 0,
      fault: PASS,
      rates: [],
      actAt: null,
    };
    actor = round?.open && id ? round.actors.get(id) : undefined;
    if (round?.open) arrived(round, entry, actor);
    if (net.downs > 0) {
      count("dropped while down");
      close();
      return false;
    }
    const fault = entry.fault;
    if (fault.kind !== "pass") {
      note(`${method} ${short(id)} @${entry.offset ?? "-"} +${entry.contentLength}: ${JSON.stringify(fault)}`);
    }
    if (fault.kind === "made-reply" && !fault.reached) {
      deliver(madeReply(fault.status, fault.body), null);
      return false;
    }
    upstream = connect(server.port!, "127.0.0.1");
    sockets.add(upstream);
    let received = Buffer.alloc(0);
    let replied = false;
    const check = (ended: boolean) => {
      if (replied) return;
      const parsed = wholeReply(received, ended);
      if (parsed) {
        replied = true;
        void onReply(received, parsed);
      } else if (ended) close();
    };
    upstream.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      check(false);
    });
    upstream.on("error", close).on("end", () => check(true)).on("close", () => check(true));
    upstream.write(raw);
    if (fault.kind === "twice") recorded = [raw];
    return true;
  };

  const bodyDone = () => {
    const fault = entry!.fault;
    if (fault.kind === "twice" && fault.when === "with" && recorded) {
      replay(Buffer.concat(recorded), `${entry!.method} ${short(entry!.id)} @${entry!.offset} alongside`);
      recorded = null;
    }
  };

  const forward = async (body: Buffer) => {
    const current = entry!;
    const fault = current.fault;
    for (let at = 0; at < body.length; at += 8 * KIB) {
      const piece = body.subarray(at, at + 8 * KIB);
      if (closed || answered) return;
      const next = current.forwarded + piece.length;
      if (fault.kind === "cut-body" && next > fault.at) {
        // Let what went through reach the server before the connection goes.
        await sleep(20);
        return close();
      }
      if (fault.kind === "silent-body" && current.forwarded <= fault.at && next > fault.at) {
        await hold(fault.ms);
        if (closed || fault.ms === null) return close();
      }
      const rate = current.rates.find(({ until }) => current.forwarded < until)?.bytesPerSecond ?? 0;
      if (rate > 0) await sleep((piece.length / rate) * 1000);
      if (closed || answered) return;
      current.forwarded = next;
      upstream!.write(piece);
      recorded?.push(Buffer.from(piece));
      if (current.actAt !== null && next > current.actAt && actor) {
        current.actAt = null;
        act(actor);
      }
    }
    if (current.forwarded >= current.contentLength) bodyDone();
  };

  client.on("data", (data: Buffer) => {
    client.pause();
    queue = queue
      .then(async () => {
        if (closed) return;
        let body = data;
        if (!entry) {
          head = Buffer.concat([head, data]);
          const end = head.indexOf("\r\n\r\n");
          if (end < 0) return void client.resume();
          body = head.subarray(end + 4);
          if (!begin(head.subarray(0, end + 4))) return;
          if (entry!.contentLength === 0) bodyDone();
        }
        await forward(body);
        if (!closed) client.resume();
      })
      .catch(close);
  });
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = (proxy.address() as { port: number }).port;

// ---------------------------------------------------------------------------------------
// The renderer: just enough of a browser for the uploader.

const listeners = { online: 0 };
const target = new EventTarget();
const connection = { onLine: true, offline: 0 };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: connection });
Object.assign(globalThis, {
  XMLHttpRequest: SocketXHR,
  window: {
    addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
      if (type === "online") listeners.online += 1;
      target.addEventListener(type, listener, options);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      if (type === "online") listeners.online -= 1;
      target.removeEventListener(type, listener);
    },
  },
});
/** The browser's own idea of the connection; several causes of "offline" may overlap. */
const setOffline = (offline: boolean) => {
  connection.offline += offline ? 1 : -1;
  const onLine = connection.offline === 0;
  if (onLine === connection.onLine) return;
  connection.onLine = onLine;
  target.dispatchEvent(new Event(onLine ? "online" : "offline"));
};

// Timers the uploader starts, so a round can tell that none outlive it.
const timers = new Map<unknown, string>();
globalThis.setTimeout = ((run: (...values: unknown[]) => void, ms?: number, ...values: unknown[]) => {
  const id = realSetTimeout(() => {
    timers.delete(id);
    run(...values);
  }, ms);
  timers.set(id, `${ms} ms`);
  return id;
}) as typeof setTimeout;
globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
  timers.delete(id);
  realClearTimeout(id);
}) as typeof clearTimeout;

// The uploader drops an upload with fetch. Each goes through the proxy on its own socket.
const fetches = new Set<Promise<unknown>>();
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const task = new Promise<Response>((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    sockets.add(socket);
    let received = Buffer.alloc(0);
    socket.on("connect", () =>
      socket.write(`${init?.method ?? "GET"} ${url.pathname}${url.search} HTTP/1.1\r\nhost: ${url.host}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
    );
    socket.on("data", (data: Buffer) => { received = Buffer.concat([received, data]); });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      sockets.delete(socket);
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(received.toString("latin1"))?.[1] ?? 0);
      if (status) resolve(new Response(null, { status }));
      else reject(new TypeError("fetch failed"));
    });
  });
  fetches.add(task);
  void task.catch(() => undefined).finally(() => fetches.delete(task));
  return task;
}) as typeof fetch;

const rejections: unknown[] = [];
process.on("unhandledRejection", (reason) => void rejections.push(reason));
const serverErrors: string[] = [];
const realConsoleError = console.error;
// The server logs each unexpected failure; a round keeps them for its report instead.
console.error = (...values: unknown[]) => void serverErrors.push(values.map((value) => (value instanceof Error ? value.stack ?? value.message : String(value))).join(" "));

mock.module("../../src/renderer/client/auth", () => ({ getAuthToken: () => null, expireAuthToken() {} }));
mock.module("../../src/renderer/client/http", () => ({ API_BASE: `http://127.0.0.1:${proxyPort}` }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));
const { discardAttachmentUpload, setResumableUploads, uploadAttachment, uploadLink, UPLOAD_TUNING } =
  await import("../../src/renderer/lib/asset-upload");

SocketXHR.onSend = (method, url) => {
  const id = /\/asset-uploads\/([^/?]+)/.exec(url.pathname)?.[1]?.toLowerCase();
  const actor = id ? round?.actors.get(id) : undefined;
  if (actor?.cancelledAt != null) violation(`${method} for ${short(actor.id)} sent after it was cancelled`);
};

// ---------------------------------------------------------------------------------------
// The uploads.

/** What the server holds of an upload right now, read from its folder. */
const serverHeld = (actor: Actor): number => {
  try {
    return statSync(join(uploadsFolder(), `${actor.id}.part`)).size;
  } catch {
    // No partial file: either nothing is held or the upload is finished and stored.
  }
  try {
    return (JSON.parse(readFileSync(join(uploadsFolder(), `${actor.id}.json`), "utf8")) as { asset?: unknown }).asset
      ? actor.bytes.length
      : 0;
  } catch {
    return 0;
  }
};

const startCall = (current: Round, actor: Actor, resume: boolean) => {
  const total = actor.bytes.length;
  const controller = new AbortController();
  const call: Call = {
    window: actor.calls.length,
    controller,
    promise: Promise.resolve(),
    state: "pending",
    assetId: null,
    error: null,
    peak: 0,
    whole: false,
    aborted: false,
    retrying: [],
  };
  const who = `${short(actor.id)}#${call.window}`;
  note(`start ${who} (${actor.script}, ${total} bytes${resume ? ", resume" : ""})`);
  call.promise = uploadAttachment(new Blob([actor.bytes], { type: "application/octet-stream" }), actor.name, "application/octet-stream", {
    uploadId: actor.id,
    signal: controller.signal,
    ...(resume ? { resume: true } : {}),
    onProgress: (sent, reportedTotal, advanced) => {
      count("progress reports");
      if (round !== current) return void rejections.push(new Error(`${who} reported progress after its round`));
      if (call.state !== "pending") violation(`${who} reported progress after it settled`);
      if (call.aborted) violation(`${who} reported progress after it was cancelled`);
      if (call.whole) violation(`${who} reported progress after reporting the file whole`);
      if (reportedTotal !== total) violation(`${who} reported a total of ${reportedTotal}, not ${total}`);
      if (!Number.isFinite(sent) || sent < 0 || sent > total) violation(`${who} reported ${sent} of ${total}`);
      // "Advanced" is getting further than ever before. The number shown stops one byte short
      // of the whole file until it is stored, so the last byte advances without the number moving.
      if (advanced ? sent <= call.peak && sent !== total - 1 : sent > call.peak) {
        violation(`${who} reported ${sent} after ${call.peak} as advanced=${advanced}`);
      }
      call.peak = Math.max(call.peak, sent);
      if (sent === total) {
        // Only the stored file is whole; the reply saying so has just been delivered.
        call.whole = true;
        if (actor.delivered < total) violation(`${who} reported the file whole before the server said so`);
        return;
      }
      // Never more than the server has acknowledged plus the chunk in flight.
      const chunk = UPLOAD_TUNING.maxChunkBytes;
      if (sent > actor.delivered + chunk) {
        violation(`${who} reported ${sent} with ${actor.delivered} acknowledged and chunks of at most ${chunk}`);
      }
      // ...and, unless the server lost or dropped what it had, never more than it holds.
      if (!current.wiped && !actor.discarded) {
        const held = serverHeld(actor);
        if (sent > held + chunk) violation(`${who} reported ${sent} with ${held} on the server and chunks of at most ${chunk}`);
      }
    },
    onRetrying: (retrying) => {
      if (call.state !== "pending" || call.aborted) violation(`${who} changed to retrying=${retrying} after it ended`);
      if (retrying === (call.retrying.at(-1) ?? false)) violation(`${who} said retrying=${retrying} twice in a row`);
      call.retrying.push(retrying);
    },
  }).then(
    (asset) => {
      call.state = "done";
      call.assetId = asset.assetId;
      note(`done ${who}`);
    },
    (error: unknown) => {
      call.state = "failed";
      call.error = error;
      note(`failed ${who}: ${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`);
    }
  );
  actor.calls.push(call);
};

/** The script's move: a second window opens, or the upload is cancelled. */
const act = (actor: Actor) => {
  const current = round;
  if (!current?.open || actor.acted || !actor.act) return;
  actor.acted = true;
  const { discard, resume, delayMs } = actor.act;
  count(`script: ${actor.script}`);
  if (actor.script === "two-windows") {
    startCall(current, actor, resume);
    return;
  }
  const call = actor.calls.at(-1)!;
  note(`cancel ${short(actor.id)}#${call.window}${discard ? " and discard" : ""}`);
  if (actor.script === "cancel-discard") {
    actor.cancelled = true;
    actor.cancelledAt = performance.now();
  }
  if (discard) actor.discarded = true;
  call.aborted = true;
  call.controller.abort();
  if (discard) discardAttachmentUpload(actor.id);
  if (actor.script !== "cancel-reupload") return;
  // The same file again under the same ID, as when a removed draft's send is retried.
  const again = async () => {
    if (delayMs > 0) await sleep(delayMs);
    if (round === current && current.open) startCall(current, actor, resume);
  };
  const task = again().finally(() => current.tasks.delete(task));
  current.tasks.add(task);
};

/** A request reached the proxy: count it, run what the schedule has for this moment, pick its fault. */
const arrived = (current: Round, entry: Entry, actor: Actor | undefined) => {
  current.requests += 1;
  count(`requests: ${entry.method}`);
  for (const event of current.events.splice(0, current.events.findIndex(({ atRequest }) => atRequest > current.requests) >>> 0)) {
    note(`event ${event.kind}`);
    count(`event: ${event.kind}`);
    const task = event.run().finally(() => current.tasks.delete(task));
    current.tasks.add(task);
  }
  if (!actor || entry.method === "DELETE") return;
  actor.requests += 1;
  const random = actor.faults;
  const body = entry.contentLength;
  if (actor.act && !actor.acted && actor.requests === actor.act.request) {
    if (actor.act.fraction === null || body === 0) queueMicrotask(() => act(actor));
    else entry.actAt = Math.floor(actor.act.fraction * (body - 1));
  }
  if (random.chance(0.3) && body > 0) {
    let until = 0;
    for (let segment = random.int(1, 3); segment > 0; segment -= 1) {
      until += random.int(8, 96) * KIB;
      entry.rates.push({ until, bytesPerSecond: random.pick([256 * KIB, MIB, 4 * MIB, 0]) });
    }
    count("throttled requests");
  }
  if (actor.faultsLeft <= 0 || !random.chance(current.faultRate)) return;
  actor.faultsLeft -= 1;
  const last = entry.method === "POST" && entry.offset !== null && entry.length !== null && entry.offset + body >= entry.length;
  const at = Math.floor(random.next() * body);
  const long = actor.longSilences > 0;
  const [status, text] = random.pick(MADE_REPLIES);
  entry.fault = random.weighted<Fault>([
    [body > 0 ? 3 : 0, { kind: "cut-body", at }],
    [last ? 9 : 3, { kind: "lost-reply" }],
    [1, { kind: "cut-reply" }],
    [body > 0 ? 2 : 0, { kind: "silent-body", at, ms: random.int(40, 250) }],
    [body > 0 && long ? 1 : 0, { kind: "silent-body", at, ms: null }],
    [1, { kind: "silent-reply", ms: random.int(40, 250) }],
    [long ? 1 : 0, { kind: "silent-reply", ms: null }],
    [3, { kind: "made-reply", reached: false, status, body: text }],
    [2, { kind: "made-reply", reached: true, status, body: text }],
    [actor.duplicates ? 3 : 0, { kind: "twice", when: random.pick(["with", "after"] as const) }],
  ]);
  const fault = entry.fault;
  if ((fault.kind === "silent-body" || fault.kind === "silent-reply") && fault.ms === null) actor.longSilences -= 1;
  count(
    `fault: ${fault.kind}${"ms" in fault ? (fault.ms === null ? " (until given up)" : " (brief)") : ""}${fault.kind === "made-reply" ? ` ${fault.status}${fault.reached ? " after the server" : ""}` : ""}${last ? ", last chunk" : ""}`
  );
};

const idle = async (what: () => boolean, limitMs: number) => {
  const deadline = performance.now() + limitMs;
  while (!what()) {
    if (performance.now() > deadline) return false;
    await sleep(5);
  }
  return true;
};

/** A server process ending and another starting over the same folder, or over an emptied one. */
const restart = async (current: Round, random: Random, wiped: boolean) => {
  net.downs += 1;
  try {
    dropConnections();
    // A process that has exited writes nothing more.
    await idle(() => served.inFlight === 0, 20_000);
    if (wiped) {
      current.wiped = true;
      await rm(uploadsFolder(), { recursive: true, force: true });
    }
    app.assetUploads = new AssetUploadSessions(assets);
    await sleep(random.int(5, 80));
  } finally {
    net.downs -= 1;
  }
};

const plan = (seed: number): Round => {
  const random = randomFrom(seed);
  const current: Round = {
    seed,
    random,
    startedAt: performance.now(),
    actors: new Map(),
    requests: 0,
    faultRate: random.pick([0.15, 0.35, 0.6]),
    events: [],
    tasks: new Set(),
    wiped: false,
    liveWipes: [],
    violations: [],
    log: [],
    counts: {},
    open: true,
  };
  const first = random.pick([16 * KIB, 64 * KIB, 256 * KIB]);
  Object.assign(UPLOAD_TUNING, {
    backoffMs: [15, 30, 60, 120],
    idleMs: IDLE_MS,
    // Either chunks adapt to the link as they go, or they never change size.
    chunkMs: random.chance(0.6) ? { min: 15, target: 40, max: 120 } : { min: 0, target: 1, max: Number.POSITIVE_INFINITY },
    firstChunkBytes: first,
    minChunkBytes: 16 * KIB,
    maxChunkBytes: Math.max(first, random.pick([64 * KIB, 256 * KIB, 2 * MIB])),
    // Small enough that the round's big file goes up without a digest, as a real big one does.
    maxDigestBytes: MIB,
  });
  uploadLink.chunkBytes = 0;
  const sizes: number[] = [];
  const menu = [
    () => 1,
    () => first,
    () => first - 1,
    () => first + 1,
    () => 16 * KIB + random.int(-1, 1),
    () => random.int(2, 3 * first),
    () => random.int(200 * KIB, 900 * KIB),
    () => random.int(2, 4096),
  ];
  for (let files = random.int(3, 5); files > 0; files -= 1) sizes.push(random.pick(menu)());
  // One file too big to hash first, most rounds.
  if (random.chance(0.6)) sizes.push(random.int(MIB + 1, 3 * MIB));
  sizes.forEach((size, index) => {
    const bytes = new Uint8Array(size);
    const fill = randomFrom(seed * 31 + index);
    for (let at = 0; at < size; at += 1) bytes[at] = fill.int(0, 255);
    const script = random.weighted<Script>([[4, "plain"], [2, "two-windows"], [2, "cancel-reupload"], [2, "cancel-discard"]]);
    const id = `${random.hex(8)}-${random.hex(4)}-4${random.hex(3)}-a${random.hex(3)}-${random.hex(12)}`;
    current.actors.set(id, {
      index,
      id,
      name: `chaos-${index}.bin`,
      bytes,
      digest: sha256(bytes),
      script,
      act:
        script === "plain"
          ? null
          : {
              request: random.int(1, 6),
              fraction: random.chance(0.7) ? random.next() : null,
              discard: script === "cancel-discard" || random.chance(0.5),
              resume: random.chance(0.6),
              delayMs: random.chance(0.5) ? 0 : random.int(1, 60),
            },
      acted: false,
      requests: 0,
      faults: randomFrom(seed * 131 + index),
      faultsLeft: random.int(0, 6),
      longSilences: random.chance(0.25) ? 1 : 0,
      // A copy delivered after the upload was dropped would start it again; see the report.
      duplicates: script !== "cancel-discard",
      calls: [],
      delivered: 0,
      cancelled: false,
      cancelledAt: null,
      discarded: false,
      discardReached: false,
    });
  });
  // The same bytes attached twice are two uploads and one stored file.
  if (random.chance(0.3)) {
    const twin = random.pick([...current.actors.values()]);
    const id = `${random.hex(8)}-${random.hex(4)}-4${random.hex(3)}-a${random.hex(3)}-${random.hex(12)}`;
    current.actors.set(id, {
      ...twin,
      index: current.actors.size,
      id,
      name: "chaos-twin.bin",
      script: "plain",
      act: null,
      faults: randomFrom(seed * 131 + 99),
      duplicates: true,
      calls: [],
    });
  }
  const eventKinds: Array<readonly [number, readonly [string, () => Promise<void>]]> = [
    [2, ["server restart", () => restart(current, random, false)]],
    [1, ["server restart, upload folder lost", () => restart(current, random, true)]],
    [
      LIVE_WIPE ? 1 : 0,
      [
        "upload folder lost under the running server",
        async () => {
          current.wiped = true;
          const from = performance.now();
          await rm(uploadsFolder(), { recursive: true, force: true });
          current.liveWipes.push([from, performance.now()]);
        },
      ],
    ],
    [
      2,
      [
        "network outage",
        async () => {
          const noticed = random.chance(0.6);
          const ms = random.int(20, 400);
          net.downs += 1;
          dropConnections();
          if (noticed) setOffline(true);
          await sleep(ms);
          net.downs -= 1;
          if (noticed) setOffline(false);
        },
      ],
    ],
    [
      2,
      [
        "offline/online flapping",
        async () => {
          for (let flaps = random.int(1, 6); flaps > 0; flaps -= 1) {
            setOffline(true);
            await sleep(random.int(0, 40));
            setOffline(false);
            await sleep(random.int(0, 40));
          }
        },
      ],
    ],
    [
      1,
      [
        "online events with nothing wrong",
        async () => {
          for (let events = random.int(1, 5); events > 0; events -= 1) {
            target.dispatchEvent(new Event("online"));
            await sleep(random.int(0, 20));
          }
        },
      ],
    ],
  ];
  for (let events = random.weighted([[2, 0], [3, 1], [2, 2], [1, 3]]); events > 0; events -= 1) {
    const [kind, run] = random.weighted(eventKinds);
    current.events.push({ atRequest: random.int(1, 30), kind, run });
  }
  current.events.sort((left, right) => left.atRequest - right.atRequest);
  return current;
};

/** Everything the round started has ended: uploads, drops, copies, events, and the server's own work. */
const settled = async (current: Round) => {
  for (;;) {
    const pending = [...current.actors.values()].flatMap(({ calls }) => calls).filter(({ state }) => state === "pending");
    if (pending.length === 0 && current.tasks.size === 0) break;
    await Promise.all([...pending.map(({ promise }) => promise), ...current.tasks]);
  }
  current.open = false;
  await Promise.all([...fetches].map((task) => task.catch(() => undefined)));
  await Promise.all([...net.replays]);
  return idle(() => net.connections.size === 0 && served.inFlight === 0 && fetches.size === 0 && net.replays.size === 0, 30_000);
};

const describeCall = (actor: Actor, call: Call) =>
  `${short(actor.id)}#${call.window} ${actor.script} ${actor.bytes.length}B ${call.state} peak=${call.peak} delivered=${actor.delivered} held=${serverHeld(actor)}`;

const verify = async (current: Round) => {
  const actors = [...current.actors.values()];
  const live = current.liveWipes;
  // What the server answered, and whether any of it was its own failure.
  for (const reply of served.replies) {
    count(`server: ${reply.status}${reply.code && reply.status < 500 ? ` ${reply.code}` : ""}`);
    if (reply.status >= 500) {
      // Its folder vanishing under a request is the one failure that is the server's own.
      if (!live.some(([from, to]) => reply.startedAt <= to && reply.endedAt >= from)) {
        violation(`the server answered ${reply.status} (${reply.code}) to ${reply.method} ${reply.path}`);
      }
    } else if (reply.status === 422 && !current.wiped) {
      violation(`the server found an upload corrupt (${reply.code}) though nothing damaged it: ${reply.path}`);
    } else if (reply.status >= 400 && reply.status !== 409 && reply.status !== 422 && reply.code !== "upload_interrupted") {
      violation(`the uploader made a request the server refused: ${reply.status} ${reply.code} ${reply.method} ${reply.path}`);
    }
  }
  const blobs = new Set(
    readdirSync(assets.root).flatMap((entry) => (/^[a-f0-9]{64}\.blob$/.test(entry) ? [entry.slice(0, 64)] : []))
  );
  for (const actor of actors) {
    const who = short(actor.id);
    for (const call of actor.calls) {
      if (call.state === "pending") violation(`${who}#${call.window} never ended`);
      if (call.state === "done" && call.assetId !== actor.digest) violation(`${who}#${call.window} was told its file is ${call.assetId}, not ${actor.digest}`);
      if (call.state === "done" && !call.aborted && !call.whole) violation(`${who}#${call.window} finished without reporting the file whole`);
      if (call.state === "done" && call.retrying.at(-1) === true) violation(`${who}#${call.window} finished still marked retrying`);
      if (call.state === "failed" && !call.aborted) {
        violation(`${who}#${call.window} failed though nobody cancelled it: ${call.error instanceof Error ? call.error.message : String(call.error)}`);
      }
    }
    if (actor.calls.length === 0) violation(`${who} never started`);
    const record = join(uploadsFolder(), `${actor.id}.json`);
    const part = join(uploadsFolder(), `${actor.id}.part`);
    const exists = (path: string) => { try { statSync(path); return true; } catch { return false; } };
    if (actor.cancelled) {
      count("uploads cancelled and discarded");
      // Dropping an upload is best-effort: nothing can be promised of one whose DELETE was lost.
      if (!actor.discardReached) {
        count("discards that never reached the server");
        continue;
      }
      const status = (await (await fetch0(`${direct}/${actor.id}`)).json()) as { offset?: number; asset?: unknown };
      if (status.offset !== 0 || status.asset) violation(`${who} was cancelled and dropped, yet the server holds ${JSON.stringify(status)}`);
      if (exists(part) || exists(record)) violation(`${who} was cancelled and dropped, yet its files are still in the upload folder`);
      continue;
    }
    count("uploads finished");
    // Every window that was not cancelled got the stored file.
    const finished = actor.calls.filter((call) => !call.aborted);
    if (finished.length === 0 || finished.some((call) => call.state !== "done")) violation(`${who} did not finish in every window`);
    if (!blobs.has(actor.digest)) {
      violation(`${who} is not in the store`);
    } else if (!Buffer.from(actor.bytes).equals(readFileSync(assets.contentPath(actor.digest)))) {
      violation(`${who} is stored with different bytes`);
    }
    if (!current.wiped && !actor.discarded) {
      const status = (await (await fetch0(`${direct}/${actor.id}`)).json()) as { offset?: number; asset?: { assetId?: string } };
      if (status.offset !== actor.bytes.length || status.asset?.assetId !== actor.digest) {
        violation(`${who} finished, yet the server says ${JSON.stringify(status)}`);
      }
      if (exists(part)) violation(`${who} finished, yet a partial file is left in the upload folder`);
    }
  }
  // One stored file per distinct file, and nothing else: a misassembled upload would be a stranger here.
  const known = new Set(actors.map(({ digest }) => digest));
  for (const blob of blobs) {
    if (!known.has(blob)) violation(`the store holds ${blob}, which is no file of this round`);
    else if (sha256(readFileSync(assets.contentPath(blob))) !== blob) violation(`the store's ${blob} does not hash to its name`);
  }
  for (const entry of readdirSync(assets.root)) {
    if (entry !== "uploads" && !/^[a-f0-9]{64}\.(blob|json)$/.test(entry)) violation(`the store was left with ${entry}`);
  }
  if (!current.wiped) {
    for (const entry of readdirSync(uploadsFolder(), { withFileTypes: true }).filter((file) => file.name.endsWith(".tmp"))) {
      violation(`the upload folder was left with ${entry.name}`);
    }
  }
  if (listeners.online !== 0) violation(`${listeners.online} "online" listeners were left behind`);
  // A timer that fired in the last instant may still be on its way out.
  if (!(await idle(() => timers.size === 0, 2_000))) violation(`timers were left running: ${[...timers.values()].join(", ")}`);
  // A socket just destroyed reports its close a moment later.
  if (!(await idle(() => sockets.size === 0, 5_000))) violation(`${sockets.size} sockets were left open`);
  if (rejections.length > 0) violation(`unhandled rejections: ${rejections.splice(0).map(String).join("; ")}`);
};
/** The test's own requests go straight to the server, past the proxy and the wrapped fetch. */
const fetch0 = (url: string) =>
  new Promise<{ json: () => Promise<unknown> }>((resolve, reject) => {
    const { hostname, port, pathname } = new URL(url);
    const socket = connect(Number(port), hostname);
    let received = Buffer.alloc(0);
    socket.on("connect", () => socket.write(`GET ${pathname} HTTP/1.1\r\nhost: ${hostname}\r\nconnection: close\r\n\r\n`));
    socket.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      const reply = wholeReply(received, false);
      if (!reply) return;
      socket.destroy();
      resolve({ json: async () => JSON.parse(reply.body.toString("utf8")) as unknown });
    });
    socket.on("error", reject);
  });

/** Stops whatever a round has running, so the next one starts clean. */
const abandon = async (current: Round) => {
  current.open = false;
  for (const actor of current.actors.values()) {
    for (const call of actor.calls) {
      call.aborted = true;
      call.controller.abort();
    }
  }
  dropConnections();
  await idle(() => served.inFlight === 0 && net.connections.size === 0, 10_000);
};

const run = async (seed: number) => {
  // A round that was cut short (its test failed under it) must not carry on into this one.
  if (round) await abandon(round);
  freshBackend();
  setResumableUploads(true);
  serverErrors.length = 0;
  const current = plan(seed);
  round = current;
  note(
    `seed ${seed}: ${[...current.actors.values()].map((actor) => `${actor.bytes.length}B ${actor.script}`).join(", ")}; events ${current.events.map(({ kind, atRequest }) => `${kind}@${atRequest}`).join(", ") || "none"}; first chunk ${UPLOAD_TUNING.firstChunkBytes}, max ${UPLOAD_TUNING.maxChunkBytes}`
  );
  for (const actor of current.actors.values()) startCall(current, actor, false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    settled(current),
    new Promise<"hung">((resolve) => { timer = realSetTimeout(() => resolve("hung"), ROUND_LIMIT_MS); }),
  ]);
  realClearTimeout(timer);
  if (finished !== true) {
    violation(
      finished === "hung"
        ? `the round was still going after ${ROUND_LIMIT_MS} ms: ${[...current.actors.values()].flatMap((actor) => actor.calls.filter(({ state }) => state === "pending").map((call) => describeCall(actor, call))).join("; ") || "uploads done, events or connections left"}`
        : "connections or server work were left over after every upload ended"
    );
    await abandon(current);
  } else {
    await verify(current);
  }
  count("rounds");
  count("files", current.actors.size);
  count("round ms", Math.round(performance.now() - current.startedAt));
  round = null;
  // The browser is online and the network up for the next round, whatever this one left.
  net.downs = 0;
  connection.offline = 0;
  connection.onLine = true;
  timers.clear();
  listeners.online = 0;
  rejections.length = 0;
  if (current.violations.length > 0) {
    console.log(
      [
        `\nUPLOAD CHAOS FAILED, seed ${seed}. Run it alone: UPLOAD_CHAOS_SEED=${seed} UPLOAD_CHAOS_ROUNDS=1 bun test ${import.meta.path}`,
        ...current.violations.map((text) => `  - ${text}`),
        "Round log (last 150 lines):",
        ...current.log.slice(-150).map((line) => `  ${line}`),
        ...(serverErrors.length ? ["Server errors:", ...serverErrors.slice(-5)] : []),
      ].join("\n")
    );
  }
  return current.violations;
};

afterAll(() => {
  console.error = realConsoleError;
  console.log(`upload chaos: seeds ${SEED}..${SEED + ROUNDS - 1}\n${Object.entries(totals).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `  ${name}: ${value}`).join("\n")}`);
  for (const socket of sockets) socket.destroy();
  proxy.close();
  void server.stop(true);
  if (folder) rmSync(folder, { recursive: true, force: true });
});

for (let index = 0; index < ROUNDS; index += 1) {
  const seed = SEED + index;
  test(
    `chaos round, seed ${seed}`,
    async () => {
      expect(await run(seed)).toEqual([]);
    },
    ROUND_LIMIT_MS + 60_000
  );
}
