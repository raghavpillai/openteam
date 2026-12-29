/** Voice notes are uploaded after recording; these settings are independent of chat inference. */
export interface TranscriptionSettings {
  enabled: boolean;
  provider: "openai" | "deepgram" | "openai-compatible";
  baseUrl: string;
  model: string;
  language: string;
}

export interface TranscriptionSettingsInput extends TranscriptionSettings {
  /** Omit or leave blank to keep the saved key; null explicitly removes it. Never returned to clients. */
  apiKey?: string | null;
}

export interface TranscriptionSettingsView extends TranscriptionSettings {
  hasApiKey: boolean;
  /** Last four characters only; null for absent, unreadable, or short keys. */
  apiKeySuffix?: string | null;
  configured: boolean;
}

export interface TranscriptionCheck {
  level: "pass" | "warn" | "fail";
  status: "missing" | "ready" | "unverified" | "unavailable" | "invalid";
  detail: string;
}

export interface TranscriptionResult {
  text: string;
}

/** Which full-duplex voice Live calls run on: OpenAI Live (the Voice notes OpenAI key) or Gemini Live (its own key). */
export type LiveProviderName = "openai" | "gemini";

export interface LiveSettingsView {
  provider: LiveProviderName;
  hasGeminiKey: boolean;
  /** Last four characters only. */
  geminiKeySuffix: string | null;
  /** Whether Voice notes hold an OpenAI key (what OpenAI Live calls use). */
  openaiReady: boolean;
}

export interface LiveSettingsInput {
  provider: LiveProviderName;
  /** Omit or leave blank to keep the saved key; null removes it. Never returned to clients. */
  geminiApiKey?: string | null;
}

/**
 * Starts a Live call with a bot. The client sends its WebRTC offer; the server starts a full-duplex voice session with
 * the bot's identity and recent chat fixed in it (with a key that never leaves the server) and returns the answer.
 */
export interface LiveSessionInput {
  /** The client's WebRTC SDP offer (audio track and the provider's event data channel). */
  sdp: string;
  timeZone?: string;
  callerName?: string;
  /** One of the provider's Live voices (see liveVoices in @openteam/live); anything else uses the default. */
  voice?: string;
  /** Pace preference, 0.5 to 1.5 (1 is normal). */
  speed?: number;
  /** The language calls should use (BCP 47, see LIVE_LANGUAGES); unset follows the caller. */
  language?: string;
  /** When this device's last call with the bot ended (epoch ms): what landed since goes into the greeting. */
  lastCallEndedAt?: number;
  /** The call so far, when the connection dropped and this session picks the call back up. */
  resume?: { who: "caller" | "assistant"; text: string }[];
  /** Why a new session picks the call up: the line dropped, or the caller switched voices. */
  resumeReason?: "dropped" | "voice";
  /** Gemini: reattach this offer to the call's interaction, which keeps a dropped call for a minute. */
  attach?: string;
  /** Another of the caller's bots put this call through. */
  handoff?: { from: string; summary: string };
}

export interface LiveSessionView {
  /** The WebRTC SDP answer. */
  sdp: string;
  /** The voice's session (OpenAI) or interaction (Gemini) ID. */
  sessionId: string | null;
  provider: LiveProviderName;
  model: string;
  /** The bot's chat, where delegated work is posted. */
  conversationId: string;
}

export const MAX_VOICE_NOTE_MS = 300_000;
export const MAX_VOICE_NOTE_BYTES = 25 * 1024 * 1024;
export const MIN_VOICE_NOTE_MS = 500;

/** How long the server gives a provider to transcribe one voice note. */
export const VOICE_NOTE_TRANSCRIPTION_TIMEOUT_MS = 120_000;
/**
 * How long a client waits for a message carrying a voice note to be accepted: the server's
 * transcription time plus margin for the request itself.
 */
export const VOICE_NOTE_SUBMIT_TIMEOUT_MS = VOICE_NOTE_TRANSCRIPTION_TIMEOUT_MS + 30_000;
/**
 * Sent with a voice note's asset upload (value "1"). The server starts transcribing as soon as
 * the bytes land, so the message that follows mostly finds the transcript ready.
 */
export const VOICE_NOTE_UPLOAD_HEADER = "x-openteam-voice-note";

/** The message a voice note sends: any typed text, a space, then the transcript. */
export function appendVoiceTranscript(draft: string, transcript: string): string {
  const spoken = transcript.trim();
  const typed = draft.trimEnd();
  if (!typed.trim()) return spoken;
  if (!spoken) return typed;
  return `${typed} ${spoken}`;
}

/** Accept primary language codes with an optional script and region, plus Deepgram's mode selector. */
export function isTranscriptionLanguageCode(
  code: string,
  provider: TranscriptionSettings["provider"]
): boolean {
  return (
    (provider === "deepgram" && code === "multi") ||
    /^[a-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/.test(code)
  );
}

export const defaultTranscriptionSettings = (): TranscriptionSettings => ({
  enabled: false,
  provider: "openai-compatible",
  baseUrl: "",
  model: "",
  language: "",
});
