import type { BotView } from "@openteam/contracts";
import { useEffect, useState } from "react";
import type { LiveCallBot, LiveCallLevels, createLiveCalls } from "@openteam/live/call";
import { IDLE_LIVE_CALL, type LiveCallState } from "@openteam/live/call-state";
import { isLiveLanguage, isLiveSpeed, isLiveVoice, liveConfig } from "@openteam/live/config";
import type { LiveProvider } from "@openteam/live/protocol";
import { getAuthSnapshot, subscribeAuthSnapshot } from "../../client/auth";
import { ClientError, request } from "../../client/http";
import { api } from "../../client/openteam-api";
import { microphoneErrorMessage, openMicrophone } from "../microphone";

export type { LiveCallState, LiveCallStatus, LiveCallWork } from "@openteam/live/call-state";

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
  calls?.voiceChanged();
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
  calls?.setSpeed(speed);
}

/** The language Live calls use on this device; empty follows the caller. */
export function liveLanguage(): string {
  const saved = read(LANGUAGE_KEY);
  return isLiveLanguage(saved) ? saved : "";
}

export function setLiveLanguage(language: string) {
  write(LANGUAGE_KEY, isLiveLanguage(language) ? language : null);
}

/**
 * What a call says when the server can't be reached: the request never got there (no network, the server down), which
 * the browser only reports in its own terms ("Failed to fetch").
 */
const reached = <T>(asked: Promise<T>): Promise<T> =>
  asked.catch((error) => {
    if (error instanceof ClientError && error.code === "offline") throw new ClientError("Couldn't reach OpenTeam.", "offline");
    throw error;
  });

type LiveCalls = ReturnType<typeof createLiveCalls>;

/**
 * The call engine, once a call has been asked for. It is the larger part of the call's code and nothing needs it until
 * then, so the app starts without it: until it's here there is no call, and nothing to mute, end or measure.
 */
let calls: LiveCalls | null = null;
let loading: Promise<LiveCalls> | null = null;
const listeners = new Set<() => void>();

/** Fetches the engine (once). The call button asks ahead, on the pointer reaching it, so a click doesn't wait. */
export function loadLiveCalls(): Promise<LiveCalls> {
  loading ??= import("@openteam/live/call").then(
    ({ createLiveCalls: create }) => {
      const made = create(
        {
          provider: async (signal) => (await reached(api.liveSettings(signal))).provider,
          start: (botId, input, signal) => reached(api.startLiveSession(botId, input, signal)),
          send: async (conversationId, text, clientId) => {
            await reached(api.sendMessage(conversationId, text, [], undefined, { clientId }));
          },
          history: async (channelId, limit, signal) => (await reached(api.channelHistory(channelId, { limit, signal }))).messages,
          busy: async (channelId) =>
            (await api.channelState(channelId)).runs.some((run) => run.status === "queued" || run.status === "running"),
          search: async (query, signal) => (await api.search(query, "messages", signal)).results,
          message: async (id, signal) => {
            const context = await api.messageContext(id, { before: 0, after: 0 }, signal);
            return context.messages.find((m) => m.id === context.targetMessageId) ?? null;
          },
          // Asked for with the call's signal, so it's called off with the call: a list still out when the next call starts
          // would have that call wait behind it.
          bots: (signal?: AbortSignal) => request<LiveCallBot[]>("/api/v0/bots", { signal }),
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
      // Everything already watching the call (the bar, the sidebar, the pill) watches this engine from here on.
      made.subscribe(() => listeners.forEach((listener) => listener()));
      calls = made;
      return made;
    },
    (error) => {
      // A failed fetch isn't the answer for good: the next call asks again.
      loading = null;
      throw error;
    }
  );
  return loading;
}

// A call is the signed-in account's. Signing out (or the server ending the session) takes the app off screen, and
// with it every way to hang up: so the call ends here, not left with the microphone open.
subscribeAuthSnapshot(() => {
  if (!calls || getAuthSnapshot().status !== "signed-out") return;
  const status = calls.state().status;
  if (status === "error") calls.dismiss();
  else if (status !== "idle") calls.end();
});

export const liveCallState = (): LiveCallState => calls?.state() ?? IDLE_LIVE_CALL;
const SILENT: LiveCallLevels = { voice: 0, mic: 0 };
/** How loud the bot's voice and the caller's mic are right now, for the call's waveform. */
export const liveCallLevels = (): LiveCallLevels => calls?.levels() ?? SILENT;
export const subscribeLiveCall = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Start a Live call with a bot (ending any other call first). */
export const startLiveCall = async (bot: Pick<BotView, "id" | "name" | "dmChannelId" | "conversationId">) => {
  try {
    await (await loadLiveCalls()).start(bot);
  } catch (error) {
    console.warn("[live]", "the call could not start", error);
  }
};

/** Hang up the current call, if any. */
export const endLiveCall = (error: string | null = null) => calls?.end(error);
export const dismissLiveCallError = () => calls?.dismiss();
export const setLiveCallMuted = (muted: boolean) => calls?.setMuted(muted);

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
