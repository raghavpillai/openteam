import { createHash } from "node:crypto";
import {
  isIMessageTrigger,
  isRoutineEmailTrigger,
  routineEmailAddress,
  routineEmailSender,
  routineIMessageTriggers,
  type IMessageTrigger,
} from "@openteam/contracts";

const MAX_GROUP_TRIGGERS = 8;
const retiredTriggerTypes = new Set([
  "github",
  "slack",
  "linear",
  "sentry",
  "pagerduty",
  "microsoftTeams",
  "origin",
  "email",
]);

const object = (value: unknown): Record<string, unknown> => {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("trigger must be an object");
  }
  return value as Record<string, unknown>;
};

const group = (listeners: Array<Record<string, unknown>>): Record<string, unknown> =>
  listeners.length === 1 ? listeners[0]! : { type: "group", listeners };

const triggerType = (trigger: Record<string, unknown>): string =>
  typeof trigger.type === "string" ? trigger.type.replace(/\s+/g, " ").trim() : "";

const parseListener = (input: unknown, allowRetired: boolean): Record<string, unknown> => {
  if (Array.isArray(input)) throw new Error("group triggers may not contain another group");
  const trigger = object(input);
  const type = triggerType(trigger);
  if (type === "group") throw new Error("group triggers may not contain another group");
  if (type === "cron") {
    if (typeof trigger.schedule !== "string" || !trigger.schedule.trim())
      throw new Error("trigger.schedule must be a non-empty string");
    return { type, schedule: trigger.schedule.replace(/\s+/g, " ").trim() };
  }
  if (type === "webhook") {
    if (trigger.where === undefined) return { type };
    const { path, equals } = object(trigger.where);
    if (!Array.isArray(path) || !path.length || path.length > 8 ||
        !path.every((part) => typeof part === "string" && part.length > 0 && part.length <= 128) ||
        !(equals === null || typeof equals === "boolean" ||
          (typeof equals === "string" && equals.length <= 512) ||
          (typeof equals === "number" && Number.isFinite(equals))))
      throw new Error("A webhook filter needs a JSON body path and a scalar value to match.");
    return { type, where: { path, equals } };
  }
  const listener = { ...trigger, type };
  if (isIMessageTrigger(listener)) return listener;
  if (isRoutineEmailTrigger(listener)) {
    const from = [...new Set(listener.from?.map(routineEmailSender) ?? [])];
    return {
      type,
      mailboxId: listener.mailboxId.toLowerCase(),
      inbox: routineEmailAddress(listener.inbox),
      ...(from.length ? { from } : {}),
      ...(listener.type !== "email" && listener.subjectContains
        ? { subjectContains: listener.subjectContains.trim() }
        : {}),
      ...(listener.type === "agent-email" ? {
        ...(listener.to !== undefined ? { to: routineEmailAddress(listener.to) } : {}),
        ...(listener.requireAuthPass === false ? { requireAuthPass: false } : {}),
        ...(listener.isReply !== undefined ? { isReply: listener.isReply } : {}),
        ...(listener.hasAttachments !== undefined ? { hasAttachments: listener.hasAttachments } : {}),
      } : {}),
    };
  }
  if (allowRetired && retiredTriggerTypes.has(type)) return { ...trigger, type };
  throw new Error(
    `Unsupported routine trigger: ${type || "missing type"}. Use a schedule, webhook, iMessage, or connected mailbox.`
  );
};

/** Older file projections may still contain retired listeners. New trigger writes reject them. */
export const parseStoredTrigger = (
  input: unknown,
  allowRetired = false
): Record<string, unknown> => {
  const trigger = Array.isArray(input) ? { type: "group", listeners: input } : object(input);
  if (triggerType(trigger) !== "group") return parseListener(trigger, allowRetired);
  const listeners = trigger.listeners ?? trigger.triggers;
  if (!Array.isArray(listeners) || !listeners.length)
    throw new Error("group trigger must contain at least one listener");
  if (listeners.length > MAX_GROUP_TRIGGERS)
    throw new Error(`group trigger may contain at most ${MAX_GROUP_TRIGGERS} listeners`);
  const members = listeners.map((listener) => parseListener(listener, allowRetired));
  if (members.length > 1 && members.some((listener) => listener.type === "gmail"))
    throw new Error("Gmail must be the routine's only trigger");
  return group(members);
};

