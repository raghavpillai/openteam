import type { BotView } from "@openteam/contracts";
import {
  LIVE_LANGUAGES,
  LIVE_SPEEDS,
  type LiveProvider,
  liveLanguageName,
  liveVoices,
} from "@openteam/live";
import { Check, ChevronsUpDown, MessageCircleMore, Mic, MicOff, Phone, Settings, X } from "lucide-react";
import {
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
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

/**
 * The call as the dock shows it. A call that ends stays up for a moment as "Call ended", like hanging up a phone, and
 * then the dock leaves; the chat's header takes its title back as it goes.
 */
type ShownCall = { call: LiveCallState; phase: "on" | "ended" | "leaving"; length: number | null };
const ENDED_MS = 1300;
const LEAVE_MS = 280;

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

/** Whether the call dock is in this bot's chat, where it takes the header title's place. */
export const useLiveCallWith = (botId: string | undefined) => {
  const dock = useShownCall();
  return !!botId && !!dock && dock.phase !== "leaving" && dock.call.botId === botId;
};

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
 * Starts a call from the composer, where the send button sits once there's something to send. It folds away during a
 * call: the call's own controls are up then.
 */
export function LiveCallButton({ bot }: { bot: BotView }) {
  const call = useLiveCall();
  const hidden = call.status !== "idle" && call.status !== "error";
  return (
    <span className="live-call-start-slot" data-hidden={hidden || undefined}>
      <Tooltip>
        <TooltipTrigger asChild>
          <ButtonPrimitive
            aria-hidden={hidden || undefined}
            aria-label={`Start a call with ${bot.name}`}
            className="live-call-start grid size-7 place-items-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            data-live-call-button=""
            disabled={hidden}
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

const BAR = 2;
const STEP = 4;
const SAMPLE_MS = 62;
/** RMS level → 0..1, so quiet speech still moves the bars and loud speech doesn't clip them flat. */
const loudness = (rms: number) => Math.min(1, Math.sqrt(Math.max(0, rms) * 7));
const ramp = (value: number, from: number, to: number) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/**
 * What the call sounds like, gliding right to left: the bot's voice as bars in its color, the caller's as a low
 * ripple, silence as a dotted line that holds still. Before the call is up, a pulse runs along the dots. Drawn from
 * the audio levels every frame, outside React; `onLevel` gets the bot's voice level for whatever moves with it.
 */
function LiveWave({
  color,
  status,
  muted,
  onLevel,
  className,
}: {
  color: string;
  status: string;
  muted: boolean;
  onLevel?: (level: number) => void;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef({ color, status, muted, onLevel });
  input.current = { color, status, muted, onLevel };
  useEffect(() => {
    const el = canvas.current;
    const context = el?.getContext("2d");
    if (!el || !context) return;
    let width = 0;
    let height = 0;
    let paint = () => {};
    const size = () => {
      const scale = window.devicePixelRatio || 1;
      width = el.clientWidth;
      height = el.clientHeight;
      el.width = Math.max(1, Math.round(width * scale));
      el.height = Math.max(1, Math.round(height * scale));
      context.setTransform(scale, 0, 0, scale, 0, 0);
      // Sizing a canvas wipes it, and this runs after the frame's drawing: draw again or the frame goes out blank.
      paint();
    };
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    // Newest last. Each is a moment of the call: how loud the bot was, and the caller.
    const past: { voice: number; mic: number }[] = [];
    let sounding = 0;
    let phase = 0;
    let voice = 0;
    let mic = 0;
    let live = input.current.status === "live" ? 1 : 0;
    let dialing = 0;
    let glow = 0;
    let neutral = getComputedStyle(el).color;
    let checked = 0;
    let last = performance.now();
    let frame = 0;
    const loud = (sample: { voice: number; mic: number }) => sample.voice > 0.1 || sample.mic > 0.12;
    const bar = (x: number, sample: { voice: number; mic: number }, alpha: number, tint: string) => {
      const speaking = sample.voice >= sample.mic ? ramp(sample.voice, 0.08, 0.22) : 0;
      const hearing = sample.mic > sample.voice ? ramp(sample.mic, 0.1, 0.24) : 0;
      const tall = BAR + speaking * (3 + sample.voice * 21) + hearing * (1.5 + sample.mic * 8);
      const y = (height - tall) / 2;
      if (speaking < 1) {
        context.globalAlpha = alpha * (1 - speaking) * (0.26 + hearing * 0.46);
        context.fillStyle = neutral;
        context.beginPath();
        context.roundRect(x, y, BAR, tall, BAR / 2);
        context.fill();
      }
      if (speaking > 0) {
        context.globalAlpha = alpha * speaking;
        context.fillStyle = tint;
        context.beginPath();
        context.roundRect(x, y, BAR, tall, BAR / 2);
        context.fill();
      }
    };
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dt = Math.min(80, now - last);
      last = now;
      const { color: tint, status: callStatus, muted: micOff, onLevel: level } = input.current;
      const up = callStatus === "live";
      if (now - checked > 600) {
        checked = now;
        neutral = getComputedStyle(el).color;
      }
      const levels = up ? liveCallLevels() : { voice: 0, mic: 0 };
      // Quick to rise with a syllable, slower to fall, as a voice trails off.
      const toward = (from: number, to: number) => from + (to - from) * (1 - Math.exp(-dt / (to > from ? 34 : 150)));
      voice = toward(voice, loudness(levels.voice));
      mic = toward(mic, micOff ? 0 : loudness(levels.mic));
      live += ((up ? 1 : 0) - live) * (1 - Math.exp(-dt / 170));
      const dial = callStatus === "connecting" || callStatus === "reconnecting";
      dialing += ((dial ? 1 : 0) - dialing) * (1 - Math.exp(-dt / 170));
      const now_ = { voice, mic };
      // Silence doesn't scroll: a line of dots moving for nothing is noise.
      if (up && (sounding > 0 || loud(now_))) phase += dt / SAMPLE_MS;
      while (phase >= 1) {
        phase -= 1;
        past.push({ ...now_ });
        if (loud(now_)) sounding += 1;
      }
      const slots = Math.ceil(width / STEP) + 2;
      while (past.length > slots) if (loud(past.shift()!)) sounding -= 1;
      paint = () => render(now, now_, tint);
      paint();

      const speaking = up && voice >= mic ? ramp(voice, 0.08, 0.5) : 0;
      const eased = glow + (speaking - glow) * (1 - Math.exp(-dt / 120));
      if (Math.abs(eased - glow) > 0.002 || (eased < 0.004 && glow !== 0)) {
        glow = eased < 0.004 ? 0 : eased;
        level?.(glow);
      }
    };
    const render = (now: number, now_: { voice: number; mic: number }, tint: string) => {
      const slots = Math.ceil(width / STEP) + 2;
      const glide = still.matches ? 0 : phase;
      context.clearRect(0, 0, width, height);
      if (live > 0.01) {
        // The moment being heard slides in at the right edge, still changing; the past keeps its shape.
        bar(width - BAR + (1 - glide) * STEP, now_, live, tint);
        for (let back = 0; back < slots; back++) {
          const sample = past[past.length - 1 - back] ?? { voice: 0, mic: 0 };
          bar(width - BAR - (back + glide) * STEP, sample, live, tint);
        }
      }
      if (dialing > 0.01) {
        // Not up yet: a pulse runs along the dots, left to right.
        const at = still.matches ? -1 : ((now % 1500) / 1500) * 1.5 - 0.25;
        for (let slot = 0; slot < slots; slot++) {
          const x = width - BAR - slot * STEP;
          const near = Math.exp(-(((x / Math.max(1, width) - at) / 0.13) ** 2));
          const tall = BAR + near * 9;
          context.globalAlpha = dialing * (0.3 + near * 0.7);
          context.fillStyle = tint;
          context.beginPath();
          context.roundRect(x, (height - tall) / 2, BAR, tall, BAR / 2);
          context.fill();
        }
      }
      context.globalAlpha = 1;
    };
    const sized = new ResizeObserver(size);
    sized.observe(el);
    size();
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      sized.disconnect();
      input.current.onLevel?.(0);
    };
  }, []);
  return <canvas aria-hidden className={cn("live-call-wave", className)} data-live-wave="" data-muted={muted} ref={canvas} />;
}

/** A short text that changes in place (the call's length, "Connecting…"): the new one fades in as its width eases over. */
function LiveLabel({
  text,
  kind,
  fit = true,
  className,
  ...rest
}: { text: string; kind: string; fit?: boolean; className?: string } & HTMLAttributes<HTMLSpanElement>) {
  const outer = useRef<HTMLSpanElement>(null);
  const inner = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (fit && outer.current && inner.current)
      outer.current.style.width = `${Math.ceil(inner.current.getBoundingClientRect().width)}px`;
  }, [fit, text]);
  return (
    <span {...rest} className={cn("live-call-label", className)} ref={outer}>
      <span key={kind} ref={inner}>
        {text}
      </span>
    </span>
  );
}

