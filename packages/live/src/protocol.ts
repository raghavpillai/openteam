/**
 * The full-duplex voice APIs a Live call runs on, normalized to the few events the session loop needs. Both voices
 * decide turn-taking themselves and transcribe both sides; they differ in how work is handed off and how results get
 * back in:
 *
 * - OpenAI Live (gpt-live): the voice hands work off as client delegations, which carry only an ID (the task is built
 *   from the transcript). Results go back at any time as commentary (spoken) or thinking (silent), 500 tokens a piece.
 * - Gemini Live duplex (gemini-live-duplex-1): the voice calls the functions it was given. Nothing can be added to the
 *   conversation mid-session except a function's result, so results ride the result of the voice's own `send_task`
 *   call when they come back quickly, or of a `check_work` call it keeps open while work runs.
 */
import type { ClientEvent } from "openai/resources/live/live";

export const LIVE_PROVIDERS = ["openai", "gemini"] as const;
export type LiveProvider = (typeof LIVE_PROVIDERS)[number];
export const isLiveProvider = (value: unknown): value is LiveProvider =>
  typeof value === "string" && (LIVE_PROVIDERS as readonly string[]).includes(value);

export type LiveEvent =
  | { type: "started"; sessionId?: string }
  /** `startMs`/`endMs`: when in the call's sound the words were said, where the voice gives it. */
  | { type: "transcript"; who: "caller" | "assistant"; delta: string; startMs?: number; endMs?: number }
  /** Assistant audio on a primary WebSocket (base64 PCM16 24 kHz). WebRTC plays it on the media track. */
  | { type: "audio"; base64: string }
  /** The voice handed work off; `request` is its own wording of the job, when the API gives one. */
  | { type: "delegation"; id: string; request?: string }
  /** The voice wants the chat history searched (a tool call: answer it with `answer`). */
  | { type: "search"; id: string; query: string }
  /** The voice hung up after the goodbyes (a tool call; the call ends once it's quiet). */
  | { type: "hangup"; id: string }
  /** The voice asked to put the caller through to another of their bots (a tool call). */
  | { type: "transfer"; id: string; bot: string }
  | { type: "closed"; reason: string }
  | { type: "error"; message: string; code?: string };

export interface LiveProtocol {
  readonly provider: LiveProvider;
  /** The label of the WebRTC data channel the events ride. */
  readonly channel: string;
  /** Sample rate of caller audio on a primary WebSocket (PCM16 mono). */
  readonly inputRate: number;
  /** Whether the session counts as started once the event channel opens (no start event over WebRTC). */
  readonly startsOnOpen: boolean;
  /** One server message, as normalized events (none for messages the loop doesn't need). */
  parse(message: any): LiveEvent[];
  /** A result the voice should tell the caller, optionally for a delegation. */
  speak(text: string, delegationId: string | null): object[];
  /** Context the voice should know without saying it now. */
  think(text: string, delegationId: string | null): object[];
  /** A delegation that won't reach the agent (a progress question, a goodbye): tell the voice why. */
  skip(text: string, delegationId: string | null): object[];
  /**
   * A delegation the caller revised before it went: its request travels with the later one, whose result answers both.
   * Only voices that wait on each delegation need telling.
   */
  merged?(delegationId: string): object[];
  /** The answer to one of the voice's tool calls (search, transfer). */
  answer(id: string, name: string, result: unknown): object[];
  /** An instruction for the rest of the call (the greeting cue). Not every voice takes one mid-session. */
  instruct(text: string): object[];
  /** Caller audio on a primary WebSocket (base64 PCM16 at `inputRate`). */
  audio(base64: string): object;
  /** The caller muted or unmuted their mic: the model hears silence, not a caller who stopped mid-thought. */
  mute(muted: boolean): object[];
  /** Replies owed by now: receipts for tool calls nobody answered in time, updates waiting for an open call. */
  due(now: number): object[];
  /** A new session replaced the one this protocol was talking to: forget its open calls. */
  reset?(): void;
  close(): object[];
}

/** The WebRTC data channel each voice's events ride (it must exist, labelled, before the offer). */
export const LIVE_EVENT_CHANNELS: Record<LiveProvider, string> = { openai: "oai-events", gemini: "events" };

