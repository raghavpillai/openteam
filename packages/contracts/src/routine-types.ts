import type { WebhookTunnelProvider } from "./tailscale";

/** Public routine owner represented by the API. */
export type RoutineOwnerKind = "bot" | "group";

export interface RoutineExecutionView {
  id: string;
  routineId: string;
  runId: string | null;
  kind: "scheduled" | "test";
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";
  scheduledFor: string;
  enqueuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  skipReason: string | null;
  error: unknown;
  createdAt: string;
}

/** Portable API projection. Scheduling and persistence behavior remain server-side. */
export interface RoutineView {
  id: string;
  folder: string;
  ownerId: string;
  ownerKind: RoutineOwnerKind;
  botId: string | null;
  channelId: string | null;
  name: string;
  prompt: string;
  schedule: string;
  schedules: string[];
  scheduleKind: "cron" | "interval" | "event";
  cronExpression: string | null;
  intervalSeconds: number | null;
  timezone: string;
  timezoneMode: string;
  enabled: boolean;
  validationError?: string | null;
  revision: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestExecution: RoutineExecutionView | null;
  trigger?: unknown;
  iMessageMachines?: Array<{ machineId: string; label: string; supportsIncomingIMessages: boolean }>;
  triggerPresentation: unknown;
}

export interface RoutineEmailMailbox {
  id: string;
  inbox: string;
  label: string;
  provider: "gmail" | "email";
}

export type RoutineWebhookMode = "url" | "signed";
export type RoutineWebhookProvider = WebhookTunnelProvider;

export interface RoutineWebhookAddress {
  origin: string;
  provider: RoutineWebhookProvider;
}

export type RoutineWebhookFailure = "invalid_json" | "body_too_large" | "routine_unavailable" | "retry_delivery";
export type RoutineWebhookFilterReason = "field_missing" | "value_mismatch" | "no_match";
export const ROUTINE_WEBHOOK_HISTORY_LIMIT = 20;

export interface RoutineWebhookDelivery {
  at: string;
  status: "queued" | "duplicate" | "filtered" | "paused" | "failed";
  runStatus: RoutineExecutionView["status"] | null;
  failure?: RoutineWebhookFailure;
  filterReason?: RoutineWebhookFilterReason;
}

export interface RoutineWebhookReceipt extends RoutineWebhookDelivery {
  id: string;
  previousCredentials: boolean;
  executionId?: string;
}

export interface RoutineWebhookStatus {
  provider: RoutineWebhookProvider | null;
  mode: RoutineWebhookMode;
  lastDelivery: RoutineWebhookDelivery | null;
  recentDeliveries: RoutineWebhookReceipt[];
}

export interface RoutineWebhookView extends Omit<RoutineWebhookStatus, "provider"> {
  url: string | null;
  signingKey: string | null;
  filterDescriptions: string[];
}

export function routineWebhookTriggers(trigger: unknown): Array<{ type: "webhook"; where?: unknown }> {
  if (!trigger || typeof trigger !== "object") return [];
  const value = trigger as { type?: unknown; listeners?: unknown; triggers?: unknown };
  const listeners = Array.isArray(trigger) ? trigger :
    value.type === "group" ? value.listeners ?? value.triggers : [trigger];
  return Array.isArray(listeners) ? listeners.filter((item) => item?.type === "webhook") : [];
}

export const routineEmailTriggerTypes = ["email", "gmail", "agent-email"] as const;

export type RoutineEmailTrigger = {
  mailboxId: string;
  inbox: string;
  from?: string[];
} & (
  | { type: "email" }
  | { type: "gmail"; subjectContains?: string }
  | {
      type: "agent-email";
      subjectContains?: string;
      requireAuthPass?: boolean;
      to?: string;
      isReply?: boolean;
      hasAttachments?: boolean;
    }
);

const mailboxIdPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const emailAddressPattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

export function routineEmailAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const address = value.trim().toLowerCase();
  if (address.length <= 254 && emailAddressPattern.test(address)) return address;
}

export function routineEmailSender(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const sender = value.trim().toLowerCase().replace(/^\*@/, "@");
  if (sender.startsWith("@")) {
    if (routineEmailAddress(`mail${sender}`)) return sender;
    return;
  }
  return routineEmailAddress(sender);
}

