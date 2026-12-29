import { projectQuestionLifecycle, currentQuestion } from "@openteam/product-core/questions";
import { liveCallNotesLength, parseLiveCallNotes, withoutCallerWords } from "@openteam/live/messages";
import { LiveCallButton, LiveCaptions, LiveExpander, liveCallRecordTitle } from "./live-call";
import { ButtonPrimitive } from "../ui/button-primitive";
import { useDayClock } from "../../hooks/use-day-clock";
import { AttachmentComposerSource } from "./attachment-composer";
import { rememberedBubbles as readRememberedBubbles, SkeletonBubbles } from "./workspace-skeleton";
import { ResourceActivityProvider } from "../../hooks/resource-activity";
import { ThinkingCaption } from "./thinking-caption";
import { thinkingActivity } from "../../lib/thinking-activity";
import { activityAvatarMode, botActivityKind } from "@openteam/product-core/bot-avatar";
import type { BotAvatarMode } from "@openteam/contracts/robot-avatar";
import { EXECUTING_ASYNC_TASK_STATUSES } from "../../lib/async-tasks";
import { firstUnreadMessageId, groupChatActivity, type GroupActivity } from "../../lib/group-chat-presentation";
import { GroupActivityContent } from "./group-activity";
import { RoutineWebhook } from "./routine-webhook";
import { TranscriptSenderAvatar, TranscriptSenderName } from "./transcript-sender";
import "./group-chat.css";
import { ConversationTimestampPeek, TimestampedEntry } from "../ai-elements/timestamp-peek";
import type { PromptDraft } from "../ai-elements/prompt-input";
import "./permission-cards.css";
import { usePluginMentions } from "../../hooks/use-plugin-mentions";
import { DeliveryFooter } from "./delivery-footer";
import { retainOutgoingMessageKey } from "../../lib/outgoing-message-key";
import { sendProgressOwner } from "../../lib/send-progress";
import type {
  AssetRef,
  BotView,
  ChannelMessageView,
  ChannelView,
  ClientCapabilities,
  ClientSnapshot,
  RunItemView,
  RunView,
  SubagentActivityView,
} from "@openteam/contracts";
import {
  channelMessageAddress,
  type DurableSendPayload,
  type DurableSendRecord,
  messageAssets,
  messageDisplayProjection,
  messageMetadata,
  messageReactionPills,
  messageRenderKey,
  messageSenderLabel,
  ownReactionEmojiSet,
  projectOutgoingMessages,
  replyTargetFor,
} from "@openteam/product-core";
import {
  AudioLines,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Copy,
  Download,
  Ellipsis,
  File,
  LockKeyhole,
  MessageCircle,
  Reply,
  Smile,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  Fragment,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { api } from "../../client/openteam-api";
import { conversationLayoutIsWarm, VirtualizedTimeline } from "./virtualized-timeline";
import { a2aProjectionFor, collapseA2ATimeline } from "../../lib/a2a-events";
import {
  channelNameChangedEventFor,
  routineChangedActionLabel,
  routineChangedEventFor,
  turnInterruptedEventFor,
} from "../../lib/channel-events";
import { channelSendSnapshot } from "../../lib/channel-send-snapshot";
import { cn } from "../../lib/cn";
import { messageSelectionCopyAction, trimTrailingMessageBlankLines } from "../../lib/message-clipboard";
import { botMessageColorStyle, readBotMessageColors, subscribeBotMessageColors } from "../../lib/message-colors";
import {
  desktopDurableSendController,
  discardDesktopDeliveryStages,
  stageDesktopDeliveryFile,
} from "../../lib/durable-sends";
import { type MentionOption, mentionHandleFor } from "../../lib/mentions";
import {
  formatIdleGapTimestamp,
  shouldShowIdleGapTimestamp,
} from "../../lib/message-timestamps";
import { addContextGaps } from "../../lib/search-context";
import { mergeThreadTrayPin, type ThreadTrayPin } from "../../lib/thread-pin";
import { deriveThreads, isBranchedMessage } from "../../lib/threads";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  ConversationViewportAnchor,
  glideConversationToBottom,
} from "../ai-elements/conversation";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
  MessageRendererBoundary,
} from "../ai-elements/message";
import { PromptInput } from "../ai-elements/prompt-input";
import { VoiceNotePill } from "./voice-note-pill";
import { Button } from "../ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { BotAvatar } from "./avatar";
import { EmojiPanel, EmojiPicker, MoreEmojiIcon, QUICK_REACTIONS } from "./emoji/picker";
import { MessageImageGallery } from "./image-attachment";
import { RichMessage } from "./rich-message";
import { ThreadTray } from "./thread-tray";
import { isWindowVisible } from "../../lib/window-visibility";
import {
  arrivedMessageIds,
  nextWatchedTranscript,
  type WatchedTranscript,
} from "../../lib/message-arrivals";

const MessageFileAttachments = lazy(() =>
  import("./file-attachment").then((module) => ({ default: module.MessageFileAttachments }))
);

const downloadAttachments = async (attachments: readonly AssetRef[]) =>
  (await import("./file-attachment")).downloadAttachments(attachments);

type Mutate = <T>(operation: () => Promise<T>) => Promise<T>;

interface ChatPaneProps {
  composerFocusRequest?: number;
  incomingDraft?: PromptDraft | null;
  onDraftApplied?: () => void;
  active?: boolean;
  agentNameById: ReadonlyMap<string, string>;
  channel: ChannelView;
  capabilities: ClientCapabilities;
  selectedBot?: BotView;
  messages: ChannelMessageView[];
  runs: RunView[];
  subagents: SubagentActivityView[];
  itemsByRun: ReadonlyMap<string, RunItemView[]>;
  botById: ReadonlyMap<string, BotView>;
  activeRun?: RunView;
  runtime: ClientSnapshot["runtime"];
  /** Calls can be made (the voice they run on has its key): the composer offers one in a bot's chat. */
  liveCallAvailable?: boolean;
  mutate: Mutate;
  threadContextMessageIds?: ReadonlySet<string>;
  searchContextMessageIds?: ReadonlySet<string>;
  threadContextTruncated?: boolean;
  focusMessage: { messageId: string; nonce: number } | null;
  historyGeneration?: number;
  initialHistoryPending?: boolean;
  /** The channel's newest message is known but not yet in this transcript. */
  transcriptBehind?: boolean;
  historyMode?: "latest" | "history" | "context";
  hasOlder?: boolean;
  hasNewer?: boolean;
  hasNewerGap?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  onLoadOlder?: (viewportMessageIds?: readonly string[]) => unknown;
  onLoadNewer?: (viewportMessageIds?: readonly string[]) => unknown;
  onReactMessage?: (messageId: string, emoji: string) => Promise<unknown>;
  onScrollToNewest?: () => unknown;
  onViewportAtBottomChange?: (atBottom: boolean) => void;
  onViewportMessagesChange?: (
    messageIds: readonly string[],
    fill: "older-first" | "newer-first"
  ) => void;
  onCloseViewOnly?: () => void;
  onOpenA2A?: (sourceBotId: string, peerId: string, trigger: HTMLButtonElement) => void;
  onOpenRoutine?: (routineId: string, trigger: HTMLElement, connectWebhook?: boolean) => void;
  onOpenBotChat?: (botId: string) => void;
  onOpenBotProfile?: (botId: string) => void;
}

const runGroupsEqual = <T,>(
  runs: RunView[],
  previous: ReadonlyMap<string, T[]>,
  next: ReadonlyMap<string, T[]>
) => runs.every((run) => previous.get(run.id) === next.get(run.id));

const chatPanePropsEqual = (previous: ChatPaneProps, next: ChatPaneProps) =>
  previous.composerFocusRequest === next.composerFocusRequest &&
  previous.incomingDraft === next.incomingDraft &&
  previous.onDraftApplied === next.onDraftApplied &&
  previous.active === next.active &&
  previous.channel === next.channel &&
  previous.capabilities === next.capabilities &&
  previous.agentNameById === next.agentNameById &&
  previous.selectedBot === next.selectedBot &&
  previous.messages === next.messages &&
  previous.runs === next.runs &&
  previous.subagents === next.subagents &&
  previous.botById === next.botById &&
  previous.activeRun === next.activeRun &&
  previous.runtime === next.runtime &&
  previous.mutate === next.mutate &&
  previous.threadContextMessageIds === next.threadContextMessageIds &&
  previous.searchContextMessageIds === next.searchContextMessageIds &&
  previous.threadContextTruncated === next.threadContextTruncated &&
  previous.focusMessage === next.focusMessage &&
  previous.historyGeneration === next.historyGeneration &&
  previous.initialHistoryPending === next.initialHistoryPending &&
  previous.transcriptBehind === next.transcriptBehind &&
  previous.historyMode === next.historyMode &&
  previous.hasOlder === next.hasOlder &&
  previous.hasNewer === next.hasNewer &&
  previous.hasNewerGap === next.hasNewerGap &&
  previous.loadingOlder === next.loadingOlder &&
  previous.loadingNewer === next.loadingNewer &&
  previous.onLoadOlder === next.onLoadOlder &&
  previous.onLoadNewer === next.onLoadNewer &&
  previous.onReactMessage === next.onReactMessage &&
  previous.onScrollToNewest === next.onScrollToNewest &&
  previous.onViewportAtBottomChange === next.onViewportAtBottomChange &&
  previous.onViewportMessagesChange === next.onViewportMessagesChange &&
  previous.onCloseViewOnly === next.onCloseViewOnly &&
  previous.onOpenA2A === next.onOpenA2A &&
  previous.onOpenRoutine === next.onOpenRoutine &&
  previous.onOpenBotChat === next.onOpenBotChat &&
  previous.onOpenBotProfile === next.onOpenBotProfile &&
  runGroupsEqual(next.runs, previous.itemsByRun, next.itemsByRun);

