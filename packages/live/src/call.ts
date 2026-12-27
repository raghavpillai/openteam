/**
 * A Live call on a client: the microphone, a WebRTC connection straight to the full-duplex voice (the server only
 * exchanges the offer, fixing the bot's identity and recent chat into the session), the session loop, and the chat the
 * call works through. Platform-neutral (any WebRTC + WebAudio runtime): the desktop app and the iOS app's call engine
 * both run this, with their own API transport, microphone and storage.
 *
 * Beyond the session loop it keeps the call up: a dropped connection is picked back up (Gemini reattaches to the same
 * interaction; otherwise a new session starts with the transcript so far), a voice picked mid-call takes over at once,
 * the caller can be put through to another of their bots, and what was said goes into the chat as notes afterwards.
 */
import { LIVE_GREETING, LIVE_RESUMED, LIVE_VOICE_CHANGED, liveHandoffGreeting } from "./config";
import { LiveChatFeed, liveCallNotes, liveWorkTitle, type LiveChatMessage, type LiveTranscriptLine, postWhenIdle } from "./messages";
import { LIVE_EVENT_CHANNELS, type LiveProvider, liveProtocol } from "./protocol";
import { type LiveSearchHit, searchChat } from "./search";
import { LiveSession, type LiveSocket } from "./session";

export type LiveCallStatus = "idle" | "connecting" | "live" | "reconnecting" | "error";

export type LiveCallState = {
  status: LiveCallStatus;
  botId: string | null;
  botName: string | null;
  startedAt: number | null;
  muted: boolean;
  /** The assistant is talking (the call bar's voice indicator). */
  speaking: boolean;
  /** The caller's mic picks up speech. */
  listening: boolean;
  /** What's been said so far, for the call's transcript. */
  transcript: LiveTranscriptLine[];
  /** What's happening when it isn't the usual ("Switching voice…", "Putting you through to Atlas…"). */
  note: string | null;
  provider: LiveProvider | null;
  error: string | null;
  /** What the call has handed to the agent so far, oldest first: a call UI shows it leaving and coming back. */
  work: LiveCallWork[];
};

export type LiveCallWork = {
  id: string;
  /** The caller's ask, shortened to a name. */
  title: string;
  startedAt: number;
  /** When its result landed in the chat (null while the agent has it), and the message it landed as. */
  landedAt: number | null;
  messageId: string | null;
};

export const IDLE_LIVE_CALL: LiveCallState = {
  status: "idle",
  botId: null,
  botName: null,
  startedAt: null,
  muted: false,
  speaking: false,
  listening: false,
  transcript: [],
  note: null,
  provider: null,
  error: null,
  work: [],
};

export type LiveCallLevels = { voice: number; mic: number };

export type LiveCallBot = { id: string; name: string; dmChannelId: string; conversationId: string };
/** A chat message as the call reads it. */
export type LiveCallMessage = LiveChatMessage & { sequence: string };

/** What the client sends to start (or pick back up) a call (`POST /bots/:id/live-session`). */
export type LiveDialInput = {
  sdp: string;
  timeZone?: string;
  voice?: string;
  speed?: number;
  language?: string;
  lastCallEndedAt?: number;
  /** The call so far, for a new session picking a dropped call back up. */
  resume?: LiveTranscriptLine[];
  /** Why a new session picks the call up: the line dropped, or the caller switched voices. */
  resumeReason?: "dropped" | "voice";
  /** Reattach to this session instead of starting one (Gemini keeps a dropped interaction for a minute). */
  attach?: string;
  /** Another bot put the call through. */
  handoff?: { from: string; summary: string };
};
export type LiveDialAnswer = { sdp: string; sessionId: string | null; conversationId: string; provider?: LiveProvider };

