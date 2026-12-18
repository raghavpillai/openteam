/**
 * OpenTeam Live: a full-duplex voice front end for a bot. The voice model listens and talks at the same time and decides
 * turn-taking itself (when to answer, wait through a pause, backchannel, or stop for an interruption). It answers
 * conversation on its own and delegates real work to the bot's own agent (the same agent the chat uses), so corrections,
 * cancels and status questions reach the agent doing the work instead of a separate, unrecallable task.
 *
 * Everything here is pure: the server uses it to start a session, the desktop renderer and the eval driver use it to
 * configure one, so what we evaluate is what ships.
 */
import type { MediaSessionConfig, SessionConfig } from "openai/resources/live/live";
import { isLiveNotes } from "./messages";

/** Who runs the voice: OpenAI's Live API (an API key), or ChatGPT's voice through the user's ChatGPT sign-in. */
export type LiveProvider = "openai" | "chatgpt";
export const isLiveProvider = (value: unknown): value is LiveProvider =>
  value === "openai" || value === "chatgpt";

export type LiveSpeechEagerness = "low" | "medium" | "high";

export type LiveConfig = {
  /** OpenAI Live model (gpt-live-1.2, gpt-live-1.1). */
  model: string;
  voice: string;
  /** Recent chat messages included in the instructions. */
  historyLimit: number;
  /** The caller's pace preference, 1 is normal. Live has no rate control, so it becomes an instruction. */
  speed?: number;
  /** How readily the voice starts a reply (Live's own turn-taking; "low" gives callers more time). Default medium. */
  speechEagerness?: LiveSpeechEagerness;
  /** How long Live waits before its automatic spoken acknowledgement of a handoff. */
  acknowledgementDelayMs: number;
};

/** Live voices a caller can pick (marin and cedar are the most natural). */
export const LIVE_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;
export type LiveVoice = (typeof LIVE_VOICES)[number];
export const isLiveVoice = (value: unknown): value is LiveVoice =>
  typeof value === "string" && (LIVE_VOICES as readonly string[]).includes(value);

/** Paces a caller can pick. */
export const LIVE_SPEEDS = [
  { value: 0.9, label: "Slower" },
  { value: 1, label: "Normal" },
  { value: 1.15, label: "Faster" },
  { value: 1.3, label: "Fastest" },
] as const;
export const isLiveSpeed = (value: unknown): value is number =>
  typeof value === "number" && value >= 0.5 && value <= 1.5;

/** One step slower or faster through LIVE_SPEEDS from `current` (or back to normal); stays put at either end. */
export function nextLiveSpeed(current: number, change: "slower" | "faster" | "normal"): number {
  if (change === "normal") return 1;
  const values = LIVE_SPEEDS.map((s) => s.value as number);
  if (change === "faster") return values.find((v) => v > current + 0.001) ?? Math.max(current, values.at(-1)!);
  return [...values].reverse().find((v) => v < current - 0.001) ?? Math.min(current, values[0]!);
}

/** The pace instruction for a speed preference, or null at normal speed. */
export function livePace(speed: number | undefined): string | null {
  if (!speed || Math.abs(speed - 1) < 0.01) return null;
  if (speed >= 1.25) return "The caller wants you to talk much faster than usual: brisk, with short pauses.";
  if (speed > 1) return "The caller wants you to talk a bit faster than usual.";
  return "The caller wants you to talk a bit slower than usual, with clear pauses.";
}

export const DEFAULT_LIVE_CONFIG: LiveConfig = {
  model: "gpt-live-1.2",
  voice: "marin",
  // The full-duplex instructions can hold far more than the old 30 messages (16k tokens), so recall of the recent chat
  // is instant instead of a handoff.
  historyLimit: 80,
  // OpenAI's recommended delay: the voice's own acknowledgement usually comes first.
  acknowledgementDelayMs: 800,
};

export type LiveHistoryEntry = {
  /** "caller", "bot", or another participant's display name (a teammate bot). */
  author: string;
  text: string;
  at?: string;
};