type MessageGroupPosition = "single" | "first" | "middle" | "last";
type ThinkingPhase = "hidden" | "visible" | "exiting";

const THINKING_EXIT_MS = 140;
const EMPTY_PANE_MESSAGES: ChannelMessageView[] = [];

const messagesShareGroup = (
  previous: ChannelMessageView | undefined,
  next: ChannelMessageView | undefined
) =>
  Boolean(
    previous &&
      next &&
      !a2aProjectionFor(previous) &&
      !a2aProjectionFor(next) &&
      !channelNameChangedEventFor(previous) &&
      !channelNameChangedEventFor(next) &&
      !routineChangedEventFor(previous) &&
      !routineChangedEventFor(next) &&
      !turnInterruptedEventFor(previous) &&
      !turnInterruptedEventFor(next) &&
      previous.sender === next.sender &&
      (previous.sender !== "agent" || previous.senderBotId === next.senderBotId) &&
      !shouldShowIdleGapTimestamp(previous.createdAt, next.createdAt)
  );

const getMessageGroupPosition = (
  messages: ChannelMessageView[],
  index: number,
  unreadMessageId: string | null
): MessageGroupPosition => {
  const groupedWithPrevious =
    messages[index]?.id !== unreadMessageId &&
    messagesShareGroup(messages[index - 1], messages[index]);
  const groupedWithNext =
    messages[index + 1]?.id !== unreadMessageId &&
    messagesShareGroup(messages[index], messages[index + 1]);

  if (groupedWithPrevious && groupedWithNext) return "middle";
  if (groupedWithPrevious) return "last";
  if (groupedWithNext) return "first";
  return "single";
};

const appendThinkingIndicatorToGroup = (
  position: MessageGroupPosition,
  seamedToThinkingIndicator: boolean
): MessageGroupPosition => {
  if (!seamedToThinkingIndicator) return position;
  if (position === "single") return "first";
  if (position === "last") return "middle";
  return position;
};

