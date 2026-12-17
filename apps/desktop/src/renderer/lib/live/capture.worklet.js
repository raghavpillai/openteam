// Collects mic frames (the context runs at 24 kHz) into 20 ms PCM16 chunks for the realtime socket.
const CHUNK = 480;

class LiveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(CHUNK);
    this.filled = 0;
    this.sum = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      this.sum += sample * sample;
      this.buffer[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.filled === CHUNK) {
        const pcm = this.buffer.slice();
        this.port.postMessage({ pcm: pcm.buffer, level: Math.sqrt(this.sum / CHUNK) }, [
          pcm.buffer,
        ]);
        this.filled = 0;
        this.sum = 0;
      }
    }
    return true;
  }
}

registerProcessor("live-capture", LiveCapture);
