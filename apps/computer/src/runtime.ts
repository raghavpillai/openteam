import { createModelRuntime } from "./model-runtime";
import { providerIdleFetch } from "./runtime/provider-idle-fetch";
import { checkDraftFollowupDelivery } from "./runtime/draft-followup";
import { prepareCompactionHistory, recoverStagedPiCompaction } from "./runtime/compaction-history";
import type { ComputerInferenceRequest } from "@openteam/contracts/service-protocol";
import { prepareUserImages } from "./runtime/image-input";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { taskProgressBaseInstructions } from "@openteam/contracts/task-progress";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  type ComputerEvent,
  type ComputerTurnRequest,
  defaultServerInferenceSettings,
  formatPiModelRef,
  parsePiModelRef,
  type PiModelRef,
  serverInferenceSettings,
  type PiReasoningLevel,
  SEND_TO_USER_REPLY_NUDGE_PROMPT,
  type ServerInferenceSettings,
} from "@openteam/contracts";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BotAgentStore } from "./bot-agent-store";
import {
  BotCompactionArchiveStore,
  BotCompactionCoordinator,
  type BotMessage,
  botPiPersistReserve,
  type BotSummaryRequest,
  type BotSummaryResult,
  botUserInfoMessage,
  RESUME_RECORDED_INPUT_PROMPT,
} from "./bot-compaction";
import { ComputerEventQueue } from "./computer-event-queue";
import { InferenceProviderService } from "./inference-providers";
import { assertGraphicalModel, requireInferenceModel } from "./inference-models";
import { TurnConflictError, TurnRefusedError } from "./turn-start-errors";
import { decodeInlineImages, loadAttachmentImages } from "./runtime/attachments";
import {
  compactionExtension,
  compactionObservation,
  inferCompaction,
  publishCompaction,
  releaseAdoptedImages,
} from "./runtime/compaction";
import { dropSummarizedImagesFromFile, releaseSummarizedImages } from "./runtime/session-images";
import { textFromContent } from "./runtime/content";
import { graphicalFinalReport } from "./runtime/graphical-completion";
import { attachSession, routeEvent, startAgentMessage } from "./runtime/events";
import { inferenceReasoningOptions, reasoningExtension } from "./runtime/reasoning";
import { withAgentOutputBudget } from "./runtime/output-budget";
import { inferenceMetricsExtension } from "./runtime/inference-metrics";
import { IdleProviderConnections, InferenceProviderConnections } from "./runtime/provider-connections";
import { untrustedResultsExtension } from "./runtime/untrusted-results";
import { extendModelRetries, streamDeadlines } from "./runtime/stream-deadlines";
import { directDynamicToolsExtension } from "./runtime/direct-dynamic-tools";
import { endsOnUndeliveredWork, enrichUserInfo, OUTPUT_LIMIT_REMINDER, owesOutputLimitReminder, reportedRequestComplete } from "./runtime/prompt-context";
import { endTurnHoldExtension, keepHeldTurnOpen } from "./runtime/end-turn-hold";
import { isPromiseVerdictYes, PROMISE_JUDGE_TIMEOUT_MS, promiseJudgeRequest, type PromiseQuestion, typedUserRequest } from "./runtime/promise-hold";
import { prepareDynamicToolCatalog } from "./runtime/catalog-snapshot";
import { pinUserInfo } from "./runtime/user-info-snapshot";
import { DiskPressureMonitor, reminderStepPersisted } from "./runtime/disk-pressure";
import { INSTALL_NOTICE_TYPE, InstallNotice } from "./runtime/install-notice";
import { PROCESS_NOTICE_TYPE, ProcessNotice } from "./runtime/process-notice";

import { defaultTaskConfiguration, parseTaskConfiguration } from "@openteam/contracts/task-configuration";
import {
  assertSessionPath,
  resolvedDisposableSessionPath,
  existingContextSessionPath,
} from "./runtime/session-path";
import { RuntimeTools } from "./runtime/tools";
import { pluginComponentsExtension } from "./runtime/plugin-components";
import type { ActiveTurn, RuntimeImage, TurnStatus } from "./runtime/types";
import { ScreenBroker } from "./screen-broker";

export const REPLY_NUDGE_PROMPT = SEND_TO_USER_REPLY_NUDGE_PROMPT;
export const FINAL_REPLY_REMINDER =
  "<system_reminder>Private assistant text does not reach the user. If your last response contains a result or follow-up the user is still waiting for, deliver it now with SendToUser. If everything they need was already delivered, finish quietly.</system_reminder>";
/** The turn acknowledged the user, did more work, then stopped without saying what came of it. */
export const UNDELIVERED_WORK_REMINDER =
  "<system_reminder>Your turn stopped after work the user has not heard about. Your last SendToUser came before that work, and an acknowledgement does not deliver its result. If the user is waiting on what it found or did, deliver that now with SendToUser. If they already have everything they need, finish quietly.</system_reminder>";
/** A background wake closed its request without telling anyone; later completion wakes for it no longer run. */
export const COMPLETED_REQUEST_REMINDER =
  "<system_reminder>You marked this request complete, but this turn sent the user nothing, and once a request is complete later notices about it no longer reach you. If the user has not been told this outcome yet, tell them now with SendToUser, leading with the concrete result. If they already know, or a routine's delivery instruction says to stay quiet, finish quietly.</system_reminder>";

/** Reply nudges a turn that delivered nothing gets before it settles anyway. */
export const MAX_REPLY_NUDGES = 3;

const isDeliveryOwed = (
  requestSource: NonNullable<ComputerTurnRequest["requestSource"]>
): boolean => ["turn", "handoff-resume", "broadcast", "connector"].includes(requestSource);

