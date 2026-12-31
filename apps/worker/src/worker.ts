import { settleTaskProgress, dispatchTaskContinuations, settleRequestProgress, recoverRequestProgress, dispatchRequestChecks, requestWakeAllowed, requestIsStopped, taskProgress, recoverTaskInterruption, TASK_RECOVERY_LOCK } from "@openteam/messaging";
import {
  publishMessageNotification,
  isTreatmentDraftWake,
  isManagedDraftWake,
  prepareDraftNotification,
  turnOwesReplyReminder,
  turnSystemReminder,
  withTurnSystemReminder,
  wakePeerBotId,
  earlierTypedMessagesAnswered,
  inputRevision,
  memoryInputRevision,
  isOwnerText,
  retryTypedSource,
  replyRetryTypes,
} from "@openteam/messaging";
import { createHash } from "node:crypto";
import type {
  AssetRef,
  ComputerEvent,
  ComputerTurnRequest,
  RunOrigin,
  RuntimeRequestSource,
  RuntimeInlineImage,
  SubagentType,
} from "@openteam/contracts";
import { MAX_TURN_INLINE_IMAGE_BYTES, MAX_TURN_INLINE_IMAGES, SEND_TO_USER_REPLY_NUDGE_PROMPT } from "@openteam/contracts";
import { CLIENT_CAPABILITIES, formatPiModelRef, normalizePiReasoningLevel } from "@openteam/contracts";
import { selectTaskConfiguration, parseTaskConfiguration, subagentUsesParentConnectors, type TaskConfiguration, type TaskCapabilities } from "@openteam/contracts/task-configuration";
import { finalizeInterruptedItems } from "./interrupted-progress";
import { dispatchComputerTurn } from "./runtime-dispatch";
import { subagentTitle } from "@openteam/contracts/subagent-dispatch";
import {
  COMPUTER_API_PATHS,
  parseAgentDirectorySnapshot,
  type AgentDirectoryRecord,
} from "@openteam/contracts/service-protocol";
import {
} from "@openteam/contracts";
import { createPrismaClient, Prisma, type PrismaClient } from "@openteam/db";
import {
  appendAgentTimelineEvent,
  lockAgentLifecycle,
  cleanupRetiredAgent,
  RETIRED_AGENT_CLEANUP_RETRY_MS,
  AgentDataStore,
  memoryDreamingEnabled,
  AgentMessaging,
  appendRoutineRunLedger,
  buildSafeTranscript,
  PRIORITY,
  RoutineService,
  renderSubagentRevivalPrompt,
  renderQuietSubagentRevivalPrompt,
  renderQuietRevivalBatchPrompt,
  renderAutomationHandoffPrompt,
  renderRevivalBatchPrompt,
  retimestampUserTurn,
  quietRoutineOriginNote,
  automationContextRoutine,
  automationBackgroundWorkRunning,
  subagentRevivalBlock,
  REVIVAL_HELD_AFTER_MS,
  type RevivalCompletion,
  automationContinuationRoute,
  automationContextRunId,
  reconcileRoutineExecution,
  groupRoutineState,
  lockGroupExecution,
} from "@openteam/messaging";
import { fromPrisma, type Job, type JobWithMetadata, PgBoss } from "pg-boss";
import { pluginRuntimeContext, pluginSkillInstructions } from "./plugins";
import type { PluginSkillAgent } from "@openteam/plugin-sdk";
import { Projection } from "./projection";
import { workContinuously } from "./queue-dispatch";
import { consumeComputerEvents } from "./computer-events";
import { PushNotificationDispatcher } from "./push-notifications";

const LEASE_MS = 2 * 60_000;
/** Tries at a first greeting the computer cut off, the first included. */
export const BOOTSTRAP_ATTEMPT_LIMIT = 4;
/** How often a cut-off greeting asks whether the computer is ready again. */
export const BOOTSTRAP_RETRY_PROBE_MS = 5_000;
/** Waits before each retry of a routine run, handoff or request check that failed before it acted. */
export const AUTOMATION_RETRY_DELAYS_MS = [30_000, 120_000, 300_000] as const;
// A failed request check would otherwise spend the request's bounded
// reconciliations within seconds and leave it blocked after a short outage.
// A worker's result or blocker is likewise reported once, and a redrive is the only
// thing left that owes an interrupted user message its answer.
const RETRIED_AUTOMATION_WAKES = new Set([
  "routine.scheduled", "routine.manual", "routine.event", "automation.wake_parent", "request.check",
  "subagent.progress", "subagent.completed", "subagent.failed", "shell.completed", "ack.redrive", "runtime.reconcile",
]);
/** How long an answer from the computer's health check stands for the next claims. */
const COMPUTER_READY_TTL_MS = 2_000;
const COMPUTER_PROBE_TIMEOUT_MS = 5_000;
/** How often a computer that stopped answering is asked again. */
const COMPUTER_RETRY_PROBE_MS = 5_000;
/** A computer that has answered for this long is over its trouble. */
const COMPUTER_SETTLED_MS = 10 * 60_000;
/** How long people wait on a computer that is down before their chat says so. */
export const COMPUTER_OUTAGE_NOTICE_MS = 3 * 60_000;
export const COMPUTER_OUTAGE_NOTICE =
  "The bot's computer isn't responding. Your message is saved, and the bot will continue once the computer is back.";
/** Shown when a turn someone is waiting on has failed and nothing will retry or continue it. */
export const TURN_FAILED_NOTICE =
  "The bot ran into a problem and stopped before it finished. Send a message to have it pick this up again.";
/** Shown when the computer turned a turn down, with the reason it gave. */
export const turnRejectedNotice = (reason: string): string =>
  `The bot could not start on this. Its computer said: ${reason}`;
/** Wakes whose final failure a person would otherwise never see: their answer, or a task's result. */
const NOTICED_FAILED_WAKES = new Set(["subagent.completed", "subagent.failed", "shell.completed", "request.check", "automation.wake_parent"]);
/** How soon a turn that could not be sent to the computer is offered again, and for how long. */
const UNSENT_TURN_RETRY_MS = 15_000;
const UNSENT_TURN_WAIT_MS = 6 * 60 * 60_000;
/** How often one wake is put back because the computer would not take it. */
const UNSENT_TURN_LIMIT = 10;
const NO_CONNECTION = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|ConnectionRefused|FailedToOpenSocket)$/;
const errorCode = (error: unknown): string => {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return String(value?.code ?? value?.cause?.code ?? "");
};
/** No connection to the computer was made, so it cannot have started anything. */
const neverConnected = (error: unknown): boolean => NO_CONNECTION.test(errorCode(error));
/** A request to the computer got no answer: it timed out, or the connection failed. */
const computerUnreachable = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.message === "fetch failed" ||
    neverConnected(error) || /^(ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|ConnectionClosed)$/.test(errorCode(error)));
/** Whether a chat already ends on a notice that its turn was interrupted: one notice is enough. */
const latestIsInterruptionNotice = async (tx: Prisma.TransactionClient, channelId: string): Promise<boolean> => {
  const latest = await tx.channelMessage.findFirst({
    where: { channelId }, orderBy: { sequence: "desc" }, select: { sender: true, metadata: true },
  });
  return latest?.sender === "system" &&
    (latest.metadata as { event?: { type?: string } } | null)?.event?.type === "turn-interrupted";
};
/** Turns a person is waiting on, continued after the computer cut them off, as after a restart. */
const RECONCILED_ORIGINS: ReadonlySet<RunOrigin> = new Set(["user", "handoff_resume"]);
const RUNTIME_RECONCILE_LIMIT = 3;
const ORIGINAL_REQUEST_MARK = "Original pending request:\n";
const AUTOMATION_RECONCILE_BATCH_SIZE = 8;
const TRANSCRIPT_FINGERPRINT_TTL_MS = 5_000;
const TRANSCRIPT_FINGERPRINT_CACHE_MAX_ENTRIES = 1_024;

const computerEventQueuesPushNotification = (event: ComputerEvent): boolean =>
  event.type === "turn.completed";

interface TranscriptFingerprintEntry {
  value: string;
  expiresAt: number;
}

/** Small per-process LRU used only to suppress duplicate transcript uploads. */
class TranscriptFingerprintCache {
  private readonly entries = new Map<string, TranscriptFingerprintEntry>();

  constructor(
    readonly maxEntries = TRANSCRIPT_FINGERPRINT_CACHE_MAX_ENTRIES,
    readonly ttlMs = TRANSCRIPT_FINGERPRINT_TTL_MS
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("Transcript fingerprint cache maxEntries must be a positive integer");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Transcript fingerprint cache ttlMs must be positive");
    }
  }

  matches(botId: string, value: string, now = Date.now()): boolean {
    const entry = this.entries.get(botId);
    if (!entry) return false;
    if (entry.expiresAt <= now) {
      this.entries.delete(botId);
      return false;
    }
    // Reinsert on access so Map insertion order is the LRU order.
    this.entries.delete(botId);
    this.entries.set(botId, entry);
    return entry.value === value;
  }

  remember(botId: string, value: string, now = Date.now()): void {
    this.entries.delete(botId);
    this.entries.set(botId, { value, expiresAt: now + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

const transcriptEventsFingerprint = (events: unknown): string =>
  createHash("sha256").update(JSON.stringify(events)).digest("hex");

class BotRunLeaseContended extends Error {}

interface WakeData {
  botId: string;
}

interface ProvisionData {
  botId: string;
}

interface TranscriptData {
  botId: string;
}

interface Claimed {
  inboxId: string;
  inboxType: string;
  runId: string;
  botId: string;
  contextSessionId: string;
  /** True for a peer's session, which never replays the owner's inputs. */
  peerSession?: boolean;
  /** The sender whose work this wake continues. Its turn keeps that peer's limits,
   * also where it has no peer session (a routine run keeps its own). */
  peerBotId?: string;
  /** The run's own channel; null for a home run. */
  runChannelId: string | null;
  screenBotId: string;
  pluginBotId: string;
  conversationId: string;
  ownerId: string;
  content: string;
  images: RuntimeInlineImage[];
  clientId: string;
  cwd: string;
  sessionPath: string | null;
  channelId: string;
  deliveryId: string | null;
  origin: RunOrigin;
  runtimeProfile: "agent" | "subagent";
  subagentType: SubagentType | null;
  readOnly: boolean;
  inferenceParentRunId: string | null;
  taskConfiguration: TaskConfiguration | null;
  fileAttachments: string[];
  attachmentOwnerBotId: string;
  taskContextRunId?: string;
  /** The non-user run this typed message superseded. */
  interruptedRunId: string | null;
}

export const contextScopeForRun = (
  origin: RunOrigin,
  channelId: string | null,
  conversationId: string,
  automationRunId?: string,
  peerBotId?: string
): { scope: "home" | "channel" | "automation" | "peer"; scopeId: string } => {
  // Projecting a direct peer message into the user's DM must not also
  // replay the owner's durable model session or another peer's history.
  // The same holds for whatever continues that peer's work, whatever its origin:
  // a finished task, a check, the owner's answer to a card that work posted.
  // The caller passes no peer for a message the owner typed.
  if (peerBotId && origin !== "routine") return { scope: "peer", scopeId: peerBotId };
  if (origin === "routine") {
    if (!automationRunId) throw new Error("An automation requires its own context run ID");
    return { scope: "automation", scopeId: automationRunId };
  }
  return channelId ? { scope: "channel", scopeId: channelId } : { scope: "home", scopeId: conversationId };
};

const REQUEST_SOURCE_BY_ORIGIN = {
  user: "turn",
  bootstrap: "turn",
  agent: "agent",
  group: "agent",
  routine: "automation",
  event: "event",
  connector: "connector",
  background_revival: "background-revival",
  handoff_resume: "handoff-resume",
  broadcast: "broadcast",
} as const satisfies Record<RunOrigin, RuntimeRequestSource>;

export const runtimeRequestSourceForOrigin = (origin: RunOrigin, inboxType?: string): RuntimeRequestSource =>
  // Feedback keeps user queue priority, but does not require a new visible reply.
  origin === "user" && inboxType === "user.reaction" ? "event" : REQUEST_SOURCE_BY_ORIGIN[origin];

/** Interrupted wakes that run again, and how often: agent messages up to 3 times, the rest once. */
const WAKE_REDRIVE_LIMITS: Partial<Record<RunOrigin, number>> = {
  agent: 3,
  connector: 1,
  background_revival: 1,
};

const SUBAGENT_INTERRUPTED_RESULT = "The background task was interrupted before it finished.";

export const runOwesUserDelivery = (origin: RunOrigin): boolean =>
  ["user", "bootstrap", "connector", "handoff_resume", "broadcast"].includes(origin);

export const subagentRuntimeOwners = (
  botId: string,
  identity: { parentBotId: string; subagentType: string } | null
): { screenBotId: string; pluginBotId: string } => ({
  screenBotId: identity?.subagentType === "computerUse" ? identity.parentBotId : botId,
  pluginBotId: subagentUsesParentConnectors(identity?.subagentType) ? identity!.parentBotId : botId,
});

/** Connectors reach the main agent and the workers that use the parent's connectors; graphical and media workers get none. */
export const subagentLoadsPluginContext = (subagentType: SubagentType | null): boolean =>
  subagentType === null || subagentUsesParentConnectors(subagentType);

/** Plugin skills name the agents they are for; the main agent is the default. */
export const pluginSkillAgent = (
  runtimeProfile: "agent" | "subagent",
  subagentType: SubagentType | null
): PluginSkillAgent | null => (runtimeProfile === "agent" ? "main" : subagentType);

export const wakeResetsSelfSummaryCount = (inboxType: string): boolean =>
  ![
    "subagent.completed",
    "subagent.failed",
    "subagent.stopped",
    "subagent.cancelled",
    "timeline.event",
  ].includes(inboxType);

const REVIVAL_WAKES = new Set(["subagent.completed", "subagent.failed", "shell.completed"]);

/** The delivery note a background result started from a group room carries. */
const groupRoomRevivalNote = (roomName: string): string =>
  `This work belongs to group room ${JSON.stringify(roomName)}. The room has not seen this result. SendToUser in this continuation delivers to that room and wakes its peers; use it once for a useful final result. Do not repeat completed work or deliver stale results after a user cancellation.`;

interface RevivalWake {
  id: string;
  type: string;
  status: string;
  createdAt: Date;
  payload: unknown;
  run: { origin: RunOrigin; channelId: string | null };
}

/** The sender whose work a queued wake continues; undefined for the owner's own work. */
const wakePeerOf = (wake: Pick<RevivalWake, "type" | "payload">): string | undefined =>
  wakePeerBotId(wake.type, wake.payload);

/** Each card keeps its own receipt; ready draft outcomes share one model continuation. */
export const draftResponseBatch = <T extends RevivalWake>(claimed: T, pending: readonly T[]): { content: string; folded: T[] } | null => {
  if (claimed.type !== "draft.response" || claimed.status !== "pending" || claimed.run.origin !== "user" || isTreatmentDraftWake(claimed)) return null;
  const managed = isManagedDraftWake(claimed);
  // Wakes fold only within one lineage: a peer's work never joins the owner's turn, nor the reverse.
  const folded = pending.filter((wake) => wake.id !== claimed.id && wake.type === "draft.response" &&
    wake.status === "pending" && wake.run.origin === "user" && wake.run.channelId === claimed.run.channelId && !isTreatmentDraftWake(wake) &&
    isManagedDraftWake(wake) === managed && wakePeerOf(wake) === wakePeerOf(claimed));
  // Managed control keeps the prepared canonical prompt once. Its ready wakes
  // still fold at claim; only treatment coalesces pending wakes before claim.
  if (managed) {
    const content = claimed.payload && typeof claimed.payload === "object" ? (claimed.payload as { content?: unknown }).content : undefined;
    return typeof content === "string" ? { content, folded } : null;
  }
  const notices = [claimed, ...folded].map((wake) => {
    const content = wake.payload && typeof wake.payload === "object" ? (wake.payload as { content?: unknown }).content : undefined;
    return typeof content === "string" ? content.replace(/^\[SAND_HIDDEN_PROMPT\]/, "") : `Draft outcome event ${wake.id}. Read its stored card outcome.`;
  });
  return {
    content: `[SAND_HIDDEN_PROMPT]${folded.length + 1} external message draft outcome(s) are ready. Read the new card outcomes together and continue once. Acknowledge newly settled drafts in one brief SendToUser message. If their result was already reported, do not send another confirmation. Do not infer other cards are still open merely because their outcomes are absent.\n\n${notices.join("\n\n---\n\n")}`,
    folded,
  };
};

/** The raw size of a base64 data URL's payload. */
const dataUrlBytes = (url: string): number => {
  const data = url.slice(url.indexOf(",") + 1);
  return Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
};

const revivalOf = (wake: RevivalWake): RevivalCompletion | null => {
  if (!REVIVAL_WAKES.has(wake.type) || wake.status !== "pending" || !["background_revival", "routine"].includes(wake.run.origin)) return null;
  const revival = (wake.payload as { revival?: RevivalCompletion } | null)?.revival;
  return typeof revival?.block === "string" ? revival : null;
};

/** Results already folded into this wake by an earlier claim. A wake claimed again still carries them. */
type FoldedRevival = RevivalCompletion & { createdAt: string };
const foldedInto = (wake: RevivalWake): FoldedRevival[] => {
  const saved = (wake.payload as { foldedRevivals?: unknown } | null)?.foldedRevivals;
  return Array.isArray(saved)
    ? saved.filter((entry): entry is FoldedRevival => typeof entry?.block === "string" && Number.isFinite(Date.parse(entry?.createdAt)))
    : [];
};
/** What a claim saves on its wake so the results it folded in are not lost if the turn is offered again. */
export const foldedRevivals = (claimed: RevivalWake, folded: readonly RevivalWake[]): FoldedRevival[] => [
  ...foldedInto(claimed),
  ...folded.flatMap((wake) => {
    const revival = revivalOf(wake);
    return revival ? [{ ...revival, createdAt: wake.createdAt.toISOString() }] : [];
  }),
];

const taskContextOf = (wake: RevivalWake) =>
  (wake.payload as { taskContextRunId?: string } | null)?.taskContextRunId;

/** A background result resumes either the chat it came from or the routine run that started it. */
const routineRevivalContext = (wake: RevivalWake): string | null =>
  wake.run.origin === "routine" && revivalOf(wake)
    ? ((wake.payload as { automationContextRunId?: unknown }).automationContextRunId as string | undefined) ?? null
    : null;

/**
 * Background results for the same request reach the agent as one revival.
 * A result that waited says how long. Null keeps the claimed wake's own prompt.
 */
export const revivalBatch = <T extends RevivalWake>(claimed: T, pending: readonly T[], now = Date.now()): { content: string; folded: T[] } | null => {
  const batch = revivalBatchContent(claimed, pending, now);
  // The batch keeps the claimed wake's <timestamp> and <user_query> framing.
  const previous = (claimed.payload as { content?: unknown } | null)?.content;
  return batch && { ...batch, content: retimestampUserTurn(typeof previous === "string" ? previous : "", batch.content) };
};

const revivalBatchContent = <T extends RevivalWake>(claimed: T, pending: readonly T[], now: number): { content: string; folded: T[] } | null => {
  if (claimed.type === "automation.wake_parent") {
    if (claimed.status !== "pending") return null;
    const handoff = (claimed.payload as { handoff?: unknown } | null)?.handoff;
    const heldForMs = now - claimed.createdAt.getTime();
    return typeof handoff === "string" && heldForMs >= REVIVAL_HELD_AFTER_MS ? { content: renderAutomationHandoffPrompt(handoff, heldForMs), folded: [] } : null;
  }
  if (!revivalOf(claimed)) return null;
  const routine = routineRevivalContext(claimed);
  if (claimed.run.origin === "routine") {
    // A routine run gets every result of its background work in one quiet turn, never marked held.
    if (!routine) return null;
    const folded = pending.filter((wake) => wake.id !== claimed.id && routineRevivalContext(wake) === routine);
    if (!folded.length) return null;
    const blocks = [
      ...[claimed, ...folded].map((wake) => ({ at: wake.createdAt.getTime(), block: revivalOf(wake)!.block })),
      ...foldedInto(claimed).map((saved) => ({ at: Date.parse(saved.createdAt), block: saved.block })),
    ].sort((a, b) => a.at - b.at).map(({ block }) => block);
    return { content: renderQuietRevivalBatchPrompt(blocks), folded };
  }
  const taskContext = taskContextOf(claimed);
  const folded = pending.filter((wake) => wake.id !== claimed.id && wake.run.origin === "background_revival" &&
    wake.run.channelId === claimed.run.channelId && taskContextOf(wake) === taskContext &&
    wakePeerOf(wake) === wakePeerOf(claimed) && revivalOf(wake));
  const completions = [
    ...[claimed, ...folded].map((wake) => ({ at: wake.createdAt.getTime(), revival: revivalOf(wake)! })),
    ...foldedInto(claimed).map(({ createdAt, ...revival }) => ({ at: Date.parse(createdAt), revival })),
  ]
    .sort((a, b) => a.at - b.at)
    .map(({ at, revival }) => {
      const heldForMs = now - at;
      return { ...revival, ...(heldForMs >= REVIVAL_HELD_AFTER_MS ? { heldForMs } : {}) };
    });
  if (completions.length === 1 && completions[0]!.heldForMs === undefined) return null;
  return { content: renderRevivalBatchPrompt(completions), folded };
};

/** Turn notes (profile and instruction updates, reminders) go in one reminder block ahead of the query. */
export const turnContentWithNotes = (
  input: {
    origin: RunOrigin;
    inboxType?: string;
    /** The captured assembler adds the reply reminder only when explicitly requested. */
    appendReplyReminder?: boolean;
    runtimeProfile: "agent" | "subagent";
    notes: ReadonlyArray<string | null | undefined>;
    unfinishedTasks?: boolean;
  },
  content: string
): string =>
  withTurnSystemReminder(
    turnSystemReminder(input.notes, {
      unfinishedTasks: input.unfinishedTasks,
      reply: input.appendReplyReminder === true && input.runtimeProfile === "agent" &&
        turnOwesReplyReminder(input.origin, content, input.inboxType),
    }),
    content
  );

const assetRefs = (value: unknown): AssetRef[] => {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (candidate): candidate is AssetRef =>
        Boolean(candidate) &&
        typeof candidate === "object" &&
        typeof (candidate as { assetId?: unknown }).assetId === "string" &&
        /^[a-f0-9]{64}$/.test((candidate as { assetId: string }).assetId) &&
        typeof (candidate as { fileName?: unknown }).fileName === "string" &&
        typeof (candidate as { mimeType?: unknown }).mimeType === "string" &&
        typeof (candidate as { byteSize?: unknown }).byteSize === "number" &&
        ["image", "video", "audio", "pdf", "text", "file"].includes(
          String((candidate as { kind?: unknown }).kind)
        )
    )
    .slice(0, CLIENT_CAPABILITIES.uploads.maxAttachmentsPerMessage);
};

/** The computer settled the turn as stopped (the cancel-run API), even before the server records the cancel. */
export class TurnStoppedError extends Error {}

/**
 * The computer answered and turned the turn down, for example because the configured model
 * cannot do what the turn needs. That is a decision with a reason: sending the same turn again
 * gets the same answer, so it fails with that reason instead of being recovered like an outage.
 */
export class TurnRejectedError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(`The computer rejected this turn (HTTP ${status}): ${reason}`);
  }
}
/** "Not now" rather than "no": too slow, busy with an earlier turn, or rate limited. */
const RETRYABLE_TURN_STATUSES = new Set([408, 409, 429]);
const REJECTION_REASON_LIMIT = 400;
/** The reason in a refusal's body, as one line short enough for a chat notice. */
const rejectionReason = (body: string): string => {
  let reason = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown } | null;
    const nested = (parsed?.error as { message?: unknown } | null)?.message;
    const stated = [parsed?.error, nested, parsed?.message].find((value) => typeof value === "string" && value.trim());
    if (typeof stated === "string") reason = stated;
  } catch {
    // Not JSON: the body is the reason.
  }
  reason = reason.replace(/\s+/g, " ").trim();
  return reason.length > REJECTION_REASON_LIMIT ? `${reason.slice(0, REJECTION_REASON_LIMIT - 1)}…` : reason;
};