export function isRoutineEmailTrigger(value: unknown): value is RoutineEmailTrigger {
  if (!value || typeof value !== "object") return false;
  const trigger = value as Partial<RoutineEmailTrigger>;
  const validMailbox =
    typeof trigger.mailboxId === "string" &&
    mailboxIdPattern.test(trigger.mailboxId) &&
    Boolean(routineEmailAddress(trigger.inbox)) &&
    (trigger.from === undefined ||
      (Array.isArray(trigger.from) &&
        trigger.from.length <= 50 &&
        trigger.from.every((sender) => Boolean(routineEmailSender(sender)))));
  if (!validMailbox) return false;
  if (trigger.type === "email") return true;
  if (trigger.type !== "gmail" && trigger.type !== "agent-email") return false;
  if (trigger.subjectContains !== undefined &&
      (typeof trigger.subjectContains !== "string" || !trigger.subjectContains.trim() || trigger.subjectContains.length > 512)) return false;
  if (trigger.type !== "agent-email") return true;
  return (
    (trigger.to === undefined || Boolean(routineEmailAddress(trigger.to))) &&
    [trigger.requireAuthPass, trigger.isReply, trigger.hasAttachments].every((field) => field === undefined || typeof field === "boolean")
  );
}

export function routineEmailTriggers(trigger: unknown): RoutineEmailTrigger[] {
  if (isRoutineEmailTrigger(trigger)) return [trigger];
  if (Array.isArray(trigger)) return trigger.filter(isRoutineEmailTrigger);
  if (!trigger || typeof trigger !== "object") return [];
  const value = trigger as { type?: unknown; listeners?: unknown };
  return value.type === "group" && Array.isArray(value.listeners)
    ? value.listeners.filter(isRoutineEmailTrigger)
    : [];
}

export type IMessageTrigger = {
  type: "imessage";
  machineId: string;
  from?: string[];
  chatGuid?: string;
  contains?: string;
};

export function isIMessageTrigger(value: unknown): value is IMessageTrigger {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const valid = (v: unknown, max = 512) =>
    typeof v === "string" && !!v.trim() && v === v.trim() && v.length <= max;
  return item.type === "imessage" && valid(item.machineId, 128) &&
    Object.keys(item).every(key => ["type", "machineId", "chatGuid", "from", "contains"].includes(key)) &&
    (item.chatGuid === undefined || valid(item.chatGuid)) &&
    (item.contains === undefined || valid(item.contains)) &&
    (item.from === undefined || (Array.isArray(item.from) && item.from.length > 0 &&
      item.from.length <= 50 && item.from.every(v => valid(v))));
}

export function routineIMessageTriggers(trigger: unknown): IMessageTrigger[] {
  if (isIMessageTrigger(trigger)) return [trigger];
  const group = trigger as { type?: unknown; listeners?: unknown } | null;
  const listeners = Array.isArray(trigger) ? trigger : group?.type === "group" ? group.listeners : [];
  return Array.isArray(listeners) ? listeners.filter(isIMessageTrigger) : [];
}

export function matchesIMessage(
  filter: IMessageTrigger,
  message: { actor?: string; channel?: string; text: string }
) {
  return (!filter.chatGuid || filter.chatGuid === message.channel) &&
    (!filter.from || filter.from.some(handle => handle.toLowerCase() === message.actor?.toLowerCase())) &&
    (!filter.contains || message.text.toLowerCase().includes(filter.contains.toLowerCase()));
}

export const MAX_PENDING_IMESSAGE_ROWS = 1024;

/** Opaque row identity and unresolved Messages rows survive reconnects, without storing text. */
export type IMessageCheckpoint = {
  cursor: number;
  anchor?: string;
  pending?: Array<{ id: number; until: number }>;
};

export function iMessageCheckpoint(value: unknown): IMessageCheckpoint {
  const item = (typeof value === "number" ? { cursor: value } : value) as IMessageCheckpoint;
  if (!Number.isSafeInteger(item?.cursor) || item.cursor < 0 ||
      (item.anchor !== undefined && (typeof item.anchor !== "string" || !/^[a-f0-9]{64}$/.test(item.anchor))) ||
      (item.pending !== undefined && (!Array.isArray(item.pending) || item.pending.length > MAX_PENDING_IMESSAGE_ROWS ||
        !item.pending.every(row => Number.isSafeInteger(row?.id) && row.id > 0 && row.id <= item.cursor &&
          Number.isSafeInteger(row.until))))) throw new Error("Invalid iMessage checkpoint");
  return {
    cursor: item.cursor,
    ...(item.anchor && { anchor: item.anchor }),
    ...(item.pending?.length && { pending: item.pending.map(({ id, until }) => ({ id, until })) }),
  };
}