export class ComputerRuntime {
  private readonly tools: RuntimeTools;
  get userForms() { return this.tools.userForms; }
  /** A turn or helper is using this bot's desktop, or a form waits on its browser page. */
  async screenBusy(botId: string): Promise<boolean> {
    for (const active of this.activeByRun.values()) if (active.botId === botId || active.screenBotId === botId) return true;
    return this.tools.userForms.waitsOnBrowser(botId).catch(() => true);
  }
  formTabs(botId: string) { return this.tools.userForms.waitingTabs(botId); }
  stopBackgroundShells(botId: string) { return this.tools.stopBackgroundShells(botId); }

  private readonly activeByRun = new Map<string, ActiveTurn>();
  private readonly activeByContext = new Map<string, ActiveTurn>();
  private readonly providerConnections = new IdleProviderConnections();
  private readonly inferenceConnections = new InferenceProviderConnections();
  private readonly serverUrl = process.env.OPENTEAM_SERVER_URL ?? "http://127.0.0.1:8787";
  private readonly controlToken =
    process.env.OPENTEAM_CONTROL_TOKEN ?? "local-compose-only-change-me";
  private readonly agentDir = resolve(process.env.OPENTEAM_PI_AGENT_DIR ?? "/home/box/.pi/agent");
  private readonly sessionsDir = join(this.agentDir, "sessions", "openteam");
  private readonly contextSessionsDir = join(this.agentDir, "context-sessions");
  private readonly settingsPath = join(
    process.env.OPENTEAM_AGENT_DATA_ROOT ?? "/home/box/agent-data",
    "settings.json"
  );
  private inferenceSettings = defaultServerInferenceSettings();
  private readonly workspaceRoot = resolve(process.env.OPENTEAM_WORKSPACE_ROOT ?? "/workspace");
  // The reference watches its workspace, data and temp volumes and keeps its ledger in its data root.
  private readonly diskPressure = new DiskPressureMonitor([this.workspaceRoot, this.agentDir, tmpdir()], join(this.agentDir, "disk-pressure-reminders.json"));
  private readonly installNotice = new InstallNotice(join(this.agentDir, "install-reminders.json"));
  private readonly processNotice = new ProcessNotice(join(this.agentDir, "terminals"), join(this.agentDir, "stopped-processes.json"));

  private modelRuntime: ModelRuntime | null = null;
  private readonly inferenceProviders = new InferenceProviderService(
    () => this.requireModelRuntime(),
    join(this.agentDir, "models.json")
  );
  private readonly compactionArchive = new BotCompactionArchiveStore(this.contextSessionsDir);
  private readonly compaction = new BotCompactionCoordinator(this.compactionArchive);
  private authenticated = false;
  private authentication: { type: "api_key" | "oauth"; source?: string } | undefined;
  private started = false;

  constructor(
    private readonly screens = new ScreenBroker(),
    private readonly botStore?: BotAgentStore,
    private readonly onTurnEnd?: (dirty: {
      botId: string;
      screenBotId: string;
      cwd: string;
      sessionPath: string | null;
    }) => void
  ) {
    this.tools = new RuntimeTools(
      screens,
      this.serverUrl,
      this.controlToken,
      this.agentDir,
      this.workspaceRoot,
      (botId, channelId) => ![...this.activeByRun.values()].some(turn => turn.botId === botId && (!channelId || turn.channelId === channelId))
    );
  }

  async start(): Promise<void> {
    if (!this.started) {
      await mkdir(this.sessionsDir, { recursive: true });
      await mkdir(this.contextSessionsDir, { recursive: true });
      this.modelRuntime = await createModelRuntime({
        authPath: join(this.agentDir, "auth.json"),
        modelsPath: join(this.agentDir, "models.json"),
        modelsStorePath: join(this.agentDir, "models-store.json"),
        allowModelNetwork: false,
      });
      this.started = true;
      // Saved windows predating the provider's published input cap pick it up in the background.
      void this.inferenceProviders.refreshPromptCaps().catch(() => {});
    }
    await this.refreshAuthentication();
  }

  get diagnostics() {
    return {
      ready: this.started && this.modelRuntime !== null,
      runtimeEngine: "pi",
      inferenceProvider: this.inferenceSettings.providerId,
      model: this.inferenceSettings.modelId,
      qualifiedModel: this.inferenceSettings.modelId ? formatPiModelRef(this.inferenceSettings) : "",
      authenticated: this.authenticated,
      authType: this.authentication?.type ?? null,
      authSource: this.authentication?.source ?? null,
      subscription:
        this.authenticated &&
        Boolean(this.modelRuntime?.isUsingSubscription(this.inferenceSettings.providerId)),
      sessionScope: "transcript",
      activeTurns: this.activeByRun.size,
    };
  }

  async inferenceDiagnostics(model?: string) {
    await this.start();
    const modelRef = model
      ? parsePiModelRef(model)
      : this.inferenceSettings;
    if (!modelRef.modelId) {
      // The computer can serve setup before inference has a saved model.
      return {
        ...this.diagnostics,
        authenticated: false,
        reasoning: this.inferenceSettings.reasoning,
      };
    }
    const selectedModel = this.resolveModel(modelRef);
    const authentication = await this.requireModelRuntime().checkAuth(modelRef.providerId);
    return {
      ready: true,
      runtimeEngine: "pi",
      inferenceProvider: modelRef.providerId,
      model: modelRef.modelId,
      qualifiedModel: formatPiModelRef(modelRef),
      authenticated: Boolean(authentication),
      authType: authentication?.type ?? null,
      authSource: authentication?.source ?? null,
      subscription:
        Boolean(authentication) &&
        this.requireModelRuntime().isUsingSubscription(modelRef.providerId),
      reasoning: clampThinkingLevel(selectedModel, this.inferenceSettings.reasoning),
      sessionScope: "transcript",
      activeTurns: this.activeByRun.size,
    };
  }

