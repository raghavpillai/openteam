import { recordUserLocation } from "./user-location";
import { nextMessageAddress, lockAgentLifecycle, lockGroupExecution, supersedeGroupUserTurns, lockQuestions, dismissQuestions, questionScopeForReply } from "@openteam/messaging";
import { appendVoiceTranscript } from "@openteam/contracts/transcription";
import {
  ApiError,
  type AssetRef,
  type ReactToChannelMessageInput,
  type ReactToChannelMessageView,
  type RenameChannelInput,
  type SendMessageInput,
} from "@openteam/contracts";
import { COMPUTER_API_PATHS } from "@openteam/contracts/service-protocol";
import type { PrismaClient } from "@openteam/db";
import {
  type AgentDataStore,
  type AgentMessaging,
  type AssetStore,
  PRIORITY,
} from "@openteam/messaging";
import { cancelSkippedBootstrap } from "./channel/delivery";
import { renameDirectChannel } from "./channel/direct-profile";
import {
  formatDirectMentionContext,
  formatUserPrompt,
  formatUserReactionPrompt,
} from "./channel/formatting";
import { GroupAdministration } from "./channel/group-administration";
import {
  appendEvent,
  type ComputerFetch,
  forwardServiceMethod,
  hashRequest,
  metadataRecord,
  serviceEffect,
  toJson,
} from "./service-utils";
import { toChannelMessageView as channelMessageView, serialize } from "./view-mappers";

/**
 * The reference may cut off a run before its input reached the model only when that input
 * is a plain typed message, which the next turn replays: no attachments, reply or thread.
 */
const recoveryShaped = (run: { origin: string; inboxEvents: Array<{ payload: unknown }> }): boolean => {
  const payload = (run.inboxEvents[0]?.payload ?? {}) as { attachments?: unknown[]; replyToMessageId?: unknown; isFork?: unknown };
  return run.origin === "user" && !payload.attachments?.length && !payload.replyToMessageId && payload.isFork !== true;
};

/** Turns a stored voice note into its transcript (TranscriptionService.transcribeStored). */
export type VoiceNoteTranscriber = (voiceNote: AssetRef) => Promise<string>;