const useThinkingPresence = (active: boolean, exitMs = THINKING_EXIT_MS): ThinkingPhase => {
  const [phase, setPhase] = useState<ThinkingPhase>(active ? "visible" : "hidden");

  useEffect(() => {
    if (active) {
      setPhase("visible");
      return;
    }
    setPhase((current) => (current === "visible" ? "exiting" : current));
  }, [active]);

  useEffect(() => {
    if (phase !== "exiting") return;
    const timer = window.setTimeout(() => {
      setPhase((current) => (current === "exiting" ? "hidden" : current));
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [exitMs, phase]);

  return active ? "visible" : phase;
};

interface MessageTimelineEntry {
  type: "message";
  id: string;
  createdAt: string;
  message: ChannelMessageView;
  animateEntrance: boolean;
  pending: boolean;
  delivery: DurableSendRecord | null;
}

const messageImages = (message: ChannelMessageView) =>
  messageAssets(message)
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => ({
      url: api.assetUrl(attachment),
      mimeType: attachment.mimeType,
      fileName: attachment.fileName,
      alt: attachment.alt ?? attachment.fileName,
      width: attachment.width,
      height: attachment.height,
    }));

const copyMessage = (message: ChannelMessageView) => {
  if (!navigator.clipboard) return;
  void navigator.clipboard.writeText(trimTrailingMessageBlankLines(message.content)).catch(() => undefined);
};

const copyRequestId = (message: ChannelMessageView) => {
  if (!navigator.clipboard) return;
  void navigator.clipboard.writeText(message.id).catch(() => undefined);
};


/**
 * A finished call in the chat (the notes it posted for the agent), as one quiet line: what the call produced and how
 * long it ran. It opens to what was said.
 */
function LiveCallRecord({
  lines,
  length,
  messageId,
  spaced,
}: {
  lines: { who: string; text: string }[];
  length: string | null;
  messageId: string;
  spaced: boolean;
}) {
  const [open, setOpen] = useState(false);
  const title = liveCallRecordTitle(lines);
  return (
    <div
      className={`live-call-record flex flex-col items-center px-5 pb-3 pt-2 text-[12px] leading-5 text-muted-foreground${spaced ? " mt-3" : ""}`}
      data-channel-event="live-call"
      data-message-id={messageId}
      data-open={open}
    >
      <ButtonPrimitive
        aria-expanded={open}
        aria-label={`Call: ${title}${length ? `, ${length}` : ""}. ${open ? "Hide" : "Show"} what was said`}
        className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 outline-none transition-colors hover:bg-[#f1f1f1] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-[#252525]"
        onClick={() => setOpen(!open)}
        title={title}
        type="button"
      >
        <AudioLines className="size-3 shrink-0" strokeWidth={2} />
        <span className="max-w-[360px] truncate" data-live-call-title="">
          {title}
        </span>
        {length ? (
          <>
            <span aria-hidden>·</span>
            <span className="shrink-0 tabular-nums">{length}</span>
          </>
        ) : null}
      </ButtonPrimitive>
      <LiveExpander className="w-full max-w-[420px]" open={open}>
        <div className="pt-1.5">
          <div
            className="overflow-hidden rounded-[20px] border-[0.5px] border-border bg-[var(--conversation-surface)] text-left"
            data-live-call-transcript=""
          >
            <LiveCaptions botName="Bot" lines={lines} />
          </div>
        </div>
      </LiveExpander>
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  message,
  channel,
  senderBot,
  senderName,
  groupPosition,
  separatedFromPrevious,
  replyPreview,
  canInteract,
  onReply,
  onReact,
  onOpenThread,
  onOpenRoutine,
  onOpenBotChat,
  onOpenBotProfile,
  threadReplyCount,
  animateEntrance,
  entranceKey,
  onConsumeEntrance,
  pending,
  delivery,
  sendingSinceMs,
  onCancelSend,
  onDeleteSend,
  onResendSend,
}: {
  message: ChannelMessageView;
  channel: ChannelView;
  senderBot?: BotView;
  senderName?: string;
  groupPosition: MessageGroupPosition;
  separatedFromPrevious: boolean;
  replyPreview?: { content: string; senderLabel: string } | null;
  canInteract: boolean;
  onReply: (message: ChannelMessageView) => void;
  onReact: (message: ChannelMessageView, emoji: string) => void;
  onOpenThread: (message: ChannelMessageView) => void;
  onOpenRoutine?: (routineId: string, trigger: HTMLElement, connectWebhook?: boolean) => void;
  onOpenBotChat?: (botId: string) => void;
  onOpenBotProfile?: (botId: string) => void;
  threadReplyCount: number;
  animateEntrance: boolean;
  entranceKey: string;
  onConsumeEntrance: (key: string) => void;
  pending: boolean;
  delivery: DurableSendRecord | null;
  sendingSinceMs: number | null;
  onCancelSend: (nonce: string) => Promise<void>;
  onDeleteSend: (nonce: string) => Promise<void>;
  onResendSend: (nonce: string) => Promise<void>;
}) {
  const [entranceActive, setEntranceActive] = useState(animateEntrance);
  const [copySelection, setCopySelection] = useState<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (entranceActive) onConsumeEntrance(entranceKey);
  }, [entranceActive, entranceKey, onConsumeEntrance]);
  const channelEvent = channelNameChangedEventFor(message);
  const routineEvent = routineChangedEventFor(message);
  const interruptedEvent = turnInterruptedEventFor(message);
  const from =
    message.sender === "user" ? "user" : message.sender === "system" ? "system" : "assistant";
  const hasAgentGutter = message.sender === "agent" && channel.kind !== "bot_dm";
  const showAgentAvatar =
    hasAgentGutter && (groupPosition === "single" || groupPosition === "last");
  const a2aProjection = channel.kind === "bot_dm" ? a2aProjectionFor(message) : null;
  const userReactionSet = ownReactionEmojiSet(message);
  const display = messageDisplayProjection(message);
  const isWidget = messageMetadata(message).type === "widget";
  const isDraftCard = messageMetadata(message).type === "external-draft" || messageMetadata(message).type === "imessage-send";
  const { attachments, stagedAttachments, displayContent, files: fileAttachments } = display;
  const stagedImageAttachments = stagedAttachments.filter(
    (attachment) => attachment.kind === "image" && attachment.previewUri
  );
  const stagedFileAttachments = stagedAttachments.filter(
    (attachment) => attachment.kind !== "image" || !attachment.previewUri
  );
  const images = [
    ...messageImages(message),
    ...stagedImageAttachments.map((attachment) => ({
      url: attachment.previewUri as string,
      fileName: attachment.fileName,
      alt: attachment.alt ?? attachment.fileName,
      ...(attachment.width && attachment.height
        ? { width: attachment.width, height: attachment.height }
        : {}),
    })),
  ];
  const hasAttachmentStack =
    images.length > 0 ||
    fileAttachments.length > 0 ||
    stagedFileAttachments.length > 0 ||
    display.voiceNote !== null;
  // Beside attachments, hover actions belong next to the caption bubble, not the wider stack.
  const actionsBesideCaption = !display.richMessage && hasAttachmentStack && Boolean(displayContent);
  const reactionPills = messageReactionPills(message);
  const previousReactionKeys = useRef<ReadonlySet<string> | null>(null);
  const newReactionKeys = new Set(
    previousReactionKeys.current
      ? reactionPills
          .filter(({ emoji }) => !previousReactionKeys.current?.has(emoji))
          .map(({ emoji }) => emoji)
      : []
  );
  useEffect(() => {
    previousReactionKeys.current = new Set(reactionPills.map(({ emoji }) => emoji));
  }, [reactionPills]);
  if (channelEvent) {
    return (
      <div
        className={`flex justify-center px-5 pb-3 pt-2 text-xs leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="name-changed"
        data-message-id={message.id}
      >
        Renamed to {channelEvent.to}
      </div>
    );
  }
  const liveCallLines = message.sender === "user" ? parseLiveCallNotes(message.content) : null;
  if (liveCallLines) {
    return (
      <LiveCallRecord
        length={liveCallNotesLength(message.content)}
        lines={liveCallLines}
        messageId={message.id}
        spaced={separatedFromPrevious}
      />
    );
  }
  if (interruptedEvent) {
    return (
      <div
        className={`flex justify-center px-5 pb-3 pt-2 text-center text-xs leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="turn-interrupted"
        data-message-id={message.id}
      >
        {message.content}
      </div>
    );
  }
  if (routineEvent) {
    return (
      <div
        className={`flex min-h-8 flex-wrap items-center justify-center gap-1 px-5 pb-3 pt-2 text-[12px] leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="automation-changed"
        data-message-id={message.id}
      >
        <span>{routineChangedActionLabel(routineEvent.action)}</span>
        <ButtonPrimitive
          aria-label={`Open routine ${routineEvent.automationName}`}
          className="inline-flex h-6 min-w-0 items-center gap-1 rounded-full px-1.5 outline-none transition-colors hover:bg-[#f1f1f1] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-[#252525]"
          data-routine-event-link=""
          onClick={(event) => onOpenRoutine?.(routineEvent.automationId, event.currentTarget)}
          title={routineEvent.automationName}
          type="button"
        >
          <Clock3 className="size-3 shrink-0" strokeWidth={1.7} />
          <span className="max-w-[240px] truncate">{routineEvent.automationName}</span>
        </ButtonPrimitive>
        {routineEvent.webhook && (routineEvent.action === "created" || routineEvent.action === "updated") && (
          <RoutineWebhook compact id={routineEvent.automationId}
            onConnect={(trigger) => onOpenRoutine?.(routineEvent.automationId, trigger, true)} />
        )}
      </div>
    );
  }
  const actions = (
    <MessageActions
      data-message-actions=""
      className={`pointer-events-none absolute z-[1] px-0 opacity-0 group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 ${
        from === "user" ? "right-full mr-1.5 flex-row-reverse" : "left-full ml-1.5"
      } ${hasAttachmentStack && !actionsBesideCaption ? "bottom-0" : "top-1/2 -translate-y-1/2"}`}
    >
      <EmojiPicker
        compactFirst
        onSelect={(emoji) => onReact(message, emoji)}
        selectedEmojis={userReactionSet}
      >
        <ButtonPrimitive
          aria-label="React to message"
          className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-[120ms] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
          disabled={!canInteract}
          type="button"
        >
          <Smile className="size-[15px]" />
        </ButtonPrimitive>
      </EmojiPicker>
      <MessageAction
        className="size-6 shrink-0 rounded-full transition-colors duration-[120ms]"
        disabled={!canInteract}
        onClick={() => onReply(message)}
        tooltip="Reply"
      >
        <Reply className="size-[15px]" />
      </MessageAction>
      {channel.kind !== "group" && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ButtonPrimitive
            aria-label="More message actions"
            className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-[120ms] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            type="button"
          >
            <Ellipsis className="size-[15px]" />
          </ButtonPrimitive>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align={from === "user" ? "end" : "start"}
          className="w-[156px] min-w-0"
        >
          <DropdownMenuItem className="h-8 text-[13px]" onSelect={() => copyMessage(message)}>
            <Copy className="size-3.5" /> Copy message
          </DropdownMenuItem>
          <DropdownMenuItem className="h-8 text-[13px]" onSelect={() => copyRequestId(message)}>
            <Copy className="size-3.5" /> Copy request ID
          </DropdownMenuItem>
          {attachments.length > 1 && (
            <DropdownMenuItem
              className="h-8 text-[13px]"
              onSelect={() => void downloadAttachments(attachments)}
            >
              <Download className="size-3.5" /> Download all
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>}
    </MessageActions>
  );
  return (
    <ContextMenu onOpenChange={(open) => { if (!open) setCopySelection(null); }}>
      <ContextMenuTrigger asChild>
        <Message
          className={`group/message${separatedFromPrevious && !hasAgentGutter ? " mt-3" : ""}`}
          data-group-author={hasAgentGutter || undefined}
          data-enter={entranceActive ? "new" : undefined}
          data-message-address={channelMessageAddress(message)}
          data-message-id={message.id}
          data-failed={delivery?.phase === "failed" || undefined}
          data-pending={pending || undefined}
          aria-busy={pending || undefined}
          from={from}
          onContextMenu={(event) => {
            const action = messageSelectionCopyAction(event);
            setCopySelection(() => action);
          }}
          onAnimationEnd={(event) => {
            if (
              event.animationName === "message-row-enter" ||
              event.animationName === "message-row-enter-outgoing" ||
              event.animationName === "message-row-enter-reduced"
            ) {
              setEntranceActive(false);
            }
          }}
        >
          {a2aProjection && (
            <div className="flex items-center gap-1.5 px-1 pt-2 text-xs font-medium text-muted-foreground">
              <MessageCircle className="size-3.5" />
              <span>
                {a2aProjection.direction === "incoming" ? "Message from" : "Messaged"}{" "}
                {a2aProjection.peerName ?? (senderBot?.name || "another agent")}
              </span>
            </div>
          )}
          {message.sender === "agent" &&
            channel.kind !== "bot_dm" &&
            groupPosition !== "middle" &&
            groupPosition !== "last" && (
              <TranscriptSenderName bot={senderBot} name={senderName ?? senderBot?.name ?? "Bot"} onOpenChat={onOpenBotChat} />
            )}
          {replyPreview && (
            <div
              className={`flex max-w-[min(80%,560px,calc(100%-82px))] items-center gap-1.5 px-2 pb-0.5 text-xs text-muted-foreground ${
                from === "user" ? "self-end" : hasAgentGutter ? "ml-[30px] self-start" : "self-start"
              }`}
            >
              <Reply className="size-3 shrink-0" />
              <span className="shrink-0 font-medium">{replyPreview.senderLabel}</span>
              <span className="truncate">{replyPreview.content}</span>
            </div>
          )}
          <div
            className={`group-message-body flex w-full max-w-full gap-2 ${
              hasAttachmentStack ? "items-end" : "items-center"
            } ${from === "user" ? "justify-end" : "justify-start"}`}
          >
            {hasAgentGutter && (
              <div
                className="flex w-[22px] shrink-0 self-stretch items-end justify-center"
                data-message-agent-gutter=""
              >
                {showAgentAvatar && <TranscriptSenderAvatar bot={senderBot} name={senderName ?? senderBot?.name ?? "Bot"} onOpenChat={onOpenBotChat} onOpenProfile={onOpenBotProfile} />}
              </div>
            )}
            <div className={`flex min-w-0 flex-1 ${from === "user" ? "justify-end" : "justify-start"}`}>
              <div data-role={from} data-group-position={groupPosition} className={cn(
                "message-with-actions relative min-w-0",
                display.richMessage ? "w-full" : "w-fit",
                (message.metadata as { type?: string } | null)?.type === "presentation"
                  ? "max-w-[min(100%,780px,calc(100%-82px))]"
                  : isDraftCard
                  ? "max-w-[min(100%,560px,calc(100%-82px))]"
                  : display.richMessage && !isWidget
                  ? "max-w-[min(88%,520px,calc(100%-82px))]"
                  : from === "user"
                  ? "max-w-[min(80%,560px,calc(100%-82px))]"
                  : "max-w-[min(100%,560px,calc(100%-82px))]"
              )}>
                {display.richMessage ? (
                  (message.metadata as { type?: string } | null)?.type === "presentation" ? (
                    <MessageContent from={from} className="presentation-chat-bubble w-full">
                      <RichMessage bot={senderBot} message={message} />
                    </MessageContent>
                  ) : <RichMessage bot={senderBot} message={message} />
                ) : hasAttachmentStack ? (
                  <div
                    className={`flex max-w-full flex-col gap-1.5 ${
                      from === "user" ? "items-end" : "items-start"
                    }`}
                    data-message-bubble-id={message.id}
                  >
                    <MessageImageGallery images={images} />
                    {fileAttachments.length > 0 && (
                      <MessageRendererBoundary content={`Attachment previews unavailable.\n${fileAttachments.map((file) => file.fileName).join("\n")}`}>
                      <Suspense fallback={<div data-chat-layout-pending className="h-[61px] w-[246px] max-w-full" />}>
                        <MessageFileAttachments attachments={fileAttachments} />
                      </Suspense>
                      </MessageRendererBoundary>
                    )}
                    {stagedFileAttachments.map((attachment) => (
                      <article
                        className="flex h-[52px] w-[246px] max-w-full items-center gap-2 rounded-[12px] border border-black/10 bg-background px-3 dark:border-white/15"
                        data-staged-attachment=""
                        key={attachment.stagingId}
                      >
                        <File className="size-[17px] shrink-0 text-foreground-secondary" />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                          {attachment.fileName}
                        </span>
                      </article>
                    ))}
                    {display.voiceNote && <VoiceNotePill durationMs={display.voiceNote.durationMs} />}
                    {displayContent && (
                      <div className="message-caption relative max-w-full">
                        <MessageContent
                          className="max-w-full"
                          data-group-position={groupPosition}
                          from={from}
                        >
                          <MessageResponse>
                            {from === "user" ? withoutCallerWords(displayContent) : displayContent}
                          </MessageResponse>
                        </MessageContent>
                        {actions}
                      </div>
                    )}
                  </div>
                ) : (
                  <MessageContent
                    data-group-position={groupPosition}
                    data-message-bubble-id={message.id}
                    from={from}
                  >
                    <MessageResponse>{from === "user" ? withoutCallerWords(message.content) : message.content}</MessageResponse>
                  </MessageContent>
                )}
                {!actionsBesideCaption && actions}
              </div>
            </div>
          </div>
          {(reactionPills.length > 0 || userReactionSet.size > 0) && (
            <div
              className={`relative -mt-2 flex flex-row flex-wrap gap-1 ${
                from === "user" ? "ml-auto mr-2.5 self-end justify-end" : hasAgentGutter ? "ml-[40px] self-start" : "ml-2.5 self-start"
              }`}
            >
              {reactionPills.map(({ emoji, count }) => {
                const selected = userReactionSet.has(emoji);
                return (
                  <ButtonPrimitive
                    aria-label={`${selected ? "Remove" : "Add"} ${emoji} reaction`}
                    aria-pressed={selected}
                    className={`inline-flex h-[22px] origin-center items-center gap-[3px] rounded-full border-0 py-0 pl-[7px] pr-2 text-xs leading-4 tabular-nums text-[#666] shadow-[0_0_0_2px_#fcfcfc] transition-[transform,background-color] duration-[120ms] active:scale-95 disabled:cursor-default dark:text-[rgba(240,240,240,0.74)] dark:shadow-[0_0_0_2px_#070707] ${
                      newReactionKeys.has(emoji) ? "reaction-pill-enter" : ""
                    } ${
                      selected
                        ? "bg-[#e5f0ff] hover:bg-[#d9eaff] dark:bg-[#1a2e55] dark:hover:bg-[#1e3b69]"
                        : "bg-[#f3f3f3] hover:bg-[#ececec] dark:bg-[#202020] dark:hover:bg-[#292929]"
                    }`}
                    disabled={!canInteract}
                    key={emoji}
                    onClick={() => onReact(message, emoji)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="reaction-emoji text-[14px] leading-none text-foreground"
                    >
                      {emoji}
                    </span>
                    {count > 1 && <span>{count}</span>}
                  </ButtonPrimitive>
                );
              })}
            </div>
          )}
          {threadReplyCount > 0 && (
            <ButtonPrimitive
              className={`mt-0.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground ${
                from === "user" ? "self-end" : hasAgentGutter ? "ml-[30px] self-start" : "self-start"
              }`}
              data-thread-summary-id={message.id}
              onClick={() => onOpenThread(message)}
              type="button"
            >
              <MessageCircle className="size-3.5" />
              {threadReplyCount} {threadReplyCount === 1 ? "reply" : "replies"}
            </ButtonPrimitive>
          )}
          {from === "user" && <DeliveryFooter
            delivery={delivery}
            sendingSinceMs={sendingSinceMs}
            onCancel={onCancelSend}
            onDelete={onDeleteSend}
            onResend={onResendSend}
          />}
        </Message>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-[246px]">
        {canInteract && (
          <>
            <div className="flex items-center gap-0.5 px-1 py-0.5">
              {QUICK_REACTIONS.map((emoji) => (
                <ButtonPrimitive
                  aria-label={`React with ${emoji}`}
                  className={`flex size-[30px] items-center justify-center rounded-lg text-[20px] hover:bg-accent ${
                    userReactionSet.has(emoji) ? "bg-accent ring-1 ring-input" : ""
                  }`}
                  key={emoji}
                  onClick={() => {
                    onReact(message, emoji);
                  }}
                  type="button"
                >
                  {emoji}
                </ButtonPrimitive>
              ))}
              <ContextMenuSub>
                <ContextMenuSubTrigger
                  aria-label="Open emoji picker"
                  className="size-[30px] justify-center gap-0 p-0"
                >
                  <MoreEmojiIcon />
                </ContextMenuSubTrigger>
                <ContextMenuSubContent className="w-[296px] p-0">
                  <EmojiPanel
                    onSelect={(emoji) => {
                      onReact(message, emoji);
                    }}
                    selectedEmojis={userReactionSet}
                  />
                </ContextMenuSubContent>
              </ContextMenuSub>
            </div>
            <ContextMenuSeparator className="my-0.5" />
            <ContextMenuItem onSelect={() => onReply(message)}>
              <Reply className="size-4" /> Reply
            </ContextMenuItem>
          </>
        )}
        {copySelection && (
          <ContextMenuItem onSelect={copySelection}>
            <Copy className="size-4" /> Copy selection
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => copyMessage(message)}>
          <Copy className="size-4" /> Copy message
        </ContextMenuItem>
        {from === "user" && (
          <ContextMenuItem onSelect={() => copyRequestId(message)}>
            <Copy className="size-4" /> Copy request ID
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});


/** A Bot arriving in the activity row gathers itself out of specks before it gets to work. */
const SPAWN_MS = 2_000;
/** When each run's row first appeared, so a row scrolled away and back does not arrive twice. */
const entrances = new Map<string, number>();
function useEntrance(mounted: boolean, key?: string): boolean {
  const [enteredAt, setEnteredAt] = useState<number | null>(null);
  const [, refresh] = useState(0);
  if (mounted && enteredAt === null) {
    const at = (key ? entrances.get(key) : undefined) ?? performance.now();
    if (key) {
      entrances.set(key, at);
      if (entrances.size > 64) entrances.delete(entrances.keys().next().value!);
    }
    setEnteredAt(at);
  }
  // A run that takes over a row already on screen has arrived too.
  if (mounted && enteredAt !== null && key && !entrances.has(key)) entrances.set(key, enteredAt);
  if (!mounted && enteredAt !== null) setEnteredAt(null);
  useEffect(() => {
    if (enteredAt === null) return;
    const timer = window.setTimeout(
      () => refresh((value) => value + 1),
      // A little late, so the render it causes is always past the entrance.
      Math.max(0, enteredAt + SPAWN_MS - performance.now()) + 16
    );
    return () => window.clearTimeout(timer);
  }, [enteredAt]);
  return enteredAt !== null && performance.now() - enteredAt < SPAWN_MS;
}

const BotThinkingSlot = memo(function BotThinkingSlot({
  bot,
  phase,
  activity = "Thinking",
  avatarMode = "thinking",
  group = false,
  groupActivity,
  groupStart = false,
  persistent = false,
  entranceKey,
}: {
  bot?: BotView;
  phase: ThinkingPhase;
  activity?: string;
  avatarMode?: BotAvatarMode;
  group?: boolean;
  groupActivity?: GroupActivity;
  groupStart?: boolean;
  persistent?: boolean;
  entranceKey?: string;
}) {
  const name = bot?.name ?? "Bot";
  const mounted = phase !== "hidden";
  const entering = useEntrance(mounted, entranceKey);
  return (
    <div
      aria-hidden={!mounted}
      className={cn("flex h-9 shrink-0 items-center", groupStart && "mt-3")}
      data-active={phase === "visible" || undefined}
      data-bot-thinking-slot=""
      data-phase={phase}
      data-timeline-entry="thinking"
    >
      {mounted ? (
        <div
          aria-label={group ? activity : `${name}: ${activity}`}
          aria-hidden={phase === "exiting" || undefined}
          className={cn(
            "bot-thinking-content flex min-w-0 items-center gap-2",
            group && "group-activity-content"
          )}
          data-avatar-gaze-scope=""
          data-bot-thinking=""
          data-persistent={persistent || undefined}
          data-exiting={phase === "exiting" || undefined}
          role="status"
        >
          {groupActivity ? (
            <GroupActivityContent activity={groupActivity} />
          ) : (
            <>
              <BotAvatar bot={bot} gaze="emphasis" size="sm" mode={entering ? "spawning" : avatarMode} />
              <ThinkingCaption text={activity} group={group} />
            </>
          )}
        </div>
      ) : null}
    </div>
  );
});

const A2AActivityRow = memo(function A2AActivityRow({
  count,
  direction,
  id,
  onOpen,
  peer,
  peerName,
}: {
  count: number;
  direction: "incoming" | "outgoing";
  id: string;
  onOpen?: (trigger: HTMLButtonElement) => void;
  peer?: BotView;
  peerName: string;
}) {
  const name = peer?.name ?? peerName;
  const label = direction === "incoming"
    ? count === 1 ? "Message from" : `${count} messages from`
    : count === 1 ? "Messaged" : `Sent ${count} messages to`;
  const peerContent = (
    <>
      <BotAvatar bot={peer} className="shrink-0" size="activity" />
      <span className="truncate">{name}</span>
    </>
  );
  return (
    <div
      className="mx-auto mt-2 flex min-w-0 max-w-full items-center gap-1 px-2 text-xs text-muted-foreground"
      data-a2a-activity=""
    >
      <span className="shrink-0 leading-5">{label}</span>
      {onOpen ? (
        <ButtonPrimitive
          aria-label={`Open A2A exchange with ${name}`}
          className="inline-flex h-6 min-w-0 max-w-[min(320px,55vw)] items-center gap-1 rounded-full bg-transparent pl-1 pr-2 leading-5 text-inherit transition-colors hover:bg-[#efefef] focus-visible:bg-[#efefef] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 dark:hover:bg-[#1b1b1b] dark:focus-visible:bg-[#1b1b1b]"
          data-a2a-peer-pill=""
          id={id}
          onClick={(event) => onOpen(event.currentTarget)}
          type="button"
        >
          {peerContent}
        </ButtonPrimitive>
      ) : (
        <span
          className="inline-flex h-6 min-w-0 max-w-[min(320px,55vw)] items-center gap-1 rounded-full bg-transparent pl-1 pr-2 leading-5"
          data-a2a-peer-pill=""
        >
          {peerContent}
        </span>
      )}
    </div>
  );
});

export const ChatPane = memo(function ChatPane({
  composerFocusRequest,
  incomingDraft,
  onDraftApplied,
  active = true,
  agentNameById,
  channel,
  capabilities,
  selectedBot,
  messages: loadedMessages,
  runs,
  subagents,
  itemsByRun,
  botById,
  activeRun,
  runtime,
  liveCallAvailable = false,
  mutate,
  threadContextMessageIds,
  searchContextMessageIds,
  threadContextTruncated = false,
  focusMessage,
  historyGeneration = 0,
  initialHistoryPending = false,
  transcriptBehind = false,
  historyMode = "latest",
  hasOlder,
  hasNewer,
  hasNewerGap = false,
  loadingOlder,
  loadingNewer,
  onLoadOlder,
  onLoadNewer,
  onReactMessage,
  onScrollToNewest,
  onViewportAtBottomChange,
  onViewportMessagesChange,
  onCloseViewOnly,
  onOpenA2A,
  onOpenRoutine,
  onOpenBotChat,
  onOpenBotProfile,
}: ChatPaneProps) {
  const now = useDayClock(active);
  // Until the first history page arrives the loading orb covers the transcript.
  // Rows measured then (a bootstrap preview) would keep stale heights and jump
  // the transcript once the real page renders around them.
  const messages = initialHistoryPending ? EMPTY_PANE_MESSAGES : loadedMessages;
  // Keep the arrival boundary for this visit even after the read receipt is
  // acknowledged. Warm, inactive panes capture a fresh boundary on re-entry.
  const unreadVisit = useRef<{ channelId: string; active: boolean; through: string | null }>({
    channelId: channel.id,
    active: false,
    through: null,
  });
  if (unreadVisit.current.channelId !== channel.id || (active && !unreadVisit.current.active)) {
    unreadVisit.current = {
      channelId: channel.id,
      active,
      through: (channel.unreadCount ?? 0) > 0 ? channel.notificationState?.lastReadSequence ?? null : null,
    };
  } else unreadVisit.current.active = active;
  const [replyTarget, setReplyTarget] = useState<{
    channelId: string;
    message: ChannelMessageView;
  } | null>(null);
  const [pendingAttachmentCount, setPendingAttachmentCount] = useState(0);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const fileDropTargetRef = useRef<HTMLDivElement>(null);
  const [sendController] = useState(desktopDurableSendController);
  const readSends = useMemo(
    () => channelSendSnapshot(sendController.getSnapshot, channel.id),
    [channel.id, sendController]
  );
  const readRecoveries = useMemo(
    () => channelSendSnapshot(sendController.getRecoverySnapshot, channel.id),
    [channel.id, sendController]
  );
  const channelSends = useSyncExternalStore(sendController.subscribe, readSends, readSends);
  const channelRecoveries = useSyncExternalStore(sendController.subscribe, readRecoveries, readRecoveries);
  const [composerRecovery, setComposerRecovery] = useState<{
    id: string;
    payload: DurableSendPayload;
    message?: string;
    durable?: boolean;
  } | null>(null);
  const [threadState, setThreadState] = useState<{
    open: boolean;
    pin: ThreadTrayPin;
  } | null>(null);
  const threadCloseTimer = useRef<number | null>(null);
  // Virtualization and chat switches remount rows. An arrival belongs to the
  // stable delivery key, rather than to each mounted instance of that row.
  const consumedEntrances = useRef(new Set<string>());
  const consumeEntrance = useCallback((key: string) => {
    consumedEntrances.current.add(key);
  }, []);
  // What the reader was looking at as of the last commit, or null when they
  // were not watching this chat's live edge: another chat was open, the first
  // history page had not landed, the transcript showed older history, or the
  // chat was opened before a reply it already had was read into it.
  const watchedTranscript = useRef<WatchedTranscript | null>(null);
  const watching = active && !initialHistoryPending && historyMode === "latest";
  const enteringMessageIds = useMemo(
    () =>
      arrivedMessageIds(
        messages,
        channel.id,
        // Nobody sees an arrival in a hidden window. It lands without an entrance.
        watching && isWindowVisible() ? watchedTranscript.current : null
      ),
    [channel.id, messages, watching]
  );
  useEffect(() => {
    watchedTranscript.current = nextWatchedTranscript({
      watching,
      behind: transcriptBehind,
      previous: watchedTranscript.current,
      channelId: channel.id,
      messages,
    });
  }, [channel.id, messages, transcriptBehind, watching]);
  useEffect(() => {
    void sendController.reconcile(messages);
  }, [messages, sendController]);
  const outgoingKeyAliases = useRef(new Map<string, string>());
  const outgoingMessages = useMemo(
    () =>
      projectOutgoingMessages(messages, channelSends).map((entry) => ({
        ...entry,
        // A safe retry gets a new backend nonce but keeps the original bubble.
        // Remember the accepted nonce too, so retiring the journal cannot remount it.
        renderKey: retainOutgoingMessageKey(entry, outgoingKeyAliases.current),
        animateEntrance: entry.delivery !== null || enteringMessageIds.has(entry.message.id),
      })),
    [channelSends, enteringMessageIds, messages]
  );
  // Use the delivery projection's nonce matching, including retries. A user
  // message from another device has no local delivery and still counts.
  const localEchoIds = useMemo(() => {
    const ids = new Set<string>();
    if (channelSends.length) {
      for (const { delivery, message } of outgoingMessages) {
        if (delivery) ids.add(message.id);
      }
    }
    return ids;
  }, [channelSends, outgoingMessages]);
  const questionMessages = useMemo(() => projectQuestionLifecycle(outgoingMessages
    .filter((entry) => entry.delivery?.phase !== "failed" || entry.delivery.failure?.uncertain)
    .map((entry) => entry.message)), [outgoingMessages]);
  const questionMetadata = useMemo(() => new Map(questionMessages.map((message) =>
    [message.id, message.metadata] as const)), [questionMessages]);
  const visibleMessages = useMemo(() => outgoingMessages.map((entry) => ({ ...entry,
    message: questionMetadata.has(entry.message.id)
      ? { ...entry.message, metadata: questionMetadata.get(entry.message.id)! } : entry.message,
  })), [outgoingMessages, questionMetadata]);
  const messagesById = useMemo(
    () => new Map(visibleMessages.map(({ message }) => [message.id, message] as const)),
    [visibleMessages]
  );
  useEffect(() => {
    setReplyTarget((current) => {
      if (!current || current.channelId !== channel.id) return current;
      const authoritative = messagesById.get(current.message.id);
      return authoritative && authoritative !== current.message
        ? { ...current, message: authoritative }
        : current;
    });
  }, [channel.id, messagesById]);
  useEffect(() => {
    if (composerRecovery) return;
    const recovery = channelRecoveries.find((record) => record.payload.isFork !== true);
    if (!recovery) return;
    if (recovery.payload.replyToMessageId && messagesById.has(recovery.payload.replyToMessageId)) {
      setReplyTarget({
        channelId: channel.id,
        message: messagesById.get(recovery.payload.replyToMessageId) as ChannelMessageView,
      });
    }
    setComposerRecovery({ id: recovery.nonce, payload: recovery.payload, message: recovery.failure?.message, durable: true });
  }, [channel.id, channelRecoveries, composerRecovery, messagesById]);
  const threads = useMemo(
    () => deriveThreads(visibleMessages.map(({ message }) => message)),
    [visibleMessages]
  );
  const focusedThreadRootId = useMemo(() => {
    if (!focusMessage) return null;
    const target = messagesById.get(focusMessage.messageId);
    if (!target || !isBranchedMessage(target)) return null;
    for (const [rootId, thread] of threads) {
      if (thread.replies.some((reply) => reply.id === target.id)) return rootId;
    }
    return null;
  }, [focusMessage, messagesById, threads]);
  const openedThreadFocus = useRef<{ messageId: string; nonce: number } | null>(null);
  useLayoutEffect(() => {
    const nonce = focusMessage?.nonce;
    // Open once per focus request (search result or alert click): a thread the
    // user closed must stay closed when later messages arrive.
    if (!focusedThreadRootId || nonce === undefined || !focusMessage) return;
    if (openedThreadFocus.current?.nonce === nonce &&
      openedThreadFocus.current.messageId === focusMessage.messageId) return;
    if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    const root = messagesById.get(focusedThreadRootId);
    if (!root) return;
    openedThreadFocus.current = { messageId: focusMessage.messageId, nonce };
    setThreadState({
      open: true,
      pin: mergeThreadTrayPin({
        replies: threads.get(focusedThreadRootId)?.replies ?? [],
        focusMessageId: focusMessage?.messageId,
        root,
        truncated: threadContextTruncated,
      }),
    });
  }, [focusMessage?.messageId, focusMessage?.nonce, focusedThreadRootId, messagesById, threadContextTruncated, threads]);

  useEffect(() => {
    setThreadState((current) => {
      if (!current) return current;
      const rootId = current.pin.root.id;
      const root = messagesById.get(rootId);
      const liveThread = threads.get(rootId);
      if (!root && !liveThread) return current;
      return {
        ...current,
        pin: mergeThreadTrayPin({
          previous: current.pin,
          focusMessageId: focusedThreadRootId === rootId ? focusMessage?.messageId : null,
          replies: liveThread?.replies ?? [],
          root: root ?? current.pin.root,
          truncated: threadContextTruncated,
        }),
      };
    });
  }, [focusMessage?.messageId, focusedThreadRootId, messagesById, threadContextTruncated, threads]);
  const mainMessageRecords = useMemo(
    () =>
      visibleMessages.filter(({ message }) => {
        if (isBranchedMessage(message)) {
          return message.id === focusMessage?.messageId && !focusedThreadRootId;
        }
        return !threadContextMessageIds?.has(message.id) || threads.has(message.id);
      }),
    [
      focusMessage?.messageId,
      focusedThreadRootId,
      threadContextMessageIds,
      threads,
      visibleMessages,
    ]
  );
  const mainMessages = useMemo(
    () => mainMessageRecords.map(({ message }) => message),
    [mainMessageRecords]
  );
  const sendProgress = useMemo(
    () =>
      sendProgressOwner(mainMessageRecords.flatMap(({ delivery }) => (delivery ? [delivery] : []))),
    [mainMessageRecords]
  );
  const visibleContextMessageIds = useMemo(() => {
    const ids = new Set(searchContextMessageIds ?? []);
    for (const message of mainMessages) {
      if (threadContextMessageIds?.has(message.id)) ids.add(message.id);
    }
    return ids;
  }, [mainMessages, searchContextMessageIds, threadContextMessageIds]);
  const mainMessageIndexById = useMemo(
    () => new Map(mainMessages.map((message, index) => [message.id, index] as const)),
    [mainMessages]
  );
  const timeline = useMemo(() => {
    const ordered: MessageTimelineEntry[] = mainMessageRecords
      .map(
        ({ animateEntrance, delivery, message, pending, renderKey }): MessageTimelineEntry => ({
          type: "message" as const,
          id: renderKey,
          createdAt: message.createdAt,
          message,
          animateEntrance,
          pending,
          delivery,
        })
      );
    const collapsed =
      channel.kind === "bot_dm" ? collapseA2ATimeline(ordered, (entry) => entry.message) : ordered;
    const messageTimeline = addContextGaps(collapsed, (entry) =>
      entry.type === "message"
        ? visibleContextMessageIds.has(entry.message.id)
        : entry.entries.some((candidate) => visibleContextMessageIds.has(candidate.message.id))
    );
    return messageTimeline.sort(
      (left, right) =>
        new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
    );
  }, [channel.kind, mainMessageRecords, visibleContextMessageIds]);
  const replyingTo = replyTarget?.channelId === channel.id ? replyTarget.message : null;
  const replyToMessage = useCallback(
    (message: ChannelMessageView) => {
      setReplyTarget({ channelId: channel.id, message });
    },
    [channel.id]
  );
  const openThread = useCallback(
    (message: ChannelMessageView) => {
      if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
      setThreadState({
        open: true,
        pin: mergeThreadTrayPin({
          replies: threads.get(message.id)?.replies ?? [],
          root: message,
          truncated: threadContextTruncated,
        }),
      });
    },
    [threadContextTruncated, threads]
  );
  const closeThread = useCallback(() => {
    setThreadState((current) => (current ? { ...current, open: false } : null));
    if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    threadCloseTimer.current = window.setTimeout(() => setThreadState(null), 300);
  }, []);
  useEffect(
    () => () => {
      if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    },
    []
  );
  const reactToMessage = useCallback(
    (message: ChannelMessageView, emoji: string) => {
      if (!onReactMessage) return;
      void onReactMessage(message.id, emoji).catch(() => undefined);
    },
    [onReactMessage]
  );
  const useBotColors = useSyncExternalStore(subscribeBotMessageColors, readBotMessageColors);
  const pluginMentions = usePluginMentions(selectedBot?.id ?? channel.members[0]?.botId, active);
  const mentionOptions = useMemo<MentionOption[]>(() => {
    const bots =
      channel.kind === "group"
        ? channel.members.flatMap((member) => {
            const bot = botById.get(member.botId);
            return bot ? [bot] : [];
          })
        : [...botById.values()].filter(
            (bot) => bot.status === "active" && bot.id !== selectedBot?.id
          );
    return [
      ...pluginMentions,
      ...(channel.kind === "group" && channel.members.length >= 2
        ? [
            {
              id: "__everyone__",
              label: "everyone",
              handle: "everyone",
            },
          ]
        : []),
      ...bots.map((bot) => ({
        id: bot.id,
        label: bot.name,
        handle: mentionHandleFor(bot.name),
        color: bot.color,
        icon: bot.icon,
        hasAvatar: bot.hasAvatar,
        updatedAt: bot.updatedAt,
      })),
    ];
  }, [botById, channel.kind, channel.members, selectedBot?.id, pluginMentions]);
  const enqueueDurableSend = useCallback(
    (
      content: string,
      attachments: AssetRef[],
      replyToMessageId?: string,
      options?: {
        richText?: string;
        isFork?: boolean;
        stagedAttachments?: DurableSendPayload["stagedAttachments"];
        voiceNote?: DurableSendPayload["voiceNote"];
      }
    ) =>
      sendController.enqueue({
        target: {
          channelId: channel.id,
          conversationId:
            channel.kind === "bot_dm" && selectedBot ? selectedBot.conversationId : null,
        },
        payload: {
          content,
          attachments,
          ...(options?.stagedAttachments?.length
            ? { stagedAttachments: options.stagedAttachments }
            : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(options?.richText ? { richText: options.richText } : {}),
          ...(options?.isFork !== undefined ? { isFork: options.isFork } : {}),
          ...(options?.voiceNote ? { voiceNote: options.voiceNote } : {}),
        },
      }),
    [channel.id, channel.kind, selectedBot, sendController]
  );
  const conversationRef = useRef<StickToBottomContext>(null);
  // Sending always reveals the sent message, from any reading position. In the
  // latest window the glide starts before the optimistic row renders, so that
  // row is animated into view instead of snapped to by bottom-follow.
  const revealSentMessage = useCallback(() => {
    const loadingLatest = Promise.resolve(onScrollToNewest?.());
    const glide = () => {
      const conversation = conversationRef.current;
      if (conversation) void glideConversationToBottom(conversation, { awaitGrowth: 1_000, sending: true });
    };
    if (historyMode === "latest" && !hasNewerGap) {
      glide();
      loadingLatest.catch(() => undefined);
      return;
    }
    loadingLatest
      .then(() => new Promise((resolve) => window.requestAnimationFrame(resolve)))
      .then(glide, () => undefined);
  }, [hasNewerGap, historyMode, onScrollToNewest]);
  const submit = useCallback(
    (
      content: string,
      attachments: AssetRef[],
      options?: {
        richText?: string;
        stagedAttachments?: DurableSendPayload["stagedAttachments"];
        voiceNote?: DurableSendPayload["voiceNote"];
      }
    ) => {
      const sent = enqueueDurableSend(content, attachments, replyingTo?.id, options);
      revealSentMessage();
      return sent;
    },
    [enqueueDurableSend, replyingTo?.id, revealSentMessage]
  );
  const resendDurableSend = useCallback(
    async (nonce: string) => {
      await sendController.resendFailed(nonce);
    },
    [sendController]
  );
  const deleteDurableSend = useCallback(
    async (nonce: string) => {
      await sendController.deleteFailed(nonce);
    },
    [sendController]
  );
  const cancelDurableSend = useCallback(
    async (nonce: string) => {
      const payload = await sendController.cancelQueued(nonce);
      if (!payload) return;
      if (payload.replyToMessageId && messagesById.has(payload.replyToMessageId)) {
        setReplyTarget({
          channelId: channel.id,
          message: messagesById.get(payload.replyToMessageId) as ChannelMessageView,
        });
      }
      setComposerRecovery({ id: `${nonce}:${Date.now()}`, payload });
    },
    [channel.id, messagesById, sendController]
  );
  const botCanQueue = selectedBot && ["provisioning", "active"].includes(selectedBot.status);
  const onboardingInProgress = Boolean(
    selectedBot && ["pending", "queued", "running"].includes(selectedBot.onboardingStatus)
  );
  const canSend =
    channel.kind !== "agent_dm" &&
    (channel.kind === "bot_dm" ? Boolean(botCanQueue) : runtime.inference === "ready");
  const committedGroupRuns = useRef(new Set<string>());
  const groupActivity = useMemo(() => {
    if (channel.kind !== "group") return undefined;
    const activeRuns = runs.filter(
      (run) => run.channelId === channel.id && ["queued", "running"].includes(run.status)
    );
    const retained = new Set<string>();
    for (const run of activeRuns) {
      if (committedGroupRuns.current.has(run.id) || (itemsByRun.get(run.id) ?? []).some(
        (item) => ["tool", "command", "file_change"].includes(item.kind)
      )) retained.add(run.id);
    }
    committedGroupRuns.current = retained;
    return groupChatActivity(activeRuns, botById, itemsByRun, retained);
  }, [botById, channel.id, channel.kind, itemsByRun, runs]);
  const hasBackgroundTask = useMemo(
    () =>
      channel.kind === "bot_dm" &&
      subagents.some(
        (task) =>
          task.parentChannelId === channel.id &&
          task.parentBotId === selectedBot?.id &&
          EXECUTING_ASYNC_TASK_STATUSES.has(task.status)
      ),
    [channel.id, channel.kind, selectedBot?.id, subagents]
  );
  const wantsThinkingIndicator = groupActivity
    ? groupActivity.workers.length + groupActivity.readers.length > 0
    : Boolean((activeRun || hasBackgroundTask) && !(visibleMessages.length === 0 && onboardingInProgress));
  // A run usually starts from a message this transcript has not received yet.
  // Appearing first, the indicator would then be pushed down by that message.
  // Only its appearance waits; an indicator already showing stays put.
  const thinkingShownRef = useRef(false);
  const showThinkingIndicator =
    wantsThinkingIndicator && (!transcriptBehind || thinkingShownRef.current);
  const thinkingPhase = useThinkingPresence(
    showThinkingIndicator,
    channel.kind === "group" ? 160 : THINKING_EXIT_MS
  );
  useEffect(() => {
    thinkingShownRef.current = thinkingPhase !== "hidden";
  }, [thinkingPhase]);
  const thinkingText = useMemo(() => {
    return groupActivity?.text ?? (hasBackgroundTask && !activeRun
      ? "Working in the background"
      : thinkingActivity(activeRun ? itemsByRun.get(activeRun.id) : undefined));
  }, [activeRun, groupActivity, hasBackgroundTask, itemsByRun]);
  const unreadMessageId = firstUnreadMessageId(mainMessages, unreadVisit.current.through);
  const thinkingAvatarMode = useMemo<BotAvatarMode>(
    () =>
      hasBackgroundTask && !activeRun
        ? "working"
        : activityAvatarMode(botActivityKind(activeRun ? itemsByRun.get(activeRun.id) : undefined)),
    [activeRun, hasBackgroundTask, itemsByRun]
  );
  const lastThinkingText = useRef({ channelId: channel.id, text: thinkingText, mode: thinkingAvatarMode });
  if (showThinkingIndicator || lastThinkingText.current.channelId !== channel.id) {
    lastThinkingText.current = { channelId: channel.id, text: thinkingText, mode: thinkingAvatarMode };
  }
  const thinkingMounted = thinkingPhase !== "hidden";
  // Keep the thinking row's space when it exits. Removing that space in a
  // bottom-locked transcript makes the newly arrived reply jump a second time.
  const restingThinkingSpace = !thinkingMounted && timeline.length > 0 && channel.kind !== "agent_dm"
    ? channel.kind === "group" && mainMessages.at(-1)?.sender !== "agent" ? 52 : 40
    : 0;
  const renderedTimeline = useMemo(() => {
    const transcriptTimeline = timeline;
    if (thinkingPhase === "hidden") return transcriptTimeline;
    return [
      ...transcriptTimeline,
      {
        type: "thinking" as const,
        id: "thinking-slot",
        createdAt:
          activeRun?.createdAt ?? transcriptTimeline.at(-1)?.createdAt ?? channel.createdAt,
        phase: thinkingPhase,
        bot: activeRun ? botById.get(activeRun.botId) : selectedBot,
      },
    ];
  }, [activeRun, botById, channel.createdAt, selectedBot, thinkingPhase, timeline]);
  const timelineMessageIds = useCallback((entry: (typeof renderedTimeline)[number]) => {
    if (entry.type === "message") return [entry.message.id];
    if (entry.type === "a2a") return entry.entries.map((candidate) => candidate.message.id);
    return [];
  }, []);
  const focusedRenderedTimelineEntry = useMemo(() => {
    if (!focusMessage || !messagesById.has(focusMessage.messageId)) return null;
    const index = renderedTimeline.findIndex(
      (entry) => entry.type === "message" && entry.message.id === focusMessage.messageId
    );
    return index < 0
      ? null
      : { index, messageId: focusMessage.messageId, nonce: focusMessage.nonce };
  }, [focusMessage, messagesById, renderedTimeline]);
  // Where this conversation's bubbles sat last time, drawn until its transcript first lays out.
  const [remembered] = useState(() => readRememberedBubbles(channel.id));
  const rememberedBubbles = remembered ? <SkeletonBubbles bubbles={remembered} /> : undefined;
  const content = (
    <div
      className={cn(
        "relative flex size-full min-h-0 flex-col bg-background",
        active && channel.kind !== "agent_dm" && !onboardingInProgress &&
          "chat-composer-overlap"
      )}
      data-chat-drop-target=""
      style={botMessageColorStyle(useBotColors, channel.kind === "bot_dm" ? selectedBot?.color : undefined, selectedBot?.hasAvatar)}
      ref={fileDropTargetRef}
    >
      {active && (
        <Conversation contextRef={conversationRef}>
          <ConversationTimestampPeek />
          <ConversationContent
            initialContentPending={initialHistoryPending}
            placeholder={rememberedBubbles}
            warmLayout={conversationLayoutIsWarm(channel.id, historyGeneration)}
            overlayScrollbars
            className="max-w-none gap-1 px-4 pt-11"
            style={{ paddingBottom: `calc(${24 + restingThinkingSpace}px + var(--composer-overlap, 0px))` }}
          >
            {threadContextTruncated && (
              <div
                className="mx-auto mb-2 w-full max-w-[640px] rounded-lg border border-border bg-muted/45 px-3 py-2 text-xs text-muted-foreground"
                role="status"
              >
                Some older thread context is omitted. Open or search an older reply to load its
                local thread window.
              </div>
            )}
            {timeline.length === 0 && onboardingInProgress ? (
              <>
                <div className="flex justify-center pb-3 pt-[26.5px]">
                  <time
                    className="select-none text-xs tabular-nums text-muted-foreground"
                    dateTime={channel.createdAt}
                  >
                    {formatIdleGapTimestamp(channel.createdAt, now)}
                  </time>
                </div>
                <BotThinkingSlot bot={selectedBot} phase="visible" />
              </>
            ) : renderedTimeline.length === 0 ? (
              <span className="sr-only">No messages yet</span>
            ) : (
              <VirtualizedTimeline
                conversationId={channel.id}
                entries={renderedTimeline}
                focus={focusedRenderedTimelineEntry}
                hasOlder={hasOlder}
                hasNewer={hasNewer}
                loadingOlder={loadingOlder}
                loadingNewer={loadingNewer}
                historyGeneration={historyGeneration}
                onLoadOlder={onLoadOlder}
                onLoadNewer={onLoadNewer}
                onViewportMessagesChange={onViewportMessagesChange}
                messageIdsForEntry={timelineMessageIds}
                renderEntry={(entry, index) =>
                  entry.type === "context_gap" ? (
                    <div
                      aria-label="Messages between this search context and the latest view are omitted"
                      className="mx-auto my-2 flex w-full max-w-[640px] items-center gap-3 px-4 text-[11px] text-muted-foreground"
                      role="separator"
                    >
                      <span className="h-px flex-1 bg-border" />
                      <span>
                        Messages between this search context and the latest view are omitted
                      </span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  ) : (
                    <Fragment>
                      {entry.type === "message" && entry.message.id === unreadMessageId && <div className="chat-unread-divider" role="separator" aria-label="New messages" data-unread-divider="">NEW</div>}
                      {entry.type !== "thinking" &&
                        shouldShowIdleGapTimestamp(
                          renderedTimeline[index - 1]?.createdAt,
                          entry.createdAt
                        ) && (
                          <div
                            className={`flex justify-center ${index === 0 ? "pb-3 pt-[26.5px]" : "pb-3.5 pt-5"}`}
                          >
                            <time
                              className="select-none text-xs tabular-nums text-muted-foreground"
                              dateTime={entry.createdAt}
                            >
                              {formatIdleGapTimestamp(entry.createdAt, now)}
                            </time>
                          </div>
                        )}
                      <TimestampedEntry
                        createdAt={entry.type === "thinking" ? undefined : entry.createdAt}
                        from={entry.type === "message" && entry.message.sender === "user" ? "user" : "other"}
                      >
                      {entry.type === "thinking" ? (
                        <BotThinkingSlot bot={entry.bot} phase={entry.phase} activity={lastThinkingText.current.text} avatarMode={lastThinkingText.current.mode} entranceKey={activeRun ? `${channel.id}:${activeRun.id}` : undefined} persistent={hasBackgroundTask && !activeRun} group={channel.kind === "group"} groupStart={channel.kind === "group" && mainMessages.length > 0 && mainMessages.at(-1)?.sender !== "agent"} groupActivity={groupActivity ? { ...groupActivity, text: lastThinkingText.current.text } : undefined} />
                      ) : entry.type === "a2a" ? (
                        <A2AActivityRow
                          count={entry.entries.length}
                          direction={entry.direction}
                          id={`exchange-trigger:${channel.id}:${entry.id}`}
                          onOpen={
                            entry.peerId && onOpenA2A && selectedBot
                              ? (trigger) =>
                                  onOpenA2A(selectedBot.id, entry.peerId as string, trigger)
                              : undefined
                          }
                          peer={entry.peerId ? botById.get(entry.peerId) : undefined}
                          peerName={entry.peerName ?? "another agent"}
                        />
                      ) : (
                        <MessageRow
                          animateEntrance={entry.animateEntrance && !consumedEntrances.current.has(entry.id)}
                          entranceKey={entry.id}
                          onConsumeEntrance={consumeEntrance}
                          canInteract={
                            canSend &&
                            !entry.pending &&
                            entry.delivery?.phase !== "failed" &&
                            entry.message.sender !== "system"
                          }
                          channel={channel}
                          groupPosition={appendThinkingIndicatorToGroup(
                            getMessageGroupPosition(
                              mainMessages,
                              mainMessageIndexById.get(entry.message.id) ?? -1,
                              unreadMessageId
                            ),
                            (() => {
                              const following = renderedTimeline[index + 1];
                              return Boolean(
                                channel.kind === "bot_dm" && thinkingMounted &&
                                  following?.type === "thinking" &&
                                  entry.message.sender === "agent" &&
                                  (!entry.message.senderBotId ||
                                    !following.bot?.id ||
                                    entry.message.senderBotId === following.bot.id)
                              );
                            })()
                          )}
                          message={entry.message}
                          delivery={entry.delivery}
                          sendingSinceMs={
                            entry.delivery?.nonce === sendProgress?.nonce
                              ? sendProgress?.sinceMs ?? null
                              : null
                          }
                          pending={entry.pending}
                          onCancelSend={cancelDurableSend}
                          onDeleteSend={deleteDurableSend}
                          onReact={reactToMessage}
                          onReply={replyToMessage}
                          onResendSend={resendDurableSend}
                          onOpenThread={openThread}
                          onOpenRoutine={onOpenRoutine}
                          onOpenBotChat={onOpenBotChat}
                          onOpenBotProfile={onOpenBotProfile}
                          replyPreview={(() => {
                            const preview = replyTargetFor(entry.message, messagesById);
                            if (!preview) return null;
                            return {
                              content:
                                preview.content ||
                                (messageImages(preview).length > 0 ? "Image" : ""),
                              senderLabel: messageSenderLabel(preview, botById),
                            };
                          })()}
                          separatedFromPrevious={(() => {
                            const previous = renderedTimeline[index - 1];
                            return Boolean(
                              previous &&
                                (previous.type !== "message" ||
                                  !messagesShareGroup(previous.message, entry.message)) &&
                                !shouldShowIdleGapTimestamp(
                                  previous.createdAt,
                                  entry.message.createdAt
                                )
                            );
                          })()}
                          senderBot={
                            entry.message.senderBotId
                              ? botById.get(entry.message.senderBotId)
                              : undefined
                          }
                          senderName={
                            entry.message.senderBotId
                              ? agentNameById.get(entry.message.senderBotId)
                              : undefined
                          }
                          threadReplyCount={threads.get(entry.message.id)?.replies.length ?? 0}
                        />
                      )}
                      </TimestampedEntry>
                    </Fragment>
                  )
                }
              />
            )}
            {/* Room for a call's bar, which floats above the composer: the newest message rests above it. */}
            <div aria-hidden className="live-call-room" />
          </ConversationContent>
          <ConversationViewportAnchor
            active={composerExpanded || pendingAttachmentCount > 0}
          />
          <ConversationScrollButton
            conversationId={channel.id}
            forceLatest={historyMode !== "latest" || hasNewerGap}
            localEchoIds={localEchoIds}
            messages={messages}
            onAtBottomChange={onViewportAtBottomChange}
            onScrollToNewest={onScrollToNewest}
            trackNewMessages={historyMode === "latest"}
          />
        </Conversation>
      )}
      {channel.kind === "agent_dm" ? (
        <div className="a2a-exchange-footer mx-auto w-full max-w-[1040px] px-5 pb-4">
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <LockKeyhole className="size-3.5" />
            <span>This chat is view-only</span>
            {onCloseViewOnly && (
              <Button
                className="h-7 rounded-full px-3 text-xs"
                onClick={onCloseViewOnly}
                variant="secondary"
              >
                Close Chat
              </Button>
            )}
          </div>
        </div>
      ) : onboardingInProgress ? null : (
        <AttachmentComposerSource active={active} botById={botById} channel={channel}>
            <PromptInput
              focusRequest={composerFocusRequest}
              transcriptionConfigured={runtime.transcription === "configured" && !threadState?.open}
              emptyAction={
                liveCallAvailable && channel.kind === "bot_dm" && selectedBot && canSend ? (
                  <LiveCallButton bot={selectedBot} />
                ) : undefined
              }
              voiceNotesInMessages={capabilities.voiceNoteMessages === true}
              uploadCapabilities={capabilities.uploads}
              disabled={!canSend}
              docked
              dropTargetRef={fileDropTargetRef}
              key={channel.id}
              incomingDraft={incomingDraft}
              onDraftApplied={onDraftApplied}
              recovery={composerRecovery}
              onAttachmentsChange={setPendingAttachmentCount}
              onCancelReply={() => setReplyTarget(null)}
              onExpandedChange={setComposerExpanded}
              onRecoveryApplied={() =>
                setComposerRecovery((current) => (current?.durable ? current : null))
              }
              onRecoveryConsumed={async (nonce) => {
                await sendController.acknowledgeRecovery(nonce);
                setComposerRecovery((current) => (current?.id === nonce ? null : current));
              }}
              onSubmit={submit}
              onStage={stageDesktopDeliveryFile}
              onDiscardStages={discardDesktopDeliveryStages}
              mentionOptions={mentionOptions}
              placeholder={
                selectedBot?.status === "provisioning"
                  ? `Message ${channel.name} — it will be queued`
                  : runtime.inference !== "ready"
                    ? channel.kind === "bot_dm"
                      ? `Message ${channel.name} — it will be queued`
                      : "Pi runtime is not ready"
                    : currentQuestion(questionMessages) && !replyingTo
                      ? "Type your answer, or talk about something else"
                      : `Message ${channel.name}`
              }
              reply={
                replyingTo
                  ? {
                      id: replyingTo.id,
                      content:
                        replyingTo.content || (messageImages(replyingTo).length > 0 ? "Image" : ""),
                    }
                  : null
              }
            />
        </AttachmentComposerSource>
      )}
      {threadState && (
        <ThreadTray
          key={threadState.pin.root.id}
          transcriptionConfigured={runtime.transcription === "configured"}
          voiceNotesInMessages={capabilities.voiceNoteMessages === true}
          botById={botById}
          deliveries={channelSends}
          recoveries={channelRecoveries}
          focusMessageId={focusedThreadRootId && focusMessage ? focusMessage.messageId : null}
          mentionOptions={mentionOptions}
          onClose={closeThread}
          onCancelSend={(nonce) => sendController.cancelQueued(nonce)}
          onDeleteSend={(nonce) => sendController.deleteFailed(nonce)}
          onResendSend={(nonce) => sendController.resendFailed(nonce)}
          onAcknowledgeRecovery={(nonce) => sendController.acknowledgeRecovery(nonce)}
          onSubmit={(content, attachments, options) => {
            const replyTargetId = threadState.pin.latestReplyId ?? threadState.pin.root.id;
            return enqueueDurableSend(content, attachments, replyTargetId, {
              ...options,
              isFork: true,
            });
          }}
          onStage={stageDesktopDeliveryFile}
          onDiscardStages={discardDesktopDeliveryStages}
          open={threadState.open}
          replies={threadState.pin.replies}
          repliesTruncated={threadState.pin.truncated}
          root={threadState.pin.root}
        />
      )}
    </div>
  );
  return <ResourceActivityProvider active={active}>{content}</ResourceActivityProvider>;
}, chatPanePropsEqual);