/** Strip retired listeners from the active view, leaving stored definitions intact. */
export function activeRoutineTrigger(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  const trigger = Array.isArray(input)
    ? { type: "group", listeners: input }
    : (input as Record<string, unknown>);
  if (trigger.type === "cron" || trigger.type === "webhook" || isIMessageTrigger(trigger) || isRoutineEmailTrigger(trigger))
    return trigger;
  const listeners = trigger.listeners ?? trigger.triggers;
  if (trigger.type !== "group" || !Array.isArray(listeners)) return null;
  const active = listeners.filter(
    (listener): listener is Record<string, unknown> =>
      listener?.type === "cron" || listener?.type === "webhook" || isIMessageTrigger(listener) || isRoutineEmailTrigger(listener)
  );
  if (!active.length) return null;
  if (active.length === listeners.length && Array.isArray(trigger.listeners)) return trigger;
  return group(active);
}

export const firstCronSchedule = (trigger: Record<string, unknown>): string | null => {
  if (trigger.type === "cron" && typeof trigger.schedule === "string") return trigger.schedule;
  if (trigger.type !== "group" || !Array.isArray(trigger.listeners)) return null;
  const cron = trigger.listeners.find(
    (listener) =>
      Boolean(listener) &&
      typeof listener === "object" &&
      !Array.isArray(listener) &&
      (listener as { type?: unknown }).type === "cron"
  ) as { schedule?: unknown } | undefined;
  return typeof cron?.schedule === "string" ? cron.schedule : null;
};

export const cronSchedules = (trigger: Record<string, unknown>): string[] => {
  if (trigger.type === "cron" && typeof trigger.schedule === "string") {
    return [trigger.schedule];
  }
  if (trigger.type !== "group" || !Array.isArray(trigger.listeners)) return [];
  return trigger.listeners.flatMap((listener) => {
    if (!listener || typeof listener !== "object" || Array.isArray(listener)) return [];
    const candidate = listener as { type?: unknown; schedule?: unknown };
    return candidate.type === "cron" && typeof candidate.schedule === "string"
      ? [candidate.schedule]
      : [];
  });
};

export const triggerIdentity = (trigger: Record<string, unknown>): string =>
  trigger.type === "cron" && typeof trigger.schedule === "string"
    ? `cron:${trigger.schedule}`
    : // PostgreSQL jsonb changes object key order. Equivalent saved listeners must
      // keep their identity when parsed again, including nested event filters.
      // Arrays retain their authored order and every value remains unchanged.
      JSON.stringify(trigger, (_key, value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value;
        const object = value as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(object)
            .sort()
            .map((key) => [key, object[key]])
        );
      });

export function iMessageListenerId(filter: IMessageTrigger): string {
  return createHash("sha256").update(JSON.stringify([
    filter.machineId, filter.chatGuid,
    [...new Set(filter.from?.map(handle => handle.toLowerCase()))].sort(),
    filter.contains?.toLowerCase(),
  ])).digest("hex");
}

export function iMessageActivation(activations: unknown, listenerId: string): number | undefined {
  const since = (activations as Record<string, unknown> | null)?.[listenerId];
  return typeof since === "number" && Number.isSafeInteger(since) && since > 0 ? since : undefined;
}

/** Preserve unchanged listeners across edits. Only the server can start a new watch. */
export function iMessageActivations(trigger: unknown, now: Date, previous?: unknown): Record<string, number> {
  return Object.fromEntries(routineIMessageTriggers(trigger).map(filter => {
    const id = iMessageListenerId(filter);
    return [id, iMessageActivation(previous, id) ?? now.getTime()];
  }));
}