/** Splits text into pieces of at most `max` UTF-8 bytes, at a space when one is near the end. */
export function chunkText(text: string, max: number): string[] {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest) {
    if (encoder.encode(rest).length <= max) {
      chunks.push(rest);
      break;
    }
    // Longest prefix within the byte budget, then back up to a space if one is in the last third.
    let end = Math.min(rest.length, max);
    while (end > 0 && encoder.encode(rest.slice(0, end)).length > max) end--;
    const space = rest.lastIndexOf(" ", end);
    if (space > end * 0.66) end = space + 1;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return chunks;
}

// 500 tokens per append; ~4 bytes a token in English, with a margin.
const OPENAI_APPEND_BYTES = 1800;

/** When a transcript delta's words were said, in the session's own time (absent where the voice doesn't say). */
const said = (m: { start_ms?: unknown; end_ms?: unknown }) =>
  typeof m.start_ms === "number" && typeof m.end_ms === "number" && m.end_ms > 0
    ? { startMs: m.start_ms, endMs: m.end_ms }
    : {};

export const openaiLiveProtocol: LiveProtocol = {
  provider: "openai",
  channel: LIVE_EVENT_CHANNELS.openai,
  inputRate: 24_000,
  startsOnOpen: false,
  parse(m) {
    switch (m?.type) {
      case "session.started":
        return [{ type: "started", sessionId: m.session?.id }];
      case "session.input_transcript.delta":
        return m.delta ? [{ type: "transcript", who: "caller", delta: m.delta, ...said(m) }] : [];
      case "session.output_transcript.delta":
        return m.delta ? [{ type: "transcript", who: "assistant", delta: m.delta, ...said(m) }] : [];
      case "session.output_audio.delta":
        return m.delta ? [{ type: "audio", base64: m.delta }] : [];
      case "session.delegation.created":
        // Responses and Decisions delegations are handled server-side; only client work is ours.
        return m.delegation?.id && (m.delegation.target ?? "client") === "client"
          ? [{ type: "delegation", id: m.delegation.id }]
          : [];
      case "session.closed":
        return [{ type: "closed", reason: m.reason ?? "closed" }];
      case "error":
        return [{ type: "error", message: m.error?.message ?? "error", code: m.error?.code }];
      default:
        return [];
    }
  },
  speak: (text, delegationId) =>
    chunkText(text, OPENAI_APPEND_BYTES).map(
      (content) =>
        ({ type: "session.commentary.append", content, delegation_id: delegationId }) satisfies ClientEvent
    ),
  think: (text, delegationId) =>
    chunkText(text, OPENAI_APPEND_BYTES).map(
      (content) =>
        ({ type: "session.thinking.append", content, delegation_id: delegationId }) satisfies ClientEvent
    ),
  skip: (text, delegationId) => openaiLiveProtocol.think(text, delegationId),
  // gpt-live's voice has no tools of its own.
  answer: () => [],
  instruct: (text) =>
    chunkText(text, OPENAI_APPEND_BYTES).map(
      (content) =>
        ({ type: "session.instructions.append", content, delegation_id: null }) satisfies ClientEvent
    ),
  audio: (base64) => ({ type: "session.input_audio.append", audio: base64 }) satisfies ClientEvent,
  mute: (muted) => [
    (muted ? { type: "session.input_audio.mute" } : { type: "session.input_audio.unmute" }) satisfies ClientEvent,
  ],
  due: () => [],
  close: () => [{ type: "session.close" } satisfies ClientEvent],
};

/** The functions the Gemini voice is given (its only way to act, and the only way anything gets back in). */
export const GEMINI_TOOLS = {
  sendTask: "send_task",
  checkWork: "check_work",
  searchHistory: "search_history",
  endCall: "end_call",
  transferCall: "transfer_call",
} as const;

/** How long a `send_task` call waits for the agent's result before it returns that the work is still running. */
export const GEMINI_RECEIPT_MS = 12_000;
/** How long a `check_work` call stays open before it returns that nothing new came in (keep tools under ~15 s). */
export const GEMINI_CHECK_MS = 12_000;

