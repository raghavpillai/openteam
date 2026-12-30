import { readFile, stat } from "node:fs/promises";
import { isTranscriptionModel } from "@openteam/contracts/model-kind";
import { ApiError } from "@openteam/contracts";
import {
  MAX_VOICE_NOTE_BYTES,
  VOICE_NOTE_TRANSCRIPTION_TIMEOUT_MS,
  isTranscriptionLanguageCode,
  type TranscriptionCheck,
  type TranscriptionResult,
  type TranscriptionSettings,
} from "@openteam/contracts/transcription";
import type { TranscriptionStore } from "./store";

// https://developers.openai.com/api/docs/guides/speech-to-text#supported-languages
const OPENAI_LANGUAGE_HINTS =
  "af ar hy az be bs bg ca zh hr cs da nl en et fi fr gl de el he hi hu is id it ja kn kk ko lv lt mk ml ms mr mi ne no fa pl pt ro ru sr sk sl es sw sv tl ta th tr uk ur vi cy";

const AUDIO_FORMATS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "video/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/**
 * A stored voice note's format, read from its bytes: the asset store files an
 * undeclared `ftyp` container as video and names WebM by extension, neither of which a
 * provider should see.
 */
export function sniffAudioFormat(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return "audio/webm";
  if (ascii(bytes, 4, 8) === "ftyp") return "audio/mp4";
  if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(bytes, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0))
    return "audio/mpeg";
  return null;
}

/** Transcripts of stored voice notes stay this long, so a retried message reuses them. */
const VOICE_NOTE_CACHE_MS = 10 * 60_000;
const VOICE_NOTE_CACHE_ENTRIES = 64;
/** Concurrent provider requests; further voice notes wait their turn. */
const PROVIDER_SLOTS = 2;

type ProviderCredentials = Pick<TranscriptionSettings, "provider"> & { apiKey: string | null };
const providerHeaders = ({ provider, apiKey }: ProviderCredentials): HeadersInit =>
  apiKey ? { authorization: `${provider === "deepgram" ? "Token" : "Bearer"} ${apiKey}` } : {};

/** Deepgram's catalog separates batch-capable speech models from TTS and streaming-only models. */
function providerModels(
  body: unknown,
  provider: TranscriptionSettings["provider"]
): Record<string, unknown>[] {
  const catalog = body as { stt?: unknown; data?: unknown } | null;
  const models = provider === "deepgram" ? catalog?.stt : catalog?.data;
  if (!Array.isArray(models)) throw new Error("Invalid catalog");
  return models
    .map((model: unknown) => {
      if (!model || typeof model !== "object") throw new Error("Invalid catalog");
      const value = model as Record<string, unknown>;
      const id = provider === "deepgram" ? (value.canonical_name ?? value.name) : value.id;
      if (typeof id !== "string" || !id || id.length > 256 || /[\p{Cc}\p{Cf}]/u.test(id))
        throw new Error("Invalid catalog");
      return provider === "deepgram" ? { ...value, id, task: "transcription" } : value;
    })
    .filter((model) => provider !== "deepgram" || model.batch === true);
}

function matchesDeepgramModel(entry: Record<string, unknown>, model: string): boolean {
  return (
    entry.id === model ||
    entry.uuid === model ||
    (entry.architecture === model && (entry.name === "general" || entry.id === `${model}-general`))
  );
}