export interface LiveCallApi {
  /** Which voice calls run on (the client needs it before the offer: the event channel's label differs). */
  provider(signal?: AbortSignal): Promise<LiveProvider>;
  start(botId: string, input: LiveDialInput, signal?: AbortSignal): Promise<LiveDialAnswer>;
  /** Post a request into the bot's chat as the caller. */
  send(conversationId: string, text: string, clientId: string): Promise<void>;
  /** The chat's latest messages. */
  history(channelId: string, limit: number, signal?: AbortSignal): Promise<LiveCallMessage[]>;
  /** Whether the bot's agent is working (queued or running). */
  busy(channelId: string): Promise<boolean>;
  search(query: string, signal?: AbortSignal): Promise<LiveSearchHit[]>;
  message(messageId: string, signal?: AbortSignal): Promise<LiveChatMessage | null>;
  /** The caller's bots, for transfers. */
  bots?(signal?: AbortSignal): Promise<LiveCallBot[]>;
}

export interface LiveCallStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LiveCallPlatform {
  openMicrophone(signal: AbortSignal): Promise<MediaStream>;
  /** The caller-facing message for a microphone failure. */
  microphoneError?(error: unknown): string;
  storage?: LiveCallStorage;
  timeZone?(): string;
  /** Plays the assistant's audio (default: a new Audio element). */
  createPlayer?(): HTMLAudioElement;
  /** Opens a connection to the voice (default: the browser's RTCPeerConnection). */
  createPeer?(): RTCPeerConnection;
  /** Measures a stream's level (default: a Web Audio analyser on it). */
  meter?(stream: MediaStream): LiveCallMeter;
  /** Connect and hang-up chimes (default on). */
  chimes?: boolean;
  /** Plays a chime (default: two soft notes through Web Audio). */
  chime?(direction: "up" | "down"): void;
  log?(message: string, detail?: unknown): void;
}

/** A stream's level right now (RMS, 0 to about 0.3), and what to close once it's no longer measured. */
export type LiveCallMeter = { context: { close(): Promise<void> }; level: () => number };

export type LiveCallPreferences = {
  voice: (provider: LiveProvider) => string | undefined;
  speed: () => number;
  language: () => string | undefined;
  /** The caller asked on the call for another pace: keep it for later calls too. */
  saveSpeed?: (speed: number) => void;
};

const POLL_MS = 400;
/** How long the WebRTC offer waits for ICE candidates before going out with what it has. */
const ICE_GATHER_MS = 1500;
/** How long the call waits for its connection to be made, and then as long again for the voice to come up on it. */
const START_TIMEOUT_MS = 15_000;
/** How long the server may take over a request the call can't go on without (its session, the chat so far). */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Waits before each try at picking a dropped call back up: about 40 s in all when each try fails at once (no network),
 * which with the time a dead line takes to show is a lift ride or a short tunnel; then the call ends.
 */
const RECONNECT_DELAYS_MS = [0, 1000, 2000, 4000, 8000, 8000, 8000, 8000];
/** A connection "disconnected" this long is treated as dropped (ICE takes ~30 s to call it failed). */
const DISCONNECTED_MS = 5000;
/** How long one try at posting into the chat may take. */
const SEND_TIMEOUT_MS = 30_000;
/** Waits before another try at posting what the server didn't take (a network blip shouldn't lose a request). */
const SEND_RETRY_MS = [1000, 3000];
/** Remote audio louder than this counts as the assistant talking. */
const SPEAKING_LEVEL = 0.01;
/** The caller's mic level that counts as speech (room noise sits well below; echo cancellation removes the voice). */
const CALLER_SPEECH_LEVEL = 0.02;
/** A transfer waits this long at most for the voice's "putting you through" line to finish. */
const TRANSFER_WAIT_MS = 8000;
const NOTES_TIMEOUT_MS = 5 * 60_000;

const ENDED_KEY = (botId: string) => `openteam.live.ended.${botId}`;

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

const timeout = <T>(promise: Promise<T>, ms: number, message: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)));
  // The clock stops with the wait: a call asks every moment or so, and none of those leaves a timer behind it.
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What a call says when the server answered and its sound still couldn't get through: a line that drops half its
 * packets, one too thin for speech (a dozen kbps), a network that lets no calls out. Waiting longer doesn't help
 * (given a minute and a half, such lines failed all the same), so the caller is told it's the network, not the app.
 */
