import captureWorkletUrl from "./capture.worklet.js?url";

const SAMPLE_RATE = 24_000;
const CHUNK = 480;
const WORKLET_TIMEOUT_MS = 2_000;

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const fromBase64 = (base64: string) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

type Played = { start: number; duration: number };

/**
 * Audio for one Live call: the mic as 20 ms PCM16 chunks at 24 kHz, and the assistant's PCM16 deltas played back to
 * back. Tracks how much of each assistant item was actually heard, so barge-in truncates the model's memory at the
 * right word.
 */
export class LiveAudio {
  private context: AudioContext;
  private source: MediaStreamAudioSourceNode | null = null;
  private capture: AudioNode | null = null;
  private output: GainNode;
  private playing = new Set<AudioBufferSourceNode>();
  private items = new Map<string, Played>();
  private nextStart = 0;
  muted = false;

  constructor(
    private stream: MediaStream,
    private onChunk: (base64: string, level: number) => void,
    private onOutputLevel?: (level: number) => void
  ) {
    this.context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    this.output = this.context.createGain();
    this.output.connect(this.context.destination);
  }

  async start() {
    if (this.context.state === "suspended") await this.context.resume();
    this.source = this.context.createMediaStreamSource(this.stream);
    const emit = (pcm: ArrayBuffer, level: number) => {
      if (this.muted) pcm = new ArrayBuffer(pcm.byteLength);
      this.onChunk(toBase64(new Uint8Array(pcm)), this.muted ? 0 : level);
    };
    try {
      // A worklet that never loads (seen in headless Chromium) must not hold the call at "connecting".
      await Promise.race([
        this.context.audioWorklet.addModule(captureWorkletUrl),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("worklet timeout")), WORKLET_TIMEOUT_MS)
        ),
      ]);
      const node = new AudioWorkletNode(this.context, "live-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: "explicit",
      });
      node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; level: number }>) =>
        emit(event.data.pcm, event.data.level);
      this.source.connect(node);
      this.capture = node;
    } catch {
      // A worklet that can't load (packaging, CSP, a stuck audio thread) falls back to the main-thread processor.
      const node = this.context.createScriptProcessor(1024, 1, 1);
      let pending = new Int16Array(CHUNK);
      let filled = 0;
      let sum = 0;
      node.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        for (let i = 0; i < input.length; i++) {
          const sample = Math.max(-1, Math.min(1, input[i]!));
          sum += sample * sample;
          pending[filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
          if (filled === CHUNK) {
            emit(pending.buffer, Math.sqrt(sum / CHUNK));
            pending = new Int16Array(CHUNK);
            filled = 0;
            sum = 0;
          }
        }
      };
      // A script processor only runs while connected to the destination; it writes silence.
      this.source.connect(node);
      node.connect(this.context.destination);
      this.capture = node;
    }
  }

  /** Queue an assistant audio delta (base64 PCM16 24 kHz) after whatever is already playing. */
  play(base64: string, itemId: string) {
    const bytes = fromBase64(base64);
    const samples = new Int16Array(
      bytes.buffer,
      bytes.byteOffset,
      Math.floor(bytes.byteLength / 2)
    );
    if (!samples.length) return;
    const buffer = this.context.createBuffer(1, samples.length, SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      channel[i] = samples[i]! / 0x8000;
      sum += channel[i]! * channel[i]!;
    }
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.output);
    const start = Math.max(this.context.currentTime + 0.02, this.nextStart);
    node.start(start);
    this.nextStart = start + buffer.duration;
    this.playing.add(node);
    node.onended = () => this.playing.delete(node);
    const item = this.items.get(itemId);
    if (item) item.duration = start + buffer.duration - item.start;
    else {
      this.items.set(itemId, { start, duration: buffer.duration });
      if (this.items.size > 50) this.items.delete(this.items.keys().next().value!);
    }
    this.onOutputLevel?.(Math.sqrt(sum / samples.length));
  }

  /** The caller talked over the assistant: silence it now. */
  stop() {
    for (const node of this.playing) {
      try {
        node.stop();
      } catch {}
    }
    this.playing.clear();
    this.nextStart = this.context.currentTime;
    this.onOutputLevel?.(0);
  }

  /** Milliseconds of an assistant item the caller has actually heard. */
  playedMs(itemId: string): number {
    const item = this.items.get(itemId);
    if (!item) return 0;
    const heard = this.context.currentTime - (this.context.outputLatency || 0) - item.start;
    return Math.max(0, Math.min(item.duration, heard)) * 1000;
  }

  /** Whether assistant audio is still queued or playing. */
  get speaking() {
    return this.nextStart > this.context.currentTime;
  }

  async close() {
    this.stop();
    this.capture?.disconnect();
    this.source?.disconnect();
    this.stream.getTracks().forEach((track) => track.stop());
    await this.context.close().catch(() => undefined);
  }
}
