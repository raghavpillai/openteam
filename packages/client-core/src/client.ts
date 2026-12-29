import type { ServerUpdateView } from "@openteam/contracts";
import type { DeviceLocation } from "@openteam/contracts/user-location";
import type { NotificationPresenceInput, NotificationRouting } from "@openteam/contracts/notification-presence";
import type { BrowserNetworkView, NetworkSettingsUpdate, NetworkEgress, NetworkQuality } from "@openteam/contracts/browser-network";
import type { WebProviderCheckInput, WebProvidersInput, WebProvidersView } from "@openteam/contracts/web-search";
import type {
  PluginComposerView,
  PluginTestInput,
  PluginConfigurationInput,
  PluginConfigurationView,
  PluginManagementView,
  PluginPackageView,
  PluginPackageSummary,
  PluginUpdatesView,
  PluginSkillInput,
  PluginDraftView,
  PluginOAuthCallbackInput,
} from "@openteam/contracts/plugin-management";
import type {
  AddCustomMcpInput,
  UpdateUserTimeZoneInput,
  UserTimeZoneView,
  ScreenClipboardInput,
  ScreenClipboardView,
  AssetRef,
  BotStopView,
  BusyBotsView,
  BotTranscriptView,
  BotView,
  BotMemoryList,
  ChannelClientState,
  ChannelHistoryPage,
  ChannelLibraryPage,
  ChannelMessageContextOptions,
  ChannelMessageContextView,
  ChannelMessageView,
  ChannelView,
  ClientBootstrapView,
  ClientRuntimeView,
  ComputerHandoffMutationInput,
  ConfigurePluginConnectionInput,
  CreateBotInput,
  CreateGroupInput,
  InferenceProviderAuthSessionView,
  InferenceTestResult,
  MessageDeliveryStatusView,
  PluginConnectionStatusesView,
  PluginConnectionStatusView,
  PluginSettingsView,
  ReactToChannelMessageInput,
  ReactToChannelMessageView,
  RegisterPushDeviceInput,
  RichMessageMutationView,
  RootSettingsView,
  RoutineExecutionView,
  RoutineView,
  ScreenActionInput,
  ScreenStatusView,
  ScreenVncSessionView,
  SearchCategory,
  SearchResponse,
  SendMessageInput,
  ServerInferenceSettings,
  ServerSettingsView,
  SetChannelHiddenInput,
  SetChannelMembersInput,
  SidebarPreferences,
  SystemVersionView,
  SystemActivityView,
  UpdateBotInput,
  UpdateChannelProfileInput,
  UploadAssetInput,
} from "@openteam/contracts";
import { PLUGIN_CONNECTION_STATUS_MAX_IDS } from "@openteam/contracts/plugin-settings";
import type {
  TranscriptionSettingsInput,
  TranscriptionSettingsView,
  TranscriptionCheck,
  TranscriptionResult,
  LiveSessionInput,
  LiveSessionView,
  LiveSettingsInput,
  LiveSettingsView,
} from "@openteam/contracts/transcription";
import type { RoutineWebhookAddress, RoutineWebhookMode, RoutineWebhookView } from "@openteam/contracts";
import {
  consumeProductEventStream,
  type ProductEventHandlers,
  readProductEventBatch,
} from "./events";
import { createJsonTransport, OpenTeamClientError, type OpenTeamTransportOptions } from "./http";

/** A Mac's send settings: skip every approval card, or only for allowed recipients. */
export interface MachineMessagesSettings { machineId: string; sendWithoutAsking: boolean; allowedRecipients: Array<{ recipient: string; recipientName: string | null }> }
/** Memory the bots' computer and each desktop may use, in whole GiB. null is Automatic. */
export interface ComputerMemorySettings { computerMemoryGb: number | null; desktopMemoryGb: number | null }
interface OpenTeamClientOptions extends OpenTeamTransportOptions {
  createId?: () => string;
  timeZone?: () => string;
  sourceMachineId?: () => string | undefined;
  /** The device's location while Share location is on in the app's settings; undefined while it is off. */
  location?: () => DeviceLocation | undefined | Promise<DeviceLocation | undefined>;
  /** Use long polling where fetch does not expose an incrementally readable SSE body. */
  eventTransport?: "stream" | "long-poll";
}

interface SendMessageOptions {
  richText?: string;
  isFork?: boolean;
  /** Stable idempotency nonce supplied by the durable client send journal. */
  clientId?: string;
  /**
   * An uploaded voice note the server transcribes into the message. Only for servers that
   * advertise `capabilities.voiceNoteMessages`; acceptance waits for the transcript.
   */
  voiceNote?: AssetRef;
  /** Aborts the request. The message may still have been taken. */
  signal?: AbortSignal;
}

