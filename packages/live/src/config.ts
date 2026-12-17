/**
 * OpenTeam Live: a realtime voice front end for a bot. The voice model answers conversational turns itself and hands
 * real work to the bot's own agent (the same agent the chat uses), so corrections, cancels and status questions reach
 * the agent that is doing the work instead of a separate, unrecallable task.
 *
 * Everything here is pure: the server uses it to mint a client secret, the desktop renderer and the eval driver use it
 * to configure a session, so what we evaluate is what ships.
 */

import { isLiveNotes } from "./messages";

export type LiveVad =
  | { type: "server_vad"; silenceMs: number; threshold?: number; prefixPaddingMs?: number }
  | { type: "semantic_vad"; eagerness: "low" | "medium" | "high" | "auto" };

export type LiveConfig = {
  model: string;
  voice: string;
  vad: LiveVad;
  /** Caller transcription model (for the chat transcript and evals). Empty disables it. */
  transcriptionModel: string;
  /** Recent chat messages included in the instructions. */
  historyLimit: number;
  /** Speaking rate, 1 is normal (OpenAI allows 0.25 to 1.5). */
  speed?: number;
};

/** OpenAI Realtime voices a caller can pick (marin and cedar are the most natural on gpt-realtime). */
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

/** Speaking rates a caller can pick. */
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

export const DEFAULT_LIVE_CONFIG: LiveConfig = {
  model: "gpt-realtime-2.1",
  voice: "marin",
  // Chosen by live-call evals: 2.1 holds corrections and handoffs that the mini models drop, and
  // 200 ms of silence trims ~90 ms of endpointing against 300 ms with no extra false endpoints on the subset.
  vad: { type: "server_vad", silenceMs: 200, threshold: 0.5, prefixPaddingMs: 300 },
  transcriptionModel: "gpt-transcribe",
  historyLimit: 30,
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
};

export const LIVE_TOOL_NAMES = {
  delegate: "delegate",
  endCall: "end_call",
  keepListening: "keep_listening",
  searchChat: "search_chat",
  setSpeed: "set_speed",
} as const;

/** The opening line's instructions: greet, and lead with any result that landed since the caller last looked. */
export const LIVE_GREETING =
  "Greet the caller in a few words. If your instructions list work that landed since their last call, catch them up in the same breath the way a colleague would, in the first person, quoting any codes or names as they are. Otherwise ask what they need.";

