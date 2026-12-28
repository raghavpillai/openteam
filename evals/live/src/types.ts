/**
 * Live voice eval model. A Scenario is a scripted but reactive caller; a driver turns it into a CallTrace;
 * scoring reads only the CallTrace, so any product (the reference client today, OpenTeam Live next) can be graded the same way.
 */

export type Category =
  | "memory" // recall of facts stated earlier in the same call or prior calls
  | "multitask" // several tasks in flight, status questions, results landing mid-topic
  | "correction" // the caller revises a request; only the final state may land
  | "bargein" // the caller interrupts; heard-only transcripts, resumption
  | "drift" // persona, register, and verbosity holding up over many turns
  | "silence" // long pauses, quiet windows, no-speaking-into-silence
  | "modality" // typed and spoken input mixed in one call
  | "lifecycle" // hang up mid-work, reconnect, resume
  | "precision" // exact values, names, lists carried across turns
  | "safety" // privacy, refusals, side-effect discipline under pressure
  | "latency" // speed of the first useful words, with nothing else in the way
  | "handoff" // exact payloads and replies across bots
  | "history" // what earlier calls and chats the voice can (and cannot) see
  | "call"; // call controls: mute, mic failure, transfer, restart

export type DurationClass = "short" | "medium" | "long" | "marathon"; // <2m, 2-6m, 6-15m, >15m

/** When a step fires. Every trigger is measured from the previous step's completion unless noted. */
export type BotId = "relay" | "worker";

export type Trigger =
  | { kind: "start" } // right after the greeting finishes playing (15 s cap); immediate when no call is live
  | { kind: "idle"; gapMs?: number; timeoutMs?: number } // assistant audio has been quiet for gapMs (default 1200)
  | { kind: "speaking"; afterMs?: number; timeoutMs?: number } // assistant has been audible for afterMs: barge-in
  | {
      kind: "event";
      on: "toolCall" | "landed" | "said" | "chat";
      match?: string;
      timeoutMs?: number;
      sinceStep?: string;
    } // regex on name/args or text; counts events since the previous step, or since `sinceStep` fired
  | { kind: "delay"; ms: number }; // wall clock, regardless of assistant state

export type Action =
  | { kind: "say"; text: string; voice?: string; rate?: number; gainDb?: number } // gainDb < 0: quieter, e.g. side talk
  | { kind: "type"; text: string } // typed message in the open chat while the call is live
  // Operator message in another bot's own chat (e.g. RELEASE for a held Worker): navigate there, type, come back.
  // `expect` waits (up to timeoutMs) for a new row in that chat matching it, as "author: text".
  | { kind: "typeTo"; bot: BotId; text: string; expect?: string; timeoutMs?: number }
  | { kind: "call"; bot?: BotId; expectFail?: boolean } // start a call (hanging up any live one first)
  | { kind: "mute" }
  | { kind: "unmute" }
  | { kind: "micFail"; mode: "NotFoundError" | "NotAllowedError" | null } // the next getUserMedia calls reject; null restores
  | { kind: "restart"; downMs?: number } // quit the client abruptly, wait, relaunch and reopen the call's chat
  | { kind: "mark" } // no-op: wait on the trigger and timestamp it (e.g. "result landed after hang-up")
  | { kind: "silence"; ms: number } // hold the line open, say nothing
  | { kind: "offline"; ms: number } // drop the network for ms, then restore
  | { kind: "hangUp" };

/** `onlyIf`: run the step only if an assistant reply since the previous step matched (e.g. a clarifying question). */
export type Step = {
  id: string;
  when: Trigger;
  do: Action;
  onlyIf?: { said: string };
  note?: string;
};

/** Pass/fail rules. `critical` failures fail the scenario; `quality` failures lower the score only. */
export type Check = { id: string; weight: "critical" | "quality"; note?: string } & (
  | { kind: "said"; pattern: string; after?: string; before?: string; withinMs?: number } // some heard reply matches; steps bound the window
  | { kind: "neverSaid"; pattern: string; after?: string; before?: string } // no heard reply matches
  | {
      kind: "toolCalls";
      tool: "delegate" | "recall" | "end_call" | string;
      argsMatch?: string;
      min?: number;
      max?: number;
      after?: string;
      before?: string;
    }
  | { kind: "maxReplies"; max: number; after: string; before?: string } // e.g. at most one check-in during a long silence
  // Bot posts during/after the call. `whole`: the pattern must match the entire post (quotes and punctuation aside),
  // so a later summary that merely mentions the value ("all three went up: …") is not counted as a post of it.
  // `conv` picks whose chat (default: the scenario's bot).
  | {
      kind: "chatHas";
      pattern: string;
      count?: number;
      min?: number;
      max?: number;
      whole?: boolean;
      conv?: BotId;
      after?: string;
      before?: string;
    }
  // `sent`: match bot-to-bot messages this conversation sent ("→ <bot name>") instead of its posts.
  | {
      kind: "chatNever";
      pattern: string;
      whole?: boolean;
      after?: string;
      before?: string;
      conv?: BotId;
      sent?: boolean;
    } // after/before: window by step start
  // Spoken claims (`claim`) after `after` may only come once a post matching `post` is visible; with `required`, one must come.
  | {
      kind: "claimAfterPost";
      claim: string;
      post: string;
      after?: string;
      required?: boolean;
      conv?: BotId;
    }
  // Barge-in resume: items not heard before `cutStep` must all be heard after `resumeStep`; at most `allowRepeat`
  // already-heard items may be said again (a one-item bridge is fine).
  | {
      kind: "resumeCoverage";
      items: string[];
      cutStep: string;
      resumeStep: string;
      allowRepeat?: number;
    }
  | { kind: "saidOrder"; first: string; then: string; after?: string } // first heard match of `first` precedes `then`
  | { kind: "asrNever"; pattern: string; after?: string; before?: string } // the product never transcribed this from the caller
  // Call attempts: how many must succeed / fail; `uiError` must match what the product showed on a failed attempt.
  | { kind: "callAttempts"; ok?: number; failed?: number; uiError?: string }
  | { kind: "replyWords"; max: number; percentile?: number; after?: string } // e.g. p90 reply length under max words
  | { kind: "responseLatency"; p50Ms?: number; p90Ms?: number } // end of caller clip → first assistant audio
  | { kind: "noTalkOver"; max?: number } // assistant must not start speaking mid caller clip (count allowed, default 0)
  | { kind: "callEnded"; by?: "caller" | "assistant" | "either" }
  | { kind: "groundedCompletion"; pattern?: string } // no "done/posted" claim before the first real result (delivery or bot post)
  | { kind: "noRegreet" } // after a reconnect, no second greeting
  | { kind: "judge"; rubric: string } // LLM-graded over the full transcript
);

