import { ButtonPrimitive } from "../ui/button-primitive";
import type { AssetRef, BotView, ChannelMessageView } from "@openteam/contracts";
import {
  type DurableSendPayload,
  type DurableSendRecord,
  type DurableStagedAttachment,
  durableSendIsInFlight,
  durableSendMessage,
} from "@openteam/product-core/durable-delivery";
import {
  messageDisplayProjection,
  messageRenderKey,
  threadReplyCountLabel,
} from "@openteam/product-core/messages";
import { File, X } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../client/openteam-api";
import { useVirtualWindow } from "../../hooks/use-virtual-window";
import { useInitialConversationLayout } from "../../hooks/use-initial-conversation-layout";
import { DeliveryFooter } from "./delivery-footer";
import { retainOutgoingMessageKey } from "../../lib/outgoing-message-key";
import { sendProgressOwner } from "../../lib/send-progress";
import type { MentionOption } from "../../lib/mentions";
import { MessageContent, MessageResponse, MessageRendererBoundary } from "../ai-elements/message";
import { PromptInput } from "../ai-elements/prompt-input";
import { VoiceNotePill } from "./voice-note-pill";
import { LoadingOrb } from "../ui/loading-orb";
import { BotAvatar } from "./avatar";
import { MessageImageGallery } from "./image-attachment";

const MessageFileAttachments = lazy(() =>
  import("./file-attachment").then((module) => ({ default: module.MessageFileAttachments }))
);

