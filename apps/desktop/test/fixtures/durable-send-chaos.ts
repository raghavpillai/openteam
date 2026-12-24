import { afterAll, expect, mock, test } from "bun:test";
import { resolve } from "node:path";
import { OpenTeamClientError } from "@openteam/client-core";
import type { DurableSendController, DurableSendRecord, DurableStagedAttachment } from "@openteam/product-core/durable-delivery";
import { clock, FakeRequest, network, online, reset, sha256, type Link, type ServerRequest } from "./upload-harness";

// A seeded soak of the send journal: the desktop send adapter, the durable outbox, the upload
// manager and the uploader are all real; the server and the clock are stand-ins. A person
// attaches files, sends, removes, retries, deletes and reloads at random moments while the
// uploads and the message requests fail in every way the stand-ins know.
// (durable-send-uploads.ts checks the plain cases once each.)
//
//   SEND_CHAOS_SEED=n     first round's seed (round k uses n + k)
//   SEND_CHAOS_ROUNDS=n   how many rounds
//
// A failure names its seed: run it alone with SEND_CHAOS_SEED=<seed> SEND_CHAOS_ROUNDS=1.

const SEED = Number(process.env.SEND_CHAOS_SEED ?? 20261223);
const ROUNDS = Number(process.env.SEND_CHAOS_ROUNDS ?? 10);
if (!Number.isSafeInteger(SEED) || !Number.isSafeInteger(ROUNDS) || ROUNDS < 1) {
  // A mistyped seed must not pass as a run of no rounds.
  throw new Error(`SEND_CHAOS_SEED and SEND_CHAOS_ROUNDS must be whole numbers, got ${process.env.SEND_CHAOS_SEED} and ${process.env.SEND_CHAOS_ROUNDS}`);
}
const VERBOSE = process.env.SEND_CHAOS_VERBOSE === "1";

const KIB = 1024;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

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
    weighted: <T>(choices: ReadonlyArray<readonly [number, T]>): T => {
      let at = next() * choices.reduce((sum, [weight]) => sum + weight, 0);
      for (const [weight, value] of choices) if ((at -= weight) < 0) return value;
      return choices.at(-1)![1];
    },
  };
};
type Random = ReturnType<typeof randomFrom>;

// ---------------------------------------------------------------------------------------
// What outlives a renderer: the host's staged files and journal, and the server.

const disk = {
  stages: new Map<string, Uint8Array>(),
  journals: new Map<string, string>(),
  /** Fails the next journal writes, as a full or busy disk would. */
  failWrites: 0,
};

interface Message {
  id: string;
  sequence: string;
  channelId: string;
  sender: "user";
  senderBotId: null;
  sourceRunId: null;
  content: string;
  clientId: string;
  createdAt: string;
  metadata: { type: "text"; attachments?: Array<{ assetId: string }> };
}

type ChatFault = "none" | "unreachable" | "lost-reply" | "5xx" | "5xx-accepted" | "timeout" | "timeout-accepted" | "hang" | "hang-accepted";

const weather = {
  /** Nothing reaches the server: uploads and messages alike. */
  down: false,
  uploadFaults: 0,
  chatFaults: 0,
  /** Bytes per virtual millisecond; 0 is instant. */
  speed: 0,
  random: randomFrom(0),
};

const chat = {
  messages: [] as Message[],
  byClientId: new Map<string, Message>(),
  /** Every submission that reached the server, by client id. */
  submissions: [] as Array<{ clientId: string; content: string; at: number }>,
};

let round: Round | null = null;
const totals: Record<string, number> = {};
const count = (name: string, by = 1) => {
  totals[name] = (totals[name] ?? 0) + by;
};
const note = (text: string) => {
  if (!round) return;
  const line = `+${((clock.now() - round.startedAt) / SECOND).toFixed(1)}s ${text}`;
  round.log.push(line);
  if (VERBOSE) console.log(line);
};
const violation = (text: string) => {
  if (!round) return;
  note(`VIOLATION ${text}`);
  if (round.violations.length < 20) round.violations.push(text);
};

// The stand-in server's own delays are timers too; they are not the page's to clean up.
let serverWaits = 0;
const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    serverWaits += 1;
    clock.setTimeout(() => {
      serverWaits -= 1;
      resolve();
    }, ms);
  });
/** Timers the page itself has left waiting. */
const pageTimers = () => clock.describe().filter((timer) => !timer.includes("serverWaits"));
const offline = () => new OpenTeamClientError("OpenTeam server is unreachable", "offline");

const drawChatFault = (): ChatFault => {
  if (weather.down) return "unreachable";
  if (!weather.random.chance(weather.chatFaults)) return "none";
  return weather.random.weighted<ChatFault>([
    [3, "unreachable"],
    [4, "lost-reply"],
    [2, "5xx"],
    [2, "5xx-accepted"],
    [1, "timeout"],
    [1, "timeout-accepted"],
    [0.5, "hang"],
    [0.5, "hang-accepted"],
  ]);
};

