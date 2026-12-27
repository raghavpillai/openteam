import { ButtonPrimitive } from "../ui/button-primitive";
// Source-owned adaptation of AI Elements prompt-input.tsx.
// https://elements.ai-sdk.dev/components/prompt-input
import { dictateHowTo } from "../../hooks/dictate-gesture";
import { useShortcutBindings, isMac } from "../../hooks/use-shortcut-bindings";
import { shortcutText } from "../../lib/keyboard-shortcuts";
import { MAX_PARALLEL_UPLOADS, mapWithConcurrency } from "@openteam/client-core";
import type { AssetRef, ClientCapabilities } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { remainingAttachmentCapacity, selectAttachments } from "@openteam/product-core/attachments";
import type {
  DurableSendPayload,
  DurableStagedAttachment,
} from "@openteam/product-core/durable-delivery";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { Paperclip, X } from "lucide-react";
import type {
  ClipboardEvent,
  FormEvent,
  ReactNode,
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
} from "react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { api } from "../../client/openteam-api";
import { useVoiceRecorder } from "../../hooks/use-voice-recorder";
import { VOICE_MEMO_EXIT_MS } from "../openteam/voice-memo/exit-timing";

/** Looked up per call, so the API client stays replaceable. */
const transcribeVoiceNote = (audio: Blob, signal: AbortSignal) => api.transcribeAudio(audio, signal);
import { useVoiceShortcuts } from "../../hooks/use-voice-shortcuts";
import { cn } from "../../lib/cn";
import { fileDragContainsFiles } from "../../lib/file-drop";
import type { MentionOption } from "../../lib/mentions";
import {
  insertVoiceTranscript,
  voiceInsertionRange,
  voiceNoteFileName,
} from "../../lib/voice-insertion";
import { FileGlyph, fileGlyphVariant, formatAttachmentSize } from "../openteam/attachment-visuals";
import { AttachmentUploadBadge } from "../openteam/attachment-upload-badge";
import { ImageAttachment } from "../openteam/image-attachment";
import { MentionEditor } from "../openteam/mention-editor";
import type { VoiceMemoMode } from "../openteam/voice-memo/voice-memo-layer";
import { Button } from "../ui/button";
import "./composer-motion.css";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import {
  BotArrowUpIcon,
  BotCloseIcon,
  BotMicIcon,
  BotPlusIcon,
  BotReplyIcon,
  SECONDARY_ACTION_CLASS,
  VOICE_ACTION_CLASS,
} from "./composer-icons";

const MAX_TEXTAREA_HEIGHT = 120;
const MULTILINE_THRESHOLD = 39;
const SEND_ACTION_CLASS =
  "size-7 rounded-full bg-[#070707] text-[#fcfcfc] shadow-none hover:bg-[#070707] hover:opacity-90 disabled:opacity-40 dark:bg-[#fafafa] dark:text-[#141414] dark:hover:bg-[#fafafa]";
// The voice memo layer carries the glow library, so it loads on first need.
let voiceMemoLayer: Promise<typeof import("../openteam/voice-memo/voice-memo-layer")> | undefined;
const loadVoiceMemoLayer = () =>
  (voiceMemoLayer ??= import("../openteam/voice-memo/voice-memo-layer"));
const VoiceMemoLayer = lazy(loadVoiceMemoLayer);
// Recording collapses an expanded composer back to its single-line pill.
const VOICE_SURFACE = { height: 44, radius: 22 };
// Unmount a couple of frames after the last exit animation ends, so its final frame paints.
const VOICE_EXIT_MS = VOICE_MEMO_EXIT_MS + 40;

interface PendingAttachment {
  id: string;
  file: File;
  asset?: AssetRef;
  staged?: DurableStagedAttachment;
  previewUrl?: string;
  recoveryOwned?: boolean;
}

export interface PromptDraft {
  id: string;
  content: string;
  richText?: string;
  attachments: PendingAttachment[];
}

interface PromptInputHandle {
  // undefined means attachment staging is still in flight; keep the picker mounted.
  takeDraft: () => PromptDraft | undefined;
}

