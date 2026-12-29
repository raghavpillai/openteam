/**
 * Builds a CallTrace from realtime wire events (OpenAI realtime shape) plus the caller's own actions,
 * and keeps the live state that reactive triggers need: is the assistant audible, has it replied yet, what just happened.
 *
 * Playback is modeled, not measured: each output_audio.delta extends the playhead by its duration
 * (PCM16 mono at the session rate), and a client truncate stops it. On the reference client this matched the
 * client's own heard-ms ledger to within one chunk in the 2026-12-14 barge-in capture.
 */
import type {
  AssistantTurn,
  BotId,
  CallAttempt,
  CallerTurn,
  CallTrace,
  ChatMessage,
  ToolCall,
} from "./types";

export type LiveEvent =
  | { on: "toolCall"; text: string }
  | { on: "landed"; text: string }
  | { on: "said"; text: string }
  | { on: "chat"; text: string };

type Item = AssistantTurn & { audioMs: number };

export class Recorder {
  readonly t0 = performance.now();

  /** `clock` (ms since call start) is injectable so saved wire captures can be replayed in tests. */
  constructor(
    private toolKinds: Record<string, string> = {},
    private clock?: () => number
  ) {}

  private items = new Map<string, Item>();
  private order: string[] = [];
  private openResponses = new Map<string, { createdMs: number; trigger?: string }>();
  private playEnd = 0;
  private audibleSince = 0;
  private sampleRate = 24_000;
  private listeners = new Set<(event: LiveEvent, atMs: number) => void>();
  private sockets = new Set<string>();
  private greetingSeen = false;

  callerTurns: CallerTurn[] = [];
  toolCalls: ToolCall[] = [];
  chat = new Map<string, ChatMessage>();
  asr = new Map<string, { atMs: number; text: string }>();
  reconnects: { atMs: number; regreeted: boolean }[] = [];
  calls: CallAttempt[] = [];
  vad: { atMs: number; kind: "start" | "stop" }[] = [];
  interruptions: { atMs: number; itemId: string; audioEndMs: number }[] = [];
  landed: { atMs: number; topic: string; text: string }[] = [];
  errors: string[] = [];
  lastWireMs = 0;
  callEndedMs: number | null = null;
  endedBy: CallTrace["endedBy"] = null;

  now(): number {
    return Math.round(this.clock ? this.clock() : performance.now() - this.t0);
  }