/** The server takes a message, once per client id however often it is submitted. */
const accept = (channelId: string, content: string, attachments: Array<{ assetId: string }>, clientId: string): Message => {
  chat.submissions.push({ clientId, content, at: clock.now() });
  const sent = round?.sends.get(content);
  if (sent) {
    if (sent.gone) violation(`${content} was submitted after it was deleted`);
    if (sent.settledFailed && sent.acting === 0) violation(`${content} was submitted again by itself after it had failed`);
  }
  const fingerprint = JSON.stringify([channelId, content, attachments.map(({ assetId }) => assetId)]);
  const existing = chat.byClientId.get(clientId);
  if (existing) {
    const same = JSON.stringify([existing.channelId, existing.content, (existing.metadata.attachments ?? []).map(({ assetId }) => assetId)]);
    if (same !== fingerprint) {
      violation(`client id ${clientId} was reused for a different message: ${same} then ${fingerprint}`);
      throw new OpenTeamClientError("The idempotency key was already used for different content", "idempotency_conflict", 409);
    }
    count("server: repeated client id answered with the first message");
    return existing;
  }
  for (const { assetId } of attachments) {
    if (!network.server.assets.has(assetId)) violation(`${content} was submitted with an attachment the server does not hold`);
  }
  const message: Message = {
    id: `message-${chat.messages.length + 1}`,
    sequence: String(chat.messages.length + 1),
    channelId,
    sender: "user",
    senderBotId: null,
    sourceRunId: null,
    content,
    clientId,
    createdAt: new Date(clock.now()).toISOString(),
    metadata: { type: "text", ...(attachments.length ? { attachments } : {}) },
  };
  chat.messages.push(message);
  chat.byClientId.set(clientId, message);
  if (chat.messages.filter((candidate) => candidate.content === content).length > 1) {
    violation(`${content} was delivered more than once`);
  }
  return message;
};

/** No reply ever comes: only the caller giving the request up ends it. */
const unanswered = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    const givenUp = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal?.aborted) givenUp();
    else signal?.addEventListener("abort", givenUp, { once: true });
  });

const submit = async (
  channelId: string,
  content: string,
  attachments: Array<{ assetId: string }>,
  _replyTo: unknown,
  options: { clientId: string; signal?: AbortSignal }
) => {
  if (account !== OWNER) violation(`${content} was submitted while another account was signed in`);
  if (!options.signal) violation(`${content} was submitted with no way to give the request up`);
  const fault = drawChatFault();
  count(`message POST: ${fault}`);
  if (fault !== "none") note(`POST ${content} (${options.clientId.slice(0, 8)}): ${fault}`);
  if (fault === "unreachable") {
    await wait(weather.random.int(0, 300));
    throw offline();
  }
  const reaches = fault === "none" || fault === "lost-reply" || fault.endsWith("-accepted");
  const message = reaches ? accept(channelId, content, attachments ?? [], options.clientId) : null;
  if (fault === "hang" || fault === "hang-accepted") await unanswered(options.signal);
  if (fault === "timeout" || fault === "timeout-accepted") {
    await wait(weather.random.int(20, 100) * SECOND);
    throw offline();
  }
  await wait(weather.random.int(0, 400));
  if (fault === "lost-reply") throw offline();
  if (fault === "5xx" || fault === "5xx-accepted") {
    throw new OpenTeamClientError("Request failed (503)", "request_failed", weather.random.pick([500, 502, 503]));
  }
  return { message: message! };
};

const lookup = async (_channelId: string, nonce: string, signal?: AbortSignal) => {
  if (!signal) violation(`${nonce.slice(0, 8)} was looked up with no way to give the request up`);
  const fault = weather.down
    ? "unreachable"
    : weather.random.chance(weather.chatFaults)
      ? weather.random.weighted([[3, "unreachable"], [2, "5xx"], [1, "slow"], [0.3, "hang"]] as const)
      : "none";
  count(`delivery lookup: ${fault}`);
  if (fault === "hang") await unanswered(signal);
  await wait(fault === "slow" ? weather.random.int(3, 30) * SECOND : weather.random.int(0, 300));
  if (fault === "unreachable") throw offline();
  if (fault === "5xx") throw new OpenTeamClientError("Request failed (503)", "request_failed", 503);
  const message = chat.byClientId.get(nonce);
  return message ? { status: "accepted", message, acceptedAtMs: clock.now() } : { status: "not_found" };
};

// ---------------------------------------------------------------------------------------
// The renderer. Its modules are loaded again for every "reload", as a real one's are.

const page = {
  windowListeners: [] as Array<[string, EventListenerOrEventListenerObject]>,
  documentListeners: [] as Array<[string, EventListenerOrEventListenerObject]>,
};
const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDocument });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => undefined } });
const tracked = (target: EventTarget, list: typeof page.windowListeners) => {
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) => {
    if (listener) list.push([type, listener]);
    add(type, listener, options as AddEventListenerOptions);
  };
  target.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject | null) => {
    const index = list.findIndex(([heldType, held]) => heldType === type && held === listener);
    if (index >= 0) list.splice(index, 1);
    remove(type, listener);
  };
  return () => {
    for (const [type, listener] of list.splice(0)) remove(type, listener);
  };
};
const forgetWindowListeners = tracked(online.window, page.windowListeners);
const forgetDocumentListeners = tracked(fakeDocument, page.documentListeners);