/**
 * Opens and closes by height, and keeps following its content's height while open (captions grow as people talk).
 * What's inside stays for the close, then leaves the page.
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

/** A line still being said: each word fades in as it's heard. */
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
 * What's been said, as captions: the caller's words to the right, the bot's to the left. On a call (`live`) it follows
 * the newest line, and lines and words come in as they're spoken.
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
  // Lines already there when the captions open don't make an entrance.
  const [had] = useState(lines.length);
  const length = lines.reduce((total, line) => total + line.text.length, 0);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !live || !stuck.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: settled.current ? "smooth" : "instant" });
    settled.current = true;
  }, [length, live]);
  return (
    <div
      className={cn("live-call-captions overflow-y-auto px-4 py-3 text-[13.5px] leading-[1.45]", className)}
      data-live-transcript=""
      onScroll={(event) => {
        const el = event.currentTarget;
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
      }}
      ref={scroller}
    >
      {lines.length ? (
        lines.map((line, i) => {
          const caller = line.who === "caller" || line.who === "Caller";
          return (
            <p
              className={cn(
                "live-call-line py-1.5",
                caller ? "ml-12 text-right text-foreground-tertiary" : "mr-12 text-foreground"
              )}
              data-new={live && i >= had ? "" : undefined}
              key={i}
            >
              <span className="sr-only">{caller ? "You" : line.who && line.who !== "assistant" ? line.who : botName}: </span>
              {live && i >= lines.length - 2 ? <Words text={line.text} /> : line.text}
            </p>
          );
        })
      ) : (
        <p className="py-3 text-center text-foreground-tertiary">Nothing said yet</p>
      )}
    </div>
  );
}

