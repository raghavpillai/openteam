/**
 * The wire protocols a Live call can run on, normalized to the few events the session loop needs. Both are full duplex:
 * the voice model decides turn-taking itself, transcribes both sides, and hands work off as client delegations.
 *
 * - `openai`: OpenAI's Live API (`/v1/live/sessions`, gpt-live). Delegations carry only an ID; the task is built from
 *   the transcript. Results go back as commentary (spoken) or thinking (silent), 500 tokens per append.
 * - `chatgpt`: ChatGPT's voice through the user's ChatGPT sign-in (the protocol Codex uses; the same Live backend
 *   under older event names). Delegations carry the caller's transcript since the previous handoff (sometimes cut to
 *   the last word); context goes back in appends of at most 500 bytes.
 *   The voice wakes on the caller's speech, so it can't greet first.
 */
import type { ClientEvent } from "openai/resources/live/live";
import type { LiveProvider } from "./config";

export type LiveEvent =
  | { type: "started"; sessionId?: string }
  | { type: "transcript"; who: "caller" | "assistant"; delta: string }
  /** Assistant audio on a primary WebSocket (base64 PCM16 24 kHz). WebRTC plays it on the media track. */
  | { type: "audio"; base64: string }
  /** The voice handed work off. `text`: what the protocol attached (ChatGPT: the caller's words since the last one). */
  | { type: "delegation"; id: string; text?: string }
  | { type: "closed"; reason: string }
  | { type: "error"; message: string; code?: string };

export interface LiveProtocol {
  readonly provider: LiveProvider;
  /** One server message, as normalized events (none for messages the loop doesn't need). */
  parse(message: any): LiveEvent[];
  /** A result the voice should tell the caller, optionally for a delegation. */
  speak(text: string, delegationId: string | null): object[];
  /** Context the voice should know without saying it now. */
  think(text: string, delegationId: string | null): object[];
  /** An instruction for the rest of the call (the greeting cue). */
  instruct(text: string): object[];
  /** Caller audio on a primary WebSocket (base64 PCM16 24 kHz). */
  audio(base64: string): object;
  close(): object;
}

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

export const openaiLiveProtocol: LiveProtocol = {
  provider: "openai",
  parse(m) {
    switch (m?.type) {
      case "session.started":
        return [{ type: "started", sessionId: m.session?.id }];
      case "session.input_transcript.delta":
        return m.delta ? [{ type: "transcript", who: "caller", delta: m.delta }] : [];
      case "session.output_transcript.delta":
        return m.delta ? [{ type: "transcript", who: "assistant", delta: m.delta }] : [];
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
  instruct: (text) =>
    chunkText(text, OPENAI_APPEND_BYTES).map(
      (content) =>
        ({ type: "session.instructions.append", content, delegation_id: null }) satisfies ClientEvent
    ),
  audio: (base64) => ({ type: "session.input_audio.append", audio: base64 }) satisfies ClientEvent,
  close: () => ({ type: "session.close" }) satisfies ClientEvent,
};

// Codex chunks context appends to 500 bytes on this protocol.
const CHATGPT_APPEND_BYTES = 500;
const content = (text: string) => [{ type: "input_text", text }];
/** `speakable` is for the voice to say (also what an omitted channel means); `commentary` is quiet status. */
const chatgptAppend = (text: string, delegationId: string | null, channel: "speakable" | "commentary") =>
  chunkText(text, CHATGPT_APPEND_BYTES).map((chunk) =>
    delegationId
      ? { type: "delegation.context.append", delegation_item_id: delegationId, channel, content: content(chunk) }
      : { type: "session.context.append", channel, content: content(chunk) }
  );

export const chatgptLiveProtocol: LiveProtocol = {
  provider: "chatgpt",
  parse(m) {
    switch (m?.type) {
      case "session.started":
        return [{ type: "started", sessionId: m.session?.id }];
      case "input_transcript.added":
        return m.item?.text ? [{ type: "transcript", who: "caller", delta: m.item.text }] : [];
      case "output_transcript.added":
        return m.item?.text ? [{ type: "transcript", who: "assistant", delta: m.item.text }] : [];
      case "output_audio.delta":
        return m.audio ? [{ type: "audio", base64: m.audio }] : [];
      case "delegation.created": {
        const item = m.item;
        if (!item?.id || item.type !== "delegation" || (item.target ?? "client") !== "client") return [];
        const text = (Array.isArray(item.content) ? item.content : [])
          .filter((c: any) => c?.type === "input_text" && typeof c.text === "string")
          .map((c: any) => c.text)
          .join("")
          .trim();
        return [{ type: "delegation", id: item.id, ...(text ? { text } : {}) }];
      }
      case "session.closed":
        return [{ type: "closed", reason: m.reason ?? "closed" }];
      case "error":
        return [{ type: "error", message: m.error?.message ?? m.message ?? "error", code: m.error?.code }];
      default:
        return [];
    }
  },
  speak: (text, delegationId) => chatgptAppend(text, delegationId, "speakable"),
  think: (text, delegationId) => chatgptAppend(text, delegationId, "commentary"),
  // No instructions channel here: a cue goes in as quiet context. (This voice sleeps until the caller speaks, so it
  // can't greet first.)
  instruct: (text) => chatgptAppend(text, null, "commentary"),
  audio: (base64) => ({ type: "input_audio.append", audio: base64 }),
  close: () => ({ type: "session.close" }),
};

export const liveProtocol = (provider: LiveProvider): LiveProtocol =>
  provider === "chatgpt" ? chatgptLiveProtocol : openaiLiveProtocol;
