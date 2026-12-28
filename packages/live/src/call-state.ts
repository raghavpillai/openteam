/**
 * What a call is at any moment, as a call UI reads it. Apart from the engine (call.ts) so an app can show "no call"
 * and know the shape of one without loading the engine until a call starts.
 */
import type { LiveTranscriptLine } from "./messages";
import type { LiveProvider } from "./protocol";

export type LiveCallStatus = "idle" | "connecting" | "live" | "reconnecting" | "error";

export type LiveCallState = {
  status: LiveCallStatus;
  botId: string | null;
  botName: string | null;
  startedAt: number | null;
  muted: boolean;
  /** The assistant is talking (the call bar's voice indicator). */
  speaking: boolean;
  /** The caller's mic picks up speech. */
  listening: boolean;
  /** What's been said so far, for the call's transcript. */
  transcript: LiveTranscriptLine[];
  /** What's happening when it isn't the usual ("Switching voice…", "Putting you through to Atlas…"). */
  note: string | null;
  provider: LiveProvider | null;
  error: string | null;
  /** What the call has handed to the agent so far, oldest first: a call UI shows it leaving and coming back. */
  work: LiveCallWork[];
};

export type LiveCallWork = {
  id: string;
  /** The caller's ask, shortened to a name. */
  title: string;
  startedAt: number;
  /** When its result landed in the chat (null while the agent has it), and the message it landed as. */
  landedAt: number | null;
  messageId: string | null;
};

export const IDLE_LIVE_CALL: LiveCallState = {
  status: "idle",
  botId: null,
  botName: null,
  startedAt: null,
  muted: false,
  speaking: false,
  listening: false,
  transcript: [],
  note: null,
  provider: null,
  error: null,
  work: [],
};