export function PromptInput({
  focusRequest,
  draftRef,
  incomingDraft,
  onDraftApplied,
  sendDisabled = false,
  docked,
  disabled,
  placeholder,
  reply,
  recovery,
  dropTargetRef,
  onCancelReply,
  onExpandedChange,
  onRecoveryApplied,
  onRecoveryConsumed,
  onAttachmentsChange,
  onStage,
  onDiscardStages,
  onSubmit,
  mentionOptions = [],
  uploadCapabilities = CLIENT_CAPABILITIES.uploads,
  transcriptionConfigured = false,
  emptyAction,
  voiceNotesInMessages = false,
}: {
  focusRequest?: number;
  draftRef?: RefObject<PromptInputHandle | null>;
  incomingDraft?: PromptDraft | null;
  onDraftApplied?: () => void;
  sendDisabled?: boolean;
  docked?: boolean;
  disabled?: boolean;
  placeholder?: string;
  reply?: { id: string; content: string } | null;
  recovery?: {
    id: string;
    message?: string;
    payload: {
      content: string;
      attachments: AssetRef[];
      stagedAttachments?: DurableStagedAttachment[];
      richText?: string;
    };
  } | null;
  dropTargetRef?: RefObject<HTMLElement | null>;
  onCancelReply?: () => void;
  onExpandedChange?: (expanded: boolean) => void;
  onRecoveryApplied?: () => void;
  onRecoveryConsumed?: (nonce: string) => Promise<void>;
  onAttachmentsChange?: (count: number) => void;
  onStage: (
    file: Blob,
    fileName?: string,
    options?: { voiceNote?: boolean }
  ) => Promise<DurableStagedAttachment>;
  onDiscardStages?: (attachments: readonly DurableStagedAttachment[]) => Promise<void>;
  mentionOptions?: readonly MentionOption[];
  uploadCapabilities?: ClientCapabilities["uploads"];
  transcriptionConfigured?: boolean;
  /** An action offered beside the mic while there's nothing to send (starting a call); the send button takes its place. */
  emptyAction?: ReactNode;
  /**
   * The server takes a voice note with its message and transcribes it there, so Send on
   * the voice bar sends right away instead of waiting for a transcript.
   */
  voiceNotesInMessages?: boolean;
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
  const [value, setValue] = useState("");
  const [richText, setRichText] = useState<string | undefined>();
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  const restoreSubmitFocus = useRef(false);
  const [staging, setStaging] = useState(false);
  const stagingInFlight = useRef(false);
  const [autoExpanded, setAutoExpanded] = useState(false);
  const [textareaHeight, setTextareaHeight] = useState(20);
  const [surfaceHeight, setSurfaceHeight] = useState(44);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLDivElement>(null);
  const dictateBinding = useShortcutBindings().dictate;
  const sendAfterVoice = useRef(false);
  const [voiceReadyToSend, setVoiceReadyToSend] = useState(false);
  // A finished recording waiting to go out with the draft as a voice note.
  const [recordedVoiceNote, setRecordedVoiceNote] = useState<{
    audio: Blob;
    durationMs: number;
  } | null>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  const [trailingWidth, setTrailingWidth] = useState(28);
  const voiceBookmark = useRef<Range | null>(null);
  // Voice notes in the chat composer: the server transcribes the recording.
  const voice = useVoiceRecorder(transcriptionConfigured, (text) => {
    const editor = textareaRef.current;
    if (!editor) return;
    insertVoiceTranscript(editor, voiceBookmark.current, text);
    voiceBookmark.current = null;
    setVoiceReadyToSend(sendAfterVoice.current && Boolean(text.trim()));
    sendAfterVoice.current = false;
  }, transcribeVoiceNote);
  useLayoutEffect(() => {
    if (focusRequest === undefined || disabled) return;
    // On mount, the chat composer portal is attached by a parent layout effect.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => {
      cancelled = true;
    };
  }, [focusRequest, disabled]);

  useLayoutEffect(() => {
    if (submitting || !restoreSubmitFocus.current) return;
    restoreSubmitFocus.current = false;
    // Disabling contenteditable during staging drops focus. Restore it after
    // dispatch, unless the user has moved to another control in the meantime.
    const active = document.activeElement;
    if (!disabled && (active === document.body || surfaceRef.current?.contains(active))) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [submitting, disabled]);

  const voiceNotesSupported = useRef(voiceNotesInMessages);
  voiceNotesSupported.current = voiceNotesInMessages;
  // A recording made to send goes out as a voice note where the server takes them, even
  // when it reaches the length limit and stops itself before Send is pressed.
  const voiceNoteAtLimit = () =>
    voiceNotesSupported.current
      ? (audio: Blob, durationMs: number) => setRecordedVoiceNote({ audio, durationMs })
      : null;
  /** `asVoiceNote`: started to record a voice note (mic button, menu) rather than to dictate. */
  const startVoice = (asVoiceNote = false) => {
    // A shortcut or menu start has no button of its own: grow out of the mic on screen, which
    // sits beside Send once there's a draft.
    anchorVoiceAt(
      trailingRef.current?.querySelector(
        hasPayload ? ".composer-dictation-action" : ".composer-primary-action"
      )
    );
    if (textareaRef.current) voiceBookmark.current = voiceInsertionRange(textareaRef.current);
    sendAfterVoice.current = false;
    setVoiceReadyToSend(false);
    voice.start(asVoiceNote ? { atLimit: voiceNoteAtLimit } : undefined);
    textareaRef.current?.focus({ preventScroll: true });
  };
  const cancelVoice = () => {
    // Also a finished recording still waiting for the composer to free up.
    setRecordedVoiceNote(null);
    voiceBookmark.current = null;
    sendAfterVoice.current = false;
    setVoiceReadyToSend(false);
    voice.cancel();
    textareaRef.current?.focus({ preventScroll: true });
  };
  const stopVoice = () => {
    voice.stop();
    textareaRef.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    const editor = textareaRef.current;
    if (!editor) return;
    const remember = () => {
      if (voiceBookmark.current) voiceBookmark.current = voiceInsertionRange(editor);
    };
    for (const event of ["pointerup", "keyup", "input"]) editor.addEventListener(event, remember);
    return () => {
      for (const event of ["pointerup", "keyup", "input"])
        editor.removeEventListener(event, remember);
    };
  }, []);
  const sendVoice = () => {
    if (voice.state === "requesting") {
      cancelVoice();
      return;
    }
    if (voiceNotesInMessages) {
      voiceBookmark.current = null;
      sendAfterVoice.current = false;
      setVoiceReadyToSend(false);
      // The server transcribes it with the message; the composer is free as soon as it's queued.
      if (voice.finish((audio, durationMs) => setRecordedVoiceNote({ audio, durationMs }))) {
        textareaRef.current?.focus({ preventScroll: true });
        return;
      }
    }
    sendAfterVoice.current = true;
    stopVoice();
  };

  // While recording, the composer becomes one bar: time, the voice, discard
  // and send. The bar grows out of the mic that started it.
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [voiceAnchor, setVoiceAnchor] = useState({ right: 26, bottom: 22 });
  const anchorVoiceAt = (mic: Element | null | undefined) => {
    // A draft typed a moment ago may still be sliding the mic in beside Send. Settle the
    // buttons first: the bar covers them from this frame on, and grows out of where they rest.
    for (const animation of trailingRef.current?.getAnimations({ subtree: true }) ?? []) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    }
    const frame = wrapperRef.current?.getBoundingClientRect();
    const target = mic?.getBoundingClientRect();
    if (!frame || !target || !target.width) return;
    setVoiceAnchor({
      right: frame.right - (target.left + target.width / 2),
      bottom: frame.bottom - (target.top + target.height / 2),
    });
  };
  const recordFromButton = (event: ReactMouseEvent<HTMLButtonElement>) => {
    startVoice(true);
    anchorVoiceAt(event.currentTarget);
  };
  useEffect(() => {
    if (!voice.available) return;
    const idle = window.requestIdleCallback?.(() => void loadVoiceMemoLayer());
    return () => {
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
    };
  }, [voice.available]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewUrls = useRef(new Set<string>());
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const appliedRecoveryId = useRef<string | null>(null);
  const appliedRecoveryNonce = useRef<string | null>(null);
  const mounted = useRef(true);
  const replaceAttachments = useCallback((next: PendingAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);
  const adoptedDraftId = useRef<string | null>(null);
  useImperativeHandle(
    draftRef,
    () => ({
      takeDraft: () => {
        if (stagingInFlight.current || submitInFlight.current) return undefined;
        const draft = {
          id: crypto.randomUUID(),
          content: value,
          richText,
          attachments: attachmentsRef.current,
        };
        // The receiving composer now owns staged files and their preview URLs.
        attachmentsRef.current = [];
        previewUrls.current.clear();
        return draft;
      },
    }),
    [value, richText]
  );
  useLayoutEffect(() => {
    if (!incomingDraft || adoptedDraftId.current === incomingDraft.id) return;
    adoptedDraftId.current = incomingDraft.id;
    setValue((current) => [current, incomingDraft.content].filter(Boolean).join("\n"));
    setRichText(
      (current) =>
        [current ?? value, incomingDraft.richText ?? incomingDraft.content]
          .filter(Boolean)
          .join("\n") || undefined
    );
    for (const attachment of incomingDraft.attachments) {
      if (attachment.previewUrl) previewUrls.current.add(attachment.previewUrl);
    }
    replaceAttachments([...attachmentsRef.current, ...incomingDraft.attachments]);
    onDraftApplied?.();
    requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }, [incomingDraft, onDraftApplied, replaceAttachments, value]);
  const consumeEmptyRecovery = useCallback(
    (nextText: string, nextAttachmentCount: number) => {
      const nonce = appliedRecoveryNonce.current;
      if (!nonce || nextText.trim() || nextAttachmentCount > 0) return;
      appliedRecoveryNonce.current = null;
      void onRecoveryConsumed?.(nonce);
    },
    [onRecoveryConsumed]
  );
  const replyOpen = Boolean(reply);
  const hasText = value.trim().length > 0;
  const hasPayload = hasText || attachments.length > 0;
  const expanded =
    autoExpanded ||
    replyOpen ||
    attachments.length > 0 ||
    Boolean(attachmentError) ||
    Boolean(voice.error || voice.notice);
  const maxAttachments = uploadCapabilities.maxAttachmentsPerMessage;

  useEffect(() => {
    if (!recovery || appliedRecoveryId.current === recovery.id) return;
    if (value.trim() || attachmentsRef.current.length > 0) return;
    appliedRecoveryId.current = recovery.id;
    appliedRecoveryNonce.current = recovery.id;
    setValue(recovery.payload.content);
    setRichText(recovery.payload.richText);
    // A cancelled voice note returns its text and attachments; the recording isn't a draft
    // attachment, so it is dropped.
    const recordings = (recovery.payload.stagedAttachments ?? []).filter(
      (staged) => staged.voiceNote
    );
    if (recordings.length > 0) void onDiscardStages?.(recordings);
    replaceAttachments([
      ...recovery.payload.attachments.map((asset) => ({
        id: crypto.randomUUID(),
        file: new globalThis.File([], asset.fileName, { type: asset.mimeType }),
        asset,
      })),
      ...(recovery.payload.stagedAttachments ?? []).filter((staged) => !staged.voiceNote).map((staged) => ({
        id: crypto.randomUUID(),
        file: new globalThis.File([], staged.fileName, { type: staged.mimeType }),
        staged,
        recoveryOwned: true,
      })),
    ]);
    setAttachmentError(
      recovery.message
        ? `Message not sent: ${clientErrorMessage(recovery.message, "Try again.")}`
        : null
    );
    onRecoveryApplied?.();
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }, [onDiscardStages, onRecoveryApplied, recovery, replaceAttachments, value]);

  useEffect(() => {
    if (reply) textareaRef.current?.focus({ preventScroll: true });
  }, [reply]);

  useEffect(() => {
    onAttachmentsChange?.(attachments.length);
  }, [attachments.length, onAttachmentsChange]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
      previewUrls.current.clear();
      const staged = attachmentsRef.current.flatMap((attachment) =>
        attachment.staged && !attachment.recoveryOwned ? [attachment.staged] : []
      );
      if (staged.length > 0) void onDiscardStages?.(staged);
    };
  }, [onDiscardStages]);

  useEffect(() => {
    onExpandedChange?.(expanded);
  }, [expanded, onExpandedChange]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    textarea.style.height = "auto";
    const scrollHeight = textarea.scrollHeight;
    const nextAutoExpanded =
      value.length > 0 &&
      (value.includes("\n") || scrollHeight >= MULTILINE_THRESHOLD || autoExpanded);
    if (nextAutoExpanded !== autoExpanded) setAutoExpanded(nextAutoExpanded);

    const nextExpanded =
      nextAutoExpanded ||
      replyOpen ||
      attachments.length > 0 ||
      Boolean(attachmentError) ||
      Boolean(voice.error || voice.notice);
    const minimumHeight = nextExpanded ? 20 : 32;
    const contentHeight = Math.max(
      minimumHeight,
      Math.min(scrollHeight, nextExpanded ? MAX_TEXTAREA_HEIGHT : 32)
    );
    setTextareaHeight(contentHeight);
    textarea.style.overflowY = scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";

    textarea.style.height = `${contentHeight}px`;
  }, [
    attachmentError,
    attachments.length,
    autoExpanded,
    replyOpen,
    value,
    voice.error,
    voice.notice,
    trailingWidth,
  ]);

  // Measure the resting content, then animate only the surrounding frame. The
  // bottom controls stay attached to that frame throughout growth and collapse.
  const measureSurface = useCallback(() => {
    const surface = surfaceRef.current;
    const content = contentRef.current;
    if (!surface || !content) return;
    const style = getComputedStyle(surface);
    // A computed width can be "" (e.g. before styles apply); parseFloat("") is NaN.
    const borders =
      (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
    setSurfaceHeight(
      Math.max(44, content.getBoundingClientRect().height + (expanded ? 16 : 8) + borders)
    );
  }, [expanded]);
  useLayoutEffect(measureSurface, [
    measureSurface,
    textareaHeight,
    reply,
    attachments.length,
    attachmentError,
    voice.error,
    voice.notice,
  ]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(measureSurface);
    observer.observe(content);
    return () => observer.disconnect();
  }, [measureSurface]);

  const addFiles = useCallback(
    async (files: File[]) => {
      setAttachmentError(null);
      const remaining = remainingAttachmentCapacity(
        attachmentsRef.current.length,
        uploadCapabilities
      );
      if (remaining <= 0) {
        setAttachmentError(`You can attach up to ${maxAttachments} files.`);
        return;
      }

      const selection = selectAttachments(
        files.map((file) => ({ file, fileName: file.name, byteSize: file.size })),
        attachmentsRef.current.length,
        uploadCapabilities
      );
      setAttachmentError(selection.notice);
      const selected = selection.accepted.map(({ file }) => file);
      if (selected.length === 0) return;

      try {
        stagingInFlight.current = true;
        setStaging(true);
        const retained = await mapWithConcurrency(selected, MAX_PARALLEL_UPLOADS, async (file) => {
          try {
            return { file, staged: await onStage(file, file.name) };
          } catch {
            if (mounted.current)
              setAttachmentError(`"${file.name}" couldn't be attached. Try again.`);
            return null;
          }
        });
        const successful = retained.filter((item) => item !== null);
        const staged = successful.map((item) => item.staged);
        if (!mounted.current) {
          await onDiscardStages?.(staged).catch(() => undefined);
          return;
        }
        const loaded = successful.map(({ file, staged }) => {
          const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
          if (previewUrl) previewUrls.current.add(previewUrl);
          return { id: crypto.randomUUID(), file, previewUrl, staged };
        });
        const nextRemaining = remainingAttachmentCapacity(
          attachmentsRef.current.length,
          uploadCapabilities
        );
        const accepted = loaded.slice(0, nextRemaining);
        const rejectedStages = loaded
          .slice(nextRemaining)
          .flatMap((attachment) => (attachment.staged ? [attachment.staged] : []));
        if (rejectedStages.length > 0) {
          await onDiscardStages?.(rejectedStages).catch(() => undefined);
        }
        for (const dropped of loaded.slice(nextRemaining)) {
          if (!dropped.previewUrl) continue;
          URL.revokeObjectURL(dropped.previewUrl);
          previewUrls.current.delete(dropped.previewUrl);
        }
        replaceAttachments([...attachmentsRef.current, ...accepted]);
        if (accepted.length < loaded.length) {
          setAttachmentError(`You can attach up to ${maxAttachments} files.`);
        }
        textareaRef.current?.focus({ preventScroll: true });
      } catch (cause) {
        setAttachmentError(
          cause instanceof Error
            ? `One of the files could not be retained: ${cause.message}`
            : "One of the files could not be retained."
        );
      } finally {
        stagingInFlight.current = false;
        if (mounted.current) setStaging(false);
      }
    },
    [maxAttachments, onDiscardStages, onStage, replaceAttachments, uploadCapabilities]
  );

  const blocked = Boolean(disabled || submitting || staging || voice.active);
  useVoiceShortcuts({
    editor: textareaRef,
    available: voice.available && !disabled && !submitting && !staging,
    active: voice.active,
    state: voice.state,
    elapsedMs: voice.elapsedMs,
    fail: voice.fail,
    start: () => startVoice(false),
    stop: stopVoice,
    cancel: cancelVoice,
    sendWhenReady: sendVoice,
  });

  const voiceMode: VoiceMemoMode | null =
    voice.state === "requesting" || voice.state === "recording"
      ? "recording"
      : voice.state === "processing" || voiceReadyToSend || recordedVoiceNote
        ? "processing"
        : null;
  // Keep the last mode on screen while the layer animates away.
  const lastVoiceMode = useRef<VoiceMemoMode | null>(null);
  const [, settleVoiceExit] = useState(0);
  if (voiceMode) lastVoiceMode.current = voiceMode;
  const voiceExiting = !voiceMode && lastVoiceMode.current !== null;
  useEffect(() => {
    if (!voiceExiting) return;
    const timer = setTimeout(() => {
      lastVoiceMode.current = null;
      settleVoiceExit((count) => count + 1);
    }, VOICE_EXIT_MS);
    return () => clearTimeout(timer);
  }, [voiceExiting]);
  const voiceLayerMode = voiceMode ?? lastVoiceMode.current;
  // The editor stays focused for Enter/Esc while hidden; keep typing out of it.
  useEffect(() => {
    const editor = textareaRef.current;
    if (!editor || !voiceMode) return;
    const block = (event: Event) => event.preventDefault();
    editor.addEventListener("beforeinput", block);
    return () => editor.removeEventListener("beforeinput", block);
  }, [voiceMode]);
  useLayoutEffect(() => {
    const trailing = trailingRef.current;
    if (!trailing) return;
    const measure = () => setTrailingWidth(trailing.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(trailing);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (voice.state === "error" || !transcriptionConfigured || disabled) {
      sendAfterVoice.current = false;
      setVoiceReadyToSend(false);
    }
  }, [voice.state, transcriptionConfigured, disabled]);

  useEffect(() => {
    const target = dropTargetRef?.current;
    if (!target) return;

    let dragDepth = 0;
    const resetDragState = () => {
      dragDepth = 0;
      setDragging(false);
      delete target.dataset.dragOver;
    };
    const onDragEnter = (event: globalThis.DragEvent) => {
      if (blocked || !fileDragContainsFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth += 1;
      target.dataset.dragOver = "true";
      setDragging(true);
    };
    const onDragOver = (event: globalThis.DragEvent) => {
      if (blocked || !fileDragContainsFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: globalThis.DragEvent) => {
      if (!fileDragContainsFiles(event.dataTransfer)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) resetDragState();
    };
    const onDrop = (event: globalThis.DragEvent) => {
      if (!fileDragContainsFiles(event.dataTransfer)) return;
      event.preventDefault();
      resetDragState();
      if (blocked) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length > 0) void addFiles(files);
    };

    target.addEventListener("dragenter", onDragEnter);
    target.addEventListener("dragleave", onDragLeave);
    target.addEventListener("dragover", onDragOver);
    target.addEventListener("drop", onDrop);
    return () => {
      target.removeEventListener("dragenter", onDragEnter);
      target.removeEventListener("dragleave", onDragLeave);
      target.removeEventListener("dragover", onDragOver);
      target.removeEventListener("drop", onDrop);
      resetDragState();
    };
  }, [addFiles, blocked, dropTargetRef]);

  const submit = async (
    event?: FormEvent,
    voiceNote?: { audio: Blob; durationMs: number }
  ) => {
    event?.preventDefault();
    const content = value.trim();
    if (
      (!content && attachments.length === 0 && !voiceNote) ||
      blocked ||
      sendDisabled ||
      submitInFlight.current
    )
      return;
    submitInFlight.current = true;
    restoreSubmitFocus.current = Boolean(surfaceRef.current?.contains(document.activeElement));
    // Hosts that wrap the composer (such as the attachment preview) animate the send.
    surfaceRef.current?.dispatchEvent(
      new CustomEvent("openteam:prompt-sent", {
        bubbles: true,
        detail: { content, attachments: attachmentsRef.current.length },
      })
    );
    const pendingAttachments = attachmentsRef.current;
    let recoverableAttachments = pendingAttachments;
    const pendingRichText = richText;
    setValue("");
    setRichText(undefined);
    replaceAttachments([]);
    setAttachmentError(null);
    setSubmitting(true);
    let stagedVoiceNote: DurableStagedAttachment | undefined;
    try {
      if (voiceNote) {
        stagedVoiceNote = await onStage(
          voiceNote.audio,
          voiceNoteFileName(voiceNote.audio.type),
          { voiceNote: true }
        );
      }
      const preparedAttachments = await mapWithConcurrency(
        pendingAttachments,
        MAX_PARALLEL_UPLOADS,
        (
          attachment
        ): Promise<
          { asset: AssetRef; staged?: never } | { asset?: never; staged: DurableStagedAttachment }
        > =>
          attachment.asset
            ? Promise.resolve({ asset: attachment.asset })
            : attachment.staged
              ? Promise.resolve({ staged: attachment.staged })
              : onStage(attachment.file, attachment.file.name).then((staged) => ({ staged }))
      );
      const uploadedAttachments = preparedAttachments.flatMap((attachment) =>
        attachment.asset ? [attachment.asset] : []
      );
      const stagedAttachments = preparedAttachments.flatMap((attachment, index) =>
        attachment.staged ? [{ ...attachment.staged, position: index }] : []
      );
      recoverableAttachments = pendingAttachments.map((attachment, index) => ({
        ...attachment,
        ...(preparedAttachments[index]?.staged
          ? { staged: preparedAttachments[index].staged }
          : {}),
      }));
      const stagedFiles = stagedVoiceNote
        ? [...stagedAttachments, stagedVoiceNote]
        : stagedAttachments;
      await onSubmit(
        content,
        uploadedAttachments,
        pendingRichText || stagedFiles.length > 0
          ? {
              ...(pendingRichText ? { richText: pendingRichText } : {}),
              ...(stagedFiles.length > 0 ? { stagedAttachments: stagedFiles } : {}),
              ...(voiceNote ? { voiceNote: { durationMs: Math.round(voiceNote.durationMs) } } : {}),
            }
          : undefined
      );
      const recoveryNonce = appliedRecoveryNonce.current;
      if (recoveryNonce) {
        await onRecoveryConsumed?.(recoveryNonce);
        appliedRecoveryNonce.current = null;
      }
      for (const attachment of pendingAttachments) {
        if (!attachment.previewUrl) continue;
        URL.revokeObjectURL(attachment.previewUrl);
        previewUrls.current.delete(attachment.previewUrl);
      }
      onCancelReply?.();
    } catch (error) {
      // The draft comes back, and so does the recording: Retry transcribes it into the draft.
      if (stagedVoiceNote) void onDiscardStages?.([stagedVoiceNote]);
      if (voiceNote) {
        voice.hold(voiceNote.audio, "Voice note not sent. Retry transcription to add it to your draft.");
      }
      setValue(content);
      setRichText(pendingRichText);
      replaceAttachments(recoverableAttachments);
      setAttachmentError(
        `Message not sent: ${clientErrorMessage(error, "Try again. Your draft is still here.")}`
      );
      surfaceRef.current?.dispatchEvent(
        new CustomEvent("openteam:prompt-send-failed", { bubbles: true })
      );
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith("image/")
    );
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  };

  useEffect(() => {
    if (!voiceReadyToSend || blocked) return;
    setVoiceReadyToSend(false);
    void submit();
  }, [voiceReadyToSend, blocked]);

  useEffect(() => {
    if (!recordedVoiceNote || blocked || sendDisabled) return;
    setRecordedVoiceNote(null);
    void submit(undefined, recordedVoiceNote);
  }, [recordedVoiceNote, blocked, sendDisabled]);

  const onDrop = (event: ReactDragEvent<HTMLFormElement>) => {
    if (!fileDragContainsFiles(event.dataTransfer)) return;
    event.preventDefault();
    setDragging(false);
    if (blocked) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) void addFiles(files);
  };

  const dropOverlay = dragging ? (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-[6] flex items-center justify-center bg-[#1084fe2b] animate-in fade-in-0 duration-[120ms] ease-out motion-reduce:animate-none"
      data-chat-drop-overlay=""
    >
      <div className="rounded-full bg-[#1084fe] px-3 py-1.5 text-[14px] font-normal leading-5 text-[#fcfcfc]">
        Drop files to add to chat
      </div>
    </div>
  ) : null;

  return (
    <form
      className={cn("relative z-[3] w-full px-4 pb-4", docked && "pointer-events-auto")}
      onDragEnter={
        dropTargetRef
          ? undefined
          : (event) => {
              if (blocked || !fileDragContainsFiles(event.dataTransfer)) return;
              event.preventDefault();
              setDragging(true);
            }
      }
      onDragLeave={
        dropTargetRef
          ? undefined
          : (event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragging(false);
              }
            }
      }
      onDragOver={
        dropTargetRef
          ? undefined
          : (event) => {
              if (blocked || !fileDragContainsFiles(event.dataTransfer)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
      }
      onDrop={dropTargetRef ? undefined : onDrop}
      onSubmit={submit}
    >
      {dropTargetRef?.current && dropOverlay
        ? createPortal(dropOverlay, dropTargetRef.current)
        : dropOverlay}
      <input
        aria-label="Choose files"
        className="sr-only"
        disabled={blocked}
        multiple
        onChange={(event) => {
          void addFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
        ref={fileInputRef}
        type="file"
      />
      <div className="relative" ref={wrapperRef}>
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -bottom-4 top-1/2 -z-10 bg-background",
            docked ? "-left-4 right-2" : "-inset-x-4"
          )}
          data-prompt-backdrop
        />
        <div
          className={cn(
            "relative box-border flex min-h-11 flex-col rounded-[22px] border-[0.5px] border-solid border-[#14141426] bg-[#fcfcfc] px-1 py-1 shadow-[0_2px_8px_-1px_#0000000d,0_1px_2px_#00000008,0_0_0_1px_#e4e4e40a] hover:border-[#1414144d] focus-within:border-[#1414144d] dark:border-[#fcfcfc26] dark:bg-[#1f1f1f] dark:hover:border-[#fcfcfc4d] dark:focus-within:border-[#fcfcfc4d]",
            expanded ? "rounded-[18px] px-3 pb-[7px] pt-[9px]" : "rounded-[22px] px-1 py-1",
            "overflow-hidden transition-[height,border-radius,padding,border-color,background-color,box-shadow,transform] duration-[300ms,300ms,300ms,150ms,150ms,150ms,150ms] ease-[var(--ease-composer),var(--ease-composer),var(--ease-composer),ease,ease,ease,ease]",
            disabled && "opacity-70",
            dragging && !dropTargetRef && "scale-[1.003]"
          )}
          data-prompt-surface
          data-voice-mode={voiceMode ?? undefined}
          ref={surfaceRef}
          style={
            voiceMode
              ? { height: VOICE_SURFACE.height, borderRadius: VOICE_SURFACE.radius }
              : { height: surfaceHeight }
          }
        >
          <div className="shrink-0" data-prompt-content ref={contentRef}>
            {reply && (
              <div
                className="mb-1.5 flex w-full items-center gap-1.5 rounded-[10px] bg-[#f0f0f0] py-1 pl-2 pr-1 text-[14px] leading-[22px] text-[#747474] dark:bg-[#3b3b3b] dark:text-[rgba(240,240,240,0.74)]"
                data-reply-preview-id={reply.id}
              >
                <BotReplyIcon className="size-3 shrink-0 text-[#777] dark:text-[rgba(240,240,240,0.60)]" />
                <span className="min-w-0 flex-1 truncate">{reply.content}</span>
                <ButtonPrimitive
                  aria-label="Cancel reply"
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[#777] transition-[background-color,color] duration-[120ms] ease-linear hover:bg-[#dcdcdc] hover:text-[#141414] dark:text-[rgba(240,240,240,0.60)] dark:hover:bg-[rgba(240,240,240,0.14)] dark:hover:text-[#f0f0f0]"
                  onClick={onCancelReply}
                  type="button"
                >
                  <BotCloseIcon className="size-3" />
                </ButtonPrimitive>
              </div>
            )}

            {attachments.length > 0 && (
              <div className="flex max-w-full gap-2 overflow-x-auto px-1 pb-1.5 pt-1.5 [scrollbar-width:none]">
                {attachments.map((attachment) => {
                  const remove = () => {
                    if (attachment.staged && !attachment.recoveryOwned) {
                      void onDiscardStages?.([attachment.staged]);
                    }
                    if (attachment.previewUrl) {
                      URL.revokeObjectURL(attachment.previewUrl);
                      previewUrls.current.delete(attachment.previewUrl);
                    }
                    replaceAttachments(
                      attachmentsRef.current.filter(({ id }) => id !== attachment.id)
                    );
                    consumeEmptyRecovery(
                      value,
                      attachmentsRef.current.filter(({ id }) => id !== attachment.id).length
                    );
                  };
                  return attachment.previewUrl ? (
                    <ImageAttachment
                      image={{ url: attachment.previewUrl, alt: attachment.file.name }}
                      key={attachment.id}
                      onRemove={remove}
                      overlay={
                        <AttachmentUploadBadge
                          className="pointer-events-none absolute bottom-0.5 left-0.5"
                          name={attachment.file.name}
                          stagingId={attachment.staged?.stagingId}
                        />
                      }
                    />
                  ) : (
                    <div
                      className="group/file relative flex h-14 w-[351px] max-w-[calc(100%-8px)] shrink-0 items-center gap-2 rounded-[10px] bg-white p-2 shadow-[0_0_0_0.5px_rgba(28,28,28,0.08),0_1px_4px_0_rgba(28,28,28,0.07),0_6px_12px_0_rgba(28,28,28,0.035)] dark:bg-[#1f1f1f] dark:shadow-[0_0_0_0.5px_#f5f5f51f]"
                      data-composer-file=""
                      key={attachment.id}
                    >
                      <FileGlyph variant={fileGlyphVariant(attachment.file.name)} />
                      <div className="flex min-w-0 flex-1 flex-col gap-px">
                        <div className="truncate text-[14px] font-medium leading-5 text-[#1c1c1c] dark:text-[#f5f5f5]">
                          {attachment.file.name}
                        </div>
                        <div className="truncate text-[13px] leading-[18px] text-[#1c1c1cad] dark:text-[#f5f5f5a8]">
                          {formatAttachmentSize(attachment.asset?.byteSize ?? attachment.file.size)}
                        </div>
                      </div>
                      <AttachmentUploadBadge
                        name={attachment.file.name}
                        stagingId={attachment.staged?.stagingId}
                      />
                      <ButtonPrimitive
                        aria-label={`Remove ${attachment.file.name}`}
                        className="absolute right-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-[#1c1c1c] text-[#fcfcfc] opacity-0 transition focus-visible:opacity-100 group-hover/file:opacity-100 dark:bg-[#f5f5f5] dark:text-[#121212]"
                        onClick={remove}
                        type="button"
                      >
                        <X className="size-3" strokeWidth={2.4} />
                      </ButtonPrimitive>
                    </div>
                  );
                })}
              </div>
            )}

            {voice.error || voice.notice ? (
              <div
                className="flex items-center gap-2 px-2 pb-1 text-[12px]"
                role="status"
                aria-live="polite"
              >
                <span
                  className={cn(
                    "min-w-0 flex-1",
                    voice.error ? "text-destructive" : "text-foreground-secondary"
                  )}
                >
                  {voice.error ?? voice.notice}
                </span>
                {voice.canRetry ? (
                  <ButtonPrimitive type="button" onClick={voice.retry} className="shrink-0 underline">
                    Retry transcription
                  </ButtonPrimitive>
                ) : null}
                <ButtonPrimitive
                  type="button"
                  onClick={cancelVoice}
                  aria-label="Dismiss voice note notice"
                  className="shrink-0 p-1"
                >
                  <X className="size-3" />
                </ButtonPrimitive>
              </div>
            ) : null}
            {attachmentError && (
              <div role="alert" className="px-2 pb-1 text-[11px] text-destructive">
                {attachmentError}
              </div>
            )}

            <div
              className="w-full"
              data-prompt-editor
              style={{ height: expanded ? `${textareaHeight + 38}px` : "34px" }}
            >
              <div className="absolute bottom-[7px] left-2 z-10">
                {/* As in the reference, + is a menu only when it has more than files to offer. */}
                {voice.available ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        aria-label="Composer actions"
                        className={SECONDARY_ACTION_CLASS}
                        disabled={blocked}
                        size="icon"
                        type="button"
                        variant="ghost"
                      >
                        <BotPlusIcon className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="start"
                      className="w-[200px] rounded-[12px] border-input bg-popover p-1.5 text-[13px] leading-[18px] shadow-[0_8px_24px_rgba(0,0,0,0.14)]"
                      side="top"
                      sideOffset={8}
                    >
                      <DropdownMenuItem
                        className="h-[30px] gap-1 rounded-[6px] px-2 py-1.5 text-[13px] leading-[18px]"
                        disabled={attachments.length >= maxAttachments}
                        onSelect={() => fileInputRef.current?.click()}
                      >
                        <span className="grid size-[18px] shrink-0 place-items-center">
                          <Paperclip className="size-3.5" />
                        </span>
                        Attach files
                      </DropdownMenuItem>
                      {/* The reference's voice memo entry. As there, it starts a fresh memo, so it
                        waits while the draft has text or files, or a memo is under way. */}
                      <DropdownMenuItem
                        className="h-[30px] gap-1 rounded-[6px] px-2 py-1.5 text-[13px] leading-[18px]"
                        disabled={blocked || hasPayload || voiceMode !== null}
                        onSelect={() => startVoice(true)}
                      >
                        <span className="grid size-[18px] shrink-0 place-items-center">
                          <BotMicIcon className="size-3.5" />
                        </span>
                        Record a voice memo
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button
                    aria-label="Attach file"
                    className={SECONDARY_ACTION_CLASS}
                    disabled={blocked || attachments.length >= maxAttachments}
                    onClick={() => fileInputRef.current?.click()}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <BotPlusIcon className="size-3.5" />
                  </Button>
                )}
              </div>
              <div className="relative">
                <MentionEditor
                  className={cn(
                    "max-h-40 min-h-8 flex-1 resize-none bg-transparent px-1 py-1.5 text-[14px] font-[425] leading-5 outline-none placeholder:text-[#b7b7b7] dark:placeholder:text-[#6d6d6d]",
                    "absolute left-0 w-full",
                    expanded
                      ? "top-0 min-h-5 px-0 py-0"
                      : hasPayload
                        ? "top-px pb-1.5 pl-10 pr-[76px] pt-1.5"
                        : "top-px px-10 py-1.5"
                  )}
                  disabled={Boolean(disabled) || submitting}
                  editorRef={textareaRef}
                  onChange={(plainText, nextRichText) => {
                    setValue(plainText);
                    setRichText(nextRichText);
                    consumeEmptyRecovery(plainText, attachmentsRef.current.length);
                  }}
                  onEscape={reply ? onCancelReply : undefined}
                  onPaste={onPaste}
                  onSubmit={() => void submit()}
                  options={mentionOptions}
                  placeholder={
                    attachments.length > 0
                      ? "Add a message, or hit send."
                      : reply
                        ? "Reply…"
                        : placeholder
                  }
                  style={!expanded ? { paddingRight: `${trailingWidth + 12}px` } : undefined}
                  value={value}
                  onHeightChange={() => {
                    const editor = textareaRef.current;
                    if (!editor) return;
                    const scrollHeight = editor.scrollHeight;
                    setTextareaHeight(
                      Math.max(20, Math.min(scrollHeight, expanded ? MAX_TEXTAREA_HEIGHT : 32))
                    );
                  }}
                />
              </div>
              <div
                className="absolute bottom-[7px] right-2 z-10 flex items-center"
                data-composer-actions
                data-has-payload={hasPayload ? "true" : "false"}
                ref={trailingRef}
              >
                {
                  <>
                    <span className="composer-dictation-slot">
                      <Button
                        aria-hidden={!hasPayload}
                        aria-label={
                          !hasPayload
                            ? undefined
                            : voice.available
                              ? "Record voice note"
                              : "Set up transcription in Voice notes settings to use voice notes"
                        }
                        title={
                          voice.available
                            ? `Click to dictate. ${dictateHowTo(shortcutText(dictateBinding, isMac()))}`
                            : "Set up transcription in Voice notes settings"
                        }
                        className={cn("composer-dictation-action", VOICE_ACTION_CLASS)}
                        disabled={!hasPayload || !voice.available || blocked}
                        tabIndex={hasPayload ? undefined : -1}
                        onClick={recordFromButton}
                        onMouseDown={(event) => event.preventDefault()}
                        size="icon"
                        type="button"
                        variant="ghost"
                      >
                        <BotMicIcon className="size-3.5 animate-in fade-in-0 zoom-in-50 duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none" />
                      </Button>
                    </span>
                    <Button
                      aria-label={
                        hasPayload
                          ? "Send message"
                          : voice.available
                            ? "Record voice note"
                            : "Set up transcription in Voice notes settings to use voice notes"
                      }
                      title={
                        !hasPayload && !voice.available
                          ? "Set up transcription in Voice notes settings"
                          : !hasPayload
                            ? `Click to dictate. ${dictateHowTo(shortcutText(dictateBinding, isMac()))}`
                            : undefined
                      }
                      className={cn(
                        "composer-primary-action relative",
                        hasPayload ? SEND_ACTION_CLASS : VOICE_ACTION_CLASS
                      )}
                      disabled={
                        blocked || (hasPayload && sendDisabled) || (!hasPayload && !voice.available)
                      }
                      onClick={!hasPayload ? recordFromButton : undefined}
                      onMouseDown={!hasPayload ? (event) => event.preventDefault() : undefined}
                      size="icon"
                      type={hasPayload ? "submit" : "button"}
                      variant={hasPayload ? "default" : "ghost"}
                    >
                      <BotMicIcon
                        className={cn(
                          "absolute size-3.5 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                          hasPayload
                            ? "[transform:scale(0.5)] opacity-0"
                            : "[transform:scale(1)] opacity-100"
                        )}
                      />
                      <BotArrowUpIcon
                        className={cn(
                          "absolute size-4 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                          hasPayload
                            ? "[transform:scale(1)] opacity-100"
                            : "[transform:scale(0.5)] opacity-0"
                        )}
                      />
                    </Button>
                    <span
                      className="composer-call-slot"
                      data-shown={emptyAction && !hasPayload && !voice.active ? "true" : "false"}
                    >
                      {emptyAction}
                    </span>
                  </>
                }
              </div>
            </div>
          </div>
        </div>
        {voiceLayerMode ? (
          <Suspense fallback={null}>
            <VoiceMemoLayer
              anchor={voiceAnchor}
              elapsedMs={voice.elapsedMs}
              exiting={voiceExiting}
              exitTo={hasPayload ? "send" : "mic"}
              mode={voiceLayerMode}
              onCancelProcessing={cancelVoice}
              onDiscard={cancelVoice}
              onSend={sendVoice}
              radius={VOICE_SURFACE.radius}
              starting={voice.state === "requesting"}
              stream={voice.stream}
            />
          </Suspense>
        ) : null}
      </div>
    </form>
  );
}
