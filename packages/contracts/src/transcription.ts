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

/**
 * Starts a Live call with a bot. The client sends its WebRTC offer; the server starts a full-duplex voice session with
 * the bot's identity and recent chat fixed in it (OpenAI Live with the Voice notes OpenAI key, which never leaves the
 * server, or else ChatGPT's voice with the ChatGPT sign-in) and returns the answer.
 */
export interface LiveSessionInput {
  /** The client's WebRTC SDP offer (audio track and an "oai-events" data channel). */
  sdp: string;
  timeZone?: string;
  callerName?: string;
  /** One of the Live voices (see LIVE_VOICES in @openteam/live); anything else uses the default. */
  voice?: string;
  /** Pace preference, 0.5 to 1.5 (1 is normal). */
  speed?: number;
  /** When this device's last call with the bot ended (epoch ms): what landed since goes into the greeting. */
  lastCallEndedAt?: number;
}

export interface LiveSessionView {
  /** Which voice runs the call; it decides the event protocol on the data channel. */
  provider: "openai" | "chatgpt";
  /** The WebRTC SDP answer. */
  sdp: string;
  /** OpenAI's session ID (null on ChatGPT's voice). */
  sessionId: string | null;
  model: string;
  /** The bot's chat, where delegated work is posted. */
  conversationId: string;
}

export const MAX_VOICE_NOTE_MS = 300_000;
export const MAX_VOICE_NOTE_BYTES = 25 * 1024 * 1024;
export const MIN_VOICE_NOTE_MS = 500;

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
