import type { BotView } from "@openteam/contracts";
import {
  LIVE_LANGUAGES,
  LIVE_SPEEDS,
  type LiveProvider,
  liveCallTitle,
  liveLanguageName,
  liveVoices,
} from "@openteam/live";
import { Captions, ChevronsUpDown, Ellipsis, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "../../lib/cn";
import {
  dismissLiveCallError,
  endLiveCall,
  type LiveCallState,
  type LiveCallWork,
  liveCallLevels,
  liveCallState,
  liveLanguage,
  liveSpeed,
  liveVoice,
  setLiveCallMuted,
  setLiveLanguage,
  setLiveSpeed,
  setLiveVoice,
  startLiveCall,
  subscribeLiveCall,
} from "../../lib/live/live-call";
import { ButtonPrimitive } from "../ui/button-primitive";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar } from "./avatar";
import "./live-call.css";

export const useLiveCall = () => useSyncExternalStore(subscribeLiveCall, liveCallState, liveCallState);

const onCall = (status: string) => status === "connecting" || status === "live" || status === "reconnecting";

const FALLBACK_COLOR = "#fd6a3a";
const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
let motion: MediaQueryList | undefined;
const reducedMotion = () => (motion ??= window.matchMedia("(prefers-reduced-motion: reduce)")).matches;

/**
 * What a call was about, kept on this device for its record in the chat: the first thing it handed off (empty when it
 * handed off nothing). The record is the call's notes, which carry what was said but not what was made of it, so the
 * two are matched by how the call ended.
 */
const TITLES_KEY = "openteam.live.call-titles";
const TITLES_KEPT = 40;
const fingerprint = (texts: readonly string[]) => {
  const tail = texts
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-3)
    .join("\n");
  let hash = 5381;
  for (let i = 0; i < tail.length; i++) hash = ((hash << 5) + hash + tail.charCodeAt(i)) | 0;
  return `${tail.length}.${(hash >>> 0).toString(36)}`;
};
const callTitles = (): Record<string, string> => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TITLES_KEY) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, string>) : {};
  } catch {
    return {};
  }
};
function rememberCallTitle(call: LiveCallState) {
  if (!call.transcript.length) return;
  const titles = callTitles();
  const key = fingerprint(call.transcript.map((line) => line.text));
  delete titles[key];
  titles[key] = call.work[0]?.title ?? "";
  try {
    localStorage.setItem(TITLES_KEY, JSON.stringify(Object.fromEntries(Object.entries(titles).slice(-TITLES_KEPT))));
  } catch {}
}

/**
 * The title of a finished call's record: what the call produced (the first work it handed off), or "Voice chat" for
 * one that was only talk. A call made on another device says what the caller first asked for.
 */
export function liveCallRecordTitle(lines: readonly { who: string; text: string }[]): string {
  const known = callTitles()[fingerprint(lines.map((line) => line.text))];
  if (typeof known === "string") return known || "Voice chat";
  return liveCallTitle([...lines]) ?? "Voice chat";
}

/**
 * The call as the bar shows it. A call that ends stays up for a beat as "Call ended", like hanging up a phone, and
 * then the bar settles back into the button it came from.
 */
type ShownCall = { call: LiveCallState; phase: "on" | "ended" | "leaving"; length: number | null };
const ENDED_MS = 1500;
const LEAVE_MS = 560;

let shown: ShownCall | null = null;
let leaving: ReturnType<typeof setTimeout> | undefined;
let watching = false;
const watchers = new Set<() => void>();
const setShown = (next: ShownCall | null) => {
  shown = next;
  for (const watcher of watchers) watcher();
};
function follow() {
  const call = liveCallState();
  if (call.status !== "idle") {
    clearTimeout(leaving);
    setShown({ call, phase: "on", length: null });
    return;
  }
  if (shown?.phase !== "on") return;
  const last = shown.call;
  // Only a call that got through says it ended; a dismissed error or a call hung up while dialing just goes.
  const length = last.status === "error" || !last.startedAt ? null : Date.now() - last.startedAt;
  if (length !== null) rememberCallTitle(last);
  const leave = () => {
    setShown({ call: last, phase: "leaving", length });
    leaving = setTimeout(() => setShown(null), LEAVE_MS);
  };
  if (length === null) return leave();
  setShown({ call: last, phase: "ended", length });
  leaving = setTimeout(leave, ENDED_MS);
}
const subscribeShown = (watcher: () => void) => {
  if (!watching) {
    watching = true;
    subscribeLiveCall(follow);
    follow();
  }
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};
const useShownCall = () => useSyncExternalStore(subscribeShown, () => shown, () => shown);