/** Pace, voice and language, changed without leaving the call: a pace or voice picked here applies right away. */
function LiveCallOptions({ provider, color }: { provider: LiveProvider; color: string }) {
  const [speed, setSpeed] = useState(liveSpeed);
  const [voice, setVoice] = useState(() => liveVoice(provider));
  const [language, setLanguage] = useState(liveLanguage);
  const voices = liveVoices(provider);
  const last = LIVE_SPEEDS.length - 1;
  const at = Math.max(
    0,
    LIVE_SPEEDS.findIndex((s) => s.value === speed)
  );
  const pick = (index: number) => {
    const next = LIVE_SPEEDS[Math.max(0, Math.min(last, index))]!;
    if (next.value === speed) return;
    setSpeed(next.value);
    setLiveSpeed(next.value);
  };
  // Press or drag along the track: the thumb goes to the nearest stop.
  const reach = (event: ReactPointerEvent<HTMLDivElement>) => {
    const track = event.currentTarget.getBoundingClientRect();
    pick(Math.round(((event.clientX - track.left - 14) / Math.max(1, track.width - 28)) * last));
  };
  return (
    <div className="live-call-captions max-h-[min(340px,60vh)] overflow-y-auto px-4 pb-4 pt-3.5 text-[13px]">
      <div className="flex items-center gap-3">
        <span className="w-[64px] shrink-0 text-foreground-secondary">Speed</span>
        <div
          aria-label="Speaking speed"
          aria-valuemax={last}
          aria-valuemin={0}
          aria-valuenow={at}
          aria-valuetext={LIVE_SPEEDS[at]!.label}
          className="live-call-speed"
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" || event.key === "ArrowUp") pick(at + 1);
            else if (event.key === "ArrowLeft" || event.key === "ArrowDown") pick(at - 1);
            else return;
            event.preventDefault();
          }}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            reach(event);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) reach(event);
          }}
          role="slider"
          tabIndex={0}
        >
          <span
            className="live-call-speed-fill"
            style={{ backgroundColor: color, width: `calc(28px + (100% - 28px) * ${at / last})` }}
          >
            <span />
          </span>
          {LIVE_SPEEDS.map((option, i) => (
            <i data-passed={i < at} key={option.value} />
          ))}
        </div>
        <LiveLabel
          className="w-[56px] shrink-0 justify-end text-foreground"
          fit={false}
          kind={LIVE_SPEEDS[at]!.label}
          text={LIVE_SPEEDS[at]!.label}
        />
      </div>
      <div aria-label="Voice" className="mt-3.5 grid grid-cols-2 gap-1.5" role="radiogroup">
        {voices.map((name, i) => {
          const selected = name === voice;
          return (
            <button
              aria-checked={selected}
              className={cn(
                "live-call-voice flex h-10 items-center justify-between rounded-[14px] border-[0.5px] px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                selected
                  ? "border-transparent bg-foreground/[0.09] text-foreground"
                  : "border-border text-foreground-secondary hover:bg-foreground/[0.04] hover:text-foreground"
              )}
              key={name}
              onClick={() => {
                setVoice(name);
                setLiveVoice(name, provider);
              }}
              role="radio"
              style={{ animationDelay: `${Math.min(i, 9) * 16}ms` }}
              type="button"
            >
              <span className="truncate capitalize">{name}</span>
              {selected ? <Check className="live-call-check size-3.5 shrink-0" style={{ color }} strokeWidth={2.6} /> : null}
            </button>
          );
        })}
      </div>
      <label className="mt-3.5 flex items-center gap-3">
        <span className="w-[64px] shrink-0 text-foreground-secondary">Language</span>
        <span className="relative min-w-0 flex-1">
          <select
            className="h-9 w-full appearance-none rounded-[12px] border-[0.5px] border-border bg-transparent pl-3 pr-8 text-foreground outline-none transition-colors hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/40"
            onChange={(event) => {
              setLanguage(event.target.value);
              setLiveLanguage(event.target.value);
            }}
            value={language}
          >
            <option value="">Automatic</option>
            {LIVE_LANGUAGES.map((code) => (
              <option key={code} value={code}>
                {liveLanguageName(code)}
              </option>
            ))}
          </select>
          <ChevronsUpDown
            aria-hidden
            className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-tertiary"
          />
        </span>
      </label>
      <p className="mt-2 text-[12px] leading-4 text-foreground-tertiary">A new language applies from the next call.</p>
    </div>
  );
}

