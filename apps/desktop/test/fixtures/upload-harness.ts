import { createHash } from "node:crypto";

// A renderer stand-in for upload tests: virtual time, a server that follows the resumable
// upload contract (ASSET_UPLOAD_ID in packages/contracts/src/media-input.ts), and an
// XMLHttpRequest whose connection to it can be slowed, cut, stalled or refused.

const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;

/** Virtual time: timers and clocks only move when a test advances them. */
export const clock = (() => {
  let now = 1_000_000;
  let nextId = 0;
  const timers = new Map<number, { at: number; every?: number; run: () => void }>();
  const setTimer = (run: () => void, ms = 0, every?: number) => {
    nextId += 1;
    timers.set(nextId, { at: now + Math.max(0, ms), every, run });
    return nextId;
  };
  const clear = (id?: unknown) => void timers.delete(id as number);
  const api = {
    setTimeout: (run: () => void, ms?: number) => setTimer(run, ms),
    setInterval: (run: () => void, ms = 0) => setTimer(run, ms, Math.max(1, ms)),
    clearTimeout: clear,
    clearInterval: clear,
  };
  Object.assign(globalThis, api);
  performance.now = () => now;
  Date.now = () => now;
  // Hashing a file and reading a blob take real time, and more of it on a busy machine.
  // Virtual time waits for them: otherwise a timeout can pass before the upload it guards
  // has sent its first byte.
  let working = 0;
  const counted = <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async function (this: unknown, ...args: A): Promise<R> {
      working += 1;
      try {
        return await run.apply(this, args);
      } finally {
        working -= 1;
      }
    };
  SubtleCrypto.prototype.digest = counted(SubtleCrypto.prototype.digest) as SubtleCrypto["digest"];
  Blob.prototype.arrayBuffer = counted(Blob.prototype.arrayBuffer);
  /** Lets promise chains and real I/O (reading blobs, hashing) run. */
  const settle = async () => {
    for (let quiet = 0; quiet < 12; ) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
      quiet = working > 0 ? 0 : quiet + 1;
    }
  };
  const runNext = (limit: number): boolean => {
    let due: [number, { at: number; every?: number; run: () => void }] | undefined;
    for (const entry of timers) {
      if (entry[1].at <= limit && (!due || entry[1].at < due[1].at)) due = entry;
    }
    if (!due) return false;
    const [id, timer] = due;
    now = Math.max(now, timer.at);
    if (timer.every) timer.at = now + timer.every;
    else timers.delete(id);
    timer.run();
    return true;
  };
  return {
    ...api,
    now: () => now,
    settle,
    /** How many timers are waiting to run. */
    pending: () => timers.size,
    /** The waiting timers, for a failure message: when each is due and what it runs. */
    describe: () =>
      [...timers.values()].map(
        ({ at, every, run }) => `${every ? `every ${every} ms` : `in ${at - now} ms`}: ${String(run).replace(/\s+/g, " ").slice(0, 90)}`
      ),
    /** Forgets every waiting timer, as when the page that set them is gone. */
    clearAll: () => timers.clear(),
    /** Moves time forward by `ms`, running every timer that comes due on the way. */
    async advance(ms: number) {
      const limit = now + ms;
      await settle();
      for (let quiet = 0; quiet < 4; ) {
        if (runNext(limit)) quiet = 0;
        // Work in real time (reading a blob, hashing it) may be about to set the next timer.
        else if ((quiet += 1) < 4) await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
        await settle();
      }
      now = limit;
    },
    /** Runs timers until `done` holds; fails if time runs out or nothing is left to wait for. */
    async until(done: () => boolean, maxMs = 6 * 60 * 60_000) {
      const limit = now + maxMs;
      await settle();
      let quiet = 0;
      while (!done()) {
        if (runNext(limit)) quiet = 0;
        // Reading a blob or hashing it takes real time; give those a moment before giving up.
        else if ((quiet += 1) > 100) throw new Error(`Nothing left to wait for at +${now - 1_000_000} ms`);
        else await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
        await settle();
      }
    },
    /** Waits for a promise, running timers meanwhile. */
    async result<T>(promise: Promise<T>, maxMs?: number): Promise<T> {
      let settled = false;
      promise.then(() => { settled = true; }, () => { settled = true; });
      await this.until(() => settled, maxMs);
      return promise;
    },
  };
})();

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A file whose every byte depends on its position, so a misplaced chunk changes the digest. */
export const bytesOf = (length: number, seed = 7) => {
  const bytes = new Uint8Array(length);
  let state = seed;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[index] = state >>> 16;
  }
  return bytes;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Session {
  length: number;
  sha256?: string;
  fileName: string;
  mimeType: string;
  /** The file's bytes; the first `held` of them have arrived. */
  data: Uint8Array;
  held: number;
  asset?: Record<string, unknown>;
}

