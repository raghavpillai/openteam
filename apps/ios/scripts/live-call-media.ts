/**
 * The call's connection and sound, as the engine expects to find them in a browser, but carried by native code: the
 * iOS app makes the WebRTC connection, captures the microphone and plays the voice itself (which is what lets the
 * system treat it as a phone call). These stand-ins have just the parts of `RTCPeerConnection`, `RTCDataChannel`,
 * `MediaStream` and `HTMLAudioElement` the engine uses, and pass each on as a "media" message.
 *
 * Engine → native: `open`, `offer`, `answer`, `send`, `close`, `microphone`, `silence`, `chime`.
 * Native → engine (`openteamLive.media`): replies to `offer` and `answer`; `local`, `gathering`, `connection`,
 * `track`, `channel`, `message` for a connection; `levels` for the call.
 */
import type { LiveCallMeter, LiveCallPlatform } from "../../../packages/live/src/call";

type Post = (message: Record<string, unknown>) => void;
type Listener = (event: any) => void;

class Emitter {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  protected emit(type: string, detail: Record<string, unknown> = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, target: this, ...detail });
  }
}

/** The events channel beside the audio. */
class NativeChannel extends Emitter {
  readyState: "connecting" | "open" | "closed" = "connecting";
  constructor(
    private peer: number,
    private post: Post
  ) {
    super();
  }
  send(data: string) {
    if (this.readyState === "open") this.post({ type: "media", op: "send", peer: this.peer, data });
  }
  close() {
    this.changed("closed");
  }
  changed(state: "open" | "closed") {
    if (this.readyState === state || this.readyState === "closed") return;
    this.readyState = state;
    this.emit(state === "open" ? "open" : "close");
  }
  received(data: string) {
    if (this.readyState === "open") this.emit("message", { data });
  }
}

type Track = { kind: "audio"; enabled: boolean; stop(): void };
type Stream = { side: "mic" | "voice"; getTracks(): Track[]; getAudioTracks(): Track[] };
const stream = (side: Stream["side"], track: Track): Stream => ({
  side,
  getTracks: () => [track],
  getAudioTracks: () => [track],
});

export function createNativeMedia(post: Post) {
  const peers = new Map<number, NativePeer>();
  const asked = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let nextPeer = 0;
  let nextRequest = 0;
  const levels = { mic: 0, voice: 0 };
  const voice = stream("voice", { kind: "audio", enabled: true, stop() {} });

  const ask = <T>(op: string, peer: number, more: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      const request = ++nextRequest;
      asked.set(request, { resolve, reject });
      post({ type: "media", op, peer, request, ...more });
    });

  class NativePeer extends Emitter {
    readonly id = ++nextPeer;
    iceGatheringState: "new" | "gathering" | "complete" = "new";
    connectionState = "new";
    localDescription: { type: "offer"; sdp: string } | null = null;
    channel?: NativeChannel;
    constructor() {
      super();
      peers.set(this.id, this);
    }
    /** The microphone is native's to add. */
    addTrack() {}
    createDataChannel(label: string) {
      this.channel = new NativeChannel(this.id, post);
      post({ type: "media", op: "open", peer: this.id, channel: label });
      return this.channel;
    }
    /** Native makes the offer and adopts it in one step. */
    async createOffer() {
      const sdp = await ask<string>("offer", this.id);
      this.localDescription ??= { type: "offer", sdp };
      return this.localDescription;
    }
    async setLocalDescription() {}
    async setRemoteDescription(description: { sdp: string }) {
      await ask<void>("answer", this.id, { sdp: description.sdp });
    }
    close() {
      if (!peers.delete(this.id)) return;
      this.connectionState = "closed";
      this.channel?.changed("closed");
      post({ type: "media", op: "close", peer: this.id });
    }
    receive(event: Record<string, any>) {
      // Only what's whole: an event missing its part is let go, not guessed at.
      const state = typeof event.state === "string" ? event.state : undefined;
      switch (event.event) {
        case "local":
          // The offer again, with the candidates found so far.
          if (typeof event.sdp === "string") this.localDescription = { type: "offer", sdp: event.sdp };
          break;
        case "gathering":
          if (!state) break;
          this.iceGatheringState = state as RTCIceGatheringState;
          this.emit("icegatheringstatechange");
          break;
        case "connection":
          if (!state) break;
          this.connectionState = state as RTCPeerConnectionState;
          this.emit("connectionstatechange");
          break;
        case "track":
          this.emit("track", { streams: [voice], track: voice.getTracks()[0] });
          break;
        case "channel":
          if (state) this.channel?.changed(state);
          break;
        case "message":
          if (typeof event.data === "string") this.channel?.received(event.data);
          break;
      }
    }
  }

  const platform: Pick<LiveCallPlatform, "openMicrophone" | "createPeer" | "createPlayer" | "meter" | "chime"> = {
    // Native holds the microphone (it asked for permission before the call began); this is the engine's handle on it.
    openMicrophone: (signal) => {
      if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      let enabled = true;
      post({ type: "media", op: "microphone", enabled });
      const track: Track = {
        kind: "audio",
        get enabled() {
          return enabled;
        },
        set enabled(value: boolean) {
          if (value === enabled) return;
          enabled = value;
          post({ type: "media", op: "microphone", enabled });
        },
        stop() {},
      };
      return Promise.resolve(stream("mic", track) as unknown as MediaStream);
    },
    createPeer: () => new NativePeer() as unknown as RTCPeerConnection,
    // Native plays the voice as it arrives; pausing (a hang-up) silences what is left of it.
    createPlayer: () =>
      ({
        autoplay: true,
        srcObject: null,
        play: () => Promise.resolve(),
        pause: () => post({ type: "media", op: "silence" }),
      }) as unknown as HTMLAudioElement,
    meter: (measured): LiveCallMeter => {
      const side = (measured as unknown as Stream).side;
      return { context: { close: () => Promise.resolve() }, level: () => levels[side] ?? 0 };
    },
    chime: (direction) => post({ type: "media", op: "chime", direction }),
  };

  /** A message from native. */
  const receive = (event: Record<string, any>) => {
    if (!event || typeof event !== "object") return;
    if (typeof event.reply === "number") {
      const waiting = asked.get(event.reply);
      asked.delete(event.reply);
      if (event.ok) waiting?.resolve(event.value);
      else waiting?.reject(new Error(String(event.error ?? "The call couldn't connect.")));
    } else if (event.event === "levels") {
      levels.mic = Number(event.mic) || 0;
      levels.voice = Number(event.voice) || 0;
    } else {
      peers.get(event.peer)?.receive(event);
    }
  };

  return { platform, receive };
}
