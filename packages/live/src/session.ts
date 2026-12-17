/**
 * The client side of a Live call: one realtime socket, tool calls, barge-in truncation, and agent updates pushed into
 * the conversation at the next quiet moment. Transport-agnostic (browser WebSocket or Bun's), audio-agnostic (the host
 * captures and plays PCM16 24 kHz), so the desktop app and the eval driver run the same loop.
 */
import { LIVE_SPEEDS, LIVE_TOOL_NAMES, nextLiveSpeed } from "./config";
import type { LiveTranscriptLine } from "./messages";

/** The subset of WebSocket the session needs. */
export interface LiveSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export interface LiveHost {
  /** Hand a request to the bot's agent (post it into the bot's chat). Resolves when accepted. */
  delegate(request: string): Promise<void>;
  /** Search the bot's chat history (search_chat). Resolves to the text the voice reads. */
  search?(query: string): Promise<string>;
  /** Assistant audio to play (base64 PCM16 24 kHz). */
  playAudio?(base64: string, itemId: string): void;
  /** The caller talked over the assistant: stop playback now. */
  stopAudio?(): void;
  /** Milliseconds of `itemId` actually played so far. Defaults to a modeled real-time playhead. */
  playedMs?(itemId: string): number;
  /** The caller had the voice change its speaking speed (set_speed), to keep for later calls. */
  speed?(value: number): void;
  /** The assistant ended the call (end_call tool). */
  ended?(): void;
  /** The call's transcript changed (a caller turn was transcribed or an assistant turn finished). */
  heard?(lines: LiveTranscriptLine[]): void;
  /** Every wire event, for transcripts and evals. Audio appends are not tapped. */
  frame?(direction: "in" | "out", event: any): void;
  error?(message: string): void;
}

export type LiveSessionOptions = {
  /** Sent once the socket opens, when the session wasn't fully configured by the client secret. */
  session?: unknown;
  /** A cue for an opening line once connected (the greeting), read with the session instructions. Omit to wait for the caller. */
  greeting?: string;
  /**
   * How long handoffs wait for a quiet moment (caller and assistant both silent) before going to the agent, so a
   * correction or cancel said right after the readback travels with the request instead of chasing it. 0 sends at once.
   */
  holdMs?: number;
  /** The speaking speed the session was minted with, for set_speed to step from. Default 1. */
  speed?: number;
  now?: () => number;
};

type PlayItem = { startMs: number; audioMs: number };

const SAMPLE_RATE = 24_000;
const AUTO_RESPONSE_WAIT_MS = 1500;
// The caller gets about two seconds after the readback to correct it before the work goes out.
export const DEFAULT_HOLD_MS = 2000;
/** After this long, a held handoff goes as soon as the current turn is answered, without waiting for a quiet beat. */
const MAX_HOLD_MS = 10_000;
/** When the voice keeps listening through an unfinished sentence and the caller doesn't go on, it answers after this. */
export const KEEP_LISTENING_MS = 1500;
const CALLER_WORDS_TURNS = 3;
/** Starts the speech-to-text note added after each caller turn (the instructions refer to it). */
export const HEARD_PREFIX = "Speech-to-text of the caller's last turn:";
/** Starts the caller's-words note appended to a handoff (for the agent; the chat can hide it). */
export const CALLER_WORDS_PREFIX = "(The caller's own words, from speech-to-text";

/** A handoff as the caller should see it in the chat: without the note meant for the agent. */
export const withoutCallerWords = (text: string) => {
  const at = text.indexOf(`\n\n${CALLER_WORDS_PREFIX}`);
  return at >= 0 ? text.slice(0, at) : text;
};
const CALLER_WORDS_MAX = 600;

type Listening = "unfinished" | "away";