const NO_LINE = "This network can't carry a call.";

/**
 * Waits for the voice to come up on `peer`: so long for the connection, and from there as long again for its session
 * to start. A line losing packets has the voice audible well before its events get through, and a call that is
 * getting there isn't one to give up on; a line that carries nothing still fails as soon as before, as `noLine`.
 */
const voiceUp = (peer: RTCPeerConnection, opened: Promise<void>, message: string, noLine = message) => {
  const connected = new Promise<void>((resolve) => {
    const check = () => {
      if (peer.connectionState !== "connected") return;
      peer.removeEventListener("connectionstatechange", check);
      resolve();
    };
    peer.addEventListener("connectionstatechange", check);
    check();
  });
  return Promise.race([
    opened,
    timeout(connected, START_TIMEOUT_MS, noLine).then(() => timeout(opened, START_TIMEOUT_MS, message)),
  ]);
};

/**
 * A request the call waits on. A server that takes one and never answers would hold the call up for as long as the
 * platform lets a request run (for good, in a browser): it is given up on here, and called off, as it is when the
 * call ends (`ended`).
 */
const asked = <T>(ended: AbortSignal, request: (signal: AbortSignal) => Promise<T>) => {
  const asking = new AbortController();
  const off = () => asking.abort();
  if (ended.aborted) off();
  else ended.addEventListener("abort", off);
  return timeout(request(asking.signal), REQUEST_TIMEOUT_MS, "The call couldn't connect.")
    .catch((error) => {
      off();
      throw error;
    })
    .finally(() => ended.removeEventListener("abort", off));
};