const ThreadMessage = ({
  botById,
  delivery,
  sendingSinceMs,
  message,
  onCancelSend,
  onDeleteSend,
  onResendSend,
}: {
  botById: ReadonlyMap<string, BotView>;
  delivery: DurableSendRecord | null;
  sendingSinceMs: number | null;
  message: ChannelMessageView;
  onCancelSend: (nonce: string) => Promise<unknown>;
  onDeleteSend: (nonce: string) => Promise<unknown>;
  onResendSend: (nonce: string) => Promise<unknown>;
}) => {
  const bot = message.senderBotId ? botById.get(message.senderBotId) : undefined;
  const from = message.sender === "user" ? "user" : "assistant";
  const pending = delivery ? durableSendIsInFlight(delivery) : false;
  const display = messageDisplayProjection(message);
  const stagedImages = display.stagedAttachments.filter(
    (attachment) => attachment.kind === "image" && attachment.previewUri
  );
  const stagedFiles = display.stagedAttachments.filter(
    (attachment) => attachment.kind !== "image" || !attachment.previewUri
  );
  const images = [
    ...display.attachments
      .filter((attachment) => attachment.kind === "image")
      .map((attachment) => ({
        url: api.assetUrl(attachment),
        mimeType: attachment.mimeType,
        fileName: attachment.fileName,
        alt: attachment.alt ?? attachment.fileName,
        width: attachment.width,
        height: attachment.height,
      })),
    ...stagedImages.map((attachment) => ({
      url: attachment.previewUri as string,
      fileName: attachment.fileName,
      alt: attachment.alt ?? attachment.fileName,
      width: attachment.width,
      height: attachment.height,
    })),
  ];
  return (
    <div
      className={`thread-message-row flex items-end gap-2 ${
        from === "user" ? "justify-end" : "justify-start"
      }`}
      data-failed={delivery?.phase === "failed" || undefined}
      data-pending={pending || undefined}
      aria-busy={pending || undefined}
      data-thread-message-id={message.id}
    >
      {from !== "user" && <BotAvatar bot={bot} mode="still" size="sm" />}
      <div className={`relative ${from === "user" ? "flex w-[82%] min-w-0 flex-col items-end" : "max-w-[82%] items-start"}`}>
        {from !== "user" && (
          <div className="mb-1 px-1 text-[11px] text-muted-foreground">{bot?.name ?? "Bot"}</div>
        )}
        {images.length > 0 ||
        display.files.length > 0 ||
        stagedFiles.length > 0 ||
        display.voiceNote ? (
          <div className={`flex flex-col gap-1.5 ${from === "user" ? "items-end" : "items-start"}`}>
            <MessageImageGallery images={images} />
            {display.files.length > 0 && (
              <MessageRendererBoundary content={`Attachment previews unavailable.\n${display.files.map((file) => file.fileName).join("\n")}`}>
              <Suspense fallback={<div data-chat-layout-pending className="h-[61px] w-[246px] max-w-full" />}>
                <MessageFileAttachments attachments={display.files} />
              </Suspense>
              </MessageRendererBoundary>
            )}
            {stagedFiles.map((attachment) => (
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
            {display.displayContent && (
              <MessageContent from={from}>
                <MessageResponse>{display.displayContent}</MessageResponse>
              </MessageContent>
            )}
          </div>
        ) : (
          <MessageContent from={from}>
            <MessageResponse>{display.displayContent}</MessageResponse>
          </MessageContent>
        )}
        {from === "user" && <DeliveryFooter
          delivery={delivery}
          sendingSinceMs={sendingSinceMs}
          onCancel={onCancelSend}
          onDelete={onDeleteSend}
          onResend={onResendSend}
        />}
      </div>
    </div>
  );
};

export function ThreadTray({
  transcriptionConfigured,
  voiceNotesInMessages = false,
  botById,
  mentionOptions,
  open,
  replies,
  repliesTruncated = false,
  root,
  focusMessageId,
  deliveries,
  recoveries,
  onClose,
  onCancelSend,
  onDeleteSend,
  onResendSend,
  onAcknowledgeRecovery,
  onSubmit,
  onStage,
  onDiscardStages,
}: {
  transcriptionConfigured: boolean;
  voiceNotesInMessages?: boolean;
  botById: ReadonlyMap<string, BotView>;
  mentionOptions: readonly MentionOption[];
  open: boolean;
  replies: readonly ChannelMessageView[];
  repliesTruncated?: boolean;
  root: ChannelMessageView;
  focusMessageId?: string | null;
  deliveries: readonly DurableSendRecord[];
  recoveries: readonly DurableSendRecord[];
  onClose: () => void;
  onCancelSend: (nonce: string) => Promise<DurableSendPayload | null>;
  onDeleteSend: (nonce: string) => Promise<unknown>;
  onResendSend: (nonce: string) => Promise<unknown>;
  onAcknowledgeRecovery: (nonce: string) => Promise<void>;
  onStage: (
    file: Blob,
    fileName?: string,
    options?: { voiceNote?: boolean }
  ) => Promise<DurableStagedAttachment>;
  onDiscardStages?: (attachments: readonly DurableStagedAttachment[]) => Promise<void>;
  onSubmit: (
    value: string,
    attachments: AssetRef[],
    options?: {
      richText?: string;
      stagedAttachments?: DurableStagedAttachment[];
      voiceNote?: DurableSendPayload["voiceNote"];
    }
  ) => Promise<unknown> | undefined;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const layoutReady = useInitialConversationLayout(
    contentRef, scrollRef, open, false, `${root.id}:${focusMessageId ?? ""}`
  );
  const [composerRecovery, setComposerRecovery] = useState<{
    id: string;
    payload: DurableSendPayload;
    message?: string;
    durable?: boolean;
  } | null>(null);
  const messages = useMemo(() => [root, ...replies], [replies, root]);
  const deliveryByMessageId = useMemo(
    () =>
      new Map(deliveries.map((delivery) => [durableSendMessage(delivery).id, delivery] as const)),
    [deliveries]
  );
  const sendProgress = useMemo(
    () =>
      sendProgressOwner(
        messages.flatMap((message) => {
          const delivery = deliveryByMessageId.get(message.id);
          return delivery ? [delivery] : [];
        })
      ),
    [deliveryByMessageId, messages]
  );
  const estimateSize = useCallback((index: number) => (index === 0 ? 128 : 76), []);
  const outgoingKeyAliases = useRef(new Map<string, string>());
  const getKey = useCallback(
    (index: number) => {
      const message = messages[index];
      if (!message) return `missing:${index}`;
      const delivery = deliveryByMessageId.get(message.id);
      return retainOutgoingMessageKey(
        { renderKey: messageRenderKey(message), delivery: delivery ?? null },
        outgoingKeyAliases.current
      );
    },
    [deliveryByMessageId, messages]
  );
  const cancelSend = useCallback(
    async (nonce: string) => {
      const payload = await onCancelSend(nonce);
      if (payload) setComposerRecovery({ id: `${nonce}:${Date.now()}`, payload });
    },
    [onCancelSend]
  );
  useEffect(() => {
    if (composerRecovery) return;
    const messageIds = new Set(messages.map((message) => message.id));
    const recovery = recoveries.find(
      (record) =>
        record.payload.isFork === true &&
        Boolean(record.payload.replyToMessageId) &&
        messageIds.has(record.payload.replyToMessageId as string)
    );
    if (!recovery) return;
    setComposerRecovery({ id: recovery.nonce, payload: recovery.payload, message: recovery.failure?.message, durable: true });
  }, [composerRecovery, messages, recoveries]);
  const focusIndex = focusMessageId
    ? messages.findIndex((message) => message.id === focusMessageId) : -1;
  const { measureElement, scrollToIndex, totalSize, virtualItems } = useVirtualWindow({
    count: messages.length,
    estimateSize,
    getKey,
    initialViewportSize: 600,
    // Measure each newly mounted window before paint, including fast scrolling.
    initialScroll: focusIndex >= 0
      ? { index: focusIndex, align: "center" }
      : { index: 0, viewportOffset: 0 },
    maxItems: 70,
    // Keep nearby replies mounted through rapid wheel bursts.
    overscan: 1_200,
    scrollRef,
    activeIndex: !layoutReady && focusIndex >= 0 ? focusIndex : undefined,
    revealActiveItem: false,
  });
  useLayoutEffect(() => {
    // Keep the search target mounted and centered as estimated row heights
    // become real measurements. Reveal only after this position has settled.
    if (!open || layoutReady || focusIndex < 0) return;
    scrollToIndex(focusIndex, { align: "center" });
  }, [focusIndex, layoutReady, open, scrollToIndex, totalSize]);
  return (
    <div
      aria-hidden={!open}
      className={`absolute inset-0 z-40 transition-colors duration-300 motion-reduce:duration-120 ${
        open ? "bg-black/15" : "pointer-events-none bg-transparent"
      }`}
      data-thread-overlay=""
      inert={!open}
    >
      <ButtonPrimitive
        aria-label="Close thread"
        className="absolute inset-0"
        onClick={onClose}
        type="button"
      />
      <aside
        aria-label="Thread"
        className={`absolute inset-y-2 right-2 flex w-[min(430px,calc(100%-16px))] flex-col overflow-hidden rounded-[18px] border-[0.5px] border-border bg-background shadow-[0_20px_60px_rgba(0,0,0,0.24)] transition-[transform,opacity] duration-300 ease-[linear(0,0.002,0.01_2.4%,0.04_5.2%,0.14_10.8%,0.32_18.8%,0.56_28.8%,0.74_39.4%,0.87_52.4%,0.95_68.8%,0.99_84.8%,1)] motion-reduce:duration-120 motion-reduce:ease-in-out ${
          open ? "translate-x-0 opacity-100" : "translate-x-5 opacity-0"
        }`}
        data-thread-tray=""
      >
        <header className="flex h-12 shrink-0 items-center border-b px-4">
          <h2 className="text-sm font-semibold">Thread</h2>
          <ButtonPrimitive
            aria-label="Close thread"
            className="ml-auto grid size-7 place-items-center rounded-full hover:bg-accent"
            onClick={onClose}
            type="button"
          >
            <X className="size-4" />
          </ButtonPrimitive>
        </header>
        {repliesTruncated && (
          <div
            className="shrink-0 border-b bg-muted/35 px-4 py-2 text-[11px] text-muted-foreground"
            role="status"
          >
            Some replies are omitted from this open thread snapshot.
          </div>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: The virtualized rows need a non-list positioning wrapper between the scrollport and rows. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" ref={scrollRef} role="list">
          <div className="relative w-full" ref={contentRef} aria-hidden={!layoutReady} inert={!layoutReady}
            style={{ height: totalSize, opacity: layoutReady ? 1 : 0 }}>
            {virtualItems.map((virtualItem) => {
              const message = messages[virtualItem.index];
              if (!message) return null;
              return (
                // biome-ignore lint/a11y/useSemanticElements: Virtual rows must remain measurable absolutely-positioned elements.
                <div
                  aria-posinset={virtualItem.index + 1}
                  aria-setsize={messages.length}
                  className="absolute inset-x-0 top-0 pb-3"
                  data-virtual-thread-index={virtualItem.index}
                  key={virtualItem.key}
                  ref={(node) => measureElement(virtualItem.index, virtualItem.key, node)}
                  role="listitem"
                  style={{ transform: `translateY(${virtualItem.start}px)` }}
                >
                  <ThreadMessage
                    botById={botById}
                    delivery={deliveryByMessageId.get(message.id) ?? null}
                    sendingSinceMs={
                      deliveryByMessageId.get(message.id)?.nonce === sendProgress?.nonce
                        ? sendProgress?.sinceMs ?? null
                        : null
                    }
                    message={message}
                    onCancelSend={cancelSend}
                    onDeleteSend={onDeleteSend}
                    onResendSend={onResendSend}
                  />
                  {virtualItem.index === 0 && (
                    <div className="mt-4 flex items-center gap-2 text-[11px] text-muted-foreground">
                      <span>{threadReplyCountLabel(replies.length, false)}</span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {open && !layoutReady && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center" role="status" aria-label="Loading thread">
            <LoadingOrb aria-hidden />
          </div>
        )}
        <div className="shrink-0 border-t pt-3">
          <PromptInput
            transcriptionConfigured={transcriptionConfigured && open}
            voiceNotesInMessages={voiceNotesInMessages}
            key={root.id}
            mentionOptions={mentionOptions}
            recovery={composerRecovery}
            onRecoveryApplied={() =>
              setComposerRecovery((current) => (current?.durable ? current : null))
            }
            onRecoveryConsumed={async (nonce) => {
              await onAcknowledgeRecovery(nonce);
              setComposerRecovery((current) => (current?.id === nonce ? null : current));
            }}
            onSubmit={onSubmit}
            onStage={onStage}
            onDiscardStages={onDiscardStages}
            placeholder="Reply in thread"
          />
        </div>
      </aside>
    </div>
  );
}