interface Reply {
  status: number;
  body?: unknown;
}

export interface ServerRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  /** Bytes of the body the server took in before the request ended. */
  received: number;
  status?: number;
  at: number;
}

/** What the server is doing with a request body as it arrives. */
interface Intake {
  write(chunk: Uint8Array): void;
  /** The body ended normally. */
  end(): Reply;
  /** The connection went away; what was written stays. */
  abort(): void;
}

export class FakeServer {
  token: string | null = "token-1";
  /** False for a server without resumable uploads: the routes do not exist. */
  resumable = true;
  maxBytes = 200 * 1024 * 1024;
  sessions = new Map<string, Session>();
  assets = new Map<string, { bytes: Uint8Array; fileName: string; mimeType: string; voiceNote: boolean }>();
  requests: ServerRequest[] = [];
  /** Replies to the next matching requests instead of handling them. */
  refusals: Array<{ match?: (request: ServerRequest) => boolean; reply: Reply; whenBodyRead?: boolean }> = [];
  private writers = new Map<string, () => void>();

  refuse(reply: Reply, times = 1, match?: (request: ServerRequest) => boolean, whenBodyRead = false) {
    for (let index = 0; index < times; index += 1) this.refusals.push({ reply, match, whenBodyRead });
  }

  heldBytes(id: string) {
    return this.sessions.get(id.toLowerCase())?.held ?? 0;
  }

  posts(id?: string) {
    return this.requests.filter(
      (request) => request.method === "POST" && (!id || request.path.endsWith(id))
    );
  }

  private error(status: number, code: string, extra: Record<string, unknown> = {}): Reply {
    return { status, body: { error: { code, message: code }, ...extra } };
  }

  private asset(bytes: Uint8Array, fileName: string, mimeType: string, voiceNote: boolean) {
    const assetId = sha256(bytes);
    this.assets.set(assetId, { bytes, fileName, mimeType, voiceNote });
    return { assetId, fileName, mimeType, byteSize: bytes.length, kind: "file" };
  }

  private finish(id: string, session: Session, voiceNote: boolean): Reply {
    const bytes = session.data;
    if (session.sha256 && sha256(bytes) !== session.sha256) {
      this.sessions.delete(id);
      return this.error(422, "upload_corrupt");
    }
    session.asset = this.asset(bytes, session.fileName, session.mimeType, voiceNote);
    return { status: 201, body: { offset: session.length, asset: session.asset } };
  }

