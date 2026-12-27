/**
 * How chat messages reach the voice: the recent chat goes into the instructions, and messages that land during the
 * call are pushed in as agent updates. Shared by the server route, the desktop call and the eval driver.
 */
import type { LiveHistoryEntry } from "./config";

/** Notes posted to the chat after a call, so the agent and later calls know what was said. */
export const LIVE_NOTES_PREFIX = "Notes from a live call";

export type LiveTranscriptLine = { who: "caller" | "assistant"; text: string };

/** Starts the call note appended to a handoff (for the agent; the chat hides it, see withoutCallerWords). */
export const CALL_NOTE_PREFIX = "(From the live call";
/** Starts the note the half-duplex Live appended to handoffs; still hidden in older chats. */
export const CALLER_WORDS_PREFIX = "(The caller's own words, from speech-to-text";

/**
 * A handoff as the caller should see it in the chat: without the note meant for the agent. Here, not with the session
 * that writes the note, because every chat draws handoffs and only a call needs the session.
 */
export const withoutCallerWords = (text: string) => {
  const at = [CALL_NOTE_PREFIX, CALLER_WORDS_PREFIX]
    .map((prefix) => text.indexOf(`\n\n${prefix}`))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  return at === undefined ? text : text.slice(0, at);
};

export type LiveChatMessage = {
  id?: string;
  sender: string;
  content: string;
  clientId?: string | null;
  metadata?: unknown;
  createdAt?: string;
};

type Relay = { toAgent?: { name?: string }; fromAgent?: { name?: string } };
const relay = (m: LiveChatMessage) => (m.metadata ?? {}) as Relay;

/** One message of the recent chat, for the instructions. */
export function liveHistoryEntry(m: LiveChatMessage, botName: string): LiveHistoryEntry {
  const md = relay(m);
  if (m.sender === "user" && isLiveNotes(m.content))
    return { author: "Notes from an earlier call", text: m.content, at: m.createdAt };
  if (md.toAgent?.name) return { author: `${botName} → ${md.toAgent.name}`, text: m.content };
  if (md.fromAgent?.name) return { author: `${md.fromAgent.name} (teammate)`, text: m.content };
  return { author: m.sender === "user" ? "Caller" : botName, text: m.content, at: m.createdAt };
}

/**
 * The agent update for a message that landed in the bot's chat during the call, or null when the voice shouldn't
 * hear about it: the bot's own messages to teammates (their replies are what matter) and the caller's own posts.
 * `text` defaults to the message content; callers may pass a richer rendering (widget text).
 */
export function liveUpdate(m: LiveChatMessage, text = m.content): string | null {
  const md = relay(m);
  if (md.toAgent || !text.trim()) return null;
  // An agent that answers call notes with "Noted." (as they were once told to) has no news.
  if (m.sender !== "user" && /^noted\.?$/i.test(text.trim())) return null;
  if (m.sender === "user" && !md.fromAgent) return null;
  // Say what happened, not just the text: "VOLCANO 773" alone left the voice unsure whether anything had gone up.
  return md.fromAgent
    ? `Agent update: ${md.fromAgent.name ?? "A teammate"} replied: ${text}`
    : `Agent update: posted in the chat: ${text}`;
}

/**
 * What landed in the chat after the caller's last call ended (results, teammates' replies), as news for the next
 * call's greeting. Once they type in the chat they're following it there, so nothing counts from then on (not even what
 * came before: they've seen it). `endedAt` is when that call ended (epoch ms); messages are oldest first.
 */
export function landedSince(messages: LiveChatMessage[], endedAt: number | undefined, max = 3): string[] {
  if (!endedAt) return [];
  const landed: string[] = [];
  for (const m of messages) {
    const at = m.createdAt ? Date.parse(m.createdAt) : Number.NaN;
    if (!(at > endedAt)) continue;
    if (m.sender === "user" && !relay(m).fromAgent && !isLiveNotes(m.content)) return [];
    const update = liveUpdate(m);
    if (update) landed.push(update.replace(/^Agent update: (posted in the chat: )?/, ""));
  }
  return landed.slice(-max);
}

export type LiveFeedItem = { speak: boolean; text: string };

/**
 * Sorts chat messages that land during a call (fed in chat order) into what the voice hears. Results of work the call
 * handed off are spoken. What the caller typed, and the agent's replies to it, are context only: the caller is reading
 * the chat, and they may have typed precisely because it shouldn't be said out loud.
 */