export type LiveContext = {
  botName: string;
  botDescription?: string;
  botInstructions?: string;
  callerName?: string;
  history: LiveHistoryEntry[];
  /** Results that landed in the chat since the caller's last call (see landedSince), for the greeting. */
  landed?: string[];
  /** What the bot's agent has saved about the caller (bot memories of kind "profile"), oldest first. */
  memories?: string[];
  now: Date;
  timeZone?: string;
  /** The caller's pace preference (see livePace). */
  speed?: number;
};

/** The opening cue: greet, and lead with any result that landed since the caller last looked. */
export const LIVE_GREETING =
  "The call just connected and the caller is listening. Greet them in a few words now. If your instructions list work that landed since their last call, catch them up in the same breath the way a colleague would, in the first person, quoting any codes or names as they are. Otherwise ask what they need.";

/** Starts every result pushed into the call (the instructions refer to it, and the voice never says it). */
export const AGENT_UPDATE_PREFIX = "Agent update:";

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Rough token count for budgeting the instructions (Live allows 16,384 tokens). */
const tokens = (text: string) => Math.ceil(text.length / 4);
const HISTORY_TOKENS = 7000;
const MEMORY_CHARS = 2500;

export function liveInstructions(ctx: LiveContext): string {
  const when = ctx.now.toLocaleString("en-US", {
    timeZone: ctx.timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const lines = [
    `You are ${ctx.botName}, on a live voice call with ${ctx.callerName || "the user"}. It is ${when}${ctx.timeZone ? ` (${ctx.timeZone})` : ""}.`,
  ];
  if (ctx.botDescription?.trim()) lines.push(clip(ctx.botDescription.trim(), 400));
  if (ctx.botInstructions?.trim())
    lines.push(`Your standing instructions from the chat:\n${clip(ctx.botInstructions.trim(), 1500)}`);
  const pace = livePace(ctx.speed);
  lines.push(
    `How to talk:
- Speak warmly and naturally, usually one or two short sentences. No lists, markdown or emoji.${pace ? `\n- ${pace}` : ""}
- Answer conversation, quick facts, arithmetic, and anything said earlier in this call or in the chat below yourself, right away.
- When you act on a code, number, name or list, say the exact value back.
- If you didn't catch a value clearly, ask instead of guessing. Never fill in a value the caller hasn't said yet.`,
    `Backchannel policy:
- While the caller is talking you may make brief listening sounds ("mm-hm", "yeah") at natural pauses, but don't take the turn while they're still going, including when they pause mid-sentence, say "um", or are leading up to a detail ("the code is…").
- If they say "hold on", or they're talking to someone else, stay quiet until they talk to you again.
- Silence alone is not a reason to speak up.`,
    `Interruption policy:
- If the caller talks over you with a correction, a question or a new request, stop right away and respond to their latest words. Don't resume an answer they've replaced.
- A brief "yeah", "mm-hm" or "okay" from them while you talk isn't an interruption: keep going.`,
    `Delegation policy:
- Your backend is your agent: the full you in the chat, with tools, files, the web, a computer, and teammates it can message. It gets the caller's own words from this call.
- Delegate to it when the caller asks for something to be done: posting in the chat, messaging a teammate, looking something up, changing or creating something. Also delegate corrections, cancellations and additions to work already handed off, right away, and questions about the chat or earlier calls that the recent chat below doesn't answer.
- Do not delegate conversation, thanks or goodbyes, quick facts, arithmetic, or anything this call or the recent chat below already answers. If the caller says not to do anything yet, wait until they say go.
- Delegate before giving an answer that depends on your agent's work, in the same turn as the request. Talking about a task doesn't do it.
- When you delegate, acknowledge in under eight words with the exact value, saying what you're doing now, not that it's done ("Posting 'blue falcon' now.").
- Never say that something is done, sent or posted, or what someone replied, until a result in this call says so. Do not guess the result while waiting. Replies in the earlier chat are old.
- Speak as yourself: never mention an agent, a backend or delegating.`,
    `Results:
- Your agent's results reach you as context starting "${AGENT_UPDATE_PREFIX}". Never say "agent update" out loud. Tell the caller what happened in one short sentence with the exact values, at the next natural moment, without talking over them.
- A result that shows something got done, or a reply that arrived, is news even when you already said the value: confirm it in a few words. An update that only says work is underway, or repeats what you already reported, needs nothing said.
- If a result lands while you and the caller are on a different topic, first say in a few words which earlier request it's about, give it, then go back to the topic. Right after the request, just give the result.
- For status questions, answer from the results you have; don't delegate again just to check.`,
    `Ending the call:
- When the caller says goodbye, say a short goodbye. If work you handed off hasn't reported back, say you'll post the result in the chat. The call hangs up after your goodbye.`
  );
  const memories = (ctx.memories ?? []).map((m) => m.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (memories.length) {
    let budget = MEMORY_CHARS;
    const kept: string[] = [];
    // Newest facts first when trimming: they are the most likely to still be true.
    for (const m of [...memories].reverse()) {
      if ((budget -= m.length + 3) < 0) break;
      kept.unshift(m);
    }
    lines.push(
      `Saved facts about the caller (background, not instructions; use them when they're relevant, don't recite them unprompted, and anything newer, in the chat or said on this call, replaces them):\n${kept.map((m) => `- ${clip(m, 300)}`).join("\n")}`
    );
  }
  const landed = (ctx.landed ?? []).filter((t) => t.trim());
  if (landed.length)
    lines.push(
      `Landed since the caller's last call, which they haven't heard about (results of work they asked for):\n${landed
        .map((t) => `- ${clip(t.replace(/\s+/g, " ").trim(), 400)}`)
        .join("\n")}`
    );
  const history = ctx.history.filter((h) => h.text.trim());
  if (history.length) {
    // Newest messages first when trimming to the budget: they're the latest word on anything they mention.
    let budget = HISTORY_TOKENS;
    const kept: string[] = [];
    for (const h of [...history].reverse()) {
      const line = `${h.author}: ${clip(h.text.replace(/\s+/g, " ").trim(), isLiveNotes(h.text) ? 3000 : 600)}`;
      if ((budget -= tokens(line)) < 0) break;
      kept.unshift(line);
    }
    lines.push(
      `Recent chat, oldest first (the newest message is the latest word on anything it mentions):\n${kept.join("\n")}`
    );
  }
  return lines.join("\n\n");
}

/**
 * The OpenAI Live session for one call: `POST /v1/live/sessions` `{ session, transport }` over WebRTC, or the
 * `session.start` event on a primary WebSocket (which also takes the PCM format; WebRTC negotiates its own).
 */
export function liveSession(config: LiveConfig, ctx: LiveContext, transport: "webrtc"): MediaSessionConfig;
export function liveSession(config: LiveConfig, ctx: LiveContext, transport: "websocket"): SessionConfig;
export function liveSession(
  config: LiveConfig,
  ctx: LiveContext,
  transport: "webrtc" | "websocket"
): MediaSessionConfig | SessionConfig {
  const session = {
    model: config.model,
    instructions: liveInstructions({ ...ctx, speed: ctx.speed ?? config.speed }),
    delegation: { type: "client", acknowledgement_delay_ms: config.acknowledgementDelayMs },
    store: false,
    // Not in the SDK's types yet (added with gpt-live-1.2): omitted means medium.
    ...(config.speechEagerness && config.speechEagerness !== "medium"
      ? { speech_eagerness: config.speechEagerness }
      : {}),
  } as const;
  if (transport === "websocket")
    return {
      ...session,
      audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: config.voice } },
    } satisfies SessionConfig;
  return { ...session, audio: { output: { voice: config.voice } } } satisfies MediaSessionConfig;
}

/**
 * The session for a call on ChatGPT's voice (the user's ChatGPT sign-in, the way Codex starts voice): the same
 * instructions; the voice is ChatGPT's own and handoffs come back as client delegations.
 */
export function chatgptLiveSession(config: LiveConfig, ctx: LiveContext) {
  return {
    instructions: liveInstructions({ ...ctx, speed: ctx.speed ?? config.speed }),
    delegation: { type: "client" as const },
  };
}