/** Sound as a mark: four bars, moving while there's a call (or a pointer over the button that starts one). */
function LiveBars({ moving, className }: { moving?: boolean; className?: string }) {
  return (
    <span aria-hidden className={cn("live-bars", className)} data-moving={moving || undefined}>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/**
 * Starts a call from the composer, where the send button sits once there's something to send. The call's bar lifts
 * out of this button and settles back into it, so during a call the button is the bar: it gives up its place, and
 * takes it back (unseen until the bar lands) as the call ends.
 */
export function LiveCallButton({ bot }: { bot: BotView }) {
  const bar = useShownCall();
  return (
    <span
      className="live-call-start-slot"
      data-away={bar?.phase === "on" || undefined}
      data-ghost={bar ? "" : undefined}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <ButtonPrimitive
            aria-hidden={bar ? true : undefined}
            aria-label={`Start a call with ${bot.name}`}
            className="live-call-start grid size-7 place-items-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            data-live-call-button=""
            disabled={!!bar}
            onClick={() => void startLiveCall(bot)}
            style={{ backgroundColor: bot.color || FALLBACK_COLOR }}
            type="button"
          >
            <LiveBars />
          </ButtonPrimitive>
        </TooltipTrigger>
        <TooltipContent>Start a call</TooltipContent>
      </Tooltip>
    </span>
  );
}

/** RMS level → 0..1, so quiet speech still moves the bars and loud speech doesn't clip them flat. */
const loudness = (rms: number) => Math.min(1, Math.sqrt(Math.max(0, rms) * 7));

/**
 * The call's sound, drawn outside React every frame: the robot swells a little with the bot's voice, and three small
 * bars rise with the caller's mic, so they can see they're heard.
 */
function useLevels(live: boolean, muted: boolean) {
  const face = useRef<HTMLSpanElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const input = useRef({ live, muted });
  input.current = { live, muted };
  useEffect(() => {
    // The bars at rest (a small waveform, so silence doesn't read as an ellipsis) and at full voice. Muted, they flatten as they leave.
    const REST = [4, 7, 5];
    const PEAK = [8, 14, 10];
    let voice = 0;
    let mic = 0;
    let open = 0;
    let last = performance.now();
    let drawn = "";
    let frame = requestAnimationFrame(function draw(now: number) {
      frame = requestAnimationFrame(draw);
      const dt = Math.min(80, now - last);
      last = now;
      const { live: up, muted: off } = input.current;
      const levels = up ? liveCallLevels() : { voice: 0, mic: 0 };
      // Quick to rise with a syllable, slower to fall, as a voice trails off.
      const toward = (from: number, to: number) => from + (to - from) * (1 - Math.exp(-dt / (to > from ? 36 : 160)));
      voice = toward(voice, loudness(levels.voice));
      mic = toward(mic, off ? 0 : loudness(levels.mic));
      open += ((up && !off ? 1 : 0) - open) * (1 - Math.exp(-dt / 70));
      const next = `${voice.toFixed(3)} ${mic.toFixed(2)} ${open.toFixed(2)}`;
      if (next === drawn) return;
      drawn = next;
      if (face.current) face.current.style.scale = reducedMotion() ? "" : (1 + voice * 0.11).toFixed(4);
      const bars = meter.current?.children;
      if (!bars) return;
      for (let i = 0; i < bars.length; i++) {
        const tall = 2 + open * (REST[i]! - 2) + mic * (PEAK[i]! - REST[i]!);
        (bars[i] as HTMLElement).style.height = `${tall.toFixed(2)}px`;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return { face, meter };
}

/**
 * A short text that is replaced in place (the bar's second line): the old one blurs out as the new one blurs in.
 * `id` names what is shown; content that only updates (a running timer) keeps its id and is left alone.
 */
function Swap({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  const now = useRef<HTMLSpanElement>(null);
  const before = useRef<HTMLSpanElement>(null);
  const shownId = useRef(id);
  const leaving = useRef("");
  // What's on screen as the id changes (a timer has ticked since the last render) is what blurs out.
  if (shownId.current !== id && now.current) leaving.current = now.current.innerHTML;
  useLayoutEffect(() => {
    const el = now.current;
    const ghosts = before.current;
    if (shownId.current === id || !el || !ghosts) return;
    shownId.current = id;
    const still = reducedMotion();
    const ghost = document.createElement("span");
    ghost.className = "live-call-swap-out";
    ghost.innerHTML = leaving.current;
    ghosts.replaceChildren(ghost);
    ghost
      .animate(
        still ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, filter: "blur(0px)" }, { opacity: 0, filter: "blur(5px)" }],
        { duration: 180, easing: "ease-in", fill: "forwards" }
      )
      .finished.then(
        () => ghost.remove(),
        () => ghost.remove()
      );
    el.animate(
      still
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, filter: "blur(5px)", transform: "translateY(2px)" },
            { opacity: 1, filter: "blur(0px)", transform: "none" },
          ],
      { duration: 320, delay: 70, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "backwards" }
    );
  }, [id]);
  return (
    <span className={cn("live-call-swap", className)}>
      <span aria-hidden ref={before} />
      <span className="live-call-swap-in" ref={now}>
        {children}
      </span>
    </span>
  );
}

/** One character of the timer: when it changes, the old one rolls up and out as the new one rolls in from below. */
function Digit({ ch }: { ch: string }) {
  const [now, setNow] = useState(ch);
  const [gone, setGone] = useState<{ ch: string; n: number } | null>(null);
  if (now !== ch) {
    setGone({ ch: now, n: (gone?.n ?? 0) + 1 });
    setNow(ch);
  }
  return (
    <span className="live-call-digit" data-colon={ch === ":" || undefined}>
      {gone ? (
        <span className="live-call-digit-out" key={`gone${gone.n}`} onAnimationEnd={() => setGone(null)}>
          {gone.ch}
        </span>
      ) : null}
      <span className={gone ? "live-call-digit-in" : undefined} key={ch}>
        {ch}
      </span>
    </span>
  );
}

function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/** The call's length, ticking, in digits that roll. */
function Timer({ startedAt }: { startedAt: number }) {
  const text = elapsed(useNow(true) - startedAt);
  // Keyed from the right, so the seconds stay the seconds when the minutes gain a digit.
  return (
    <span className="live-call-timer">
      {[...text].map((ch, i) => (
        <Digit ch={ch} key={text.length - i} />
      ))}
    </span>
  );
}

/**
 * Opens and closes by height, and keeps following its content's height while open. What's inside stays for the
 * close, then leaves the page. (A finished call's record opens to its transcript with this.)
 */
export function LiveExpander({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(open);
  const kept = useRef(children);
  const isOpen = useRef(open);
  isOpen.current = open;
  if (open) kept.current = children;
  if (open && !mounted) setMounted(true);
  useLayoutEffect(() => {
    const box = outer.current;
    const content = inner.current;
    if (!box || !content) return;
    const fit = () => {
      box.style.height = `${isOpen.current ? content.offsetHeight : 0}px`;
    };
    // From nothing, so the first opening animates too.
    box.style.height = "0px";
    void box.offsetHeight;
    fit();
    const sized = new ResizeObserver(fit);
    sized.observe(content);
    return () => sized.disconnect();
  }, [mounted]);
  useLayoutEffect(() => {
    const box = outer.current;
    if (!box || !inner.current) return;
    const still = box.offsetHeight === 0 || getComputedStyle(box).transitionDuration === "0s";
    box.style.height = `${open ? inner.current.offsetHeight : 0}px`;
    // Nothing to animate (already shut, or motion is off): no transition will end to take it off the page.
    if (!open && still) setMounted(false);
  }, [open]);
  if (!mounted) return null;
  return (
    <div
      className={cn("live-call-expander", className)}
      data-open={open}
      inert={!open}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "height" && !isOpen.current) setMounted(false);
      }}
      ref={outer}
    >
      <div ref={inner}>{kept.current}</div>
    </div>
  );
}

/** A line still being said: each word comes into focus as it's heard. */
function Words({ text }: { text: string }) {
  return text.split(/(\s+)/).map((part, i) =>
    part.trim() ? (
      <span className="live-call-word" key={i}>
        {part}
      </span>
    ) : (
      part
    )
  );
}

/**
 * What's been said, as captions: plain text, the bot's words in the primary color and the caller's in the secondary.
 * On a call (`live`) it follows the newest line, words arrive as they're spoken, and older lines fade out at the top.
 */
export function LiveCaptions({
  lines,
  botName,
  live = false,
  className,
}: {
  lines: readonly { who: string; text: string }[];
  botName: string;
  live?: boolean;
  className?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const settled = useRef(false);
  const length = lines.reduce((total, line) => total + line.text.length, 0);
  const edges = () => {
    const el = scroller.current;
    if (!el) return;
    el.toggleAttribute("data-above", el.scrollTop > 1);
    el.toggleAttribute("data-below", el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (live && stuck.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: settled.current && !reducedMotion() ? "smooth" : "instant" });
      settled.current = true;
    }
    edges();
  }, [length, live]);
  return (
    <div
      className={cn("live-call-captions", className)}
      data-live-transcript=""
      onScroll={(event) => {
        const el = event.currentTarget;
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
        edges();
      }}
      ref={scroller}
    >
      {lines.length ? (
        lines.map((line, i) => {
          const caller = line.who === "caller" || line.who === "Caller";
          return (
            <p className="live-call-line" data-who={caller ? "caller" : "bot"} key={i}>
              <span className="sr-only">{caller ? "You" : line.who && line.who !== "assistant" ? line.who : botName}: </span>
              {live && i >= lines.length - 2 ? <Words text={line.text} /> : line.text}
            </p>
          );
        })
      ) : (
        <p className="live-call-line" data-who="caller">
          {live ? "Listening…" : "Nothing was said."}
        </p>
      )}
    </div>
  );
}

/* The call's symbols. Drawn here, on a 24 grid, because they move: the slash draws itself across the mic. */
function MicGlyph({ off }: { off: boolean }) {
  return (
    <svg
      aria-hidden
      className="live-call-mic"
      data-off={off}
      fill="none"
      height="18"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
      width="18"
    >
      <mask height="24" id="live-call-mic-cut" maskUnits="userSpaceOnUse" width="24" x="0" y="0">
        <rect fill="#fff" height="24" stroke="none" width="24" />
        <path className="live-call-mic-slash" d="M4 4l16 16" pathLength="1" stroke="#000" strokeWidth="5.4" />
      </mask>
      <g mask="url(#live-call-mic-cut)">
        <rect fill="currentColor" height="12.4" rx="3.3" stroke="none" width="6.6" x="8.7" y="2.4" />
        <path d="M5.6 11.2v.5a6.4 6.4 0 0 0 12.8 0v-.5M12 18.1v3.3M8.9 21.4h6.2" />
      </g>
      <path className="live-call-mic-slash" d="M4 4l16 16" pathLength="1" />
    </svg>
  );
}

const PhoneDownGlyph = () => (
  <svg aria-hidden fill="currentColor" height="20" viewBox="0 0 24 24" width="20">
    <path d="M12 8.3c-3.5 0-6.6.9-8.8 2.5-1 .7-1.5 1.9-1.3 3.1l.2 1.5c.14 1 1.05 1.65 2 1.43l2.9-.66c.8-.18 1.4-.9 1.4-1.73v-1.4c1.15-.38 2.35-.57 3.6-.57s2.45.19 3.6.57v1.4c0 .83.6 1.55 1.4 1.73l2.9.66c.95.22 1.86-.43 2-1.43l.2-1.5c.2-1.2-.3-2.4-1.3-3.1-2.2-1.6-5.3-2.5-8.8-2.5z" />
  </svg>
);

/** The system's activity indicator: eight spokes, stepping round. */
const Spinner = () => (
  <svg aria-hidden className="live-call-spinner" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="2.6" viewBox="0 0 24 24" width="14">
    {Array.from({ length: 8 }, (_, i) => (
      <path d="M12 3.2v4.6" key={i} opacity={0.2 + (0.8 * i) / 7} transform={`rotate(${i * 45} 12 12)`} />
    ))}
  </svg>
);

const CheckGlyph = () => (
  <svg aria-hidden className="live-call-check" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.6" viewBox="0 0 24 24" width="14">
    <path d="M5.5 12.8l4.2 4.2 8.8-9.6" />
  </svg>
);

/** Work on its way, then done: the spinner gives way to a check in the bot's color. */
function WorkMark({ done }: { done: boolean }) {
  return (
    <span className="live-call-mark" data-done={done}>
      <Spinner />
      <CheckGlyph />
    </span>
  );
}

/** A round glass button of the bar. */
function GlassButton({
  label,
  pressed,
  tone,
  disabled,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  /** `fill` is a toggle that must be seen (mute); `end` is the red button. */
  tone?: "fill" | "end";
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-label={label}
          aria-pressed={pressed}
          className="live-call-control"
          data-tone={tone}
          disabled={disabled}
          onClick={onClick}
          type="button"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const titled = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** A pop-up button: the system's menu, on a control drawn for the glass. */
function PopUp({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <span className="live-call-popup">
      <select aria-label={label} onChange={(event) => onChange(event.target.value)} value={value}>
        {children}
      </select>
      <ChevronsUpDown aria-hidden strokeWidth={2.2} />
    </span>
  );
}

/** Voice, speed and language, changed without leaving the call: a voice or speed picked here applies right away. */
function LiveCallSettings({ provider }: { provider: LiveProvider }) {
  const [speed, setSpeed] = useState(liveSpeed);
  const [voice, setVoice] = useState(() => liveVoice(provider));
  const [language, setLanguage] = useState(liveLanguage);
  const [languageChanged, setLanguageChanged] = useState(false);
  const last = LIVE_SPEEDS.length - 1;
  // A speed asked for by voice can fall between the stops: the nearest one shows as picked.
  const at = LIVE_SPEEDS.reduce((best, s, i) => (Math.abs(s.value - speed) < Math.abs(LIVE_SPEEDS[best]!.value - speed) ? i : best), 0);
  const pick = (index: number, focus?: HTMLElement | null) => {
    const next = LIVE_SPEEDS[Math.max(0, Math.min(last, index))]!;
    focus?.focus();
    if (next.value === speed) return;
    setSpeed(next.value);
    setLiveSpeed(next.value);
  };
  const steer = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const to = Math.max(0, Math.min(last, at + step));
    pick(to, event.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")[to]);
  };
  return (
    <div className="live-call-settings">
      <span className="live-call-setting-name">Voice</span>
      <PopUp
        label="Voice"
        onChange={(name) => {
          setVoice(name);
          setLiveVoice(name, provider);
        }}
        value={voice}
      >
        {liveVoices(provider).map((name) => (
          <option key={name} value={name}>
            {titled(name)}
          </option>
        ))}
      </PopUp>
      <span className="live-call-setting-name">Speed</span>
      <div aria-label="Speed" className="live-call-segments" onKeyDown={steer} role="radiogroup" style={{ "--at": at, "--of": LIVE_SPEEDS.length } as CSSProperties}>
        <i aria-hidden />
        {LIVE_SPEEDS.map((option, i) => (
          <button aria-checked={i === at} key={option.value} onClick={() => pick(i)} role="radio" tabIndex={i === at ? 0 : -1} type="button">
            {option.label}
          </button>
        ))}
      </div>
      <span className="live-call-setting-name">Language</span>
      <PopUp
        label="Language"
        onChange={(code) => {
          setLanguage(code);
          setLiveLanguage(code);
          setLanguageChanged(true);
        }}
        value={language}
      >
        <option value="">Automatic</option>
        {LIVE_LANGUAGES.map((code) => (
          <option key={code} value={code}>
            {liveLanguageName(code)}
          </option>
        ))}
      </PopUp>
      {/* Said only once it's true: a language picked mid-call waits for the next one. */}
      {languageChanged ? <p className="live-call-setting-note">Applies from your next call.</p> : null}
    </div>
  );
}

/** Follows an element's size into a CSS variable on `target`, so CSS can size (and animate) the glass around it. */
function useMeasured<T extends HTMLElement>(target: RefObject<HTMLElement | null>, name: string, axis: "width" | "height", on: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const set = () => target.current?.style.setProperty(name, `${axis === "width" ? el.offsetWidth : el.offsetHeight}px`);
    set();
    const sized = new ResizeObserver(set);
    sized.observe(el);
    return () => sized.disconnect();
  }, [target, name, axis, on]);
  return ref;
}

const WIDTH = 420;
/** The bar floats this far above the composer, and the newest message this far above the bar. */
const GAP = 8;
const INSET = 48;
const RECEDE_MS = 4000;
const NEAR = 36;
const BEAT_MS = 3200;
/** The lift-out's spring (the stylesheet's `--live-settle`): it arrives a hair past its place and comes back. */
const SPRING =
  "linear(0, 0.05224, 0.1716, 0.317, 0.463, 0.5956, 0.7079, 0.7984, 0.868, 0.9193, 0.9556, 0.9801, 0.9956, 1.005, 1.009, 1.011, 1.011, 1.01, 1.008, 1.007, 1.005, 1.004, 1.003, 1.002, 1.001, 1.001, 1)";

/** Where the composer's call button is (or will be once its slot has opened again), for the bar to leave and land. */
function callButtonSpot(host: HTMLElement): { x: number; y: number } | null {
  for (const slot of host.querySelectorAll<HTMLElement>(".composer-call-slot")) {
    if (slot.offsetParent === null || slot.dataset.shown === "false" || !slot.querySelector("[data-live-call-button]")) continue;
    const box = slot.getBoundingClientRect();
    return { x: box.right - 14, y: box.top + box.height / 2 };
  }
  return null;
}

/**
 * The call: one piece of glass floating above the composer, in every chat. It lifts out of the composer's call button
 * and is the same object throughout: a bar (the bot, what the call is doing, mute, captions, settings, hang up) that
 * grows upward into captions or settings, recedes to a small capsule when the pointer is away, and settles back into
 * the button when the call ends.
 */
export function LiveCallBar({
  bots,
  selectedBotId,
  chat,
  onOpenChat,
  onOpenMessage,
}: {
  bots: readonly BotView[];
  /** The bot whose chat is on screen (the call is "away" in any other). */
  selectedBotId?: string;
  /** What's on screen, so the bar finds the composer again when it changes. */
  chat?: string | null;
  onOpenChat?: (bot: BotView) => void;
  onOpenMessage?: (bot: BotView, messageId: string) => void;
}) {
  const bar = useShownCall();
  const call = bar?.call;
  const phase = bar?.phase;
  const anchor = useRef<HTMLDivElement>(null);
  const glass = useRef<HTMLElement>(null);
  const [captions, setCaptions] = useState(false);
  const [settings, setSettings] = useState(false);
  const [awake, setAwake] = useState(true);
  const [beat, setBeat] = useState<LiveCallWork | null>(null);

  const active = phase === "on" && !!call && onCall(call.status);
  const live = active && call.status === "live";
  const failed = phase === "on" && call?.status === "error";
  const over = !!bar && bar.length !== null;
  const bot = bots.find((b) => b.id === call?.botId);
  const here = !!call && call.botId === selectedBotId;
  const muted = !!call?.muted;
  const provider = call?.provider ?? "openai";
  const { face, meter } = useLevels(live, muted);

  // The bar keeps to the composer: just above it, centered on it, no wider than it.
  useLayoutEffect(() => {
    const el = anchor.current;
    const host = el?.parentElement;
    if (!el || !host || !bar) return;
    const surface = [...host.querySelectorAll<HTMLElement>("[data-prompt-surface]")].find((s) => s.offsetParent !== null);
    const place = () => {
      const page = host.getBoundingClientRect();
      const box = surface?.isConnected && surface.offsetParent !== null ? surface.getBoundingClientRect() : null;
      el.style.setProperty("--live-call-x", `${Math.round(box ? box.left + box.width / 2 - page.left : page.width / 2)}px`);
      el.style.setProperty("--live-call-bottom", `${Math.round((box ? page.bottom - box.top + GAP : 56) * 2) / 2}px`);
      el.style.setProperty("--live-call-width", `${Math.min(WIDTH, Math.max(280, (box?.width ?? page.width) - 24))}px`);
    };
    place();
    const sized = new ResizeObserver(place);
    sized.observe(host);
    if (surface) sized.observe(surface);
    return () => sized.disconnect();
  }, [!!bar, chat, selectedBotId]);

  // The chat makes room: the newest message rests above the bar, never under it.
  const roomy = !!bar && phase !== "leaving";
  useLayoutEffect(() => {
    const host = anchor.current?.parentElement;
    if (!host) return;
    host.toggleAttribute("data-live-call-easing", true);
    host.style.setProperty("--live-call-inset", roomy ? `${INSET}px` : "0px");
    const done = setTimeout(() => host.removeAttribute("data-live-call-easing"), 700);
    return () => clearTimeout(done);
  }, [roomy]);

  // A call's captions and settings are that call's.
  useEffect(() => {
    if (active) return;
    setCaptions(false);
    setSettings(false);
  }, [active]);

  // A result landing is said for a moment on the second line.
  const seen = useRef<Map<string, boolean> | null>(null);
  const work = call?.work;
  useEffect(() => {
    if (!active || !work) {
      seen.current = null;
      setBeat(null);
      return;
    }
    const first = seen.current === null;
    const known = (seen.current ??= new Map());
    let news: LiveCallWork | null = null;
    for (const item of work) {
      const done = item.landedAt !== null;
      if (done && known.get(item.id) === false) news = item;
      known.set(item.id, done);
    }
    // What had already happened when the bar came up isn't news.
    if (!news || first) return;
    setBeat(news);
  }, [active, work]);
  useEffect(() => {
    if (!beat) return;
    const done = setTimeout(() => setBeat(null), BEAT_MS);
    return () => clearTimeout(done);
  }, [beat]);

  // Receding: a few seconds with the pointer away and nothing to say, and the bar steps back to a small capsule.
  const pinned = !live || muted || captions || settings || !!beat || !!call?.note;
  const near = useRef(false);
  const focused = useRef(false);
  const recede = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pinnedNow = useRef(pinned);
  pinnedNow.current = pinned;
  const rest = () => {
    clearTimeout(recede.current);
    if (pinnedNow.current || near.current || focused.current) return;
    recede.current = setTimeout(() => setAwake(false), RECEDE_MS);
  };
  const wake = () => {
    clearTimeout(recede.current);
    setAwake(true);
  };
  useEffect(() => {
    if (pinned) wake();
    rest();
    return () => clearTimeout(recede.current);
  }, [pinned]);
  useEffect(() => {
    if (!live) return;
    const move = (event: PointerEvent) => {
      const box = glass.current?.getBoundingClientRect();
      if (!box) return;
      const close =
        event.clientX > box.left - NEAR && event.clientX < box.right + NEAR && event.clientY > box.top - NEAR && event.clientY < box.bottom + NEAR;
      if (close === near.current) return;
      near.current = close;
      if (close) wake();
      else rest();
    };
    const gone = () => {
      near.current = false;
      rest();
    };
    document.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", gone);
    return () => {
      document.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", gone);
      near.current = false;
    };
  }, [live]);

  // Captions fold by themselves when you start typing; settings close on a click anywhere else.
  useEffect(() => {
    if (!captions) return;
    const typed = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-prompt-surface]")) setCaptions(false);
    };
    document.addEventListener("input", typed);
    return () => document.removeEventListener("input", typed);
  }, [captions]);
  useEffect(() => {
    if (!settings) return;
    const pressed = (event: PointerEvent) => {
      if (event.target instanceof Node && !glass.current?.contains(event.target)) setSettings(false);
    };
    document.addEventListener("pointerdown", pressed, true);
    return () => document.removeEventListener("pointerdown", pressed, true);
  }, [settings]);

  // The lift-out and the settle: the glass starts as the composer's call button and ends as it.
  const born = useRef(false);
  useLayoutEffect(() => {
    const el = glass.current;
    const host = anchor.current?.parentElement;
    if (!bar) born.current = false;
    if (!el || !host || !phase) return;
    const entering = !born.current;
    born.current = true;
    if (!entering && phase !== "leaving") return;
    const spot = here ? callButtonSpot(host) : null;
    const box = el.getBoundingClientRect();
    const home = { width: `${box.width}px`, height: `${box.height}px`, borderRadius: getComputedStyle(el).borderRadius, translate: "-50% 0" };
    if (!spot || reducedMotion()) {
      el.dataset.flight = "fade";
      const fade = [{ opacity: 0, scale: reducedMotion() ? 1 : 0.92 }, { opacity: 1, scale: 1 }];
      el.animate(entering ? fade : fade.reverse(), { duration: entering ? 260 : 200, easing: "ease-out", fill: "both" });
      return;
    }
    const seed = {
      width: "28px",
      height: "28px",
      borderRadius: "14px",
      translate: `calc(-50% + ${spot.x - (box.left + box.width / 2)}px) ${spot.y + 14 - box.bottom}px`,
    };
    el.dataset.flight = entering ? "out" : "in";
    const flight = el.animate(entering ? [seed, home] : [home, seed], {
      duration: entering ? 620 : LEAVE_MS - 40,
      easing: entering ? SPRING : "cubic-bezier(0.5, 0, 0.2, 1)",
      fill: entering ? "backwards" : "forwards",
    });
    if (entering) void flight.finished.then(() => delete el.dataset.flight, () => undefined);
  }, [!!bar, phase]);

  if (!bar || !call) return <div className="live-call-bar" ref={anchor} />;

  const color = bot?.color || FALLBACK_COLOR;
  const name = call.botName ?? bot?.name ?? "Bot";
  const panel = !active ? null : settings ? "settings" : captions ? "captions" : null;
  const small = over || (active && !pinned && !awake);
  const size = small ? "small" : panel === "settings" ? "settings" : panel === "captions" ? "open" : "bar";

  // The second line: what the call is doing, in as few words as it takes.
  const [problem, advice] = failed ? splitError(call.error) : [null, null];
  const status: { id: string; head: "meter" | "check" | null; text: ReactNode; said: string } = over
    ? { id: "ended", head: null, text: `Call ended · ${elapsed(bar.length ?? 0)}`, said: "Call ended" }
    : failed
      ? { id: `error:${advice}`, head: null, text: advice, said: call.error ?? "" }
      : beat && panel !== "captions"
        ? {
            id: `landed:${beat.id}`,
            head: "check",
            text: beat.title,
            said: `In the chat: ${beat.title}`,
          }
        : call.note
          ? { id: `note:${call.note}`, head: null, text: call.note, said: call.note }
          : call.status === "reconnecting"
            ? { id: "reconnecting", head: null, text: "Reconnecting…", said: "Reconnecting" }
            : call.status === "connecting" || !call.startedAt
              ? { id: "connecting", head: null, text: "Connecting…", said: "Connecting" }
              : muted
                ? { id: "muted", head: null, text: "Muted", said: "Muted" }
                : { id: "time", head: "meter", text: <Timer startedAt={call.startedAt} />, said: "" };

  // The bot's side of the bar is a way back: to the result that just landed, or to the call's chat from another.
  // (With captions open the work has its own row, so the line stays the timer.)
  const landed = beat && panel !== "captions" && beat.messageId && bot ? beat.messageId : null;
  const go = !bot || !active ? null : landed ? () => onOpenMessage?.(bot, landed) : !here ? () => onOpenChat?.(bot) : null;
  const goLabel = landed ? "Show the result in the chat" : `Back to ${name}'s chat`;

  return (
    <div
      className="live-call-bar"
      data-live-call-bar=""
      data-phase={phase}
      data-status={over ? "ended" : call.status}
      ref={anchor}
      style={{ "--live-call-accent": color } as CSSProperties}
    >
      <section
        aria-label={`Call with ${name}`}
        className="live-call-glass electron-no-drag"
        data-away={!here}
        data-size={size}
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return;
          focused.current = false;
          rest();
        }}
        onClick={small && active ? wake : undefined}
        // Receded, the buttons are away: the capsule itself takes the keyboard, and wakes with it.
        tabIndex={small && active && here ? 0 : undefined}
        onFocus={(event) => {
          // A click isn't the keyboard arriving: the pointer already keeps the bar up while it's near.
          if (!event.target.matches(":focus-visible")) return;
          focused.current = true;
          wake();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !panel) return;
          event.stopPropagation();
          if (settings) setSettings(false);
          else setCaptions(false);
        }}
        ref={glass}
      >
        <span aria-hidden className="live-call-seed" style={{ backgroundColor: color }}>
          <LiveBars />
        </span>
        <div className="live-call-upper">
          <Pane glass={glass} name="--live-call-open" shown={panel === "captions"}>
            <LiveCaptions botName={name} lines={call.transcript} live />
            <Works bot={bot} onOpenMessage={onOpenMessage} work={call.work} />
          </Pane>
          <Pane glass={glass} name="--live-call-settings" shown={panel === "settings"}>
            <LiveCallSettings key={provider} provider={provider} />
          </Pane>
        </div>
        <Identity
          error={problem}
          face={face}
          glass={glass}
          go={go}
          goLabel={goLabel}
          meter={meter}
          mode={failed || over ? "still" : call.status === "live" ? "idle" : "connecting"}
          bot={bot}
          name={name}
          status={status}
        />
        <div className="live-call-controls" data-shown={active} inert={!active || small}>
          <GlassButton
            disabled={!live}
            label={muted ? "Unmute" : "Mute"}
            onClick={() => setLiveCallMuted(!muted)}
            pressed={muted}
            tone="fill"
          >
            <MicGlyph off={muted} />
          </GlassButton>
          <GlassButton
            label={captions && !settings ? "Hide captions" : "Show captions"}
            onClick={() => {
              setCaptions(settings ? true : !captions);
              setSettings(false);
            }}
            pressed={captions && !settings}
          >
            <Captions aria-hidden size={18} strokeWidth={1.8} />
          </GlassButton>
          <GlassButton label={settings ? "Hide settings" : "Settings"} onClick={() => setSettings(!settings)} pressed={settings}>
            <Ellipsis aria-hidden size={18} strokeWidth={2.2} />
          </GlassButton>
          <GlassButton label="End call" onClick={() => endLiveCall()} tone="end">
            <PhoneDownGlyph />
          </GlassButton>
        </div>
        <div className="live-call-controls" data-shown={failed} inert={!failed}>
          {bot ? (
            <button className="live-call-control live-call-retry" onClick={() => void startLiveCall(bot)} type="button">
              Try again
            </button>
          ) : null}
          <GlassButton label="Dismiss" onClick={dismissLiveCallError}>
            <X aria-hidden size={17} strokeWidth={2} />
          </GlassButton>
        </div>
        <span aria-live="polite" className="sr-only" role={failed ? "alert" : "status"}>
          {status.said}
        </span>
      </section>
    </div>
  );
}