// The host bridge: staged files and the journal live in the main process.
Object.assign(online.window, {
  openteam: {
    files: {
      stageDelivery: async ({ stagingId, bytes }: { stagingId: string; bytes: ArrayBuffer }) => {
        disk.stages.set(stagingId, new Uint8Array(bytes.slice(0)));
      },
      readDeliveryStage: async (stagingId: string) => {
        const bytes = disk.stages.get(stagingId);
        if (!bytes) throw new Error(`ENOENT: no such file or directory, open '${stagingId}'`);
        return bytes;
      },
      discardDeliveryStages: async (stagingIds: string[]) => {
        for (const id of stagingIds) disk.stages.delete(id);
      },
    },
    deliveryJournal: {
      read: async (scope: string) => {
        const stored = disk.journals.get(scope);
        return stored ? (JSON.parse(stored) as unknown) : null;
      },
      write: async (scope: string, journal: unknown) => {
        if (disk.failWrites > 0) {
          disk.failWrites -= 1;
          count("journal writes failed");
          throw new Error("ENOSPC: no space left on device");
        }
        disk.journals.set(scope, JSON.stringify(journal));
      },
    },
  },
});

// Reading a file and hashing it take real time; a reload waits for those to come back, so
// nothing of the old page is still running when the new one starts.
let realWork = 0;
const during = <T>(work: Promise<T>): Promise<T> => {
  realWork += 1;
  return work.finally(() => { realWork -= 1; });
};
const blobBytes = Blob.prototype.arrayBuffer;
Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
  return during(blobBytes.call(this));
};
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = ((...values: Parameters<typeof digest>) => during(digest(...values))) as typeof crypto.subtle.digest;
const quiet = async () => {
  for (let calm = 0; calm < 2; ) {
    await clock.settle();
    calm = realWork === 0 ? calm + 1 : 0;
  }
};

// Dropping an upload goes through fetch; it does not get through a dead connection either.
const harnessFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (weather.down || navigator.onLine === false) throw new TypeError("fetch failed");
  return harnessFetch(input, init);
}) as typeof fetch;

let generation = 1;
// Every send of a round is the owner's. Someone else may sign in on this computer for a while.
const OWNER = "owner";
let account = OWNER;
const authListeners = new Set<() => void>();
mock.module("../../src/renderer/client/auth", () => ({
  AUTH_CREDENTIALS_CHANGED_EVENT: "test-credentials",
  getAuthCredentialGeneration: () => generation,
  getAuthSnapshot: () => ({ mode: "required", user: { id: account } }),
  subscribeAuthSnapshot: (listener: () => void) => {
    authListeners.add(listener);
    return () => authListeners.delete(listener);
  },
  getAuthToken: () => (account === OWNER ? "token-1" : "token-2"),
  expireAuthToken: () => {},
}));
/** Signs `who` in, as the app does: new credentials, then the outbox of that account. */
const signInAs = async (who: string) => {
  await quiet();
  account = who;
  generation += 1;
  for (const listener of [...authListeners]) listener();
  online.window.dispatchEvent(new Event("test-credentials"));
  await quiet();
  open();
};
mock.module("../../src/renderer/client/http", () => ({ API_BASE: "https://server.invalid" }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));

type Uploader = typeof import("../../src/renderer/lib/asset-upload");
type Sends = typeof import("../../src/renderer/lib/durable-sends");
type Uploads = typeof import("../../src/renderer/lib/attachment-uploads");
const renderer = {} as { uploader: Uploader; sends: Sends; uploads: Uploads; controller: DurableSendController; unsubscribe: () => void };
mock.module("../../src/renderer/client/openteam-api", () => ({
  api: {
    uploadAttachment: (...values: Parameters<Uploader["uploadAttachment"]>) => renderer.uploader.uploadAttachment(...values),
    discardAttachmentUpload: (id: string) => renderer.uploader.discardAttachmentUpload(id),
    sendChannelMessage: submit,
    sendMessage: submit,
    messageDeliveryStatus: lookup,
  },
}));
const { durableSendAwaitsConnection, durableSendResendsAtMs } = await import("@openteam/product-core/durable-delivery");
/**
 * A failed send that goes out again by itself: one with files that only wanted a connection,
 * or one with files whose delivery could not be confirmed.
 */
const sendsItself = (record: DurableSendRecord) =>
  durableSendAwaitsConnection(record) || durableSendResendsAtMs(record) !== null;

const MODULES = ["asset-upload", "attachment-uploads", "durable-sends"].map((name) =>
  resolve(import.meta.dir, "../../src/renderer/lib", `${name}.ts`)
);