const fallbackId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const fallbackTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const createOpenTeamClient = (options: OpenTeamClientOptions) => {
  const transport = createJsonTransport(options);
  const createId = options.createId ?? fallbackId;
  const timeZone = options.timeZone ?? fallbackTimeZone;
  /** A location that cannot be read never holds up or fails a send. */
  const deviceLocation = async () => {
    try {
      return await options.location?.();
    } catch {
      return undefined;
    }
  };

  // Location can wait for a device fix. Keep the send owned by the credentials
  // that started it, rather than picking up another account after that wait.
  const ownedLocation = async () => {
    const token = (await options.getAuthToken?.()) ?? null;
    const location = await deviceLocation();
    if (((await options.getAuthToken?.()) ?? null) !== token) {
      throw new OpenTeamClientError("Account changed while preparing the message. Send it again from the current account.", "auth_changed");
    }
    return {
      location,
      sendTransport: createJsonTransport({ ...options, getAuthToken: () => token }),
    };
  };

  function uploadAsset(input: UploadAssetInput): Promise<AssetRef>;
  function uploadAsset(input: Blob, fileName?: string, mimeType?: string): Promise<AssetRef>;
  function uploadAsset(
    input: UploadAssetInput | Blob,
    fileName?: string,
    mimeType?: string
  ): Promise<AssetRef> {
    const blobLike =
      typeof input === "object" &&
      input !== null &&
      !("bytesBase64" in input) &&
      typeof input.arrayBuffer === "function";
    if (blobLike) {
      const headers = new Headers({
        "content-type": mimeType || input.type || "application/octet-stream",
      });
      if (fileName) headers.set("x-file-name", encodeURIComponent(fileName));
      return transport.request<AssetRef>("/api/v0/assets", {
        method: "POST",
        headers,
        body: input,
      });
    }
    return transport.request<AssetRef>("/api/v0/assets", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  function assetUrl(asset: string | Pick<AssetRef, "assetId" | "fileName">, download = false) {
    const assetId = typeof asset === "string" ? asset : asset.assetId;
    const params = new URLSearchParams();
    if (typeof asset !== "string") params.set("name", asset.fileName);
    if (download) params.set("download", "1");
    const query = params.size > 0 ? `?${params}` : "";
    return `${transport.baseUrl}/api/v0/assets/${encodeURIComponent(assetId)}${query}`;
  }

  return {
    baseUrl: transport.baseUrl,
    botMemories: (botId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories`),
    deleteBotMemory: (botId: string, memoryId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}`, { method: "DELETE" }),
    clearBotMemories: (botId: string) => transport.request<BotMemoryList>(`/api/v0/bots/${encodeURIComponent(botId)}/memories`, { method: "DELETE" }),
    serverUpdateStatus: () => transport.request<ServerUpdateView>("/api/v0/system/update"),
    updateServer: (targetVersion: string) => transport.request<ServerUpdateView>("/api/v0/system/update", {
      method: "POST", body: JSON.stringify({ targetVersion }),
    }),
    systemVersion: () => transport.request<SystemVersionView>("/api/v0/system/version"),
    systemActivity: (signal?: AbortSignal) =>
      transport.request<SystemActivityView>("/api/v0/system/activity", { signal }),
    rootSettings: () => transport.request<RootSettingsView>("/api/v0/settings"),
    transcriptionLanguages: (provider: TranscriptionSettingsInput["provider"], model: string, signal?: AbortSignal) =>
      transport.request<{ languages: string[] }>(
        `/api/v0/server-settings/transcription/languages?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`,
        { signal }
      ),
    transcriptionSettings: () =>
      transport.request<TranscriptionSettingsView>("/api/v0/server-settings/transcription"),
    updateTranscriptionSettings: (input: TranscriptionSettingsInput) =>
      transport.request<TranscriptionSettingsView>("/api/v0/server-settings/transcription", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    checkTranscription: () =>
      transport.request<TranscriptionCheck>("/api/v0/server-settings/transcription/check", {
        method: "POST",
      }),
    transcribeAudio: (audio: Blob, signal?: AbortSignal) =>
      transport.request<TranscriptionResult>("/api/v0/transcriptions", {
        method: "POST",
        headers: { "content-type": audio.type || "audio/wav" },
        body: audio,
        signal,
      }),
    liveSettings: (signal?: AbortSignal) =>
      transport.request<LiveSettingsView>("/api/v0/server-settings/live", { signal }),
    updateLiveSettings: (input: LiveSettingsInput) =>
      transport.request<LiveSettingsView>("/api/v0/server-settings/live", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    startLiveSession: (botId: string, input: LiveSessionInput, signal?: AbortSignal) =>
      transport.request<LiveSessionView>(`/api/v0/bots/${encodeURIComponent(botId)}/live-session`, {
        method: "POST",
        body: JSON.stringify(input),
        signal,
      }),
    machines: () => transport.request<Array<{machineId:string;label:string;bridgeUrl:string|null;transport?:string;connected:boolean;enabled:boolean;lastSeenAt:string|null;messages:"ready"|"needs_permission"|"off"|"unavailable";messagesPermissions:{fullDiskAccess:boolean;automation:string;contacts:string}|null}>>("/api/v0/server-settings/machines"),
    machineMessages: (machineId:string) => transport.request<MachineMessagesSettings>(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}/messages`),
    updateMachineMessages: (machineId:string, input:{sendWithoutAsking?:boolean;removeRecipient?:string}) => transport.request<MachineMessagesSettings>(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}/messages`,{method:"PATCH",body:JSON.stringify(input)}),
    browserNetwork: () => transport.request<BrowserNetworkView>("/api/v0/server-settings/browser-network"),
    updateBrowserNetwork: (input: NetworkSettingsUpdate) => transport.request<BrowserNetworkView>("/api/v0/server-settings/browser-network", {method: "PATCH", body: JSON.stringify(input)}),
    browserNetworkQuality: () => transport.request<NetworkQuality>("/api/v0/server-settings/browser-network/quality", {method: "POST", body: "{}"}),
    browserNetworkEgress: () => transport.request<NetworkEgress>("/api/v0/server-settings/browser-network/egress", {method: "POST", body: "{}"}),
    retryBrowserNetwork: () => transport.request<BrowserNetworkView>("/api/v0/server-settings/browser-network/retry", {method: "POST", body: "{}"}),
    computerDisplay: () => transport.request<{width:number;height:number}>("/api/v0/server-settings/computer-display"),
    saveComputerDisplay: (value:{width:number;height:number}) => transport.request<{width:number;height:number}>("/api/v0/server-settings/computer-display",{method:"PATCH",body:JSON.stringify(value)}),
    computerBrowser: () => transport.request<{ idleCloseMinutes: number }>("/api/v0/server-settings/computer-browser"),
    saveComputerBrowser: (value: { idleCloseMinutes: number }) => transport.request<{ idleCloseMinutes: number }>("/api/v0/server-settings/computer-browser", { method: "PATCH", body: JSON.stringify(value) }),
    computerMemory: () => transport.request<ComputerMemorySettings>("/api/v0/server-settings/computer-memory"),
    saveComputerMemory: (value: ComputerMemorySettings) => transport.request<ComputerMemorySettings>("/api/v0/server-settings/computer-memory", { method: "PATCH", body: JSON.stringify(value) }),
    registerMachine: (bridgeUrl:string) => transport.request("/api/v0/server-settings/machines",{method:"POST",body:JSON.stringify({bridgeUrl})}),
    setMachineEnabled: (machineId:string, enabled:boolean) => transport.request(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}`,{method:"PATCH",body:JSON.stringify({enabled})}),
    removeMachine: (machineId:string) => transport.request(`/api/v0/server-settings/machines/${encodeURIComponent(machineId)}`,{method:"DELETE"}),
    routineWebhookAddress: () => transport.request<RoutineWebhookAddress | null>("/api/v0/server-settings/routine-webhook-address"),
    setRoutineWebhookAddress: (input: { origin: string | null; provider: RoutineWebhookAddress["provider"] }) =>
      transport.request<RoutineWebhookAddress | null>("/api/v0/server-settings/routine-webhook-address", {
        method: "PATCH", body: JSON.stringify(input),
      }),
    webProviders: () => transport.request<WebProvidersView>("/api/v0/server-settings/web-providers"),
    updateWebProviders: (input: WebProvidersInput) =>
      transport.request<WebProvidersView>("/api/v0/server-settings/web-providers", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    /** Runs a real search or fetch with the saved fields and stores the outcome. */
    checkWebProvider: (input: WebProviderCheckInput) =>
      transport.request<WebProvidersView>("/api/v0/server-settings/web-providers/check", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    serverSettings: (providerId?: string, signal?: AbortSignal) => {
      const query = providerId
        ? `?${new URLSearchParams({ provider: providerId }).toString()}`
        : "";
      return transport.request<ServerSettingsView>(`/api/v0/server-settings${query}`, { signal });
    },
    updateInferenceSettings: (input: ServerInferenceSettings) =>
      transport.request<ServerInferenceSettings>("/api/v0/server-settings/inference", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    /** Sends one minimal request to the model; omit input to test the saved choice. */
    testInferenceSettings: (input?: ServerInferenceSettings, signal?: AbortSignal) =>
      transport.request<InferenceTestResult>("/api/v0/server-settings/inference/test", {
        method: "POST",
        signal,
        ...(input ? { body: JSON.stringify(input) } : {}),
      }),
    startInferenceProviderAuth: (providerId: string, authType: "api_key" | "oauth") =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-providers/${encodeURIComponent(providerId)}/auth-sessions`,
        { method: "POST", body: JSON.stringify({ authType }) }
      ),
    inferenceProviderAuthSession: (sessionId: string) =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}`
      ),
    respondToInferenceProviderAuth: (sessionId: string, promptId: string, value: string) =>
      transport.request<InferenceProviderAuthSessionView>(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}/respond`,
        { method: "POST", body: JSON.stringify({ promptId, value }) }
      ),
    cancelInferenceProviderAuth: (sessionId: string) =>
      transport.request(
        `/api/v0/inference-provider-auth-sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" }
      ),
    disconnectInferenceProvider: (providerId: string) =>
      transport.request(`/api/v0/inference-providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      }),
    bots: (includeHidden = false) =>
      transport.request<BotView[]>(`/api/v0/bots${includeHidden ? "?includeHidden=1" : ""}`),
    groups: (includeHidden = false) =>
      transport.request<ChannelView[]>(`/api/v0/groups${includeHidden ? "?includeHidden=1" : ""}`),
    updateSidebarPreferences: (input: SidebarPreferences) =>
      transport.request<SidebarPreferences>("/api/v0/settings/sidebar", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    activeAgent: () => transport.request<{ activeAgentId: string | null }>("/api/v0/active-agent"),
    setActiveAgent: (activeAgentId: string) =>
      transport.request("/api/v0/active-agent", {
        method: "PATCH",
        body: JSON.stringify({ activeAgentId }),
      }),
    pluginComposer: (botId: string) =>
      transport.request<PluginComposerView>(
        `/api/v0/plugins/composer?${new URLSearchParams({ botId })}`
      ),
    testPluginConnection: (id: string, input: PluginTestInput) =>
      transport.request<{ result: unknown }>(
        `/api/v0/plugin-connections/${encodeURIComponent(id)}/test`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    checkPluginAccount: (id: string) =>
      transport.request<PluginConnectionStatusView>(
        `/api/v0/plugin-connections/${encodeURIComponent(id)}/check-account`,
        { method: "POST" }
      ),
    pluginManagement: () => transport.request<PluginManagementView>("/api/v0/plugin-management"),
    pluginConfiguration: (id: string) =>
      transport.request<PluginConfigurationView>(
        `/api/v0/plugin-connections/${encodeURIComponent(id)}/configuration`
      ),
    savePluginConfiguration: (id: string, input: PluginConfigurationInput) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(id)}/configuration`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    importPluginFiles: (files: Record<string, string>) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/import", {
        method: "POST",
        body: JSON.stringify({ files }),
      }),
    importPluginArchive: (bytes: Uint8Array) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/archive", {
        method: "POST",
        body: bytes as unknown as BodyInit,
        headers: { "content-type": "application/zip" },
      }),
    importPluginUrl: (url: string) =>
      transport.request<PluginDraftView>("/api/v0/plugin-drafts/url", {
        method: "POST",
        body: JSON.stringify({ url }),
      }),
    savePluginDraft: (id: string, definition: unknown) =>
      transport.request<PluginDraftView>(`/api/v0/plugin-drafts/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ definition }),
      }),
    deletePluginDraft: (id: string) =>
      transport.request(`/api/v0/plugin-drafts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    installPluginDraft: (id: string) =>
      transport.request(`/api/v0/plugin-drafts/${encodeURIComponent(id)}/install`, {
        method: "POST",
      }),
    exportPlugin: (id: string, draft = false) =>
      transport.request<{ filename: string; base64: string }>(
        `/api/v0/${draft ? "plugin-drafts" : "plugins"}/${encodeURIComponent(id)}/export`
      ),
    addPluginSource: (url: string, name?: string) =>
      transport.request("/api/v0/plugin-sources", {
        method: "POST",
        body: JSON.stringify({ url, name }),
      }),
    updatePluginSource: (id: string, url: string, name?: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ url, name }),
      }),
    refreshPluginSource: (id: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}/refresh`, {
        method: "POST",
      }),
    removePluginSource: (id: string) =>
      transport.request(`/api/v0/plugin-sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
    pluginPackageSummary: (key: string, signal?: AbortSignal) =>
      transport.request<PluginPackageSummary>(`/api/v0/plugins/${encodeURIComponent(key)}/package?view=summary`, { signal }),
    pluginPackage: (key: string, signal?: AbortSignal) =>
      transport.request<PluginPackageView>(`/api/v0/plugins/${encodeURIComponent(key)}/package`, { signal }),
    pluginUpdates: (signal?: AbortSignal) =>
      transport.request<PluginUpdatesView>("/api/v0/plugins/updates", { signal }),
    updatePlugin: (key: string, digest: string, installedDigest?: string) =>
      transport.request(`/api/v0/plugins/${encodeURIComponent(key)}/update`, {
        method: "POST",
        body: JSON.stringify({ digest, installedDigest }),
      }),
    rollbackPlugin: (key: string, installedDigest?: string) => {
      const query = installedDigest ? `?installedDigest=${encodeURIComponent(installedDigest)}` : "";
      return transport.request(`/api/v0/plugins/${encodeURIComponent(key)}/rollback${query}`, { method: "POST" });
    },
    syncPluginSkills: () => transport.request("/api/v0/plugins/sync", { method: "POST" }),
    savePluginSkill: (id: string | null, input: PluginSkillInput) =>
      transport.request<{ id: string }>(
        `/api/v0/plugin-skills${id ? `/${encodeURIComponent(id)}` : ""}`,
        { method: id ? "PUT" : "POST", body: JSON.stringify(input) }
      ),
    deletePluginSkill: (id: string) =>
      transport.request(`/api/v0/plugin-skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
    pluginSettings: () => transport.request<PluginSettingsView>("/api/v0/plugins"),
    pluginConnectionStatuses: (connectionIds: readonly string[]) => {
      const params = new URLSearchParams();
      for (const connectionId of connectionIds.slice(0, PLUGIN_CONNECTION_STATUS_MAX_IDS)) {
        params.append("id", connectionId);
      }
      return transport.request<PluginConnectionStatusesView>(
        `/api/v0/plugin-connections/status?${params}`
      );
    },
    installPlugin: (pluginKey: string, values?: Record<string, string | number | boolean>) =>
      transport.request("/api/v0/plugins/install", {
        method: "POST",
        body: JSON.stringify({ pluginKey, values }),
      }),
    addCustomMcp: (input: AddCustomMcpInput) =>
      transport.request("/api/v0/plugins/custom-mcp", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    uninstallPlugin: (pluginKey: string) =>
      transport.request(`/api/v0/plugins/${encodeURIComponent(pluginKey)}`, {
        method: "DELETE",
      }),
    updatePluginEnvironment: (pluginKey: string, values: Record<string, string>) =>
      transport.request<{ updated: string[] }>(
        `/api/v0/plugins/${encodeURIComponent(pluginKey)}/environment`,
        { method: "PUT", body: JSON.stringify({ values }) }
      ),
    cancelPluginDeviceLink: (connectionId: string, sessionId: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/device-link/cancel`,
        { method: "POST", body: JSON.stringify({ sessionId }) }
      ),
    pollPluginDeviceLink: (connectionId: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/device-link/poll`,
        { method: "POST" }
      ),
    connectPlugin: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/connect`, {
        method: "POST",
      }),
    disconnectPlugin: (connectionId: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/disconnect`,
        { method: "POST" }
      ),
    addPluginAccount: (connectionId: string, alias: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/accounts`, {
        method: "POST",
        body: JSON.stringify({ alias }),
      }),
    configurePluginConnection: (connectionId: string, input: ConfigurePluginConnectionInput) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/configure`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    authenticatePlugin: (connectionId: string, force = false, redirectUrl?: string) =>
      transport.request<{ authorizationUrl: string; status: string }>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate`,
        { method: "POST", body: JSON.stringify({ force, redirectUrl }) }
      ),
    finishManualPluginAuthentication: (connectionId: string, callbackUrl: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/manual`, { method: "POST", body: JSON.stringify({ callbackUrl }) }),
    finishPluginAuthentication: (connectionId: string, input: PluginOAuthCallbackInput) =>
      transport.request<{ status?: string; cancelled?: boolean }>(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/callback`,
        { method: "POST", body: JSON.stringify(input) }
      ),
    cancelPluginAuthentication: (connectionId: string, state: string, redirectUrl?: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/authenticate/cancel`, {
        method: "POST", body: JSON.stringify({ state, redirectUrl }),
      }),
    restartPluginConnection: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/restart`, {
        method: "POST",
      }),
    renamePluginAccount: (connectionId: string, alias: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/account`, {
        method: "PATCH",
        body: JSON.stringify({ alias }),
      }),
    removePluginAccount: (connectionId: string) =>
      transport.request(`/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/account`, {
        method: "DELETE",
      }),
    setMcpInstructions: (connectionId: string, instructions: string) =>
      transport.request(
        `/api/v0/plugin-connections/${encodeURIComponent(connectionId)}/instructions`,
        { method: "PATCH", body: JSON.stringify({ instructions }) }
      ),
    bootstrap: (signal?: AbortSignal) =>
      transport.project<ClientBootstrapView>("/api/v0/client-bootstrap", { signal }),
    listenForEvents: async (
      after: string,
      handlers: ProductEventHandlers,
      signal?: AbortSignal
    ) => {
      let cursor = /^\d+$/.test(after) ? after : "0";
      if (options.eventTransport === "long-poll") {
        let opened = false;
        while (!signal?.aborted) {
          const params = new URLSearchParams({
            after: cursor,
            waitMs: opened ? "25000" : "0",
          });
          const response = await transport.open(`/api/v0/events/poll?${params}`, {
            headers: { accept: "application/json" },
            signal,
          });
          const events = await readProductEventBatch(response);
          if (!opened) {
            opened = true;
            handlers.onOpen?.();
          }
          for (const event of events) {
            cursor = /^\d+$/.test(event.sequence) ? event.sequence : cursor;
            handlers.onEvent(event);
          }
        }
        return;
      }
      const response = await transport.open(`/api/v0/events?after=${encodeURIComponent(cursor)}`, {
        headers: { accept: "text/event-stream" },
        signal,
      });
      return consumeProductEventStream(response, handlers, signal);
    },
    runtime: (signal?: AbortSignal) =>
      transport.request<ClientRuntimeView>("/api/v0/client-runtime", { signal }),
    channelHistory: (
      channelId: string,
      options: { beforeSequence?: string; limit?: number; signal?: AbortSignal } = {}
    ) => {
      const params = new URLSearchParams();
      if (options.beforeSequence) params.set("before", options.beforeSequence);
      if (options.limit !== undefined) params.set("limit", String(options.limit));
      const query = params.size > 0 ? `?${params}` : "";
      const path = `/api/v0/channels/${encodeURIComponent(channelId)}/history${query}`;
      return options.beforeSequence
        ? transport.request<ChannelHistoryPage>(path, { signal: options.signal })
        : transport.project<ChannelHistoryPage>(path, { signal: options.signal });
    },
    channelState: (channelId: string) =>
      transport.request<ChannelClientState>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/client-state`
      ),
    messageContext: (messageId: string, options: ChannelMessageContextOptions = {}, signal?: AbortSignal) => {
      const params = new URLSearchParams();
      if (options.direction) {
        params.set("direction", options.direction);
        if (options.limit !== undefined) params.set("limit", String(options.limit));
      } else {
        if (options.before !== undefined) params.set("before", String(options.before));
        if (options.after !== undefined) params.set("after", String(options.after));
      }
      const query = params.size > 0 ? `?${params}` : "";
      return transport.request<ChannelMessageContextView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/context${query}`, { signal }
      );
    },
    messageDeliveryStatus: (channelId: string, clientId: string, signal?: AbortSignal) =>
      transport.request<MessageDeliveryStatusView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/message-deliveries/${encodeURIComponent(clientId)}`,
        { signal }
      ),
    uploadAsset,
    assetUrl,
    channelLibrary: (channelId: string, before: string | null = null, signal?: AbortSignal) => {
      const query = before ? `?before=${encodeURIComponent(before)}` : "";
      return transport.request<ChannelLibraryPage>(`/api/v0/channels/${encodeURIComponent(channelId)}/library${query}`, { signal });
    },
    search: (query: string, category: SearchCategory = "all", signal?: AbortSignal) => {
      const params = new URLSearchParams({ q: query, category });
      return transport.request<SearchResponse>(`/api/v0/search?${params}`, { signal });
    },
    botTranscript: (botId: string) =>
      transport.request<BotTranscriptView>(`/api/v0/bots/${encodeURIComponent(botId)}/transcript`),
    createBot: (input: CreateBotInput, signal?: AbortSignal) =>
      transport.request<BotView>("/api/v0/bots", {
        method: "POST",
        body: JSON.stringify(input),
        signal,
      }),
    updateBot: (botId: string, input: UpdateBotInput) =>
      transport.request<BotView>(`/api/v0/bots/${encodeURIComponent(botId)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    archiveBot: (botId: string) =>
      transport.request(`/api/v0/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),
    retryBot: (botId: string) =>
      transport.request<BotView>(`/api/v0/bots/${encodeURIComponent(botId)}/retry`, {
        method: "POST",
      }),
    createGroup: (input: CreateGroupInput) =>
      transport.request<ChannelView>("/api/v0/channels", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    renameChannel: (channelId: string, name: string) =>
      transport.request<ChannelView>(`/api/v0/channels/${encodeURIComponent(channelId)}/name`, {
        method: "PATCH",
        body: JSON.stringify({ name, clientId: createId(), timeZone: timeZone() }),
      }),
    updateChannelProfile: (channelId: string, name: string, description: string) => {
      const input: UpdateChannelProfileInput = {
        name,
        description,
        clientId: createId(),
      };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/profile`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    setChannelAvatar: (channelId: string, pngBase64: string | null) =>
      transport.request<ChannelView>(`/api/v0/channels/${encodeURIComponent(channelId)}/avatar`, {
        method: "PUT",
        body: JSON.stringify({ pngBase64, clientId: createId() }),
      }),
    setChannelMembers: (channelId: string, botIds: string[]) => {
      const input: SetChannelMembersInput = { botIds, clientId: createId() };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: "PUT",
          body: JSON.stringify(input),
        }
      );
    },
    setChannelHidden: (channelId: string, hidden: boolean) => {
      const input: SetChannelHiddenInput = { hidden, clientId: createId() };
      return transport.request<ChannelView>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/hidden`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        }
      );
    },
    deleteGroup: (channelId: string) =>
      transport.request<{ deleted: true; channelId: string }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}`,
        { method: "DELETE" }
      ),
    sendDirectMessage: async (
      conversationId: string,
      content: string,
      attachments: readonly AssetRef[] = [],
      replyToMessageId?: string,
      messageOptions?: SendMessageOptions
    ) => {
      const sourceMachineId = options.sourceMachineId?.();
      const { location, sendTransport } = await ownedLocation();
      const input: SendMessageInput = {
        content,
        ...(sourceMachineId ? { sourceMachineId } : {}),
        attachments: [...attachments],
        replyToMessageId,
        ...(messageOptions?.richText ? { richText: messageOptions.richText } : {}),
        ...(messageOptions?.isFork !== undefined ? { isFork: messageOptions.isFork } : {}),
        ...(messageOptions?.voiceNote ? { voiceNote: messageOptions.voiceNote } : {}),
        clientId: messageOptions?.clientId ?? createId(),
        timeZone: timeZone(),
        ...(location ? { location } : {}),
      };
      return sendTransport.request<{ message: ChannelMessageView }>(
        `/api/v0/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify(input),
          signal: messageOptions?.signal,
        }
      );
    },
    sendChannelMessage: async (
      channelId: string,
      content: string,
      attachments: readonly AssetRef[] = [],
      replyToMessageId?: string,
      messageOptions?: SendMessageOptions
    ) => {
      const sourceMachineId = options.sourceMachineId?.();
      const { location, sendTransport } = await ownedLocation();
      const input: SendMessageInput = {
        content,
        ...(sourceMachineId ? { sourceMachineId } : {}),
        attachments: [...attachments],
        replyToMessageId,
        ...(messageOptions?.richText ? { richText: messageOptions.richText } : {}),
        ...(messageOptions?.isFork !== undefined ? { isFork: messageOptions.isFork } : {}),
        ...(messageOptions?.voiceNote ? { voiceNote: messageOptions.voiceNote } : {}),
        clientId: messageOptions?.clientId ?? createId(),
        timeZone: timeZone(),
        ...(location ? { location } : {}),
      };
      return sendTransport.request<{ message: ChannelMessageView }>(
        `/api/v0/channels/${encodeURIComponent(channelId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify(input),
          signal: messageOptions?.signal,
        }
      );
    },
    reactToMessage: (messageId: string, emoji: string) => {
      const input: ReactToChannelMessageInput = {
        emoji,
        clientId: createId(),
        timeZone: timeZone(),
      };
      return transport.request<ReactToChannelMessageView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/reaction`,
        {
          method: "POST",
          body: JSON.stringify(input),
        }
      );
    },
    respondToWidget: (messageId: string, value: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/widget-response`,
        {
          method: "POST",
          body: JSON.stringify({ value, clientId: createId() }),
        }
      ),
    dismissWidget: (messageId: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/widget-dismiss`,
        {
          method: "POST",
          body: JSON.stringify({ clientId: createId() }),
        }
      ),
    submitSecret: (messageId: string, value: string) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/secret`,
        {
          method: "POST",
          body: JSON.stringify({ value, clientId: createId() }),
        }
      ),
    mutateSharedTemplate: (messageId: string, action: "import" | "publish" | "unpublish", clientId?: string) =>
      transport.request<RichMessageMutationView & { botId?: string }>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/bot-template`, { method: "POST", body: JSON.stringify({ action, clientId }) }),
    sharedTemplateRecipe: (messageId: string) => transport.request<import("@openteam/contracts").BotRecipe>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/bot-template/recipe`),
    mutateIMessageSend: (messageId: string, action: "send" | "allow" | "cancel" | "refresh") =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/imessage-send`, { method: "POST", body: JSON.stringify({ action }) }),
    mutateExternalDraft: (messageId: string, action: "send" | "cancel" | "refresh", edits?: Record<string, unknown>) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/external-draft`, { method: "POST", body: JSON.stringify({ action, edits }) }),
    /** Sets how the card's Bot gets later drafts approved; `edits` carries unsent recipient changes. */
    setExternalDraftApproval: (messageId: string, mode: import("@openteam/contracts").ExternalDraftApprovalMode, edits?: Record<string, unknown>) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/external-draft`, { method: "POST", body: JSON.stringify({ action: "approval", mode, edits }) }),
    submitUserForm: (messageId: string, values: Record<string, string | boolean>, saveToVault = false) =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form`, {
        method: "POST", body: JSON.stringify({ action: "submit", values, saveToVault }),
      }),
    dismissUserForm: (messageId: string, mode: "dismissed" | "escalated" = "dismissed") =>
      transport.request<RichMessageMutationView>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form`, {
        method: "POST", body: JSON.stringify({ action: "dismiss", mode }),
      }),
    userFormPrefill: (messageId: string) =>
      transport.request<Record<string, string>>(`/api/v0/channel-messages/${encodeURIComponent(messageId)}/user-form/prefill`, { method: "POST", body: "{}" }),
    mutateComputerHandoff: (messageId: string, action: ComputerHandoffMutationInput["action"]) =>
      transport.request<RichMessageMutationView>(
        `/api/v0/channel-messages/${encodeURIComponent(messageId)}/computer-handoff`,
        {
          method: "POST",
          body: JSON.stringify({ action, clientId: createId() }),
        }
      ),
    cancelRun: (runId: string) =>
      transport.request(`/api/v0/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
    stopBot: (botId: string) =>
      transport.request<BotStopView>(`/api/v0/bots/${encodeURIComponent(botId)}/stop`, { method: "POST" }),
    busyBots: () => transport.request<BusyBotsView>("/api/v0/system/busy-bots"),
    registerPushDevice: (input: RegisterPushDeviceInput) =>
      transport.request("/api/v0/notification-devices", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    unregisterPushDevice: (installationId: string) =>
      transport.request(`/api/v0/notification-devices/${encodeURIComponent(installationId)}`, {
        method: "DELETE",
      }),
    userTimeZone: () => transport.request<UserTimeZoneView>("/api/v0/time-zone"),
    /** Reports the zone this device detects, or sets/clears (null) the Settings override. */
    updateUserTimeZone: (input: UpdateUserTimeZoneInput) =>
      transport.request<UserTimeZoneView>("/api/v0/time-zone", { method: "PATCH", body: JSON.stringify(input) }),
    /** Forgets the stored location; a device calls it when Location is turned off there. */
    clearUserLocation: () => transport.request<{ cleared: true }>("/api/v0/location", { method: "DELETE" }),
    notificationPreferences: () => transport.request<NotificationRouting>("/api/v0/notification-preferences"),
    updateNotificationPreferences: (smartEnabled: boolean) => transport.request<NotificationRouting>("/api/v0/notification-preferences", { method: "PATCH", body: JSON.stringify({ smartEnabled }) }),
    updateNotificationPresence: (input: NotificationPresenceInput) => transport.request<NotificationRouting>("/api/v0/notification-presence", { method: "POST", body: JSON.stringify(input) }),
    markChannelRead: (channelId: string, throughSequence?: string, throughNotificationSequence?: string) =>
      transport.request<{
        channelId: string;
        lastReadSequence: string;
        lastReadNotificationSequence?: string;
        unreadCount: number;
      }>(`/api/v0/channels/${encodeURIComponent(channelId)}/read`, {
        method: "POST",
        body: JSON.stringify({ throughSequence, throughNotificationSequence }),
      }),
    screenStatus: (botId: string) =>
      transport.request<ScreenStatusView>(`/api/v0/bots/${encodeURIComponent(botId)}/screen`),
    screenAction: (botId: string, input: ScreenActionInput) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/actions`,
        {
          method: "POST",
          body: JSON.stringify(input),
        }
      ),
    screenClipboard: (botId: string, input: ScreenClipboardInput, signal?: AbortSignal, control?: { controlId?: string; generation?: number }) =>
      transport.request<ScreenClipboardView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/clipboard`,
        { method: "POST", body: JSON.stringify({ ...input, ...control }), signal }
      ),
    /** Persistent control uses an owner ID and generation. `renew` is retained for old clients. */
    setScreenTakeover: (botId: string, active: boolean, renew = false, control?: { controlId?: string; generation?: number; force?: boolean }) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/takeover`,
        {
          method: "POST",
          body: JSON.stringify({ active, ...(renew ? { renew } : {}), ...control }),
        }
      ),
    routines: (ownerId: string, ownerKind: "bot" | "group" = "bot") =>
      transport.request<RoutineView[]>(
        ownerKind === "bot"
          ? `/api/v0/bots/${encodeURIComponent(ownerId)}/routines`
          : `/api/v0/channels/${encodeURIComponent(ownerId)}/routines`
      ),
    routine: (routineId: string) =>
      transport.request<RoutineView>(`/api/v0/routines/${encodeURIComponent(routineId)}`),
    routineWebhook: (routineId: string) =>
      transport.request<RoutineWebhookView | null>(`/api/v0/routines/${encodeURIComponent(routineId)}/webhook`),
    rotateRoutineWebhook: (routineId: string, mode: RoutineWebhookMode) =>
      transport.request<RoutineWebhookView>(`/api/v0/routines/${encodeURIComponent(routineId)}/webhook`, {
        method: "POST", body: JSON.stringify({ mode }),
      }),
    setRoutineEnabled: (routine: RoutineView, enabled: boolean) =>
      transport.request<RoutineView>(
        `/api/v0/routines/${encodeURIComponent(routine.id)}/${enabled ? "resume" : "pause"}`,
        {
          method: "POST",
          body: JSON.stringify({ expectedRevision: routine.revision, clientId: createId() }),
        }
      ),
    deleteRoutine: (routine: RoutineView) =>
      transport.request(`/api/v0/routines/${encodeURIComponent(routine.id)}`, {
        method: "DELETE",
        body: JSON.stringify({ expectedRevision: routine.revision, clientId: createId() }),
      }),
    runRoutineNow: (routineId: string) =>
      transport.request<RoutineExecutionView>(
        `/api/v0/routines/${encodeURIComponent(routineId)}/test`,
        { method: "POST", body: JSON.stringify({ clientId: createId() }) }
      ),
    routineExecutions: (routineId: string, limit = 20) =>
      transport.request<RoutineExecutionView[]>(
        `/api/v0/routines/${encodeURIComponent(routineId)}/executions?limit=${encodeURIComponent(
          String(limit)
        )}`
      ),
    screenPause: (botId: string, paused: boolean) =>
      transport.request<ScreenStatusView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/pause`,
        { method: "POST", body: JSON.stringify({ paused }) }
      ),
    screenVncSession: (botId: string, signal?: AbortSignal, control?: { controlId?: string; generation?: number }) =>
      transport.request<ScreenVncSessionView>(
        `/api/v0/bots/${encodeURIComponent(botId)}/screen/vnc`, { method: "POST", signal, ...(control ? { body: JSON.stringify(control) } : {}) }
      ),
    screenFrameUrl: (botId: string, revision = Date.now()) =>
      `${transport.baseUrl}/api/v0/bots/${encodeURIComponent(botId)}/screen/frame?v=${revision}`,
  };
};