export class LiveSession {
  private responseActive = false;
  private callerSpeaking = false;
  private awaitingAutoResponseUntil = 0;
  private pendingUpdates: string[] = [];
  private pendingToolOutputs = false;
  private responseSpoke = false;
  private held: { request: string; at: number }[] = [];
  private holdTimer: ReturnType<typeof setInterval> | null = null;
  private quietSince = 0;
  /** The caller has spoken since the last handoff was held. */
  private callerTurnSinceHold = false;
  private responseDelegated = false;
  /** A tool result (a search) arrived during a response that may have spoken already: answer it after this one. */
  private answerAfterResponse = false;
  /** A speed change waiting for the current response to finish (the server only takes it between turns). */
  private pendingSpeed: number | null = null;
  private speed: number;
  /** The caller moved on: a turn after the hold was answered without another handoff. */
  private movedOn = false;
  /** The current response chose to keep listening, and why. */
  private responseListened: Listening | null = null;
  /** Waiting silently for the caller: to finish a sentence, or to come back after "hold on" or a side conversation. */
  private listening: Listening | null = null;
  private listenUntil = 0;
  private listenTimer: ReturnType<typeof setInterval> | null = null;
  /** The voice was already prompted to answer an unfinished turn; it shouldn't wait on it again. */
  private nudged = false;
  /** The last caller line already attached to a handoff. */
  private wordsSentThrough = -1;
  /** What was said, keyed by conversation item so lines sort in conversation order. */
  private said = new Map<string, LiveTranscriptLine & { seq: number }>();
  private itemSeq = new Map<string, number>();
  private items = new Map<string, PlayItem>();
  private order: string[] = [];
  private playEnd = 0;
  private closed = false;
  private readonly now: () => number;
  readonly opened: Promise<void>;

  constructor(
    private socket: LiveSocket,
    private host: LiveHost,
    private options: LiveSessionOptions = {}
  ) {
    this.now = options.now ?? (() => performance.now());
    this.speed = options.speed ?? 1;
    this.quietSince = this.now();
    this.opened = new Promise((resolve, reject) => {
      const onOpen = () => {
        if (options.session) this.send({ type: "session.update", session: options.session });
        // A cue in the conversation, not response instructions: those would replace the session's (who the bot is,
        // the chat, what landed since the last call) for the greeting.
        if (options.greeting) {
          this.note(options.greeting);
          this.send({ type: "response.create" });
        }
        resolve();
      };
      if (socket.readyState === 1) onOpen();
      else socket.addEventListener("open", onOpen);
      socket.addEventListener("error", () => reject(new Error("realtime socket error")));
    });
    socket.addEventListener("message", (event) => {
      try {
        this.onEvent(JSON.parse(String(event.data)));
      } catch (error) {
        this.host.error?.(`event: ${(error as Error).message}`);
      }
    });
    socket.addEventListener("close", () => {
      this.closed = true;
    });
  }