async function boundedBytes(
  response: Request | Response,
  limit: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const invalidResponse = () =>
    new ApiError(
      502,
      "invalid_transcription_response",
      "The transcription provider returned an invalid response."
    );
  const tooLarge = () =>
    response instanceof Request
      ? new ApiError(413, "audio_too_large", "Voice notes must be 25 MB or smaller.")
      : invalidResponse();
  if (Number(response.headers.get("content-length")) > limit) throw tooLarge();
  if (!response.body)
    throw response instanceof Request
      ? new ApiError(400, "empty_audio", "No recording was received.")
      : invalidResponse();
  signal?.throwIfAborted();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

const providerFailure = (status: number) =>
  new ApiError(
    status === 429 ? 429 : 502,
    "transcription_provider_error",
    status === 401 || status === 403
      ? "The transcription provider rejected the API key. Check Voice notes settings."
      : status === 404
        ? "The transcription endpoint or model was not found. Check the base URL and model in Voice notes settings."
        : status === 429
          ? "The transcription provider is busy or its quota has been reached. Try again later."
          : status === 400 || status === 415 || status === 422
            ? "The transcription provider rejected this recording or model. Check its supported audio formats and Voice notes settings."
            : `The transcription provider failed (HTTP ${status}). Try again later.`
  );

export class TranscriptionService {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly stored = new Map<string, { promise: Promise<string>; settledAt?: number }>();
  constructor(
    readonly store: TranscriptionStore,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = VOICE_NOTE_TRANSCRIPTION_TIMEOUT_MS
  ) {}

  async languages(provider: string, model: string): Promise<{ languages: string[] }> {
    if (provider === "deepgram") return this.deepgramLanguages(model);
    if (provider === "openai") {
      // OpenAI /models does not publish language metadata. Offer documented language hints
      // for file transcription and retain manual entry for codes outside this list.
      const languages = /^(?:whisper-1|gpt-(?:4o(?:-mini)?-)?transcribe)(?:-|$)/.test(model)
        ? OPENAI_LANGUAGE_HINTS.split(" ")
        : [];
      if (/^gpt-transcribe(?:-|$)/.test(model))
        languages.push("cmn", "yue", "zh-cn", "zh-hk", "zh-tw");
      return { languages };
    }

    const saved = await this.store.view();
    if (provider !== "openai-compatible" || saved.provider !== provider || !saved.baseUrl)
      return { languages: [] };
    const settings = await this.store.discoveryCredentials(saved);
    const response = await this.fetchImpl(`${settings.baseUrl}/models`, {
      headers: providerHeaders(settings),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { languages: [] };
    }
    const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
    const languages = new Set<string>();
    for (const entry of providerModels(body, provider)) {
      if (entry.id !== model || !Array.isArray(entry.languages)) continue;
      for (const code of entry.languages) {
        if (typeof code === "string" && isTranscriptionLanguageCode(code, provider))
          languages.add(code);
      }
    }
    return { languages: [...languages].sort() };
  }

  private async deepgramLanguages(model: string): Promise<{ languages: string[] }> {
    const response = await this.fetchImpl("https://api.deepgram.com/v1/models", {
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError(502, "model_discovery_failed", "Could not load Deepgram languages.");
    }
    const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
    const languages = new Set<string>();
    for (const entry of providerModels(body, "deepgram")) {
      if (!matchesDeepgramModel(entry, model)) continue;
      if (!Array.isArray(entry.languages)) continue;
      for (const code of entry.languages) {
        if (typeof code === "string" && isTranscriptionLanguageCode(code, "deepgram"))
          languages.add(code);
      }
    }
    // The catalog lists individual languages even for models that accept the multi selector.
    if (languages.size && /^(?:nova-3(?:-general|-medical)?|nova-2(?:-general)?)$/.test(model))
      languages.add("multi");
    return { languages: [...languages].sort() };
  }

  async models(input: unknown): Promise<{ models: string[] }> {
    const settings = await this.store.discoveryCredentials(input);
    try {
      const response = await this.fetchImpl(`${settings.baseUrl}/models`, {
        headers: providerHeaders(settings),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 405)
          throw new ApiError(
            422,
            "model_discovery_unavailable",
            "This provider does not offer model discovery. Enter its transcription model ID manually."
          );
        throw providerFailure(response.status);
      }
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
      const models = providerModels(body, settings.provider);
      return {
        models: [
          ...new Set<string>(
            models
              .filter((m: Record<string, unknown>) =>
                isTranscriptionModel(m, settings.baseUrl !== "https://api.openai.com/v1")
              )
              .map((m) => m.id as string)
          ),
        ].sort(),
      };
    } catch (error) {
      if (error instanceof ApiError && error.code !== "invalid_transcription_response") throw error;
      throw new ApiError(
        502,
        "model_discovery_failed",
        "Could not load transcription models. Check the base URL, credentials and connection, or enter a model ID manually."
      );
    }
  }

  async check(): Promise<TranscriptionCheck> {
    const status = await this.store.status();
    if (status === "missing")
      return {
        level: "warn",
        status: "missing",
        detail:
          "Not configured; voice notes are disabled. Set up transcription in Voice notes settings.",
      };
    if (status === "invalid")
      return {
        level: "fail",
        status: "invalid",
        detail:
          "Saved transcription settings or credentials are invalid. Save them again in Voice notes settings.",
      };
    try {
      const settings = await this.store.credentials();
      const signal = AbortSignal.timeout(8_000);
      // Deepgram's public model catalog does not validate the supplied API key.
      if (settings.provider === "deepgram") {
        const auth = await this.fetchImpl(`${settings.baseUrl}/auth/token`, {
          headers: providerHeaders(settings),
          redirect: "error",
          signal,
        });
        await auth.body?.cancel();
        if (!auth.ok) throw providerFailure(auth.status);
      }
      const response = await this.fetchImpl(`${settings.baseUrl}/models`, {
        headers: providerHeaders(settings),
        redirect: "error",
        signal,
      });
      if (response.status === 404 || response.status === 405) {
        await response.body?.cancel();
        return {
          level: "warn",
          status: "unverified",
          detail:
            "Server is reachable but does not support model discovery. Transcription and model availability are not yet verified; try a voice note.",
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw providerFailure(response.status);
      }
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
      let models: Record<string, unknown>[];
      try {
        models = providerModels(body, settings.provider);
      } catch {
        return {
          level: "fail",
          status: "invalid",
          detail:
            settings.provider === "deepgram"
              ? "Deepgram did not return a valid speech-to-text model list. Try again later."
              : "The base URL did not return an OpenAI-compatible model list. Check its API path (usually /v1).",
        };
      }
      if (
        !models.some(
          (m) =>
            m.id === settings.model ||
            (settings.provider === "deepgram" &&
              (m.name === settings.model || matchesDeepgramModel(m, settings.model)))
        )
      )
        return {
          level: "warn",
          status: "unverified",
          detail: `Server is reachable; ${settings.model} is not listed. Some servers load models on demand. Try a voice note to verify it.`,
        };
      return {
        level: "pass",
        status: "ready",
        detail: `${settings.model} is listed and reachable from the OpenTeam server. No audio was sent.`,
      };
    } catch (error) {
      return {
        level: "fail",
        status: "unavailable",
        detail:
          error instanceof ApiError
            ? error.message
            : "The transcription provider could not be reached or returned an invalid response. Check the base URL, network, and service.",
      };
    }
  }

  /** Dictation: the recording is the request body and the transcript is the response. */
  async transcribe(request: Request): Promise<TranscriptionResult> {
    const settings = await this.store.credentials();
    if (this.active >= PROVIDER_SLOTS || this.waiting.length)
      throw new ApiError(
        429,
        "transcription_busy",
        "Two voice notes are already processing. Try again shortly."
      );
    const mimeType = (request.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (!AUDIO_FORMATS[mimeType])
      throw new ApiError(
        415,
        "unsupported_audio",
        "Use a WAV, WebM, M4A, MP3, MP4, OGG, or FLAC recording."
      );
    this.active++;
    try {
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(this.timeoutMs),
      ]);
      const text = await this.guard(async () => {
        const bytes = await boundedBytes(request, MAX_VOICE_NOTE_BYTES, signal);
        const transcript = await this.request(settings, bytes, mimeType, signal);
        request.signal.throwIfAborted();
        return transcript;
      }, request.signal);
      return { text };
    } finally {
      this.release();
    }
  }

  /**
   * Transcribes a voice note already stored as an asset. Calls for the same asset and
   * settings share one provider request, and a finished transcript is kept for a while, so a
   * message retried after a dropped connection does not transcribe it again. `signal` only
   * stops this caller waiting; the shared request carries on for the next one.
   */
  async transcribeStored(
    assetId: string,
    read: () => Promise<Uint8Array>,
    signal?: AbortSignal
  ): Promise<string> {
    const settings = await this.store.credentials();
    const key = [assetId, settings.provider, settings.baseUrl, settings.model, settings.language].join("\n");
    let entry = this.stored.get(key);
    if (!entry) {
      const created: { promise: Promise<string>; settledAt?: number } = {
        promise: this.transcribeOnce(settings, read),
      };
      entry = created;
      this.stored.set(key, created);
      created.promise.then(
        () => {
          created.settledAt = Date.now();
          this.trimStored();
        },
        () => {
          if (this.stored.get(key) === created) this.stored.delete(key);
        }
      );
    } else if (entry.settledAt !== undefined && Date.now() - entry.settledAt > VOICE_NOTE_CACHE_MS) {
      this.stored.delete(key);
      return this.transcribeStored(assetId, read, signal);
    }
    if (!signal) return entry.promise;
    signal.throwIfAborted();
    const { promise, reject } = Promise.withResolvers<never>();
    const abort = () =>
      reject(new ApiError(499, "transcription_cancelled", "Voice note cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([entry.promise, promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Starts transcribing a just-uploaded voice note; failures surface when it is sent. */
  prefetchStored(assetId: string, read: () => Promise<Uint8Array>): void {
    void this.store
      .status()
      .then((status) =>
        status === "configured" ? this.transcribeStored(assetId, read) : undefined
      )
      .catch(() => undefined);
  }

  private async transcribeOnce(
    settings: Awaited<ReturnType<TranscriptionStore["credentials"]>>,
    read: () => Promise<Uint8Array>
  ): Promise<string> {
    const bytes = await read().catch((error) => {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        404,
        "voice_note_missing",
        "This voice note's recording is no longer on the server. Record it again."
      );
    });
    if (bytes.length > MAX_VOICE_NOTE_BYTES) throw voiceNoteTooLarge();
    const mimeType = sniffAudioFormat(bytes);
    if (!mimeType)
      throw new ApiError(
        415,
        "unsupported_audio",
        "Use a WAV, WebM, M4A, MP3, MP4, OGG, or FLAC recording."
      );
    // Waiting for a provider slot counts against the same limit, so the server answers within
    // what clients wait for (VOICE_NOTE_SUBMIT_TIMEOUT_MS).
    const deadline = AbortSignal.timeout(this.timeoutMs);
    await this.guard(() => this.acquire(deadline));
    try {
      return await this.guard(() => this.request(settings, bytes, mimeType, deadline));
    } finally {
      this.release();
    }
  }

  private trimStored() {
    const now = Date.now();
    for (const [key, entry] of this.stored) {
      if (entry.settledAt !== undefined && now - entry.settledAt > VOICE_NOTE_CACHE_MS)
        this.stored.delete(key);
    }
    // Map order is insertion order: the oldest settled transcripts go first.
    for (const [key, entry] of this.stored) {
      if (this.stored.size <= VOICE_NOTE_CACHE_ENTRIES) break;
      if (entry.settledAt !== undefined) this.stored.delete(key);
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.active < PROVIDER_SLOTS && !this.waiting.length) {
      this.active++;
      return Promise.resolve();
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const granted = () => {
      signal.removeEventListener("abort", expired);
      resolve();
    };
    const expired = () => {
      const index = this.waiting.indexOf(granted);
      if (index >= 0) this.waiting.splice(index, 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", expired, { once: true });
    this.waiting.push(granted);
    return promise;
  }

  private release() {
    const next = this.waiting.shift();
    // The slot passes straight to the next voice note in line.
    if (next) next();
    else this.active--;
  }

  /** Maps anything that is not already an API error to what the client is told. */
  private async guard<T>(work: () => Promise<T>, cancelled?: AbortSignal): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (cancelled?.aborted)
        throw new ApiError(499, "transcription_cancelled", "Voice note cancelled.");
      if (error instanceof Error && error.name === "TimeoutError")
        throw new ApiError(
          504,
          "transcription_timeout",
          "Transcription took too long. Try a shorter recording or check the provider."
        );
      throw new ApiError(
        502,
        "transcription_unavailable",
        "Transcription failed. Check the provider connection in Voice notes settings and try again."
      );
    }
  }

  /** One provider request for `bytes`, returning the trimmed, non-empty transcript. */
  private async request(
    settings: Awaited<ReturnType<TranscriptionStore["credentials"]>>,
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal
  ): Promise<string> {
    if (bytes.length < 44)
      throw new ApiError(
        400,
        "empty_audio",
        "The recording is empty or too short. Try speaking for longer."
      );
    const extension = AUDIO_FORMATS[mimeType] ?? "m4a";
    let url = `${settings.baseUrl}/audio/transcriptions`;
    let body: BodyInit;
    const headers = new Headers(providerHeaders(settings));
    if (settings.provider === "deepgram") {
      const endpoint = new URL(`${settings.baseUrl}/listen`);
      endpoint.searchParams.set("model", settings.model);
      endpoint.searchParams.set("smart_format", "true");
      if (settings.language) endpoint.searchParams.set("language", settings.language);
      else endpoint.searchParams.set("detect_language", "true");
      url = endpoint.toString();
      body = new Blob([bytes as BlobPart], { type: mimeType });
      headers.set("content-type", mimeType);
    } else {
      const form = new FormData();
      form.append(
        "file",
        new Blob([bytes as BlobPart], { type: mimeType }),
        `voice-note.${extension}`
      );
      form.append("model", settings.model);
      const gptTranscribe =
        settings.provider === "openai" && /^gpt-transcribe(?:-|$)/.test(settings.model);
      // GPT Transcribe returns JSON by default and accepts plural language hints.
      if (!gptTranscribe) form.append("response_format", "json");
      if (settings.language)
        form.append(gptTranscribe ? "languages[]" : "language", settings.language);
      body = form;
    }
    const response = await this.fetchImpl(url, {
      method: "POST",
      body,
      headers,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw providerFailure(response.status);
    }
    const result = JSON.parse(
      new TextDecoder().decode(await boundedBytes(response, 1024 * 1024, signal))
    );
    const transcript =
      settings.provider === "deepgram"
        ? result?.results?.channels?.[0]?.alternatives?.[0]?.transcript
        : result?.text;
    if (typeof transcript !== "string" || transcript.length > 100_000)
      throw new ApiError(
        502,
        "invalid_transcription_response",
        "The transcription provider returned an invalid transcript."
      );
    const text = transcript.trim();
    if (!text)
      throw new ApiError(422, "no_speech", "No speech was detected. Try recording again.");
    return text;
  }
}

const voiceNoteTooLarge = () =>
  new ApiError(413, "audio_too_large", "Voice notes must be 25 MB or smaller.");

/** Reads a stored voice note, refusing one too large to transcribe before buffering it. */
export const readStoredVoiceNote = async (path: string): Promise<Uint8Array> => {
  if ((await stat(path)).size > MAX_VOICE_NOTE_BYTES) throw voiceNoteTooLarge();
  return readFile(path);
};
