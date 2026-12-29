import type { ChannelMessageView } from "@openteam/contracts";
import { attachmentsPreviewText, messagePreviewText } from "@openteam/contracts/message-preview";
import { messageDisplayProjection, messageMetadata } from "./messages";

interface ChannelNameChangedEvent {
  type: "name-changed";
  from: string;
  to: string;
}

type RoutineChangedAction = "created" | "updated" | "enabled" | "disabled" | "deleted";

interface RoutineChangedEvent {
  type: "automation-changed";
  action: RoutineChangedAction;
  automationId: string;
  automationName: string;
  webhook?: boolean;
}

/** A reply cut off by a stack restart; the notice text is the message content. */
interface TurnInterruptedEvent {
  type: "turn-interrupted";
  reason: "restart";
}

const eventMetadata = (message: ChannelMessageView): Record<string, unknown> | null => {
  const metadata = messageMetadata(message);
  if (metadata.type !== "event") return null;
  const event = metadata.event;
  return event && typeof event === "object" && !Array.isArray(event)
    ? (event as Record<string, unknown>)
    : null;
};

export const channelNameChangedEventFor = (
  message: ChannelMessageView
): ChannelNameChangedEvent | null => {
  const value = eventMetadata(message);
  return value?.type === "name-changed" &&
    typeof value.from === "string" &&
    typeof value.to === "string"
    ? { type: "name-changed", from: value.from, to: value.to }
    : null;
};

export const routineChangedEventFor = (message: ChannelMessageView): RoutineChangedEvent | null => {
  const value = eventMetadata(message);
  const action = value?.action;
  return value?.type === "automation-changed" &&
    ["created", "updated", "enabled", "disabled", "deleted"].includes(String(action)) &&
    typeof value.automationId === "string" &&
    typeof value.automationName === "string"
    ? {
        type: "automation-changed",
        action: action as RoutineChangedAction,
        automationId: value.automationId,
        automationName: value.automationName,
        ...(value.webhook === true ? { webhook: true } : {}),
      }
    : null;
};

export const turnInterruptedEventFor = (message: ChannelMessageView): TurnInterruptedEvent | null =>
  message.sender === "system" && eventMetadata(message)?.type === "turn-interrupted"
    ? { type: "turn-interrupted", reason: "restart" }
    : null;

export const routineChangedActionLabel = (action: RoutineChangedAction): string =>
  `${action[0]?.toUpperCase() ?? ""}${action.slice(1)} routine`;

/** One line of plain text describing a message, for chat lists. */
export const channelMessageSummary = (message: ChannelMessageView): string => {
  const nameChange = channelNameChangedEventFor(message);
  if (nameChange) return `Renamed to ${nameChange.to}`;
  const routineChange = routineChangedEventFor(message);
  if (routineChange) {
    return `${routineChangedActionLabel(routineChange.action)} ${routineChange.automationName}`;
  }
  const metadata = messageMetadata(message);
  const widget = metadata.widget;
  if (metadata.type === "widget" && widget && typeof widget === "object" && !Array.isArray(widget)) {
    const prompt = (widget as Record<string, unknown>).prompt;
    if (typeof prompt === "string" && prompt.trim()) return messagePreviewText(prompt);
  }
  const { attachments, displayContent, richMessage, stagedAttachments } =
    messageDisplayProjection(message);
  const files = [...attachments, ...stagedAttachments];
  return files.length > 0 && !richMessage && !displayContent.trim()
    ? attachmentsPreviewText(files)
    : messagePreviewText(message.content);
};