/** "The call dropped. Check your connection and try again." → what happened, and what to do about it. */
function splitError(error: string | null): [string, string | null] {
  const text = (error ?? "").trim() || "The call dropped.";
  const cut = /^.+?[.!?](?=\s+\S)/.exec(text)?.[0];
  return cut ? [cut, text.slice(cut.length).trim()] : [text, null];
}

/** One of the things the glass grows upward into. It keeps its content while it folds, then lets it go. */
function Pane({
  glass,
  name,
  shown,
  children,
}: {
  glass: RefObject<HTMLElement | null>;
  name: string;
  shown: boolean;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(shown);
  if (shown && !mounted) setMounted(true);
  const inner = useMeasured<HTMLDivElement>(glass, name, "height", mounted);
  useEffect(() => {
    if (shown || !mounted) return;
    const gone = setTimeout(() => setMounted(false), 520);
    return () => clearTimeout(gone);
  }, [shown, mounted]);
  if (!mounted) return null;
  return (
    <div className="live-call-pane" data-shown={shown} inert={!shown}>
      <div ref={inner}>{children}</div>
    </div>
  );
}

/** The work the call handed off, newest last: on its way, then done and a click from its result. */
function Works({
  work,
  bot,
  onOpenMessage,
}: {
  work: readonly LiveCallWork[];
  bot?: BotView;
  onOpenMessage?: (bot: BotView, messageId: string) => void;
}) {
  if (!work.length) return null;
  return (
    <ul aria-label="Handed off on this call" className="live-call-works">
      {work.slice(-3).map((item) => {
        const done = item.landedAt !== null;
        const id = item.messageId;
        return (
          <li key={item.id}>
            <button className="live-call-work" data-done={done} disabled={!done || !id || !bot} onClick={() => bot && id && onOpenMessage?.(bot, id)} type="button">
              <WorkMark done={done} />
              <span className="live-call-work-title">{item.title}</span>
              <span className="sr-only">{done ? ", in the chat" : ", in progress"}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The bot's side of the bar: its robot, its name, and under the name the line that carries the call's state. The
 * robot is the voice (it swells as the bot speaks); the three bars before the timer are the caller's mic.
 */
function Identity({
  bot,
  name,
  mode,
  status,
  error,
  go,
  goLabel,
  face,
  meter,
  glass,
}: {
  bot?: BotView;
  name: string;
  mode: "still" | "idle" | "connecting";
  status: { id: string; head: "meter" | "check" | null; text: ReactNode };
  error: string | null;
  go: (() => void) | null;
  goLabel: string;
  face: RefObject<HTMLSpanElement | null>;
  meter: RefObject<HTMLSpanElement | null>;
  glass: RefObject<HTMLElement | null>;
}) {
  const nameBox = useMeasured<HTMLSpanElement>(glass, "--live-call-name", "width", true);
  const statusBox = useMeasured<HTMLSpanElement>(glass, "--live-call-status", "width", true);
  return (
    <div
      aria-label={go ? goLabel : undefined}
      className="live-call-id"
      data-go={!!go}
      onClick={go ?? undefined}
      onKeyDown={
        go
          ? (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              go();
            }
          : undefined
      }
      role={go ? "button" : undefined}
      tabIndex={go ? 0 : undefined}
    >
      <span className="live-call-face">
        <span ref={face}>
          <BotAvatar bot={bot} className="size-[32px]" mode={mode} />
        </span>
      </span>
      <span className="live-call-text" data-lines={status.text ? 2 : 1}>
        <span className="live-call-name" ref={nameBox}>
          <Swap id={error ?? "name"}>{error ?? name}</Swap>
        </span>
        <span aria-hidden className="live-call-status" data-live-call-status="" ref={statusBox}>
          <span className="live-call-head" data-kind={status.head ?? "none"}>
            <span className="live-call-meter" ref={meter}>
              <i />
              <i />
              <i />
            </span>
            <span className="live-call-mark" data-done={status.head === "check"}>
              <CheckGlyph />
            </span>
          </span>
          <Swap id={status.id}>{status.text}</Swap>
        </span>
      </span>
    </div>
  );
}

/** In the sidebar, on the row of the bot you're on a call with: a small moving mark and how long it's been. */
export function LiveCallBadge({ botId, color }: { botId: string; color?: string }) {
  const call = useLiveCall();
  const here = call.botId === botId && onCall(call.status);
  const now = useNow(here && call.status === "live");
  if (!here) return null;
  return (
    <span className="live-call-badge" data-live-call-badge="" style={{ color: color || FALLBACK_COLOR }}>
      <LiveBars className="live-bars-small" moving={call.status === "live" && !call.muted} />
      {call.status === "live" && call.startedAt ? elapsed(now - call.startedAt) : "…"}
      <span className="sr-only"> on a call</span>
    </span>
  );
}
