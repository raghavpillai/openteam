import type { BotView } from "@openteam/contracts";
import {
  DEFAULT_LIVE_CONFIG,
  isLiveSpeed,
  isLiveVoice,
  LIVE_GREETING,
  LiveChatFeed,
  liveCallNotes,
  liveProtocol,
  LiveSession,
  type LiveSocket,
  type LiveTranscriptLine,
  postWhenIdle,
} from "@openteam/live";
import { api } from "../../client/openteam-api";
import { microphoneErrorMessage, openMicrophone } from "../microphone";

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
/** How long the WebRTC offer waits for ICE candidates before going out with what it has. */
const ICE_GATHER_MS = 1500;
/** How long the call waits for the voice to come up once connected. */
const START_TIMEOUT_MS = 15_000;
/** Remote audio louder than this counts as the assistant talking. */
const SPEAKING_LEVEL = 0.01;
/** The caller's mic level that counts as speech (room noise sits well below; echo cancellation removes the voice). */
const CALLER_SPEECH_LEVEL = 0.02;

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
  stream?: MediaStream;
  peer?: RTCPeerConnection;
  player?: HTMLAudioElement;
  meter?: AudioContext;
  micMeter?: AudioContext;
  session?: LiveSession;
  poll?: ReturnType<typeof setInterval>;
  speakingTimer?: ReturnType<typeof setInterval>;
};

let call: Call | null = null;
let nextId = 0;

const VOICE_KEY = "openteam.live.voice";
const SPEED_KEY = "openteam.live.speed";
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

export function setLiveVoice(voice: string) {
  if (!isLiveVoice(voice)) return;
  try {
    localStorage.setItem(VOICE_KEY, voice);
  } catch {}
}

/** The pace Live calls keep on this device (1 is normal). */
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
}

const sequenceAfter = (a: string, b: string) => {
  try {
    return BigInt(a) > BigInt(b);
  } catch {
    return a > b;
  }
};

/** Resolves once the peer has its ICE candidates (or after `ms`, sending what it has). */
const iceGathered = (peer: RTCPeerConnection, ms: number) =>
  new Promise<void>((resolve) => {
    if (peer.iceGatheringState === "complete") return resolve();
    const done = () => {
      if (peer.iceGatheringState !== "complete") return;
      peer.removeEventListener("icegatheringstatechange", done);
      resolve();
    };
    peer.addEventListener("icegatheringstatechange", done);
    setTimeout(resolve, ms);
  });

const timeout = <T>(promise: Promise<T>, ms: number, message: string) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);

const teardown = (current: Call) => {
  current.abort.abort();
  if (current.poll) clearInterval(current.poll);
  if (current.speakingTimer) clearInterval(current.speakingTimer);
  const release = () => {
    current.stream?.getTracks().forEach((track) => track.stop());
    current.peer?.close();
    if (current.player) current.player.srcObject = null;
    void current.meter?.close().catch(() => {});
    void current.micMeter?.close().catch(() => {});
  };
  if (current.session) {
    // The call ends once what it handed off has been posted: anything the bot posts after that is news next call.
    void current.session.close().finally(() => {
      try {
        localStorage.setItem(ENDED_KEY(current.bot.id), String(Date.now()));
      } catch {}
    });
    recordCall(current.session, current.bot);
    // session.close() tells the voice first; the connection goes once it has finalized.
    setTimeout(release, 1200);
    current.stream?.getTracks().forEach((track) => (track.enabled = false));
    current.player?.pause();
  } else release();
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
  call?.stream?.getAudioTracks().forEach((track) => (track.enabled = !muted));
  set({ muted });
}

const closedMessage = (reason: string) =>
  reason === "expired"
    ? "The call reached its time limit."
    : reason === "content"
      ? "The call was stopped by a safety filter."
      : "The call dropped.";

