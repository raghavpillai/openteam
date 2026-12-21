/**
 * The iOS app's Live call engine: the same call controller the desktop runs (@openteam/live/call), in a hidden
 * WKWebView for its WebRTC, echo-cancelled microphone and audio. Native code draws the call and owns everything
 * private: the owner token never enters WebKit, so every server request goes through native ("request" messages,
 * answered with `openteamLive.respond`), restricted there to the few endpoints a call uses.
 *
 * Native → engine: `openteamLive.start(bot)`, `.end()`, `.dismiss()`, `.mute(on)`, `.preferences(p)`, `.respond(…)`.
 * Engine → native (`webkit.messageHandlers.live`): `ready`, `state`, `levels`, `request`, `store`, `speed`, `log`.
 */
import type { LiveProvider } from "../../../packages/live/src/protocol";
import { LIVE_LANGUAGES, LIVE_SPEEDS, liveVoices } from "../../../packages/live/src/config";
import { createLiveCalls, type LiveCallBot, type LiveCallMessage } from "../../../packages/live/src/call";

type Preferences = { voice: Partial<Record<LiveProvider, string>>; speed: number; language: string | null };
type Reply = { ok: boolean; status: number; body: string };

const post = (message: Record<string, unknown>) =>
  (window as any).webkit?.messageHandlers?.live?.postMessage(message);

const pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
let nextRequest = 0;

/** A JSON request to the OpenTeam server, made by native with the owner's token. */
async function request<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const id = ++nextRequest;
  const reply = await new Promise<Reply>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    signal?.addEventListener("abort", () => {
      pending.delete(id);
      reject(new DOMException("Aborted", "AbortError"));
    });
    post({ type: "request", id, method, path, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  });
  let parsed: any = {};
  try {
    parsed = reply.body ? JSON.parse(reply.body) : {};
  } catch {}
  if (!reply.ok) throw new Error(parsed?.error?.message ?? `Request failed (${reply.status})`);
  return parsed as T;
}

const segment = encodeURIComponent;
let preferences: Preferences = { voice: {}, speed: 1, language: null };
/** What the engine keeps between calls (when each bot's last call ended); native persists it. */
const stored = new Map<string, string>();

const calls = createLiveCalls(
  {
    provider: async (signal) =>
      (await request<{ provider: LiveProvider }>("GET", "/api/v0/server-settings/live", undefined, signal)).provider,
    start: (botId, input, signal) => request("POST", `/api/v0/bots/${segment(botId)}/live-session`, input, signal),
    send: async (conversationId, text, clientId) => {
      await request("POST", `/api/v0/conversations/${segment(conversationId)}/messages`, {
        content: text,
        attachments: [],
        clientId,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    },
    history: async (channelId, limit, signal) =>
      (
        await request<{ messages: LiveCallMessage[] }>(
          "GET",
          `/api/v0/channels/${segment(channelId)}/history?limit=${limit}`,
          undefined,
          signal
        )
      ).messages,
    busy: async (channelId) =>
      (
        await request<{ runs: { status: string }[] }>("GET", `/api/v0/channels/${segment(channelId)}/client-state`)
      ).runs.some((run) => run.status === "queued" || run.status === "running"),
    search: async (query, signal) =>
      (
        await request<{ results: any[] }>(
          "GET",
          `/api/v0/search?${new URLSearchParams({ q: query, category: "messages" })}`,
          undefined,
          signal
        )
      ).results,
    message: async (id, signal) => {
      const context = await request<{ messages: (LiveCallMessage & { id: string })[]; targetMessageId: string }>(
        "GET",
        `/api/v0/channel-messages/${segment(id)}/context?before=0&after=0`,
        undefined,
        signal
      );
      return context.messages.find((m) => m.id === context.targetMessageId) ?? null;
    },
    bots: () => request<LiveCallBot[]>("GET", "/api/v0/bots"),
  },
  {
    openMicrophone: (signal) => {
      if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      return navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    },
    microphoneError: (error) =>
      error instanceof Error && (error.name === "NotAllowedError" || error.name === "SecurityError")
        ? "Allow microphone access for OpenTeam in Settings to make calls."
        : "Couldn't start the microphone.",
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        stored.set(key, value);
        post({ type: "store", key, value });
      },
    },
    createPlayer: () => {
      const player = document.createElement("audio");
      player.setAttribute("playsinline", "");
      document.body.appendChild(player);
      return player;
    },
    log: (message, detail) => post({ type: "log", message: `${message} ${detail ? String(detail) : ""}`.trim() }),
  },
  {
    voice: (provider) => preferences.voice[provider],
    speed: () => preferences.speed,
    language: () => preferences.language ?? undefined,
    saveSpeed: (speed) => {
      preferences = { ...preferences, speed };
      post({ type: "speed", value: speed });
    },
  }
);

// How loud each side is, for native's waveform: sent on its own while a call is live, since it changes far faster than
// the state.
const LEVELS_MS = 60;
let meter: ReturnType<typeof setInterval> | undefined;

calls.subscribe(() => {
  const state = calls.state();
  post({ type: "state", state });
  const live = state.status === "live";
  if (live && !meter) meter = setInterval(() => post({ type: "levels", ...calls.levels() }), LEVELS_MS);
  if (!live && meter) {
    clearInterval(meter);
    meter = undefined;
    post({ type: "levels", voice: 0, mic: 0 });
  }
});

(window as any).openteamLive = {
  /** `values`: what native persisted for the engine (see storage). */
  start: (bot: LiveCallBot, values: Record<string, string> = {}) => {
    for (const [key, value] of Object.entries(values)) stored.set(key, value);
    void calls.start(bot);
  },
  end: () => calls.end(),
  dismiss: () => calls.dismiss(),
  mute: (muted: boolean) => calls.setMuted(muted),
  preferences: (next: Preferences) => {
    const before = preferences;
    preferences = next;
    if (next.speed !== before.speed) calls.setSpeed(next.speed);
    if (JSON.stringify(next.voice) !== JSON.stringify(before.voice)) calls.voiceChanged();
  },
  respond: (id: number, reply: Reply) => {
    pending.get(id)?.resolve(reply);
    pending.delete(id);
  },
};

// What native's settings offer, from the same lists the desktop uses.
post({
  type: "ready",
  options: {
    voices: { openai: liveVoices("openai"), gemini: liveVoices("gemini") },
    speeds: LIVE_SPEEDS,
    languages: LIVE_LANGUAGES,
  },
});
