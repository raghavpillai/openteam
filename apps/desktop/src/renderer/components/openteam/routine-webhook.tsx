import type { RoutineWebhookMode, RoutineWebhookView } from "@openteam/contracts";
import { Copy, Link2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "../../client/openteam-api";
import { isWindowVisible } from "../../lib/window-visibility";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

export const routineWebhookChanged = "openteam:routine-webhook-changed";

function deliveryFeedback(value: NonNullable<RoutineWebhookView["lastDelivery"]>) {
  if (value.status === "filtered") {
    switch (value.filterReason) {
      case "field_missing": return { label: "Filtered out", detail: "The JSON was missing a field required by the trigger." };
      case "value_mismatch": return { label: "Filtered out", detail: "A JSON field didn’t match the trigger’s expected value." };
      default: return { label: "Filtered out", detail: "The JSON didn’t match this routine’s trigger." };
    }
  }
  if (value.status === "duplicate") return { label: "Duplicate retry", detail: "OpenTeam already accepted this event." };
  if (value.status === "paused") return { label: "Skipped while paused", detail: "Resume the routine before resending." };
  if (value.status === "failed") {
    switch (value.failure) {
      case "invalid_json": return { label: "Invalid JSON", detail: "Send a valid JSON body or leave it empty." };
      case "body_too_large": return { label: "Body too large", detail: "Send at most 32,000 bytes." };
      case "routine_unavailable": return { label: "Routine unavailable", detail: "Check the routine and its chat before resending." };
      default: return { label: "Delivery failed", detail: "Retry from the sending app with the same event ID." };
    }
  }
  if (value.runStatus === "failed") return { label: "Run failed", detail: "See Run history for details." };
  if (value.runStatus === "completed") return { label: "Completed" };
  if (value.runStatus === "running") return { label: "Running" };
  if (value.runStatus === "cancelled" || value.runStatus === "skipped") return { label: "Stopped" };
  return { label: "Queued" };
}

export function RoutineWebhook({ id, onConnect, compact = false }: {
  id: string;
  onConnect?: (trigger: HTMLElement) => void;
  compact?: boolean;
}) {
  const [webhook, setWebhook] = useState<RoutineWebhookView | null | undefined>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [retry, setRetry] = useState(0);
  const [confirmation, setConfirmation] = useState<{ mode: RoutineWebhookMode; rotate: boolean }>();
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      clearTimeout(timer);
      const request = ++generation.current;
      if (compact || isWindowVisible()) {
        try {
          const data = await api.routineWebhook(id);
          if (!closed && generation.current === request) {
            setWebhook(data);
            setUnavailable(false);
          }
        } catch {
          if (!closed && generation.current === request) setUnavailable(true);
        }
      }
      if (!compact && !closed && generation.current === request) timer = setTimeout(load, 2500);
    };
    void load();
    window.addEventListener(routineWebhookChanged, load);
    return () => {
      closed = true;
      clearTimeout(timer);
      window.removeEventListener(routineWebhookChanged, load);
    };
  }, [compact, id, retry]);

  async function copy(value: string, label: string) {
    const options = { id: "routine-webhook-copy" };
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied`, options);
    } catch {
      toast.error("Couldn’t copy to clipboard", options);
    }
  }

  async function replace(mode: RoutineWebhookMode) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const saved = await api.rotateRoutineWebhook(id, mode);
      setWebhook(saved);
      window.dispatchEvent(new Event(routineWebhookChanged));
      setNotice("Webhook credentials updated.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not update webhook credentials.");
    } finally { setBusy(false); }
  }

  if (!webhook) return unavailable ? (
    <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
      <span role="status">Couldn’t load webhook delivery.</span>
      <Button type="button" size="xs" variant="secondary" onClick={() => setRetry((value) => value + 1)}>Retry</Button>
    </div>
  ) : null;
  const feedback = webhook.lastDelivery && deliveryFeedback(webhook.lastDelivery);
  return (
    <div className={compact ? "flex flex-wrap items-center justify-center gap-1.5" : "mt-3 rounded-lg border border-border px-3 py-2.5"}>
      {!compact && <h3 className="mb-2 text-sm font-medium">Webhook delivery</h3>}
      {webhook.url ? (
        <Button type="button" variant="secondary" className={compact ? "h-6 gap-1 px-1.5 text-xs" : "h-8 gap-1.5 px-2 text-xs"}
          disabled={busy} onClick={() => void copy(webhook.url!, "Webhook URL")}>
          <Copy aria-hidden="true" className="size-3.5" />Copy webhook URL
        </Button>
      ) : (
        <Button type="button" variant="secondary" className={compact ? "h-6 gap-1 px-1.5 text-xs" : "h-8 gap-1.5 px-2 text-xs"}
          onClick={(event) => onConnect?.(event.currentTarget)} disabled={!onConnect}>
          <Link2 aria-hidden="true" className="size-3.5" />Connect webhook delivery
        </Button>
      )}
      {!compact && webhook.filterDescriptions?.length > 0 && (
        <div className="mt-2 break-words text-xs text-muted-foreground">
          <p>{webhook.filterDescriptions.length === 1 ? "Run only when" : "Run when any of these rules match"}</p>
          {webhook.filterDescriptions.map((filter, index) => (
            <p key={index} className="text-foreground">{filter}</p>
          ))}
        </div>
      )}
      {webhook.url && !compact && (
        <>
          <p className="mt-2 text-xs text-muted-foreground">
            {webhook.lastDelivery && feedback
              ? `Last delivery · ${feedback.label} · ${new Date(webhook.lastDelivery.at).toLocaleString()}`
              : "Waiting for first delivery"}
          </p>
          {feedback?.detail && <p className="mt-1 text-xs text-muted-foreground">{feedback.detail}</p>}
          {!webhook.lastDelivery && <p className="mt-1 text-xs text-muted-foreground">Send a POST from your sending app to verify delivery.</p>}
          {webhook.signingKey && <Button type="button" variant="secondary" className="mt-2 h-8 px-2 text-xs"
            disabled={busy} onClick={() => void copy(webhook.signingKey!, "Signing key")}>Copy signing key</Button>}
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer py-1 text-muted-foreground">Advanced</summary>
            <p className="my-2 text-muted-foreground">{webhook.mode === "url"
              ? "The URL is a secret. Share it only with the sending service."
              : "Send the HMAC-SHA256 of the raw body in x-openteam-signature-256, prefixed with sha256=."}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" className="h-8 px-2 text-xs" disabled={busy}
                onClick={() => setConfirmation({ mode: webhook.mode, rotate: true })}>
                {webhook.mode === "signed" ? "Rotate signing key" : "Rotate URL"}
              </Button>
              <Button type="button" variant="ghost" className="h-8 px-2 text-xs" disabled={busy}
                onClick={() => setConfirmation({ mode: webhook.mode === "url" ? "signed" : "url", rotate: false })}>
                {webhook.mode === "url" ? "Require signed requests" : "Use private URL"}
              </Button>
            </div>
          </details>
          <AlertDialog open={!!confirmation} onOpenChange={(open) => { if (!open) setConfirmation(undefined); }}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{confirmation?.rotate ? "Rotate webhook credentials?" : "Change webhook authentication?"}</AlertDialogTitle>
                <AlertDialogDescription>Existing credentials will stop working. Update the sending service after this change.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => { if (confirmation) void replace(confirmation.mode); }}>
                  {confirmation?.rotate ? "Rotate" : "Change authentication"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
      {!compact && webhook.recentDeliveries?.length > 0 && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer py-1 text-muted-foreground">Delivery history</summary>
          <ol aria-label="Recent webhook deliveries" className="mt-1 divide-y divide-border">
            {webhook.recentDeliveries.map((receipt) => {
              const outcome = deliveryFeedback(receipt);
              return (
                <li className="py-2" key={receipt.id}>
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                    <span className="font-medium">{outcome.label}</span>
                    <time className="text-muted-foreground" dateTime={receipt.at}>
                      {new Date(receipt.at).toLocaleString()}
                    </time>
                  </div>
                  {receipt.previousCredentials && <p className="text-muted-foreground">Previous credentials</p>}
                  {outcome.detail && <p className="text-muted-foreground">{outcome.detail}</p>}
                </li>
              );
            })}
          </ol>
        </details>
      )}
      {notice && <span role="status" className="block pt-1 text-xs text-muted-foreground">{notice}</span>}
      {unavailable && !compact && <p role="status" className="mt-1 text-xs text-muted-foreground">Couldn’t refresh webhook status. Showing the last known state.</p>}
      {error && <span role="alert" className="block pt-1 text-xs text-destructive">{error}</span>}
    </div>
  );
}
