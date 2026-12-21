import { ButtonPrimitive } from "../ui/button-primitive";
import {
  type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
} from "react";
import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";
import { sendProgressRevealDelay } from "../../lib/send-progress";
import { useSendUploadFraction } from "../../lib/attachment-uploads";
import { formatOfflineDeliveryLabel } from "@openteam/product-core/timestamps";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "../ui/dropdown-menu";

type DeliveryFooterProps = {
  delivery: DurableSendRecord | null;
  sendingSinceMs: number | null;
  onCancel: (nonce: string) => Promise<unknown>;
  onDelete: (nonce: string) => Promise<unknown>;
  onResend: (nonce: string) => Promise<unknown>;
};

const subscribeOnline = (listener: () => void) => {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
};
const readOnline = () => navigator.onLine !== false;

/** True once the send has run for the reveal delay; absolute, so a remount keeps its place. */
function useSendProgressRevealed(sinceMs: number | null): boolean {
  const [revealedFor, setRevealedFor] = useState<number | null>(null);
  useEffect(() => {
    if (sinceMs === null) return;
    const delay = sendProgressRevealDelay(sinceMs, Date.now());
    if (delay === 0) {
      setRevealedFor(sinceMs);
      return;
    }
    const timer = setTimeout(() => setRevealedFor(sinceMs), delay);
    return () => clearTimeout(timer);
  }, [sinceMs]);
  return (
    sinceMs !== null &&
    (revealedFor === sinceMs || sendProgressRevealDelay(sinceMs, Date.now()) === 0)
  );
}

// Keep the last caption mounted through its collapse, but allocate space only
// while it is visible. The virtualizer measures each frame of the transition.
export const DeliveryFooter = memo(function DeliveryFooter(props: DeliveryFooterProps) {
  const online = useSyncExternalStore(subscribeOnline, readOnline, readOnline);
  const revealed = useSendProgressRevealed(props.sendingSinceMs);
  const phase = props.delivery?.phase;
  const sending =
    revealed && online && phase !== undefined && phase !== "failed" &&
    phase !== "accepted-awaiting-echo";
  // A message written offline says so until the transcript has it.
  const offlineCaption = props.delivery?.queuedAtMs != null && phase !== "failed";
  const pending =
    props.delivery != null && (phase !== "accepted-awaiting-echo" || offlineCaption);
  const expanded = phase === "failed" || sending || offlineCaption;
  const queued = phase === "queued";
  const [retained, setRetained] = useState(props.delivery);
  const clipRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const clip = clipRef.current!;
    const measure = () => setHeight(clip.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(clip);
    return () => observer.disconnect();
  }, []);
  if (pending && retained !== props.delivery) setRetained(props.delivery);
  useEffect(() => {
    if (pending) return;
    // Reduced motion has no transitionend; this also covers interrupted transitions.
    const timer = setTimeout(() => setRetained(null),
      matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 240);
    return () => clearTimeout(timer);
  }, [pending]);
  return (
    <div
      className="delivery-footer"
      data-delivery-footer=""
      style={{"--delivery-height": `${height}px`} as CSSProperties}
      data-expanded={expanded || undefined}
      data-queued={queued || undefined}
      aria-hidden={!pending || undefined}
      inert={!pending}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "height" && !pending)
          setRetained(null);
      }}
    >
      <div ref={clipRef} className="delivery-footer-clip">
        <DeliveryStatus
          {...props}
          delivery={pending ? props.delivery : retained}
          sending={pending && sending}
        />
      </div>
    </div>
  );
});

/**
 * Indeterminate while a send has nothing to upload; otherwise the share of bytes sent. A
 * voice note's upload is followed by the server transcribing it, which sweeps again.
 */
function SendingBar({ delivery }: { delivery: DurableSendRecord }) {
  const fraction = useSendUploadFraction(delivery);
  const transcribing =
    delivery.payload.voiceNote !== undefined && (fraction === undefined || fraction >= 1);
  if (fraction === undefined || transcribing) {
    return (
      <span
        className="delivery-sending-bar"
        data-send-progress=""
        data-transcribing={transcribing || undefined}
        role="status"
        aria-label={transcribing ? "Transcribing…" : "Sending…"}
      >
        <span />
      </span>
    );
  }
  return (
    <span
      className="delivery-sending-bar"
      data-send-progress=""
      data-determinate=""
      role="progressbar"
      aria-label="Sending…"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fraction * 100)}
      style={{ "--send-progress": fraction } as CSSProperties}
    >
      <span />
    </span>
  );
}

function DeliveryStatus({
  delivery,
  sending,
  onCancel,
  onDelete,
  onResend,
}: DeliveryFooterProps & { sending: boolean }) {
  const [busy, setBusy] = useState(false);
  const actionInFlight = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const act = (operation: () => Promise<unknown>) => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setActionError(null);
    void operation()
      .catch((cause) => {
        setActionError(clientErrorMessage(cause, "The message could not be updated. Try again."));
        setDetailsOpen(true);
      })
      .finally(() => {
        actionInFlight.current = false;
        setBusy(false);
      });
  };
  const actionClass =
    "rounded px-0.5 text-[11px] font-medium leading-4 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-50";
  const details = delivery ? (
    <DropdownMenu open={detailsOpen} onOpenChange={setDetailsOpen}>
      <DropdownMenuTrigger asChild>
        <ButtonPrimitive className={actionClass} type="button" aria-label="Message delivery details">…</ButtonPrimitive>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        <p role={actionError ? "alert" : undefined} className="px-2 py-1.5 text-xs text-muted-foreground">
          {actionError ?? clientErrorMessage(delivery.failure?.message, "The message could not be sent.")}
        </p>
        <DropdownMenuItem disabled={busy} onSelect={() => act(() => onDelete(delivery.nonce))}>
          Delete message
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
  if (delivery?.phase === "failed") {
    return (
      <div
        aria-label="Failed message actions"
        className="delivery-caption text-[11px] leading-4"
        data-failed-send-actions=""
        role="group"
      >
        <span className="font-medium text-destructive" role="status">
          {delivery.failure?.uncertain ? "Delivery unconfirmed" : "Not delivered"}
        </span>
        <ButtonPrimitive
          className={actionClass}
          disabled={busy}
          onClick={() => act(() => onResend(delivery.nonce))}
          type="button"
        >
          Retry
        </ButtonPrimitive>
        {details}
      </div>
    );
  }
  const offlineLabel =
    delivery?.queuedAtMs != null ? formatOfflineDeliveryLabel(delivery.queuedAtMs) : null;
  if (delivery && (delivery.phase !== "accepted-awaiting-echo" || offlineLabel)) {
    return (
      <div className={`delivery-caption ${offlineLabel ? "" : "delivery-caption-sending "}text-[11px] leading-4 text-muted-foreground${actionError ? " delivery-caption-sending-error" : ""}`}>
        {offlineLabel ? (
          <span className="delivery-offline-caption" data-sent-while-offline="" role="status">
            {offlineLabel}
          </span>
        ) : null}
        {delivery.phase === "queued" ? (
          <ButtonPrimitive
            className={`delivery-queued-cancel ${actionClass}`}
            disabled={busy}
            onClick={() => act(() => onCancel(delivery.nonce))}
            type="button"
          >
            Cancel
          </ButtonPrimitive>
        ) : null}
        {sending ? <SendingBar delivery={delivery} /> : null}
        {actionError ? details : null}
      </div>
    );
  }
  return null;
}
