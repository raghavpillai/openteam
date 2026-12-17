import type { BotView } from "@openteam/contracts";
import {
  DEFAULT_LIVE_CONFIG,
  isLiveSpeed,
  isLiveVoice,
  LIVE_GREETING,
  LiveChatFeed,
  liveCallNotes,
  LiveSession,
  type LiveTranscriptLine,
  postWhenIdle,
  searchChat,
} from "@openteam/live";
import { api } from "../../client/openteam-api";
import { microphoneErrorMessage, openMicrophone } from "../microphone";
import { LiveAudio } from "./audio";

export type LiveCallStatus = "idle" | "connecting" | "live" | "error";

export type LiveCallState = {
  status: LiveCallStatus;
  botId: string | null;
  botName: string | null;
  startedAt: number | null;
  muted: boolean;
  /** The assistant is talking (drives the call bar's voice indicator). */
  speaking: boolean;
  /** What's been said so far, for the call bar's transcript. */
  transcript: LiveTranscriptLine[];
  error: string | null;
};

const IDLE: LiveCallState = {
  status: "idle",
  botId: null,
  botName: null,
  startedAt: null,
  muted: false,
  speaking: false,
  transcript: [],
  error: null,
};

const POLL_MS = 400;

let state = IDLE;
const listeners = new Set<() => void>();
const set = (next: Partial<LiveCallState>) => {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
};

export const liveCallState = () => state;
export const subscribeLiveCall = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

type Call = {
  id: number;
  abort: AbortController;
  bot: Pick<BotView, "id" | "name" | "dmChannelId" | "conversationId">;
  socket?: WebSocket;
  session?: LiveSession;
  audio?: LiveAudio;
  poll?: ReturnType<typeof setInterval>;
  speakingTimer?: ReturnType<typeof setInterval>;
};

let call: Call | null = null;
let nextId = 0;

// A session minted when the pointer reaches the call button, so the click only has to open the socket. Client secrets
// live two minutes; one older than a minute is minted again.
const PREFETCH_TTL_MS = 60_000;
let prefetched: {
  botId: string;
  voice: string;
  at: number;
  session: ReturnType<typeof mintSession>;
} | null = null;

const VOICE_KEY = "openteam.live.voice";
const ENDED_KEY = (botId: string) => `openteam.live.ended.${botId}`;