/** Loads the renderer's upload and send modules afresh and opens the outbox. */
const boot = async () => {
  for (const path of MODULES) delete require.cache[path];
  renderer.uploader = await import("../../src/renderer/lib/asset-upload");
  renderer.uploads = await import("../../src/renderer/lib/attachment-uploads");
  renderer.sends = await import("../../src/renderer/lib/durable-sends");
  // The server's capabilities arrive with the first bootstrap.
  renderer.uploader.setResumableUploads(true);
  open();
};

/** The outbox for the signed-in account, watched for what it does by itself. */
const open = () => {
  const controller = renderer.sends.desktopDurableSendController();
  renderer.controller = controller;
  renderer.unsubscribe?.();
  round?.seen.clear();
  renderer.unsubscribe = controller.subscribe(() => observe(controller));
};

/** The page goes away with everything in it: requests, timers, listeners. */
const unload = async () => {
  await quiet();
  for (const request of [...network.open]) {
    request.onload = request.onerror = request.ontimeout = request.onabort = null;
    request.upload.onprogress = null;
    request.abort();
  }
  clock.clearAll();
  serverWaits = 0;
  authListeners.clear();
  forgetWindowListeners();
  forgetDocumentListeners();
  renderer.unsubscribe?.();
  await quiet();
};
const reload = async () => {
  await unload();
  await boot();
};

// ---------------------------------------------------------------------------------------
// A round.

interface Sent {
  /** The message text, unique to this send. */
  content: string;
  channelId: string;
  files: Array<{ stagingId: string; digest: string }>;
  /** Every journal lineage this send has had: one, or more after it went back to a draft. */
  lineages: Set<string>;
  /** Deleted by the person, with this many copies on the server at the time. */
  gone: { delivered: number } | null;
  /** It failed in a way that waits for the person, and they have not acted since. */
  settledFailed: boolean;
  /** Calls by the person that are under way: Retry, Delete, Cancel. */
  acting: number;
}

interface Round {
  seed: number;
  random: Random;
  startedAt: number;
  sends: Map<string, Sent>;
  byLineage: Map<string, Sent>;
  /** The last state each lineage was seen in, in this page's lifetime. */
  seen: Map<string, { phase: string; awaitsConnection: boolean }>;
  drafts: number;
  violations: string[];
  log: string[];
}

const channels = ["channel-a", "channel-b"];

/** Every publish of the outbox: nothing may leave "failed" unless the person or one of the two resend rules says so. */
const observe = (controller: DurableSendController) => {
  const current = round;
  if (!current) return;
  const records = [...controller.getSnapshot(), ...controller.getRecoverySnapshot()];
  const present = new Set<string>();
  for (const record of records) {
    present.add(record.lineageId);
    const sent = current.byLineage.get(record.lineageId);
    if (!sent) continue;
    const before = current.seen.get(record.lineageId);
    const awaitsConnection = sendsItself(record);
    if (before?.phase !== record.phase) note(`${sent.content}: ${record.phase}${record.failure ? ` (${record.failure.code}${record.failure.uncertain ? ", uncertain" : ""})` : ""}`);
    if (sent.gone && sent.acting === 0) violation(`${sent.content} is back in the outbox after it was deleted`);
    // A lookup that answers late may still find a failed send on the server: that is news, not
    // a resend. Anything else that leaves "failed" by itself must be a send that goes out by itself.
    const confirmed = record.phase === "accepted-awaiting-echo" && [record.nonce, ...record.priorNonces].some((nonce) => chat.byClientId.has(nonce));
    if (before?.phase === "failed" && record.phase !== "failed" && !before.awaitsConnection && !confirmed && sent.acting === 0) {
      violation(`${sent.content} left "failed" for "${record.phase}" by itself`);
    }
    if (record.phase === "failed") {
      // A send with files that wants a connection or a confirmation tries again by itself; nothing else does.
      sent.settledFailed = !awaitsConnection;
      if (awaitsConnection && sent.files.length === 0) violation(`${sent.content} has no files yet waits to send itself`);
    } else {
      sent.settledFailed = false;
    }
    current.seen.set(record.lineageId, { phase: record.phase, awaitsConnection });
  }
  for (const lineage of [...current.seen.keys()]) if (!present.has(lineage)) current.seen.delete(lineage);
};

const recordOf = (sent: Sent): DurableSendRecord | undefined =>
  [...renderer.controller.getSnapshot(), ...renderer.controller.getRecoverySnapshot()].find(({ lineageId }) => sent.lineages.has(lineageId));
const delivered = (sent: Sent) => chat.messages.filter(({ content }) => content === sent.content);

/** Staged files the person removed, or whose send they deleted: nothing of them should upload any more. */
const removedStages = new Set<string>();