export class ChannelService {
  private readonly groups: GroupAdministration;
  /** Voice-note sends being transcribed, by idempotency scope and client ID. */
  private readonly transcribing = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly messaging: AgentMessaging,
    private readonly workspaceRoot: string,
    private readonly computerFetch: ComputerFetch,
    private readonly agentData?: AgentDataStore,
    private readonly assets?: AssetStore,
    private readonly transcribeVoiceNote?: VoiceNoteTranscriber
  ) {
    this.groups = new GroupAdministration(
      prisma,
      messaging,
      workspaceRoot,
      computerFetch,
      agentData
    );
  }

  messageDeliveryStatus = (channelId: string, clientId: string) =>
    serviceEffect(async () => {
      if (clientId.length < 8 || clientId.length > 120) {
        throw new ApiError(400, "invalid_client_id", "Message delivery ID is invalid");
      }
      const message = await this.prisma.channelMessage.findUnique({
        where: { channelId_clientId: { channelId, clientId } },
      });
      if (message) {
        return {
          clientId,
          status: "accepted" as const,
          acceptedAtMs: message.createdAt.getTime(),
          message: channelMessageView(message),
        };
      }
      const channel = await this.prisma.channel.findUnique({
        where: { id: channelId },
        include: {
          members: {
            orderBy: { ordinal: "asc" },
            include: { bot: { include: { conversation: true } } },
          },
        },
      });
      if (!channel) {
        throw new ApiError(404, "channel_not_found", "Channel was not found");
      }
      const conversationId =
        channel.kind === "bot_dm" ? channel.members[0]?.bot.conversation?.id : null;
      const scope = conversationId
        ? `conversation:${conversationId}:message`
        : `channel:${channelId}:message`;
      const idempotency = await this.prisma.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: clientId } },
      });
      if (!idempotency) {
        // A voice note is not recorded until it is transcribed; until then it is on its way.
        if (this.transcribing.has(`${scope}\n${clientId}`))
          return { clientId, status: "pending" as const, acceptedAtMs: null, message: null };
        return { clientId, status: "not_found" as const, acceptedAtMs: null, message: null };
      }
      if (idempotency.status === "processing") {
        return { clientId, status: "pending" as const, acceptedAtMs: null, message: null };
      }
      if (idempotency.status === "failed") {
        return {
          clientId,
          status: "rejected" as const,
          acceptedAtMs: null,
          message: null,
          code: "server_rejected",
          messageText: "The server rejected this message.",
        };
      }
      return {
        clientId,
        status: "unknown_durability" as const,
        acceptedAtMs: null,
        message: null,
      };
    });

  sendDirectMessage = (conversationId: string, input: SendMessageInput) =>
    serviceEffect(() => this.whileVoiceNote(`conversation:${conversationId}:message`, input, async () => {
      input = await this.normalizeMessageAttachments(input);
      const scope = `conversation:${conversationId}:message`;
      // Enrollment can finish between delivery retries. Origin is routing metadata,
      // not a content change; the first accepted message keeps its original origin.
      const requestHash = hashRequest({ ...input, sourceMachineId: undefined, location: undefined });
      const existing = await this.prisma.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.clientId } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new ApiError(
            409,
            "idempotency_conflict",
            "The idempotency key was already used for different content"
          );
        }
        if (existing.response) return serialize(existing.response);
        throw new ApiError(409, "request_in_progress", "This message is already being accepted");
      }
      input = await this.withVoiceTranscript(input);

      // Copy/hash files and acquire their advisory locks before message acceptance
      // locks Bot. File reconciliation may hold those locks while updating Bot.
      // Revalidate the target inside acceptance below; prepared files grant no access.
      let preparedAttachmentPaths: string[] | undefined;
      if (input.attachments?.length) {
        const target = await this.prisma.conversation.findUnique({
          where: { id: conversationId },
          include: { bot: { include: { subagentIdentity: { select: { id: true } } } } },
        });
        if (!target || target.bot.subagentIdentity || !["active", "provisioning"].includes(target.bot.status)) {
          throw new ApiError(404, "conversation_not_found", "Runnable conversation not found");
        }
        preparedAttachmentPaths = await this.messaging.agentData.materializeAttachments(
          target.botId, input.clientId, input.attachments
        );
      }

      const accepted = await this.prisma.$transaction(async (tx) => {
        // Acceptance must commit before archive scans the queue, or read the archived status
        // afterwards. Take this before the Bot/onboarding row lock to keep their order fixed.
        const owner = await tx.conversation.findUnique({
          where: { id: conversationId }, select: { botId: true },
        });
        if (owner) await lockAgentLifecycle(tx, owner.botId);
        // A concurrent retry may have committed while this request waited for
        // the lifecycle lock. Reuse its receipt before creating or retiring anything.
        const duplicate = await tx.idempotencyRecord.findUnique({
          where: { scope_key: { scope, key: input.clientId } },
        });
        if (duplicate) {
          if (duplicate.requestHash !== requestHash)
            throw new ApiError(409, "idempotency_conflict", "The idempotency key was already used for different content");
          if (!duplicate.response)
            throw new ApiError(409, "request_in_progress", "This message is already being accepted");
          return { response: serialize(duplicate.response), bootstrapRunId: null, interruptRunId: null };
        }
        const conversation = await tx.conversation.findUnique({
          where: { id: conversationId },
          include: { bot: { include: { subagentIdentity: { select: { id: true } } } } },
        });
        if (
          !conversation ||
          conversation.bot.subagentIdentity ||
          !["active", "provisioning"].includes(conversation.bot.status)
        ) {
          throw new ApiError(404, "conversation_not_found", "Runnable conversation not found");
        }
        await tx.idempotencyRecord.create({
          data: {
            scope,
            key: input.clientId,
            requestHash,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000),
          },
        });
        const channel = await tx.channel.findUnique({
          where: { directKey: `bot:${conversation.botId}` },
        });
        if (!channel || channel.archivedAt) {
          throw new ApiError(409, "channel_unavailable", "Bot DM channel is unavailable");
        }
        const reply = input.replyToMessageId
          ? await tx.channelMessage.findFirst({
              where: { id: input.replyToMessageId, channelId: channel.id },
            })
          : null;
        if (input.replyToMessageId && !reply) {
          throw new ApiError(404, "reply_target_not_found", "Reply target was not found");
        }
        const bootstrapRunId = await this.messaging.skipBootstrapForUser(tx, conversation.botId);
        await lockQuestions(tx, channel.id);
        const questionScopeId = questionScopeForReply(input.isFork, reply);
        await dismissQuestions(tx, channel.id, questionScopeId, "moved-on");
        const mentionPeers = await tx.bot.findMany({
          where: {
            id: { not: conversation.botId },
            status: "active",
            subagentIdentity: { is: null },
          },
          select: { id: true, name: true },
          orderBy: { createdAt: "asc" },
        });
        const sourceMachineId = input.sourceMachineId && await tx.hostMachine.findUnique({ where: { machineId: input.sourceMachineId }, select: { machineId: true } }) ? input.sourceMachineId : undefined;
        if (input.timeZone) await this.messaging.updateUserTimeZone(tx, { detected: input.timeZone });
        if (input.location) await recordUserLocation(tx, input.location);
        const address = await nextMessageAddress(tx, channel.id, "user");
        const visibleMessage = await tx.channelMessage.create({
          data: {
            channelId: channel.id,
            clientId: input.clientId,
            sender: "user",
            content: input.content,
            metadata: {
              type: "text",
              address,
              ...(sourceMachineId ? { sourceMachineId } : {}),
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
              ...(reply ? { replyTo: reply.id } : {}),
              ...(input.richText ? { richText: input.richText } : {}),
              ...(input.isFork ? { branched: true, questionScopeId } : {}),
              ...(input.timeZone ? { timeZone: input.timeZone } : {}),
            },
          },
        });
        const delivery = await this.messaging.acceptDirectUserMessage(tx, {
          botId: conversation.botId,
          channelId: channel.id,
          content: formatUserPrompt(
            address,
            formatDirectMentionContext(input.content, mentionPeers),
            reply
          ) + (sourceMachineId ? `\n\n[Sent from machine ${sourceMachineId}]` : ""),
          attachments: input.attachments,
          clientId: input.clientId,
          occurredAt: visibleMessage.createdAt,
          ...(input.isFork ? { replyToMessageId: visibleMessage.id, isFork: true } : {}),
        }, preparedAttachmentPaths);
        await this.messaging.scheduleTranscriptProjection(tx, [conversation.botId]);
        await tx.channel.update({
          where: { id: channel.id },
          data: { updatedAt: new Date() },
        });
        const response = { message: visibleMessage, run: delivery.run };
        await tx.idempotencyRecord.update({
          where: { scope_key: { scope, key: input.clientId } },
          data: { status: "completed", response: toJson(response) },
        });
        return {
          response: serialize(response),
          bootstrapRunId,
          interruptRunId: delivery.interruptRunId,
        };
      });
      this.afterDurableAcceptance("direct message follow-up", async () => {
        if (accepted.bootstrapRunId)
          await cancelSkippedBootstrap(this.computerFetch, this.prisma, accepted.bootstrapRunId);
        // A thread message carries no recovery of the run it supersedes, as in the reference.
        if (accepted.interruptRunId) await this.interruptRun(accepted.interruptRunId, true, input.isFork !== true);
      });
      return accepted.response;
    }));

  createGroup = forwardServiceMethod(() => this.groups.createGroup);

  listGroups = (includeHidden = false) => this.groups.listGroups(includeHidden);

  setGroupHidden = forwardServiceMethod(() => this.groups.setGroupHidden);

  deleteGroup = forwardServiceMethod(() => this.groups.deleteGroup);

  updateGroupProfile = forwardServiceMethod(() => this.groups.updateGroupProfile);

  setGroupAvatar = forwardServiceMethod(() => this.groups.setGroupAvatar);

  groupAvatar = forwardServiceMethod(() => this.groups.groupAvatar);

  renameDirectChannel = (channelId: string, input: RenameChannelInput) =>
    renameDirectChannel(
      this.prisma,
      this.agentData,
      this.computerFetch,
      this.messaging,
      channelId,
      input
    );

  setGroupMembers = forwardServiceMethod(() => this.groups.setGroupMembers);

  sendGroupMessage = (channelId: string, input: SendMessageInput) =>
    serviceEffect(() => this.whileVoiceNote(`channel:${channelId}:message`, input, async () => {
      input = await this.normalizeMessageAttachments(input);
      const scope = `channel:${channelId}:message`;
      const requestHash = hashRequest({ ...input, sourceMachineId: undefined, location: undefined });
      const existing = await this.prisma.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.clientId } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new ApiError(409, "idempotency_conflict", "Idempotency key content changed");
        }
        if (existing.response) return serialize(existing.response);
        throw new ApiError(409, "request_in_progress", "This message is already being accepted");
      }
      input = await this.withVoiceTranscript(input);
      let supersededRunIds: string[] = [];
      const response = await this.prisma.$transaction(async (tx) => {
        await lockGroupExecution(tx, channelId);
        // Recheck after the room lock: concurrent delivery retries must not
        // create another root or cancel the first accepted request's turn.
        const duplicate = await tx.idempotencyRecord.findUnique({
          where: { scope_key: { scope, key: input.clientId } },
        });
        if (duplicate) {
          if (duplicate.requestHash !== requestHash)
            throw new ApiError(409, "idempotency_conflict", "Idempotency key content changed");
          if (duplicate.response) return duplicate.response as any;
          throw new ApiError(409, "request_in_progress", "This message is already being accepted");
        }
        const channel = await tx.channel.findUnique({
          where: { id: channelId },
          include: { members: true },
        });
        if (!channel || channel.kind !== "group" || channel.archivedAt) {
          throw new ApiError(404, "group_not_found", "Active group not found");
        }
        const reply = input.replyToMessageId
          ? await tx.channelMessage.findFirst({
              where: { id: input.replyToMessageId, channelId },
            })
          : null;
        if (input.replyToMessageId && !reply) {
          throw new ApiError(404, "reply_target_not_found", "Reply target was not found");
        }
        await tx.idempotencyRecord.create({
          data: {
            scope,
            key: input.clientId,
            requestHash,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000),
          },
        });
        await lockQuestions(tx, channelId);
        const questionScopeId = questionScopeForReply(input.isFork, reply);
        await dismissQuestions(tx, channelId, questionScopeId, "moved-on");
        const sourceMachineId = input.sourceMachineId && await tx.hostMachine.findUnique({ where: { machineId: input.sourceMachineId }, select: { machineId: true } }) ? input.sourceMachineId : undefined;
        if (input.timeZone) await this.messaging.updateUserTimeZone(tx, { detected: input.timeZone });
        if (input.location) await recordUserLocation(tx, input.location);
        const address = await nextMessageAddress(tx, channelId, "user");
        const message = await tx.channelMessage.create({
          data: {
            channelId,
            sender: "user",
            clientId: input.clientId,
            content: input.content,
            metadata: {
              type: "text",
              address,
              ...(sourceMachineId ? { sourceMachineId } : {}),
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
              ...(reply ? { replyTo: reply.id } : {}),
              ...(input.richText ? { richText: input.richText } : {}),
              ...(input.isFork ? { branched: true, questionScopeId } : {}),
              ...(input.timeZone ? { timeZone: input.timeZone } : {}),
            },
          },
        });
        await this.messaging.scheduleTranscriptProjection(
          tx,
          channel.members.map((member) => member.botId)
        );
        supersededRunIds = await supersedeGroupUserTurns(tx, channelId, message.id);
        const round = await this.messaging.createGroupRound(tx, {
          channelId,
          triggerMessageId: message.id,
          initiatorBotId: null,
        });
        await tx.channel.update({
          where: { id: channelId },
          data: { updatedAt: new Date() },
        });
        await appendEvent(tx, "channel.message.accepted", message.id, {
          channelId,
          messageId: message.id,
          roundId: round.id,
        });
        const accepted = { message, round };
        await tx.idempotencyRecord.update({
          where: { scope_key: { scope, key: input.clientId } },
          data: { status: "completed", response: toJson(accepted) },
        });
        return accepted;
      });
      this.afterDurableAcceptance("group message round advancement", async () => {
        // The durable cancellation fence already prevents stale publication.
        // Stop the runtime too, without holding the acceptance transaction open.
        await Promise.allSettled(supersededRunIds.map((runId) =>
          this.computerFetch(COMPUTER_API_PATHS.turnCancel(runId), { method: "POST" })
        ));
        await this.messaging.advanceRound(response.round.id);
      });
      return serialize(response);
    }));

  reactToMessage = (messageId: string, input: ReactToChannelMessageInput) =>
    serviceEffect(async () => {
      const scope = `channel-message:${messageId}:user-reaction`;
      const requestHash = hashRequest(input);
      const existing = await this.prisma.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.clientId } },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new ApiError(409, "idempotency_conflict", "Reaction idempotency key changed");
        }
        if (existing.response) {
          const message = await this.prisma.channelMessage.findUnique({
            where: { id: messageId },
          });
          if (!message) throw new ApiError(404, "message_not_found", "Message was not found");
          return {
            ...(serialize(existing.response) as Omit<ReactToChannelMessageView, "message">),
            message: channelMessageView(message),
          };
        }
        throw new ApiError(409, "request_in_progress", "This reaction is already being applied");
      }

      const response = await this.prisma.$transaction(async (tx) => {
        // Serialize the read/toggle/write and receipt check for this message.
        // Each tap must see the user's current selection; a retried tap must
        // return its original receipt rather than toggle again or hit P2002.
        await tx.$queryRaw`SELECT id FROM "ChannelMessage" WHERE id = ${messageId}::uuid FOR UPDATE`;
        const message = await tx.channelMessage.findUnique({
          where: { id: messageId },
          include: {
            channel: { include: { members: { select: { botId: true } } } },
            senderBot: true,
          },
        });
        if (!message || message.channel.archivedAt) {
          throw new ApiError(404, "message_not_found", "Message was not found");
        }
        const receipt = await tx.idempotencyRecord.findUnique({
          where: { scope_key: { scope, key: input.clientId } },
        });
        if (receipt) {
          if (receipt.requestHash !== requestHash)
            throw new ApiError(409, "idempotency_conflict", "Reaction idempotency key changed");
          if (!receipt.response)
            throw new ApiError(409, "request_in_progress", "This reaction is already being applied");
          return { ...(serialize(receipt.response) as Omit<ReactToChannelMessageView, "message">), message: channelMessageView(message) };
        }
        await tx.idempotencyRecord.create({
          data: {
            scope,
            key: input.clientId,
            requestHash,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000),
          },
        });

        const metadata = metadataRecord(message.metadata);
        const reactions = Array.isArray(metadata.reactions)
          ? metadata.reactions.filter(
              (reaction): reaction is { by: string; emoji: string } =>
                Boolean(reaction) &&
                typeof reaction === "object" &&
                !Array.isArray(reaction) &&
                typeof (reaction as Record<string, unknown>).by === "string" &&
                typeof (reaction as Record<string, unknown>).emoji === "string"
            )
          : [];
        const removed = reactions.some(
          (reaction) => reaction.by === "me" && reaction.emoji === input.emoji
        );
        // One current tapback per user: a different emoji replaces theirs,
        // and tapping their selected emoji clears it. Also normalize legacy
        // messages that stored several user emojis without touching other actors.
        const next = reactions.filter((reaction) => reaction.by !== "me");
        if (!removed) next.push({ by: "me", emoji: input.emoji });
        if (next.length > 0) metadata.reactions = next;
        else delete metadata.reactions;
        const updatedMessage = await tx.channelMessage.update({
          where: { id: message.id },
          data: { metadata: toJson(metadata) },
        });

        if (input.timeZone) await this.messaging.updateUserTimeZone(tx, { detected: input.timeZone });
        let runId: string | null = null;
        if (
          !removed &&
          message.sender === "agent" &&
          message.senderBot &&
          message.channel.members.some(member => member.botId === message.senderBotId) &&
          ["active", "provisioning"].includes(message.senderBot.status)
        ) {
          const wake = await this.messaging.enqueueWake(tx, {
            botId: message.senderBot.id,
            channelId: message.channelId,
            origin: "user",
            type: "user.reaction",
            // The reaction quotes text the posting run wrote, so it goes back to that run's
            // session and limits rather than into the owner's own chat session.
            continuesRunId: message.sourceRunId,
            content: formatUserReactionPrompt(input.emoji, message.content),
            clientId: `reaction:${message.id}:${input.clientId}`,
            priority: PRIORITY.user,
            occurredAt: new Date(),
          });
          runId = wake.run.id;
        }
        await this.messaging.scheduleTranscriptProjection(
          tx,
          message.channel.members.map((member) => member.botId)
        );

        const result = {
          messageId: message.id,
          emoji: input.emoji,
          reacted: !removed,
          removed,
          runId,
        };
        await appendEvent(tx, "channel.message.user_reaction", message.id, result);
        await tx.idempotencyRecord.update({
          where: { scope_key: { scope, key: input.clientId } },
          data: { status: "completed", response: toJson(result) },
        });
        return { ...result, message: channelMessageView(updatedMessage) };
      });
      return serialize(response);
    });

  private afterDurableAcceptance(label: string, operation: () => Promise<void>): void {
    void operation().catch((cause) => {
      // The accepted message and its inbox/round state are already committed.
      // Startup recovery and queue retry remain authoritative for follow-up work.
      console.error(label, cause);
    });
  }

  /**
   * A priority message supersedes a run that no user started; a typed message (byUser)
   * supersedes any run, as in the reference, and its cut-off calls say the user interrupted them.
   */
  async interruptRun(runId: string, byUser = false, carriesRecovery = false): Promise<void> {
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      include: { inboxEvents: { select: { payload: true }, take: 1 } },
    });
    if (
      !run ||
      (run.origin === "user" && !byUser) ||
      !["queued", "running"].includes(run.status)
    ) {
      return;
    }
    try {
      const response = await this.computerFetch(COMPUTER_API_PATHS.turnCancel(runId), {
        method: "POST",
        ...(byUser ? { body: JSON.stringify({ reason: "user_message", recovery: carriesRecovery && recoveryShaped(run) }) } : {}),
      });
      if (!response.ok) return;
      await this.prisma.$transaction(async (tx) => {
        const interrupted = await tx.run.updateMany({
          where: {
            id: runId,
            ...(byUser ? {} : { origin: { not: "user" } }),
            status: { in: ["queued", "running"] },
          },
          data: {
            status: "cancelled",
            error: {
              code: "priority_peer_interrupt",
              message: byUser ? "superseded by a new user message" : "superseded by a priority agent message",
            },
          },
        });
        if (interrupted.count > 0) {
          await appendEvent(tx, "run.priority_interrupted", runId, { runId });
        }
      });
    } catch {
      // The priority wake remains durable if the previous turn ended during cancellation.
    }
  }

  private async normalizeMessageAttachments(input: SendMessageInput): Promise<SendMessageInput> {
    if (!input.attachments?.length) return input;

    const assets = this.assetStore();
    return { ...input, attachments: await assets.normalizeRefs(input.attachments) };
  }

  /**
   * A send carrying a voice note has no delivery record until it is transcribed and accepted,
   * which can take a while. Until then its delivery status is pending, not unknown, so a
   * client does not resend or restore what the server is still working on.
   */
  private async whileVoiceNote<T>(scope: string, input: SendMessageInput, send: () => Promise<T>): Promise<T> {
    if (!input.voiceNote) return send();
    const key = `${scope}\n${input.clientId}`;
    this.transcribing.set(key, (this.transcribing.get(key) ?? 0) + 1);
    try {
      return await send();
    } finally {
      const left = (this.transcribing.get(key) ?? 1) - 1;
      if (left > 0) this.transcribing.set(key, left);
      else this.transcribing.delete(key);
    }
  }

  private assetStore(): AssetStore {
    const assets = this.assets ?? this.messaging.assets;
    if (!assets) {
      throw new ApiError(503, "asset_store_unavailable", "Attachments are temporarily unavailable");
    }
    return assets;
  }

  /**
   * A voice note becomes text before the message is accepted: its transcript follows any
   * typed text, and the audio itself is not kept on the message. The request hash covers the
   * recording's reference as sent, so a retry with the same client ID matches however it is
   * transcribed, and an accepted retry is answered before the recording is looked up.
   */
  private async withVoiceTranscript(input: SendMessageInput): Promise<SendMessageInput> {
    if (!input.voiceNote) return input;
    if (!this.transcribeVoiceNote) {
      throw new ApiError(503, "voice_notes_unavailable", "Voice notes are temporarily unavailable");
    }
    const [voiceNote] = await this.assetStore().normalizeRefs([input.voiceNote]);
    const transcript = await this.transcribeVoiceNote(voiceNote!);
    const { voiceNote: _voiceNote, richText: _richText, ...rest } = input;
    // Rich text mirrors the typed text only; the plain content is what carries the transcript.
    return { ...rest, content: appendVoiceTranscript(input.content, transcript) };
  }
}

export {
  formatDirectMentionContext,
  formatUserPrompt,
} from "./channel/formatting";