export class LiveChatFeed {
  private typedTurn = false;
  /** Handoffs from the call whose result hasn't been spoken yet. */
  private open = 0;
  /** Teammates' replies this call, normalized. */
  private replies: string[] = [];
  /** The agent's posts that passed one on, normalized, so a post that only repeats the reply isn't announced again. */
  private relayed: string[] = [];

  /** `fromCall` tells the call's own handoffs apart from what the caller typed. */
  constructor(private readonly fromCall: (m: LiveChatMessage) => boolean) {}

  next(m: LiveChatMessage, text = m.content): LiveFeedItem | null {
    if (m.sender === "user" && !relay(m).fromAgent) {
      if (!text.trim() || isLiveNotes(text)) return null;
      this.typedTurn = !this.fromCall(m);
      if (!this.typedTurn) {
        this.open++;
        return null;
      }
      return {
        speak: false,
        text: `The caller typed in the chat: ${text}\n(Your agent sees the chat and handles typed requests itself, so don't delegate it. They can see it, so don't bring it up on your own. If they ask about it, answer normally with the exact values, unless the message says not to say it aloud.)`,
      };
    }
    const update = liveUpdate(m, text);
    if (!update) return null;
    if (this.typedTurn) {
      // Typing takes over the agent's turn, so with work from the call still out this post is that work's result too.
      // The caller is waiting to hear of it, but may have typed so as not to have something said: it's announced,
      // not read out.
      if (this.open > 0 && !relay(m).fromAgent) {
        this.open--;
        return {
          speak: true,
          text: `${update}\n(The caller typed in the chat while this was being worked on, and can read it there. Tell them it's in the chat; don't read it out unless they ask.)`,
        };
      }
      return {
        speak: false,
        text: `${update}\n(This answers what the caller typed, and they can read it in the chat. Mention it only if they ask.)`,
      };
    }
    // A teammate's reply reaches the agent first; the agent's own post about it is what the caller hears, so the
    // voice never reports something the chat doesn't show yet.
    if (relay(m).fromAgent) {
      const reply = normalized(text);
      if (reply.length >= 6) this.replies.push(reply);
      return {
        speak: false,
        text: `${update}\n(Your agent will post about this reply; tell the caller when it does.)`,
      };
    }
    // Only a teammate's reply posted again: two results that read the same ("Posted." twice) are two results.
    const key = normalized(text);
    if (key.length >= 6 && this.relayed.some((earlier) => earlier.includes(key)))
      return { speak: false, text: `${update}\n(The caller has already heard this.)` };
    if (this.replies.some((reply) => key.includes(reply))) this.relayed.push(key);
    if (this.open > 0) this.open--;
    return { speak: true, text: update };
  }
}

const normalized = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Whether a caller message is a previous call's notes (not something typed during this call). */
export const isLiveNotes = (text: string) => text.startsWith(LIVE_NOTES_PREFIX);

/** The transcript in call notes, for showing them as a call record instead of a message to the agent. */
export function parseLiveCallNotes(text: string): { who: string; text: string }[] | null {
  if (!isLiveNotes(text)) return null;
  const body = text.slice(text.indexOf("\n\n") + 2);
  if (!body.trim() || body === text) return [];
  return body
    .split("\n")
    .map((line) => {
      const at = line.indexOf(": ");
      return at > 0 ? { who: line.slice(0, at), text: line.slice(at + 2) } : { who: "", text: line };
    })
    .filter((line) => line.text.trim());
}