const link = (request: ServerRequest): Link => {
  const random = weather.random;
  const stage = request.path.split("/").at(-1)!;
  if (request.method !== "DELETE" && removedStages.has(stage)) violation(`${request.method} for ${stage}, a file that was removed, was sent after its removal`);
  if (weather.down) return { unreachable: true };
  const pace: Link = weather.speed > 0 ? { bytesPerMs: weather.speed, stepMs: 1_000 } : {};
  if (request.method === "DELETE" || !random.chance(weather.uploadFaults)) return pace;
  const kind = random.weighted([
    [3, "cut"], [2, "stall"], [3, "lose-reply"], [2, "unreachable"], [2, "refuse"], [0.5, "corrupt"], [0.3, "unauthorized"],
  ] as const);
  count(`upload request: ${kind}`);
  const at = random.int(0, 200 * KIB);
  if (kind === "cut") return { ...pace, cutAfter: at };
  if (kind === "stall") return { ...pace, stallAfter: at };
  if (kind === "lose-reply") return { ...pace, loseReply: true };
  if (kind === "unreachable") return { unreachable: true };
  if (kind === "corrupt") return { ...pace, corrupt: true };
  const status = kind === "unauthorized" ? 401 : random.pick([500, 502, 503, 429]);
  network.server.refuse(
    { status, body: { error: { code: status === 401 ? "unauthorized" : "unavailable", message: "refused" } } },
    1,
    (candidate) => candidate === request,
    random.chance(0.5)
  );
  return pace;
};

const begin = async (seed: number): Promise<Round> => {
  // Nothing of the round before may write into this one's journal or reach its server.
  round = null;
  await unload();
  reset();
  network.link = link;
  disk.stages.clear();
  disk.journals.clear();
  disk.failWrites = 0;
  chat.messages = [];
  chat.byClientId.clear();
  chat.submissions = [];
  removedStages.clear();
  account = OWNER;
  Object.assign(weather, { down: false, uploadFaults: 0, chatFaults: 0, speed: 0, random: randomFrom(seed * 7 + 1) });
  generation += 1;
  const current: Round = {
    seed,
    random: randomFrom(seed),
    startedAt: clock.now(),
    sends: new Map(),
    byLineage: new Map(),
    seen: new Map(),
    drafts: 0,
    violations: [],
    log: [],
  };
  round = current;
  await boot();
  return current;
};

const adopt = (current: Round, sent: Sent, record: DurableSendRecord) => {
  sent.lineages.add(record.lineageId);
  current.byLineage.set(record.lineageId, sent);
};

const enqueue = async (current: Round, sent: Sent, staged: DurableStagedAttachment[]) => {
  try {
    const record = await renderer.controller.enqueue({
      target: { channelId: sent.channelId, conversationId: null },
      payload: {
        content: sent.content,
        attachments: [],
        ...(staged.length ? { stagedAttachments: staged.map((attachment, position) => ({ ...attachment, position })) } : {}),
      },
    });
    adopt(current, sent, record);
    current.sends.set(sent.content, sent);
    observe(renderer.controller);
    return true;
  } catch (cause) {
    // The journal could not be written: the composer keeps the draft, and nothing was sent.
    note(`${sent.content}: not sent (${cause instanceof Error ? cause.message : String(cause)})`);
    count("sends the journal refused");
    return false;
  }
};

/** Runs something the person asked for, during which the send may change state. */
const acting = async <T>(sent: Sent, work: () => Promise<T>): Promise<T | undefined> => {
  sent.acting += 1;
  try {
    return await clock.result(work(), 10 * MINUTE);
  } catch (cause) {
    note(`${sent.content}: ${cause instanceof Error ? cause.message : String(cause)}`);
    return undefined;
  } finally {
    await clock.settle();
    sent.acting -= 1;
    observe(renderer.controller);
  }
};

const FILE_SIZES = [
  (random: Random) => 1,
  (random: Random) => random.int(2, 5_000),
  (random: Random) => 64 * KIB + random.int(-1, 1),
  (random: Random) => random.int(20 * KIB, 300 * KIB),
];

/** A draft: files attached one by one, perhaps one removed again, then sent. */
const compose = async (current: Round, textOnly: boolean) => {
  const random = current.random;
  current.drafts += 1;
  const content = `message ${current.seed}/${current.drafts}`;
  const channelId = random.pick(channels);
  const staged: Array<{ staged: DurableStagedAttachment; digest: string }> = [];
  const page = renderer.sends;
  for (let files = textOnly ? 0 : random.int(1, 3); files > 0; files -= 1) {
    const bytes = new Uint8Array(random.pick(FILE_SIZES)(random));
    const fill = randomFrom(current.seed * 1_000 + current.drafts * 10 + files);
    for (let at = 0; at < bytes.length; at += 1) bytes[at] = fill.int(0, 255);
    const name = `file-${current.drafts}-${files}.bin`;
    const attachment = await clock.result(page.stageDesktopDeliveryFile(new File([bytes], name, { type: "application/octet-stream" }), name));
    staged.push({ staged: attachment, digest: sha256(bytes) });
    count("files attached");
    if (random.chance(0.4)) await clock.advance(random.pick([50, 500, 3 * SECOND, 20 * SECOND]));
    // The page was reloaded while the draft was open: the draft is gone with it.
    if (renderer.sends !== page) return void note(`${content}: draft lost to a reload`);
  }
  if (staged.length > 0 && random.chance(0.25)) {
    const [removed] = staged.splice(random.int(0, staged.length - 1), 1);
    note(`${content}: removed ${removed!.staged.fileName} before sending`);
    count("attachments removed before sending");
    await clock.result(page.discardDesktopDeliveryStages([removed!.staged]));
    removedStages.add(removed!.staged.stagingId);
  }
  const sent: Sent = {
    content,
    channelId,
    files: staged.map(({ staged: { stagingId }, digest }) => ({ stagingId, digest })),
    lineages: new Set(),
    gone: null,
    settledFailed: false,
    acting: 0,
  };
  note(`${content}: sent to ${channelId} with ${staged.length} file(s)`);
  if (await clock.result(enqueue(current, sent, staged.map(({ staged }) => staged)))) {
    count(staged.length ? "sends with files" : "sends of text alone");
  }
};

