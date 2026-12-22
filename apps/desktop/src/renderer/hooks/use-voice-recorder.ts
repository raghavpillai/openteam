import {
  MAX_VOICE_NOTE_BYTES,
  MAX_VOICE_NOTE_MS,
  MIN_VOICE_NOTE_MS,
} from "@openteam/contracts/transcription";
import type { TranscriptionResult } from "@openteam/contracts/transcription";
import { useEffect, useRef, useState } from "react";
import {
  MICROPHONE_DISCONNECTED,
  MICROPHONE_FALLBACK,
  microphoneErrorMessage,
  openMicrophone,
} from "../lib/microphone";

export type Transcriber = (audio: Blob, signal: AbortSignal) => Promise<Pick<TranscriptionResult, "text">>;
/** Takes a finished recording to send as a voice note; the server transcribes it. */
export type RecordingHandler = (audio: Blob, durationMs: number) => void;

export interface VoiceRecordingOptions {
  /**
   * Where a recording goes when it reaches MAX_VOICE_NOTE_MS and stops itself: the handler
   * its own Send would have used, read at that moment. Null (or no option) transcribes it
   * into the draft, as dictation does.
   */
  atLimit?: () => RecordingHandler | null;
}

/**
 * Speech needs far less than MediaRecorder's default; at this rate Opus stays clear for
 * transcription and a minute of audio is about 240 KB to upload.
 */
export const VOICE_NOTE_BITS_PER_SECOND = 32_000;

/**
 * Records from the chosen microphone and turns the recording into text. The caller supplies
 * the transcriber: the chat composer calls the API directly, and the screenbot overlay (which
 * holds no account token) asks the signed-in main window to.
 */
