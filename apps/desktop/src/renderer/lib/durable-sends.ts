import { attachmentSizeRejection, attachmentRejectionMessage } from "@openteam/contracts/media-input";
import { MAX_PARALLEL_UPLOADS, mapWithConcurrency } from "@openteam/client-core";
import { attachmentAssetKind } from "@openteam/product-core/attachments";
import {
  classifyDurableSendError,
  createDurableSendController,
  type DurableSendController,
  type DurableSendJournal,
  type DurableSendRecord,
  type DurableStagedAttachment,
  durableSendResendsAtMs,
  messageDeliveryAcceptance,
  type MessageDeliveryAcceptance,
} from "@openteam/product-core/durable-delivery";
import { AUTH_CREDENTIALS_CHANGED_EVENT, getAuthCredentialGeneration, getAuthSnapshot, subscribeAuthSnapshot } from "../client/auth";
import { API_BASE } from "../client/http";
import { api } from "../client/openteam-api";
import { recordPerformance } from "./performance";
import {
  discardAttachmentUploads,
  preuploadAttachment,
  pruneSendUploads,
  setAttachmentUploadRecoveryListener,
  trackSendUploads,
  uploadStagedAttachment,
} from "./attachment-uploads";

export const DURABLE_SEND_ACCEPTED_EVENT = "openteam:durable-send-accepted";

const controllers = new Map<string, DurableSendController>();
const controllerCleanups = new Map<DurableSendController, () => void>();
let transportDownUntilMs = 0;
const ephemeralStages = new Map<string, Blob>();
const SEND_RETRY_TIMEOUT_MS = 10_000;

class InactiveDeliveryScopeError extends Error {}

const desktopSendTransportDown = (): boolean =>
  navigator.onLine === false || Date.now() < transportDownUntilMs;

const accountScope = (): string => {
  const auth = getAuthSnapshot();
  return `desktop:${API_BASE}:${auth.user?.id ?? (auth.mode === "disabled" ? "local" : "signed-out")}`;
};

/** Uploads belong to one account and one sign-in; a later sign-in never reuses them. */
const uploadOwner = (): string => `${accountScope()}\u0000${getAuthCredentialGeneration()}`;

const storageKey = (scope: string): string => `openteam:send-journal:v1:${scope}`;

const storageFor = (scope: string) => ({
  read: async (): Promise<unknown> => {
    const host = window.openteam?.deliveryJournal;
    if (host) return host.read(scope).catch(() => null);
    // Browser dev mode has no host bridge; the journal lives in localStorage.
    const encoded = localStorage.getItem(storageKey(scope));
    if (!encoded) return null;
    try {
      return JSON.parse(encoded) as unknown;
    } catch {
      return null;
    }
  },
  write: async (journal: DurableSendJournal): Promise<void> => {
    const host = window.openteam?.deliveryJournal;
    if (host) return host.write(scope, journal);
    localStorage.setItem(storageKey(scope), JSON.stringify(journal));
  },
});

/**
 * The connection looks usable again: sends that gave up waiting for it go back in the queue,
 * and everything queued is tried.
 */
const retryDesktopSends = (): void => {
  for (const controller of controllers.values()) {
    void controller.retryUnsent().then(() => controller.flush());
  }
};

export const setDesktopSendLiveTransportHealthy = (healthy: boolean): void => {
  if (healthy) retryDesktopSends();
};

// A stuck upload moving again is the surest sign for the send that was waiting on it.
setAttachmentUploadRecoveryListener(() => {
  for (const controller of controllers.values()) void controller.retryUnsent();
});

export interface StageDeliveryOptions {
  /** The recording of a voice note sent with the message, rather than an attachment. */
  voiceNote?: boolean;
}