const failedSends = (current: Round) =>
  [...current.sends.values()].filter((sent) => !sent.gone && renderer.controller.getSnapshot().some((record) => sent.lineages.has(record.lineageId) && record.phase === "failed"));

const actions: Array<readonly [number, string, (current: Round) => Promise<void>]> = [
  [6, "send with files", (current) => compose(current, false)],
  [3, "send text", (current) => compose(current, true)],
  [
    3,
    "tap Retry",
    async (current) => {
      const sent = current.random.pick(failedSends(current));
      const record = sent && recordOf(sent);
      if (!sent || !record) return;
      const racing = sendsItself(record) && current.random.chance(0.7);
      note(`${sent.content}: Retry${racing ? ", just as the connection is noticed again" : ""}`);
      count(racing ? "Retry while an automatic retry was pending" : "Retry");
      const first = current.random.chance(0.5);
      await acting(sent, async () => {
        // The reconnect and the tap land in the same instant, in either order.
        if (racing && first) online.window.dispatchEvent(new Event("online"));
        const resent = renderer.controller.resendFailed(record.nonce);
        if (racing && !first) online.window.dispatchEvent(new Event("online"));
        await resent;
      });
    },
  ],
  [
    1.5,
    "delete a failed send",
    async (current) => {
      const sent = current.random.pick(failedSends(current));
      const record = sent && recordOf(sent);
      if (!sent || !record) return;
      const before = delivered(sent).length;
      const removed = await acting(sent, () => renderer.controller.deleteFailed(record.nonce));
      if (!removed) return;
      sent.gone = { delivered: before };
      for (const { stagingId } of sent.files) removedStages.add(stagingId);
      note(`${sent.content}: deleted`);
      count("failed sends deleted");
    },
  ],
  [
    1,
    "cancel a queued send",
    async (current) => {
      const queued = [...current.sends.values()].filter((sent) => !sent.gone && recordOf(sent)?.phase === "queued");
      const sent = current.random.pick(queued);
      const record = sent && recordOf(sent);
      if (!sent || !record) return;
      const before = delivered(sent).length;
      const payload = await acting(sent, () => renderer.controller.cancelQueued(record.nonce));
      if (!payload) return;
      count("queued sends cancelled");
      const staged = payload.stagedAttachments ?? [];
      if (current.random.chance(0.5)) {
        // Back in the composer, then thrown away.
        note(`${sent.content}: cancelled and discarded`);
        sent.gone = { delivered: before };
        await clock.result(renderer.sends.discardDesktopDeliveryStages(staged));
        for (const { stagingId } of staged) removedStages.add(stagingId);
        return;
      }
      // Back in the composer, then sent again as it was.
      note(`${sent.content}: cancelled and sent again`);
      if (payload.attachments.length > 0) {
        // Its files were already uploaded: the new send carries them as they are.
        await acting(sent, async () => {
          const record = await renderer.controller.enqueue({ target: { channelId: sent.channelId, conversationId: null }, payload });
          adopt(current, sent, record);
        });
        return;
      }
      await acting(sent, () => enqueue(current, sent, staged));
    },
  ],
  [
    1.5,
    "reload",
    async () => {
      note("the page reloads");
      count("reloads");
      await reload();
    },
  ],
  [
    0.5,
    "sign-in refreshed",
    async () => {
      note("the sign-in is refreshed: a new outbox over the same journal");
      count("sign-in refreshes");
      await quiet();
      generation += 1;
      online.window.dispatchEvent(new Event("test-credentials"));
      await quiet();
      open();
    },
  ],
  [
    0.5,
    "another account signs in for a while",
    async (current) => {
      const away = current.random.pick([0, 2 * SECOND, 30 * SECOND, 3 * MINUTE]);
      note(`another account signs in for ${away} ms`);
      count("account switches");
      await signInAs("visitor");
      if (renderer.controller.getSnapshot().length + renderer.controller.getRecoverySnapshot().length > 0) {
        violation("the other account's outbox shows the owner's sends");
      }
      await clock.advance(away);
      if (current.random.chance(0.3)) online.window.dispatchEvent(new Event("online"));
      await signInAs(OWNER);
    },
  ],
  [
    2,
    "outage begins",
    async (current) => {
      if (weather.down) return;
      const noticed = current.random.chance(0.5);
      note(`outage begins${noticed ? "" : ", unnoticed by the browser"}`);
      count("outages");
      weather.down = true;
      if (noticed) online.set(false);
    },
  ],
  [
    3,
    "outage ends",
    async () => {
      if (!weather.down && navigator.onLine !== false) return;
      note("outage ends");
      weather.down = false;
      online.set(true);
    },
  ],
  [
    1,
    "the browser's connection flaps",
    async (current) => {
      count("offline/online flaps");
      for (let flaps = current.random.int(1, 4); flaps > 0; flaps -= 1) {
        online.set(false);
        await clock.advance(current.random.pick([0, 5, 200, 2 * SECOND]));
        online.set(!weather.down || current.random.chance(0.5));
        await clock.advance(current.random.pick([0, 5, 200]));
      }
      if (!weather.down) online.set(true);
    },
  ],
  [
    2,
    "the weather changes",
    async (current) => {
      weather.uploadFaults = current.random.pick([0, 0.1, 0.3, 0.6]);
      weather.chatFaults = current.random.pick([0, 0.2, 0.5, 0.8]);
      weather.speed = current.random.pick([0, 0, (200 * KIB) / SECOND, (20 * KIB) / SECOND, (4 * KIB) / SECOND]);
      note(`weather: uploads fail ${weather.uploadFaults}, messages fail ${weather.chatFaults}, ${weather.speed ? `${Math.round(weather.speed * SECOND / KIB)} KiB/s` : "instant"}`);
    },
  ],
  [
    2,
    "the transcript arrives",
    async () => {
      if (weather.down) return;
      await clock.result(renderer.controller.reconcile(chat.messages as never));
    },
  ],
  [
    1,
    "live sync reconnects",
    async () => {
      if (!weather.down) renderer.sends.setDesktopSendLiveTransportHealthy(true);
    },
  ],
  [0.5, "the window is focused", async () => void online.window.dispatchEvent(new Event("focus"))],
  [
    0.5,
    "the server forgets its unfinished uploads",
    async () => {
      note("the server forgets its unfinished uploads");
      count("server forgot unfinished uploads");
      for (const [id, session] of network.server.sessions) if (!session.asset) network.server.sessions.delete(id);
    },
  ],
  [
    0.4,
    "the journal cannot be written for a moment",
    async (current) => {
      disk.failWrites = current.random.int(1, 3);
    },
  ],
];