export const turnCompletionFailure = (
  event: Extract<ComputerEvent, { type: "turn.completed" }>
): Error | null => {
  if (event.status === "completed") return null;
  const runtimeMessage =
    event.error &&
    typeof event.error === "object" &&
    "message" in event.error &&
    typeof event.error.message === "string"
      ? event.error.message
      : null;
  const message = runtimeMessage ?? `Computer turn ended with status ${event.status}`;
  return event.status === "cancelled" ? new TurnStoppedError(message) : new Error(message);
};

/**
 * What the learner reviews for a turn the owner's typed message started: that visible text
 * as the user's side, and what the bot sent plus all its own text, even when both are empty.
 * The user's side is never the internal prompt, which can carry host instructions, a card
 * option a bot wrote or other bots' messages. Without visible typed text there is no exchange.
 */
export const resolveTurnMemoryExchange = (input: {
  visibleUser?: { content: string; createdAt: Date } | null;
  visibleAssistant: Array<{ content: string }>;
  internalAssistant: Array<{ content: string }>;
}): { user: string; assistant: string; occurredAt: number } | null => {
  const user = input.visibleUser?.content.trim() ?? "";
  const assistant = [...input.visibleAssistant, ...input.internalAssistant]
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n");
  if (!input.visibleUser || !user) return null;
  return { user, assistant, occurredAt: input.visibleUser.createdAt.getTime() };
};

/**
 * Whether a settled turn may reach the per-turn learner: only one the owner's own typed
 * message started. A room turn qualifies here and is checked against its trigger at review.
 * A recovery wake qualifies only if its retry chain leads to such a typed message.
 * Card answers, hidden host prompts, reactions, routines and other bots' work never do.
 */
export const turnMayBeReviewedForMemory = (origin: RunOrigin, inboxType: string | undefined): boolean =>
  origin === "group" || (origin === "user" && inboxType === "user.message") ||
  (origin === "handoff_resume" && !!inboxType && replyRetryTypes.includes(inboxType));

export const terminalRoutineExecutionStatus = (
  runStatus: string
): "completed" | "failed" | "cancelled" | null => {
  if (runStatus === "completed") return "completed";
  if (runStatus === "cancelled") return "cancelled";
  if (runStatus === "failed" || runStatus === "interrupted") return "failed";
  return null;
};

export const terminalGroupRoutineExecutionStatus = (
  roundStatus: string,
  deliveryStatuses: readonly string[]
): "completed" | "failed" | null => {
  if (roundStatus === "failed") return "failed";
  if (roundStatus !== "completed") return null;
  return deliveryStatuses.some(status => status === "failed") ||
    (deliveryStatuses.length > 0 && deliveryStatuses.every((status) => status === "skipped"))
    ? "failed"
    : "completed";
};

export class WakeWorker {
  private routineRecoveryCursor: string | null = null;
  private routineFollowUpCursor: string | null = null;
  private readonly concurrentAutomations = new Set<Promise<void>>();
  private stopping = false;
  readonly prisma: PrismaClient;
  readonly boss: PgBoss;
  readonly projection: Projection;
  readonly computerUrl: string;
  readonly controlToken: string;
  readonly workspaceRoot: string;
  readonly agentData: AgentDataStore;
  readonly messaging: AgentMessaging;
  readonly routines: RoutineService;
  readonly pushNotifications: PushNotificationDispatcher;
  private routineTimer: ReturnType<typeof setInterval> | null = null;
  private agentStoreTimer: ReturnType<typeof setInterval> | null = null;
  private pushNotificationTimer: ReturnType<typeof setInterval> | null = null;
  private dreamTimer: ReturnType<typeof setInterval> | null = null;
  private dreamPass: Promise<void> | null = null;
  private memoryReviewTimer: ReturnType<typeof setInterval> | null = null;
  private stalledWakeTimer: ReturnType<typeof setInterval> | null = null;
  private memoryReviewScanActive = false;
  private memoryReviewCursor: string | null = null;
  private readonly memoryReviews = new Map<string, Promise<void>>();
  private reconcilingAgentStores = false;
  private routinePass: Promise<void> | null = null;
  private automationReconcileCursor: string | null = null;
  private agentStoreEtag: string | null = null;
  private pendingAgentStoreRecords = new Map<string, AgentDirectoryRecord>();
  private readonly transcriptFingerprints = new TranscriptFingerprintCache();
  private computerReadyAt = 0;
  /** When the computer first failed a check or a turn; cleared once a turn reaches it again. */
  private computerTroubleSince = 0;
  /** When the computer last came back, to tell one long freeze from a new one much later. */
  private computerBackAt = 0;
  /** Bots whose turn the computer just would not take, and when each is offered a turn again. */
  private readonly unsentHold = new Map<string, number>();
  /** Bots whose transcript copy failed. The job's own retries end long before an outage does. */
  private readonly transcriptsBehind = new Set<string>();
  private computerOutage: Promise<void> | null = null;
  /** Cuts the outage watch's wait short, so shutdown does not sit out the rest of it. */
  private endOutageWait: (() => void) | null = null;

