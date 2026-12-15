/**
 * Page script that replaces the microphone with an on-demand clip player. Installed before any page script runs
 * (Page.addScriptToEvaluateOnNewDocument on every auto-attached target), so whichever page opens the mic gets
 * a MediaStreamDestination that stays silent until the driver calls `__evalMic.play(base64Wav)`.
 *
 * Why not Chromium's --use-file-for-fake-audio-capture: it plays one file from call start, so a caller cannot
 * react to the assistant. This keeps exact timing control per turn and needs no audio files on disk.
 */
export const MIC_SCRIPT = String.raw`(() => {
  if (window.__evalMic || !navigator.mediaDevices) return;
  const state = { ctx: null, dest: null, opened: 0, busyUntil: 0, sources: new Set(), log: [] };
  const ensure = () => {
    if (!state.ctx) {
      state.ctx = new AudioContext({ sampleRate: 48000 });
      state.dest = state.ctx.createMediaStreamDestination();
      // A constant near-silent floor keeps the track "live" for VAD and level meters.
      const floor = state.ctx.createConstantSource();
      floor.offset.value = 0;
      floor.connect(state.dest);
      floor.start();
    }
    return state;
  };
  const original = navigator.mediaDevices.getUserMedia?.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    state.log.push({ at: Date.now(), constraints: JSON.stringify(constraints) });
    // Failure injection (call.missing-input-recovery): the driver sets __evalMicFail on every page.
    if (constraints && constraints.audio && window.__evalMicFail) {
      const messages = { NotFoundError: "Requested device not found", NotAllowedError: "Permission denied" };
      throw new DOMException(messages[window.__evalMicFail] || "Could not start audio source", window.__evalMicFail);
    }
    if (constraints && constraints.audio) {
      const s = ensure();
      try { await Promise.race([s.ctx.resume(), new Promise((r) => setTimeout(r, 500))]); } catch (e) { state.log.push({ resumeError: String(e) }); }
      s.opened += 1;
      const stream = new MediaStream(s.dest.stream.getAudioTracks().map((t) => t.clone()));
      if (constraints.video && original) {
        const video = await original({ video: constraints.video });
        for (const t of video.getVideoTracks()) stream.addTrack(t);
      }
      return stream;
    }
    return original(constraints);
  };
  // Realtime sockets, so a scenario can simulate a network drop. DevTools offline emulation alone does not break an
  // already-open WebSocket, so the driver closes it with a non-terminal code while new connections are held offline.
  const sockets = new Set();
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args) {
      const ws = Reflect.construct(target, args);
      if (/\/v1\/realtime/.test(String(args[0]))) {
        sockets.add(ws);
        ws.addEventListener("close", () => sockets.delete(ws));
      }
      return ws;
    },
  });
  window.__evalMic = {
    dropRealtime() {
      let n = 0;
      for (const ws of sockets) try { ws.close(4000, "eval network drop"); n += 1; } catch {}
      return n;
    },
    opened: () => state.opened,
    log: () => state.log,
    async play(b64) {
      const s = ensure();
      await s.ctx.resume();
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const buffer = await s.ctx.decodeAudioData(bytes.buffer);
      const source = s.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(s.dest);
      const startAt = Math.max(s.ctx.currentTime + 0.02, s.busyUntil);
      source.start(startAt);
      s.busyUntil = startAt + buffer.duration;
      s.sources.add(source);
      source.onended = () => s.sources.delete(source);
      return { delayMs: Math.round((startAt - s.ctx.currentTime) * 1000), durationMs: Math.round(buffer.duration * 1000) };
    },
    stop() {
      for (const source of state.sources) try { source.stop(); } catch {}
      state.sources.clear();
      state.busyUntil = 0;
    },
  };
})();`;