/** Measures a stream's level: the assistant's (voice indicator, goodbye hang-up) or the caller's (handoff holds). */
function meter(stream: MediaStream): LiveCallMeter {
  const context = new AudioContext();
  void context.resume().catch(() => {});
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

/** Two soft notes: up when the call connects, down when it ends. */
function chime(direction: "up" | "down") {
  try {
    const context = new AudioContext();
    const notes = direction === "up" ? [659.25, 987.77] : [987.77, 659.25];
    const start = context.currentTime + 0.02;
    notes.forEach((frequency, i) => {
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.type = "sine";
      osc.frequency.value = frequency;
      const at = start + i * 0.12;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.12, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
      osc.connect(gain).connect(context.destination);
      osc.start(at);
      osc.stop(at + 0.2);
    });
    setTimeout(() => void context.close().catch(() => {}), 800);
  } catch {
    // No audio output: the call works without its chimes.
  }
}

const closedMessage = (reason: string) =>
  reason === "expired"
    ? "The call reached its time limit."
    : reason === "content"
      ? "The call was stopped by a safety filter."
      : "The call dropped.";

/** The call so far, for the bot it's put through to. */
const transferSummary = (lines: LiveTranscriptLine[], botName: string) =>
  lines
    .slice(-12)
    .map((l) => `${l.who === "caller" ? "Caller" : botName}: ${l.text}`)
    .join("\n");

type Call = {
  id: number;
  abort: AbortController;
  bot: LiveCallBot;
  provider: LiveProvider;
  stream?: MediaStream;
  peer?: RTCPeerConnection;
  player?: HTMLAudioElement;
  meter?: LiveCallMeter["context"];
  micMeter?: LiveCallMeter["context"];
  session?: LiveSession;
  /** The voice's session (OpenAI) or interaction (Gemini). */
  sessionId?: string | null;
  /** The voice the session was started with. */
  voice?: string;
  /** The assistant's audio level on the current connection. */
  level?: () => number;
  /** The caller's microphone level. */
  micLevel?: () => number;
  /** When the call connected, for its length in the notes. */
  startedAt?: number;
  reconnecting?: boolean;
  /** The connection has gone quiet and may yet come back by itself: the caller is told, the line isn't redialed yet. */
  stalled?: boolean;
  transferring?: boolean;
  /** On hold: how much had been said when it began, and what landed since and waits to be told. */
  held?: { lines: number; waiting: string[] };
  poll?: ReturnType<typeof setInterval>;
  speakingTimer?: ReturnType<typeof setInterval>;
  disconnectedTimer?: ReturnType<typeof setTimeout>;
};

export type LiveCalls = ReturnType<typeof createLiveCalls>;

/** One client's Live calls (one at a time), with a subscribable state for its call UI. */
export function createLiveCalls(api: LiveCallApi, platform: LiveCallPlatform, preferences: LiveCallPreferences) {
  let state = IDLE_LIVE_CALL;
  const listeners = new Set<() => void>();
  const set = (next: Partial<LiveCallState>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };
  let call: Call | null = null;
  let nextId = 0;
  const storage = platform.storage;
  const timeZone = () => platform.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const log = (message: string, detail?: unknown) => platform.log?.(message, detail);
  const chimes = platform.chimes !== false;
  const playChime = platform.chime ?? chime;
  const measure = platform.meter ?? meter;

  /** When this device's last call with the bot ended, so the next call can lead with what landed since. */
  const lastCallEndedAt = (botId: string): number | undefined => {
    try {
      const value = Number(storage?.getItem(ENDED_KEY(botId)));
      return value > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  // What was only said on the call (preferences, plans, answers) would be gone when the call ends, so the transcript
  // goes into the chat as notes for the record. It waits for the bot to be idle: a new message would interrupt work the
  // call started, and notes posted late are better than a cancelled task.
  const recordCall = (session: LiveSession, bot: LiveCallBot, durationMs?: number) => {
    const notes = liveCallNotes(session.transcript(), bot.name, { durationMs });
    if (!notes) return;
    // One id for every try: notes that arrived with their reply lost aren't posted twice.
    const id = randomId();
    void postWhenIdle({
      busy: () => timeout(api.busy(bot.dmChannelId), REQUEST_TIMEOUT_MS, "Couldn't reach OpenTeam."),
      post: () => send(bot.conversationId, notes, id),
      timeoutMs: NOTES_TIMEOUT_MS,
    }).catch((error) => log("call notes", error));
  };

  /**
   * Posts into the chat (what the caller asked for, the call's notes), again if the server couldn't be reached or
   * never answered: the same id each time, so it lands once. A server that answered no isn't asked again.
   */
  const send = async (conversationId: string, text: string, clientId: string) => {
    for (let tries = 0; ; tries++) {
      try {
        return await timeout(api.send(conversationId, text, clientId), SEND_TIMEOUT_MS, "Couldn't reach OpenTeam.");
      } catch (error) {
        const status = Number((error as { status?: unknown } | null)?.status) || 0;
        if (tries >= SEND_RETRY_MS.length || (status >= 400 && status < 500)) throw error;
        log("handoff, trying again", error);
        await sleep(SEND_RETRY_MS[tries]!);
      }
    }
  };

  const teardown = (current: Call) => {
    current.abort.abort();
    if (current.poll) clearInterval(current.poll);
    if (current.speakingTimer) clearInterval(current.speakingTimer);
    if (current.disconnectedTimer) clearTimeout(current.disconnectedTimer);
    const release = () => {
      current.stream?.getTracks().forEach((track) => track.stop());
      current.peer?.close();
      if (current.player) current.player.srcObject = null;
      void current.meter?.close().catch(() => {});
      void current.micMeter?.close().catch(() => {});
    };
    if (current.session) {
      // A call that never connected wasn't a call: no hang-up sound, and it isn't the "last call" that the next
      // one's greeting counts landed work from.
      const connected = current.startedAt !== null && current.startedAt !== undefined;
      if (chimes && connected) playChime("down");
      // The call ends once what it handed off has been posted: anything the bot posts after that is news next call.
      void current.session.close().finally(() => {
        if (!connected) return;
        try {
          storage?.setItem(ENDED_KEY(current.bot.id), String(Date.now()));
        } catch {}
      });
      recordCall(current.session, current.bot, current.startedAt ? Date.now() - current.startedAt : undefined);
      // session.close() tells the voice first; the connection goes once it has finalized.
      setTimeout(release, 1200);
      current.stream?.getTracks().forEach((track) => (track.enabled = false));
      current.player?.pause();
    } else release();
  };

  /** Hang up the current call, if any. */
  const end = (error: string | null = null) => {
    const current = call;
    call = null;
    if (current) teardown(current);
    state = error
      ? { ...IDLE_LIVE_CALL, status: "error", botId: state.botId, botName: state.botName, error }
      : IDLE_LIVE_CALL;
    listeners.forEach((listener) => listener());
  };

  /**
   * Opens a WebRTC connection to a new Live session for the call (or reattaches to `input.attach`). `input` adds
   * what's particular to it: a reconnect's transcript so far, a transfer's handoff.
   */
  const dial = async (current: Call, input: Partial<LiveDialInput>) => {
    const stream = current.stream!;
    const peer = platform.createPeer?.() ?? new RTCPeerConnection();
    current.peer = peer;
    for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
    // Events ride a data channel next to the audio; it must exist before the offer.
    const events = peer.createDataChannel(LIVE_EVENT_CHANNELS[current.provider]);
    peer.addEventListener("track", (event) => {
      if (current.peer !== peer || !current.player) return;
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      current.player.srcObject = remote;
      void current.player.play().catch(() => {});
      void current.meter?.close().catch(() => {});
      const measured = measure(remote);
      current.meter = measured.context;
      current.level = measured.level;
    });
    await peer.setLocalDescription(await peer.createOffer());
    await iceGathered(peer, ICE_GATHER_MS);
    const voice = input.voice ?? preferences.voice(current.provider);
    const started = await asked(current.abort.signal, (signal) =>
      api.start(
        current.bot.id,
        {
          sdp: peer.localDescription!.sdp,
          timeZone: timeZone(),
          ...(voice ? { voice } : {}),
          speed: preferences.speed(),
          ...(preferences.language() ? { language: preferences.language() } : {}),
          ...input,
        },
        signal
      )
    );
    current.voice = voice;
    return { peer, events: events as unknown as LiveSocket, started };
  };

  /** A connection that fails once the call is live is picked back up; one that fails while connecting ends the call. */
  const watch = (current: Call, peer: RTCPeerConnection) =>
    peer.addEventListener("connectionstatechange", () => {
      if (call?.id !== current.id || current.peer !== peer) return;
      if (current.disconnectedTimer) clearTimeout(current.disconnectedTimer);
      current.disconnectedTimer = undefined;
      const up = state.status === "live" || !!current.stalled;
      if (peer.connectionState === "connected" && current.stalled) {
        // It came back by itself: the same session, with nothing missed but the silence.
        current.stalled = false;
        set({ status: "live" });
        // A voice picked meanwhile had no line to switch on.
        voiceChanged();
        return;
      }
      // "disconnected" can recover by itself (a network handover), but ICE takes ~30 s to call it failed. The caller
      // hears nothing from here on either way, so the call says so now, not when the line is given up on.
      if (peer.connectionState === "disconnected" && up) {
        if (!current.stalled && !current.transferring) {
          current.stalled = true;
          set({ status: "reconnecting", speaking: false, listening: false });
        }
        current.disconnectedTimer = setTimeout(() => {
          if (call?.id === current.id && current.peer === peer && peer.connectionState !== "connected")
            void reconnect(current, "dropped");
        }, DISCONNECTED_MS);
        return;
      }
      if (peer.connectionState !== "failed" && peer.connectionState !== "closed") return;
      if (up) void reconnect(current, "dropped");
      else if (state.status === "connecting") end(NO_LINE);
    });

  /**
   * The connection dropped mid-call, the session reached its time limit, or the caller picked another voice: a new
   * connection picks the call up where it was, tried a few times before the call ends. Gemini reattaches to the same
   * interaction first (it keeps a dropped one for a minute, context and all); otherwise a new session starts with the
   * transcript so far. Handoffs held meanwhile still go to the agent, and results keep coming in once it's back.
   */
  const reconnect = async (current: Call, reason: "dropped" | "voice") => {
    const session = current.session;
    if (current.reconnecting || current.transferring || !session) return;
    const alive = () => call?.id === current.id;
    current.reconnecting = true;
    current.stalled = false;
    set({ status: "reconnecting", speaking: false, note: reason === "voice" ? "Switching voice…" : null });
    // A voice switch retires a working session; a drop has nothing left to tell.
    if (reason === "voice") session.retire();
    let attach = reason === "dropped" && current.provider === "gemini" ? current.sessionId ?? undefined : undefined;
    for (const delay of RECONNECT_DELAYS_MS) {
      current.peer?.close();
      if (delay) await sleep(delay);
      if (!alive()) return;
      try {
        const { peer, events, started } = await dial(
          current,
          attach ? { attach } : { resume: session.transcript(), resumeReason: reason }
        );
        if (!alive()) return;
        // The same interaction still has the conversation; a new session starts from the transcript.
        session.reconnect(events, attach ? undefined : reason === "voice" ? LIVE_VOICE_CHANGED : LIVE_RESUMED, {
          fresh: !attach,
        });
        current.sessionId = started.sessionId;
        watch(current, peer);
        await peer.setRemoteDescription({ type: "answer", sdp: started.sdp });
        await voiceUp(peer, session.opened, "The call couldn't reconnect.");
        if (!alive()) return;
        if (state.muted || current.held) session.mute(true);
        current.reconnecting = false;
        set({ status: "live", note: null });
        return;
      } catch (error) {
        log("reconnect", error);
        // A gone interaction can't be reattached: start fresh from the transcript.
        attach = undefined;
      }
    }
    if (alive()) end(closedMessage("connection_lost"));
  };

  /** Puts the caller through to `target` once the voice's "putting you through" line has played. */
  const putThrough = async (current: Call, target: LiveCallBot) => {
    current.transferring = true;
    set({ note: `Putting you through to ${target.name}…` });
    const session = current.session!;
    const begin = Date.now();
    // Let the line start, then finish.
    await sleep(1200);
    while (Date.now() - begin < TRANSFER_WAIT_MS && call?.id === current.id && session.speaking()) await sleep(200);
    if (call?.id !== current.id) return;
    const summary = transferSummary(session.transcript(), current.bot.name);
    const from = current.bot.name;
    // It's the same call to the caller: muted or on hold, it still is with whoever picks up.
    const carried = { muted: state.muted, held: !!current.held };
    end();
    await start(target, { handoff: { from, summary }, carried });
  };

  /**
   * Start a Live call with a bot. Anything that needs doing is posted into the bot's chat for its agent, and what the
   * agent posts back is told to the caller.
   */
  const start = async (
    bot: LiveCallBot,
    options: { handoff?: { from: string; summary: string }; carried?: { muted: boolean; held: boolean } } = {}
  ) => {
    if (call) end();
    const current: Call = { id: ++nextId, abort: new AbortController(), bot, provider: "openai" };
    if (options.carried?.held) current.held = { lines: 0, waiting: [] };
    call = current;
    state = {
      ...IDLE_LIVE_CALL,
      status: "connecting",
      botId: bot.id,
      botName: bot.name,
      muted: options.carried?.muted ?? false,
    };
    listeners.forEach((listener) => listener());
    const alive = () => call?.id === current.id;
    try {
      const [stream, recent, provider, bots] = await Promise.all([
        platform.openMicrophone(current.abort.signal).then(
          (opened) => {
            // Kept the moment it opens: a call that fails or is hung up while the rest loads still lets go of the mic.
            if (alive()) {
              current.stream = opened;
              // Muted before the microphone opened (while connecting, or on the call this one carries on) is muted.
              if (state.muted) opened.getAudioTracks().forEach((track) => (track.enabled = false));
            } else opened.getTracks().forEach((track) => track.stop());
            return opened;
          },
          (error) => {
            throw new Error(platform.microphoneError?.(error) ?? "Could not start the microphone.");
          }
        ),
        asked(current.abort.signal, (signal) => api.history(bot.dmChannelId, 20, signal)),
        asked(current.abort.signal, (signal) => api.provider(signal)),
        api.bots
          ? asked(current.abort.signal, (signal) => api.bots!(signal)).catch(() => [] as LiveCallBot[])
          : Promise.resolve([] as LiveCallBot[]),
      ]);
      current.provider = provider;
      if (!alive()) return;
      set({ provider });
      // Only messages that land after the call starts are news to the voice; the rest is in its instructions.
      let seen = recent.reduce((latest, m) => (sequenceAfter(m.sequence, latest) ? m.sequence : latest), "0");
      const sentByCall = new Set<string>();
      const feed = new LiveChatFeed((m) => !!m.clientId && sentByCall.has(m.clientId));
      const others = bots.filter((b) => b.id !== bot.id);

      const mic = measure(stream);
      current.micMeter = mic.context;
      current.micLevel = mic.level;
      const player = platform.createPlayer?.() ?? new Audio();
      player.autoplay = true;
      current.player = player;
      const speed = preferences.speed();
      const { peer, events, started } = await dial(current, {
        speed,
        lastCallEndedAt: lastCallEndedAt(bot.id),
        ...(options.handoff ? { handoff: options.handoff } : {}),
      });
      if (!alive()) return;
      current.sessionId = started.sessionId;

      const session = new LiveSession(
        events,
        liveProtocol(provider),
        {
          delegate: async (request) => {
            const clientId = randomId();
            sentByCall.add(clientId);
            const work = { id: clientId, title: liveWorkTitle(request), startedAt: Date.now(), landedAt: null, messageId: null };
            if (alive()) set({ work: [...state.work, work] });
            try {
              await send(started.conversationId, request, clientId);
            } catch (error) {
              if (alive()) set({ work: state.work.filter((w) => w.id !== clientId) });
              throw error;
            }
          },
          search: (question) =>
            searchChat(question, {
              channelId: bot.dmChannelId,
              botName: bot.name,
              timeZone: timeZone(),
              deps: {
                search: (q) => api.search(q, current.abort.signal),
                message: (id) => api.message(id, current.abort.signal),
                recent: () => api.history(bot.dmChannelId, 300, current.abort.signal),
              },
            }),
          heard: (lines) => {
            if (alive()) set({ transcript: lines });
          },
          speaking: () => (current.level?.() ?? 0) > SPEAKING_LEVEL,
          callerSpeaking: () => !state.muted && mic.level() > CALLER_SPEECH_LEVEL,
          // "Talk faster" on the call sticks, like picking it in settings (the session already changed pace).
          speed: (value) => preferences.saveSpeed?.(value),
          transfer: async (name) => {
            const target = others.find((b) => b.name.toLowerCase() === name.trim().toLowerCase());
            if (!target) throw new Error(`There's no bot called ${name}.`);
            if (!current.transferring) void putThrough(current, target);
            return target.name;
          },
          ended: () => {
            if (alive()) end();
          },
          closed: (reason) => {
            // While reconnecting, the old connection's close (or a failed try) is the reconnect's to handle.
            if (!alive() || current.reconnecting || current.transferring) return;
            // A dropped connection, a session at its time limit, or one asking to be reattached is picked back up.
            const up = state.status === "live" || !!current.stalled;
            if (up && ["connection_lost", "expired", "requires_reconnection"].includes(reason))
              void reconnect(current, "dropped");
            else end(reason === "close_requested" ? null : closedMessage(reason));
          },
          error: (message) => log(message),
        },
        {
          greeting: options.handoff ? liveHandoffGreeting(bot.name, options.handoff.from) : LIVE_GREETING,
          speed,
          botName: bot.name,
          bots: others.map((b) => b.name),
        }
      );
      current.session = session;
      watch(current, peer);
      await peer.setRemoteDescription({ type: "answer", sdp: started.sdp });
      await voiceUp(peer, session.opened, "The call couldn't connect.", NO_LINE);
      if (!alive()) return;
      if (state.muted || current.held) session.mute(true);
      if (chimes) playChime("up");
      current.startedAt = Date.now();
      set({ status: "live", startedAt: current.startedAt });

      current.speakingTimer = setInterval(() => {
        const speaking = session.speaking();
        const listening = !state.muted && mic.level() > CALLER_SPEECH_LEVEL;
        if (alive() && (state.speaking !== speaking || state.listening !== listening)) set({ speaking, listening });
      }, 150);

      let polling = false;
      current.poll = setInterval(async () => {
        if (polling || !alive()) return;
        polling = true;
        try {
          // Given up on if it's never answered: one stuck look at the chat mustn't be the call's last.
          const page = await asked(current.abort.signal, (signal) => api.history(bot.dmChannelId, 20, signal));
          const fresh = page
            .filter((m) => sequenceAfter(m.sequence, seen))
            .sort((a, b) => (sequenceAfter(a.sequence, b.sequence) ? 1 : -1));
          for (const m of fresh) {
            seen = m.sequence;
            const item = feed.next(m);
            if (item?.speak) {
              // On hold the caller wouldn't hear it: it's told when they're back.
              if (current.held) current.held.waiting.push(item.text);
              else session.deliver(item.text);
              // Like the session, which settles its oldest open handoff: the result is the oldest open work's.
              const open = state.work.find((w) => w.landedAt === null);
              if (open && alive())
                set({ work: state.work.map((w) => (w === open ? { ...w, landedAt: Date.now(), messageId: m.id ?? null } : w)) });
            } else if (item) session.note(item.text);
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
        error instanceof Error && error.name !== "AbortError" ? error.message : "The call couldn't start.";
      end(message);
    }
  };

  const setMuted = (muted: boolean) => {
    // Mute is a call's: with none there is nothing to mute, and no state to change.
    if (!call) return;
    call.stream?.getAudioTracks().forEach((track) => (track.enabled = !muted));
    call.session?.mute(muted || !!call.held);
    set({ muted, listening: false });
  };

  /**
   * The call went on hold, or came back (a phone holds a call while its owner takes another). On hold neither side
   * hears the other, which is the platform's to see to; here the voice isn't given the caller's side, what lands in
   * the chat waits to be told, and once they're back the voice learns what they missed.
   */
  const setHeld = (held: boolean) => {
    const current = call;
    if (!current || !!current.held === held) return;
    if (held) {
      current.held = { lines: current.session?.transcript().length ?? 0, waiting: [] };
      current.session?.mute(true);
      return;
    }
    const was = current.held!;
    current.held = undefined;
    const session = current.session;
    if (!session) return;
    session.mute(state.muted);
    const missed = session
      .transcript()
      .slice(was.lines)
      .filter((line) => line.who === "assistant")
      .map((line) => line.text)
      .join(" ")
      .trim();
    if (missed)
      session.note(
        `The caller had this call on hold and heard none of what you said meanwhile: "${missed}" They're back on the line now. Don't take it that they heard any of it.`
      );
    for (const text of was.waiting) session.deliver(text);
  };

  /** The caller picked a pace (settings, or asked on the call): it applies now and sticks. */
  const setSpeed = (speed: number) => call?.session?.setSpeed(speed);

  /** The caller picked another voice: a live call switches to it now (a new session picks the call up in it). */
  const voiceChanged = () => {
    const current = call;
    if (!current || state.status !== "live" || current.transferring) return;
    const voice = preferences.voice(current.provider);
    if (voice && voice !== current.voice) void reconnect(current, "voice");
  };

  return {
    state: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    end,
    dismiss: () => {
      if (state.status === "error") end();
    },
    setMuted,
    setHeld,
    setSpeed,
    voiceChanged,
    /**
     * How loud each side is right now (RMS, 0 to about 0.3), for a call UI's waveform. Read per frame, not through the
     * state: it changes far faster than anything else a call shows.
     */
    levels: (): LiveCallLevels => ({
      voice: state.status === "live" ? (call?.level?.() ?? 0) : 0,
      mic: state.status === "live" && !state.muted ? (call?.micLevel?.() ?? 0) : 0,
    }),
  };
}

const randomId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