export const stageDesktopDeliveryFile = async (
  file: Blob,
  fileName = file instanceof File ? file.name : "attachment",
  { voiceNote = false }: StageDeliveryOptions = {}
): Promise<DurableStagedAttachment> => {
  const rejection = attachmentSizeRejection(fileName, file.size);
  if (rejection) throw new Error(attachmentRejectionMessage(fileName, rejection));
  const normalizedName = fileName.trim();
  if (!normalizedName || normalizedName.length > 255) {
    throw new Error("Attachment name is invalid.");
  }
  const stagingId = crypto.randomUUID();
  const mimeType = file.type || "application/octet-stream";
  if (window.openteam?.files) {
    await window.openteam.files.stageDelivery({ stagingId, bytes: await file.arrayBuffer() });
  } else {
    ephemeralStages.set(stagingId, file);
  }
  // Offline, the upload waits for the connection and starts when it returns.
  preuploadAttachment(
    { stagingId, fileName: normalizedName, mimeType, byteSize: file.size, voiceNote },
    file,
    uploadOwner()
  );
  if (voiceNote) {
    return { stagingId, fileName: normalizedName, mimeType, byteSize: file.size, kind: "audio", voiceNote: true };
  }
  const kind = attachmentAssetKind({ fileName: normalizedName, mimeType });
  const size = kind === "image" ? await imagePixelSize(file) : null;
  return {
    stagingId,
    fileName: normalizedName,
    mimeType,
    byteSize: file.size,
    kind,
    ...(kind === "image"
      ? {
          previewUri: `openteam-staged://file/${stagingId}?mime=${encodeURIComponent(mimeType)}`,
          ...(size ?? {}),
        }
      : {}),
  };
};

// The uploaded image reports its size; the staged preview must reserve the same
// frame, or the sent message changes height when the server copy replaces it.
const imagePixelSize = async (file: Blob): Promise<{ width: number; height: number } | null> => {
  try {
    const bitmap = await createImageBitmap(file);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size.width > 0 && size.height > 0 ? size : null;
  } catch {
    return null;
  }
};

export const discardDesktopDeliveryStages = async (
  attachments: readonly DurableStagedAttachment[]
): Promise<void> => {
  const ids = attachments.map(({ stagingId }) => stagingId);
  discardAttachmentUploads(ids);
  for (const id of ids) ephemeralStages.delete(id);
  if (ids.length > 0) await window.openteam?.files.discardDeliveryStages(ids);
};

const readDesktopDeliveryStage = async (attachment: DurableStagedAttachment): Promise<Blob> => {
  const ephemeral = ephemeralStages.get(attachment.stagingId);
  if (ephemeral) return ephemeral;
  let bytes: Uint8Array | undefined;
  try {
    bytes = await window.openteam?.files.readDeliveryStage(attachment.stagingId);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/ENOENT|no such file|not found/i.test(message)) {
      throw Object.assign(cause instanceof Error ? cause : new Error(message), {
        code: "staged_attachment_missing",
        status: 422,
      });
    }
    throw cause;
  }
  if (!bytes) {
    throw Object.assign(new Error("The staged attachment is no longer available."), {
      code: "staged_attachment_missing",
      status: 422,
    });
  }
  return new Blob([Uint8Array.from(bytes).buffer], { type: attachment.mimeType });
};

const classifyError = (cause: unknown): "offline" | "ambiguous" | "fatal" => {
  if (cause instanceof InactiveDeliveryScopeError) return "offline";
  const disposition = classifyDurableSendError(cause);
  if (disposition === "offline") transportDownUntilMs = Date.now() + 5_000;
  return disposition;
};

/** A request got through, so sends that failed for want of a connection are worth another try. */
const reachedServer = (): void => {
  transportDownUntilMs = 0;
  for (const controller of controllers.values()) void controller.retryUnsent();
};

const resolveAcceptance = async (
  record: DurableSendRecord,
  signal: AbortSignal
): Promise<MessageDeliveryAcceptance> => {
  const status = await api.messageDeliveryStatus(record.target.channelId, record.nonce, signal);
  reachedServer();
  return messageDeliveryAcceptance(status);
};

const dispatch = async (record: DurableSendRecord, signal: AbortSignal) => {
  const { payload, target } = record;
  const voiceNote = payload.voiceNote?.asset;
  if (payload.voiceNote && !voiceNote) {
    throw Object.assign(new Error("The voice note was not uploaded."), {
      code: "voice_note_missing",
      status: 422,
    });
  }
  const options = {
    // The server writes a voice note's message as plain text: typed text, then the transcript.
    ...(payload.richText && !voiceNote ? { richText: payload.richText } : {}),
    ...(payload.isFork !== undefined ? { isFork: payload.isFork } : {}),
    ...(voiceNote ? { voiceNote } : {}),
    clientId: record.nonce,
    signal,
  };
  const accepted = target.conversationId
    ? await api.sendMessage(
        target.conversationId,
        payload.content,
        payload.attachments,
        payload.replyToMessageId,
        options
      )
    : await api.sendChannelMessage(
        target.channelId,
        payload.content,
        payload.attachments,
        payload.replyToMessageId,
        options
      );
  reachedServer();
  window.dispatchEvent(new Event(DURABLE_SEND_ACCEPTED_EVENT));
  return { message: accepted.message };
};