const GEMINI_STILL_RUNNING =
  "Still running: your agent is on it and nothing has come back yet. Don't say that it's done. Call check_work now, silently, to hear when it is; never mention checking.";
const GEMINI_NOTHING_NEW =
  "Nothing new yet. Say nothing about it: call check_work again, silently, while work you handed off hasn't come back.";

type OpenCall = { name: string; at: number; notes: string[] };

/**
 * Gemini Live duplex over its "events" data channel (or a WebSocket attached with `interaction.connect`). Stateful,
 * one per call: it holds the voice's open tool calls so results can ride them.
 */
export function geminiLiveProtocol(): LiveProtocol {
  /** `send_task` calls not answered yet, oldest first. */
  const open = new Map<string, OpenCall>();
  /** The open `check_work` call, if any. */
  let check: { id: string; at: number } | null = null;
  /** Older `check_work` calls a newer one replaced: answered empty. */
  let replaced: string[] = [];
  /** Results and context with no open call to ride yet. */
  let queue: { text: string; spoken: boolean }[] = [];
  /** Which side each transcript is (deltas carry only its ID). */
  const sources = new Map<string, "caller" | "assistant">();

  const result = (id: string, name: string, value: unknown, isError = false) => ({
    event_type: "function_result",
    call_id: id,
    name,
    is_error: isError,
    result: typeof value === "string" ? value : JSON.stringify(value),
  });
  const take = () => {
    const taken = queue;
    queue = [];
    return {
      updates: taken.filter((q) => q.spoken).map((q) => q.text),
      context: taken.filter((q) => !q.spoken).map((q) => q.text),
    };
  };
  const withQueued = (body: Record<string, unknown>) => {
    const { updates, context } = take();
    return {
      ...body,
      ...(updates.length ? { also_landed: updates } : {}),
      ...(context.length ? { context } : {}),
    };
  };
  /** Answers the open check_work call with what's queued, if both exist. */
  const flushCheck = (): object[] => {
    if (!check || !queue.length) return [];
    const id = check.id;
    check = null;
    const { updates, context } = take();
    return [result(id, GEMINI_TOOLS.checkWork, { updates, ...(context.length ? { context } : {}) })];
  };

  const protocol: LiveProtocol = {
    provider: "gemini",
    channel: LIVE_EVENT_CHANNELS.gemini,
    inputRate: 16_000,
    startsOnOpen: true,
    parse(m) {
      // A data channel frame may carry a batch.
      if (Array.isArray(m?.events)) return m.events.flatMap((e: unknown) => protocol.parse(e));
      switch (m?.event_type) {
        case "interaction.created":
        case "interaction.connected":
          return [{ type: "started", sessionId: m.interaction_id ?? m.id }];
        case "output.transcript.start":
          if (m.transcript_id) sources.set(m.transcript_id, m.source === "user" ? "caller" : "assistant");
          return [];
        case "output.transcript.delta": {
          // Interim hypotheses get revised; only committed text is the transcript.
          if (m.transcription_type === "interim" || !m.text) return [];
          const who = sources.get(m.transcript_id) ?? (m.source === "user" ? "caller" : "assistant");
          return [{ type: "transcript", who, delta: m.text }];
        }
        case "output.transcript.stop": {
          // A finished utterance ends with a space, so the next one from the same side doesn't run into it.
          const who = sources.get(m.transcript_id);
          sources.delete(m.transcript_id);
          return who ? [{ type: "transcript", who, delta: " " }] : [];
        }
        case "output.audio.append":
          return m.data ? [{ type: "audio", base64: m.data }] : [];
        case "function_call": {
          const id = String(m.call_id ?? "");
          if (!id) return [];
          const args = (m.arguments ?? {}) as Record<string, unknown>;
          switch (m.name) {
            case GEMINI_TOOLS.sendTask:
              // Timed from the first `due` (right after this message), on the session's clock.
              open.set(id, { name: GEMINI_TOOLS.sendTask, at: -1, notes: [] });
              return [
                { type: "delegation", id, ...(typeof args.request === "string" ? { request: args.request } : {}) },
              ];
            case GEMINI_TOOLS.checkWork:
              // A newer check replaces an older one, which gets an empty answer.
              if (check) replaced.push(check.id);
              check = { id, at: -1 };
              return [];
            case GEMINI_TOOLS.searchHistory:
              return [{ type: "search", id, query: typeof args.query === "string" ? args.query : "" }];
            case GEMINI_TOOLS.endCall:
              return [{ type: "hangup", id }];
            case GEMINI_TOOLS.transferCall:
              return [{ type: "transfer", id, bot: typeof args.bot === "string" ? args.bot : "" }];
            default:
              return [];
          }
        }
        case "interaction.requires_reconnection":
          return [{ type: "closed", reason: "requires_reconnection" }];
        case "interaction.completed":
          return [{ type: "closed", reason: "close_requested" }];
        case "interaction.cancelled":
          return [{ type: "closed", reason: "cancelled" }];
        case "interaction.status_update":
          return m.status === "failed" ? [{ type: "closed", reason: "failed" }] : [];
        case "error":
          return [{ type: "error", message: m.error?.message ?? "error", code: m.error?.code }];
        default:
          return [];
      }
    },
    speak(text, delegationId) {
      const call = delegationId ? open.get(delegationId) : undefined;
      if (delegationId && call) {
        open.delete(delegationId);
        return [result(delegationId, call.name, withQueued({ status: "done", update: text }))];
      }
      queue.push({ text, spoken: true });
      return flushCheck();
    },
    think(text, delegationId) {
      const call = delegationId ? open.get(delegationId) : undefined;
      // Notes about a handoff still in flight go with its receipt.
      if (call) {
        call.notes.push(text);
        return [];
      }
      queue.push({ text, spoken: false });
      return flushCheck();
    },
    skip(text, delegationId) {
      const call = delegationId ? open.get(delegationId) : undefined;
      if (delegationId && call) {
        open.delete(delegationId);
        return [result(delegationId, call.name, withQueued({ status: "not handed off", note: text }))];
      }
      return protocol.think(text, null);
    },
    merged(delegationId) {
      const call = open.get(delegationId);
      if (!call) return [];
      open.delete(delegationId);
      return [
        result(delegationId, call.name, {
          status: "merged",
          note: "The caller revised this before it went, so it travels with your later send_task call as one request. Its result comes back there: don't wait on this one, and don't check on it.",
        }),
      ];
    },
    answer: (id, name, value) => [result(id, name, withQueued(typeof value === "object" && value ? (value as Record<string, unknown>) : { result: value }))],
    // No text turns mid-session: the greeting and other cues are in the system instruction.
    instruct: () => [],
    audio: (base64) => ({ event_type: "input.audio.append", data: base64 }),
    // A muted WebRTC track sends silence on its own; there's no mute event.
    mute: () => [],
    due(now) {
      const out: object[] = replaced.map((id) => result(id, GEMINI_TOOLS.checkWork, { updates: [], note: GEMINI_NOTHING_NEW }));
      replaced = [];
      for (const call of open.values()) if (call.at < 0) call.at = now;
      if (check && check.at < 0) check.at = now;
      for (const [id, call] of open) {
        if (now - call.at < GEMINI_RECEIPT_MS) continue;
        open.delete(id);
        out.push(result(id, call.name, withQueued({ status: "working", note: [...call.notes, GEMINI_STILL_RUNNING].join(" ") })));
      }
      if (check && queue.length) out.push(...flushCheck());
      else if (check && now - check.at >= GEMINI_CHECK_MS) {
        const id = check.id;
        check = null;
        out.push(result(id, GEMINI_TOOLS.checkWork, { updates: [], note: GEMINI_NOTHING_NEW }));
      }
      return out;
    },
    reset() {
      open.clear();
      check = null;
      replaced = [];
      sources.clear();
    },
    close: () => [{ event_type: "interaction.complete" }],
  };
  return protocol;
}

/** A fresh protocol for a call on `provider` (Gemini's keeps per-call state). */
export const liveProtocol = (provider: LiveProvider): LiveProtocol =>
  provider === "gemini" ? geminiLiveProtocol() : openaiLiveProtocol;