export function useVoiceRecorder(
  configured: boolean,
  onTranscript: (text: string) => void,
  transcribe: Transcriber
) {
  const [state, setState] = useState<"idle" | "requesting" | "recording" | "processing" | "error">(
    "idle"
  );
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const callback = useRef(onTranscript);
  const transcriber = useRef(transcribe);
  transcriber.current = transcribe;
  const pendingAudio = useRef<Blob | null>(null);
  const handOff = useRef<RecordingHandler | null>(null);
  const limitHandOff = useRef<VoiceRecordingOptions["atLimit"]>(undefined);
  const starting = useRef(false);
  const detachTracks = useRef<(() => void) | null>(null);
  callback.current = onTranscript;
  const cleanup = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    detachTracks.current?.();
    detachTracks.current = null;
    if (recorder.current?.state === "recording") recorder.current.stop();
    recorder.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };
  const cancel = () => {
    generation.current++;
    starting.current = false;
    handOff.current = null;
    limitHandOff.current = undefined;
    controller.current?.abort();
    cleanup();
    pendingAudio.current = null;
    setState("idle");
    setError(null);
    setNotice(null);
    setElapsedMs(0);
  };
  useEffect(
    () => () => {
      generation.current++;
      controller.current?.abort();
      cleanup();
      pendingAudio.current = null;
    },
    []
  );
  useEffect(() => {
    if (!configured) cancel();
  }, [configured]);
  const processAudio = async (audio: Blob, session: number) => {
    pendingAudio.current = audio;
    setState("processing");
    setError(null);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const result = await transcriber.current(audio, abort.signal);
      if (session !== generation.current) return;
      pendingAudio.current = null;
      setState("idle");
      callback.current(result.text);
    } catch (cause) {
      if (session !== generation.current) return;
      setState("error");
      setError(cause instanceof Error ? cause.message : "Transcription failed. Try again.");
    }
  };
  const available =
    configured &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const start = async ({ atLimit }: VoiceRecordingOptions = {}) => {
    if (!available || starting.current || ["requesting", "recording", "processing"].includes(state))
      return;
    starting.current = true;
    const session = ++generation.current;
    pendingAudio.current = null;
    handOff.current = null;
    limitHandOff.current = atLimit;
    setError(null);
    setElapsedMs(0);
    setNotice(null);
    setState("requesting");
    const permissionRequest = new AbortController();
    controller.current = permissionRequest;
    try {
      const { stream: media, usedFallback } = await openMicrophone({
        signal: permissionRequest.signal,
      });
      if (session !== generation.current) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      setNotice(usedFallback ? MICROPHONE_FALLBACK : null);
      const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) =>
        MediaRecorder.isTypeSupported(type)
      );
      const recording = new MediaRecorder(media, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: VOICE_NOTE_BITS_PER_SECOND,
      });
      recorder.current = recording;
      const chunks: Blob[] = [];
      let size = 0;
      let failure: string | null = null;
      const disconnected = () => {
        if (session !== generation.current) return;
        failure = MICROPHONE_DISCONNECTED;
        if (recording.state === "recording") recording.stop();
      };
      const tracks = media.getTracks();
      tracks.forEach((track) => track.addEventListener("ended", disconnected));
      detachTracks.current = () =>
        tracks.forEach((track) => track.removeEventListener("ended", disconnected));
      let stoppedAt = 0;
      const startedAt = Date.now();
      recording.ondataavailable = (event) => {
        size += event.data.size;
        if (size <= MAX_VOICE_NOTE_BYTES) chunks.push(event.data);
        else {
          failure = "The recording is too large. Try a shorter voice note.";
          if (recording.state === "recording") recording.stop();
        }
      };
      recording.onerror = () => {
        if (session !== generation.current) return;
        failure = "Microphone recording failed. Try again.";
        cleanup();
        starting.current = false;
        setState("error");
        setError(failure);
      };
      recording.onstop = () => {
        if (session !== generation.current) return;
        cleanup();
        starting.current = false;
        const duration = (stoppedAt || Date.now()) - startedAt;
        const deliver = handOff.current;
        handOff.current = null;
        limitHandOff.current = undefined;
        if (failure || duration < MIN_VOICE_NOTE_MS) {
          setState("error");
          setError(failure ?? "Voice note was too short. Try speaking for longer.");
          return;
        }
        const audio = new Blob(chunks, { type: recording.mimeType || mimeType || "audio/webm" });
        if (deliver) {
          setState("idle");
          setElapsedMs(0);
          deliver(audio, Math.min(duration, MAX_VOICE_NOTE_MS));
          return;
        }
        void processAudio(audio, session);
      };
      recording.start(1000);
      starting.current = false;
      setState("recording");
      timer.current = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        setElapsedMs(Math.min(elapsed, MAX_VOICE_NOTE_MS));
        if (elapsed >= MAX_VOICE_NOTE_MS && recording.state === "recording") {
          stoppedAt = Date.now();
          // End it the way its own Send would have: a voice-note recording goes out as one.
          handOff.current ??= limitHandOff.current?.() ?? null;
          setState("processing");
          recording.stop();
        }
      }, 200);
    } catch (cause) {
      if (session !== generation.current) return;
      starting.current = false;
      cleanup();
      setState("error");
      setError(microphoneErrorMessage(cause));
    }
  };
  return {
    state,
    stream: state === "recording" ? stream.current : null,
    elapsedMs,
    error,
    notice,
    available,
    active: state === "requesting" || state === "recording" || state === "processing",
    canRetry: state === "error" && Boolean(pendingAudio.current),
    start: (options?: VoiceRecordingOptions) => void start(options),
    stop: () => {
      if (state === "requesting") {
        cancel();
        return;
      }
      if (recorder.current?.state === "recording") {
        setState("processing");
        recorder.current.stop();
      }
    },
    /**
     * Stops recording and hands the recording to `deliver` instead of transcribing it here.
     * Returns false when nothing was recording.
     */
    finish: (deliver: RecordingHandler): boolean => {
      if (recorder.current?.state !== "recording") return false;
      handOff.current = deliver;
      setState("processing");
      recorder.current.stop();
      return true;
    },
    cancel,
    /** Ends it with a message instead of a recording (say, released before the mic was live). */
    fail: (message: string) => {
      cancel();
      setState("error");
      setError(message);
    },
    /** Shows `message` with Retry, which transcribes `audio` into the draft as dictation would. */
    hold: (audio: Blob, message: string) => {
      cancel();
      pendingAudio.current = audio;
      setState("error");
      setError(message);
    },
    retry: () => {
      if (pendingAudio.current && state === "error")
        void processAudio(pendingAudio.current, generation.current);
    },
  };
}
