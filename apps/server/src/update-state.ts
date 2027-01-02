import { createHash } from "node:crypto";
import { Schema } from "effect";
import { normalizeMainToolArguments } from "@openteam/contracts/reference-main-parsers";
import {
  ApiError,
  memoryLocation,
  suppressesMemoryLearning,
  DisconnectChannelToolInput,
  resolveBotAvatarColorName,
  routineEmailAddress,
  routineEmailTriggers,
  routineIMessageTriggers,
  routineWebhookTriggers,
  ROUTINE_WEBHOOK_HISTORY_LIMIT,
  STATE_TOOL_TARGETS,
  type StateToolName,
  type RoutineEmailMailbox,
  UpdateAvatarToolInput,
  UpdateMemoryToolInput,
  UpdateProfileToolInput,
  UpdateRoutineToolInput,
  UpdateSkillToolInput,
  type UpdateStateInput,
} from "@openteam/contracts";
import type { Prisma, PrismaClient } from "@openteam/db";
import {
  appendAgentTimelineEvent,
  automationContextRunId,
  containsMemorySecret,
  normalizeMemoryContent,
  peerOfRun,
  tidyMemoryContent,
  unescapeMemoryText,
  type AgentDataStore,
  type RoutineService,
  type TimelineEventWakeHost,
} from "@openteam/messaging";
import { readRoutineWebhookStatus } from "./services/routine-webhooks";

const requiredText = (
  value: string | undefined,
  field: string,
  tool: StateToolName,
  action: string
): string => {
  const text = value?.trim();
  if (!text) {
    throw new ApiError(400, "state_field_required", `${tool} ${action} requires ${field}`);
  }
  return text;
};

/** The reference's state refusal: a normal result the model reads as "Not saved: <reason>". */
const refused = (target: string, action: string, reason: string) => ({ target, action, refused: reason });

const stateError = (tool: StateToolName, action: string): never => {
  throw new ApiError(400, "state_action_invalid", `${tool} does not support action=${action}`);
};

const PROFILE_FIELDS = ["name", "description", "title", "avatar_shape", "avatar_color"] as const;
const OTHER_WRITER_FORGET_RULE =
  "Remove it only when the owner asks in a message typed in a direct chat or in the first round of a group conversation.";
const OTHER_WRITER_FORGET_HOW = "Forget it with its id from RecallMemory and its exact text.";
// Store refusals the model can act on are results it reads, not failed calls.
const MEMORY_REFUSAL_CODES = new Set(["memory_fact_too_long", "memory_fact_other_writer"]);

// Receipts outlive forgotten facts. Store only the outcome and generic guidance.
// On replay the caller must first supply the exact same arguments and run ID.
function stateReply(input: UpdateStateInput, receipt: Record<string, unknown>) {
  if (input.target !== "memory" || receipt.refused || !input.type || !input.fact) return receipt;
  const { decodedPrompt, ...outcome } = receipt;
  const fact = normalizeMemoryContent(decodedPrompt ? unescapeMemoryText(tidyMemoryContent(input.fact)) : input.fact);
  if (input.action === "write") return { ...outcome, fact, path: memoryLocation(input.type, input.path).path };
  if (input.action === "replace") return { ...outcome, fact, content: fact };
  return { ...outcome, fact };
}

const SETTINGS_FIELDS = ["notify_on_updates", "drafting_disabled"] as const;
const DRAFTING_OFF_NEEDS_THE_USER =
  'only the user can turn drafts off. Nothing was changed. Tell them to click "Disable drafts for this Bot" on a draft card.';
// A routine run may pause or delete routines, but anything else waits for a conversation.
const ROUTINE_RUN_REFUSALS = {
  create: "a routine run cannot create another routine. Tell the user what you wanted to schedule and let them ask for it in a conversation.",
  unverified: "a routine run cannot update a routine when the routine that started it cannot be verified. Tell the user what you wanted to change and let them ask for it in a conversation.",
  update: "a routine run can only update the routine that started it. Tell the user what you wanted to change and let them ask for it in a conversation.",
  enable: "a routine run cannot enable a routine. Tell the user what you wanted to resume and let them ask for it in a conversation.",
};

