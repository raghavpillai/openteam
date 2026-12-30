import { X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { Button } from "./button";
import "./notice.css";

type NoticeAction = {
  label: string;
  onClick: () => void;
  /** Shown with a spinner while the action runs. */
  busyLabel?: string;
};

type NoticeContent = {
  /** Which step the notice is on. Moving to another step crossfades the content. */
  stage: string;
  title: string;
  description: string;
  progress?: ReactNode;
  secondary?: NoticeAction;
  action?: NoticeAction;
};

const STAGE_MOTION = { duration: 220, easing: "ease-out" };
const HEIGHT_MOTION = { duration: 260, easing: "cubic-bezier(.22, 1, .36, 1)" };

/** A thin bar and its percentage, or a moving bar when the amount isn't known. */
export function NoticeProgress({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="mt-3 flex h-4 items-center gap-2.5 pr-0.5">
      <div
        aria-label={label}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={value ?? undefined}
        className="h-1 flex-1 overflow-hidden rounded-full bg-subtle"
        role="progressbar"
      >
        <div
          className="notice-progress-fill"
          data-indeterminate={value === null || undefined}
          style={value === null ? undefined : { transform: `scaleX(${value / 100})` }}
        />
      </div>
      {value === null ? null : (
        // The toaster is a live region; the bar carries the value without reading out every tick.
        <span aria-hidden="true" className="w-8 text-right text-[12.5px] tabular-nums text-muted-foreground">
          {value}%
        </span>
      )}
    </div>
  );
}

function NoticeCard({
  action,
  description,
  onClose,
  progress,
  secondary,
  stage,
  title,
}: NoticeContent & { onClose: () => void }) {
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const presented = useRef(stage);
  const settledHeight = useRef<number | null>(null);
  const growFrom = useRef<number | null>(null);
  const motion = useRef<Animation | null>(null);

  // New content changes the card's height, which would make its top edge jump. Sonner measures the
  // toast in its own layout effect, after this one, so the card is at its real height until then.
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const shown = motion.current ? element.offsetHeight : settledHeight.current;
    motion.current?.cancel();
    motion.current = null;
    const next = element.offsetHeight;
    settledHeight.current = next;
    growFrom.current = shown !== null && shown !== next ? shown : null;
  });
  useEffect(() => {
    const from = growFrom.current;
    const element = card.current;
    growFrom.current = null;
    const moved = presented.current !== stage;
    presented.current = stage;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (moved) body.current?.animate([{ opacity: 0 }, { opacity: 1 }], STAGE_MOTION);
    if (from === null || !element) return;
    const animation = element.animate(
      [{ height: `${from}px` }, { height: `${settledHeight.current}px` }],
      HEIGHT_MOTION
    );
    motion.current = animation;
    animation.onfinish = () => {
      if (motion.current === animation) motion.current = null;
    };
  });

  return (
    // Sonner starts a swipe from any press that isn't on a button, including one on a button's icon.
    <div className="notice [&_button_*]:pointer-events-none" ref={card}>
      <div
        className="pb-3 pl-[15px] pr-3 pt-[13px]"
        key={stage}
        ref={body}
      >
        <p className="pr-7 text-[13px] font-medium leading-[18px]">{title}</p>
        <p className="mt-0.5 line-clamp-4 text-pretty text-[12.5px] leading-[17px] text-muted-foreground">
          {description}
        </p>
        {progress}
        {action || secondary ? (
          <div className="mt-[11px] flex justify-end gap-1">
            {secondary ? (
              <Button
                className="rounded-[8px] text-[12.5px] font-normal"
                onClick={secondary.onClick}
                size="xs"
                type="button"
                variant="subtle"
              >
                {secondary.label}
              </Button>
            ) : null}
            {action ? (
              <Button
                className="rounded-[8px] px-3 text-[12.5px] font-normal shadow-none"
                loading={Boolean(action.busyLabel)}
                loadingLabel={action.busyLabel}
                loadingSize={16}
                onClick={action.onClick}
                size="xs"
                type="button"
              >
                {action.label}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <button
        aria-label="Dismiss"
        className="absolute right-2 top-2.5 grid size-6 place-items-center rounded-[7px] text-muted-foreground outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClose}
        type="button"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * Show, or update in place, a notice that stays until it is dealt with or dismissed. Its buttons
 * leave it open. `onDismiss` also runs after `toast.dismiss(id)`, not only when the user closes it.
 */
export function showNotice(id: string, content: NoticeContent, onDismiss?: () => void) {
  toast.custom(() => <NoticeCard {...content} onClose={() => toast.dismiss(id)} />, {
    id,
    className: "notice-toast",
    duration: Number.POSITIVE_INFINITY,
    onDismiss,
  });
}