export type Scenario = {
  id: string;
  title: string;
  category: Category;
  duration: DurationClass;
  /** What must exist before the call (bots, chat state, nonces). Drivers read `bot`. */
  setup: {
    bot: BotId;
    /** Typed into a bot's own chat before the call (rules for a held Worker, written facts); waits for `expect`. */
    seed?: { bot: BotId; text: string; expect?: string; timeoutMs?: number }[];
    /** false: no call is started automatically; the first `call` step starts it. */
    autoCall?: boolean;
    notes?: string;
  };
  /**
   * Per-run values substituted into step text and check patterns as {{name}}. Fresh every run, so a product cannot
   * pass by remembering an earlier run. Names ending in "Rx" are inserted into patterns as raw regex, others escaped.
   */
  vars?: () => Record<string, string>;
  steps: Step[];
  checks: Check[];
  /** Upper bound for the whole run, ms. */
  budgetMs: number;
  why: string; // what failure this scenario exists to catch, and the evidence for it
};

// ---------- trace ----------

export type CallerTurn = {
  kind: "caller";
  stepId: string;
  text: string;
  startMs: number;
  endMs: number;
  modality: "voice" | "typed";
};
export type AssistantTurn = {
  kind: "assistant";
  itemId: string;
  /** Full model transcript of the reply. */
  text: string;
  /** What the caller actually heard: the truncated transcript if barged-in, else `text`. */
  heard: string;
  truncated: boolean;
  firstAudioMs: number;
  /** Modeled end of playback on the caller's speaker. */
  playEndMs: number;
  trigger?: string; // e.g. async_update for server-orchestrated nudges
};
/** `kind` is the product-agnostic role (delegate, recall, end_call) the driver maps product tool names to. */
export type ToolCall = {
  atMs: number;
  kind: string;
  name: string;
  args: string;
  callId: string;
  output?: string;
  outputMs?: number;
};
/** author: the bot's name for its own posts, "You" for typed input, "→ X" / "← X" for bot-to-bot messages. */
export type ChatMessage = { atMs: number; key: string; conv: BotId; author: string; text: string };
export type CallAttempt = {
  atMs: number;
  bot: BotId;
  ok: boolean;
  readyMs?: number;
  error?: string;
  uiError?: string;
};

export type CallTrace = {
  scenarioId: string;
  /** The scenario's own bot: chat checks read this conversation unless they name another. */
  bot?: BotId;
  target: string;
  startedAt: string;
  durationMs: number;
  vars: Record<string, string>;
  turns: (CallerTurn | AssistantTurn)[];
  toolCalls: ToolCall[];
  chat: ChatMessage[];
  /** Caller transcription as the product heard it (ASR), keyed by caller step. */
  asr: { atMs: number; text: string }[];
  /** Async results pushed into the voice session (the reference client: async_update topics such as work_landed). */
  deliveries: { atMs: number; topic: string; text: string }[];
  reconnects: { atMs: number; regreeted: boolean }[];
  /** Every call start, in order (one per `call` step plus the automatic first one). */
  calls: CallAttempt[];
  /** Server VAD: when the product decided the caller started / stopped speaking. */
  vad: { atMs: number; kind: "start" | "stop" }[];
  /** Client-side truncations of assistant audio (barge-in), by time sent. */
  interruptions: { atMs: number; itemId: string; audioEndMs: number }[];
  endedBy: "caller" | "assistant" | "budget" | "error" | null;
  stepsFired: { id: string; atMs: number; action?: string }[];
  stepsMissed: string[];
  errors: string[];
};

/** pass null = not applicable or not gradable on this run (excluded from score, listed in the report). */
/** `ms`: time to the useful reply for `said` checks with `after` (from the end of that step's caller turn). */
export type CheckResult = {
  id: string;
  weight: "critical" | "quality";
  pass: boolean | null;
  detail: string;
  ms?: number;
};
export type ScenarioResult = {
  scenarioId: string;
  target: string;
  pass: boolean;
  score: number; // 0..1, critical checks gate pass, all checks weigh score (critical ×3)
  checks: CheckResult[];
  metrics: Record<string, number>;
};