/** The storm is over: a working connection and time enough for everything to finish. */
const heal = async (current: Round) => {
  note("the storm ends");
  Object.assign(weather, { down: false, uploadFaults: 0, chatFaults: 0, speed: 0 });
  disk.failWrites = 0;
  online.set(true);
  // What a working connection brings: the browser's event, and live sync saying it is healthy.
  online.window.dispatchEvent(new Event("online"));
  const unfinished = () =>
    [...current.sends.values()].filter((sent) => {
      const phase = recordOf(sent)?.phase;
      return !sent.gone && phase !== undefined && phase !== "accepted-awaiting-echo" && (phase !== "failed" || sendsItself(recordOf(sent)!));
    });
  for (let minutes = 0; minutes < 45 && (minutes < 2 || unfinished().length > 0); minutes += 1) {
    await clock.advance(MINUTE);
    renderer.sends.setDesktopSendLiveTransportHealthy(true);
  }
  for (const sent of unfinished()) {
    const record = recordOf(sent)!;
    violation(`${sent.content} is still "${record.phase}"${record.failure ? ` (${record.failure.code})` : ""} 45 minutes after the connection came back`);
  }
};

/** Where every send ended up, and whether the person can still get the failed ones through. */
const verify = async (current: Round) => {
  const controller = renderer.controller;
  // Nothing silently lost: delivered, or failed where the person can see it.
  for (const sent of current.sends.values()) {
    if (sent.gone) continue;
    const record = recordOf(sent);
    const copies = delivered(sent).length;
    if (copies === 0 && !record) violation(`${sent.content} is nowhere: not delivered and not in the outbox`);
    if (copies === 0 && record && record.phase !== "failed") violation(`${sent.content} ended "${record.phase}" without being delivered`);
    count(copies > 0 ? "sends delivered by themselves" : "sends left failed for the person");
  }
  // The person now retries everything that failed, over a working connection.
  for (const sent of current.sends.values()) {
    if (sent.gone || delivered(sent).length > 0) continue;
    const record = recordOf(sent);
    if (!record) continue;
    if (controller.getRecoverySnapshot().some(({ nonce }) => nonce === record.nonce)) {
      // Back in the composer as a draft: sent again from there, then the old entry acknowledged.
      const replaced = await acting(sent, async () => {
        const fresh = await controller.enqueue({ target: record.target, payload: record.payload });
        adopt(current, sent, fresh);
        await controller.acknowledgeRecovery(record.nonce);
        return true;
      });
      if (!replaced) violation(`${sent.content} could not be sent again from its recovered draft`);
      continue;
    }
    sent.acting += 1;
    const resent = await clock.result(controller.resendFailed(record.nonce).then(() => null, (cause: unknown) => cause), 10 * MINUTE);
    await clock.settle();
    sent.acting -= 1;
    if (resent) violation(`Retry of ${sent.content} was refused over a working connection: ${resent instanceof Error ? resent.message : String(resent)}`);
  }
  for (let minutes = 0; minutes < 30; minutes += 1) {
    await clock.advance(MINUTE);
    if ([...current.sends.values()].every((sent) => sent.gone || delivered(sent).length > 0)) break;
  }
  for (const sent of current.sends.values()) {
    const copies = delivered(sent);
    if (sent.gone) {
      if (copies.length > sent.gone.delivered) violation(`${sent.content} was delivered after it was deleted`);
      continue;
    }
    if (copies.length !== 1) {
      const record = recordOf(sent);
      violation(`${sent.content} was delivered ${copies.length} times${record ? `; its outbox entry is "${record.phase}" (${record.failure?.code ?? "no failure"})` : ""}`);
      continue;
    }
    const attached = (copies[0]!.metadata.attachments ?? []).map(({ assetId }) => assetId);
    if (JSON.stringify(attached) !== JSON.stringify(sent.files.map(({ digest }) => digest))) {
      violation(`${sent.content} arrived with attachments ${JSON.stringify(attached)}, not ${JSON.stringify(sent.files.map(({ digest }) => digest))}`);
    }
    for (const { digest: assetId } of sent.files) {
      const stored = network.server.assets.get(assetId);
      if (!stored || sha256(stored.bytes) !== assetId) violation(`${sent.content}: the server's copy of ${assetId} is not the file`);
    }
  }
  // The transcript catches up, and the outbox empties itself of everything delivered.
  await clock.result(controller.reconcile(chat.messages as never));
  await clock.advance(2 * MINUTE);
  for (const record of [...controller.getSnapshot(), ...controller.getRecoverySnapshot()]) {
    const sent = current.byLineage.get(record.lineageId);
    violation(`${sent?.content ?? record.nonce} is still in the outbox as "${record.phase}" after everything was delivered`);
  }
  // Nothing keeps running: no request, no timer, no listener but the outbox's own.
  await quiet();
  if (network.open.length > 0) violation(`${network.open.length} requests are still open: ${network.open.map(({ method, url }) => `${method} ${url}`).join(", ")}`);
  if (clock.pending() > serverWaits) violation(`timers are still waiting after everything settled: ${pageTimers().join("; ")}`);
  generation += 1;
  online.window.dispatchEvent(new Event("test-credentials"));
  await quiet();
  const left = page.windowListeners.filter(([type]) => type !== "test-credentials");
  if (left.length > 0 || page.documentListeners.length > 0) {
    violation(`listeners outlived the outbox: ${[...left, ...page.documentListeners].map(([type]) => type).join(", ")}`);
  }
  if (clock.pending() > serverWaits) violation(`timers outlived the outbox: ${pageTimers().join("; ")}`);
};

