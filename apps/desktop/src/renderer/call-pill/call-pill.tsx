import { normalizeRobotAvatarShape } from "@openteam/contracts/robot-avatar";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { BotAvatarGlyph } from "../components/openteam/avatar-picker-icons";
import { CheckGlyph, MicGlyph, PhoneDownGlyph, Spinner } from "../components/openteam/live-call-glyphs";
import type { CallPillState } from "./types";

/** How far the pointer travels before a press on the pill is a drag and not a click. */
const DRAG_AFTER = 4;

const two = (value: number) => String(value).padStart(2, "0");
const elapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(seconds % 60)}` : `${minutes}:${two(seconds % 60)}`;
};
const loudness = (rms: number) => Math.min(1, Math.sqrt(Math.max(0, rms) * 7));

/** The call's length, counted here from when it connected. */
function useClock(startedAt: number | null, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, startedAt]);
  return startedAt === null ? null : elapsed(now - startedAt);
}

/**
 * The call's sound, drawn outside React every frame, as the call's bar draws it: the robot swells a little with the
 * Bot's voice, and three bars rise with the caller's mic, so they can see they're heard.
 */
function useLevels(shown: boolean, live: boolean, muted: boolean) {
  const face = useRef<HTMLSpanElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const input = useRef({ live, muted });
  input.current = { live, muted };
  useEffect(() => {
    if (!shown) return;
    const REST = [4, 8, 5];
    const PEAK = [9, 16, 11];
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const heard = { voice: 0, mic: 0, at: 0 };
    const stop = window.callPill?.onLevels((voice, mic) => Object.assign(heard, { voice, mic, at: performance.now() }));
    let voice = 0;
    let mic = 0;
    let open = 0;
    let last = performance.now();
    let frame = requestAnimationFrame(function draw(now: number) {
      frame = requestAnimationFrame(draw);
      const dt = Math.min(80, now - last);
      last = now;
      const { live: up, muted: off } = input.current;
      // A level that stopped arriving is silence, not the last thing heard.
      const fresh = up && now - heard.at < 400;
      const toward = (from: number, to: number) => from + (to - from) * (1 - Math.exp(-dt / (to > from ? 36 : 160)));
      voice = toward(voice, fresh ? loudness(heard.voice) : 0);
      mic = toward(mic, fresh && !off ? loudness(heard.mic) : 0);
      open += ((up && !off ? 1 : 0) - open) * (1 - Math.exp(-dt / 70));
      if (face.current) face.current.style.scale = still ? "" : (1 + voice * 0.12).toFixed(4);
      const bars = meter.current?.children;
      if (!bars) return;
      for (let i = 0; i < bars.length; i++) {
        (bars[i] as HTMLElement).style.height = `${(2 + open * (REST[i]! - 2) + mic * (PEAK[i]! - REST[i]!)).toFixed(2)}px`;
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      stop?.();
    };
  }, [shown]);
  return { face, meter };
}

/**
 * The call while OpenTeam isn't in front: who it is with, how long it has run, mute and hang up. Pressing it goes
 * back to the call's chat; dragging it moves it. Its window is only as big as it is, and never takes focus.
 */
export function CallPill() {
  const [call, setCall] = useState<CallPillState | null>(null);
  const [shown, setShown] = useState(false);
  const [dragging, setDragging] = useState(false);
  const press = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  useEffect(() => {
    const bridge = window.callPill;
    if (!bridge) return;
    const stops = [bridge.onState(setCall), bridge.onShown(setShown)];
    bridge.ready();
    return () => stops.forEach((stop) => stop());
  }, []);

  const live = call?.status === "live";
  const clock = useClock(call?.startedAt ?? null, shown && live);
  const { face, meter } = useLevels(shown, live, call?.muted === true);
  if (!call) return null;

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    press.current = { x: event.clientX, y: event.clientY, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const from = press.current;
    // The window only starts to move once this is a drag, so until then the pointer's place in it is how far it went.
    if (!from || from.moved || Math.hypot(event.clientX - from.x, event.clientY - from.y) < DRAG_AFTER) return;
    from.moved = true;
    setDragging(true);
    window.callPill?.drag("start");
  };
  const up = (open: boolean) => {
    const from = press.current;
    press.current = null;
    if (!from) return;
    if (from.moved) {
      setDragging(false);
      window.callPill?.drag("end");
    } else if (open) window.callPill?.act("open");
  };

  const note = call.status === "connecting"
    ? "Connecting…"
    : call.status === "reconnecting"
      ? "Reconnecting…"
      : call.muted
        ? "Muted"
        : call.landed
          ? "In the chat"
          : call.working > 0
            ? call.working > 1 ? `${call.working} working` : "Working"
            : null;
  const mark = live && !call.muted ? (call.landed ? "done" : call.working > 0 ? "working" : null) : null;

  return (
    <div
      aria-label={`Call with ${call.botName}. Open OpenTeam`}
      className="call-pill"
      data-dragging={dragging || undefined}
      data-quiet={!live || call.muted || undefined}
      data-shown={shown}
      onLostPointerCapture={() => up(false)}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => up(true)}
      role="group"
    >
      <span className="call-pill-face" ref={face}>
        {call.avatarDataUrl ? (
          <img alt="" draggable={false} src={call.avatarDataUrl} />
        ) : (
          <BotAvatarGlyph color={call.color || undefined} pokeable={false} shape={normalizeRobotAvatarShape(call.icon)} />
        )}
      </span>
      <span className="call-pill-text">
        <span className="call-pill-name">{call.botName}</span>
        <span className="call-pill-line">
          {live && clock && <span className="call-pill-clock">{clock}</span>}
          {live && clock && note && <span className="call-pill-dot">·</span>}
          {mark === "working" && <Spinner />}
          {mark === "done" && <CheckGlyph />}
          {note && <span className="call-pill-note" data-alert={(live && call.muted) || undefined}>{note}</span>}
        </span>
      </span>
      <span aria-hidden className="call-pill-meter" ref={meter}>
        <i />
        <i />
        <i />
      </span>
      <button aria-label={call.muted ? "Unmute" : "Mute"} aria-pressed={call.muted} className="call-pill-button" onClick={() => window.callPill?.act("mute")} title={call.muted ? "Unmute" : "Mute"} type="button">
        <MicGlyph off={call.muted} />
      </button>
      <button aria-label="End call" className="call-pill-button call-pill-end" onClick={() => window.callPill?.act("end")} title="End call" type="button">
        <PhoneDownGlyph />
      </button>
    </div>
  );
}