const LEAD_IN =
  /^(?:(?:hey|hi|ok|okay|so|um|uh|and|also|oh|well|yeah|yes|please|actually|then)[,.!\s]+|(?:can|could|would|will) you (?:please |just |also )*|(?:i need|i want|i'd like|i would like) you to |(?:go ahead and|please) )/i;

/**
 * A short name for work a call handed off, from the request that went to the agent (the caller's own words lead it):
 * "Can you put together a packing list for Chicago next week and post it here?" reads "Put together a packing list
 * for Chicago next…".
 */
export function liveWorkTitle(request: string, max = 44): string {
  let text = (request.split("\n\n")[0] ?? "").replace(/^[\s….,;:!?—–-]+/u, "").replace(/\s+/g, " ").trim();
  for (let lead = LEAD_IN.exec(text); lead && lead[0].length < text.length; lead = LEAD_IN.exec(text)) text = text.slice(lead[0].length);
  // The first sentence is the ask; what follows it is detail.
  const sentence = /^.{12,}?[.?!](?=\s|$)/u.exec(text)?.[0] ?? text;
  text = sentence.replace(/[\s.,;:!?…]+$/u, "");
  if (text.length > max) text = `${text.slice(0, max + 1).replace(/\s+\S*$/u, "").replace(/[\s,;:]+$/u, "")}…`;
  return text ? text[0]!.toUpperCase() + text.slice(1) : "Request";
}

/** A call's length as a call record shows it: "4:58", "1:02:07". */
export function liveCallLength(ms: number): string {
  // Whole seconds gone by, as the call's running clock shows them: the record reads what the caller last saw.
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** How long the call in these notes ran ("4:58"), when they say. */
export function liveCallNotesLength(text: string): string | null {
  if (!isLiveNotes(text)) return null;
  return /^ \((\d+(?::\d{2}){1,2})\)/.exec(text.slice(LIVE_NOTES_PREFIX.length))?.[1] ?? null;
}

const FILLER = /^(?:(?:hi|hey|hello|okay|ok|so|um+|uh+|yeah|alright|right)\b[\s,.!?\-—–]*)+/i;

/** A short title for a call record: the caller's first real request, as they said it. */
export function liveCallTitle(lines: { who: string; text: string }[], maxChars = 60): string | null {
  for (const line of lines) {
    if (line.who !== "Caller") continue;
    const text = line.text.replace(FILLER, "").replace(/\s+/g, " ").trim();
    if (text.split(" ").length < 3) continue;
    const title = text.charAt(0).toUpperCase() + text.slice(1);
    if (title.length <= maxChars) return title.replace(/[.,;:]$/, "");
    const cut = title.slice(0, maxChars + 1);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : maxChars).replace(/[.,;:]$/, "")}…`;
  }
  return null;
}

/**
 * The chat message that records a finished call, or null when the caller never spoke. Everything in it was handled on
 * the call, so it tells the agent not to act on it; long calls keep their most recent part.
 */
export function liveCallNotes(
  lines: LiveTranscriptLine[],
  botName: string,
  options: { maxChars?: number; durationMs?: number } = {}
): string | null {
  const { maxChars = 6000, durationMs } = options;
  const length = durationMs && durationMs >= 1000 ? ` (${liveCallLength(durationMs)})` : "";
  const spoken = lines.filter((l) => l.text.trim());
  if (!spoken.some((l) => l.who === "caller")) return null;
  let body = spoken
    .map((l) => `${l.who === "caller" ? "Caller" : botName}: ${l.text.replace(/\s+/g, " ").trim()}`)
    .join("\n");
  if (body.length > maxChars) body = `…${body.slice(-maxChars)}`;
  return `${LIVE_NOTES_PREFIX}${length}, for the record. Everything the caller asked for was already handed to you during the call, so don't redo any of it. Check what ${botName} told the caller against this chat. Only if it told them something false (a different value: other words or digits, not the same value written or spelled another way; or that something was done, or someone replied, when that hadn't happened), reply with one short correction for the caller ("One correction from the call: …"). If they asked something on the call that went unanswered, answer it there. Otherwise send no reply: react to this message with 👍 (ReactToMessage) to show you have it, so the chat only gets messages worth reading.\n\n${body}`;
}

/** How many times a post that fails is tried before it's given up on. */
const POST_TRIES = 3;

/** A gap this long between two looks at the bot means the device slept (a phone locked after the call), not waited. */
const AWAY_MS = 30_000;

/**
 * Post once the bot has been idle for `quietMs`, so the post can't supersede work still running (a new caller message
 * interrupts the active run). Gives up after `timeoutMs` rather than cut off work. Resolves whether it posted. A post
 * that fails is tried again the same way (the server may only have been out of reach), a few times over. Time the
 * device slept through doesn't count as waiting: the wait carries on from where it was when the device is back.
 */
export async function postWhenIdle(options: {
  busy: () => Promise<boolean>;
  post: () => Promise<unknown>;
  quietMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const { quietMs = 3000, timeoutMs = 120_000, pollMs = 500 } = options;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let left = timeoutMs;
  let last = now();
  let idleSince: number | null = null;
  let failed = 0;
  while (left > 0) {
    const busy = await options.busy().catch(() => true);
    if (busy) idleSince = null;
    else {
      idleSince ??= now();
      if (now() - idleSince >= quietMs) {
        try {
          await options.post();
          return true;
        } catch (error) {
          if (++failed >= POST_TRIES) throw error;
          idleSince = null;
        }
      }
    }
    await sleep(pollMs);
    const passed = now() - last;
    last += passed;
    // Back from sleep: the bot may have started on something meanwhile, so its quiet is counted afresh.
    if (passed > AWAY_MS) idleSince = null;
    else left -= passed;
  }
  return false;
}