const startLifecycle = (controller: DurableSendController) => {
  if (controllerCleanups.has(controller)) return;
  void controller.restore();
  const flush = () => void controller.flush();
  const reconnected = () => void controller.retryUnsent().then(flush);
  window.addEventListener("online", reconnected);
  window.addEventListener("focus", flush);
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") flush();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  let retryTimer: number | undefined;
  let interval: number | undefined;
  let expiring = false;
  let active = true;
  let handledDeadline = Number.NaN;
  const scheduleRetryExpiry = () => {
    window.clearTimeout(retryTimer);
    if (!active || expiring) return;
    const deadline = Math.min(...controller.getSnapshot().flatMap(record =>
      record.phase !== "failed" && record.phase !== "accepted-awaiting-echo" && record.retryStartedAtMs !== undefined
        ? [record.retryStartedAtMs + SEND_RETRY_TIMEOUT_MS] : []));
    // A send still uploading outlives its deadline. Once acted on, that deadline is left to
    // the poll below; re-arming it would spin for as long as the upload takes.
    if (!Number.isFinite(deadline) || deadline === handledDeadline) return;
    retryTimer = window.setTimeout(() => {
      handledDeadline = deadline;
      expireAndFlush();
    }, Math.max(0, deadline - Date.now()));
  };
  const expireAndFlush = () => {
    if (!active || expiring) return;
    expiring = true;
    void controller.expireAcknowledgements().finally(() => {
      expiring = false;
      if (!active) return;
      scheduleRetryExpiry();
      if (navigator.onLine !== false) void controller.flush();
    });
  };
  const syncPolling = () => {
    const needed = active && (transportDownUntilMs > Date.now() ||
      controller.getSnapshot().some(record => record.phase !== "failed"));
    if (needed && interval === undefined) {
      interval = window.setInterval(() => {
        expireAndFlush();
        syncPolling();
      }, 5_000);
    } else if (!needed && interval !== undefined) {
      window.clearInterval(interval);
      interval = undefined;
    }
  };
  // A send with files whose delivery could not be confirmed is tried again by itself.
  let resendTimer: number | undefined;
  const scheduleResend = () => {
    window.clearTimeout(resendTimer);
    if (!active) return;
    const due = Math.min(...controller.getSnapshot().flatMap(record => durableSendResendsAtMs(record) ?? []));
    if (!Number.isFinite(due)) return;
    resendTimer = window.setTimeout(() => {
      // Without a connection the send is left as it is, and looked at again shortly.
      if (desktopSendTransportDown()) resendTimer = window.setTimeout(scheduleResend, 5_000);
      else {
        // Nothing may have been due yet by the outbox's clock, and then nothing is published
        // to set this timer again: look again shortly either way.
        void controller
          .retryUnsent()
          .then(flush)
          .finally(() => {
            if (!active) return;
            // A change published meanwhile has set this timer already; that one is replaced.
            window.clearTimeout(resendTimer);
            resendTimer = window.setTimeout(scheduleResend, 1_000);
          });
      }
    }, Math.max(0, due - Date.now()));
  };
  const unsubscribeExpiry = controller.subscribe(() => {
    pruneSendUploads(new Set(controller.getSnapshot().map(({ nonce }) => nonce)));
    scheduleRetryExpiry();
    scheduleResend();
    syncPolling();
  });
  scheduleRetryExpiry();
  scheduleResend();
  syncPolling();
  controllerCleanups.set(controller, () => {
    active = false;
    window.removeEventListener("online", reconnected);
    window.removeEventListener("focus", flush);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.clearInterval(interval);
    unsubscribeExpiry();
    window.clearTimeout(retryTimer);
    window.clearTimeout(resendTimer);
    controller.dispose();
  });
};

