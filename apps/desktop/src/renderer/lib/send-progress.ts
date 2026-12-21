import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";

/** A fast send finishes without ever showing progress. */
export const SEND_PROGRESS_DELAY_MS = 2_000;

/** A single indicator follows the newest pending message and the oldest active attempt. */
type SendProgressRecord = Pick<
  DurableSendRecord,
  "nonce" | "phase" | "createdAtMs" | "sendStartedAtMs"
>;

/**
 * The message that shows sending progress, and when its sends began. A send is
 * running from the start of its attachment upload through automatic retries; a
 * message waiting offline or behind an earlier send has not started.
 */
export function sendProgressOwner(deliveries: readonly SendProgressRecord[]) {
  let owner: SendProgressRecord | null = null;
  let sinceMs = Infinity;
  for (const delivery of deliveries) {
    if (delivery.phase === "failed" || delivery.phase === "accepted-awaiting-echo") continue;
    if (delivery.sendStartedAtMs === undefined) continue;
    sinceMs = Math.min(sinceMs, delivery.sendStartedAtMs);
    if (!owner || delivery.createdAtMs >= owner.createdAtMs) owner = delivery;
  }
  return owner ? { nonce: owner.nonce, sinceMs } : null;
}

/** Milliseconds until the bar may appear, measured from when this view first saw the send. */
export function sendProgressRevealDelay(sinceMs: number, mountedAtMs: number) {
  return Math.max(0, sinceMs + SEND_PROGRESS_DELAY_MS - mountedAtMs);
}