  async providerCatalog(providerId?: string) {
    await this.start();
    return this.inferenceProviders.catalog(providerId);
  }

  async verifyInferenceSettings(settings: ServerInferenceSettings): Promise<void> {
    await this.start();
    await this.inferenceProviders.verify(settings);
  }

  async disconnectInferenceProvider(providerId: string): Promise<void> {
    await this.start();
    this.providerConnections.clear();
    this.inferenceConnections.clear();
    await this.inferenceProviders.disconnect(providerId);
  }

  /** At shutdown: note the programs bots left running, which this stop ends. */
  recordLeftRunningProcesses(): Promise<void> {
    return this.processNotice.record();
  }

  closeIdleProviderConnections(): void {
    this.providerConnections.close();
    this.inferenceConnections.close();
  }

  async startInferenceProviderAuth(providerId: string, authType: "api_key" | "oauth") {
    await this.start();
    this.inferenceConnections.clear();
    return this.inferenceProviders.startAuthSession(providerId, authType);
  }

  async inferenceProviderAuthSession(sessionId: string) {
    await this.start();
    return this.inferenceProviders.authSession(sessionId);
  }

  async respondToInferenceProviderAuth(sessionId: string, promptId: string, value: string) {
    await this.start();
    return this.inferenceProviders.respond(sessionId, promptId, value);
  }

  async cancelInferenceProviderAuth(sessionId: string): Promise<void> {
    await this.start();
    this.inferenceProviders.cancel(sessionId);
  }