  /** Starts handling a request. A Reply settles it before any body; an Intake takes the body. */
  open(request: ServerRequest): Reply | Intake {
    this.requests.push(request);
    const refusal = this.refusals.findIndex(({ match }) => !match || match(request));
    const refused = refusal >= 0 ? this.refusals.splice(refusal, 1)[0]! : undefined;
    if (refused && !refused.whenBodyRead) return refused.reply;
    const { method, path, query, headers } = request;
    if (this.token && headers.authorization !== `Bearer ${this.token}`) return this.error(401, "unauthorized");
    const voiceNote = headers["x-openteam-voice-note"] === "1";
    const fileName = decodeURIComponent(headers["x-file-name"] ?? "attachment");
    const mimeType = headers["content-type"] ?? "application/octet-stream";
    if (method === "POST" && path === "/api/v0/assets") {
      const body: Uint8Array[] = [];
      return {
        write: (chunk) => void body.push(chunk.slice()),
        abort: () => undefined,
        end: () => {
          if (refused) return refused.reply;
          const bytes = new Uint8Array(Buffer.concat(body));
          if (bytes.length > this.maxBytes) return this.error(413, "asset_too_large");
          return { status: 201, body: this.asset(bytes, fileName, mimeType, voiceNote) };
        },
      };
    }
    const match = /^\/api\/v0\/asset-uploads\/([^/]+)$/.exec(path);
    if (!match || !this.resumable) return { status: 404, body: { error: { code: "not_found" } } };
    if (!UUID.test(match[1]!)) return this.error(400, "invalid_upload_id");
    const id = match[1]!.toLowerCase();
    // A new request for an upload ends one still in flight for it.
    this.writers.get(id)?.();
    if (method === "DELETE") {
      this.sessions.delete(id);
      return { status: 204 };
    }
    if (method === "GET") {
      const session = this.sessions.get(id);
      if (!session) return { status: 200, body: { offset: 0 } };
      if (session.asset) return { status: 200, body: { offset: session.length, asset: session.asset } };
      // Every byte arrived but the reply to the last request was lost.
      if (session.held >= session.length) {
        const reply = this.finish(id, session, voiceNote);
        return reply.status === 201 ? { ...reply, status: 200 } : reply;
      }
      return { status: 200, body: { offset: session.held } };
    }
    if (method !== "POST") return { status: 405 };
    const whole = (name: string) => {
      const value = query.get(name);
      return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
    };
    const length = whole("length");
    const offset = whole("offset");
    const digest = query.get("sha256")?.toLowerCase();
    if (!Number.isSafeInteger(length) || length <= 0) return this.error(400, "invalid_upload");
    if (length > this.maxBytes) return this.error(413, "asset_too_large");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > length) return this.error(400, "invalid_upload");
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) return this.error(400, "invalid_upload");
    let session = this.sessions.get(id);
    if (session?.asset) return { status: 201, body: { offset: session.length, asset: session.asset } };
    // The same ID for a different file is a new upload.
    if (session && (session.length !== length || (digest && session.sha256 && session.sha256 !== digest))) {
      session = undefined;
    }
    if (!session) {
      session = { length, fileName, mimeType, data: new Uint8Array(length), held: 0, ...(digest ? { sha256: digest } : {}) };
      this.sessions.set(id, session);
    }
    const current = session;
    if (offset > current.held) {
      return this.error(409, "upload_offset_mismatch", { offset: current.held });
    }
    // Bytes the server already holds are skipped.
    let skip = current.held - offset;
    const before = current.held;
    let overflow = false;
    let open = true;
    const close = () => {
      open = false;
      if (this.writers.get(id) === close) this.writers.delete(id);
    };
    this.writers.set(id, close);
    return {
      write: (chunk) => {
        if (!open || overflow) return;
        const fresh = chunk.subarray(Math.min(skip, chunk.length));
        skip -= chunk.length - fresh.length;
        if (current.held + fresh.length > current.length) {
          overflow = true;
          current.held = before;
          return;
        }
        current.data.set(fresh, current.held);
        current.held += fresh.length;
      },
      abort: close,
      end: () => {
        if (!open) return this.error(409, "upload_superseded");
        close();
        if (overflow) return this.error(400, "upload_overflow");
        if (refused) return refused.reply;
        if (current.held < current.length) return { status: 200, body: { offset: current.held } };
        return this.finish(id, current, voiceNote);
      },
    };
  }
}

/** How one request's connection behaves. Everything is healthy and instant by default. */
export interface Link {
  /** Bytes per virtual millisecond; the body arrives in steps over time. */
  bytesPerMs?: number;
  /** How much time each step of a slow body covers; a tenth of a second unless set. */
  stepMs?: number;
  /** The connection drops once this many body bytes have reached the server. */
  cutAfter?: number;
  /** The connection hangs, silently, once this many body bytes have reached the server. */
  stallAfter?: number;
  /** The request never reaches the server at all. */
  unreachable?: boolean;
  /** The server handles the request, but its reply never arrives. */
  loseReply?: boolean;
  /** Damages the body on its way. */
  corrupt?: boolean;
}

