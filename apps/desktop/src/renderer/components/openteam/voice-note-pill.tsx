import { BotMicIcon } from "../ai-elements/composer-icons";

const duration = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * A voice note on its way. The server transcribes it into the message, so until then
 * the row shows the recording itself; the delivered message holds the transcript.
 */
export function VoiceNotePill({ durationMs }: { durationMs: number }) {
  return (
    <div
      aria-label={`Voice note, ${duration(durationMs)}`}
      className="voice-note-pill inline-flex h-9 max-w-full items-center gap-2 rounded-full border border-black/10 bg-background pl-2.5 pr-3.5 dark:border-white/15"
      data-voice-note-pill=""
      role="img"
    >
      <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-[#f0f0f0] dark:bg-[#2c2c2c]">
        <BotMicIcon className="size-3 text-foreground-secondary" />
      </span>
      <span className="text-[13px] font-medium leading-5">Voice note</span>
      <span className="text-[13px] leading-5 tabular-nums text-muted-foreground">
        {duration(durationMs)}
      </span>
    </div>
  );
}