const run = async (seed: number) => {
  const current = await begin(seed);
  const random = current.random;
  for (let steps = random.int(15, 45); steps > 0; steps -= 1) {
    const [, name, act] = random.weighted(actions.map((action) => [action[0], action] as const));
    count(`step: ${name}`);
    await act(current);
    await clock.advance(random.weighted([[3, 0], [3, 40], [4, 700], [4, 6 * SECOND], [3, 25 * SECOND], [2, 100 * SECOND], [0.5, 10 * MINUTE]]));
    if (current.violations.length > 0) break;
  }
  if (current.violations.length === 0) {
    await heal(current);
    await verify(current);
  }
  count("rounds");
  count("sends", current.sends.size);
  count("virtual minutes", Math.round((clock.now() - current.startedAt) / MINUTE));
  round = null;
  if (current.violations.length > 0) {
    console.log(
      [
        `\nSEND CHAOS FAILED, seed ${seed}. Run it alone: SEND_CHAOS_SEED=${seed} SEND_CHAOS_ROUNDS=1 bun test ${import.meta.path}`,
        ...current.violations.map((text) => `  - ${text}`),
        "Round log (last 200 lines):",
        ...current.log.slice(-200).map((line) => `  ${line}`),
      ].join("\n")
    );
  }
  return current.violations;
};

const rejections: unknown[] = [];
process.on("unhandledRejection", (reason) => void rejections.push(reason));

afterAll(() => {
  console.log(`send chaos: seeds ${SEED}..${SEED + ROUNDS - 1}\n${Object.entries(totals).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `  ${name}: ${value}`).join("\n")}`);
});

for (let index = 0; index < ROUNDS; index += 1) {
  const seed = SEED + index;
  test(
    `send chaos round, seed ${seed}`,
    async () => {
      const violations = await run(seed);
      expect([...violations, ...rejections.splice(0).map((reason) => `unhandled rejection: ${String(reason)}`)]).toEqual([]);
    },
    300_000
  );
}

// FakeRequest is the page's XMLHttpRequest; named here so a reader can find what `network.open` holds.
void FakeRequest;