  async run(request: ComputerTurnRequest, signal?: AbortSignal): Promise<AsyncIterable<ComputerEvent>> {
    signal?.throwIfAborted();
    await this.start();
    // Startup can outlive the caller's dispatch deadline. Never admit an expired request after
    // deletion has already observed that no runtime turn exists and completed its cleanup.
    signal?.throwIfAborted();
    const modelRef = parsePiModelRef(request.model);
    if (this.activeByRun.has(request.runId)) {
      throw new TurnConflictError(`Run ${request.runId} is already active`);
    }
    if (this.activeByContext.has(request.contextSessionId)) {
      throw new TurnConflictError(`Context ${request.contextSessionId} already has an active Pi turn`);
    }

    const queue = new ComputerEventQueue();
    let resolveContextReleased!: () => void;
    const contextReleased = new Promise<void>(resolve => { resolveContextReleased = resolve; });
    const active: ActiveTurn = {
      contextReleased,
      resolveContextReleased,
      taskConfiguration: request.taskConfiguration === undefined ? defaultTaskConfiguration() : parseTaskConfiguration(request.taskConfiguration),
      runId: request.runId,
      botId: request.botId,
      contextSessionId: request.contextSessionId,
      screenBotId: request.screenBotId ?? request.botId,
      attachmentOwnerBotId: request.attachmentOwnerBotId ?? request.botId,
      conversationId: request.conversationId,
      channelId: request.channelId,
      deliveryId: request.deliveryId,
      runtimeProfile: request.runtimeProfile ?? "agent",
      subagentType: request.subagentType ?? null,
      modelRef,
      reasoning: request.reasoning,
      cwd: request.cwd,
      instructions: request.instructions,
      connectorInstructions: request.connectorInstructions,
      userInfoMessage: request.userInfo
        ? botUserInfoMessage(request.userInfo, request.userInfoEpoch ?? 0)
        : null,
      todoUpdate: request.todoUpdate ?? null,
      resetSelfSummaryCount: request.resetSelfSummaryCount !== false,
      requestSource: request.requestSource ?? "turn",
      draftStatusAcknowledged: request.draftStatusAcknowledged === true,
      draftStateRevision: request.draftStateRevision,
      turnId: request.runId,
      session: null,
      sessionPath: null,
      sessionAttached: false,
      queue,
      unsubscribe: null,
      assistantOrdinal: 0,
      currentAssistantId: null,
      currentReasoningId: null,
      startedItems: new Set(),
      toolArgs: new Map(),
      lastStopReason: null,
      lastErrorMessage: null,
      sentMessageCount: 0,
      userAcknowledged: false,
      initialUserStarted: false,
      initialUserClientId: request.clientMessageId,
      userRequestText: (request.requestSource ?? "turn") === "turn" ? typedUserRequest(request.content) : undefined,
      pluginNamespaces: request.dynamicNamespaces ?? [],
      pluginRuntimePackages: request.pluginRuntimePackages as import("@openteam/plugin-sdk").PluginRuntimePackage[] | undefined,
      pluginAbortController: new AbortController(),
      readOnly: request.readOnly ?? false,
      attachmentTempDirectories: [],
    };
    this.activeByRun.set(active.runId, active);
    this.activeByContext.set(active.contextSessionId, active);
    const abortSetup = () => { void this.cancel(active.runId, "stop").catch(() => {}); };
    signal?.addEventListener("abort", abortSetup, { once: true });

    try {
      signal?.throwIfAborted();
      this.resolveModel(modelRef);
      const authentication = await this.modelRuntime?.checkAuth(modelRef.providerId);
      signal?.throwIfAborted();
      if (!authentication) {
        throw new TurnRefusedError(`Pi inference provider ${modelRef.providerId} is not configured`);
      }
      // Routine runs can't message the user, so they neither own forms nor use up the low-disk reminder.
      if (!active.subagentType && active.requestSource !== "automation") {
        active.messagesAvailable = await this.tools.messagesAvailable();
        await this.tools.userForms.beginTurn(active.botId, active.runId);
        active.diskPressureEpisode = await this.diskPressure.claim(active.botId).catch(() => null);
        active.installNotice = await this.installNotice.claim(active.botId).catch(() => null);
        active.processNotice = await this.processNotice.claim(active.botId).catch(() => null);
      }
      await this.botStore?.openForWake(active.botId);
      await this.botStore?.recordRequestId(active.botId, active.runId);
      await this.botStore?.appendConversationEnvelope(active.botId, {
        role: "system",
        content: active.instructions,
        contextSessionId: active.contextSessionId,
        turnId: active.turnId,
      });
      if (request.agentProfileSnapshot) {
        await this.botStore?.setPromptSnapshot(
          active.botId,
          "agentProfilePromptSnapshot",
          request.agentProfileSnapshot
        );
      }
      await this.botStore?.appendConversationEnvelope(active.botId, {
        role: "user",
        content: request.content,
        images: request.images?.length ?? 0,
        contextSessionId: active.contextSessionId,
        turnId: active.turnId,
      });
      // Reserve the run/context before the first asynchronous setup operation.
      // Otherwise two requests can both pass the checks above and open the same
      // append-only Pi session concurrently.
      // A turn sent right after a cancelled first turn can arrive before the server
      // recorded that turn's session; it continues the file rather than starting a second.
      const sessionPath = request.sessionPath
        ? assertSessionPath(this.sessionsDir, request.sessionPath)
        : await existingContextSessionPath(this.sessionsDir, active.contextSessionId);
      await this.releaseStoredImages(active.contextSessionId, sessionPath);
      const contextState = await this.contextState(active.contextSessionId);
      await this.compactionArchive.enforceSizeLimit(active.contextSessionId, sessionPath);
      const uploaded = await prepareUserImages(decodeInlineImages(request.images ?? []));
      const attachments = await loadAttachmentImages(request.cwd, request.fileAttachments ?? [], request.attachmentOwnerBotId ?? request.botId);
      active.attachmentTempDirectories = attachments.tempDirectories;
      const session = await this.createSession({ ...request, sessionPath }, active);
      const openedSessionPath = session.sessionFile;
      if (!openedSessionPath) {
        session.dispose();
        throw new Error("Pi did not create a durable session file");
      }
      assertSessionPath(this.sessionsDir, openedSessionPath);
      active.session = session;
      this.bindTurnStop(active, session);
      active.sessionPath = openedSessionPath;
      if (request.userInfo) {
        // Workers do not receive a server-side epoch; use the durable local one
        // so their opening snapshot also refreshes after a summary.
        const userInfoEpoch = request.userInfoEpoch ?? contextState.epoch;
        const pinned = prepareDynamicToolCatalog(session.sessionManager, userInfoEpoch, this.tools.contextCatalog(active));
        const userInfo = pinUserInfo(
          session.sessionManager,
          userInfoEpoch,
          enrichUserInfo(request.userInfo, {
            cwd: active.cwd,
            catalog: null,
            taskConfiguration: active.taskConfiguration,
            subagent: Boolean(active.subagentType),
          }),
          pinned.catalog
        );
        active.userInfoMessage = botUserInfoMessage(userInfo.content, userInfoEpoch);
        if (userInfo.update) {
          await session.sendCustomMessage({
            customType: "openteam-user-info-update", content: userInfo.update, display: false, details: { origin: "host" },
          }, { triggerTurn: false });
          userInfo.acknowledge();
        }
        if (pinned.update) await session.sendCustomMessage({
          customType: "openteam-catalog-update", content: pinned.update, display: false, details: { origin: "host" },
        }, { triggerTurn: false });
        pinned.acknowledge();
      }
      active.unsubscribe = session.subscribe((event) => this.routeEvent(active, event));
      const recordedInputIds = new Set(session.sessionManager.getEntries().flatMap((entry) => entry.type === "custom" && entry.customType === "openteam-input-receipt" && typeof (entry.data as { messageId?: unknown })?.messageId === "string" ? [(entry.data as { messageId: string }).messageId] : []));
      for (const message of request.prependMessages ?? []) {
        if (recordedInputIds.has(message.id)) continue;
        const present = session.messages.some((entry) =>
          entry.role === "custom" &&
          (entry.details as { messageId?: string } | undefined)?.messageId === message.id
        );
        const ambient = await prepareUserImages(decodeInlineImages(message.images ?? []));
        const ambientText = [message.content, ambient.notice].filter(Boolean).join("\n");
        if (!present) await session.sendCustomMessage({
          customType: "openteam-ambient",
          content: ambient.images.length ? [{ type: "text", text: ambientText }, ...ambient.images] : ambientText,
          display: false,
          details: { messageId: message.id, origin: "host" },
        }, { triggerTurn: false });
        if (message.id.startsWith("input:")) session.sessionManager.appendCustomEntry("openteam-input-receipt", { messageId: message.id });
      }
      await this.tools.recoverFormOutcomes(active);
      await this.compactionArchive.enforceSizeLimit(active.contextSessionId, active.sessionPath);
      active.pluginAbortController?.signal.throwIfAborted();
      if (sessionPath) attachSession(active);
      queue.push(contextState);
      queue.push({ type: "turn.started", turnId: active.turnId });
      const images = [...uploaded.images, ...attachments.images];
      const content = recordedInputIds.has(`input:${request.clientMessageId}`) ? RESUME_RECORDED_INPUT_PROMPT : request.content;
      void this.execute(active, [content, uploaded.notice].filter(Boolean).join("\n"), images);
      return queue;
    } catch (error) {
      await this.cleanup(active);
      await Promise.allSettled(
        active.attachmentTempDirectories.map((directory) =>
          rm(directory, { recursive: true, force: true })
        )
      );
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortSetup);
    }
  }

  async contextState(
    contextSessionId: string
  ): Promise<Extract<ComputerEvent, { type: "context.state" }>> {
    await mkdir(this.contextSessionsDir, { recursive: true });
    await this.recoverStagedCompaction(contextSessionId);
    const manifest = await this.compactionArchive.manifest(contextSessionId);
    return {
      type: "context.state",
      contextSessionId,
      epoch: manifest.epoch,
      archives: manifest.archives.map((archive) => ({
        id: archive.id,
        sequence: archive.sequence,
        reason: archive.reason,
        prefixDigest: archive.prefixDigest,
        summaryDigest: archive.summaryDigest,
        tokensBefore: archive.tokensBefore,
        tokensAfter: archive.tokensAfter,
        imageCount: archive.imageCount,
        turnCount: archive.turnCount,
        startedAt: archive.startedAt,
        completedAt: archive.completedAt,
      })),
    };
  }

  /**
   * Before the conversation is opened whole: shrink what an earlier version stored, or
   * what a crash left between adopting a summary and rewriting the file.
   */
  private async releaseStoredImages(contextSessionId: string, sessionPath: string | null): Promise<void> {
    try {
      const archiveBytes = await this.compactionArchive.redactStoredImages(contextSessionId);
      const leafId = sessionPath
        ? (await this.compactionArchive.latest(contextSessionId))?.piBoundary?.leafId
        : undefined;
      const session = sessionPath && leafId ? await dropSummarizedImagesFromFile(sessionPath, leafId) : null;
      if (archiveBytes > 0 || session) {
        console.info(JSON.stringify({
          event: "conversation.images_released",
          contextSessionId,
          archiveBytes,
          sessionBytesBefore: session?.before ?? null,
          sessionBytesAfter: session?.after ?? null,
        }));
      }
    } catch (error) {
      // Housekeeping only. A damaged archive is reported by the turn's own checks.
      console.warn("Could not drop summarized images from a stored conversation", error);
    }
  }

  private async recoverStagedCompaction(contextSessionId: string): Promise<void> {
    // Startup may recover before constructing its reader. Once a live reader
    // exists, a separate manager must not adopt a different coordinate system.
    const hasLiveHistory = () => {
      const active = this.activeByContext.get(contextSessionId);
      return Boolean(active?.session || active?.compactionReadPiMessages);
    };
    if (hasLiveHistory()) return;
    const stagedId = await this.compaction.stagedId(contextSessionId);
    if (!stagedId || hasLiveHistory()) return;
    const sessionPath = await existingContextSessionPath(this.sessionsDir, contextSessionId);
    if (hasLiveHistory()) return;
    if (!sessionPath) {
      await this.compaction.recoverStaged(contextSessionId, 0, []);
      return;
    }
    const manager = SessionManager.open(sessionPath, this.sessionsDir);
    await recoverStagedPiCompaction(this.compaction, manager, contextSessionId);
  }

  /**
   * A typed message supersedes only a run whose input has reached the model, as in the
   * reference; an undispatched run goes on and the message queues behind it, unless the
   * message carries the run's plain-text input for recovery. Returns whether it cancelled.
   */
  async cancel(runId: string, reason?: "user_message" | "parent_message" | "stop", options: { recovery?: boolean } = {}): Promise<boolean> {
    const active = this.activeByRun.get(runId);
    if (!active) throw new Error("Run is not actively executing");
    if (reason === "user_message" && !active.initialUserStarted && !options.recovery) return false;
    // The reference words every call a stop or a newer message cuts off as interrupted by the user.
    if (reason === "stop") active.stopped = true;
    if (reason) active.interruptedByUserAt ??= Date.now();
    active.endTurnRequested = true;
    active.pluginAbortController?.abort();
    await active.session?.abort();
    if (options.recovery) await active.contextReleased;
    return true;
  }

  async deleteContextSession(contextSessionId: string, sessionPath?: string): Promise<void> {
    if (this.activeByContext.has(contextSessionId)) {
      throw new Error("Cannot delete an active context session");
    }
    this.providerConnections.dispose(contextSessionId);
    await this.compaction.remove(contextSessionId);
    const recordedPath = sessionPath ?? await existingContextSessionPath(this.sessionsDir, contextSessionId);
    if (!recordedPath) return;
    const removable = await resolvedDisposableSessionPath(this.sessionsDir, recordedPath);
    if (!removable) {
      console.warn(
        `context session ${contextSessionId} records an unavailable path or one outside the session root; leaving ${recordedPath} untouched`
      );
      return;
    }
    await rm(removable, { force: true });
  }

  private bindTurnStop(active: ActiveTurn, session: AgentSession): void {
    const previousStop = session.agent.shouldStopAfterTurn;
    session.agent.shouldStopAfterTurn = (context, signal) => {
      if (active.endTurnRequested) {
        // Pi's post-run loop otherwise drains queued host follow-ups even after
        // its inner loop stops, which would run the model again after delivery.
        session.clearQueue();
        return true;
      }
      return previousStop?.(context, signal) || false;
    };
  }

  async infer(request: {
    kind?: ComputerInferenceRequest["kind"] | "promise-check";
    images?: RuntimeImage[];
    instructions: string;
    prompt: string;
    cwd: string;
    timeoutMs: number;
    model: string;
    reasoning: PiReasoningLevel;
    signal?: AbortSignal;
  }): Promise<string> {
    if (request.signal?.aborted) throw new Error("Memory inference canceled");
    await this.start();
    const modelRef = parsePiModelRef(request.model);
    const modelRuntime = this.requireModelRuntime();
    if (!(await modelRuntime.checkAuth(modelRef.providerId))) {
      throw new Error(`Pi inference provider ${modelRef.providerId} is not configured`);
    }
    const model = this.resolveModel(modelRef);
    if (request.images?.length && !model.input?.includes("image")) {
      throw new Error("Selected inference model cannot review visual evidence");
    }
    const controller = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([controller.signal, request.signal])
      : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);
    timer.unref();
    // Pi partitions cached sockets by account ID. Our leases additionally
    // separate models/endpoints and prevent concurrent use of one session key.
    const connection = model.api === "openai-codex-responses"
      ? this.inferenceConnections.acquire(JSON.stringify([modelRef.providerId, model.id, model.baseUrl]))
      : undefined;
    let reusable = false;
    const inferenceStartedAt = performance.now();
    let outcome = "error";
    let firstDeltaMs: number | null = null;
    let firstTextDeltaMs: number | null = null;
    let usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningTokens?: number } = {};
    try {
      signal.throwIfAborted();
      const stream = modelRuntime.streamSimple(
        model,
        {
          systemPrompt: request.instructions,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: request.prompt }, ...(request.images ?? [])],
              timestamp: Date.now(),
            },
          ] as never,
          tools: [],
        },
        {
          signal,
          ...inferenceReasoningOptions(model, request.reasoning),
          ...(connection?.sessionId ? {
            sessionId: connection.sessionId,
            // Reuse only the transport. "websocket" sends full input every time
            // (unlike websocket-cached); Pi retains its normal SSE fallback.
            transport: "websocket" as const,
          } : {}),
        }
      );
      // completeSimple uses this same stream and result. Observe only timings;
      // start/content-block events do not establish that any output arrived.
      for await (const event of stream) {
        if ((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta")
          && event.delta.length > 0) {
          const elapsed = Math.round(performance.now() - inferenceStartedAt);
          firstDeltaMs ??= elapsed;
          if (event.type === "text_delta") firstTextDeltaMs ??= elapsed;
        }
      }
      const result = await stream.result();
      usage = {
        inputTokens: result.usage?.input,
        cachedInputTokens: result.usage?.cacheRead,
        outputTokens: result.usage?.output,
        reasoningTokens: result.usage?.reasoning,
      };
      signal.throwIfAborted();
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw new Error(result.errorMessage || `Memory inference ${result.stopReason}`);
      }
      const assistantText = textFromContent(result.content);
      if (!assistantText.trim()) throw new Error("Memory inference returned no assistant text");
      reusable = true;
      outcome = "success";
      return assistantText;
    } catch (error) {
      if (timedOut) throw new Error("Memory inference timed out", { cause: error });
      if (request.signal?.aborted) throw new Error("Memory inference canceled", { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
      connection?.release(reusable && !signal.aborted);
      // Metadata only: never emit prompts, responses, errors, paths or credentials.
      console.info(JSON.stringify({
        event: "utility_inference.metrics",
        firstDeltaMs,
        firstTextDeltaMs,
        kind: request.kind ?? "unspecified",
        provider: modelRef.providerId,
        model: modelRef.modelId,
        reasoning: request.reasoning,
        durationMs: Math.round(performance.now() - inferenceStartedAt),
        timeoutMs: request.timeoutMs,
        outcome: timedOut ? "timeout" : request.signal?.aborted ? "canceled" : outcome,
        ...usage,
      }));
    }
  }

  private async refreshAuthentication(): Promise<void> {
    let settings;
    try {
      settings = JSON.parse(await readFile(this.settingsPath, "utf8")).inference;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.inferenceSettings = settings?.modelId
      ? serverInferenceSettings(settings.providerId, settings.modelId, settings.reasoning)
      : defaultServerInferenceSettings(settings?.providerId, settings?.reasoning);
    this.authentication = await this.modelRuntime?.checkAuth(this.inferenceSettings.providerId);
    this.authenticated = Boolean(this.authentication);
  }

  private resolveModel(ref: PiModelRef) {
    const modelRuntime = this.modelRuntime;
    if (!modelRuntime) throw new Error("Pi model runtime is not initialized");
    return withAgentOutputBudget(requireInferenceModel(modelRuntime, ref));
  }

  private requireModelRuntime(): ModelRuntime {
    if (!this.modelRuntime) throw new Error("Pi model runtime is not initialized");
    return this.modelRuntime;
  }

  private async createSession(
    request: ComputerTurnRequest,
    active: ActiveTurn
  ): Promise<AgentSession> {
    const manager = request.sessionPath
      ? SessionManager.open(request.sessionPath, this.sessionsDir, request.cwd)
      : SessionManager.create(request.cwd, this.sessionsDir, {
          id: request.contextSessionId,
        });
    // An idle timer must never close a connection while the next turn is using it.
    if (active.modelRef.providerId === "openai-codex") {
      this.providerConnections.acquire(manager.getSessionId());
    } else {
      this.providerConnections.dispose(manager.getSessionId());
    }
    return this.createStandaloneSession(
      request.cwd,
      request.instructions,
      manager,
      active,
      active.modelRef
    );
  }

  private async createStandaloneSession(
    cwd: string,
    instructions: string,
    sessionManager: SessionManager,
    active: ActiveTurn,
    modelRef: PiModelRef
  ): Promise<AgentSession> {
    const modelRuntime = this.modelRuntime;
    if (!modelRuntime) throw new Error("Pi model runtime is not initialized");
    const compactionHistory = await prepareCompactionHistory(
      this.compaction, this.compactionArchive, sessionManager, active.contextSessionId
    );
    active.compactionReadPiMessages = compactionHistory.read;
    active.compactionReadPiBoundary = compactionHistory.boundary;
    active.compactionUsageInvalidated = compactionHistory.hasUnmeasuredRecovery;
    await releaseSummarizedImages(sessionManager, compactionHistory.archiveLeafId);
    let model = this.resolveModel(modelRef);
    if (active.subagentType === "computerUse" && !model.input.includes("image")) {
      // Refresh stale saved capabilities before rejecting a graphical task.
      await this.inferenceProviders.verify({ ...modelRef, reasoning: active.reasoning });
      model = this.resolveModel(modelRef);
    }
    assertGraphicalModel(model, active.subagentType);
    const thinkingLevel = clampThinkingLevel(model, active.reasoning);
    const persistReserve = botPiPersistReserve(model.contextWindow ?? 0);
    const settingsManager = SettingsManager.inMemory({
      defaultProvider: modelRef.providerId,
      defaultModel: modelRef.modelId,
      defaultThinkingLevel: thinkingLevel,
      compaction: {
        enabled: true,
        reserveTokens: persistReserve,
        keepRecentTokens: 1,
      },
      retry: { enabled: true, maxRetries: 3 },
      steeringMode: "all",
      followUpMode: "one-at-a-time",
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: taskProgressBaseInstructions(instructions),
      extensionFactories: [
        this.compactionExtension(sessionManager, active, compactionHistory),
        reasoningExtension(model, active.reasoning),
        inferenceMetricsExtension(active.runId),
        pluginComponentsExtension(active),
        untrustedResultsExtension(),
        endTurnHoldExtension(active, {
          pendingReturn: () => this.tools.pendingReturn(active),
          judge: (question, signal) => this.judgePromise(active, question, signal),
        }),
        directDynamicToolsExtension({
          registered: () => active.session?.getActiveToolNames() ?? this.tools.directToolNames(active),
          cursor: () => this.tools.cursorToolNames(active),
        }),
      ],
    });
    await resourceLoader.reload();
    const customTools = this.customTools(active);
    const { session } = await createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime,
      model,
      thinkingLevel,
      noTools: "builtin",
      tools: customTools.map((tool) => tool.name),
      customTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    // Pi's request timeout covers headers. Its CLI also installs a body-idle
    // dispatcher, but embedded sessions need their own response-body guard.
    const stream = session.agent.streamFunction;
    const deadlines = streamDeadlines();
    session.agent.streamFunction = deadlines.wrap((model, context, options) => stream(model, context,
      model.api === "openai-completions" ? {
        ...options,
        fetch: providerIdleFetch(options?.fetch ?? fetch, settingsManager.getHttpIdleTimeoutMs()),
      } : options));
    session.subscribe((event) => deadlines.observe(event));
    extendModelRetries(session);
    keepHeldTurnOpen(active, session.agent);
    return session;
  }

  private compactionExtension(
    sessionManager: SessionManager,
    active: ActiveTurn,
    history: import("./runtime/compaction-history").CompactionHistory
  ): { name: string; hidden: boolean; factory: ExtensionFactory } {
    return compactionExtension(
      this.compaction,
      (...args) => this.inferCompaction(...args),
      sessionManager,
      active,
      (messages) => this.tools.acknowledgeToolOutcomes(active, messages),
      history
    );
  }

  private async inferCompaction(
    active: ActiveTurn,
    request: BotSummaryRequest,
    signal: AbortSignal
  ): Promise<BotSummaryResult> {
    return inferCompaction(
      this.modelRuntime,
      (ref) => this.resolveModel(ref),
      (turn) => this.customTools(turn),
      active,
      request,
      signal
    );
  }

  /** One short side call on the turn's own model at its lowest reasoning setting; see promise-hold.ts. */
  private async judgePromise(active: ActiveTurn, question: PromiseQuestion, signal: AbortSignal): Promise<boolean> {
    return isPromiseVerdictYes(await this.infer({
      kind: "promise-check",
      ...promiseJudgeRequest(question),
      cwd: active.cwd,
      timeoutMs: PROMISE_JUDGE_TIMEOUT_MS,
      model: formatPiModelRef(active.modelRef),
      reasoning: "off",
      signal,
    }));
  }

  private customTools(active: ActiveTurn) {
    return this.tools.customTools(active);
  }

  private async execute(
    active: ActiveTurn,
    content: string,
    images: RuntimeImage[]
  ): Promise<void> {
    let status: TurnStatus = "completed";
    let error: unknown;
    try {
      const session = active.session;
      if (!session) throw new Error("Pi session is not attached");
      await this.compaction.beginUserQuery(active.contextSessionId, active.resetSelfSummaryCount);
      await active.session?.prompt(content, { source: "rpc", images });
      // A reply cut off at the output limit (or the turn's first wall-clock cut) ends the loop; continue it once.
      if (owesOutputLimitReminder(session.messages as BotMessage[], active) && !active.endTurnRequested &&
          !active.pluginAbortController?.signal.aborted) {
        active.outputLimitReminded = true;
        await session.prompt(OUTPUT_LIMIT_REMINDER, { source: "rpc", expandPromptTemplates: false });
      }
      const graphicalReport = graphicalFinalReport(active, active.compactionReadPiMessages?.() ?? (session.messages as BotMessage[]));
      if (graphicalReport) {
        startAgentMessage(active, graphicalReport.id);
        active.queue.push({
          type: "item.completed",
          turnId: active.turnId,
          item: { type: "agentMessage", id: graphicalReport.id, text: graphicalReport.text, status: "completed" },
        });
      }
      // A foreground answer can still owe delivery after a progress send. A quiet
      // finish after dispatching work or saving memory needs no extra prompt.
      const settledNormally = () => !active.endTurnRequested && !active.pluginAbortController?.signal.aborted &&
        !["aborted", "error"].includes(active.lastStopReason ?? "");
      if (isDeliveryOwed(active.requestSource)) {
        const final = session.messages.findLast(message => message.role === "assistant");
        if (active.sentMessageCount > 0 && settledNormally() && active.lastStopReason === "stop" &&
            !graphicalReport && final) {
          if (textFromContent(final.content).trim())
            await session.prompt(FINAL_REPLY_REMINDER, { source: "rpc", expandPromptTemplates: false });
          // An empty stop after a progress send and further work leaves the result undelivered.
          else if (endsOnUndeliveredWork(session.messages as BotMessage[]))
            await session.prompt(UNDELIVERED_WORK_REMINDER, { source: "rpc", expandPromptTemplates: false });
        }
        for (let attempt = 0; attempt < MAX_REPLY_NUDGES && active.sentMessageCount === 0 && settledNormally(); attempt++) {
          await session.prompt(REPLY_NUDGE_PROMPT, {
            source: "rpc",
            expandPromptTemplates: false,
          });
        }
      } else if (active.requestSource === "background-revival" && !active.subagentType &&
          active.sentMessageCount === 0 && settledNormally() && active.lastStopReason === "stop" &&
          reportedRequestComplete(session.messages as BotMessage[])) {
        // Completing the request fences off the task's own completion wake, so this turn is
        // the last one that can deliver the result.
        await session.prompt(COMPLETED_REQUEST_REMINDER, { source: "rpc", expandPromptTemplates: false });
      }
      await checkDraftFollowupDelivery(active, session);
      if (!active.pluginAbortController?.signal.aborted && active.lastStopReason !== "aborted" && active.lastStopReason !== "error") {
        const adopted = await this.compaction.settleAtTurnEnd({
          ...compactionObservation(active),
          infer: (request, signal) => this.inferCompaction(active, request, signal),
        });
        if (adopted) {
          publishCompaction(active, adopted);
          await releaseAdoptedImages(this.compaction, session.sessionManager, active.contextSessionId);
        }
      }
      if (active.pluginAbortController?.signal.aborted || active.lastStopReason === "aborted") status = "interrupted";
      else if (active.lastStopReason === "error") {
        status = "failed";
        error = { message: active.lastErrorMessage ?? "Pi turn failed" };
      }
    } catch (caught) {
      if (active.pluginAbortController?.signal.aborted) {
        status = "interrupted";
      } else {
        status = "failed";
        error = {
          message: caught instanceof Error ? caught.message : String(caught),
        };
        active.queue.push({
          type: "runtime.error",
          turnId: active.turnId,
          message: (error as { message: string }).message,
          retrying: false,
        });
      }
    } finally {
      // A stop settles as cancelled, so the run it ends is never read as cut off and redone.
      if (active.stopped && status === "interrupted") status = "cancelled";
      if (active.diskPressureReminded && active.diskPressureEpisode != null && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>))
        await this.diskPressure.commit(active.botId, active.diskPressureEpisode);
      if (active.installReminded && active.installNotice && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>, INSTALL_NOTICE_TYPE))
        await this.installNotice.commit(active.botId, active.installNotice.episode);
      if (active.processReminded && active.processNotice && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>, PROCESS_NOTICE_TYPE))
        await this.processNotice.commit(active.botId, active.processNotice.keys);
      this.compaction.parkBackground(active.contextSessionId);
      attachSession(active);
      if (this.botStore) {
        await this.botStore
          .recordTurnSettlement(active.botId, {
            turnId: active.turnId,
            status,
            ...(error === undefined ? {} : { error }),
          })
          .catch((settlementError) => console.warn("turn settlement persistence", settlementError));
      }
      // Release context ownership before publishing completion: the worker may
      // immediately dispatch the next queued user message on this event.
      await this.cleanup(active, status === "completed" && !active.pluginAbortController?.signal.aborted);
      active.queue.push({
        type: "turn.completed",
        turnId: active.turnId,
        status,
        error,
      });
      await Promise.allSettled(
        active.attachmentTempDirectories.map((directory) =>
          rm(directory, { recursive: true, force: true })
        )
      );
      this.onTurnEnd?.({
        botId: active.botId,
        screenBotId: active.screenBotId,
        cwd: active.cwd,
        sessionPath: active.sessionPath,
      });
      active.queue.end();
    }
  }

  private routeEvent(active: ActiveTurn, event: AgentSessionEvent): void {
    return routeEvent(
      this.botStore,
      active,
      event
    );
  }

  private async cleanup(active: ActiveTurn, preserveConnection = false): Promise<void> {
    if (!active.subagentType && active.requestSource !== "automation") {
      // A storage failure must not retain the active turn or mask its original error.
      // beginTurn also discards holds belonging to an interrupted previous turn.
      await this.tools.userForms.endTurn(active.botId, active.runId).catch(() => console.warn("Form hold cleanup failed"));
    }
    await active.closePluginSession?.().catch(()=>console.warn("Plugin session cleanup failed"));
    active.pluginAbortController?.abort();
    this.activeByRun.delete(active.runId);
    this.activeByContext.delete(active.contextSessionId);
    active.unsubscribe?.();
    active.unsubscribe = null;
    try {
      const session = active.session;
      if (session) {
        const preserveProviderResources = preserveConnection && active.modelRef.providerId === "openai-codex";
        session.dispose({ preserveProviderResources });
        if (preserveProviderResources) this.providerConnections.retain(session.sessionId);
      } else {
        this.providerConnections.dispose(active.contextSessionId);
      }
    } finally {
      active.session = null;
      active.resolveContextReleased?.();
    }
  }
}

export { decodeInlineImages } from "./runtime/attachments";