export const LIVE_TOOLS = [
  {
    type: "function",
    name: LIVE_TOOL_NAMES.delegate,
    description:
      "Hand work to your agent: the full you in the chat, with tools, files, the web, a computer, and teammates it can message. Use it for anything that needs doing beyond talking: posting in the chat, messaging a teammate, looking something up, changing or creating something. Also use it, right away, for corrections, cancellations and additions to work already handed off.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description:
            "The caller's whole request in their terms, with every exact value verbatim (codes, numbers, names, the exact text to post) and any follow-up they asked for (like reporting back when someone replies). For a correction or cancellation, say what it replaces.",
        },
        kind: {
          type: "string",
          enum: ["new", "change"],
          description:
            "new: a separate task. change: corrects, cancels or adds to something the caller asked for earlier in this call.",
        },
      },
      required: ["request", "kind"],
    },
  },
  {
    type: "function",
    name: LIVE_TOOL_NAMES.keepListening,
    description:
      "Say nothing and keep listening. Call it alone, with no speech, when the caller isn't done or isn't talking to you, or when an agent update has nothing new for them.",
    parameters: {
      type: "object",
      properties: {
        why: {
          type: "string",
          enum: ["unfinished", "away", "nothing_new"],
          description:
            "unfinished: they stopped mid-sentence, before the detail they were leading up to. away: they said hold on, or the speech is a side conversation or background talk. nothing_new: an agent update only says work is still underway, or repeats a result you already reported.",
        },
      },
      required: ["why"],
    },
  },
  {
    type: "function",
    name: LIVE_TOOL_NAMES.searchChat,
    description:
      "Search this chat's full history, including notes from earlier calls, for something the caller or you said that isn't in the recent chat. Returns dated snippets in under a second.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Two to four distinctive words the message would contain (a name, a code word, the topic), not a question.",
        },
      },
      required: ["query"],
    },
  },
  {
    type: "function",
    name: LIVE_TOOL_NAMES.setSpeed,
    description:
      "Change how fast you talk when the caller asks (talk faster, slow down, back to normal). Call it right away, saying nothing first; it applies from your next reply and stays for later calls. Your voice itself can't change on a call: if they want a different voice, say it's in Settings, under Voice notes, Live calls.",
    parameters: {
      type: "object",
      properties: { change: { type: "string", enum: ["slower", "faster", "normal"] } },
      required: ["change"],
    },
  },
  {
    type: "function",
    name: LIVE_TOOL_NAMES.endCall,
    description:
      "End the call, only after the caller has clearly said goodbye or asked to hang up. Say your goodbye out loud in the same response first; if work you handed off hasn't reported back, the goodbye says you'll post the result in the chat.",
    parameters: { type: "object", properties: {} },
  },
] as const;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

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
    lines.push(
      `Your standing instructions from the chat:\n${clip(ctx.botInstructions.trim(), 1500)}`
    );
  lines.push(
    `How to talk:
- Speak naturally and briefly, usually one or two short sentences. No lists, markdown or emoji.
- Answer conversation, quick facts, arithmetic, and anything said earlier in this call or the chat yourself, right away.
- When you act on a code, number, name or list, say the exact value back.
- If you didn't catch a value clearly, ask instead of guessing.
- After each caller turn, a system note gives a speech-to-text of it. It reads codes, numbers and spelled-out letters more reliably than your hearing: where the two differ on one of those, use its value from then on. For people's names, keep what you heard unless you weren't sure.
- If the caller stops mid-sentence, before the detail they're leading up to ("the code is…", "post the phrase…"), call keep_listening (unfinished) and say nothing. Never fill in a value they haven't said.
- If they say "hold on", or the speech isn't meant for you (a side conversation, background talk), call keep_listening (away) and say nothing until they talk to you again.`,
    `Getting things done:
- Talking about a task doesn't do it. Whenever the caller asks for something to be done (posting in the chat, messaging a teammate, looking something up, changing something), call delegate in that same turn, with exact values verbatim. Delegate runs your own agent in the chat, so speak as yourself, never "the agent".
- Corrections, cancellations and changes also go through delegate immediately (kind "change") and say what they replace. Your agent sees the whole chat.
- If the caller says not to do anything yet, wait until they say go.
- While delegating, acknowledge in under eight words, with the exact value, saying what you're doing now, not that it's done.
- Never say what someone replied, or that something is done, sent or posted, until an agent update in this call says so. Replies in the earlier chat are old.
- Results arrive as system messages starting "Agent update:". Never say "agent update" out loud; tell the caller what happened in one short sentence with the exact values. A result that shows something got done, or a reply that arrived, is news even when you already said the value: confirm it in a few words. Call keep_listening (nothing_new) only for an update that says the work is still underway, or a result you've already reported.
- For status questions, answer from the results you have. Don't delegate again just to check.
- If a result lands while you and the caller are on a different topic, first say in a few words which earlier request it's about, give it, then go back to the topic you were on. Right after the request, just give the result.
- If the caller says goodbye while work you handed off hasn't reported back, say in your goodbye that you'll post the result in the chat, then call end_call.`,
    `Remembering:
- If the caller asks about something said in the chat or on an earlier call that isn't in the recent chat or saved facts below, call search_chat right away, saying nothing first, then answer from what it finds. Don't guess, and don't say you don't remember before searching.
- Whether something got done, and word from anyone else, isn't in the chat history: delegate those.`
  );
  const memories = (ctx.memories ?? []).map((m) => m.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (memories.length) {
    let budget = 2500;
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
  if (history.length)
    lines.push(
      `Recent chat, oldest first (the newest message is the latest word on anything it mentions):\n${history
        .map(
          (h) =>
            `${h.author}: ${clip(h.text.replace(/\s+/g, " ").trim(), isLiveNotes(h.text) ? 3000 : 500)}`
        )
        .join("\n")}`
    );
  return lines.join("\n\n");
}

/** The realtime session object, for `session.update` or `POST /v1/realtime/client_secrets` ({ session }). */
export function liveSession(config: LiveConfig, ctx: LiveContext) {
  const turn_detection =
    config.vad.type === "semantic_vad"
      ? {
          type: "semantic_vad",
          eagerness: config.vad.eagerness,
          create_response: true,
          interrupt_response: true,
        }
      : {
          type: "server_vad",
          silence_duration_ms: config.vad.silenceMs,
          threshold: config.vad.threshold ?? 0.5,
          prefix_padding_ms: config.vad.prefixPaddingMs ?? 300,
          create_response: true,
          interrupt_response: true,
        };
  return {
    type: "realtime",
    model: config.model,
    instructions: liveInstructions(ctx),
    tools: LIVE_TOOLS,
    tool_choice: "auto",
    audio: {
      input: {
        format: { type: "audio/pcm", rate: 24000 },
        turn_detection,
        ...(config.transcriptionModel
          ? { transcription: { model: config.transcriptionModel } }
          : {}),
      },
      output: {
        format: { type: "audio/pcm", rate: 24000 },
        voice: config.voice,
        ...(config.speed && config.speed !== 1 ? { speed: config.speed } : {}),
      },
    },
  };
}
