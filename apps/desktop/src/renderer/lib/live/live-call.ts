import type { BotView } from "@openteam/contracts";
import { useEffect, useState } from "react";
import { isLiveLanguage, isLiveSpeed, isLiveVoice, liveConfig, type LiveProvider } from "@openteam/live";
import { createLiveCalls, type LiveCallBot } from "@openteam/live/call";
import { api } from "../../client/openteam-api";
import { microphoneErrorMessage, openMicrophone } from "../microphone";

export type { LiveCallState, LiveCallStatus, LiveCallWork } from "@openteam/live/call";

const VOICE_KEY = (provider: LiveProvider) => (provider === "openai" ? "openteam.live.voice" : `openteam.live.voice.${provider}`);
const SPEED_KEY = "openteam.live.speed";
const LANGUAGE_KEY = "openteam.live.language";

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
};

/** The voice Live calls on `provider` use on this device. */
export function liveVoice(provider: LiveProvider = "openai"): string {
  const saved = read(VOICE_KEY(provider));
  return isLiveVoice(saved, provider) ? saved : liveConfig(provider).voice;
}

/** Picks the voice for `provider`; a call in progress switches to it right away. */
export function setLiveVoice(voice: string, provider: LiveProvider = "openai") {
  if (!isLiveVoice(voice, provider)) return;
  write(VOICE_KEY(provider), voice);
  calls.voiceChanged();
}

/** The pace Live calls keep on this device (1 is normal). */
export function liveSpeed(): number {
  const saved = Number(read(SPEED_KEY));
  return isLiveSpeed(saved) ? saved : 1;
}

export function setLiveSpeed(speed: number) {
  if (!isLiveSpeed(speed)) return;
  write(SPEED_KEY, String(speed));
  // Picked in settings during a call: the voice changes pace now, not from the next call.
  calls.setSpeed(speed);
}

/** The language Live calls use on this device; empty follows the caller. */
export function liveLanguage(): string {
  const saved = read(LANGUAGE_KEY);
  return isLiveLanguage(saved) ? saved : "";
}

export function setLiveLanguage(language: string) {
  write(LANGUAGE_KEY, isLiveLanguage(language) ? language : null);
}

const calls = createLiveCalls(
  {
    provider: async (signal) => (await api.liveSettings(signal)).provider,
    start: (botId, input, signal) => api.startLiveSession(botId, input, signal),
    send: async (conversationId, text, clientId) => {
      await api.sendMessage(conversationId, text, [], undefined, { clientId });
    },
    history: async (channelId, limit, signal) => (await api.channelHistory(channelId, { limit, signal })).messages,
    busy: async (channelId) =>
      (await api.channelState(channelId)).runs.some((run) => run.status === "queued" || run.status === "running"),
    search: async (query, signal) => (await api.search(query, "messages", signal)).results,
    message: async (id, signal) => {
      const context = await api.messageContext(id, { before: 0, after: 0 }, signal);
      return context.messages.find((m) => m.id === context.targetMessageId) ?? null;
    },
    bots: async () => (await api.bots()) as LiveCallBot[],
  },
  {
    openMicrophone: async (signal) => (await openMicrophone({ signal })).stream,
    microphoneError: microphoneErrorMessage,
    storage: localStorage,
    log: (message, detail) => console.warn("[live]", message, detail ?? ""),
  },
  {
    voice: (provider) => liveVoice(provider),
    speed: liveSpeed,
    language: () => liveLanguage() || undefined,
    saveSpeed: (speed) => write(SPEED_KEY, String(speed)),
  }
);

export const liveCallState = calls.state;
/** How loud the bot's voice and the caller's mic are right now, for the call's waveform. */
export const liveCallLevels = calls.levels;
export const subscribeLiveCall = calls.subscribe;

/** Start a Live call with a bot (ending any other call first). */
export const startLiveCall = (bot: Pick<BotView, "id" | "name" | "dmChannelId" | "conversationId">) =>
  calls.start(bot);

/** Hang up the current call, if any. */
export const endLiveCall = (error: string | null = null) => calls.end(error);
export const dismissLiveCallError = () => calls.dismiss();
export const setLiveCallMuted = (muted: boolean) => calls.setMuted(muted);

const SETTINGS_CHANGED = "openteam:live-settings";
/** The Live calls settings were saved: places that show whether calls can be made look again. */
export const liveSettingsChanged = () => window.dispatchEvent(new Event(SETTINGS_CHANGED));

/**
 * Whether calls can be made: the voice they run on has its key (OpenAI calls use the Voice notes key, Gemini its own).
 * `voiceNotes` is the Voice notes status from the snapshot: the answer until the server's own arrives, and the cue to
 * ask again when that key changes.
 */
export function useLiveCallAvailable(voiceNotes: string): boolean {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void api.liveSettings(controller.signal).then(
        (settings) => setAvailable(settings.provider === "gemini" ? settings.hasGeminiKey : settings.openaiReady),
        () => {}
      );
    load();
    window.addEventListener(SETTINGS_CHANGED, load);
    return () => {
      controller.abort();
      window.removeEventListener(SETTINGS_CHANGED, load);
    };
  }, [voiceNotes]);
  return available ?? voiceNotes === "configured";
}
