import { matchesIMessage, routineIMessageTriggers, routineEmailAddress, routineEmailSender, routineEmailTriggers, routineWebhookTriggers, type RoutineWebhookFilterReason } from "@openteam/contracts";

/** Normalized events from webhook deliveries and connected Macs and mailboxes. */
export interface AutomationEvent {
  id: string;
  source: "webhook" | "email" | "imessage";
  kind: string;
  text: string;
  body?: unknown;
  occurredAt?: string;
  channel?: string;
  actor?: string;
  machineId?: string;
  mailboxId?: string;
  mailProvider?: "email" | "gmail";
  recipients?: string[];
  isReply?: boolean;
  hasAttachments?: boolean;
  messageId?: string;
  threadId?: string;
  subject?: string;
  repo?: string;
  pr?: number;
  prOwner?: string;
  branch?: string;
  channelId?: string;
  tenantId?: string;
  teamId?: string;
  projectId?: string;
  statusId?: string;
  cycleId?: string;
  serviceId?: string;
  mention?: boolean;
  emoji?: string;
  bySelf?: boolean;
  authenticatedUser?: boolean;
}

export function parseAutomationEvent(raw: unknown): AutomationEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("An automation event is required");
  const input = raw as Record<string, unknown>;
  if (
    (input.source !== "webhook" && input.source !== "email" && input.source !== "imessage") ||
    typeof input.id !== "string" ||
    !input.id.trim() ||
    input.id.length > 256 ||
    typeof input.kind !== "string" ||
    !input.kind ||
    input.kind.length > 80 ||
    typeof input.text !== "string" ||
    input.text.length > 32_000
  )
    throw new Error("Invalid event source, ID, kind or text");
  const event: AutomationEvent = {
    id: input.id,
    source: input.source,
    kind: input.kind,
    text: input.text,
  };
  if (event.source === "webhook" && input.body !== undefined) {
    if (JSON.stringify(input.body).length > 32_000) throw new Error("Webhook JSON body is too large");
    event.body = input.body;
  }
  for (const key of [
    "occurredAt",
    "channel",
    "actor",
    "machineId",
    "mailboxId",
    "messageId",
    "threadId",
    "subject",
    "repo",
    "prOwner",
    "branch",
    "channelId",
    "tenantId",
    "teamId",
    "projectId",
    "statusId",
    "cycleId",
    "serviceId",
    "emoji",
  ] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== "string" || value.length > 512) throw new Error(`Invalid event ${key}`);
      event[key] = value;
    }
  }
  for (const key of ["mention", "bySelf", "authenticatedUser", "isReply", "hasAttachments"] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== "boolean") throw new Error(`Invalid event ${key}`);
      event[key] = value;
    }
  }
  if (input.mailProvider !== undefined) {
    if (input.mailProvider !== "email" && input.mailProvider !== "gmail") throw new Error("Invalid mail provider");
    event.mailProvider = input.mailProvider;
  }
  if (input.recipients !== undefined) {
    if (!Array.isArray(input.recipients) || input.recipients.length > 100) throw new Error("Invalid mail recipients");
    event.recipients = input.recipients.map(routineEmailAddress).filter((recipient): recipient is string => !!recipient);
  }
  if (input.pr !== undefined) {
    if (typeof input.pr !== "number" || !Number.isSafeInteger(input.pr) || input.pr <= 0)
      throw new Error("Invalid event PR");
    event.pr = input.pr;
  }
  if (event.occurredAt && !Number.isFinite(Date.parse(event.occurredAt)))
    throw new Error("Invalid event timestamp");
  return event;
}

export function parseIMessageEvent(machineId: string, raw: unknown): AutomationEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid iMessage event");
  const { id, actor, channel, occurredAt, text } = raw as Record<string, unknown>;
  const event = parseAutomationEvent({
    source: "imessage", kind: "received", bySelf: false, machineId,
    id, messageId: id, actor, channel, occurredAt, text,
  });
  if (!event.channel?.trim() || !event.occurredAt) throw new Error("Missing iMessage chat or timestamp");
  // Postgres JSON rejects NUL and unpaired UTF-16 surrogates.
  const invalidText = /[\u0000\uD800-\uDFFF]/u;
  if ([event.id, event.channel, event.actor, event.text].some(value => value && invalidText.test(value)))
    throw new Error("Invalid characters in iMessage event");
  return event;
}

function webhookPredicateFailure(where: unknown, body: unknown): RoutineWebhookFilterReason | null {
  if (where === undefined) return null;
  const filter = where as { path?: unknown; equals?: unknown } | null;
  if (!Array.isArray(filter?.path) || !filter.path.length || filter.equals === undefined) return "no_match";
  let value = body;
  for (const key of filter.path) {
    if (typeof key !== "string" || !value || typeof value !== "object" || !Object.hasOwn(value, key))
      return "field_missing";
    value = (value as Record<string, unknown>)[key];
  }
  return value === filter.equals ? null : "value_mismatch";
}

/** When several webhook filters are configured, any match accepts the delivery. */
export function webhookFilterFailure(trigger: unknown, event: AutomationEvent): RoutineWebhookFilterReason | null {
  let reason: RoutineWebhookFilterReason = "no_match";
  for (const { where } of routineWebhookTriggers(trigger)) {
    const failure = webhookPredicateFailure(where, event.body === undefined ? event : event.body);
    if (failure === null) return null;
    if (failure === "value_mismatch" || reason === "no_match") reason = failure;
  }
  return reason;
}

export function matchesAutomationEvent(
  trigger: Record<string, unknown>,
  event: AutomationEvent
): boolean {
  if (event.source === "webhook") return webhookFilterFailure(trigger, event) === null;
  if (event.source === "imessage") {
    return event.kind === "received" && event.bySelf === false && !!event.occurredAt &&
      !!event.channel && !!event.machineId && routineIMessageTriggers(trigger).some(
        filter => filter.machineId === event.machineId && matchesIMessage(filter, event)
      );
  }
  if (event.kind !== "received" || !event.mailboxId || !event.channel || !event.occurredAt)
    return false;
  const sender = routineEmailAddress(event.actor);
  return routineEmailTriggers(trigger).some((listener) => {
    if (listener.mailboxId.toLowerCase() !== event.mailboxId || routineEmailAddress(listener.inbox) !== event.channel)
      return false;
    if (listener.from?.length && !listener.from.some((value) => {
      const filter = routineEmailSender(value);
      return filter && sender && (filter.startsWith("@") ? sender.endsWith(filter) : sender === filter);
    })) return false;
    if (listener.type === "email") return true;
    if (listener.subjectContains && !event.subject?.toLowerCase().includes(listener.subjectContains.toLowerCase())) return false;
    if (listener.type === "gmail") return event.mailProvider === "gmail";
    return event.mailProvider === "email" &&
      (listener.requireAuthPass === false || event.authenticatedUser === true) &&
      (listener.to === undefined || !!event.recipients?.includes(routineEmailAddress(listener.to)!)) &&
      (listener.isReply === undefined || listener.isReply === event.isReply) &&
      (listener.hasAttachments === undefined || listener.hasAttachments === event.hasAttachments);
  });
}
