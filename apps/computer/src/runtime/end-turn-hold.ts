import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { END_TURN_HOLD_REMINDER, PROMISE_HOLD_REMINDER } from "./prompt-context";
import { personAwaitsTurn, PROMISE_JUDGE_TIMEOUT_MS, type PromiseHoldHost } from "./promise-hold";
import type { ActiveTurn } from "./types";

/** Times one turn may stay open after a closing reply whose sibling call failed, as in the reference. */
const END_TURN_HOLD_LIMIT = 2;

/** Metadata only: never the message, the verdict's reasoning or anything the user wrote. */
const logPromiseHold = (event: "skipped" | "judge" | "held", active: ActiveTurn, fields: Record<string, unknown> = {}) =>
  console.info(JSON.stringify({
    event: `promise_hold.${event}`, runId: active.runId, requestSource: active.requestSource,
    provider: active.modelRef.providerId, model: active.modelRef.modelId, ...fields,
  }));

/**
 * Whether the closing message promises work that nothing will bring the agent back to. Every
 * reason not to ask the judge is checked first, and anything but its clear yes is a no.
 */
async function promisesUnstartedWork(active: ActiveTurn, host: PromiseHoldHost | undefined): Promise<boolean> {
  const closing = active.endTurnText?.trim();
  if (!host || !closing || active.promiseHoldUsed || !personAwaitsTurn(active)) return false;
  const pending = host.pendingReturn();
  if (pending) {
    logPromiseHold("skipped", active, { reason: pending });
    return false;
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), host.timeoutMs ?? PROMISE_JUDGE_TIMEOUT_MS);
  const turnStopped = active.pluginAbortController?.signal;
  const signal = turnStopped ? AbortSignal.any([deadline.signal, turnStopped]) : deadline.signal;
  const startedAt = performance.now();
  let outcome: "yes" | "no" | "timeout" | "stopped" | "error" = "error";
  try {
    // The race keeps the limit hard even if the judge ignores its signal.
    const verdict = await Promise.race([
      host.judge({ closing, userRequest: active.userRequestText }, signal),
      new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
    ]);
    // An answer that arrives with the limit or a stop does not count.
    outcome = deadline.signal.aborted ? "timeout" : turnStopped?.aborted ? "stopped" : verdict === true ? "yes" : "no";
  } catch {
    outcome = deadline.signal.aborted ? "timeout" : turnStopped?.aborted ? "stopped" : "error";
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
  logPromiseHold("judge", active, { outcome, durationMs: Math.round(performance.now() - startedAt) });
  return outcome === "yes";
}

/**
 * The reference's end-turn hold. Once every call of the closing response has settled, a failed
 * sibling keeps the turn open and the reminder is appended to the closing call's own result.
 * A turn that asked the user something waits for them instead.
 *
 * With a `promiseHold` host, a closing message that promises work nothing has started holds the
 * turn open once in the same way (see promise-hold.ts). The message has already been delivered.
 */
export function endTurnHoldExtension(active: ActiveTurn, promiseHold?: PromiseHoldHost): {
  name: string;
  hidden: boolean;
  factory: ExtensionFactory;
} {
  return {
    name: "openteam-end-turn-hold",
    hidden: true,
    factory(pi) {
      const closingResults = new Set<string>();
      pi.on("tool_result", async (event) => {
        if (!active.endTurnCallId || event.toolCallId !== active.endTurnCallId) return undefined;
        // Pi emits tool_execution_end after this hook returns. An earlier closing
        // result may already be waiting for us, so waiting on it would form a cycle.
        const earlierClosings = new Set(closingResults);
        closingResults.add(event.toolCallId);
        try {
          await Promise.all([...(active.responseCallEnds ?? [])].flatMap(([id, call]) =>
            id === event.toolCallId || earlierClosings.has(id) ? [] : [call.ended]));
        } finally {
          closingResults.delete(event.toolCallId);
        }
        // A later closing sibling owns the reminder after it has settled the batch.
        if (event.toolCallId !== active.endTurnCallId) return undefined;
        const closed = () => active.endTurnCallId === event.toolCallId && active.endTurnRequested && active.finishResponseCalls &&
          !active.awaitingUser && !active.pluginAbortController?.signal.aborted;
        if (!closed()) return undefined;
        const failed = (active.failedResponseCalls ?? []).filter((id) => id !== event.toolCallId);
        let reminder: string;
        if (failed.length) {
          if ((active.endTurnHolds ?? 0) >= END_TURN_HOLD_LIMIT) return undefined;
          active.endTurnHolds = (active.endTurnHolds ?? 0) + 1;
          reminder = END_TURN_HOLD_REMINDER;
        } else {
          // The turn may be stopped or superseded while the judge is out.
          if (!(await promisesUnstartedWork(active, promiseHold)) || !closed()) return undefined;
          active.promiseHoldUsed = true;
          logPromiseHold("held", active);
          reminder = PROMISE_HOLD_REMINDER;
        }
        active.endTurnRequested = false;
        active.finishResponseCalls = false;
        active.endTurnCallId = undefined;
        active.endTurnText = undefined;
        active.heldEndTurnCallId = event.toolCallId;
        const details = (event.details ?? {}) as { systemReminders?: string[] };
        return { details: { ...details, systemReminders: [...(details.systemReminders ?? []), reminder] } };
      });
    },
  };
}

type AfterToolCall = (context: { toolCall: { id: string } }, signal?: AbortSignal) => Promise<Record<string, unknown> | undefined>;

/**
 * A closing call's result asks Pi to stop after its batch. When every call of the batch
 * succeeded that alone ends the loop, so a held closing call withdraws the request.
 */
export function keepHeldTurnOpen(active: ActiveTurn, agent: { afterToolCall?: unknown }): void {
  const after = agent.afterToolCall as AfterToolCall | undefined;
  agent.afterToolCall = (async (context, signal) => {
    const result = await after?.(context, signal);
    return active.heldEndTurnCallId === context.toolCall.id ? { ...result, terminate: false } : result;
  }) satisfies AfterToolCall;
}