/** Measures a stream's level: the assistant's (voice indicator, goodbye hang-up) or the caller's (handoff holds). */
function meter(stream: MediaStream): { context: AudioContext; level: () => number } {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    context,
    level: () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      return Math.sqrt(sum / samples.length);
    },
  };
}

/**
 * Start a Live call with a bot: a WebRTC connection straight to the full-duplex voice (the server only exchanges the
 * offer, fixing the bot's identity and recent chat into the session). Anything that needs doing is posted into the
 * bot's chat for its agent, and what the agent posts back is told to the caller.
 */
export async function startLiveCall(bot: Pick<BotView, "id" | "name" | "dmChannelId" | "conversationId">) {
  if (call) endLiveCall();
  const current: Call = { id: ++nextId, abort: new AbortController(), bot };
  call = current;
  state = { ...IDLE, status: "connecting", botId: bot.id, botName: bot.name };
  listeners.forEach((listener) => listener());
  const alive = () => call?.id === current.id;
  try {
    const [{ stream }, recent] = await Promise.all([
      openMicrophone({ signal: current.abort.signal }).catch((error) => {
        throw new Error(microphoneErrorMessage(error));
      }),
      api.channelHistory(bot.dmChannelId, { limit: 20, signal: current.abort.signal }),
    ]);
    current.stream = stream;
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

    const mic = meter(stream);
    current.micMeter = mic.context;
    const peer = new RTCPeerConnection();
    current.peer = peer;
    for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
    // Events ride a data channel next to the audio; it must exist before the offer.
    const events = peer.createDataChannel("oai-events");
    const player = new Audio();
    player.autoplay = true;
    current.player = player;
    let level = () => 0;
    peer.addEventListener("track", (event) => {
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      player.srcObject = remote;
      void player.play().catch(() => {});
      const measured = meter(remote);
      current.meter = measured.context;
      level = measured.level;
    });
    await peer.setLocalDescription(await peer.createOffer());
    await iceGathered(peer, ICE_GATHER_MS);
    if (!alive()) return;
    const speed = liveSpeed();
    const started = await api.startLiveSession(
      bot.id,
      {
        sdp: peer.localDescription!.sdp,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        voice: liveVoice(),
        speed,
        lastCallEndedAt: lastCallEndedAt(bot.id),
      },
      current.abort.signal
    );
    if (!alive()) return;

    const session = new LiveSession(
      events as unknown as LiveSocket,
      liveProtocol(started.provider),
      {
        delegate: async (request) => {
          const clientId = crypto.randomUUID();
          sentByCall.add(clientId);
          await api.sendMessage(started.conversationId, request, [], undefined, { clientId });
        },
        heard: (lines) => {
          if (alive()) set({ transcript: lines });
        },
        speaking: () => level() > SPEAKING_LEVEL,
        callerSpeaking: () => !state.muted && mic.level() > CALLER_SPEECH_LEVEL,
        // "Talk faster" on the call sticks, like picking it in settings.
        speed: (value) => setLiveSpeed(value),
        ended: () => {
          if (alive()) endLiveCall();
        },
        closed: (reason) => {
          if (alive()) endLiveCall(reason === "close_requested" ? null : closedMessage(reason));
        },
        error: (message) => console.warn("[live]", message),
      },
      { greeting: LIVE_GREETING, speed, botName: bot.name }
    );
    current.session = session;
    peer.addEventListener("connectionstatechange", () => {
      if (alive() && (peer.connectionState === "failed" || peer.connectionState === "closed"))
        endLiveCall(state.status === "live" ? closedMessage("connection_lost") : "The call couldn't connect.");
    });
    await peer.setRemoteDescription({ type: "answer", sdp: started.sdp });
    await timeout(session.opened, START_TIMEOUT_MS, "The call couldn't connect.");
    if (!alive()) return;
    set({ status: "live", startedAt: Date.now() });

    current.speakingTimer = setInterval(() => {
      const speaking = session.speaking();
      if (alive() && state.speaking !== speaking) set({ speaking });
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