  /** Caller audio, base64 PCM16 24 kHz mono. */
  appendAudio(base64: string) {
    if (this.closed || this.socket.readyState !== 1) return;
    this.socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: base64 }));
  }

  /** Something the agent did or said (a chat post, a teammate's reply relayed). Spoken at the next quiet moment. */
  deliver(text: string) {
    this.pendingUpdates.push(text);
    this.flush();
  }

  /** Context the voice should know without saying anything now (what the caller typed, replies they can read). */
  note(text: string) {
    if (this.closed) return;
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
    });
  }

  /** The call so far, caller and assistant lines in conversation order (for the notes posted after the call). */
  transcript(): LiveTranscriptLine[] {
    return [...this.said.values()]
      .sort((a, b) => a.seq - b.seq)
      .map(({ who, text }) => ({ who, text }));
  }

  private sequence(itemId: string) {
    let seq = this.itemSeq.get(itemId);
    if (seq === undefined) this.itemSeq.set(itemId, (seq = this.itemSeq.size));
    return seq;
  }

  /** Whether the assistant's audio is still playing (modeled unless the host reports playback). */
  speaking(): boolean {
    return this.now() < this.playEnd;
  }

  /** Hang up. Resolves once any held handoffs have gone to the agent (hanging up never drops work asked for). */
  close(): Promise<void> {
    const released = this.releaseHeld();
    this.stopListening(false);
    this.closed = true;
    try {
      this.socket.close();
    } catch {}
    return released;
  }

  private send(event: Record<string, unknown>) {
    if (this.closed || this.socket.readyState !== 1) return;
    this.host.frame?.("out", event);
    this.socket.send(JSON.stringify(event));
  }

  private played(itemId: string): number {
    if (this.host.playedMs) return this.host.playedMs(itemId);
    const item = this.items.get(itemId);
    if (!item) return 0;
    return Math.max(0, Math.min(item.audioMs, this.now() - item.startMs));
  }

  private onEvent(event: any) {
    this.host.frame?.("in", event);
    switch (event.type) {
      case "conversation.item.added":
      case "conversation.item.created":
        if (event.item?.id) this.sequence(event.item.id);
        return;
      case "conversation.item.input_audio_transcription.completed":
        if (event.item_id && event.transcript?.trim()) {
          const text = event.transcript.trim();
          this.said.set(event.item_id, { who: "caller", text, seq: this.sequence(event.item_id) });
          this.host.heard?.(this.transcript());
          // The transcription model is the steadier reader of codes and numbers; the voice can check what it heard
          // against it from here on.
          this.note(`${HEARD_PREFIX} "${text}"`);
        }
        return;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done":
        if (event.item_id && event.transcript?.trim()) {
          this.said.set(event.item_id, {
            who: "assistant",
            text: event.transcript.trim(),
            seq: this.sequence(event.item_id),
          });
          this.host.heard?.(this.transcript());
        }
        return;
      case "input_audio_buffer.speech_started":
        this.callerSpeaking = true;
        this.nudged = false;
        this.stopListening(false);
        this.bargeIn();
        return;
      case "input_audio_buffer.speech_stopped":
        this.callerSpeaking = false;
        this.quietSince = this.now();
        if (this.held.length) this.callerTurnSinceHold = true;
        this.awaitingAutoResponseUntil = this.now() + AUTO_RESPONSE_WAIT_MS;
        setTimeout(() => this.flush(), AUTO_RESPONSE_WAIT_MS + 10);
        return;
      case "response.created":
        this.responseActive = true;
        this.responseSpoke = false;
        this.responseDelegated = false;
        this.responseListened = null;
        this.awaitingAutoResponseUntil = 0;
        return;
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const id = event.item_id as string;
        const ms = (Math.floor(((event.delta?.length ?? 0) * 3) / 4) / 2 / SAMPLE_RATE) * 1000;
        let item = this.items.get(id);
        if (!item) {
          item = { startMs: Math.max(this.now(), this.playEnd), audioMs: 0 };
          this.items.set(id, item);
          this.order.push(id);
          if (this.order.length > 50) this.items.delete(this.order.shift()!);
        }
        item.audioMs += ms;
        this.responseSpoke = true;
        this.playEnd = Math.max(this.playEnd, item.startMs + item.audioMs);
        this.host.playAudio?.(event.delta, id);
        return;
      }
      case "response.output_item.done": {
        const item = event.item;
        if (item?.type === "function_call")
          this.toolCall(item.name, item.call_id, item.arguments ?? "{}");
        return;
      }
      case "response.done":
        this.responseActive = false;
        this.quietSince = Math.max(this.now(), this.playEnd);
        if (this.responseListened && !this.responseSpoke) {
          // Nothing was answered, so this turn neither moves on from held work nor makes room for updates. If the
          // caller already went on, their new turn gets its own answer.
          const cancelled = (event.response?.status ?? "completed") === "cancelled";
          if (!this.callerSpeaking && !cancelled) this.startListening(this.responseListened);
          return;
        }
        if (
          this.held.length &&
          this.callerTurnSinceHold &&
          !this.responseDelegated &&
          (event.response?.status ?? "completed") === "completed"
        )
          this.movedOn = true;
        if (this.pendingSpeed !== null) this.applySpeed();
        if (this.answerAfterResponse) {
          this.answerAfterResponse = false;
          this.pendingToolOutputs = false;
          if (!this.callerSpeaking && (event.response?.status ?? "completed") !== "cancelled") {
            this.send({ type: "response.create" });
            return;
          }
        }
        if (this.pendingToolOutputs) {
          this.pendingToolOutputs = false;
          // A response that already spoke its acknowledgement needs no second turn just to answer the tool.
          if (!this.responseSpoke) {
            this.send({ type: "response.create" });
            return;
          }
        }
        this.flush();
        return;
      case "error":
        // Cancelling a response that already finished is routine during barge-in.
        if (event.error?.code !== "response_cancel_not_active")
          this.host.error?.(JSON.stringify(event.error ?? event).slice(0, 300));
        return;
    }
  }

  /** The caller started talking over the assistant: cut playback and tell the server what was actually heard. */
  private bargeIn() {
    if (!this.speaking()) return;
    const current = [...this.order].reverse().find((id) => {
      const item = this.items.get(id)!;
      return this.now() < item.startMs + item.audioMs;
    });
    this.host.stopAudio?.();
    if (current) {
      const audio_end_ms = Math.round(this.played(current));
      this.send({
        type: "conversation.item.truncate",
        item_id: current,
        content_index: 0,
        audio_end_ms,
      });
      const item = this.items.get(current)!;
      item.audioMs = audio_end_ms;
    }
    this.playEnd = this.now();
  }

  private applySpeed() {
    this.send({
      type: "session.update",
      session: { type: "realtime", audio: { output: { speed: this.pendingSpeed } } },
    });
    this.pendingSpeed = null;
  }

  private toolCall(name: string, callId: string, rawArgs: string) {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(rawArgs || "{}");
    } catch {}
    if (name === LIVE_TOOL_NAMES.endCall) {
      this.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output: "Call ended." },
      });
      // Let the goodbye finish playing before hanging up.
      const wait = Math.max(0, this.playEnd - this.now()) + 300;
      setTimeout(() => this.host.ended?.(), wait);
      return;
    }
    if (name === LIVE_TOOL_NAMES.keepListening) {
      // An update with nothing new needs no answer at all; nothing to wait for either.
      if (args.why === "nothing_new") {
        this.send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: callId, output: "OK." },
        });
        return;
      }
      const why: Listening = args.why === "away" ? "away" : "unfinished";
      // Prompted once already and still waiting on the same unfinished turn: the caller is waiting, so answer.
      const answer = why === "unfinished" && this.nudged;
      this.send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: answer
            ? "The caller has stopped talking and is waiting for you. Answer them now."
            : "Listening.",
        },
      });
      if (answer) this.pendingToolOutputs = true;
      else this.responseListened = why;
      return;
    }
    if (name === LIVE_TOOL_NAMES.setSpeed) {
      const change = args.change === "slower" || args.change === "normal" ? args.change : "faster";
      const speed = nextLiveSpeed(this.speed, change);
      const label = LIVE_SPEEDS.find((s) => s.value === speed)?.label.toLowerCase() ?? `${speed}x`;
      const output =
        speed === this.speed
          ? `Already at ${change === "normal" ? "normal speed" : `the ${label} speed`}; nothing changed. Tell the caller in a few words.`
          : `Speaking speed set to ${label} for the rest of this call and later calls. Confirm it in a few words.`;
      this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
      if (speed !== this.speed) {
        this.speed = speed;
        this.pendingSpeed = speed;
        this.host.speed?.(speed);
      }
      // The confirmation is its own turn, spoken at the new speed.
      if (this.responseActive) this.answerAfterResponse = true;
      else {
        if (this.pendingSpeed !== null) this.applySpeed();
        if (!this.callerSpeaking) this.send({ type: "response.create" });
      }
      return;
    }
    if (name === LIVE_TOOL_NAMES.searchChat) {
      const query = String(args.query ?? "").trim();
      const search = this.host.search
        ? this.host.search(query)
        : Promise.resolve("Search isn't available on this call. Delegate the question instead.");
      search
        .catch((error) => `Search failed (${(error as Error).message}). Delegate the question instead.`)
        .then((output) => {
          if (this.closed) return;
          this.send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: callId, output },
          });
          // The results always need their own answer, even if this response already said something. If the caller
          // is talking, their turn's response will see them.
          if (this.responseActive) this.answerAfterResponse = true;
          else if (!this.callerSpeaking) this.send({ type: "response.create" });
        });
      return;
    }
    if (name === LIVE_TOOL_NAMES.delegate) {
      const request = String(args.request ?? "").trim();
      // Answer the tool at once so the voice can acknowledge without waiting on the post; a failed post comes back
      // as an agent update.
      this.send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: request
            ? "Handed off. The result will arrive as a system message; don't say it's done before then."
            : "Nothing was handed off: the request was empty.",
        },
      });
      this.pendingToolOutputs = true;
      this.responseDelegated = true;
      if (request) {
        // A separate task means nothing held was corrected by this turn: it can go now. A change (or an unlabeled
        // request) joins the held batch so it travels with what it corrects.
        if (args.kind === "new") this.releaseHeld();
        this.hold(request);
      }
      return;
    }
    this.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output: `Unknown tool ${name}.` },
    });
    this.pendingToolOutputs = true;
  }

  /** Queue a handoff until the next quiet moment; requests said in the same breath go out as one message. */
  private hold(request: string) {
    this.held.push({ request, at: this.now() });
    this.callerTurnSinceHold = false;
    this.movedOn = false;
    const holdMs = this.options.holdMs ?? DEFAULT_HOLD_MS;
    if (holdMs <= 0) return this.releaseHeld();
    this.holdTimer ??= setInterval(() => this.releaseWhenQuiet(), 50);
  }

  private releaseWhenQuiet() {
    if (!this.held.length || this.closed) return;
    const now = this.now();
    const holdMs = this.options.holdMs ?? DEFAULT_HOLD_MS;
    // Whatever the caller just said has been answered, including any correction it handed off.
    const settled =
      !this.callerSpeaking && !this.responseActive && now >= this.awaitingAutoResponseUntil;
    const quiet = settled && now >= this.playEnd + holdMs && now >= this.quietSince + holdMs;
    // A long back-and-forth with no quiet beat still lets the work go, but never mid-turn.
    // Counted from the latest addition: a chain of corrections keeps the batch open while it's still changing.
    const overdue = settled && now - this.held.at(-1)!.at >= MAX_HOLD_MS;
    if (quiet || overdue || (settled && this.movedOn)) this.releaseHeld();
  }

  private releaseHeld(): Promise<void> {
    if (this.holdTimer) clearInterval(this.holdTimer);
    this.holdTimer = null;
    this.movedOn = false;
    this.callerTurnSinceHold = false;
    const batch = this.held.splice(0).map((h) => h.request);
    if (!batch.length) return Promise.resolve();
    return this.host.delegate(batch.join("\n\n") + this.callerWords()).catch((error) => {
      this.deliver(
        `Agent update: the handoff failed (${(error as Error).message}). Tell the caller.`
      );
    });
  }

  /**
   * The caller's own recent words, from the separate input transcription, attached to a handoff. The voice model
   * sometimes mishears a value the transcription got right ("fixture row scarecrow" became "rose-carrot"), and the
   * agent can only catch that with a second reading.
   */
  private callerWords(): string {
    const lines = [...this.said.values()]
      .filter((l) => l.who === "caller" && l.seq > this.wordsSentThrough)
      .sort((a, b) => a.seq - b.seq)
      .slice(-CALLER_WORDS_TURNS);
    if (!lines.length) return "";
    this.wordsSentThrough = lines.at(-1)!.seq;
    let words = lines.map((l) => l.text).join(" ");
    if (words.length > CALLER_WORDS_MAX) words = `…${words.slice(-CALLER_WORDS_MAX)}`;
    return `\n\n${CALLER_WORDS_PREFIX}, which reads names and codes more reliably than the voice: "${words}" Where a value differs from the request above, go with the caller's words.)`;
  }

  private startListening(why: Listening) {
    this.listening = why;
    if (why === "away") return;
    // An unfinished sentence gets a moment to go on; then the voice answers what it has.
    this.listenUntil = this.now() + KEEP_LISTENING_MS;
    this.listenTimer ??= setInterval(() => {
      if (this.callerSpeaking) this.stopListening(false);
      else if (this.now() >= this.listenUntil) this.stopListening(true);
    }, 50);
  }

  private stopListening(answer: boolean) {
    if (this.listenTimer) clearInterval(this.listenTimer);
    this.listenTimer = null;
    if (!this.listening) return;
    this.listening = null;
    if (!answer || this.closed) return;
    this.nudged = true;
    if (this.pendingUpdates.length) this.flush();
    else this.send({ type: "response.create" });
  }

  /** Push queued agent updates when nobody is talking and no response is coming. */
  private flush() {
    if (!this.pendingUpdates.length || this.closed || this.listening) return;
    if (this.responseActive || this.callerSpeaking || this.now() < this.awaitingAutoResponseUntil)
      return;
    for (const text of this.pendingUpdates.splice(0))
      this.send({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
      });
    this.send({ type: "response.create" });
  }
}
