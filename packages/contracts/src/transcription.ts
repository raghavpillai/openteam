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