const disposeInactiveControllers = (activeScope: string) => {
  for (const [scope, controller] of controllers) {
    if (scope === activeScope) continue;
    controllerCleanups.get(controller)?.();
    controllerCleanups.delete(controller);
    controllers.delete(scope);
  }
};

subscribeAuthSnapshot(() => disposeInactiveControllers(accountScope()));
window.addEventListener(AUTH_CREDENTIALS_CHANGED_EVENT, () => {
  for (const [scope, controller] of controllers) {
    const cleanup = controllerCleanups.get(controller);
    if (cleanup) cleanup();
    else controller.dispose();
    controllerCleanups.delete(controller);
    controllers.delete(scope);
  }
});

export const desktopDurableSendController = (): DurableSendController => {
  const scope = accountScope();
  disposeInactiveControllers(scope);
  const existing = controllers.get(scope);
  if (existing) return existing;
  const generation = getAuthCredentialGeneration();
  const scopeIsActive = () => accountScope() === scope && generation === getAuthCredentialGeneration();
  /** Sends waiting on their uploads, by nonce. */
  const uploadWaits = new Map<string, AbortController>();
  const controller = createDurableSendController(scope, storageFor(scope), {
    dispatch: (record, signal) => {
      if (!scopeIsActive()) throw new InactiveDeliveryScopeError("Delivery account changed");
      return dispatch(record, signal);
    },
    resolveAcceptance: (record, signal) => {
      if (!scopeIsActive()) throw new InactiveDeliveryScopeError("Delivery account changed");
      return resolveAcceptance(record, signal);
    },
    classifyError,
    retryTimeoutMs: SEND_RETRY_TIMEOUT_MS,
    // The controller gives an attempt up when no byte has moved for a while and tries again;
    // the uploads themselves carry on in between.
    commitStagedAttachments: async (record, attempt) => {
      const staged = record.payload.stagedAttachments ?? [];
      trackSendUploads(record.nonce, staged);
      const owner = uploadOwner();
      // The wait ends with the attempt, or when the send leaves the outbox (see below).
      const wait = new AbortController();
      const signal = AbortSignal.any([attempt.signal, wait.signal]);
      uploadWaits.set(record.nonce, wait);
      try {
        return await mapWithConcurrency(staged, MAX_PARALLEL_UPLOADS, async (attachment) => {
          if (!scopeIsActive()) throw new InactiveDeliveryScopeError("Delivery account changed");
          const asset = await uploadStagedAttachment(
            record.nonce,
            attachment,
            async () => {
              const file = await readDesktopDeliveryStage(attachment);
              if (!scopeIsActive()) throw new InactiveDeliveryScopeError("Delivery account changed");
              return file;
            },
            owner,
            { signal, onProgress: attempt.onProgress }
          );
          if (!scopeIsActive()) throw new InactiveDeliveryScopeError("Delivery account changed");
          // The recording stays on disk until the message is accepted, but this upload of it is
          // not reused: if the server loses it, the recording must really upload again.
          if (attachment.voiceNote) discardAttachmentUploads([attachment.stagingId]);
          return attachment.alt ? { ...asset, alt: attachment.alt } : asset;
        });
      } finally {
        if (uploadWaits.get(record.nonce) === wait) uploadWaits.delete(record.nonce);
      }
    },
    discardStagedAttachments: discardDesktopDeliveryStages,
    isTransportDown: () => !scopeIsActive() || desktopSendTransportDown(),
    createNonce: () => crypto.randomUUID(),
    onTelemetry: (event) =>
      recordPerformance(`delivery.${event.outcome}`, event.ageMs, {
        channelId: event.channelId,
        attempts: event.attemptCount,
        attachments: event.attachmentCount,
        queued: event.queued,
        uncertain: event.uncertain ?? false,
        code: event.code ?? "",
      }),
  });
  // A send can be held as queued while its files are still uploading. Cancelled or deleted
  // then, it must stop waiting on them: an upload a send waits on is never cancelled, so
  // removing the file afterwards would leave it uploading to the end.
  controller.subscribe(() => {
    if (uploadWaits.size === 0) return;
    const live = new Set(controller.getSnapshot().map(({ nonce }) => nonce));
    for (const [nonce, wait] of uploadWaits) if (!live.has(nonce)) wait.abort();
  });
  controllers.set(scope, controller);
  startLifecycle(controller);
  return controller;
};