export const network = {
  server: new FakeServer(),
  /** Decides each request's connection; tests replace it. */
  link: (_request: ServerRequest): Link => ({}),
  open: [] as FakeRequest[],
};

export class FakeRequest {
  method = "";
  url = "";
  headers: Record<string, string> = {};
  status = 0;
  responseText = "";
  aborted = false;
  upload: { onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private over = false;
  private intake: Intake | null = null;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }

  private settle(run: () => void) {
    if (this.over) return;
    this.over = true;
    network.open.splice(network.open.indexOf(this), 1);
    run();
  }

  private respond(reply: Reply, lost: boolean) {
    if (lost) return this.settle(() => this.onerror?.());
    this.settle(() => {
      this.status = reply.status;
      this.responseText = reply.body === undefined ? "" : JSON.stringify(reply.body);
      this.onload?.();
    });
  }

  abort() {
    if (this.over) return;
    this.aborted = true;
    // The server keeps what it took in before the connection went away.
    this.intake?.abort();
    this.settle(() => this.onabort?.());
  }

  send(body: Blob | null) {
    network.open.push(this);
    void this.transmit(body);
  }

  private async transmit(body: Blob | null) {
    const url = new URL(this.url);
    const bytes = body ? new Uint8Array(await body.arrayBuffer()) : new Uint8Array(0);
    if (this.over) return;
    const request: ServerRequest = {
      method: this.method,
      path: url.pathname,
      query: url.searchParams,
      headers: this.headers,
      received: 0,
      at: clock.now(),
    };
    const link = network.link(request);
    if (link.unreachable) return this.settle(() => this.onerror?.());
    const handled = network.server.open(request);
    const lost = link.loseReply === true;
    if ("status" in handled) {
      request.status = handled.status;
      return this.respond(handled, lost);
    }
    this.intake = handled;
    if (link.corrupt && bytes.length > 0) bytes[bytes.length >> 1]! ^= 0xff;
    const stop = Math.min(bytes.length, link.cutAfter ?? Infinity, link.stallAfter ?? Infinity);
    const step = link.bytesPerMs ? Math.max(1, Math.floor(link.bytesPerMs * (link.stepMs ?? 100))) : Infinity;
    let sent = 0;
    while (sent < stop) {
      const next = Math.min(stop, sent + step);
      if (link.bytesPerMs) {
        await new Promise<void>((resolve) => clock.setTimeout(resolve, (next - sent) / link.bytesPerMs!));
        if (this.over) return;
      }
      handled.write(bytes.subarray(sent, next));
      sent = next;
      request.received = sent;
      this.upload.onprogress?.({ loaded: sent, total: bytes.length, lengthComputable: true });
      if (this.over) return;
    }
    if (link.stallAfter !== undefined && link.stallAfter <= bytes.length) return;
    if (link.cutAfter !== undefined && link.cutAfter < bytes.length) {
      handled.abort();
      return this.settle(() => this.onerror?.());
    }
    const reply = handled.end();
    request.status = reply.status;
    this.respond(reply, lost);
  }
}

export const online = (() => {
  const windowFixture = Object.assign(new EventTarget(), {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });
  const state = { onLine: true };
  Object.defineProperty(globalThis, "window", { configurable: true, value: windowFixture });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: state });
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: FakeRequest });
  // DELETE goes through fetch.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const reply = network.server.open({
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value])
      ),
      received: 0,
      at: clock.now(),
    });
    const status = "status" in reply ? reply.status : 500;
    return new Response(null, { status: status === 204 ? 204 : status });
  }) as typeof fetch;
  return {
    window: windowFixture,
    set(value: boolean) {
      const changed = state.onLine !== value;
      state.onLine = value;
      if (changed) windowFixture.dispatchEvent(new Event(value ? "online" : "offline"));
    },
  };
})();

/** A fresh server and a healthy network. */
export const reset = () => {
  for (const request of [...network.open]) request.abort();
  network.server = new FakeServer();
  network.link = () => ({});
  online.set(true);
};