  constructor() {
    const databaseUrl = process.env.DATABASE_URL ?? "";
    this.prisma = createPrismaClient(databaseUrl);
    this.boss = new PgBoss({ connectionString: databaseUrl, useListenNotify: true });
    this.computerUrl = process.env.OPENTEAM_COMPUTER_URL ?? "http://127.0.0.1:8790";
    this.controlToken = process.env.OPENTEAM_CONTROL_TOKEN ?? "local-compose-only-change-me";
    this.workspaceRoot = process.env.OPENTEAM_WORKSPACE_ROOT ?? "/workspace";
    this.agentData = new AgentDataStore(this.prisma, {
      // Memory extraction runs on the main model, like the turn it reviews.
      memoryInference: async (request) => {
        const inference = await this.agentData.loadInferenceSettings();
        const { signal, ...inferenceRequest } = request;
        const response = await fetch(`${this.computerUrl}${COMPUTER_API_PATHS.inference}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.controlToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...inferenceRequest,
            model: formatPiModelRef(inference),
            reasoning: inference.reasoning,
          }),
          signal: AbortSignal.any([
            AbortSignal.timeout(request.timeoutMs),
            ...(signal ? [signal] : []),
          ]),
        });
        const body = (await response.json()) as { text?: unknown; error?: unknown };
        if (!response.ok || typeof body.text !== "string") {
          throw new Error(
            typeof body.error === "string"
              ? body.error
              : `Memory inference failed (${response.status})`
          );
        }
        return body.text;
      },
    });
    this.projection = new Projection(this.prisma, this.agentData);
    this.messaging = new AgentMessaging(this.prisma, this.boss, this.agentData);
    this.agentData.setTimelineEventSink((tx, input) =>
      appendAgentTimelineEvent(tx, this.messaging, input)
    );
    this.routines = new RoutineService(this.prisma, this.messaging, this.agentData);
    this.messaging.onGroupRoutineSettled = (settled) => this.routines.afterGroupExecution(settled);
    this.pushNotifications = new PushNotificationDispatcher(this.prisma);
    this.boss.on("error", (error) => console.error("pg-boss", error));
  }

  async start(): Promise<void> {
    await this.boss.start();
    for (const name of ["bot-wake", "bot-provision", "transcript-project", "routine-dispatch"]) {
      await this.boss.createQueue(name, { notify: true });
      // createQueue does not update queues created by an earlier version.
      await this.boss.updateQueue(name, { notify: true });
    }
    await this.boss.schedule("routine-dispatch", "* * * * *");
    await this.messaging.recoverRounds();
    await this.recoverDurableWork();
    await this.kickStalledWakes();
    await dispatchTaskContinuations(this.prisma, this.messaging);
    await dispatchRequestChecks(this.prisma, this.messaging);
    await recoverRequestProgress(this.prisma, this.messaging);
    await this.recoverRoutineExecutions();
    await this.reconcileRetiredAgents();
    await this.reconcileAgentStores();
    await this.agentData.reconcileAllActiveBots();
    await this.pushNotifications.drain();
    await this.recoverMemoryReviews();
    await workContinuously<WakeData>(
      this.boss,
      "bot-wake",
      Number(process.env.OPENTEAM_WORKER_CONCURRENCY ?? 8),
      (job) => this.handle(job)
    );
    await workContinuously<ProvisionData>(
      this.boss,
      "bot-provision",
      1,
      (job) => this.handleProvision(job)
    );
    await workContinuously<TranscriptData>(this.boss, "transcript-project", 1,
      (job) => this.handleTranscript(job));
    await workContinuously(this.boss, "routine-dispatch", 1,
      () => this.dispatchRoutinePass());
    this.routineTimer = setInterval(() => {
      void this.dispatchRoutinePass().catch((error) => console.error("routine-dispatch", error));
    }, 1_000);
    this.routineTimer.unref();
    this.agentStoreTimer = setInterval(() => {
      if (this.reconcilingAgentStores) return;
      this.reconcilingAgentStores = true;
      void this.reconcileRetiredAgents().then(() => this.reconcileAgentStores(false))
        .then(async (adopted) => {
          if (adopted > 0) await this.agentData.reconcileAllActiveBots();
        })
        .catch((error) => console.error("agent-store-reconcile", error))
        .finally(() => {
          this.reconcilingAgentStores = false;
        });
    }, 5_000);
    this.agentStoreTimer.unref();
    this.pushNotificationTimer = setInterval(() => {
      void this.pushNotifications
        .drain()
        .catch((error) => console.error("push notification delivery", error));
    }, 2_000);
    this.pushNotificationTimer.unref();
    this.memoryReviewTimer = setInterval(() => {
      void this.recoverMemoryReviews().catch(() => console.error("Memory review recovery failed"));
    }, 5_000);
    this.memoryReviewTimer.unref();
    if (memoryDreamingEnabled()) {
      const tick = () => {
        if (this.stopping || this.dreamPass) return;
        this.dreamPass = this.agentData.reviewMemoryDreams()
          .catch(() => console.error("Memory dream scan failed"))
          .finally(() => { this.dreamPass = null; });
      };
      this.dreamTimer = setInterval(tick, 60_000);
      this.dreamTimer.unref();
      tick();
    }
    this.stalledWakeTimer = setInterval(() => {
      void this.kickStalledWakes().catch((error) => console.error("stalled wake recovery", error));
    }, 30_000);
    this.stalledWakeTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.routineTimer) clearInterval(this.routineTimer);
    this.routineTimer = null;
    if (this.agentStoreTimer) clearInterval(this.agentStoreTimer);
    this.agentStoreTimer = null;
    if (this.pushNotificationTimer) clearInterval(this.pushNotificationTimer);
    this.pushNotificationTimer = null;
    if (this.dreamTimer) clearInterval(this.dreamTimer);
    this.dreamTimer = null;
    if (this.memoryReviewTimer) clearInterval(this.memoryReviewTimer);
    this.memoryReviewTimer = null;
    if (this.stalledWakeTimer) clearInterval(this.stalledWakeTimer);
    this.stalledWakeTimer = null;
    // The timer can be settling a scheduled run and enqueuing its continuation
    // independently of pg-boss. Keep both the queue and database alive until it finishes.
    if (this.routinePass) await Promise.allSettled([this.routinePass]);
    await this.boss.stop({ graceful: true });
    this.endOutageWait?.();
    await this.computerOutage?.catch(() => {});
    // A queue resume already in claim() may register another routine while we wait.
    while (this.concurrentAutomations.size) await Promise.allSettled([...this.concurrentAutomations]);
    await Promise.allSettled([...this.memoryReviews.values()]);
    await this.dreamPass;
    await this.prisma.$disconnect();
  }

  private dispatchRoutinePass(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.routinePass) return this.routinePass;
    this.routinePass = (async () => {
      await dispatchTaskContinuations(this.prisma, this.messaging);
      await dispatchRequestChecks(this.prisma, this.messaging);
      await recoverRequestProgress(this.prisma, this.messaging);
      const reconciliation = await this.agentData.reconcileAutomationFilesBatch(
        this.automationReconcileCursor,
        AUTOMATION_RECONCILE_BATCH_SIZE
      );
      this.automationReconcileCursor = reconciliation.nextCursor;
      await this.recoverRoutineExecutions();
      await this.routines.dispatchDue();
    })().finally(() => { this.routinePass = null; });
    return this.routinePass;
  }

  private async reconcileRetiredAgents(): Promise<void> {
    const pending = await this.prisma.retiredAgent.findMany({
      where: { cleanupPending: true, nextCleanupAt: { lte: new Date() } },
      orderBy: [{ nextCleanupAt: "asc" }, { id: "asc" }],
      take: 4,
      select: { id: true },
    });
    await Promise.all(pending.map(async ({ id }) => {
      try {
        // Rotate even a failing database/filesystem operation out of the front of the batch.
        await this.prisma.retiredAgent.update({ where: { id }, data: {
          nextCleanupAt: new Date(Date.now() + RETIRED_AGENT_CLEANUP_RETRY_MS),
        } });
        const warnings = await cleanupRetiredAgent(this.prisma, (path, init) => this.computerFetch(path, init), this.agentData, id);
        for (const warning of warnings) console.warn(`retired agent cleanup: ${warning}`);
      } catch (error) {
        console.warn(`retired agent cleanup ${id}: ${String(error)}`);
      }
    }));
  }

  /** Ids the owner already deleted; their directory residue must never become a chat again. */
  private async retiredAgentIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const retired = await this.prisma.retiredAgent.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true },
    });
    return new Set(retired.map(({ id }) => id));
  }

  private async reconcileAgentStores(backfill = true): Promise<number> {
    const directoryResponse = await this.computerFetch(COMPUTER_API_PATHS.agentStores, {
      method: "GET",
      headers:
        !backfill && this.agentStoreEtag ? { "if-none-match": this.agentStoreEtag } : undefined,
    });
    if (directoryResponse.status === 304) {
      if (this.pendingAgentStoreRecords.size === 0) return 0;
    } else if (!directoryResponse.ok) {
      throw new Error(`Agent directory discovery failed: ${await directoryResponse.text()}`);
    }
    const responseEtag =
      directoryResponse.status === 304 ? null : directoryResponse.headers.get("etag");
    const directoryPayload =
      directoryResponse.status === 304
        ? null
        : parseAgentDirectorySnapshot(await directoryResponse.json());
    const directories = directoryPayload
      ? directoryPayload.agents.filter((record) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            record.id
          )
        )
      : [...this.pendingAgentStoreRecords.values()];

    let adopted = 0;
    const pending = new Map<string, AgentDirectoryRecord>();
    const agentRecords = directories.filter(({ kind }) => kind === "agent");
    const existingBotIds = new Set(
      agentRecords.length === 0
        ? []
        : (
            await this.prisma.bot.findMany({
              where: { id: { in: agentRecords.map(({ id }) => id) } },
              select: { id: true },
            })
          ).map(({ id }) => id)
    );
    const groupRecords = directories.filter(({ kind }) => kind === "group");
    const existingChannelIds = new Set(
      groupRecords.length === 0
        ? []
        : (
            await this.prisma.channel.findMany({
              where: { id: { in: groupRecords.map(({ id }) => id) } },
              select: { id: true },
            })
          ).map(({ id }) => id)
    );
    // A durable directory is roster authority, but a chat the owner deleted must never be adopted
    // back from the residue a failed cleanup left behind: deleting a chat is final.
    const retired = await this.retiredAgentIds([
      ...agentRecords.map(({ id }) => id),
      ...groupRecords.filter(({ id }) => !existingChannelIds.has(id)).map(({ id }) => id),
    ]);
    for (const record of agentRecords) {
      if (existingBotIds.has(record.id) || retired.has(record.id)) continue;
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`adopt-agent:${record.id}`}))`;
        await lockAgentLifecycle(tx, record.id);
        if (await tx.retiredAgent.findUnique({ where: { id: record.id } })) return false;
        if (await tx.bot.findUnique({ where: { id: record.id } })) return false;
        await tx.bot.create({
          data: {
            id: record.id,
            name: record.name || "New Bot",
            title: record.title,
            description: record.description,
            namedBy: "user",
            notificationsEnabled: record.notifyOnAgentUpdates,
            hiddenFromSidebar: record.hiddenFromSidebar,
            defaultDirectory: this.workspaceRoot,
            status: "active",
            onboardingStatus: "completed",
            onboardingCompletedAt: new Date(record.createdAt),
            createdAt: new Date(record.createdAt),
            conversation: { create: { createdAt: new Date(record.createdAt) } },
          },
        });
        await tx.channel.create({
          data: {
            kind: "bot_dm",
            name: record.name || "New Bot",
            directKey: `bot:${record.id}`,
            createdAt: new Date(record.createdAt),
            members: { create: { botId: record.id, ordinal: 0 } },
          },
        });
        return true;
      });
      if (created) adopted += 1;
    }

    const missingGroupRecords = groupRecords.filter(
      ({ id }) => !existingChannelIds.has(id) && !retired.has(id)
    );
    const candidateGroupMemberIds = [
      ...new Set(missingGroupRecords.flatMap(({ memberIds }) => memberIds.slice(0, 6))),
    ];
    const activeGroupMemberIds = new Set(
      candidateGroupMemberIds.length === 0
        ? []
        : (
            await this.prisma.bot.findMany({
              where: {
                id: { in: candidateGroupMemberIds },
                status: "active",
                subagentIdentity: { is: null },
              },
              select: { id: true },
            })
          ).map(({ id }) => id)
    );
    for (const record of groupRecords) {
      if (existingChannelIds.has(record.id) || retired.has(record.id)) continue;
      const memberIds = [...new Set(record.memberIds)].slice(0, 6);
      if (memberIds.length === 0) continue;
      if (memberIds.some((memberId) => !activeGroupMemberIds.has(memberId))) {
        pending.set(record.id, record);
        continue;
      }
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`adopt-group:${record.id}`}))`;
        // The bulk lookup is only a snapshot. Another worker may have adopted this room and
        // the owner deleted it while we waited; serialize with deleteGroup and recheck its marker.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel:${record.id}`}))`;
        if (await tx.retiredAgent.findUnique({ where: { id: record.id } })) return false;
        if (await tx.channel.findUnique({ where: { id: record.id } })) return false;
        await tx.channel.create({
          data: {
            id: record.id,
            kind: "group",
            name: record.name || "Group",
            description: record.description,
            workingDirectory: this.workspaceRoot,
            createdAt: new Date(record.createdAt),
            members: {
              create: memberIds.map((botId, ordinal) => ({ botId, ordinal })),
            },
          },
        });
        return true;
      });
      if (created) adopted += 1;
    }

    // Retry failed retirement even when discovery returns the same ETag. A failed DELETE does
    // not change the directory inventory, so otherwise a 304 would suppress cleanup forever.
    for (const record of directories.filter(({ id }) => retired.has(id))) {
      try {
        const response = await this.computerFetch(COMPUTER_API_PATHS.agentStore(record.id), {
          method: "DELETE", signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
      } catch (error) {
        pending.set(record.id, record);
        console.warn(`retired agent store ${record.id} could not be discarded: ${String(error)}`);
      }
    }
    this.pendingAgentStoreRecords = pending;
    if (responseEtag) this.agentStoreEtag = responseEtag;

    if (!backfill) return adopted;

    const [bots, groups] = await Promise.all([
      this.prisma.bot.findMany({
        where: { status: { in: ["active", "provisioning"] }, subagentIdentity: { is: null } },
        select: { id: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      }),
      this.prisma.channel.findMany({
        where: { kind: "group", archivedAt: null },
        select: { id: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    for (const owner of [...bots, ...groups]) {
      const response = await this.computerFetch(COMPUTER_API_PATHS.agentStore(owner.id), {
        method: "PUT",
        body: JSON.stringify({ createdAt: owner.createdAt.getTime() }),
      });
      if (!response.ok) {
        throw new Error(`Agent store backfill failed for ${owner.id}: ${await response.text()}`);
      }
    }
    const response = await this.computerFetch(COMPUTER_API_PATHS.reconcileAgentStores, {
      method: "POST",
      body: JSON.stringify({ ownerIds: [...bots, ...groups].map(({ id }) => id) }),
    });
    if (!response.ok) {
      throw new Error(`Agent store ownership reconciliation failed: ${await response.text()}`);
    }
    for (const bot of bots) {
      await this.boss.send("transcript-project", { botId: bot.id });
    }
    return adopted;
  }

  /**
   * A wake left processing by a worker that crashed, or whose failure could not be
   * recorded, is reclaimed by the next claim for its bot once its lease lapses. A bot
   * with no other wake never claims again, and a routine's own ticks are skipped as
   * overlapping that run, so queue the claim here.
   */
  async kickStalledWakes(): Promise<void> {
    const now = new Date();
    const stalled = await this.prisma.inboxEvent.findMany({
      where: {
        status: "processing",
        claimedAt: { lt: new Date(now.getTime() - LEASE_MS) },
        availableAt: { lte: now },
        bot: { status: "active" },
        run: { status: { in: ["queued", "running"] }, NOT: { lease: { is: { expiresAt: { gt: now } } } } },
      },
      distinct: ["botId"],
      select: { botId: true },
      take: 100,
    });
    for (const { botId } of stalled) {
      await this.boss.send("bot-wake", { botId }, { retryLimit: 5, retryDelay: 2, retryBackoff: true, expireInSeconds: 3 * 60 });
    }
  }

  private async recoverDurableWork(): Promise<void> {
    const provisioning = await this.prisma.bot.findMany({
      where: { status: "provisioning" },
      select: { id: true },
    });
    for (const bot of provisioning) {
      await this.boss.send(
        "bot-provision",
        { botId: bot.id },
        {
          retryLimit: 8,
          retryDelay: 2,
          retryBackoff: true,
          expireInSeconds: 3 * 60,
        }
      );
    }

    const bootstrap = await this.prisma.bot.findMany({
      where: { status: "active", onboardingStatus: "pending" },
      select: {
        id: true,
        channelMemberships: {
          where: { channel: { kind: "bot_dm", archivedAt: null } },
          select: { channelId: true },
          take: 1,
        },
      },
    });
    for (const bot of bootstrap) {
      const channelId = bot.channelMemberships[0]?.channelId;
      if (!channelId) continue;
      await this.prisma.$transaction((tx) =>
        this.messaging.enqueueBootstrap(tx, bot.id, channelId)
      );
    }

    await this.wakePendingBots();
  }

  private async wakePendingBots(): Promise<void> {
    const pending = await this.prisma.inboxEvent.findMany({
      where: {
        status: "pending",
        availableAt: { lte: new Date() },
        bot: { status: "active" },
      },
      distinct: ["botId"],
      select: { botId: true },
    });
    for (const event of pending) {
      await this.boss.send(
        "bot-wake",
        { botId: event.botId },
        {
          retryLimit: 5,
          retryDelay: 2,
          retryBackoff: true,
          expireInSeconds: 3 * 60,
        }
      );
    }
  }

  private async recoverRoutineExecutions(): Promise<void> {
    const executions = await this.prisma.routineExecution.findMany({
      where: {
        ...(this.routineRecoveryCursor ? { id: { gt: this.routineRecoveryCursor } } : {}),
        status: { in: ["queued", "running"] },
        OR: [{ runId: { not: null } }, { channelMessageId: { not: null } }],
        routine: {
          OR: [{ bot: { status: "active" } }, { channel: { kind: "group", archivedAt: null } }],
        },
      },
      select: {
        id: true,
        runId: true,
        channelMessageId: true,
        routine: { select: { botId: true, channelId: true } },
        run: { select: { status: true, completedAt: true, error: true } },
      },
      take: 100,
      orderBy: { id: "asc" },
    });
    this.routineRecoveryCursor = executions.length === 100 ? executions.at(-1)!.id : null;
    for (const execution of executions) {
      try {
        if (execution.runId && execution.run) {
          const updated = await this.prisma.$transaction(async tx => {
            const settled = await reconcileRoutineExecution(tx, execution.runId!);
            if (settled) await this.routines.afterExecution(tx, settled);
            return settled;
          });
          if (updated && execution.routine.botId) {
            await this.syncRoutineRunFile(execution.routine.botId, execution.runId);
          }
          continue;
        }
        if (execution.channelMessageId && execution.routine.channelId) {
          await this.recoverGroupRoutineExecution(execution.id, execution.channelMessageId);
        }
      } catch {
        // One broken destination or transient follow-up failure must not hold
        // every other routine's recovery hostage. Its durable state is retried.
        console.warn("Routine execution recovery deferred", { executionId: execution.id });
      }
    }
    // A follow-up holding coalesced events has no wake or room turn until the run before it settles.
    const followUps = await this.prisma.routineExecution.findMany({
      where: {
        ...(this.routineFollowUpCursor ? { id: { gt: this.routineFollowUpCursor } } : {}),
        status: "queued", runId: null, channelMessageId: null,
        routine: { OR: [{ bot: { status: "active" } }, { channel: { kind: "group", archivedAt: null } }] },
      },
      select: { id: true, routineId: true },
      take: 100,
      orderBy: { id: "asc" },
    });
    this.routineFollowUpCursor = followUps.length === 100 ? followUps.at(-1)!.id : null;
    for (const { routineId } of followUps) {
      try { await this.routines.runEventFollowUp(routineId); }
      catch { console.warn("Routine follow-up recovery deferred", { routineId }); }
    }
  }

  private async recoverGroupRoutineExecution(
    executionId: string,
    rootMessageId: string
  ): Promise<void> {
    const settled = await this.prisma.$transaction(async (tx) => {
      const execution = await tx.routineExecution.findUnique({
        where: { id: executionId },
        include: { routine: { select: { runLedger: true, channelId: true } } },
      });
      if (
        !execution ||
        !execution.routine.channelId ||
        !["queued", "running"].includes(execution.status)
      ) {
        return;
      }
      const round = await tx.channelRound.findFirst({
        where: { rootMessageId },
        orderBy: { roundIndex: "desc" },
        include: { deliveries: { select: { status: true } } },
      });
      if (!round) return;
      const state = await groupRoutineState(tx, rootMessageId);
      if (state.active) {
        // Dispatch commits before advancing a room round. A transient handoff
        // failure must recover periodically, without requiring a worker restart.
        if (["queued", "running"].includes(round.status)) return { roundId: round.id };
        return;
      }
      const status = state.failed ? "failed" : "completed";
      const finishedAt = state.completedAt ?? round.completedAt ?? new Date();
      const errorKind =
        status === "failed"
          ? round.status === "failed"
            ? "group_routine_round_failed"
            : "group_routine_delivery_failed"
          : null;
      const updated = await tx.routineExecution.updateMany({
        where: {
          id: execution.id,
          status: { in: ["queued", "running"] },
        },
        data: {
          status,
          completedAt: finishedAt,
          ...(errorKind ? { error: { code: errorKind } } : {}),
        },
      });
      if (updated.count === 0) return;
      await tx.routine.update({
        where: { id: execution.routineId },
        data: {
          runLedger: appendRoutineRunLedger(execution.routine.runLedger, {
            id: execution.id,
            trigger: Array.isArray(execution.events) && execution.events.length ? "event" : execution.kind === "scheduled" ? "schedule" : "manual",
            startedAt: (
              execution.startedAt ??
              execution.enqueuedAt ??
              execution.scheduledFor
            ).getTime(),
            finishedAt: finishedAt.getTime(),
            status: status === "completed" ? "ok" : "error",
            ...(errorKind ? { errorKind } : {}),
          }),
        },
      });
      await tx.event.create({
        data: {
          topic: `routine.execution.${status}`,
          entityId: execution.id,
          payload: {
            executionId: execution.id,
            routineId: execution.routineId,
            channelId: execution.routine.channelId,
            rootMessageId,
            status,
            recovered: true,
          },
        },
      });
      return { executionId: execution.id, routineId: execution.routineId };
    });
    if (settled?.roundId) await this.messaging.advanceRound(settled.roundId);
    else if (settled?.executionId) await this.routines.afterGroupExecution(settled);
  }

  private async handleProvision(job: JobWithMetadata<ProvisionData>): Promise<void> {
    const botId = job.data.botId;
    const bot = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`provision:${botId}`}))`;
      return tx.bot.findUnique({
        where: { id: botId },
        include: {
          channelMemberships: {
            where: { channel: { kind: "bot_dm", archivedAt: null } },
            select: { channelId: true },
            take: 1,
          },
        },
      });
    });
    if (!bot || bot.status === "archived" || bot.status === "active") return;
    if (bot.status === "failed") return;

    try {
      const response = await this.computerFetch(`/v1/workspaces/${bot.id}`, {
        method: "PUT",
        body: JSON.stringify({ path: bot.defaultDirectory }),
        signal: AbortSignal.timeout(3 * 60_000),
      });
      if (!response.ok) throw new Error(await response.text());
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`provision:${botId}`}))`;
        const current = await tx.bot.findUnique({ where: { id: botId } });
        if (!current || current.status === "archived") return;
        await tx.bot.update({
          where: { id: botId },
          data: { status: "active", provisioningError: Prisma.DbNull },
        });
        await tx.event.create({
          data: {
            topic: "bot.ready",
            entityId: botId,
            payload: { botId, defaultDirectory: bot.defaultDirectory },
          },
        });
        const channelId = bot.channelMemberships[0]?.channelId;
        if (channelId && current.onboardingStatus === "pending") {
          await this.messaging.enqueueBootstrap(tx, botId, channelId);
        }
        const pending = await tx.inboxEvent.count({
          where: {
            botId,
            status: "pending",
            availableAt: { lte: new Date() },
          },
        });
        if (pending > 0) {
          await this.boss.send(
            "bot-wake",
            { botId },
            {
              db: fromPrisma(tx),
              retryLimit: 5,
              retryDelay: 2,
              retryBackoff: true,
              expireInSeconds: 3 * 60,
            }
          );
        }
        await this.messaging.scheduleTranscriptProjection(tx, [botId]);
      });
      await this.agentData.projectBot(botId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const finalAttempt = job.retryCount >= job.retryLimit;
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.bot.findUnique({ where: { id: botId } });
        if (!current || current.status === "archived") return;
        await tx.bot.update({
          where: { id: botId },
          data: {
            status: finalAttempt ? "failed" : "provisioning",
            provisioningError: {
              message,
              retryCount: job.retryCount,
              finalAttempt,
            },
          },
        });
        await tx.event.create({
          data: {
            topic: finalAttempt ? "bot.provisioning_failed" : "bot.provisioning_retry",
            entityId: botId,
            payload: {
              botId,
              message,
              retryCount: job.retryCount,
              finalAttempt,
            },
          },
        });
        if (finalAttempt) {
          const subagent = await tx.subagent.findUnique({
            where: { childBotId: botId },
          });
          if (subagent && !["completed", "failed", "stopped"].includes(subagent.status)) {
            const attempt = subagent.currentRunId
              ? await tx.subagentAttempt.findUnique({
                  where: { childRunId: subagent.currentRunId },
                })
              : null;
            await tx.subagent.update({
              where: { id: subagent.id },
              data: {
                status: "failed",
                completedAt: new Date(),
                error: { code: "provisioning_failed", message },
              },
            });
            if (attempt) {
              await tx.subagentAttempt.update({
                where: { id: attempt.id },
                data: {
                  status: "failed",
                  completedAt: new Date(),
                  error: { code: "provisioning_failed", message },
                },
              });
            }
            if (attempt) {
              await this.notifySubagentParent(
                tx,
                {
                  ...subagent,
                  parentRunId: attempt.parentRunId,
                  parentChannelId: attempt.parentChannelId,
                  description: attempt.description,
        prompt: attempt.prompt,
                  currentRunId: attempt.childRunId,
                },
                "failed",
                message
              );
            }
          }
        }
      });
      throw error;
    }
  }

  private async handleTranscript(job: Job<TranscriptData>): Promise<void> {
    const bot = await this.prisma.bot.findUnique({
      where: { id: job.data.botId },
    });
    if (!bot || bot.status === "archived") return;
    const transcript = await buildSafeTranscript(this.prisma, bot.id);
    const fingerprint = transcriptEventsFingerprint(transcript.events);
    if (this.transcriptFingerprints.matches(bot.id, fingerprint)) return;
    try {
      const response = await this.computerFetch(`/v1/transcripts/${bot.id}`, {
        method: "PUT",
        body: JSON.stringify(transcript),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Transcript projection failed: ${await response.text()}`);
    } catch (error) {
      // With the computer down, the watch queues this copy again when the outage ends.
      this.transcriptsBehind.add(bot.id);
      if (computerUnreachable(error)) this.computerReadyAt = 0;
      if (!(await this.computerAnswers())) this.waitForComputer();
      throw error;
    }
    this.transcriptsBehind.delete(bot.id);
    this.transcriptFingerprints.remember(bot.id, fingerprint);
  }

  /** A worker that starts later copies every bot's transcript anyway, so memory is enough here. */
  private async copyTranscriptsBehind(): Promise<void> {
    const botIds = [...this.transcriptsBehind];
    if (!botIds.length) return;
    await this.prisma.$transaction((tx) => this.messaging.scheduleTranscriptProjection(tx, botIds));
    // A copy that fails again puts its bot back.
    for (const botId of botIds) this.transcriptsBehind.delete(botId);
  }

  private async handle(job: Job<WakeData>): Promise<void> {
    const botId = job.data.botId;
    while (!this.stopping) {
      // A turn claimed while the computer is down can only fail, spending its retries on
      // the outage. Its wake stays pending instead, and runs once the computer answers.
      if (!(await this.computerAnswers())) {
        await this.flushWaitingDraftStatuses(botId).catch((error) => console.warn("Draft status during an outage failed", { botId, error: error instanceof Error ? error.message : String(error) }));
        return this.waitForComputer();
      }
      // A turn the computer just would not take is offered again by its own delayed wake,
      // not at once: its wake keeps its place in the queue, so nothing else is claimed either.
      if ((this.unsentHold.get(botId) ?? 0) > Date.now()) return;
      this.unsentHold.delete(botId);
      const claimed = await this.claim(botId);
      if (!claimed) return;
      if (claimed.origin === "routine") {
        const task = this.execute(claimed).catch((error) => {
          console.warn("Automation execution failed; durable recovery will reconcile its run", {
            runId: claimed.runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }).then(async () => {
          // This resume runs outside pg-boss. Track it through settlement so shutdown
          // cannot disconnect the database while it is posting the next wake.
          if (!this.stopping) await this.handle(job).catch(() => {
            if (!this.stopping) console.warn("Automation queue resume failed", { botId });
          });
        }).finally(() => { this.concurrentAutomations.delete(task); });
        this.concurrentAutomations.add(task);
      } else await this.execute(claimed);
    }
  }

  /**
   * A draft's status row needs no model, so it is posted even while its turn waits for the
   * computer. The turn finds the row already there when it runs.
   */
  private async flushWaitingDraftStatuses(botId: string): Promise<void> {
    const waiting = await this.prisma.inboxEvent.findMany({
      where: { botId, type: "draft.response", status: "pending", availableAt: { lte: new Date() }, run: { status: "queued", channelId: { not: null } } },
      select: { runId: true, run: { select: { channelId: true } } },
      take: 20,
    });
    for (const { runId, run } of waiting) await this.messaging.flushDraftNotification({ botId, channelId: run.channelId!, runId });
  }

  /**
   * Whether the computer answers the first thing a turn asks it. Its health check is no guide:
   * a frozen computer still passes the odd one. A degraded computer still takes turns and
   * reports its own errors, and so does one that refuses the request.
   */
  private async computerAnswers(): Promise<boolean> {
    if (Date.now() - this.computerReadyAt < COMPUTER_READY_TTL_MS) return true;
    try {
      const answer = await this.computerFetch("/v1/task-capabilities", { method: "GET", signal: AbortSignal.timeout(COMPUTER_PROBE_TIMEOUT_MS) });
      await answer.body?.cancel();
      if (answer.status >= 500) return false;
      this.computerReadyAt = Date.now();
      return true;
    } catch {
      this.computerReadyAt = 0;
      return false;
    }
  }

  /** One watch per outage: it tells waiting people about a long one, then wakes every bot with work. */
  private waitForComputer(): void {
    if (this.computerOutage) return;
    // A freeze comes and goes; people are told once about the whole of it. Trouble long after
    // the computer settled is a new outage, with its own wait before anyone is told.
    if (this.computerBackAt && Date.now() - this.computerBackAt > COMPUTER_SETTLED_MS) this.computerTroubleSince = 0;
    const since = this.computerTroubleSince ||= Date.now();
    console.warn("The computer is not responding; bot turns wait until it is back");
    this.computerOutage = (async () => {
      while (!this.stopping) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, COMPUTER_RETRY_PROBE_MS);
          this.endOutageWait = () => { clearTimeout(timer); resolve(); };
        });
        if (this.stopping) return;
        try {
          const answers = await this.computerAnswers();
          // Shutdown closes the database next; nothing more is written from here.
          if (this.stopping) return;
          if (!answers) {
            if (Date.now() - since >= COMPUTER_OUTAGE_NOTICE_MS) await this.announceComputerOutage(since);
            continue;
          }
          this.computerBackAt = Date.now();
          await this.wakePendingBots();
          await this.copyTranscriptsBehind();
          console.warn(`The computer is back after ${Math.round((Date.now() - since) / 1000)}s`);
          return;
        } catch (error) {
          console.error("computer outage watch", error);
        }
      }
    })().finally(() => { this.computerOutage = null; });
  }

  /** Once per chat and outage, and only where a person's message is what waits. */
  async announceComputerOutage(since: number): Promise<void> {
    const waiting = await this.prisma.run.findMany({
      where: {
        status: "queued",
        origin: { in: [...RECONCILED_ORIGINS] },
        bot: { status: "active", subagentIdentity: { is: null } },
        channel: { archivedAt: null },
        inboxEvents: { some: { status: "pending" } },
      },
      distinct: ["channelId"],
      select: { id: true, channelId: true },
    });
    for (const { id, channelId } of waiting) {
      await this.prisma.$transaction(async (tx) => {
        // Another worker, or an earlier wave of the same freeze, may have said so already.
        if (await latestIsInterruptionNotice(tx, channelId!)) return;
        const created = await tx.channelMessage.createManyAndReturn({
          data: [{
            channelId: channelId!,
            clientId: `computer-outage:${channelId}:${since}`,
            sender: "system" as const,
            content: COMPUTER_OUTAGE_NOTICE,
            // Clients show this event's text as a centred notice.
            metadata: { type: "event", event: { type: "turn-interrupted", reason: "computer", runId: id } },
          }],
          skipDuplicates: true,
          select: { id: true },
        });
        // Open chats refresh on events, not on the row alone.
        for (const message of created) await tx.event.create({
          data: { topic: "channel.message.updated", entityId: message.id, payload: { channelId: channelId!, messageId: message.id } },
        });
      });
    }
  }

  private async claim(botId: string): Promise<Claimed | null> {
    const ownerId = crypto.randomUUID();
    const staleAt = new Date(Date.now() - LEASE_MS);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${TASK_RECOVERY_LOCK}))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${botId}`}))`;
        // A crash can land between the terminal run event and lease cleanup.
        // Such a lease must not block fresh input until its heartbeat expires.
        await tx.botRunLease.deleteMany({
          where: { botId, OR: [
            { expiresAt: { lt: new Date() } },
            { run: { status: { in: ["completed", "failed", "cancelled", "interrupted"] } } },
          ] },
        });
        const existingLeases = await tx.botRunLease.findMany({ where: { botId } });
        const foregroundBusy = existingLeases.some(lease => lease.scope === "foreground");
        const automations = existingLeases.filter(lease => lease.scope.startsWith("automation:"));
        if (foregroundBusy && automations.length >= 4) return null;
        const pendingCandidates = await tx.inboxEvent.findMany({
          where: {
            botId,
            OR: [
              { status: "pending" },
              { status: "processing", claimedAt: { lt: staleAt } },
            ],
            availableAt: { lte: new Date() },
            bot: { status: "active" },
            run: {
              status: { in: ["queued", "running"] },
              ...(foregroundBusy ? { origin: "routine" as const } : automations.length >= 4 ? { origin: { not: "routine" as const } } : {}),
            },
          },
          orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
          include: {
            bot: { include: { subagentIdentity: true } },
            conversation: true,
            run: { include: { channel: true } },
          },
        });
        // Feedback has no ChannelDelivery, so room-delivery validation below
        // cannot protect it. Recheck the destination at claim, after serializing
        // with membership edits; sort locks when feedback spans several chats.
        // Room deletion takes execution before membership. A mixed queue can
        // select a delivery after inspecting feedback, so take all candidate
        // execution locks first, in one order, before any membership lock.
        const executionChannels = [...new Set(pendingCandidates
          .filter(candidate => candidate.run.deliveryId ||
            (candidate.type === "user.reaction" && candidate.run.channel?.kind === "group"))
          .flatMap(candidate => candidate.run.channelId ? [candidate.run.channelId] : []))].sort();
        for (const channelId of executionChannels) await lockGroupExecution(tx, channelId);
        const feedbackChannels = [...new Set(pendingCandidates
          .filter(candidate => candidate.type === "user.reaction")
          .flatMap(candidate => candidate.run.channelId ? [candidate.run.channelId] : []))].sort();
        for (const channelId of feedbackChannels)
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel:${channelId}`}))`;
        const candidates = [];
        for (const candidate of pendingCandidates) {
          const handoff = candidate.type === "automation.wake_parent" ? await tx.automationResult.findUnique({
            where: { wakeRunId: candidate.runId },
            select: { run: { select: { botId: true, status: true, error: true, requestStoppedAt: true } } },
          }) : null;
          const automationRoot = (candidate.payload as { automationContextRunId?: string } | null)?.automationContextRunId;
          if ((handoff && (handoff.run.botId !== botId || requestIsStopped(handoff.run))) ||
              (candidate.run.origin === "routine" && automationRoot &&
              (await automationContinuationRoute(tx, botId, automationRoot))?.origin !== "routine")) {
            const completedAt = new Date();
            const error = { code: "automation_context_ended" };
            await tx.inboxEvent.update({ where: { id: candidate.id }, data: { status: "completed", completedAt, error } });
            await tx.run.update({ where: { id: candidate.runId }, data: { status: "cancelled", completedAt, error } });
            continue;
          }
          if (candidate.type === "user.reaction" && (!candidate.run.channelId ||
              !await tx.channel.findFirst({ where: {
                id: candidate.run.channelId, archivedAt: null, members: { some: { botId } },
              }, select: { id: true } }))) {
            const completedAt = new Date();
            const error = { code: "reaction_channel_unavailable" };
            await tx.inboxEvent.update({ where: { id: candidate.id }, data: { status: "completed", completedAt, error } });
            await tx.run.update({ where: { id: candidate.runId }, data: { status: "cancelled", completedAt, error } });
            continue;
          }
          if (isManagedDraftWake(candidate)) {
            const prepared = await prepareDraftNotification(tx, candidate);
            if (!prepared) {
              const completedAt = new Date();
              await tx.inboxEvent.update({ where: { id: candidate.id }, data: { status: "completed", completedAt } });
              await tx.run.update({ where: { id: candidate.runId }, data: { status: "completed", completedAt } });
              await tx.event.create({ data: { topic: "draft.notification.already_reported", entityId: candidate.id,
                payload: { botId, runId: candidate.runId } } });
              continue;
            }
            candidate.payload = prepared.payload as Prisma.JsonObject;
          }
          if (candidate.run.origin === "user" || await requestWakeAllowed(tx, candidate)) candidates.push(candidate);
          else {
            const settledAt = new Date();
            await tx.inboxEvent.update({ where: { id: candidate.id }, data: { status: "completed", completedAt: settledAt } });
            await tx.run.update({ where: { id: candidate.runId }, data: { status: "cancelled", completedAt: settledAt, error: { code: "request_check_superseded" } } });
          }
        }
        // As in the reference's automation runs, a routine hears from its background work once
        // none of it is still running; the last result to finish wakes it with all of them.
        const busyRoutines = new Set<string>();
        for (const context of new Set(candidates.flatMap((candidate) => routineRevivalContext(candidate) ?? [])))
          if (await automationBackgroundWorkRunning(tx, botId, context)) busyRoutines.add(context);
        const inbox = candidates.find(candidate => {
          if (candidate.run.origin !== "routine") return !foregroundBusy;
          const payload = candidate.payload as { automationContextRunId?: string };
          if (busyRoutines.has(routineRevivalContext(candidate) ?? "")) return false;
          return !automations.some(lease => lease.scope === `automation:${payload.automationContextRunId ?? candidate.runId}`);
        });
        if (!inbox) return null;
        if (inbox.run.deliveryId && inbox.run.channelId) {
          // Selection is only a snapshot. Serialize the claim with room
          // supersession before changing any inbox, delivery, or run state.
          await lockGroupExecution(tx, inbox.run.channelId);
          const current = await tx.inboxEvent.findUnique({
            where: { id: inbox.id },
            include: { run: { include: { delivery: true } } },
          });
          if (!current ||
              !(current.status === "pending" || (current.status === "processing" && current.claimedAt && current.claimedAt < staleAt)) ||
              !["queued", "running"].includes(current.run.status) ||
              !["queued", "processing"].includes(current.run.delivery?.status ?? "")) return null;
        }
        const payload = inbox.payload as {
          content?: string;
          attachments?: unknown;
          clientId?: string;
          channelId?: string;
          peerBotId?: string;
          automationContextRunId?: string;
          taskContextRunId?: string;
          interruptedRunId?: unknown;
        };
        if (!payload.content || !payload.clientId) {
          await tx.inboxEvent.update({
            where: { id: inbox.id },
            data: { status: "failed", error: { code: "invalid_payload" } },
          });
          return null;
        }
        // The sender this wake continues the work of. Every origin honours it except a
        // message the owner typed, which is always the owner's.
        const peerBotId = wakePeerBotId(inbox.type, inbox.payload);
        // Restricted room turns share only the room's peer session. Never open
        // the sender's private DM session or the owner's session for that room.
        const peerRoom = peerBotId && inbox.run.channel?.kind === "group" ? inbox.run.channel.id : undefined;
        if (peerBotId && !peerRoom && inbox.run.origin !== "routine") {
          // Serialize peer context creation with the sender's archive update.
          // Either cleanup sees this session, or we see the archived sender.
          const sender = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM "Bot" WHERE id = ${peerBotId}::uuid AND status <> 'archived' FOR SHARE`;
          if (!sender.length) {
            const completedAt = new Date();
            const error = { code: "peer_archived" };
            await tx.inboxEvent.update({ where: { id: inbox.id }, data: { status: "completed", completedAt, error } });
            await tx.run.update({ where: { id: inbox.runId }, data: { status: "cancelled", completedAt, error } });
            return null;
          }
        }
        const lease = await tx.botRunLease.createMany({
          data: {
            botId,
            scope: inbox.run.origin === "routine" ? `automation:${payload.automationContextRunId ?? inbox.runId}` : "foreground",
            runId: inbox.runId,
            ownerId,
            // Use the claim instant, not PostgreSQL's transaction start. File imports
            // compare this timestamp with the definition observed on disk.
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + LEASE_MS),
          },
          skipDuplicates: true,
        });
        if (lease.count === 0) throw new BotRunLeaseContended();
        await tx.inboxEvent.update({
          where: { id: inbox.id },
          data: {
            status: "processing",
            claimedAt: new Date(),
            attempts: { increment: 1 },
          },
        });
        const batch = draftResponseBatch(inbox, candidates) ?? revivalBatch(inbox, candidates);
        if (batch) {
          const settledAt = new Date();
          const folded = batch.folded.map((wake) => wake.id);
          await tx.inboxEvent.updateMany({ where: { id: { in: folded } }, data: { status: "completed", claimedAt: settledAt, completedAt: settledAt } });
          await tx.run.updateMany({ where: { id: { in: batch.folded.map((wake) => wake.runId) } }, data: { status: "completed", startedAt: settledAt, completedAt: settledAt } });
          for (const wake of batch.folded) {
            await tx.inboxEvent.update({ where: { id: wake.id }, data: { payload: { ...(wake.payload as Prisma.JsonObject), batchedIntoRunId: inbox.runId } } });
            await tx.event.create({ data: { topic: "inbox.completed", entityId: wake.id, payload: { inboxId: wake.id, runId: wake.runId, batchedIntoRunId: inbox.runId } } });
          }
          // The claimed wake carries the whole batch from now on, also if it is claimed again.
          const saved = foldedRevivals(inbox, batch.folded);
          await tx.inboxEvent.update({ where: { id: inbox.id }, data: { payload: {
            ...(inbox.payload as Prisma.JsonObject), content: batch.content,
            ...(saved.length ? { foldedRevivals: saved as unknown as Prisma.JsonArray } : {}),
          } } });
          const messageId = (inbox.payload as { messageId?: unknown }).messageId;
          if (typeof messageId === "string") await tx.message.update({ where: { id: messageId }, data: { content: batch.content } });
        }
        if (inbox.run.deliveryId) {
          const delivery = await tx.channelDelivery.update({
            where: { id: inbox.run.deliveryId },
            data: { status: "processing", startedAt: new Date() },
            include: { round: { select: { rootMessageId: true } } },
          });
          await tx.routineExecution.updateMany({ where: { channelMessageId: delivery.round.rootMessageId, status: "queued" }, data: { status: "running", startedAt: new Date() } });
        }
        await tx.run.update({
          where: { id: inbox.runId },
          data: { status: "running", startedAt: new Date() },
        });
        if (
          inbox.bot.subagentIdentity?.currentRunId === inbox.runId &&
          ["provisioning", "queued"].includes(inbox.bot.subagentIdentity.status)
        ) {
          await tx.subagent.update({
            where: { id: inbox.bot.subagentIdentity.id },
            data: { status: "running", startedAt: new Date() },
          });
          await tx.subagentAttempt.updateMany({
            where: {
              subagentId: inbox.bot.subagentIdentity.id,
              childRunId: inbox.runId,
              status: { in: ["provisioning", "queued"] },
            },
            data: { status: "running", startedAt: new Date() },
          });
        }
        await tx.routineExecution.updateMany({
          where: { runId: inbox.runId, status: "queued" },
          data: { status: "running", startedAt: new Date() },
        });
        if (inbox.run.origin === "bootstrap") {
          await tx.bot.update({
            where: { id: botId },
            data: { onboardingStatus: "running" },
          });
          await tx.event.create({
            data: {
              topic: "bot.bootstrap.started",
              entityId: botId,
              payload: { botId, runId: inbox.runId },
            },
          });
        }
        await tx.event.create({
          data: {
            topic: "inbox.claimed",
            entityId: inbox.id,
            payload: { inboxId: inbox.id, runId: inbox.runId, ownerId },
          },
        });
        const runtimeOwners = subagentRuntimeOwners(botId, inbox.bot.subagentIdentity);
        const contextAddress = contextScopeForRun(
          inbox.run.origin,
          inbox.run.channelId,
          inbox.conversationId,
          payload.automationContextRunId ?? inbox.runId,
          // Old queued messages may have no sender field. Give those a fresh session.
          // Work a peer turn started (a task, a shell, a check, a card the owner then
          // answered) resumes in that peer's session.
          peerRoom ?? (inbox.type === "agent.message" ? peerBotId ?? inbox.runId : peerBotId)
        );
        const contextSession = await tx.contextSession.upsert({
          where: {
            botId_scope_scopeId: {
              botId,
              scope: contextAddress.scope,
              scopeId: contextAddress.scopeId,
            },
          },
          create: {
            botId,
            scope: contextAddress.scope,
            scopeId: contextAddress.scopeId,
            ...(contextAddress.scope === "home"
              ? {
                  runtimeSessionId: inbox.bot.runtimeSessionId,
                  runtimeSessionPath: inbox.bot.runtimeSessionPath,
                  compactionEpoch: inbox.conversation.compactionEpoch,
                }
              : {}),
          },
          update: {},
        });
        return {
          runChannelId: inbox.run.channelId,
          inboxId: inbox.id,
          inboxType: inbox.type,
          runId: inbox.runId,
          botId,
          contextSessionId: contextSession.id,
          peerSession: contextAddress.scope === "peer",
          peerBotId,
          ...runtimeOwners,
          conversationId: inbox.conversationId,
          ownerId,
          content: batch?.content ?? payload.content,
          taskContextRunId: payload.taskContextRunId,
          interruptedRunId: typeof payload.interruptedRunId === "string" ? payload.interruptedRunId : null,
          images: await this.messaging.assets.runtimeImages(assetRefs(payload.attachments)),
          clientId: payload.clientId,
          cwd: this.workspaceRoot,
          sessionPath: contextSession.runtimeSessionPath,
          channelId: inbox.run.channelId ?? String(payload.channelId ?? ""),
          deliveryId: inbox.run.deliveryId,
          origin: inbox.run.origin,
          runtimeProfile: inbox.bot.subagentIdentity ? "subagent" : "agent",
          subagentType:
            (inbox.bot.subagentIdentity?.subagentType as SubagentType | undefined) ?? null,
          readOnly: inbox.bot.subagentIdentity?.readOnly ?? false,
          inferenceParentRunId: inbox.bot.subagentIdentity?.parentRunId ?? null,
          taskConfiguration: inbox.bot.subagentIdentity?.taskConfiguration ? parseTaskConfiguration(inbox.bot.subagentIdentity.taskConfiguration) : null,
          attachmentOwnerBotId: inbox.bot.subagentIdentity?.parentBotId ?? inbox.bot.id,
          fileAttachments: Array.isArray(inbox.bot.subagentIdentity?.fileAttachments)
            ? inbox.bot.subagentIdentity.fileAttachments.filter(
                (value): value is string => typeof value === "string"
              )
            : [],
        };
      });
    } catch (error) {
      if (error instanceof BotRunLeaseContended) return null;
      const code = (error as { code?: string }).code;
      if (code === "P2002") return null;
      throw error;
    }
  }

  private async execute(claimed: Claimed): Promise<void> {
    const heartbeat = setInterval(() => {
      void this.heartbeat(claimed).catch((error) => console.error("run heartbeat", error));
    }, 30_000);
    let completion: Extract<ComputerEvent, { type: "turn.completed" }> | null = null;
    let sent = false;
    try {
      let draftStatusAcknowledged = false;
      let draftStatusText: string | null = null;
      if (claimed.inboxType === "draft.response") {
        // Publish before computer dispatch: a model outage cannot lose the status acknowledgement.
        const notification = await this.messaging.flushDraftNotification(claimed);
        draftStatusAcknowledged = notification?.acknowledgement.sent === true;
        if (notification && "message_id" in notification.acknowledgement) {
          const status = await this.prisma.channelMessage.findFirst({ where: {
            id: String(notification.acknowledgement.message_id), channelId: claimed.channelId, senderBotId: claimed.botId,
          }, select: { content: true } });
          draftStatusText = status?.content ?? null;
        }
      }
      await this.reconcileContextState(claimed);
      const skillAgent = pluginSkillAgent(claimed.runtimeProfile, claimed.subagentType);
      const [pluginContext, inference, configuredTasks] = await Promise.all([
        subagentLoadsPluginContext(claimed.subagentType)
          ? pluginRuntimeContext(this.prisma, claimed.pluginBotId, skillAgent)
          : pluginSkillInstructions(this.prisma, claimed.pluginBotId, skillAgent).then((skillInstructions) => ({
              dynamicNamespaces: [], skillInstructions, pluginRuntimePackages: [],
            })),
        this.agentData.loadInferenceSettings(),
        this.agentData.loadTaskConfiguration(),
      ]);
      const capabilityResponse = await this.computerFetch("/v1/task-capabilities", { method: "GET" });
      if (!capabilityResponse.ok) throw new Error("Could not determine Task computer capabilities");
      const capabilities = await capabilityResponse.json() as TaskCapabilities;
      if (typeof capabilities.desktopAvailable !== "boolean" || typeof capabilities.boxAvailable !== "boolean") throw new Error("Invalid Task computer capabilities");
      const taskConfiguration = selectTaskConfiguration(claimed.taskConfiguration ?? configuredTasks, capabilities);
      // Plugin skills are global/read-only inputs. User workflows are rendered
      // later by platformInstructions and therefore win on conflict.
      // Capture before reading context: a change during that read must invalidate its later reply too.
      const draftSnapshot = claimed.inboxType === "draft.response"
        ? await this.messaging.draftReplySnapshot(claimed) : null;
      const platformPrompt = await this.messaging.platformPrompt(claimed.botId, claimed.contextSessionId,
        pluginContext.skillInstructions, claimed.runChannelId, taskConfiguration, claimed.origin, claimed.peerBotId, claimed.runId);
      // Replay failed user inputs whose durable-session delivery was never
      // acknowledged, including a turn a typed message superseded before its input
      // reached the model. Runtime message IDs prevent duplication after a lost ack.
      const missed = (claimed.runtimeProfile === "agent" && claimed.origin !== "routine" && claimed.origin !== "agent" && !claimed.peerSession ? await this.prisma.inboxEvent.findMany({ where: { botId: claimed.botId, conversationId: claimed.conversationId, runId: { not: claimed.runId }, run: { channelId: claimed.channelId, origin: "user", inputDeliveredAt: null, OR: [{ status: { in: ["failed", "interrupted"] } }, { status: "cancelled", error: { path: ["code"], equals: "priority_peer_interrupt" } }] } }, orderBy: { createdAt: "asc" }, take: 20 }) : [])
        // An answer to a card a peer's work posted belongs to that peer's session, not this one.
        .filter((event) => !wakePeerBotId(event.type, event.payload));
      // Replayed inputs travel in the same request as this turn's images, so they share its
      // inline budget (the computer refuses bodies over 128 MiB); this turn's images go first.
      const budget = {
        images: MAX_TURN_INLINE_IMAGES - claimed.images.length,
        bytes: MAX_TURN_INLINE_IMAGE_BYTES - claimed.images.reduce((total, image) => total + dataUrlBytes(image.url), 0),
      };
      const missedMessages: Array<{ id: string; content: string; images: Array<{ url: string; alt?: string }> }> = [];
      for (const event of missed) {
        const payload = event.payload as { content?: string; clientId?: string; attachments?: unknown };
        if (!payload.content || !payload.clientId) continue;
        missedMessages.push({ id: `input:${payload.clientId}`, content: `[SAND_HIDDEN_PROMPT]Earlier user input whose delivery was interrupted:\n${payload.content}`, images: await this.messaging.assets.runtimeImages(assetRefs(payload.attachments), budget) });
      }
      let draftContent = claimed.content;
      if (draftStatusText) draftContent += `\n\nThe platform already delivered this status, computed from stored card states at publication time:\n${draftStatusText}\nDo not repeat it. Those counts are historical; use the current draft state below for any outstanding request.`;
      if (draftSnapshot) draftContent += `\n\nCurrent draft state at dispatch: ${JSON.stringify(draftSnapshot.counts)}. Do not ask about revisions when pending is zero. If SendToUser reports draft_state_changed, nothing was delivered: reconsider with its fresh counts and retry any still-useful warning, question, or other requested information. Finish silently when only an obsolete draft question remains.`;
      const instructions = platformPrompt.instructions;
      // Subagents run on the parent run's recorded model and reasoning, so a
      // settings change mid-run never switches models inside one task tree.
      const inferenceParent = claimed.inferenceParentRunId
        ? await this.prisma.run.findUnique({ where: { id: claimed.inferenceParentRunId } })
        : null;
      const selectedInference = inferenceParent?.inferenceProvider && inferenceParent.inferenceModel
        ? { providerId: inferenceParent.inferenceProvider, modelId: inferenceParent.inferenceModel,
            reasoning: inferenceParent.inferenceReasoning
              ? normalizePiReasoningLevel(inferenceParent.inferenceReasoning) : inference.reasoning }
        : inference;
      await this.prisma.run.update({ where: { id: claimed.runId }, data: {
        inferenceProvider: selectedInference.providerId,
        inferenceModel: selectedInference.modelId,
        inferenceReasoning: selectedInference.reasoning,
        taskConfiguration: JSON.parse(JSON.stringify(taskConfiguration)),
      } });
      const turnRequest = {
        runId: claimed.runId,
        botId: claimed.botId,
        contextSessionId: claimed.contextSessionId,
        screenBotId: claimed.screenBotId,
        conversationId: claimed.conversationId,
        sessionPath: claimed.sessionPath,
        content: turnContentWithNotes({
          origin: claimed.origin,
          inboxType: claimed.inboxType,
          runtimeProfile: claimed.runtimeProfile,
          notes: [
            platformPrompt.automationStatus, platformPrompt.agentProfileUpdate, platformPrompt.instructionsUpdate,
            claimed.taskContextRunId && claimed.origin !== "routine" && claimed.runtimeProfile === "agent"
              ? `This continuation belongs to request ${claimed.taskContextRunId}. Omit request_run_id in ReportRequestProgress to use that request. Confirm a check was saved before telling the user it is scheduled.`
              : null,
          ],
          unfinishedTasks: await this.supersededUnfinishedRun(claimed),
        }, draftContent),
        ...(draftSnapshot ? { draftStateRevision: draftSnapshot.revision } : {}),
        prependMessages: [...missedMessages, ...(platformPrompt.ambientContext ? [{
          id: `${claimed.clientId}:ambient`,
          content: `[SAND_HIDDEN_PROMPT]${platformPrompt.ambientContext}`,
        }] : [])],
        images: claimed.images,
        clientMessageId: claimed.clientId,
        cwd: claimed.cwd,
        instructions,
        userInfo: platformPrompt.userInfo,
        userInfoEpoch: platformPrompt.userInfoEpoch ?? undefined,
        connectorInstructions: pluginContext.skillInstructions,
        agentProfileSnapshot: platformPrompt.agentProfileSnapshot ?? undefined,
        todoUpdate: platformPrompt.todoUpdate,
        resetSelfSummaryCount: wakeResetsSelfSummaryCount(claimed.inboxType),
        // The status is already visible. Event turns can ask useful questions,
        // but the runtime must not nudge them to send another acknowledgement.
        requestSource: draftStatusAcknowledged ? "event" : runtimeRequestSourceForOrigin(claimed.origin, claimed.inboxType),
        ...(draftStatusAcknowledged ? { draftStatusAcknowledged: true } : {}),
        channelId: claimed.channelId,
        deliveryId: claimed.deliveryId,
        runtimeProfile: claimed.runtimeProfile,
        subagentType: claimed.subagentType ?? undefined,
        taskConfiguration,
        readOnly: claimed.readOnly,
        timeZone: await this.messaging.userTimeZone(),
        model: formatPiModelRef(selectedInference),
        reasoning: selectedInference.reasoning,
        fileAttachments: claimed.fileAttachments,
        attachmentOwnerBotId: claimed.attachmentOwnerBotId,
        dynamicNamespaces: pluginContext.dynamicNamespaces,
        pluginRuntimePackages: pluginContext.pluginRuntimePackages,
      } satisfies ComputerTurnRequest;
      const streamAbort = new AbortController();
      sent = true;
      const response = await dispatchComputerTurn(this.prisma, claimed.runId, (dispatchSignal) => fetch(`${this.computerUrl}${COMPUTER_API_PATHS.turns}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.controlToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(turnRequest),
        signal: AbortSignal.any([streamAbort.signal, dispatchSignal, AbortSignal.timeout(24 * 60 * 60_000)]),
      }));
      if (!response.ok || !response.body) {
        const body = await response.text();
        const reason = rejectionReason(body);
        if (response.status >= 400 && response.status < 500 && !RETRYABLE_TURN_STATUSES.has(response.status) && reason)
          throw new TurnRejectedError(response.status, reason);
        throw new Error(`Computer rejected turn: ${response.status} ${body}`);
      }
      await consumeComputerEvents(response.body, async (event) => {
        if (event.type === "memory.suppress") {
          await this.agentData.suppressMemoryLearning(claimed.botId, claimed.runId);
          return;
        }
        if (event.type === "prompt.delivered") {
          this.computerTroubleSince = 0;
          await this.recordInputDelivery(claimed, missed.map((input) => input.runId));
          await this.messaging.acknowledgePlatformPrompt(claimed.botId, claimed.contextSessionId, platformPrompt);
        }
        await this.projection.apply(claimed.runId, claimed.conversationId, claimed.botId, event);
        // Only completion transitions can enqueue a push. Token
        // deltas are frequent and previously caused two empty outbox scans
        // per NDJSON event; the 2s safety timer still covers every other path.
        if (computerEventQueuesPushNotification(event)) {
          void this.pushNotifications
            .drain()
            .catch((error) => console.error("push notification delivery", error));
        }
        if (event.type === "turn.completed") completion = event;
      }, () => streamAbort.abort());
      if (!completion)
        throw new Error("Computer stream ended without an authoritative turn completion");
      const completionFailure = turnCompletionFailure(completion);
      if (completionFailure) throw completionFailure;
      await this.pickUpRoutineFiles(claimed);
      await this.settleCompletedWake(claimed);
    } catch (error) {
      await this.pickUpRoutineFiles(claimed);
      // Without a completion the computer never settled the turn: it was
      // unreachable or went away mid-stream. A reported failure is final, and so is a refusal.
      const interrupted = !completion && !(error instanceof TurnRejectedError);
      await this.fail(claimed, error, interrupted, interrupted && (!sent || neverConnected(error)));
    } finally {
      clearInterval(heartbeat);
    }
  }

  // A replay must never be marked delivered without a durable link to the turn
  // that answered it. Otherwise no retry or memory reviewer can find that input.
  private async recordInputDelivery(claimed: Pick<Claimed, "runId" | "botId" | "inboxId">, replayed: string[]) {
    const mark = (db: Prisma.TransactionClient) => db.run.updateMany({
      where: { botId: claimed.botId, id: { in: [claimed.runId, ...replayed] }, inputDeliveredAt: null },
      data: { inputDeliveredAt: new Date() },
    });
    if (!replayed.length) return mark(this.prisma);
    await this.prisma.$transaction(async tx => {
      await mark(tx);
      const linked = await tx.$executeRaw`
        UPDATE "InboxEvent"
        SET "payload" = "payload" || jsonb_build_object('replayedRunIds',
          coalesce("payload"->'replayedRunIds', '[]'::jsonb) || ${JSON.stringify(replayed)}::jsonb)
        WHERE id = ${claimed.inboxId}::uuid AND "runId" = ${claimed.runId}::uuid AND "botId" = ${claimed.botId}::uuid`;
      if (!linked) throw new Error("Missing delivery receipt for replayed inputs");
    });
  }

  /** Imports the routine files of this turn's bot (for a task, of the bot that launched it)
   * while the turn still holds its lease, so a file the turn wrote is attributed to it. Picked
   * up later it would belong to no run, and a peer's routine would fire with the owner's access. */
  private async pickUpRoutineFiles(claimed: Claimed): Promise<void> {
    try {
      await this.agentData.reconcileAutomationFiles(claimed.attachmentOwnerBotId);
    } catch (error) {
      console.error("routine file pickup", error);
    }
  }

  private async settleCompletedWake(claimed: Claimed): Promise<void> {
    const needsMemoryReview = claimed.runtimeProfile === "agent" &&
      turnMayBeReviewedForMemory(claimed.origin, claimed.inboxType);
    const settlement = await this.prisma.$transaction(async (tx) => {
      // Routine settlement may launch a follow-up. Acquire its owner gate before any run or
      // inbox row, matching retirement and routine launch instead of inverting their order.
      await lockAgentLifecycle(tx, claimed.botId);
      // Request settlement below takes the bot's claim gate after this lease is deleted, while a
      // claim holds that gate and then clears finished leases. Take the gate first, as claims do.
      // Routine and subagent turns skip request settlement. A group routine's follow-up takes its
      // members' claim gates in ID order, so holding this one first would invert that order.
      const settlesRequest = claimed.runtimeProfile !== "subagent" && claimed.origin !== "routine";
      if (settlesRequest) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${claimed.botId}`}))`;
      await tx.$executeRaw`SELECT id FROM "Run" WHERE id = ${claimed.runId}::uuid FOR NO KEY UPDATE`;
      const current = await tx.run.findUnique({ where: { id: claimed.runId }, select: { status: true } });
      if (await tx.botRunLease.findFirst({
        where: { runId: claimed.runId, ownerId: { not: claimed.ownerId } },
        select: { runId: true },
      })) return null;
      // Stop can win before a buffered successful completion is projected. Keep its
      // cancellation authoritative, but still settle the inbox and release our lease.
      if (current?.status === "cancelled") return "cancelled" as const;
      if (current?.status !== "completed") return null;
      const inbox = await tx.inboxEvent.findUnique({ where: { id: claimed.inboxId }, select: { status: true, payload: true } });
      if (!inbox) return null;
      // A later file or delivery error must not re-arm memory review or repeat
      // transactional settlement that already committed successfully.
      if (inbox.status === "completed") return "already-settled" as const;
      const completedAt = new Date();
      await tx.inboxEvent.update({
        where: { id: claimed.inboxId },
        data: { status: "completed", completedAt },
      });
      let reviewQueued = false;
      const retry = needsMemoryReview && claimed.origin === "handoff_resume"
        ? await retryTypedSource(tx, claimed.botId, claimed.runId) : null;
      if (needsMemoryReview && (claimed.origin !== "handoff_resume" || retry)) {
        // Commit the review intent with settlement. A stopped worker can be replaced
        // before either the group reply is published or extraction starts.
        const bot = await tx.bot.findUniqueOrThrow({ where: { id: claimed.botId }, select: { memoryRevision: true } });
        const shared = await tx.memoryRevision.findUnique({ where: { scope: "user" }, select: { revision: true } });
        const accepted = retry ? retry.inputRevision : inputRevision(inbox.payload);
        if (accepted === undefined || accepted === await memoryInputRevision(tx, claimed.botId)) {
          const receipt = await tx.run.updateMany({ where: { id: claimed.runId, memoryLearningSuppressed: false }, data: {
            memoryReviewPending: true,
            memoryReviewRevision: bot.memoryRevision + (shared?.revision ?? 0),
          } });
          reviewQueued = receipt.count > 0;
        }
      }
      const settledRoutine = await reconcileRoutineExecution(tx, claimed.runId);
      if (settledRoutine) await this.routines.afterExecution(tx, settledRoutine);
      if (claimed.origin === "bootstrap") {
        const onboarding = await tx.bot.updateMany({
          where: { id: claimed.botId, onboardingStatus: "running" },
          data: {
            onboardingStatus: "completed",
            onboardingCompletedAt: completedAt,
          },
        });
        if (onboarding.count > 0) {
          await tx.event.create({
            data: {
              topic: "bot.bootstrap.completed",
              entityId: claimed.botId,
              payload: { botId: claimed.botId, runId: claimed.runId },
            },
          });
        }
      }
      await tx.botRunLease.deleteMany({
        where: { botId: claimed.botId, ownerId: claimed.ownerId },
      });
      await tx.event.create({
        data: {
          topic: "inbox.completed",
          entityId: claimed.inboxId,
          payload: { inboxId: claimed.inboxId, runId: claimed.runId },
        },
      });
      await this.messaging.scheduleTranscriptProjection(tx, [claimed.botId]);
      await this.completeSubagent(tx, claimed);
      if (settlesRequest) await settleRequestProgress(tx, this.messaging, claimed.botId, claimed.runId);
      return reviewQueued ? "review" as const : "settled" as const;
    });
    if (!settlement) return;
    if (settlement === "cancelled") {
      await this.fail(claimed, new TurnStoppedError("Turn was stopped before completion settled"));
      return;
    }
    // Only a durable review receipt delegates publication of the group outbox
    // to the reviewer. A forget can suppress review after the turn was claimed.
    if (claimed.deliveryId && settlement !== "review") {
      await this.messaging.completeDelivery(claimed.deliveryId, "completed", undefined, claimed.runId);
    }
    if (settlement === "review") {
      this.agentData.retryMemoryReviewsNow(claimed.botId);
      await this.reviewMemoryRun(claimed.runId);
    }
    await this.syncRoutineRunFile(claimed.botId, claimed.runId);
  }

  private async reconcileContextState(claimed: Claimed): Promise<void> {
    const response = await this.computerFetch(`/v1/context-sessions/${claimed.contextSessionId}`, {
      method: "GET",
    });
    if (!response.ok) {
      throw new Error(
        `Context-state preflight failed: ${response.status} ${await response.text()}`
      );
    }
    const event = (await response.json()) as ComputerEvent;
    if (event.type !== "context.state" || event.contextSessionId !== claimed.contextSessionId) {
      throw new Error("Computer returned an invalid context-state preflight response");
    }
    await this.projection.apply(claimed.runId, claimed.conversationId, claimed.botId, event);
  }

  private async heartbeat(claimed: Claimed): Promise<void> {
    const run = await this.prisma.run.findUnique({ where: { id: claimed.runId }, select: { status: true } });
    if (run?.status === "cancelled") {
      // Retry a durable cancellation if the server's first dispatch raced setup
      // or its response was lost. Keep the lease until execute/fail settles it.
      await this.computerFetch(COMPUTER_API_PATHS.turnCancel(claimed.runId), { method: "POST" }).catch(() => undefined);
    }
    await this.prisma.botRunLease.updateMany({
      where: { botId: claimed.botId, ownerId: claimed.ownerId },
      data: {
        heartbeatAt: new Date(),
        expiresAt: new Date(Date.now() + LEASE_MS),
      },
    });
  }

  private computerFetch(path: string, init: RequestInit): Promise<Response> {
    return fetch(`${this.computerUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.controlToken}`,
        "content-type": "application/json",
        ...init.headers,
      },
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
  }

  /**
   * A routine run, its handoff, a request check, a worker's report or a redrive has no user
   * waiting to resend it: an outage that fails it is otherwise a silently lost run, message or request.
   * Retry in place, a bounded number of times, only while nothing has acted yet,
   * so a retry cannot repeat a command, tool call or message.
   */
  private async requeueFailedAutomationWake(claimed: Claimed, error: unknown): Promise<boolean> {
    if (!RETRIED_AUTOMATION_WAKES.has(claimed.inboxType) || error instanceof TurnStoppedError || error instanceof TurnRejectedError) return false;
    const delayMs = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, claimed.botId);
      await tx.$executeRaw`SELECT id FROM "Run" WHERE id = ${claimed.runId}::uuid FOR NO KEY UPDATE`;
      // An expired attempt may report its failure after another worker reclaimed it.
      // Its old owner must not put the successor's live attempt back in the queue.
      if (await tx.botRunLease.findFirst({
        where: { runId: claimed.runId, ownerId: { not: claimed.ownerId } },
        select: { runId: true },
      })) return null;
      const [run, inbox, bot] = await Promise.all([
        tx.run.findUnique({ where: { id: claimed.runId }, select: { status: true, error: true, requestStoppedAt: true } }),
        tx.inboxEvent.findUnique({ where: { id: claimed.inboxId }, select: { attempts: true, status: true } }),
        tx.bot.findUnique({ where: { id: claimed.botId }, select: { status: true } }),
      ]);
      const delay = AUTOMATION_RETRY_DELAYS_MS[(inbox?.attempts ?? Infinity) - 1];
      const errorCode = run?.error && typeof run.error === "object" && !Array.isArray(run.error)
        ? (run.error as { code?: unknown }).code : undefined;
      if (
        delay === undefined ||
        bot?.status !== "active" ||
        inbox?.status !== "processing" ||
        !run || !["running", "failed"].includes(run.status) ||
        errorCode === "priority_peer_interrupt" ||
        requestIsStopped(run)
      ) return null;
      const acted = await tx.runItem.count({
        where: {
          runId: claimed.runId,
          kind: { in: ["command", "file_change", "tool"] },
          // Every turn records its prompt fingerprint as a tool item before the model runs.
          OR: [{ upstreamItemId: null }, { NOT: { upstreamItemId: { startsWith: "prompt:" } } }],
        },
      }) + await tx.channelMessage.count({ where: { sourceRunId: claimed.runId, sender: "agent" } });
      if (acted) return null;
      if (claimed.origin === "routine") {
        // A routine deleted or paused since it fired is not run again.
        const execution = await tx.routineExecution.findUnique({
          where: { runId: claimed.runId },
          select: { routine: { select: { deletedAt: true, pausedAt: true, enabled: true } } },
        });
        if (!execution || execution.routine.deletedAt || execution.routine.pausedAt || !execution.routine.enabled) return null;
      }
      await finalizeInterruptedItems(tx, claimed.runId, false);
      await tx.botRunLease.deleteMany({ where: { botId: claimed.botId, ownerId: claimed.ownerId } });
      await tx.inboxEvent.update({
        where: { id: claimed.inboxId },
        data: { status: "pending", claimedAt: null, availableAt: new Date(Date.now() + delay) },
      });
      await tx.run.update({
        where: { id: claimed.runId },
        data: { status: "queued", error: Prisma.DbNull, completedAt: null },
      });
      await tx.event.create({
        data: {
          topic: "run.retry_queued",
          entityId: claimed.runId,
          payload: {
            botId: claimed.botId,
            attempt: inbox!.attempts,
            delayMs: delay,
            message: error instanceof Error ? error.message : String(error),
          },
        },
      });
      return delay;
    });
    if (delayMs === null) return false;
    await this.boss.send(
      "bot-wake",
      { botId: claimed.botId },
      { startAfter: Math.ceil(delayMs / 1000), retryLimit: 5, retryDelay: 2, retryBackoff: true, expireInSeconds: 3 * 60 }
    );
    return true;
  }

  /**
   * A first greeting cut off by the computer is still owed. Put the same run
   * back in line instead of failing it; the computer's input receipt resumes
   * it without repeating the prompt, and a user who speaks first still skips it.
   */
  private async requeueInterruptedBootstrap(claimed: Claimed, error: unknown): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // skipBootstrapForUser takes the same row lock.
      await tx.$queryRaw`SELECT "id" FROM "Bot" WHERE "id" = ${claimed.botId} FOR NO KEY UPDATE`;
      const bot = await tx.bot.findUnique({
        where: { id: claimed.botId },
        select: { status: true, onboardingStatus: true },
      });
      const run = await tx.run.findUnique({
        where: { id: claimed.runId },
        select: { status: true },
      });
      const inbox = await tx.inboxEvent.findUnique({
        where: { id: claimed.inboxId },
        select: { attempts: true },
      });
      const greeting = await tx.channelMessage.findFirst({
        where: { sourceRunId: claimed.runId, sender: "agent", senderBotId: claimed.botId },
        select: { id: true },
      });
      if (
        bot?.status !== "active" ||
        bot.onboardingStatus !== "running" ||
        run?.status !== "running" ||
        greeting ||
        !inbox ||
        inbox.attempts >= BOOTSTRAP_ATTEMPT_LIMIT
      ) {
        return false;
      }
      await finalizeInterruptedItems(tx, claimed.runId, false);
      await tx.botRunLease.deleteMany({
        where: { botId: claimed.botId, ownerId: claimed.ownerId },
      });
      // Not claimable until the first readiness probe, so this worker's wake
      // loop does not spend the remaining attempts while the computer is down.
      await tx.inboxEvent.update({
        where: { id: claimed.inboxId },
        data: {
          status: "pending",
          claimedAt: null,
          availableAt: new Date(Date.now() + BOOTSTRAP_RETRY_PROBE_MS),
        },
      });
      await tx.run.update({ where: { id: claimed.runId }, data: { status: "queued" } });
      await tx.bot.update({ where: { id: claimed.botId }, data: { onboardingStatus: "queued" } });
      await tx.event.create({
        data: {
          topic: "bot.bootstrap.retry_queued",
          entityId: claimed.botId,
          payload: {
            botId: claimed.botId,
            runId: claimed.runId,
            attempts: inbox.attempts,
            message: error instanceof Error ? error.message : String(error),
          },
        },
      });
      await this.messaging.scheduleTranscriptProjection(tx, [claimed.botId]);
      return true;
    });
  }

  /** Wakes a requeued greeting once the computer reports ready, however long that takes. */
  private async wakeBootstrapWhenComputerReady(
    botId: string,
    probeMs = BOOTSTRAP_RETRY_PROBE_MS
  ): Promise<void> {
    while (!this.stopping) {
      await new Promise((resolve) => setTimeout(resolve, probeMs));
      try {
        const health = await fetch(`${this.computerUrl}/health`, {
          signal: AbortSignal.timeout(probeMs),
        });
        await health.body?.cancel();
        if (!health.ok) continue;
        await this.boss.send(
          "bot-wake",
          { botId },
          { retryLimit: 5, retryDelay: 2, retryBackoff: true, expireInSeconds: 3 * 60 }
        );
        return;
      } catch {
        // The computer or the queue is still unavailable; probe again.
      }
    }
  }

  /** The run this typed message superseded had dispatched (its input reached the model) and was cut off, as the reference requires. */
  private async supersededUnfinishedRun(claimed: Claimed): Promise<boolean> {
    if (!claimed.interruptedRunId) return false;
    const run = await this.prisma.run.findFirst({
      where: { id: claimed.interruptedRunId, botId: claimed.botId },
      select: { status: true, inputDeliveredAt: true, error: true, requestStoppedAt: true },
    });
    return Boolean(run?.inputDeliveredAt && !requestIsStopped(run) && ["cancelled", "interrupted"].includes(run.status));
  }

  /** A wake cut off by a typed or priority message runs again after it, a bounded number of times. */
  private async redriveSupersededWake(tx: Prisma.TransactionClient, claimed: Claimed): Promise<void> {
    const limit = WAKE_REDRIVE_LIMITS[claimed.origin];
    if (!limit) return;
    const inbox = await tx.inboxEvent.findUnique({
      where: { id: claimed.inboxId },
      select: { payload: true, priority: true },
    });
    const payload = (inbox?.payload ?? {}) as {
      content?: string; clientId?: string; channelId?: string; attachments?: unknown;
      timeZone?: string; automationContextRunId?: string; taskContextRunId?: string; peerBotId?: string;
    };
    if (!inbox || !payload.content || !payload.clientId) return;
    const [original, previous] = payload.clientId.match(/^(.*?)(?::redrive:(\d+))?$/)!.slice(1);
    const attempt = Number(previous ?? 0) + 1;
    const clientId = `${original}:redrive:${attempt}`;
    if (attempt > limit) return;
    const [bot, existing] = await Promise.all([
      tx.bot.findUnique({ where: { id: claimed.botId }, select: { status: true } }),
      tx.inboxEvent.findUnique({ where: { idempotencyKey: clientId }, select: { id: true } }),
    ]);
    if (bot?.status !== "active" || existing) return;
    await this.messaging.enqueueWake(tx, {
      botId: claimed.botId,
      channelId: claimed.runChannelId ?? payload.channelId ?? claimed.channelId,
      origin: claimed.origin,
      type: claimed.inboxType,
      content: payload.content,
      attachments: assetRefs(payload.attachments),
      clientId,
      priority: inbox.priority,
      wrapUserContent: false,
      includeAttachmentPaths: false,
      ...(payload.timeZone ? { timeZone: payload.timeZone } : {}),
      ...(payload.automationContextRunId ? { automationContextRunId: payload.automationContextRunId } : {}),
      ...(payload.peerBotId ? { peerBotId: payload.peerBotId } : {}),
      ...(payload.taskContextRunId ? { taskContextRunId: payload.taskContextRunId } : {}),
    });
  }

  /**
   * The computer went away after this turn had already spoken or acted, for example after
   * "On it". Running it again could repeat an action, so a new turn checks what happened and
   * goes on from there, as startup recovery does. Both share one bounded identity.
   */
  private async reconcileInterruptedTurn(tx: Prisma.TransactionClient, claimed: Claimed): Promise<boolean> {
    if (!RECONCILED_ORIGINS.has(claimed.origin) || claimed.runtimeProfile === "subagent" ||
        claimed.deliveryId || !claimed.runChannelId || claimed.inboxType === "draft.response") return false;
    const [bot, inbox] = await Promise.all([
      tx.bot.findUnique({ where: { id: claimed.botId }, select: { status: true } }),
      tx.inboxEvent.findUnique({ where: { id: claimed.inboxId }, select: { payload: true } }),
    ]);
    const payload = (inbox?.payload ?? {}) as { content?: string; attachments?: unknown };
    if (bot?.status !== "active" || !payload.content) return false;
    const request = await this.interruptedRequest(tx, claimed, payload.content);
    const context = claimed.taskContextRunId ?? claimed.runId;
    const prefix = `runtime-recovery:${context}:`;
    const attempts = await tx.inboxEvent.count({ where: { idempotencyKey: { startsWith: prefix } } });
    if (attempts >= RUNTIME_RECONCILE_LIMIT) return false;
    await this.messaging.enqueueWake(tx, {
      botId: claimed.botId,
      channelId: claimed.runChannelId,
      origin: "handoff_resume",
      type: "runtime.reconcile",
      clientId: `${prefix}${attempts + 1}`,
      priority: 300,
      taskContextRunId: context,
      interruptedRunId: claimed.runId,
      continuesRunId: claimed.runId,
      attachments: assetRefs(payload.attachments),
      // The request below already names its files. Copying them again here would hold the
      // failing turn's row locks for as long as the copy takes.
      includeAttachmentPaths: false,
      content: `Your computer stopped responding during this user's request and cut off your previous turn. Continue from the current transcript and authoritative state. Check existing delegated tasks before launching work; do not duplicate sends, submissions or completed actions, and respect newer cancellations and scope. If the user already has the complete result, do not repeat it.${request ? `\n${ORIGINAL_REQUEST_MARK}${request}` : ""}`,
    });
    return true;
  }

  /** The person's request behind an interrupted turn, also when that turn was itself a retry of it. */
  private async interruptedRequest(tx: Prisma.TransactionClient, claimed: Claimed, content: string): Promise<string | null> {
    if (claimed.inboxType === "runtime.reconcile") return content.split(ORIGINAL_REQUEST_MARK).at(-1) ?? null;
    if (claimed.inboxType !== "ack.redrive") return content;
    // A reply nudge names the run it follows up; that run's wake holds what the person asked.
    const wake = await tx.inboxEvent.findUnique({ where: { id: claimed.inboxId }, select: { idempotencyKey: true } });
    const runId = /^ack-redrive:([0-9a-f-]{36})$/.exec(wake?.idempotencyKey ?? "")?.[1];
    const asked = runId ? await tx.inboxEvent.findFirst({ where: { runId }, select: { payload: true } }) : null;
    const original = (asked?.payload as { content?: unknown } | null)?.content;
    return typeof original === "string" && original ? original : null;
  }

  /**
   * The computer gave no answer before this turn was sent to it, as when it is frozen but
   * still answers the odd check. Nothing ran, so the wake goes back unspent and is offered
   * again once the computer answers. A wake the computer keeps refusing while it answers its
   * checks has a problem of its own, and fails like any other after a few tries.
   */
  private async requeueUnsentTurn(claimed: Claimed, error: unknown): Promise<boolean> {
    // A draft follow-up has told the person its status by now; offered again it would read as done.
    if (!computerUnreachable(error) || claimed.inboxType === "draft.response") return false;
    const requeued = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, claimed.botId);
      await tx.$executeRaw`SELECT id FROM "Run" WHERE id = ${claimed.runId}::uuid FOR NO KEY UPDATE`;
      if (await tx.botRunLease.findFirst({
        where: { runId: claimed.runId, ownerId: { not: claimed.ownerId } },
        select: { runId: true },
      })) return false;
      const [run, inbox, bot] = await Promise.all([
        tx.run.findUnique({ where: { id: claimed.runId }, select: { status: true, inputDeliveredAt: true, requestStoppedAt: true } }),
        tx.inboxEvent.findUnique({ where: { id: claimed.inboxId }, select: { attempts: true, status: true, createdAt: true, payload: true } }),
        tx.bot.findUnique({ where: { id: claimed.botId }, select: { status: true } }),
      ]);
      const payload = (inbox?.payload ?? {}) as Prisma.JsonObject;
      const tries = Number(payload.unsentRequeues ?? 0);
      if (
        bot?.status !== "active" || inbox?.status !== "processing" || run?.status !== "running" ||
        run.inputDeliveredAt || requestIsStopped(run) || tries >= UNSENT_TURN_LIMIT ||
        Date.now() - inbox.createdAt.getTime() > UNSENT_TURN_WAIT_MS
      ) return false;
      if (claimed.origin === "routine") {
        // A routine deleted or paused since it fired is not run again.
        const execution = await tx.routineExecution.findUnique({
          where: { runId: claimed.runId },
          select: { routine: { select: { deletedAt: true, pausedAt: true, enabled: true } } },
        });
        if (!execution || execution.routine.deletedAt || execution.routine.pausedAt || !execution.routine.enabled) return false;
      }
      await finalizeInterruptedItems(tx, claimed.runId, false);
      await tx.botRunLease.deleteMany({ where: { botId: claimed.botId, ownerId: claimed.ownerId } });
      // Its place in the bot's queue is kept: a later message must not be answered first.
      await tx.inboxEvent.update({
        where: { id: claimed.inboxId },
        data: {
          status: "pending", claimedAt: null, attempts: Math.max(0, inbox.attempts - 1),
          payload: { ...payload, unsentRequeues: tries + 1 },
        },
      });
      await tx.run.update({ where: { id: claimed.runId }, data: { status: "queued", error: Prisma.DbNull, completedAt: null } });
      return true;
    });
    if (!requeued) return false;
    this.unsentHold.set(claimed.botId, Date.now() + UNSENT_TURN_RETRY_MS);
    this.computerReadyAt = 0;
    this.waitForComputer();
    // A computer that answers its checks but takes no turns never fails the watch's own probe.
    const since = this.computerTroubleSince;
    if (since && Date.now() - since >= COMPUTER_OUTAGE_NOTICE_MS) {
      await this.announceComputerOutage(since).catch((error) => console.error("computer outage notice", error));
    }
    // The watch wakes waiting bots when the computer answers; this covers a watch that just ended.
    await this.boss.send("bot-wake", { botId: claimed.botId },
      { startAfter: Math.ceil(UNSENT_TURN_RETRY_MS / 1000) + 1, retryLimit: 5, retryDelay: 2, retryBackoff: true, expireInSeconds: 3 * 60 });
    return true;
  }

  private async fail(claimed: Claimed, error: unknown, interrupted = false, unsent = false): Promise<void> {
    if (
      interrupted &&
      claimed.origin === "bootstrap" &&
      (await this.requeueInterruptedBootstrap(claimed, error))
    ) {
      void this.wakeBootstrapWhenComputerReady(claimed.botId);
      return;
    }
    if (unsent && await this.requeueUnsentTurn(claimed, error)) return;
    if (await this.requeueFailedAutomationWake(claimed, error)) return;
    const computerDown = interrupted && claimed.runtimeProfile === "subagent" && !(await this.computerAnswers());
    const rejected = error instanceof TurnRejectedError;
    const details = {
      code: rejected ? "turn_rejected" : "runtime_interrupted",
      message: error instanceof Error ? error.message : String(error),
    } satisfies Prisma.InputJsonObject;
    let priorityInterrupted = false;
    let supersededOwner = false;
    let projectedCompletion = false;
    await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, claimed.botId);
      // Cancellation and failure settle the same run. Read its terminal state only after
      // taking the write lock, otherwise a late disconnect can undo a committed deletion.
      await tx.$executeRaw`SELECT id FROM "Run" WHERE id = ${claimed.runId}::uuid FOR NO KEY UPDATE`;
      const current = await tx.run.findUnique({ where: { id: claimed.runId } });
      if (await tx.botRunLease.findFirst({
        where: { runId: claimed.runId, ownerId: { not: claimed.ownerId } },
        select: { runId: true },
      })) {
        supersededOwner = true;
        return;
      }
      if (current?.status === "completed") {
        projectedCompletion = true;
        return;
      }
      const currentError =
        current?.error && !Array.isArray(current.error) && typeof current.error === "object"
          ? (current.error as Prisma.InputJsonObject)
          : null;
      // The typed message may land before the server records the cancel; its wake names this run.
      // A run cut off before dispatch is not superseded (the reference lets it go on) unless the server recorded it.
      const supersededByUser = current?.inputDeliveredAt && await tx.inboxEvent.findFirst({
        where: { botId: claimed.botId, payload: { path: ["interruptedRunId"], equals: claimed.runId } },
        select: { id: true },
      });
      // A later explicit Stop wins over an older typed-message interruption.
      // The computer can confirm that stop before the cancel API records it.
      const stoppedByRuntime = error instanceof TurnStoppedError && current?.status !== "failed";
      const explicitlyStopped = stoppedByRuntime ||
        (current?.status === "cancelled" && currentError?.code !== "priority_peer_interrupt");
      priorityInterrupted = !explicitlyStopped && (currentError?.code === "priority_peer_interrupt" ||
        (Boolean(supersededByUser) && current?.status !== "failed"));
      const failureDetails = stoppedByRuntime && (!currentError || currentError.code === "priority_peer_interrupt")
        ? { code: "cancelled_by_user", message: error.message }
        : (priorityInterrupted || current?.status === "cancelled") && currentError ? currentError : details;
      const finalStatus =
        current?.status === "cancelled" || (error instanceof TurnStoppedError && current?.status !== "failed")
          ? "cancelled"
          : current?.status === "failed" || rejected
            ? "failed"
            : "interrupted";
      await tx.run.update({
        where: { id: claimed.runId },
        data: { status: finalStatus, error: failureDetails, completedAt: new Date() },
      });
      await finalizeInterruptedItems(tx, claimed.runId, finalStatus === "cancelled");
      await tx.inboxEvent.update({
        where: { id: claimed.inboxId },
        data: { status: "failed", error: failureDetails, completedAt: new Date() },
      });
      const settledRoutine = await reconcileRoutineExecution(tx, claimed.runId);
      if (settledRoutine) await this.routines.afterExecution(tx, settledRoutine);
      if (priorityInterrupted) await this.redriveSupersededWake(tx, claimed);
      if (claimed.origin === "bootstrap") {
        const onboarding = await tx.bot.updateMany({
          where: { id: claimed.botId, onboardingStatus: "running" },
          data: {
            onboardingStatus: "failed",
            onboardingCompletedAt: new Date(),
          },
        });
        if (onboarding.count > 0) {
          await tx.event.create({
            data: {
              topic: "bot.bootstrap.failed",
              entityId: claimed.botId,
              payload: {
                botId: claimed.botId,
                runId: claimed.runId,
                ...failureDetails,
              },
            },
          });
        }
      }
      await tx.botRunLease.deleteMany({
        where: { botId: claimed.botId, ownerId: claimed.ownerId },
      });
      await tx.event.create({
        data: {
          topic: "run.interrupted",
          entityId: claimed.runId,
          payload: failureDetails,
        },
      });
      if (current && !priorityInterrupted) {
        const [bot, channel] = await Promise.all([
          tx.bot.findUnique({ where: { id: current.botId } }),
          tx.channel.findFirst({
            where: {
              kind: "bot_dm",
              archivedAt: null,
              members: { some: { botId: current.botId } },
            },
          }),
        ]);
        const lastMessage = channel
          ? await tx.channelMessage.findFirst({
              where: {
                channelId: channel.id,
                sourceRunId: claimed.runId,
                sender: "agent",
                senderBotId: current.botId,
              },
              orderBy: { sequence: "desc" },
            })
          : null;
        if (
          channel &&
          !lastMessage &&
          finalStatus !== "cancelled" &&
          // A nudge to reply would be turned down the same way.
          !rejected &&
          runOwesUserDelivery(claimed.origin) &&
          !["ack.redrive", "runtime.reconcile"].includes(claimed.inboxType)
        ) {
          await this.messaging.enqueueWake(tx, {
            botId: current.botId,
            channelId: channel.id,
            origin: "handoff_resume",
            type: "ack.redrive",
            // The nudge continues the failed turn, in its session and under its limits.
            continuesRunId: claimed.runId,
            content: SEND_TO_USER_REPLY_NUDGE_PROMPT,
            clientId: `ack-redrive:${claimed.runId}`,
            priority: PRIORITY.agent,
            wrapUserContent: false,
          });
        } else if (
          // A turn cut off before its prompt reached the model did nothing a new turn could go on from.
          !(channel && interrupted && finalStatus === "interrupted" && current.inputDeliveredAt &&
            await this.reconcileInterruptedTurn(tx, claimed)) &&
          channel && finalStatus !== "cancelled" && claimed.runtimeProfile !== "subagent" && !claimed.deliveryId &&
          // Only in the chat the turn belongs to: a routine's or a room's work is not this chat's to explain.
          claimed.runChannelId === channel.id && claimed.origin !== "routine" &&
          (runOwesUserDelivery(claimed.origin) || NOTICED_FAILED_WAKES.has(claimed.inboxType))
        ) {
          // Nothing will retry or continue this turn. Say so, once, instead of leaving silence.
          if (!(await latestIsInterruptionNotice(tx, channel.id))) await tx.channelMessage.createMany({
            data: [{
              channelId: channel.id,
              clientId: `turn-failed:${claimed.runId}`,
              sender: "system",
              content: rejected ? turnRejectedNotice(error.reason) : TURN_FAILED_NOTICE,
              metadata: { type: "event", event: { type: "turn-interrupted", reason: rejected ? "rejected" : "failed", runId: claimed.runId } },
            }],
            skipDuplicates: true,
          });
        }
        if (
          bot?.notificationsEnabled &&
          !bot.hiddenFromSidebar &&
          channel?.kind === "bot_dm" &&
          !channel.archivedAt &&
          lastMessage
        ) {
          await publishMessageNotification(tx, lastMessage);
        }
      }
      await this.messaging.scheduleTranscriptProjection(tx, [claimed.botId]);
      await this.failSubagent(tx, claimed, failureDetails, interrupted, finalStatus === "cancelled",
        computerDown && !current?.inputDeliveredAt);
    });
    if (supersededOwner) return;
    if (projectedCompletion) {
      await this.settleCompletedWake(claimed);
      return;
    }
    await this.syncRoutineRunFile(claimed.botId, claimed.runId);
    if (claimed.deliveryId) {
      if (claimed.origin === "group" && priorityInterrupted) {
        await this.messaging.retryInterruptedGroupDelivery(claimed.deliveryId, claimed.runId);
      } else {
        await this.messaging.completeDelivery(claimed.deliveryId, "failed", details, claimed.runId);
      }
    }
  }

  private async syncRoutineRunFile(botId: string, runId: string): Promise<void> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, include: { inboxEvents: { take: 1, select: { payload: true } } } });
    if (run?.origin === "routine") runId = automationContextRunId(runId, run.inboxEvents[0]?.payload);
    const execution = await this.prisma.routineExecution.findUnique({
      where: { runId },
      select: {
        id: true,
        routineId: true,
        kind: true,
        events: true,
        status: true,
        scheduledFor: true,
        enqueuedAt: true,
        startedAt: true,
        completedAt: true,
        runId: true,
        skipReason: true,
        error: true,
        routine: { select: { runLedger: true } },
      },
    });
    if (!execution) return;
    const status =
      execution.status === "completed"
        ? "ok"
        : execution.status === "queued" ||
            execution.status === "running"
          ? "running"
          : "error";
    await this.prisma.routine.update({
      where: { id: execution.routineId },
      data: {
        runLedger: appendRoutineRunLedger(execution.routine.runLedger, {
          id: execution.id,
          trigger: Array.isArray(execution.events) && execution.events.length ? "event" : execution.kind === "scheduled" ? "schedule" : "manual",
          startedAt: (
            execution.startedAt ??
            execution.enqueuedAt ??
            execution.scheduledFor
          ).getTime(),
          finishedAt: execution.completedAt?.getTime() ?? null,
          status,
          ...(execution.skipReason ? { detail: execution.skipReason } : {}),
          ...(execution.error &&
          !Array.isArray(execution.error) &&
          typeof execution.error === "object" &&
          typeof (execution.error as { code?: unknown }).code === "string"
            ? { errorKind: (execution.error as { code: string }).code }
            : {}),
        }),
      },
    });
    await this.agentData.writeRoutine(botId, execution.routineId);
  }

  private async recoverMemoryReviews(): Promise<void> {
    if (this.stopping || this.memoryReviewScanActive) return;
    this.memoryReviewScanActive = true;
    try {
      // Select one oldest eligible exchange per bot, then rotate through bots.
      // A leased/outage backlog must not fill every scan and starve other owners.
      // Filter locally running reviews after DISTINCT, so their later turns cannot
      // jump the queue while the oldest exchange is still being inferred.
      const capacity = Math.max(0, 32 - this.memoryReviews.size);
      if (!capacity) return;
      const cursor = this.memoryReviewCursor ?? null;
      const active = [...this.memoryReviews.keys()];
      const pending = await this.prisma.$queryRaw<Array<{ id: string; botId: string }>>`
        SELECT candidate."id", candidate."botId" FROM (
          SELECT DISTINCT ON (r."botId") r."id", r."botId"
          FROM "Run" r
          WHERE r."memoryReviewPending" = true AND r."status" = 'completed'
            AND EXISTS (SELECT 1 FROM "InboxEvent" i WHERE i."runId" = r."id" AND i."status" = 'completed')
          ORDER BY r."botId", r."completedAt" ASC NULLS LAST, r."id"
        ) candidate
        WHERE NOT (candidate."id" = ANY(${active}::uuid[]))
        ORDER BY CASE WHEN ${cursor}::uuid IS NULL OR candidate."botId" > ${cursor}::uuid THEN 0 ELSE 1 END,
          candidate."botId"
        LIMIT ${capacity}`;
      // Start reviews without holding up worker readiness or queue dispatch on inference.
      if (this.stopping) return;
      for (const run of pending) {
        // Foreground settlement may have started a review while this query ran.
        if (this.memoryReviews.size >= 32) break;
        this.memoryReviewCursor = run.botId;
        // A bot whose last review failed waits out its backoff; its next turn still reviews.
        if (this.agentData.memoryReviewRetryAt(run.botId) > Date.now()) continue;
        void this.reviewMemoryRun(run.id);
      }
    } finally {
      this.memoryReviewScanActive = false;
    }
  }

  private reviewMemoryRun(runId: string): Promise<void> {
    const active = this.memoryReviews.get(runId);
    if (active) return active;
    const review = this.recordMemoryFromRun(runId)
      .catch(() => console.error(`Memory review failed for run ${runId}`))
      .finally(() => this.memoryReviews.delete(runId));
    this.memoryReviews.set(runId, review);
    return review;
  }

  private async recordMemoryFromRun(runId: string): Promise<void> {
    const run = await this.prisma.run.findFirst({
      where: { id: runId, memoryReviewPending: true, status: "completed", inboxEvents: { some: { status: "completed" } } },
      select: { botId: true, deliveryId: true },
    });
    if (!run) return;
    // A crash may have committed inbox settlement before publishing the group outbox.
    if (run.deliveryId) await this.messaging.completeDelivery(run.deliveryId, "completed", undefined, runId);
    const exchange = await this.readMemoryExchange(this.prisma, runId);
    if (!exchange) {
      await this.agentData.discardMemoryReview(run.botId, runId);
      return;
    }
    const reviewed = await this.agentData.recordTurnMemory(run.botId, {
      runId, requirePendingRun: true,
      timeZone: await this.messaging.userTimeZone(),
      ...exchange,
      confirmSource: async (tx) => {
        const current = await this.readMemoryExchange(tx, runId);
        return current?.user === exchange.user && current.assistant === exchange.assistant &&
          current.occurredAt === exchange.occurredAt;
      },
    });
    if (reviewed) await this.prisma.run.updateMany({ where: { id: runId, memoryReviewPending: true }, data: { memoryReviewPending: false } });
  }

  /** Use the same visible sources at dispatch and publication. Never trust a stored
   * prompt after the owner has edited, removed or suppressed its source message. */
  private async readMemoryExchange(db: Prisma.TransactionClient, runId: string) {
    const run = await db.run.findUnique({
      where: { id: runId },
      select: {
        id: true, botId: true, channelId: true, deliveryId: true, origin: true,
        status: true, memoryReviewPending: true, memoryLearningSuppressed: true,
        bot: { select: { subagentIdentity: { select: { id: true } } } },
        inboxEvents: { where: { status: "completed" }, orderBy: { createdAt: "asc" }, take: 1, select: { payload: true, type: true } },
      },
    });
    if (!run?.memoryReviewPending || run.memoryLearningSuppressed || run.status !== "completed" || !run.inboxEvents.length) return null;
    const retry = run.origin === "handoff_resume"
      ? await retryTypedSource(db, run.botId, run.id) : null;
    if (run.bot.subagentIdentity || !turnMayBeReviewedForMemory(run.origin, run.inboxEvents[0]?.type) ||
        (run.origin === "handoff_resume" && !retry) || (run.origin === "group") !== !!run.deliveryId) return null;
    let groupUser: { content: string; createdAt: Date } | null = null;
    if (run.deliveryId) {
      const delivery = await db.channelDelivery.findUnique({
        where: { id: run.deliveryId },
        select: { status: true, round: { select: { triggerMessage: { select: { sender: true, senderBotId: true, metadata: true, content: true, createdAt: true } } } } },
      });
      if (!delivery || delivery.status !== "completed") return null;
      // A round another bot's reply or a room routine started is not the owner speaking.
      if (!isOwnerText(delivery.round.triggerMessage)) return null;
      groupUser = delivery.round.triggerMessage;
    }
    const inbox = run.inboxEvents[0];
    const [messages, visibleAssistant] = await Promise.all([
      db.message.findMany({
        where: { runId: run.id, status: "completed" },
        select: { role: true, content: true, createdAt: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
      db.channelMessage.findMany({
        where: {
          sourceRunId: run.id,
          sender: "agent",
          senderBotId: run.botId,
          ...(run.channelId ? { channelId: run.channelId } : {}),
        },
        select: { content: true, metadata: true },
        orderBy: { sequence: "asc" },
      }),
    ]);
    const payload =
      inbox?.payload && typeof inbox.payload === "object" && !Array.isArray(inbox.payload)
        ? (inbox.payload as Record<string, unknown>)
        : null;
    const channelId = run.channelId ?? (typeof payload?.channelId === "string" ? payload.channelId : null);
    // The message the owner typed, as the chat shows it. Nothing else stands in for it.
    const clientId = retry?.clientId ?? payload?.clientId;
    const typed = groupUser ? null : channelId && typeof clientId === "string"
      ? await db.channelMessage.findUnique({
          where: {
            channelId_clientId: {
              channelId,
              clientId,
            },
          },
          select: { sender: true, senderBotId: true, metadata: true, content: true, createdAt: true },
        })
      : null;
    // A typed turn that took over from earlier ones which never finished (superseded by this
    // message, or failed before their input was delivered) answered their messages too. Those
    // turns are never reviewed themselves, so their typed text goes first, oldest first.
    const { messages: earlier, omitReply } = typed && isOwnerText(typed)
      ? await earlierTypedMessagesAnswered(db, run.botId, retry?.runId ?? run.id, retry?.replayed)
      : { messages: [], omitReply: false };
    const visibleUser = groupUser ?? (typed && isOwnerText(typed) ? {
      content: [...earlier.map((message) => message.content), typed.content].filter((text) => text.trim()).join("\n"),
      createdAt: typed.createdAt,
    } : null);
    const internalAssistant = omitReply ? [] : messages.filter((message) => message.role === "assistant");
    return resolveTurnMemoryExchange({
      visibleUser,
      // The DM also carries a projected copy of outbound direct and group handoffs.
      visibleAssistant: omitReply ? [] : visibleAssistant.filter(({ metadata }) =>
        !(metadata && typeof metadata === "object" && "toAgent" in metadata)),
      internalAssistant,
    });
  }

  private async completeSubagent(tx: Prisma.TransactionClient, claimed: Claimed): Promise<void> {
    const subagent = await tx.subagent.findFirst({
      where: { childBotId: claimed.botId, currentRunId: claimed.runId },
    });
    const attempt = await tx.subagentAttempt.findUnique({
      where: { childRunId: claimed.runId },
    });
    if (
      !subagent ||
      !attempt ||
      ["completed", "failed", "stopped", "waiting"].includes(subagent.status) ||
      ["completed", "failed", "stopped", "waiting"].includes(attempt.status)
    ) {
      return;
    }
    const finalMessage = await tx.message.findFirst({
      where: { runId: claimed.runId, role: "assistant", status: "completed" },
      orderBy: { updatedAt: "desc" },
    });
    // The parent gets the worker's own report, as in the reference.
    const result = finalMessage?.content.trim() ?? "";
    if (await settleTaskProgress(tx, this.messaging, subagent, attempt.id, claimed.runId, result)) {
      if (taskProgress(subagent.progress)?.tracking === "initial") {
        const current = await tx.subagent.findUnique({ where: { id: subagent.id } });
        if (current?.status === "waiting" && current.currentRunId === claimed.runId && current.result === result) {
          // Preserve the reference's partial/blocked revival and redispatch cap
          // while keeping the unfinished logical task visible and owned.
          await this.notifySubagentParent(tx, {
            ...subagent, parentRunId: attempt.parentRunId, parentChannelId: attempt.parentChannelId,
            description: attempt.description, prompt: attempt.prompt, currentRunId: attempt.childRunId,
          }, "completed", result, true);
        }
      }
      return;
    }
    // A parent's message can move the worker to a new turn after the read above; that turn reports instead.
    const completed = await tx.subagent.updateMany({
      where: { id: subagent.id, currentRunId: claimed.runId, status: { notIn: ["completed", "failed", "stopped"] } },
      data: {
        status: "completed",
        ...(taskProgress(subagent.progress)?.tracking === "initial" ? { progress: { ...JSON.parse(JSON.stringify(subagent.progress)), state: "complete", remaining: [], evidence: [`run:${claimed.runId}:final-report`], summary: "Worker returned its final report; see the report for its verified and pending outcomes." } } : {}),
        result,
        error: Prisma.DbNull,
        completedAt: new Date(),
      },
    });
    if (completed.count === 0) return;
    await tx.subagentAttempt.update({
      where: { id: attempt.id },
      data: {
        status: "completed",
        result,
        error: Prisma.DbNull,
        completedAt: new Date(),
      },
    });
    await tx.event.create({
      data: {
        topic: "subagent.completed",
        entityId: subagent.id,
        payload: {
          subagentId: subagent.id,
          parentBotId: subagent.parentBotId,
          childBotId: subagent.childBotId,
          runId: claimed.runId,
          attemptId: attempt.id,
          parentToolCallId: attempt.parentToolCallId,
        },
      },
    });
    await this.notifySubagentParent(
      tx,
      {
        ...subagent,
        parentRunId: attempt.parentRunId,
        parentChannelId: attempt.parentChannelId,
        description: attempt.description,
        prompt: attempt.prompt,
        currentRunId: attempt.childRunId,
      },
      "completed",
      result
    );
  }

  private async failSubagent(
    tx: Prisma.TransactionClient,
    claimed: Claimed,
    details: Prisma.InputJsonObject,
    interrupted: boolean,
    stopped = false,
    turnNeverRan = false
  ): Promise<void> {
    const subagent = await tx.subagent.findFirst({
      where: { childBotId: claimed.botId, currentRunId: claimed.runId },
    });
    const attempt = await tx.subagentAttempt.findUnique({
      where: { childRunId: claimed.runId },
    });
    if (
      !subagent ||
      !attempt ||
      ["completed", "failed", "stopped", "waiting"].includes(subagent.status) ||
      ["completed", "failed", "stopped", "waiting"].includes(attempt.status)
    ) {
      return;
    }
    if (stopped) {
      // A stopped worker is torn down and never reports back, as in the reference.
      const stoppedAt = new Date();
      const updated = await tx.subagent.updateMany({
        where: { id: subagent.id, currentRunId: claimed.runId, status: { notIn: ["completed", "failed", "stopped"] } },
        data: { status: "stopped", stoppedAt, completedAt: stoppedAt },
      });
      if (updated.count === 0) return;
      await tx.subagentAttempt.update({ where: { id: attempt.id }, data: { status: "stopped", stoppedAt, completedAt: stoppedAt } });
      await tx.event.create({
        data: {
          topic: "subagent.stopped",
          entityId: subagent.id,
          payload: { parentBotId: subagent.parentBotId, subagentId: subagent.id, runId: claimed.runId },
        },
      });
      return;
    }
    if (interrupted && taskProgress(subagent.progress)?.remaining.length && await recoverTaskInterruption(tx, this.messaging, subagent.id, claimed.runId, attempt.id, details, { turnNeverRan })) return;
    // A run the computer never settled reads as interrupted; a reported failure gives its error.
    const result = interrupted ? SUBAGENT_INTERRUPTED_RESULT : String(details.message ?? "");
    const failed = await tx.subagent.updateMany({
      where: { id: subagent.id, currentRunId: claimed.runId, status: { notIn: ["completed", "failed", "stopped"] } },
      data: { status: "failed", error: details, result, completedAt: new Date() },
    });
    if (failed.count === 0) return;
    await tx.subagentAttempt.update({
      where: { id: attempt.id },
      data: { status: "failed", error: details, result, completedAt: new Date() },
    });
    await tx.event.create({
      data: {
        topic: "subagent.failed",
        entityId: subagent.id,
        payload: {
          subagentId: subagent.id,
          parentBotId: subagent.parentBotId,
          childBotId: subagent.childBotId,
          runId: claimed.runId,
          attemptId: attempt.id,
          parentToolCallId: attempt.parentToolCallId,
          ...details,
        },
      },
    });
    await this.notifySubagentParent(
      tx,
      {
        ...subagent,
        parentRunId: attempt.parentRunId,
        parentChannelId: attempt.parentChannelId,
        description: attempt.description,
        prompt: attempt.prompt,
        currentRunId: attempt.childRunId,
      },
      "failed",
      result
    );
  }

  private async notifySubagentParent(
    tx: Prisma.TransactionClient,
    subagent: {
      id: string;
      parentBotId: string;
      parentRunId: string;
      parentChannelId: string;
      description: string;
      prompt: string;
      requestRunId?: string | null;
      subagentType: string;
      currentRunId: string | null;
      outputPath: string;
    },
    status: "completed" | "failed",
    result: string,
    pendingTask = false
  ): Promise<void> {
    const parent = await tx.bot.findUnique({
      where: { id: subagent.parentBotId },
    });
    if (!parent || !["active", "provisioning"].includes(parent.status)) return;
    // Delegated work belongs to the automation that launched it. Resume that
    // context unless it already handed responsibility to the main agent.
    const route = await automationContinuationRoute(tx, subagent.parentBotId, subagent.parentRunId);
    if (!route) return;
    const source = await tx.run.findUnique({ where: { id: subagent.parentRunId }, include: { inboxEvents: { take: 1, select: { payload: true } } } });
    const sourcePayload = source?.inboxEvents[0]?.payload as { taskContextRunId?: string } | undefined;
    const room = await tx.channel.findUnique({ where: { id: subagent.parentChannelId }, select: { kind: true, name: true } });
    const note = room?.kind === "group" ? groupRoomRevivalNote(room.name) : undefined;
    // A task a routine started reports back to that routine, which nobody is waiting on.
    const routine = route.origin === "routine" && route.automationContextRunId
      ? await automationContextRoutine(tx, route.automationContextRunId)
      : undefined;
    const revival = { title: subagentTitle(subagent.prompt), subagentType: subagent.subagentType, status, result };
    await this.messaging.enqueueWake(tx, {
      botId: subagent.parentBotId,
      channelId: subagent.parentChannelId,
      ...route,
      taskContextRunId: subagent.requestRunId ?? sourcePayload?.taskContextRunId ?? subagent.parentRunId,
      // The run that launched the task decides whose limits its result resumes under,
      // whichever request the task was attached to.
      continuesRunId: subagent.parentRunId,
      type: `subagent.${status}`,
      content: (routine
        ? renderQuietSubagentRevivalPrompt({ ...revival, routine })
        : renderSubagentRevivalPrompt(revival)) + (note ? `\n\n${note}` : "") +
        (pendingTask ? "\nThe worker turn ended, but its unfinished goal remains parked for your decision with no automatic check. Keep it owned. If you resolve the blocker by replacing it with a new task, stop the obsolete parked task rather than leaving a duplicate pending goal." : ""),
      revival: {
        block: routine ? `${subagentRevivalBlock(revival)}\n${quietRoutineOriginNote(routine)}` : subagentRevivalBlock(revival),
        subagentType: subagent.subagentType,
        ...(note ? { note } : {}),
      },
      clientId: `subagent:${subagent.id}:${status}:${subagent.currentRunId}`,
      priority: 260,
    });
  }
}