const stateToolArguments = {
  UpdateMemory: UpdateMemoryToolInput,
  UpdateRoutine: UpdateRoutineToolInput,
  UpdateSkill: UpdateSkillToolInput,
  UpdateProfile: UpdateProfileToolInput,
  UpdateAvatar: UpdateAvatarToolInput,
  DisconnectChannel: DisconnectChannelToolInput,
} satisfies Record<StateToolName, Schema.Schema.AnyNoContext>;

const eventPayload = (value: Record<string, unknown>): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

export class DurableStateService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly routines: RoutineService,
    private readonly agentData: AgentDataStore,
    private readonly timelineHost: TimelineEventWakeHost,
    private readonly listEmailMailboxes = async (): Promise<RoutineEmailMailbox[]> => []
  ) {}

  /** Run one state tool call as an update of its fixed target. */
  async executeTool(
    botId: string,
    callId: string,
    tool: StateToolName,
    args: unknown,
    runId: string | null = null
  ): Promise<Record<string, unknown>> {
    if (tool === "UpdateMemory") {
      // Record intent independently of validation and the mutation transaction. Even
      // a malformed request or a rolled-back correction must stay out of both reviews.
      if (runId && suppressesMemoryLearning(args))
        await this.agentData.suppressMemoryLearning(botId, runId);
      args = normalizeMainToolArguments(tool, args);
    }
    const schema: Schema.Schema.AnyNoContext = stateToolArguments[tool];
    const decoded = Schema.decodeUnknownSync(schema)(args);
    if (tool === "UpdateRoutine" && decoded.action === "mailboxes")
      return { target: "routine", action: "mailboxes", mailboxes: await this.listEmailMailboxes() };
    const input: Partial<UpdateStateInput> = decoded;
    const run = (state: UpdateStateInput, key = callId) => this.execute(botId, key, state, runId, tool);
    if (tool === "DisconnectChannel") return run({ ...input, target: "channel", action: "disconnect" });
    if (tool === "UpdateRoutine" && input.action === "get") return this.readRoutine(botId, runId, input.id);
    if (tool !== "UpdateProfile") return run({ ...input, target: STATE_TOOL_TARGETS[tool], action: input.action! });
    // Profile and settings are separate state. When both change, the settings half is
    // its own idempotent update under a derived call id.
    const passed = (fields: readonly (keyof UpdateStateInput)[]) =>
      Object.fromEntries(fields.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]));
    const profile: UpdateStateInput = { ...passed(PROFILE_FIELDS), target: "profile", action: "set" };
    const settings: UpdateStateInput = { ...passed(SETTINGS_FIELDS), target: "settings", action: "set" };
    const changesSettings = SETTINGS_FIELDS.some((field) => input[field] !== undefined);
    if (!changesSettings || PROFILE_FIELDS.every((field) => input[field] === undefined))
      return run(changesSettings ? settings : profile);
    const saved = await run(profile);
    if (typeof saved.refused === "string") return saved;
    try {
      return { ...saved, settings: await run(settings, `${callId}:settings`) };
    } catch (error) {
      // The profile change stands; report the settings that did not save.
      return { ...saved, settings_error: error instanceof Error ? error.message : String(error) };
    }
  }

  async execute(
    botId: string,
    callId: string,
    input: UpdateStateInput,
    runId: string | null,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    await this.agentData.reconcileBot(botId);
    const bot = await this.prisma.bot.findUnique({ where: { id: botId } });
    if (!bot || bot.status !== "active") {
      throw new ApiError(404, "bot_not_found", "Active bot not found");
    }
    const scope = `state:${botId}`;
    // Replaying a call id in a different wake must not reuse an owner's
    // private receipt or bypass this turn's learning suppression.
    const requestHash = createHash("sha256")
      .update(JSON.stringify(input.target === "memory" && runId ? { input, runId } : input))
      .digest("hex");
    const where = { scope_key: { scope, key: callId } };
    const receipt = { scope, key: callId, requestHash, expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000) };
    const existing = await this.prisma.idempotencyRecord.findUnique({ where });
    const replay = (row: typeof existing) => {
      if (row && row.requestHash !== requestHash)
        throw new ApiError(409, "state_call_conflict", `This ${tool} call id was already used with different arguments`);
      if (row?.status === "completed" && row.response)
        return stateReply(input, row.response as Record<string, unknown>);
      throw new ApiError(409, "state_call_in_progress", `This ${tool} call is in progress. Retry the same call id.`);
    };
    if (existing && (input.target === "memory" || existing.status === "completed" || existing.requestHash !== requestHash))
      return replay(existing);

    const complete = async (tx: Prisma.TransactionClient, result: Record<string, unknown>) => {
      await tx.event.create({
        data: {
          topic: "bot.state.updated",
          entityId: botId,
          payload: eventPayload({
            botId, callId, target: input.target, action: input.action,
            ...(input.target === "memory" ? {} : { result }),
          }),
        },
      });
      await tx.idempotencyRecord.update({
        where, data: { status: "completed", response: eventPayload(result) },
      });
    };

    if (input.target === "memory") {
      // A crash must leave either no change or a completed, content-free receipt.
      // ON CONFLICT waits for a concurrent winner without aborting our transaction.
      const result = await this.prisma.$transaction(async (tx) => {
        const claim = await tx.idempotencyRecord.createMany({ data: [receipt], skipDuplicates: true });
        if (!claim.count) return replay(await tx.idempotencyRecord.findUnique({ where }));
        const outcome = await this.memory(tx, botId, input, runId, tool);
        await complete(tx, outcome);
        return stateReply(input, outcome);
      });
      await this.agentData.projectBot(botId);
      return result;
    }

    if (!existing) {
      const claim = await this.prisma.idempotencyRecord.createMany({ data: [receipt], skipDuplicates: true });
      if (!claim.count) return replay(await this.prisma.idempotencyRecord.findUnique({ where }));
    }
    try {
      const result = await this.mutate(botId, callId, runId, input, tool);
      await this.agentData.projectBot(botId);
      await this.prisma.$transaction(tx => complete(tx, result));
      return result;
    } catch (error) {
      await this.prisma.idempotencyRecord.deleteMany({
        where: { scope, key: callId, status: "processing", requestHash },
      });
      throw error;
    }
  }

  private async mutate(
    botId: string,
    callId: string,
    runId: string | null,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    switch (input.target) {
      case "memory":
        throw new Error("Memory changes require a transactional receipt");
      case "routine": {
        if (!["create", "update", "pause", "resume", "delete"].includes(input.action)) {
          return stateError(tool, input.action);
        }
        const { owner, group, firing, inRun } = await this.routineContext(botId, runId);
        if (inRun) {
          const own = input.id === firing?.id || input.id === firing?.slug;
          const refused =
            input.action === "create" ? ROUTINE_RUN_REFUSALS.create
            : input.action === "resume" ? ROUTINE_RUN_REFUSALS.enable
            : input.action !== "update" || input.id === undefined ? undefined
            : !firing ? ROUTINE_RUN_REFUSALS.unverified
            : !own ? ROUTINE_RUN_REFUSALS.update
            : input.enabled === true ? ROUTINE_RUN_REFUSALS.enable
            : undefined;
          if (refused) return { target: "routine", action: input.action, refused };
        }
        if (input.action === "create" || input.action === "update") {
          for (const { machineId } of routineIMessageTriggers(input.trigger)) {
            const mac = await this.prisma.hostMachine.findFirst({
              where: { machineId, enabled: true, transport: "relay", messagesEnabled: true },
              select: { messagesPermissions: true, supportsIncomingIMessages: true },
            });
            if (mac && !mac.supportsIncomingIMessages)
              return refused("routine", input.action, "Update OpenTeam on this Mac or choose a Mac from ListMachines that supports incoming iMessage routines.");
            if (!(mac?.messagesPermissions as { fullDiskAccess?: boolean } | null)?.fullDiskAccess)
              return refused("routine", input.action, "Choose a Mac from ListMachines with Messages enabled and permission to read its Messages database.");
          }
          const emailTriggers = routineEmailTriggers(input.trigger).filter((trigger) => trigger.type !== "email");
          if (emailTriggers.length) {
            const mailboxes = await this.listEmailMailboxes();
            const allConnected = emailTriggers.every((trigger) => mailboxes.some((mailbox) =>
              mailbox.id === trigger.mailboxId.toLowerCase() &&
              mailbox.inbox === routineEmailAddress(trigger.inbox) &&
              mailbox.provider === (trigger.type === "gmail" ? "gmail" : "email")
            ));
            if (!allConnected) return refused("routine", input.action, "Choose a connected mailbox of the requested type from UpdateRoutine mailboxes.");
          }
        }
        const routine = await this.routines.mutateOwner(owner, callId, runId, {
          action: input.action as "create" | "update" | "pause" | "resume" | "delete",
          id: input.id,
          name: input.name,
          prompt: input.prompt,
          schedule: input.schedule,
          trigger: input.trigger,
          enabled: input.enabled,
        }).catch((error: unknown) => {
          if (!(error instanceof ApiError)) throw error;
          if (error.code === "routine_schedule_too_frequent")
            return { target: "routine", action: input.action, refused: error.message };
          if (error.code !== "routine_not_found") throw error;
          if (input.action === "pause" || input.action === "delete")
            return { target: "routine", action: input.action, refused: `no routine with folder "${input.id}" exists.` };
          throw new ApiError(404, "routine_not_found", `no routine with folder "${input.id}" exists. List the automations folder, then pass its id.`);
        });
        if (typeof routine.refused === "string") return routine;
        return {
          ...routine,
          owner: { ...owner, ...(group ? { name: group.name } : {}) },
          // Outside a routine run, a saved routine is summarized for the user.
          ...(!inRun && ["create", "update"].includes(input.action) ? { delivery_nudge: true } : {}),
        };
      }
      case "skill":
        return this.skill(botId, input, tool);
      case "profile":
        return this.profile(botId, callId, input, tool);
      case "settings":
        return this.settings(botId, input, tool);
      case "channel":
        return this.channel(botId, input, tool);
      case "avatar":
        return this.avatar(botId, input, tool);
    }
  }

  /** Whose routines this call reaches, and in a routine run, the routine that started it. */
  private async routineContext(botId: string, runId: string | null) {
    const run = runId ? await this.prisma.run.findFirst({ where: { id: runId, botId }, select: {
      id: true, channelId: true, origin: true, inboxEvents: { take: 1, select: { payload: true } },
    } }) : null;
    const group = run?.channelId ? await this.prisma.channel.findFirst({ where: {
      id: run.channelId, kind: "group", archivedAt: null, members: { some: { botId } },
    }, select: { id: true, name: true } }) : null;
    const owner = group ? { kind: "group" as const, id: group.id } : { kind: "bot" as const, id: botId };
    const inRun = run?.origin === "routine";
    const firing = inRun ? (await this.prisma.routineExecution.findUnique({
      where: { runId: automationContextRunId(run.id, run.inboxEvents[0]?.payload) },
      select: { routine: { select: { id: true, slug: true } } },
    }))?.routine : undefined;
    return { owner, group, firing, inRun };
  }

  /** Read the definition and recent outcomes for an owned routine. */
  private async readRoutine(botId: string, runId: string | null, id: string | undefined): Promise<Record<string, unknown>> {
    if (!id) throw new ApiError(400, "state_field_required", "'id' is required for routine get.");
    // Routine files the bot edited directly are read back first.
    await this.agentData.reconcileBot(botId);
    const { owner, firing, inRun } = await this.routineContext(botId, runId);
    if (inRun && id !== firing?.id && id !== firing?.slug)
      return { target: "routine", action: "get", refused: "a routine run can only read the routine that started it." };
    const routine = await this.routines.detailOwner(owner, id).catch((error: unknown) => {
      if (error instanceof ApiError && error.code === "routine_not_found")
        throw new ApiError(404, "routine_not_found", `no routine with folder "${id}" exists. Your routines and their folder ids are in the latest <automation_status> reminder.`);
      throw error;
    });
    const [runs, webhook] = await Promise.all([
      this.routines.executionsOwner(owner, routine.id, ROUTINE_WEBHOOK_HISTORY_LIMIT),
      routineWebhookTriggers(routine.trigger).length
        ? readRoutineWebhookStatus(this.prisma, routine.id)
        : null,
    ]);
    return {
      target: "routine", action: "get", id: routine.id, folder: routine.folder, name: routine.name,
      enabled: routine.enabled, schedule: routine.schedule, trigger: routine.trigger, prompt: routine.prompt,
      recent_runs: runs.map((run) => ({
        id: run.id, kind: run.kind, status: run.status, scheduled_at: run.scheduledFor,
        started_at: run.startedAt, completed_at: run.completedAt,
      })),
      ...(webhook ? { webhook } : {}),
      ...(routine.validationError ? { validation_error: routine.validationError } : {}),
    };
  }

  private async memory(
    tx: Prisma.TransactionClient,
    botId: string,
    input: UpdateStateInput,
    runId: string | null,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action !== "write" && input.action !== "forget" && input.action !== "replace") {
      return stateError(tool, input.action);
    }
    const fact = requiredText(input.fact, "fact", tool, input.action);
    const type = input.type;
    if (!type)
      throw new ApiError(400, "state_field_required", `${tool} ${input.action} requires type`);
    let location: ReturnType<typeof memoryLocation>;
    try {
      // An id already names the file, so a correction need not repeat its path.
      const named =
        input.action !== "write" && input.path === undefined && input.id && (type === "workstream" || type === "world")
          ? await this.agentData.memoryFactPath(botId, input.id, tx)
          : undefined;
      location = memoryLocation(type, input.path ?? named);
    } catch (error) {
      // With no path given, the id was to name the file: say what it names instead.
      if (input.action === "replace" && input.path === undefined && input.id && (type === "workstream" || type === "world"))
        throw await this.agentData.memoryReplaceRefusal(botId, input.id, "agent", tx);
      throw new ApiError(400, "invalid_memory_path", (error as Error).message);
    }
    const { scope, path } = location;
    const refuse = (reason: string) => ({ target: "memory", action: input.action, type, refused: reason });
    const refusedByStore = (error: unknown) => {
      if (error instanceof ApiError && MEMORY_REFUSAL_CODES.has(error.code)) return refuse(error.message);
      throw error;
    };
    const run = runId
      ? await tx.run.findFirst({
          where: { id: runId, botId },
          select: {
            channelId: true,
            origin: true,
            delivery: { select: { round: { select: { triggerMessage: { select: { senderBotId: true } } } } } },
          },
        })
      : null;
    // Work a peer turn started keeps that peer's limits when it resumes.
    const origin = run && (await peerOfRun(tx, botId, runId)) ? "agent" : run?.origin;
    if (input.action !== "forget" && (containsMemorySecret(fact) || containsMemorySecret(input.path ?? ""))) {
      return refuse("Keep credentials, payment and contact details out of memory. Use a secure form when a page needs them. On iPhone, choose “Save nonsecret info for future forms” to store eligible contact fields in the form vault.");
    }
    if (type === "behavior" && (origin === "agent" || run?.delivery?.round.triggerMessage.senderBotId)) {
      return refuse("A message from another assistant cannot change your standing rules.");
    }
    const groupForget = scope === "user" && input.action === "forget" && origin === "group" &&
      await this.agentData.ownerGroupTurn(botId, runId, tx);
    if (scope === "user" && !groupForget && ((runId && !run) || await this.agentData.isSharedConversation(botId, run?.channelId, origin, tx))) {
      return refuse("Shared profile edits require the owner's direct chat. A group allows only forgetting on the owner's own turn.");
    }
    if (input.action === "forget") {
      const removed = await this.agentData.forgetMemory(botId, {
        scope,
        path,
        fact,
        ownerRunId: runId ?? undefined,
        // Erase unfiled copies of the same profile fact as well.
        ...(scope === "user" ? { aliasPath: "" } : {}),
        ...(scope === "user" && input.id ? { sharedId: input.id } : {}),
      }, tx).catch(refusedByStore);
      if ("refused" in removed) return removed;
      // Text the database cannot hold, and nothing else, is no fact to look for.
      if (!removed.content) throw new ApiError(400, "state_field_required", `${tool} ${input.action} requires fact`);
      // The store already kept this turn out of automatic learning.
      const refusedForget = (reason: string) => ({ target: "memory", action: "forget", type, refused: reason });
      if (!removed.forgotten && removed.reason === "owner_turn_required")
        return refusedForget(`another assistant recorded that fact. ${OTHER_WRITER_FORGET_RULE}`);
      // The text is recorded, by another writer: its text alone does not remove it.
      if (!removed.forgotten && removed.otherCopy)
        return refusedForget(`another assistant recorded that fact, so removing it takes its id from RecallMemory as well as its exact text. ${OTHER_WRITER_FORGET_RULE}`);
      // The text is recorded, in another file.
      if (!removed.forgotten && removed.elsewhere?.length) {
        return refusedForget(
          "the same text is recorded in a different memory file. Call RecallMemory for its type and path, then repeat the forget there."
        );
      }
      return {
        target: "memory",
        action: "forget",
        type,
        forgotten: removed.forgotten,
        ...(removed.content !== normalizeMemoryContent(fact) ? { decodedPrompt: true } : {}),
        // This bot's own copy went; the other writer's needs the owner's request.
        ...(removed.reason
          ? { note: `Another assistant's copy remains. ${OTHER_WRITER_FORGET_RULE}` }
          : removed.otherCopy
            ? { note: `Another assistant's copy remains. ${OTHER_WRITER_FORGET_RULE} ${OTHER_WRITER_FORGET_HOW}` }
            : {}),
      };
    }
    if (input.action === "replace") {
      const id = requiredText(input.id, "id", tool, input.action);
      const outcome = await this.agentData
        .replaceMemory(botId, { ...location, id, fact }, { source: "tool", ...(runId ? { turnId: runId } : {}) }, tx)
        .catch(refusedByStore);
      if ("refused" in outcome) return outcome;
      const { otherCopy, saved, id: revisionId, logicalId, supersededId } = outcome;
      return {
        target: "memory",
        action: "replace",
        type,
        saved,
        id: revisionId,
        logicalId,
        supersededId,
        // Only this bot's copy was superseded: recall still shows the other writer's.
        ...(otherCopy
          ? { note: `Your previous fact is superseded, but another assistant's copy of it remains and is still recalled. ${OTHER_WRITER_FORGET_RULE} ${OTHER_WRITER_FORGET_HOW}` }
          : {}),
      };
    }
    const saved = await this.agentData
      .writeMemory(botId, { ...location, fact }, { source: "tool", ...(runId ? { turnId: runId } : {}) }, tx)
      .catch(refusedByStore);
    if ("refused" in saved) return saved;
    // Text the database cannot hold, and nothing else, is no fact to save.
    if (saved.reason === "empty") throw new ApiError(400, "state_field_required", `${tool} ${input.action} requires fact`);
    return {
      target: "memory",
      action: "write",
      type,
      id: saved.logicalId,
      saved: saved.saved,
      // A duplicate names the fact that already holds the text.
      ...(saved.existingId ? { existing_id: saved.existingId } : {}),
    };
  }

  private async skill(
    botId: string,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action === "delete") {
      const id = requiredText(input.id, "id", tool, input.action);
      if (!(await this.agentData.deleteSkill(botId, id)))
        return refused("skill", "delete", `no skill with id "${id}" exists, or it is a managed or plugin skill, which cannot be deleted.`);
      return { target: "skill", action: "delete", id, deleted: true };
    }
    if (input.action !== "write") return stateError(tool, input.action);

    const missing = `no skill with id "${input.id}" exists, or the new fields were invalid. Managed and plugin skills cannot be edited.`;
    const [name, description, body] = [input.name, input.description, input.body].map((value) => value?.trim());
    if (!name || !description || !body)
      return refused("skill", "write", input.id === undefined
        ? "the skill could not be saved. A name, a one-line description, and a non-empty body are all required."
        : missing);
    const saved = await this.agentData.writeSkill(botId, { id: input.id, name, description, body }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Skill not found") return null;
      throw error;
    });
    if (!saved) return refused("skill", "write", missing);
    return {
      target: "skill",
      action: "write",
      id: saved.id,
      name: saved.name,
      saved: true,
    };
  }

  private async profile(
    botId: string,
    callId: string,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action !== "set") return stateError(tool, input.action);
    if (PROFILE_FIELDS.every((field) => input[field] === undefined))
      return refused("profile", "set", "nothing to change. Pass at least one of name, description, title, avatar_shape, or avatar_color.");
    if (input.name !== undefined && !input.name.trim()) return refused("profile", "set", "a blank name is not allowed.");
    const name = input.name?.trim();
    // A name is printed inside other bots' prompts and lists. It stays one line.
    if (name !== undefined && /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))
      return refused("profile", "set", "a name must be a single line. Line breaks, tabs and other control characters are not allowed.");
    const description = input.description?.trim();
    const bot = await this.agentData.mutateBotFiles(botId, ["profile"], async (tx) => {
      const previous = await tx.bot.findUniqueOrThrow({ where: { id: botId } });
      const updated = await tx.bot.update({
        where: { id: botId },
        data: { name, description, title: input.title, icon: input.avatar_shape, color: input.avatar_color === undefined ? undefined : resolveBotAvatarColorName(input.avatar_color) },
        select: { id: true, name: true, description: true, title: true, icon: true, color: true },
      });
      if (name) {
        await tx.channel.updateMany({
          where: { directKey: `bot:${botId}` },
          data: { name },
        });
      }
      if (previous.name && name && previous.name !== name) {
        await appendAgentTimelineEvent(tx, this.timelineHost, {
          botId,
          clientId: `profile-state:${callId}`,
          event: { type: "name-changed", from: previous.name, to: name },
        });
      }
      return updated;
    });
    return {
      target: "profile",
      action: "set",
      name: bot.name,
      description: bot.description,
      title: bot.title,
      avatar_shape: bot.icon,
      avatar_color: bot.color,
      updated: true,
    };
  }

  private async settings(
    botId: string,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action !== "set") return stateError(tool, input.action);
    // Drafts are turned off from a draft card by the user; the bot can only turn them back on.
    if (input.drafting_disabled === true) return refused("settings", "set", DRAFTING_OFF_NEEDS_THE_USER);
    if (SETTINGS_FIELDS.every((field) => input[field] === undefined))
      return refused("settings", "set", "nothing to change. Pass at least one setting field.");
    const settings = await this.agentData.mutateBotFiles(botId, ["settings"], (tx) =>
      tx.bot.update({
        where: { id: botId },
        data: {
          notificationsEnabled: input.notify_on_updates,
          draftingDisabled: input.drafting_disabled,
        },
        select: {
          notificationsEnabled: true,
          draftingDisabled: true,
        },
      })
    );
    return {
      target: "settings",
      action: "set",
      notify_on_updates: settings.notificationsEnabled,
      drafting_disabled: settings.draftingDisabled,
      updated: true,
    };
  }

  private async channel(
    botId: string,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action !== "disconnect") return stateError(tool, input.action);
    const platform = requiredText(input.platform, "platform", tool, input.action).toLowerCase();
    const state = await this.prisma.botConnectorState.findUnique({ where: { botId_platform: { botId, platform } } });
    if (!state?.connected) return { ...refused("channel", "disconnect", `${platform} is not connected.`), platform };
    const disconnectedAt = new Date();
    await this.prisma.botConnectorState.upsert({
      where: { botId_platform: { botId, platform } },
      create: { botId, platform, connected: false, disconnectedAt },
      update: { connected: false, disconnectedAt },
    });
    await this.agentData.writeConnectorFile(botId, platform);
    return {
      target: "channel",
      action: "disconnect",
      platform,
      disconnected: true,
    };
  }

  private async avatar(
    botId: string,
    input: UpdateStateInput,
    tool: StateToolName
  ): Promise<Record<string, unknown>> {
    if (input.action === "clear") {
      const bot = await this.prisma.bot.findUnique({ where: { id: botId }, select: { avatarPath: true } });
      if (!bot?.avatarPath) return refused("avatar", "clear", "you already have the default picture.");
      await this.agentData.setAvatarFromPath(botId, null);
      return { target: "avatar", action: "clear", cleared: true };
    }
    if (input.action !== "set") return stateError(tool, input.action);
    const supplied = requiredText(input.path, "path", tool, input.action);
    let saved: { path: string | null; resolvedPath: string | null; bytes: number };
    try {
      saved = await this.agentData.setAvatarFromPath(botId, supplied);
    } catch (error) {
      return refused("avatar", "set", error instanceof Error ? error.message : "the picture could not be installed.");
    }
    return {
      target: "avatar",
      action: "set",
      path: saved.path,
      resolved_path: saved.resolvedPath,
      bytes: saved.bytes,
      updated: true,
    };
  }
}