/** When this device's last call with the bot ended, so the next call can lead with what landed since. */
const lastCallEndedAt = (botId: string): number | undefined => {
  try {
    const value = Number(localStorage.getItem(ENDED_KEY(botId)));
    return value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

/** The voice Live calls use on this device. */
export function liveVoice(): string {
  try {
    const saved = localStorage.getItem(VOICE_KEY);
    if (isLiveVoice(saved)) return saved;
  } catch {}
  return DEFAULT_LIVE_CONFIG.voice;
}

const SPEED_KEY = "openteam.live.speed";

/** How fast the voice talks on this device (1 is normal). */
export function liveSpeed(): number {
  try {
    const saved = Number(localStorage.getItem(SPEED_KEY));
    if (isLiveSpeed(saved)) return saved;
  } catch {}
  return 1;
}

export function setLiveSpeed(speed: number) {
  if (!isLiveSpeed(speed)) return;
  try {
    localStorage.setItem(SPEED_KEY, String(speed));
  } catch {}
  prefetched = null;
}

export function setLiveVoice(voice: string) {
  if (!isLiveVoice(voice)) return;
  try {
    localStorage.setItem(VOICE_KEY, voice);
  } catch {}
  // A warmed-up call has its voice fixed in it.
  prefetched = null;
}

const mintSession = (botId: string, signal?: AbortSignal) =>
  api.startLiveSession(
    botId,
    {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      voice: liveVoice(),
      speed: liveSpeed(),
      lastCallEndedAt: lastCallEndedAt(botId),
    },
    signal
  );

/** Warm up a call with this bot (hover or focus on the call button). */
export function prefetchLiveCall(botId: string) {
  const voice = liveVoice();
  if (
    call ||
    (prefetched?.botId === botId &&
      prefetched.voice === voice &&
      Date.now() - prefetched.at < PREFETCH_TTL_MS)
  )
    return;
  const session = mintSession(botId);
  session.catch(() => {
    if (prefetched?.session === session) prefetched = null;
  });
  prefetched = { botId, voice, at: Date.now(), session };
}

const takeSession = (botId: string, signal: AbortSignal) => {
  const warm = prefetched;
  prefetched = null;
  if (warm?.botId === botId && warm.voice === liveVoice() && Date.now() - warm.at < PREFETCH_TTL_MS)
    return warm.session.catch(() => mintSession(botId, signal));
  return mintSession(botId, signal);
};

const sequenceAfter = (a: string, b: string) => {
  try {
    return BigInt(a) > BigInt(b);
  } catch {
    return a > b;
  }
};

const teardown = (current: Call) => {
  current.abort.abort();
  if (current.poll) clearInterval(current.poll);
  if (current.speakingTimer) clearInterval(current.speakingTimer);
  if (current.session) {
    // The call ends once what it handed off has been posted: anything the bot posts after that is news next call.
    void current.session.close().finally(() => {
      try {
        localStorage.setItem(ENDED_KEY(current.bot.id), String(Date.now()));
      } catch {}
    });
    recordCall(current.session, current.bot);
  }
  void current.audio?.close();
};

// What was only said on the call (preferences, plans, answers) would be gone when the call ends, so the transcript
// goes into the chat as notes for the record. It waits for the bot to be idle: a new message would interrupt work the
// call started, and notes posted late are better than a cancelled task.
const NOTES_TIMEOUT_MS = 5 * 60_000;
const recordCall = (session: LiveSession, bot: Call["bot"]) => {
  const notes = liveCallNotes(session.transcript(), bot.name);
  if (!notes) return;
  void postWhenIdle({
    busy: async () =>
      (await api.channelState(bot.dmChannelId)).runs.some(
        (run) => run.status === "queued" || run.status === "running"
      ),
    post: async () => {
      await api.sendMessage(bot.conversationId, notes, [], undefined, {
        clientId: crypto.randomUUID(),
      });
    },
    timeoutMs: NOTES_TIMEOUT_MS,
  }).catch((error) => console.warn("[live] call notes", error));
};

/** Hang up the current call, if any. */
export function endLiveCall(error: string | null = null) {
  const current = call;
  call = null;
  if (current) teardown(current);
  state = error
    ? { ...IDLE, status: "error", botId: state.botId, botName: state.botName, error }
    : IDLE;
  listeners.forEach((listener) => listener());
}

export function dismissLiveCallError() {
  if (state.status === "error") endLiveCall();
}

export function setLiveCallMuted(muted: boolean) {
  if (call?.audio) call.audio.muted = muted;
  set({ muted });
}

/**
 * Start a Live call with a bot: the server mints a short-lived realtime secret with the bot's identity and recent
 * chat; the voice talks to OpenAI directly; anything that needs doing is posted into the bot's chat for its agent,
 * and what the agent posts back is spoken at the next quiet moment.
 */
export async function startLiveCall(
  bot: Pick<BotView, "id" | "name" | "dmChannelId" | "conversationId">
) {
  if (call) endLiveCall();
  const current: Call = { id: ++nextId, abort: new AbortController(), bot };
  call = current;
  state = { ...IDLE, status: "connecting", botId: bot.id, botName: bot.name };
  listeners.forEach((listener) => listener());
  const alive = () => call?.id === current.id;
  try {
    const [{ stream }, minted, recent] = await Promise.all([
      openMicrophone({ signal: current.abort.signal }).catch((error) => {
        throw new Error(microphoneErrorMessage(error));
      }),
      takeSession(bot.id, current.abort.signal),
      api.channelHistory(bot.dmChannelId, { limit: 20, signal: current.abort.signal }),
    ]);
    if (!alive()) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    // Only messages that land after the call starts are news to the voice; the rest is in its instructions.
    let seen = recent.messages.reduce(
      (latest, m) => (sequenceAfter(m.sequence, latest) ? m.sequence : latest),
      "0"
    );
    const sentByCall = new Set<string>();
    const feed = new LiveChatFeed((m) => !!m.clientId && sentByCall.has(m.clientId));

    const socket = new WebSocket(
      `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(minted.model)}`,
      ["realtime", `openai-insecure-api-key.${minted.clientSecret}`]
    );
    current.socket = socket;
    const audio = new LiveAudio(stream, (chunk) => current.session?.appendAudio(chunk));
    current.audio = audio;
    const session = new LiveSession(
      socket,
      {
        delegate: async (request) => {
          const clientId = crypto.randomUUID();
          sentByCall.add(clientId);
          await api.sendMessage(minted.conversationId, request, [], undefined, { clientId });
        },
        search: (query) =>
          searchChat(query, {
            channelId: bot.dmChannelId,
            botName: bot.name,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            deps: {
              search: async (q) => (await api.search(q, "messages", current.abort.signal)).results,
              message: async (id) => {
                const context = await api.messageContext(id, { before: 0, after: 0 }, current.abort.signal);
                return context.messages.find((m) => m.id === context.targetMessageId) ?? null;
              },
              recent: async () =>
                (await api.channelHistory(bot.dmChannelId, { limit: 300, signal: current.abort.signal }))
                  .messages,
            },
          }),
        heard: (lines) => {
          if (alive()) set({ transcript: lines });
        },
        playAudio: (base64, itemId) => audio.play(base64, itemId),
        stopAudio: () => audio.stop(),
        playedMs: (itemId) => audio.playedMs(itemId),
        // "Talk faster" on the call sticks, like picking it in settings.
        speed: (value) => setLiveSpeed(value),
        ended: () => {
          if (alive()) endLiveCall();
        },
        error: (message) => console.warn("[live]", message),
      },
      { greeting: LIVE_GREETING, speed: liveSpeed() }
    );
    current.session = session;
    socket.addEventListener("close", () => {
      if (alive()) endLiveCall(state.status === "live" ? null : "The call couldn't connect.");
    });
    // The audio graph comes up while the socket handshakes; audio sent before it opens is dropped.
    await Promise.all([session.opened, audio.start()]);
    if (!alive()) return;
    set({ status: "live", startedAt: Date.now() });

    current.speakingTimer = setInterval(() => {
      if (alive() && state.speaking !== audio.speaking) set({ speaking: audio.speaking });
    }, 150);

    let polling = false;
    current.poll = setInterval(async () => {
      if (polling || !alive()) return;
      polling = true;
      try {
        const page = await api.channelHistory(bot.dmChannelId, {
          limit: 20,
          signal: current.abort.signal,
        });
        const fresh = page.messages
          .filter((m) => sequenceAfter(m.sequence, seen))
          .sort((a, b) => (sequenceAfter(a.sequence, b.sequence) ? 1 : -1));
        for (const m of fresh) {
          seen = m.sequence;
          const item = feed.next(m);
          if (item?.speak) session.deliver(item.text);
          else if (item) session.note(item.text);
        }
      } catch {
        // A missed poll is picked up by the next one.
      } finally {
        polling = false;
      }
    }, POLL_MS);
  } catch (error) {
    if (!alive()) return;
    const message =
      error instanceof Error && error.name !== "AbortError"
        ? error.message
        : "The call couldn't start.";
    endLiveCall(message);
  }
}