  onEvent(listener: (event: LiveEvent, atMs: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: LiveEvent) {
    const at = this.now();
    for (const listener of this.listeners) listener(event, at);
  }

  // ----- live state for triggers -----

  /** True while modeled assistant audio is still playing on the caller's speaker. */
  audible(): boolean {
    return this.now() < this.playEnd;
  }

  /** How long the current stretch of assistant audio has been playing, 0 when quiet. */
  audibleForMs(): number {
    return this.audible() ? this.now() - this.audibleSince : 0;
  }

  quietForMs(): number {
    return this.audible() ? 0 : this.now() - this.playEnd;
  }

  /** A response was created but has produced no audio yet: the assistant is about to speak. */
  pending(): boolean {
    for (const [id, response] of this.openResponses) {
      const item = this.items.get(id);
      if (!item || item.audioMs === 0) {
        if (this.now() - response.createdMs < 8_000) return true;
      }
    }
    return false;
  }

  /** Assistant items whose first audio arrived after `ms`. */
  repliesSince(ms: number): AssistantTurn[] {
    return this.order.map((id) => this.items.get(id)!).filter((item) => item.firstAudioMs >= ms);
  }

  greetingDone(): boolean {
    return this.greetingSeen && !this.audible();
  }

  // ----- caller side -----

  addCallerTurn(turn: CallerTurn) {
    this.callerTurns.push(turn);
  }

  addChat(conv: BotId, key: string, author: string, text: string) {
    const id = `${conv}:${key}`;
    const existing = this.chat.get(id);
    if (existing) {
      existing.text = text;
      return;
    }
    this.chat.set(id, { atMs: this.now(), key, conv, author, text });
    this.emit({ on: "chat", text: `${author}: ${text}` });
  }

  /** A call start was attempted at `atMs` (before the click). */
  callAttempt(attempt: CallAttempt) {
    this.calls.push(attempt);
  }

  // ----- wire side -----

  socketOpened(id: string) {
    if (this.callEndedMs !== null) {
      // A new call after the previous one ended: not a reconnect. The next audio is this call's greeting.
      this.callEndedMs = null;
      this.greetingSeen = false;
      this.sockets.clear();
    } else if (this.sockets.size > 0) this.reconnects.push({ atMs: this.now(), regreeted: false });
    this.sockets.add(id);
  }

  socketClosed(_id: string) {
    this.callEnded();
  }

  /** The call is over (hang-up seen, or the socket stayed closed). Audio still queued stops with it. */
  callEnded() {
    if (this.callEndedMs !== null) return;
    this.callEndedMs = this.now();
    this.playEnd = Math.min(this.playEnd, this.callEndedMs);
    this.openResponses.clear();
  }

  frame(direction: "in" | "out", event: any) {
    const at = this.now();
    this.lastWireMs = at;
    const type: string = event?.type ?? "";
    if (direction === "out") return this.outbound(type, event, at);

    switch (type) {
      case "session.updated": {
        const rate = event.session?.audio?.output?.format?.rate;
        if (typeof rate === "number") this.sampleRate = rate;
        return;
      }
      case "response.created": {
        this.openResponses.set(event.response.id, {
          createdMs: at,
          trigger: event.response?.metadata?.trigger,
        });
        return;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const item = this.item(event.item_id ?? event.response_id, at, event.response_id);
        const bytes = Math.floor(((event.delta?.length ?? event.audioBytes ?? 0) * 3) / 4);
        const ms = (bytes / 2 / this.sampleRate) * 1000;
        if (item.audioMs === 0) {
          item.firstAudioMs = at;
          if (!this.greetingSeen) this.greetingSeen = true;
          const reconnect = this.reconnects.at(-1);
          if (reconnect && at - reconnect.atMs < 15_000) item.trigger ??= `after-reconnect`;
        }
        if (!this.audible()) this.audibleSince = at;
        item.audioMs += ms;
        this.playEnd = Math.max(this.playEnd, at) + ms;
        item.playEndMs = Math.round(this.playEnd);
        return;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const item = this.item(event.item_id ?? event.response_id, at, event.response_id);
        item.text = event.transcript ?? "";
        if (!item.truncated) item.heard = item.text;
        this.emit({ on: "said", text: item.text });
        return;
      }
      case "conversation.item.truncated": {
        const item = this.items.get(event.item_id);
        if (item) {
          item.truncated = true;
          if (typeof event.transcript === "string") item.heard = event.transcript;
        }
        return;
      }
      case "response.output_item.done": {
        const raw = event.item;
        if (raw?.type === "function_call") {
          this.toolCalls.push({
            atMs: at,
            kind: this.toolKinds[raw.name] ?? raw.name,
            name: raw.name,
            args: raw.arguments ?? "",
            callId: raw.call_id,
          });
          this.emit({
            on: "toolCall",
            text: `${this.toolKinds[raw.name] ?? raw.name} ${raw.arguments ?? ""}`,
          });
          if (this.toolKinds[raw.name] === "end_call") this.endedBy ??= "assistant";
        }
        return;
      }
      case "response.done": {
        this.openResponses.delete(event.response?.id ?? event.response_id);
        return;
      }
      case "input_audio_buffer.speech_started":
      case "input_audio_buffer.speech_stopped": {
        this.vad.push({ atMs: at, kind: type.endsWith("started") ? "start" : "stop" });
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        this.asr.set(event.item_id, { atMs: at, text: event.transcript ?? "" });
        return;
      }
      case "async_update.added": {
        const text = (event.async_update?.payload ?? [])
          .map((p: any) => p?.message?.content ?? "")
          .join(" ");
        const topic = event.async_update?.topic ?? "";
        this.landed.push({ atMs: at, topic, text });
        if (topic === "work_landed") this.emit({ on: "landed", text });
        return;
      }
      case "error": {
        this.errors.push(`${at}ms ${JSON.stringify(event.error ?? event).slice(0, 300)}`);
        return;
      }
    }
  }

  private outbound(type: string, event: any, at: number) {
    if (type === "conversation.item.truncate") {
      const item = this.items.get(event.item_id);
      if (item) item.truncated = true;
      this.interruptions.push({ atMs: at, itemId: event.item_id, audioEndMs: event.audio_end_ms });
      this.playEnd = at;
      return;
    }
    if (type === "conversation.item.create" && event.item?.type === "function_call_output") {
      const call = this.toolCalls.find((c) => c.callId === event.item.call_id);
      if (call && call.output === undefined) {
        call.output = event.item.output;
        call.outputMs = at;
      }
    }
  }

  private item(id: string, at: number, responseId?: string): Item {
    let item = this.items.get(id);
    if (!item) {
      const response = responseId ? this.openResponses.get(responseId) : undefined;
      item = {
        kind: "assistant",
        itemId: id,
        text: "",
        heard: "",
        truncated: false,
        firstAudioMs: at,
        playEndMs: at,
        audioMs: 0,
        trigger: response?.trigger,
      };
      this.items.set(id, item);
      this.order.push(id);
    }
    return item;
  }

  finish(meta: {
    scenarioId: string;
    bot?: BotId;
    target: string;
    startedAt: string;
    vars: Record<string, string>;
    stepsFired: { id: string; atMs: number; action?: string }[];
    stepsMissed: string[];
  }): CallTrace {
    for (const reconnect of this.reconnects) {
      const first = this.order
        .map((id) => this.items.get(id)!)
        .find((item) => item.firstAudioMs >= reconnect.atMs);
      reconnect.regreeted =
        !!first &&
        first.firstAudioMs - reconnect.atMs < 15_000 &&
        GREETING.test(first.heard || first.text);
    }
    const assistant: AssistantTurn[] = this.order.map((id) => {
      const { audioMs: _audio, ...turn } = this.items.get(id)!;
      return turn;
    });
    const turns = [...this.callerTurns, ...assistant].sort(
      (a, b) =>
        (a.kind === "caller" ? a.startMs : a.firstAudioMs) -
        (b.kind === "caller" ? b.startMs : b.firstAudioMs)
    );
    return {
      ...meta,
      durationMs: this.now(),
      turns,
      toolCalls: this.toolCalls,
      chat: [...this.chat.values()].sort((a, b) => a.atMs - b.atMs),
      asr: [...this.asr.values()].sort((a, b) => a.atMs - b.atMs),
      deliveries: this.landed,
      reconnects: this.reconnects,
      calls: this.calls,
      vad: this.vad,
      interruptions: this.interruptions,
      endedBy: this.endedBy,
      errors: this.errors,
    };
  }
}

/** A fresh-call opener, as opposed to a mid-call continuation. */
export const GREETING =
  /^(hey|hi|hello|good (morning|afternoon|evening))\b|fresh line|what are we (doing|starting|working)/i;