function DockButton({
  label,
  pressed,
  tone,
  disabled,
  onClick,
  className,
  children,
}: {
  label: string;
  pressed?: boolean;
  tone?: "danger" | "warn";
  disabled?: boolean;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <ButtonPrimitive
          aria-label={label}
          aria-pressed={pressed}
          className={cn(
            "live-call-control grid size-[40px] shrink-0 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40",
            tone === "danger"
              ? "bg-[#d92d3a] text-white hover:bg-[#c42431]"
              : tone === "warn"
                ? "bg-[#d92d3a]/[0.14] text-[#d92d3a] hover:bg-[#d92d3a]/[0.2] dark:text-[#ff6b75]"
                : pressed
                  ? "bg-foreground/[0.12] text-foreground"
                  : "bg-foreground/[0.05] text-foreground-secondary hover:bg-foreground/[0.09] hover:text-foreground",
            className
          )}
          disabled={disabled}
          onClick={onClick}
          type="button"
        >
          {children}
        </ButtonPrimitive>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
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

/**
 * The call, floating at the top of the chat: the bot and what the call sounds like, then settings, captions, mute and
 * hang up. It takes the header title's place in the bot's own chat and sits under the header everywhere else, so the
 * call stays in reach while you read, type or move between chats.
 */
export function LiveCallDock({ bots, selectedBotId }: { bots: readonly BotView[]; selectedBotId?: string }) {
  const dock = useShownCall();
  const [panel, setPanel] = useState<"captions" | "options" | null>(null);
  const call = dock?.call;
  const active = dock?.phase === "on" && !!call && onCall(call.status);
  const now = useNow(active && call?.status === "live");
  const glow = useRef<HTMLSpanElement>(null);
  const face = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active) setPanel(null);
  }, [active]);
  if (!dock || !call) return null;
  const bot = bots.find((b) => b.id === call.botId);
  const color = bot?.color || FALLBACK_COLOR;
  const here = call.botId === selectedBotId;
  const failed = call.status === "error";
  // The call is over and says so. (One that never got through leaves as it was.)
  const over = dock.length !== null;
  // Something out of the ordinary (a transfer, a voice switch) is said in words; otherwise the sound and the time.
  const words = over
    ? `Call ended · ${elapsed(dock.length ?? 0)}`
    : (call.note ?? (call.status === "reconnecting" ? "Reconnecting…" : call.status === "connecting" ? "Connecting…" : null));
  const wordy = over || !!call.note;
  // The dock breathes with the bot's voice: a glow under it and a slight swell of the face.
  const level = (value: number) => {
    if (glow.current) glow.current.style.opacity = String(Math.min(0.6, value * 0.6));
    if (face.current) face.current.style.scale = String(1 + value * 0.07);
  };
  return (
    <div
      className={cn(
        "live-call-dock pointer-events-none absolute inset-x-0 z-30 flex justify-center px-4",
        here ? "top-[6px]" : "top-[52px]"
      )}
      data-live-call-bar=""
      data-listening={call.listening}
      data-phase={dock.phase}
      data-speaking={call.speaking}
      data-status={over ? "ended" : call.status}
    >
      <div className="live-call-shell relative w-[392px] max-w-full">
        <span aria-hidden className="live-call-glow" ref={glow} style={{ backgroundColor: color }} />
        <section
          aria-label={`Call with ${call.botName ?? "your bot"}`}
          className="live-call-card electron-no-drag pointer-events-auto relative overflow-hidden rounded-[30px] border-[0.5px] border-border bg-[var(--conversation-surface)] shadow-[0_18px_44px_-14px_rgb(0_0_0/0.32),0_2px_6px_-2px_rgb(0_0_0/0.12)]"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !panel) return;
            event.stopPropagation();
            setPanel(null);
          }}
        >
          <div className="flex h-[60px] items-center gap-[10px] pl-[14px] pr-[10px]">
            <span className="live-call-face shrink-0" ref={face}>
              <BotAvatar
                bot={bot}
                className="size-[32px]"
                mode={failed || over ? "still" : call.status === "live" ? "idle" : "connecting"}
              />
            </span>
            {failed ? (
              <>
                <p className="live-call-alert min-w-0 flex-1 text-[13px] leading-[1.3] text-foreground" role="alert">
                  {call.error}
                </p>
                <DockButton label="Dismiss" onClick={dismissLiveCallError}>
                  <X className="size-[18px]" />
                </DockButton>
              </>
            ) : (
              <>
                <div className="flex min-w-0 flex-1 items-center">
                  <LiveWave
                    className={wordy ? "live-call-wave-away" : undefined}
                    color={color}
                    muted={call.muted}
                    onLevel={level}
                    status={over ? "ended" : call.status}
                  />
                  <LiveLabel
                    aria-live="polite"
                    data-live-call-status=""
                    className={cn(
                      "text-[12px] tabular-nums",
                      wordy ? "text-foreground-secondary" : "ml-[9px] text-foreground-tertiary"
                    )}
                    kind={words ?? "time"}
                    text={words ?? (call.startedAt ? elapsed(now - call.startedAt) : "")}
                  />
                </div>
                <div className="live-call-controls flex shrink-0 items-center gap-[6px]" inert={dock.phase !== "on"}>
                  <DockButton
                    className="live-call-gear"
                    label={panel === "options" ? "Hide settings" : "Show settings"}
                    onClick={() => setPanel(panel === "options" ? null : "options")}
                    pressed={panel === "options"}
                  >
                    <Settings className="size-[18px]" strokeWidth={1.8} />
                  </DockButton>
                  <DockButton
                    label={panel === "captions" ? "Hide transcript" : "Show transcript"}
                    onClick={() => setPanel(panel === "captions" ? null : "captions")}
                    pressed={panel === "captions"}
                  >
                    <MessageCircleMore className="size-[18px]" strokeWidth={1.8} />
                  </DockButton>
                  <DockButton
                    disabled={call.status !== "live"}
                    label={call.muted ? "Unmute" : "Mute"}
                    onClick={() => setLiveCallMuted(!call.muted)}
                    pressed={call.muted}
                    tone={call.muted ? "warn" : undefined}
                  >
                    <span className="live-call-swap" data-on={call.muted}>
                      <Mic className="size-[18px]" strokeWidth={1.8} />
                      <MicOff className="size-[18px]" strokeWidth={1.8} />
                    </span>
                  </DockButton>
                  <DockButton className="live-call-hangup" label="Hang up" onClick={() => endLiveCall()} tone="danger">
                    <Phone className="size-[18px]" fill="currentColor" strokeWidth={0} />
                  </DockButton>
                </div>
              </>
            )}
          </div>
          <LiveExpander open={active && !!panel}>
            <div className="live-call-pane border-t-[0.5px] border-border" key={panel}>
              {panel === "options" ? (
                <LiveCallOptions color={color} key={call.provider ?? "openai"} provider={call.provider ?? "openai"} />
              ) : (
                <LiveCaptions
                  botName={call.botName ?? "Bot"}
                  className="max-h-[min(300px,50vh)]"
                  lines={call.transcript}
                  live
                />
              )}
            </div>
          </LiveExpander>
        </section>
      </div>
    </div>
  );
}

/** In the sidebar, on the row of the bot you're on a call with: a small moving mark and how long it's been. */
export function LiveCallBadge({ botId }: { botId: string }) {
  const call = useLiveCall();
  const here = call.botId === botId && onCall(call.status);
  const now = useNow(here && call.status === "live");
  if (!here) return null;
  return (
    <span
      className="live-call-badge inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-emerald-500 pl-[5px] pr-1.5 text-[11px] font-medium tabular-nums text-white"
      data-live-call-badge=""
    >
      <LiveBars className="live-bars-small" moving={call.status === "live" && !call.muted} />
      {call.status === "live" && call.startedAt ? elapsed(now - call.startedAt) : "…"}
      <span className="sr-only"> on a call</span>
    </span>
  );
}
