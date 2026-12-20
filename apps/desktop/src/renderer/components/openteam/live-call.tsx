import type { BotView } from "@openteam/contracts";
import { Captions, Mic, MicOff, Phone, PhoneOff, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "../../lib/cn";
import {
  dismissLiveCallError,
  endLiveCall,
  liveCallState,
  setLiveCallMuted,
  startLiveCall,
  subscribeLiveCall,
} from "../../lib/live/live-call";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

export const useLiveCall = () => useSyncExternalStore(subscribeLiveCall, liveCallState, liveCallState);

/** Starts (or ends) a Live voice call with this bot. */
export function LiveCallButton({ bot }: { bot: BotView }) {
  const call = useLiveCall();
  const here =
    call.botId === bot.id && (call.status === "connecting" || call.status === "live" || call.status === "reconnecting");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={here ? `End call with ${bot.name}` : `Call ${bot.name}`}
          className={cn(
            "electron-no-drag pointer-events-auto ml-1 shrink-0 rounded-full",
            here ? "text-red-500 hover:text-red-600" : "text-foreground-tertiary"
          )}
          data-live-call-button=""
          onClick={() => (here ? endLiveCall() : void startLiveCall(bot))}
          size="icon-sm"
          variant="ghost"
        >
          {here ? <PhoneOff className="size-4" /> : <Phone className="size-4" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{here ? "End call" : "Start a live call"}</TooltipContent>
    </Tooltip>
  );
}

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The call so far, newest at the bottom, under the pill. */
function LiveTranscript({ botName, lines }: { botName: string; lines: { who: string; text: string }[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A block body: newer Chromium returns a promise from scrollIntoView, which an effect mustn't return.
    end.current?.scrollIntoView({ block: "end" });
  }, [lines.length]);
  return (
    <div
      className="pointer-events-auto mt-2 max-h-64 w-[min(28rem,100%)] overflow-y-auto rounded-2xl border-[0.5px] border-border bg-[var(--conversation-surface)] px-3 py-2 text-[13px] leading-snug shadow-[var(--conversation-pill-shadow)]"
      data-live-transcript=""
    >
      {lines.length ? (
        lines.map((line, i) => (
          <p className="py-0.5" key={i}>
            <span className="font-medium text-foreground-secondary">
              {line.who === "caller" ? "You" : botName}:{" "}
            </span>
            {line.text}
          </p>
        ))
      ) : (
        <p className="py-0.5 text-foreground-tertiary">Nothing said yet.</p>
      )}
      <div ref={end} />
    </div>
  );
}

/** The in-call pill: who you're talking to, how long, transcript, mute and hang up. Stays up across chats. */
export function LiveCallBar() {
  const call = useLiveCall();
  const [showTranscript, setShowTranscript] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (call.status !== "live") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [call.status]);
  if (call.status === "idle") return null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none absolute inset-x-0 top-12 z-30 flex flex-col items-center px-4"
      data-live-call-bar=""
      data-status={call.status}
    >
      <div className="pointer-events-auto flex h-10 max-w-full items-center gap-2 rounded-full border-[0.5px] border-border bg-[var(--conversation-surface)] pl-3 pr-1 text-[13px] shadow-[var(--conversation-pill-shadow)]">
        {call.status === "error" ? (
          <>
            <span className="min-w-0 truncate text-red-500">{call.error}</span>
            <Button
              aria-label="Dismiss"
              className="rounded-full text-foreground-tertiary"
              onClick={dismissLiveCallError}
              size="icon-sm"
              variant="ghost"
            >
              <X className="size-4" />
            </Button>
          </>
        ) : (
          <>
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                call.status === "connecting" || call.status === "reconnecting"
                  ? "animate-pulse bg-amber-400"
                  : call.speaking
                    ? "animate-pulse bg-emerald-500"
                    : call.listening
                      ? "bg-sky-500"
                      : "bg-emerald-500/70"
              )}
            />
            <span className="min-w-0 truncate font-medium">{call.botName}</span>
            <span className="shrink-0 tabular-nums text-foreground-tertiary">
              {call.note
                ? call.note
                : call.status === "connecting"
                  ? "Connecting…"
                  : call.status === "reconnecting"
                    ? "Reconnecting…"
                    : call.startedAt
                      ? elapsed(now - call.startedAt)
                      : ""}
            </span>
            <Button
              aria-label={showTranscript ? "Hide transcript" : "Show transcript"}
              aria-pressed={showTranscript}
              className={cn(
                "rounded-full",
                showTranscript ? "text-foreground" : "text-foreground-secondary"
              )}
              onClick={() => setShowTranscript(!showTranscript)}
              size="icon-sm"
              variant="ghost"
            >
              <Captions className="size-4" />
            </Button>
            <Button
              aria-label={call.muted ? "Unmute" : "Mute"}
              aria-pressed={call.muted}
              className={cn("rounded-full", call.muted ? "text-red-500" : "text-foreground-secondary")}
              disabled={call.status !== "live"}
              onClick={() => setLiveCallMuted(!call.muted)}
              size="icon-sm"
              variant="ghost"
            >
              {call.muted ? <MicOff className="size-4" /> : <Mic className="size-4" />}
            </Button>
            <Button
              aria-label="End call"
              className="size-8 rounded-full"
              onClick={() => endLiveCall()}
              size="icon-sm"
              variant="danger"
            >
              <PhoneOff className="size-4" />
            </Button>
          </>
        )}
      </div>
      {showTranscript && call.status !== "error" ? (
        <LiveTranscript botName={call.botName ?? "Bot"} lines={call.transcript} />
      ) : null}
    </div>
  );
}
