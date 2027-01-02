import {
  MEMORY_HEADING,
  MEMORY_PROFILE_PROMPT_LIMIT,
  MEMORY_RECENT_PROMPT_LIMIT,
  MEMORY_RULES_PROMPT_LIMIT,
  MEMORY_USER_PROFILE_PROMPT_LIMIT,
  MEMORY_USER_RECENT_PROMPT_LIMIT,
  SHARED_USER_MEMORY_HEADING,
  renderMemoryFactSnapshot,
  renderMemorySystemPolicyPrompt,
  renderOtherAssistantMemoryUpdate,
  renderUserMemoryFactSnapshot,
  renderUserMemorySystemPolicyPrompt,
  type PromptMemoryRecord,
} from "./memory-rendering";
import managedSkills from "./prompts/managed-skills.json";
import { managedSkillAgents } from "./managed-skill-agents";
import { safePackagePath } from "@openteam/plugin-sdk";
import { originalSkillMarkdown } from "@openteam/plugin-sdk/skill-markdown";
import { pluginSkillsForAgent, renderPluginSkillCatalog, type PluginSkillCache } from "./plugin-skill-catalog";
import { WITHOUT_PLUGIN_PACKAGE, withPluginPackages } from "./plugin-packages";
import { agentSkillItem, type CatalogItem, omittedSkillDirectories, omittedSkillsNotice, renderSkillCatalog } from "./skill-catalog";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { defaultTaskConfiguration, parseTaskConfiguration, type TaskConfiguration } from "@openteam/contracts/task-configuration";
import {
  appendFile,
  chmod,
  mkdir,
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  ApiError,
  BOT_MEMORY_LIST_LIMIT,
  memoryLocation,
  type BotMemoryEntry,
  type BotMemoryList,
  parseBotRecipe,
  defaultServerInferenceSettings,
  serverInferenceSettings,
  type AssetRef,
  type ServerInferenceSettings,
} from "@openteam/contracts";
import { parseSidebarPreferences, type SidebarPreferences } from "@openteam/contracts/client-preferences";
import type { ComputerInferenceRequest } from "@openteam/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@openteam/db";
import { type FSWatcher, watch } from "chokidar";
import { attachmentStorageName } from "./attachment-context";
import { inWatchedRoot, snapshotWatchedFiles } from "./file-watch-snapshot";
import {
  automationDefinitionDigest,
  deleteAutomationFolder,
  parseAutomationFile,
  writeAutomationFiles,
} from "./automation-files";
import { iMessageActivations, triggerIdentity } from "./automation-trigger";
import { nextRoutineTriggerRun, inferRoutineScheduleAnchor } from "./routines";
import {
  atomicWrite,
  digest,
  jsonFile,
  listDirectories,
  listFiles,
  parseJsonObject,
  readBytes,
  readText,
  safeFolderId,
  slugify,
  uniqueSlug,
} from "./file-state";
import {
  memoryFileId,
  memoryImportance,
  memoryLogicalId,
  memoryTier,
  normalizeMemoryContent,
  MAX_MEMORY_CONTENT,
  tidyMemoryContent,
  unescapeMemoryText,
  type MemoryProvenance,
} from "./memory-facts";
import { deleteSkillFolder, parseSkillFile, renderSkillFile, writeSkillFile } from "./skill-files";
import type { AgentTimelineEvent } from "./timeline-events";
import { acknowledgeAutomationStatus, acknowledgeMemoryContext, acknowledgePromptSections, prepareAutomationStatus, prepareMemoryContext, preparePromptSections, type AutomationStatusReceipt, type MemoryContextLive, type MemoryContextReceipt, type PromptSectionReceipt } from "./prompt-sections";
import { AUTOMATION_STATUS_CLEARED } from "./automation-status";
import { dreamHistory, isNamedMemoryFile, parseRecallInput, recallMemoryResult } from "./recall-memory";
import { canonicalAgentId, lockAgentLifecycle } from "./agent-lifecycle";
import { peerOfRun } from "./peer-runs";
import {
  buildExtractionUserPrompt,
  gatherExtractionMemories,
  holdMemoryExchange,
  isMemorableExchange,
  containsMemorySecret,
  excludeReviewEvidence,
  isProfileIntroduction,
  parseHeldMemoryExchanges,
  renderTurnMemoryDate,
  type HeldMemoryExchange,
  type MemoryExchange,
} from "./memory-learning";
import { readUserTimeZone } from "./user-time-zone";
import { memoryExtractionPrompt, MEMORY_DREAM_SYSTEM_PROMPT } from "./memory-prompts";
import { MemoryPlanRejected, parseMemoryPlan, reviewRecords } from "./memory-plan";
import { reviewDreams } from "./memory-dream";
import { directMemoryRunFilter, isOwnerText, privateInputScope } from "./answered-messages";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_SIZE_REFUSAL = "the image must be under 5 MB and non-empty.";
const AVATAR_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"] as const;
const MEMORY_INFERENCE_DEADLINE_MS = 90_000;
const MAX_HELD_MEMORY_EXCHANGES = 5;
const AGENT_LOCK = "openteam-agent-data";
const ROOT_SETTINGS_VERSION = 1;
const MAX_FILE_WARNINGS = 20;
const MAX_SAVED_SKILLS = 100;
const MAX_MATERIALIZED_ATTACHMENT_BYTES = 200 * 1024 * 1024;
const ATTACHMENT_COPY_CHUNK_BYTES = 1024 * 1024;
const MAX_AGENT_ATTACHMENT_PATH_CACHE_ENTRIES = 1_024;
const UUID_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SQLITE_RUNTIME_FILE = /(?:^|\/)(?:store|conversation-blobs)\.db(?:-(?:wal|shm|journal))?$/;
const BOX_STORE_RUNTIME_FILE = /(?:^|\/)\.box-store-/;

const privateRuntimePath = (path: string): boolean => {
  const normalized = path.split(sep).join("/");
  return SQLITE_RUNTIME_FILE.test(normalized) || BOX_STORE_RUNTIME_FILE.test(normalized);
};

const writeAttachmentChunk = async (handle: FileHandle, chunk: Uint8Array): Promise<void> => {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, null);
    if (bytesWritten <= 0) throw new Error("Attachment staging file could not be written");
    offset += bytesWritten;
  }
};

const stageAttachmentCopy = async (input: {
  source: string;
  temporary: string;
  expectedAssetId: string;
  expectedByteSize: number;
}): Promise<boolean> => {
  let handle: FileHandle | null = await open(input.temporary, "wx", 0o644);
  let complete = false;
  let writeFailure: unknown = null;
  try {
    const hash = createHash("sha256");
    let byteSize = 0;
    try {
      for await (const chunk of createReadStream(input.source, {
        highWaterMark: ATTACHMENT_COPY_CHUNK_BYTES,
      })) {
        byteSize += chunk.byteLength;
        if (byteSize > input.expectedByteSize || byteSize > MAX_MATERIALIZED_ATTACHMENT_BYTES) {
          return false;
        }
        hash.update(chunk);
        try {
          await writeAttachmentChunk(handle, chunk);
        } catch (error) {
          writeFailure = error;
          throw error;
        }
      }
    } catch {
      if (writeFailure) throw writeFailure;
      return false;
    }
    if (
      byteSize !== input.expectedByteSize ||
      hash.digest("hex") !== input.expectedAssetId
    ) {
      return false;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    complete = true;
    return true;
  } finally {
    await handle?.close().catch(() => undefined);
    if (!complete) await rm(input.temporary, { force: true }).catch(() => undefined);
  }
};

const writeEditableBotFile = async (path: string, content: string): Promise<void> => {
  // Set the mode on the unpublished descriptor, avoiding both umask drift and
  // a post-rename chmod that could follow a concurrently substituted symlink.
  await atomicWrite(path, content, 0o664, { exactMode: true });
};

const ensureEditableBotDirectory = async (directory: string): Promise<void> => {
  await mkdir(directory, { recursive: true, mode: 0o775 });
  const info = await lstat(directory);
  if (!info.isDirectory()) throw new Error("Bot directory must not be a symlink");
  const mode = info.mode & 0o7777;
  if ((mode & 0o070) !== 0o070) await chmod(directory, mode | 0o070);
};

export type BotFileTarget = "profile" | "settings" | "avatar";

type MemoryInferenceRequest = Omit<ComputerInferenceRequest, "model" | "reasoning"> & {
  signal?: AbortSignal;
};

type MemoryInference = (request: MemoryInferenceRequest) => Promise<string>;

interface AgentDataStoreOptions {
  root?: string;
  workspaceRoot?: string;
  assetRoot?: string;
  memoryInference?: MemoryInference;
}

export interface PendingIdentityAnnouncement {
  epoch: number;
  profileSection: string;
  systemName: string;
  systemDescription: string;
  announcedName: string;
  announcedDescription: string;
  previousName: string;
  previousDescription: string;
}

const profileUpdateXmlText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const renderAgentProfileUpdate = (name: string, description: string): string => {
  const identity = { name, description };
  const marker = Buffer.from(JSON.stringify(identity), "utf8").toString("base64url");
  return [
    `[SAND_HIDDEN_PROMPT]<<SAND_AGENT_PROFILE_UPDATE:v1:${marker}>>`,
    "<agent_profile_update>",
    "Your agent profile changed. This update supersedes older identity details in this conversation.",
    `Current name: ${profileUpdateXmlText(name)}`,
    `Current description: ${description ? profileUpdateXmlText(description) : "(no description)"}`,
    "Keep using this identity until a later conversation summary folds it into the profile section.",
    "</agent_profile_update>",
  ].join("\n");
};

const sniffAvatarExtension = (bytes: Uint8Array): (typeof AVATAR_EXTENSIONS)[number] | null => {
  if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return null;
  const buffer = Buffer.from(bytes);
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return ".png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return ".jpg";
  const prefix = buffer.subarray(0, 6).toString("ascii");
  if (prefix === "GIF87a" || prefix === "GIF89a") return ".gif";
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  const text = buffer.subarray(0, Math.min(buffer.length, 4_096)).toString("utf8").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(text)) return ".svg";
  return null;
};

type Tx = Prisma.TransactionClient;
type ConfirmMemorySource = (db: Tx) => Promise<boolean>;

interface ReconcileResult {
  warnings: string[];
}

interface AutomationReconcileBatchResult extends ReconcileResult {
  /** The last processed bot ID, or null when the current safety-sweep cycle is complete. */
  nextCursor: string | null;
  reconciled: number;
}

export interface AgentPromptContext {
  compactionEpoch: number;
  profileSection: string;
  profileSnapshot: {
    version: 1;
    profileSection: string;
    systemIdentity: { name: string; description: string };
    announcedIdentity: { name: string; description: string };
    compactionEpoch: number;
  };
  identityAnnouncement: string;
  identityReceipt?: PendingIdentityAnnouncement;
  /** The memory sections for the system prompt, and the facts and peer changes for <memory_context>. */
  memory: LiveMemory;
  skillRender: string;
  warnings: string[];
}

export interface LiveMemory extends MemoryContextLive {
  policy: string;
}

interface RootSidebarSection {
  id: string;
  name: string;
  agentIds: string[];
  isCollapsed: boolean;
}

interface AccountScopedRootSettings {
  mcpCustomInstructions?: string;
  mcpCustomInstructionsByServerId?: Record<string, string>;
  agentDefaultModel?: string;
  computerUseModel?: string;
}

interface RootSettings extends AccountScopedRootSettings {
  version: 1;
  inference: ServerInferenceSettings;
  mcpBoxServers: string[];
  hasSeenOnboarding?: boolean;
  hasSeenOnboardingAccountScope?: string;
  selectedTeam?: { teamId: number; accountScope: string };
  autoUpdateWhenIdleOptIn: boolean;
  updateTrackOverride?: "stable" | "nightly" | "dogfood";
  themePreference?: "system" | "light" | "dark" | string;
  languagePreference?: string;
  egressTunnelEnabled: boolean;
  webauthnProxyEnabled: boolean;
  hardwareAccelerationEnabled?: boolean;
  notifications?: {
    isEnabled?: boolean;
    allowedApps?: string[];
    minIntervalMs?: number;
    maxPerWindow?: number;
    windowMs?: number;
  };
  desktopNotificationPreferences?: { playSound?: boolean; sound?: string };
  userTimeZone?: string;
  userTimeZoneOverride?: string;
  conciergeConsent: "unset" | "allowed" | "denied";
  settingsMigrations: string[];
  pinnedAgentIds?: string[];
  sidebarSections?: RootSidebarSection[];
  accountScopes: Record<string, AccountScopedRootSettings>;
  activeAccountScope?: string;
}

const asInputJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const boundedString = (value: unknown, maximum: number, fallback = ""): string =>
  typeof value === "string" ? value.slice(0, maximum) : fallback;

const profileDocument = (bot: {
  name: string;
  description: string;
  title: string;
  icon: string;
  color: string;
  namedBy: string;
}) => ({
  name: bot.name,
  description: bot.description,
  title: bot.title,
  avatarShape: bot.icon,
  avatarColor: bot.color,
  namedBy: bot.namedBy === "app" ? "app" : "user",
});

const settingsDocument = (bot: { notificationsEnabled: boolean }) => ({
  notifyOnAgentUpdates: bot.notificationsEnabled,
});

const profileValues = (input: unknown) => {
  const value =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  return {
    // Duplication appends to the full name; reconciliation must not cut off its suffix.
    name: typeof value.name === "string" ? value.name.trim() : "",
    description: boundedString(value.description, 2_000),
    title: typeof value.title === "string" ? value.title.trim() : "",
    icon: boundedString(value.avatarShape, 16),
    color: boundedString(value.avatarColor, 80),
    namedBy: value.namedBy === "app" ? "app" : "user",
  };
};

const ROOT_SETTINGS_MIGRATIONS = ["downgrade-max-fast"];
const AGENTS_SECTION_ID = "__agents__";

const defaultRootSettings = (): RootSettings => ({
  version: 1,
  inference: defaultServerInferenceSettings(),
  mcpBoxServers: [],
  mcpCustomInstructions: "",
  mcpCustomInstructionsByServerId: {},
  autoUpdateWhenIdleOptIn: false,
  egressTunnelEnabled: false,
  webauthnProxyEnabled: true,
  conciergeConsent: "unset",
  settingsMigrations: [...ROOT_SETTINGS_MIGRATIONS],
  accountScopes: {},
});

const uniqueStrings = (input: unknown, label: string, allowEmpty = false): string[] => {
  if (!Array.isArray(input) || input.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a string array`);
  }
  const values = input as string[];
  if (!allowEmpty && values.some((item) => item.length === 0)) {
    throw new Error(`${label} must not contain empty strings`);
  }
  return [...new Set(values)];
};

const stringRecord = (input: unknown, label: string): Record<string, string> => {
  const value = parseJsonObject(JSON.stringify(input), label);
  if (Object.values(value).some((item) => typeof item !== "string")) {
    throw new Error(`${label} values must be strings`);
  }
  return value as Record<string, string>;
};

const parseAccountScopedSettings = (input: unknown, label: string): AccountScopedRootSettings => {
  const value = parseJsonObject(JSON.stringify(input), label);
  const parsed: AccountScopedRootSettings = {};
  if (value.mcpCustomInstructions !== undefined) {
    if (typeof value.mcpCustomInstructions !== "string")
      throw new Error(`${label}.mcpCustomInstructions must be a string`);
    parsed.mcpCustomInstructions = value.mcpCustomInstructions;
  }
  if (value.mcpCustomInstructionsByServerId !== undefined) {
    parsed.mcpCustomInstructionsByServerId = stringRecord(
      value.mcpCustomInstructionsByServerId,
      `${label}.mcpCustomInstructionsByServerId`
    );
  }
  for (const key of ["agentDefaultModel", "computerUseModel"] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "string") throw new Error(`${label}.${key} must be a string`);
      parsed[key] = value[key];
    }
  }
  return parsed;
};

const normalizeSidebarSections = (input: unknown): RootSidebarSection[] => {
  if (!Array.isArray(input)) throw new Error("settings.json sidebarSections must be an array");
  const claimedAgents = new Set<string>();
  const sectionIds = new Set<string>();
  const sections: RootSidebarSection[] = [];
  for (const item of input) {
    const value = parseJsonObject(JSON.stringify(item), "settings.json sidebar section");
    if (
      typeof value.id !== "string" ||
      !value.id ||
      typeof value.name !== "string" ||
      typeof value.isCollapsed !== "boolean"
    ) {
      throw new Error("settings.json sidebar section is malformed");
    }
    const agentIds = uniqueStrings(value.agentIds, "settings.json sidebar section agentIds");
    if (value.id === AGENTS_SECTION_ID || sectionIds.has(value.id)) continue;
    sectionIds.add(value.id);
    sections.push({
      id: value.id,
      name: value.name,
      agentIds: agentIds.filter((agentId) => {
        if (claimedAgents.has(agentId)) return false;
        claimedAgents.add(agentId);
        return true;
      }),
      isCollapsed: value.isCollapsed,
    });
  }
  if (sections.length > 0) {
    sections.push({ id: AGENTS_SECTION_ID, name: "Unassigned", agentIds: [], isCollapsed: false });
  }
  return sections;
};

const parseRootSettings = (value: Record<string, unknown>): RootSettings => {
  if (value.version !== ROOT_SETTINGS_VERSION) throw new Error("settings.json version must be 1");
  const requiredBooleans = [
    "autoUpdateWhenIdleOptIn",
    "egressTunnelEnabled",
    "webauthnProxyEnabled",
  ] as const;
  for (const key of requiredBooleans) {
    if (typeof value[key] !== "boolean") throw new Error(`settings.json ${key} must be boolean`);
  }
  if (!(["unset", "allowed", "denied"] as unknown[]).includes(value.conciergeConsent)) {
    throw new Error("settings.json conciergeConsent is invalid");
  }
  const accountScopesRaw = parseJsonObject(
    JSON.stringify(value.accountScopes),
    "settings.json accountScopes"
  );
  const accountScopes = Object.fromEntries(
    Object.entries(accountScopesRaw).map(([key, scoped]) => [
      key,
      parseAccountScopedSettings(scoped, `settings.json accountScopes.${key}`),
    ])
  );
  if (value.inference === undefined) throw new Error("settings.json inference is required");
  const inference = parseJsonObject(JSON.stringify(value.inference), "settings.json inference");
  if (typeof inference.providerId !== "string" || typeof inference.modelId !== "string") {
    throw new Error("settings.json inference providerId and modelId must be strings");
  }
  const parsed: RootSettings = {
    version: 1,
    inference: inference.modelId === ""
      ? defaultServerInferenceSettings(inference.providerId, inference.reasoning)
      : serverInferenceSettings(inference.providerId, inference.modelId, inference.reasoning),
    mcpBoxServers: uniqueStrings(value.mcpBoxServers, "settings.json mcpBoxServers", true),
    autoUpdateWhenIdleOptIn: value.autoUpdateWhenIdleOptIn as boolean,
    egressTunnelEnabled: value.egressTunnelEnabled as boolean,
    webauthnProxyEnabled: value.webauthnProxyEnabled as boolean,
    conciergeConsent: value.conciergeConsent as RootSettings["conciergeConsent"],
    settingsMigrations: uniqueStrings(
      value.settingsMigrations,
      "settings.json settingsMigrations",
      true
    ),
    accountScopes,
    ...parseAccountScopedSettings(value, "settings.json"),
  };
  const optionalStrings = [
    "hasSeenOnboardingAccountScope",
    "themePreference",
    "languagePreference",
    "userTimeZone",
    "userTimeZoneOverride",
    "activeAccountScope",
  ] as const;
  for (const key of optionalStrings) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "string") throw new Error(`settings.json ${key} must be a string`);
    parsed[key] = value[key];
  }
  for (const key of ["hasSeenOnboarding", "hardwareAccelerationEnabled"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") throw new Error(`settings.json ${key} must be boolean`);
    parsed[key] = value[key];
  }
  if (value.updateTrackOverride !== undefined) {
    if (!(["stable", "nightly", "dogfood"] as unknown[]).includes(value.updateTrackOverride)) {
      throw new Error("settings.json updateTrackOverride is invalid");
    }
    parsed.updateTrackOverride = value.updateTrackOverride as RootSettings["updateTrackOverride"];
  }
  if (value.selectedTeam !== undefined) {
    const team = parseJsonObject(JSON.stringify(value.selectedTeam), "settings.json selectedTeam");
    if (!Number.isInteger(team.teamId) || typeof team.accountScope !== "string") {
      throw new Error("settings.json selectedTeam is malformed");
    }
    parsed.selectedTeam = { teamId: team.teamId as number, accountScope: team.accountScope };
  }
  if (value.notifications !== undefined) {
    const notifications = parseJsonObject(
      JSON.stringify(value.notifications),
      "settings.json notifications"
    );
    const result: NonNullable<RootSettings["notifications"]> = {};
    if (notifications.isEnabled !== undefined) {
      if (typeof notifications.isEnabled !== "boolean")
        throw new Error("settings.json notifications.isEnabled must be boolean");
      result.isEnabled = notifications.isEnabled;
    }
    if (notifications.allowedApps !== undefined) {
      result.allowedApps = uniqueStrings(
        notifications.allowedApps,
        "settings.json notifications.allowedApps"
      );
    }
    for (const key of ["minIntervalMs", "maxPerWindow", "windowMs"] as const) {
      if (notifications[key] === undefined) continue;
      if (typeof notifications[key] !== "number" || !Number.isFinite(notifications[key])) {
        throw new Error(`settings.json notifications.${key} must be a number`);
      }
      result[key] = notifications[key];
    }
    parsed.notifications = result;
  }
  if (value.desktopNotificationPreferences !== undefined) {
    const preferences = parseJsonObject(
      JSON.stringify(value.desktopNotificationPreferences),
      "settings.json desktopNotificationPreferences"
    );
    const result: NonNullable<RootSettings["desktopNotificationPreferences"]> = {};
    if (preferences.playSound !== undefined) {
      if (typeof preferences.playSound !== "boolean")
        throw new Error("settings.json desktopNotificationPreferences.playSound must be boolean");
      result.playSound = preferences.playSound;
    }
    if (preferences.sound !== undefined) {
      if (typeof preferences.sound !== "string")
        throw new Error("settings.json desktopNotificationPreferences.sound must be a string");
      result.sound = preferences.sound;
    }
    parsed.desktopNotificationPreferences = result;
  }
  if (value.pinnedAgentIds !== undefined) {
    parsed.pinnedAgentIds = uniqueStrings(value.pinnedAgentIds, "settings.json pinnedAgentIds");
  }
  if (value.sidebarSections !== undefined) {
    parsed.sidebarSections = normalizeSidebarSections(value.sidebarSections);
  }
  return parsed;
};

type MemoryScope = "agent" | "user";
type MemoryWrite = {
  scope: MemoryScope;
  tier: "profile" | "log";
  fact: string;
  path?: string;
  at?: Date;
};
type MemoryInsertResult = {
  saved: boolean;
  logicalId: string;
  content: string;
  id?: string;
  /** Why nothing was saved, and for a duplicate the fact that already holds the text. */
  reason?: "empty" | "duplicate" | "retired" | "private";
  existingId?: string;
};
type MemoryReplaceResult = {
  saved: boolean;
  logicalId: string;
  content: string;
  id: string;
  supersededId: string;
  /** Another assistant's shard still holds an active copy of the old shared sentence. */
  otherCopy?: boolean;
};

function checkedPath(input: { scope: MemoryScope; path?: string; tier?: string }) {
  if (!input.path) return "";
  const type =
    input.path === "/bot/rules"
      ? "behavior"
      : input.path === "/me/profile"
        ? "user_profile"
        : input.path.startsWith("/bot/workstream/")
          ? "workstream"
          : "world";
  const location = memoryLocation(type, input.path);
  if (input.scope !== location.scope || (input.tier && input.tier !== location.tier))
    throw new ApiError(400, "memory_scope_mismatch", "Memory type and file do not agree");
  return location.path;
}

/** Overnight review is on unless the setting says otherwise in any common spelling. */
export const memoryDreamingEnabled = (value = process.env.OPENTEAM_MEMORY_DREAMING): boolean =>
  !["false", "0", "off", "no"].includes((value ?? "").trim().toLowerCase());

/** A reply that fails validation this many times for one turn is dropped, not retried forever. */
const MEMORY_REVIEW_REJECT_LIMIT = 3;

/**
 * Provider calls that may fail in a row for one turn before its per-turn review
 * is given up. A try makes up to three calls, so this is reached on the third try.
 */
const MEMORY_REVIEW_PROVIDER_FAILURE_LIMIT = 8;

/** First wait before background recovery retries a failed memory review; it doubles up to the maximum. */
export const MEMORY_REVIEW_RETRY_BASE_MS = 30_000;
export const MEMORY_REVIEW_RETRY_MAX_MS = 15 * 60_000;

const canonicalMemoryBotId = (value: string): string => {
  if (!UUID_FOLDER.test(value)) throw new ApiError(404, "bot_not_found", "Bot not found");
  return canonicalAgentId(value);
};

/** A bot's own facts, or its shard of the shared user memory. */
const memoryNamespace = (botId: string, scope: MemoryScope): string =>
  scope === "agent" ? `agent:${canonicalAgentId(botId)}` : `user:agent:${canonicalAgentId(botId)}`;

// A review may write to both files. Serialize publication (never inference)
// with all writers of the shared profile, including cross-writer forget.
const lockSharedMemory = (tx: Tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('memory:shared-profile'))`;
const lockMemoryNamespace = async (tx: Tx, namespace: string) => {
  if (namespace.startsWith("user:agent:")) await lockSharedMemory(tx);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`memory:${namespace}`}))`;
};

/** /me/profile lists user_profile facts beside older shared_profile ones. The
 * same sentence is one fact there, so each address has a twin at the other. */
const profileTwinPath = (scope: MemoryScope, tier: string, path: string): string | undefined =>
  scope === "user" && tier === "profile" && (path === "/me/profile" || !path) ? (path ? "" : "/me/profile") : undefined;

/** The type name a stored fact is changed under. */
const storedMemoryType = (row: { scope: string; tier: string; path: string }): string =>
  row.path === "/bot/rules" ? "behavior"
  : row.path === "/me/profile" ? "user_profile"
  : row.path.startsWith("/bot/workstream/") ? "workstream"
  : row.path ? "world"
  : `${row.scope === "user" ? "shared_" : ""}${row.tier === "profile" ? "profile" : "journal"}`;

/** A save or correction the bot asked for is refused when over the limit, never cut short. */
const refuseOverlongFact = (fact: string, provenance: MemoryProvenance): void => {
  const length = tidyMemoryContent(fact).length;
  if (provenance.source === "tool" && length > MAX_MEMORY_CONTENT)
    throw new ApiError(400, "memory_fact_too_long",
      `the fact is ${length} characters and the limit is ${MAX_MEMORY_CONTENT}. Split it into shorter facts that each make sense alone, then save each one.`);
};

const scoreFact = (fact: { importance: number; createdAt: Date; sourceOrdinal: number }): number =>
  Math.log2(Math.max(fact.importance, 0.01)) +
  fact.createdAt.getTime() / (30 * 24 * 60 * 60 * 1_000);

const selectFacts = <
  T extends {
    logicalId: string;
    fact: string;
    importance: number;
    createdAt: Date;
    sourceOrdinal: number;
  },
>(
  facts: T[],
  maximum: number,
  characterBudget: number,
  options: { sourceOrder?: boolean; rankByImportance?: boolean } = {}
): { selected: T[]; omitted: number } => {
  const { sourceOrder = false, rankByImportance = false } = options;
  const unique = new Map<string, T>();
  for (const fact of facts) {
    const current = unique.get(normalizeMemoryContent(fact.fact).toLowerCase());
    if (
      !current ||
      fact.createdAt > current.createdAt ||
      (sourceOrder &&
        fact.createdAt.getTime() === current.createdAt.getTime() &&
        fact.sourceOrdinal > current.sourceOrdinal)
    ) {
      unique.set(normalizeMemoryContent(fact.fact).toLowerCase(), fact);
    }
  }
  const ranked = [...unique.values()].sort(
    (a, b) =>
      (rankByImportance
        ? scoreFact(b) - scoreFact(a)
        : b.createdAt.getTime() - a.createdAt.getTime()) ||
      (sourceOrder ? b.sourceOrdinal - a.sourceOrdinal : (a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : 0))
  );
  const selected: T[] = [];
  let remaining = characterBudget;
  for (const fact of ranked) {
    const lineLength = fact.fact.length + 32;
    if (selected.length >= maximum || (selected.length > 0 && lineLength > remaining)) continue;
    selected.push(fact);
    remaining -= lineLength;
  }
  return { selected, omitted: ranked.length - selected.length };
};

const mergeWriterShards = <
  T extends {
    logicalId: string;
    fact: string;
    tier: string;
    importance: number;
    createdAt: Date;
    sourceOrdinal: number;
    writtenByBotId: string | null;
  },
>(
  facts: T[],
  recentPerWriter: number
): T[] => {
  const byWriter = new Map<string, T[]>();
  for (const fact of facts) {
    const writer = fact.writtenByBotId ?? "";
    const entries = byWriter.get(writer) ?? [];
    entries.push(fact);
    byWriter.set(writer, entries);
  }
  const limited: Array<{ writer: string; fact: T }> = [];
  for (const writer of [...byWriter.keys()].sort()) {
    const entries = byWriter.get(writer) ?? [];
    const profile = selectFacts(
      entries.filter((fact) => fact.tier === "profile"),
      100,
      Number.MAX_SAFE_INTEGER,
      { sourceOrder: true }
    ).selected;
    const recent = selectFacts(
      entries.filter((fact) => fact.tier !== "profile"),
      recentPerWriter,
      Number.MAX_SAFE_INTEGER,
      { sourceOrder: true, rankByImportance: true }
    ).selected;
    limited.push(...[...profile, ...recent].map((fact) => ({ writer, fact })));
  }
  const merged = new Map<string, { writer: string; fact: T }>();
  for (const candidate of limited) {
    const current = merged.get(normalizeMemoryContent(candidate.fact.fact).toLowerCase());
    if (!current || candidate.fact.createdAt > current.fact.createdAt) {
      merged.set(normalizeMemoryContent(candidate.fact.fact).toLowerCase(), candidate);
    }
  }
  return [...merged.values()].map((entry) => entry.fact);
};

export class AgentDataStore {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly assetRoot: string;
  private watcher: FSWatcher | null = null;
  private watcherStarting: Promise<void> | null = null;
  private watcherScanTimer: ReturnType<typeof setInterval> | null = null;
  private watcherScan: Promise<void> | null = null;
  private readonly pendingIdentityAnnouncements = new Map<string, PendingIdentityAnnouncement>();
  private readonly watcherTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watcherTasks = new Set<Promise<void>>();
  private readonly agentAttachmentPaths = new Map<string, string>();
  private readonly agentAttachmentPathLookups = new Map<string, Promise<string | null>>();
  private readonly memoryInference: MemoryInference | null;
  private dreamCursor?: string;
  /** Bots whose last memory review failed, and when background recovery may try again. */
  private readonly memoryReviewBackoff = new Map<string, { failures: number; retryAt: number }>();
  private timelineEventSink:
    | ((
        tx: Tx,
        input: {
          botId: string;
          clientId: string;
          event: AgentTimelineEvent;
          occurredAt?: Date;
        }
      ) => Promise<unknown>)
    | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    options: AgentDataStoreOptions = {}
  ) {
    this.root = resolve(
      options.root ?? process.env.OPENTEAM_AGENT_DATA_ROOT ?? "/home/box/agent-data"
    );
    this.workspaceRoot = resolve(
      options.workspaceRoot ?? process.env.OPENTEAM_WORKSPACE_ROOT ?? "/workspace"
    );
    this.assetRoot = resolve(
      options.assetRoot ??
        process.env.OPENTEAM_ASSET_ROOT ??
        join(resolve(this.root, ".."), ".openteam-assets")
    );
    this.memoryInference = options.memoryInference ?? null;
  }

  setTimelineEventSink(
    sink: (
      tx: Tx,
      input: {
        botId: string;
        clientId: string;
        event: AgentTimelineEvent;
        occurredAt?: Date;
      }
    ) => Promise<unknown>
  ): void {
    this.timelineEventSink = sink;
  }

  private async withFileMutation<T>(
    botId: string,
    key: string,
    action: (tx: Tx) => Promise<T>,
    timeoutMs?: number
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${botId}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-file:${key}`}))`;
      return action(tx);
    }, timeoutMs ? { maxWait: 10_000, timeout: timeoutMs } : undefined);
  }

  private async withRootFileMutation<T>(key: string, action: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`root-file:${key}`}))`;
      return action(tx);
    });
  }

  botDirectory(botId: string): string {
    return join(this.root, "agents", safeFolderId(botId, "bot id"));
  }

  workflowsDirectory(): string {
    return join(this.root, "workflows");
  }

  managedSkillsDirectory(): string {
    return join(this.root, "managed-skills");
  }

  pluginSkillsDirectory(): string {
    return join(this.root, "plugin-skills");
  }

  pluginsDirectory(): string {
    return join(this.root, "plugins");
  }

  connectorSecretsDirectory(): string {
    return join(this.root, "connector-secrets");
  }

  async writeConnectorSecret(
    botId: string,
    platform: string,
    field: string,
    value: string
  ): Promise<void> {
    const safeBotId = safeFolderId(botId, "bot id");
    const safePlatform = safeFolderId(platform, "connector platform");
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(field)) {
      throw new Error("Connector credential field is invalid");
    }
    const directory = join(this.connectorSecretsDirectory(), safeBotId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const path = join(directory, `${safePlatform}.json`);
    const current = parseJsonObject((await readText(path)) ?? "{}", path);
    await atomicWrite(path, jsonFile({ ...current, [field]: value }), 0o600);
  }

  private async ensureSharedRoot(): Promise<void> {
    // Agent tools use a different UID in the shared group. They need traversal
    // to catalogued skills/profiles; private children keep their own modes.
    await mkdir(this.root, { recursive: true, mode: 0o710 });
    const mode = (await stat(this.root)).mode & 0o7777;
    if (!(mode & 0o010)) await chmod(this.root, mode | 0o010);
  }

  async ensureRuntimeDirectories(): Promise<void> {
    await this.ensureSharedRoot();
    const rootSettingsPath = join(this.root, "settings.json");
    if ((await readText(rootSettingsPath)) === null) {
      await atomicWrite(rootSettingsPath, jsonFile(defaultRootSettings()), 0o600);
    }
    await chmod(rootSettingsPath, 0o600);
    await Promise.all(
      [
        this.workflowsDirectory(),
        this.managedSkillsDirectory(),
        this.pluginSkillsDirectory(),
        this.pluginsDirectory(),
        this.connectorSecretsDirectory(),
      ].map((directory) => mkdir(directory, { recursive: true, mode: 0o755 }))
    );
    await chmod(this.connectorSecretsDirectory(), 0o700);
    await this.syncManagedSkills();
  }

  private async syncManagedSkills(): Promise<void> {
    const directory = this.managedSkillsDirectory();
    const enabled = process.env.OPENTEAM_MANAGED_SKILLS !== "false";
    const activeIds = new Set(enabled ? managedSkills.skills.map((skill) => skill.id) : []);
    // This directory is owned by the managed catalog. Retire removed workflows
    // before checking the cache, including when its metadata is missing or stale.
    for (const id of await listDirectories(directory)) {
      if (!activeIds.has(id)) await rm(join(directory, id), { recursive: true, force: true });
    }
    if (!enabled) {
      await atomicWrite(join(this.managedSkillsDirectory(), "cache.json"), jsonFile({ version: "disabled", skills: [] }), 0o444);
      return;
    }
    const cachePath = join(this.managedSkillsDirectory(), "cache.json");
    const current = await readText(cachePath);
    if (current) {
      try {
        if (JSON.parse(current).version === managedSkills.version && (await Promise.all(managedSkills.skills.map(async (skill) => (await readText(join(this.managedSkillsDirectory(), skill.id, "SKILL.md"))) === skill.content))).every(Boolean)) return;
      } catch { /* Repair an invalid or incomplete managed cache. */ }
    }
    const records = [];
    for (const skill of managedSkills.skills) {
      const filePath = join(this.managedSkillsDirectory(), skill.id, "SKILL.md");
      await mkdir(dirname(filePath), { recursive: true, mode: 0o755 });
      await atomicWrite(filePath, skill.content, 0o444);
      const parsed = parseSkillFile(skill.content, filePath);
      const agents = managedSkillAgents(skill);
      records.push({ id: skill.id, name: parsed.name, description: parsed.description, filePath, ...(agents ? { agents } : {}) });
    }
    await atomicWrite(cachePath, jsonFile({ version: managedSkills.version, fetchedAt: Date.now(), skills: records }), 0o444);
  }

  async syncPluginSkillCache(
    plugins: readonly {
      id: string;
      name: string;
      version?: string | null;
      publisher?: string | null;
      skills: readonly { name: string; description: string; body: string; path?: string }[];
      files?: Record<string, string>;
      binaryFiles?: Record<string, string>;
    }[],
    currentUserId = "openteam"
  ): Promise<void> {
    await this.ensureRuntimeDirectories();
    const fetchedAt = Date.now();
    const managedCachePath = join(this.managedSkillsDirectory(), "cache.json");
    if ((await readText(managedCachePath)) === null) {
      await atomicWrite(managedCachePath, jsonFile({ fetchedAt, skills: [] }), 0o600);
    }

    const records: Array<Record<string, unknown>> = [];
    const packages: Array<Record<string, unknown>> = [];
    for (const plugin of plugins) {
      const pluginId = slugify(plugin.id, "plugin");
      const revision = digest(
        JSON.stringify({ version: plugin.version ?? "0", skills: plugin.skills, files: plugin.files, binaryFiles: plugin.binaryFiles })
      ).slice(0, 16);
      const installPath = join(
        this.pluginsDirectory(),
        "cache",
        slugify(plugin.publisher || "openteam", "publisher"),
        pluginId,
        revision
      );
      packages.push({ pluginId: plugin.id, pluginVersion: plugin.version, installPath, revision });
      for (const [path, content] of Object.entries(plugin.files ?? {})) {
        await atomicWrite(join(installPath, safePackagePath(path)), content, content.startsWith("#!") ? 0o555 : 0o444);
      }
      for (const [path, content] of Object.entries(plugin.binaryFiles ?? {})) {
        await atomicWrite(join(installPath, safePackagePath(path)), Buffer.from(content, "base64"));
      }
      for (const skill of plugin.skills) {
        const id = slugify(`${pluginId}-${skill.name}`, "skill");
        const skillRelativePath = join(skill.path ? safePackagePath(skill.path) : join("skills", id), "SKILL.md");
        const filePath = join(installPath, skillRelativePath);
        await atomicWrite(
          filePath,
          originalSkillMarkdown(skill, plugin.files?.[skillRelativePath]) ?? renderSkillFile({
            name: skill.name,
            description: skill.description,
            body: skill.body,
          })
        );
        records.push({
          id,
          pluginId,
          pluginName: plugin.name,
          name: skill.name,
          description: skill.description,
          filePath,
          pluginVersion: plugin.version ?? undefined,
          installPath,
          skillRelativePath,
        });
      }
    }
    await atomicWrite(
      join(this.pluginSkillsDirectory(), "cache.json"),
      jsonFile({ fetchedAt, currentUserId, skills: records, packages, authBlocked: [] }),
      0o644 // Non-secret skill index must be readable by the unprivileged Bot process.
    );
  }

  async deleteAgentFiles(botId: string): Promise<void> {
    safeFolderId(botId, "bot id");
    const timer = this.watcherTimers.get(botId);
    if (timer) clearTimeout(timer);
    this.watcherTimers.delete(botId);
    for (const key of this.pendingIdentityAnnouncements.keys()) {
      if (key.startsWith(`${botId}:`)) this.pendingIdentityAnnouncements.delete(key);
    }
    await this.withFileMutation(botId, "lifecycle", async (tx) => {
      await rm(this.botDirectory(botId), { recursive: true, force: true });
      await tx.agentFileState.deleteMany({ where: { botId } });
    });
  }

  /** Only the live first round started by the owner can look up and forget profile facts.
   * A session, a room id or an origin string alone is insufficient. Never inherit this
   * exception in a follow-up round, routine, peer wake or background continuation. */
  async ownerGroupTurn(botId: string, runId?: string | null, db: Tx = this.prisma): Promise<boolean> {
    if (!runId || !UUID_FOLDER.test(runId)) return false;
    const run = await db.run.findFirst({
      where: {
        id: runId, botId, status: "running", origin: "group",
        channel: { kind: "group", archivedAt: null, members: { some: { botId } } },
        delivery: { botId, round: { roundIndex: 0 } },
        inboxEvents: { some: { type: "group.message" } },
      },
      select: {
        channelId: true,
        delivery: { select: { round: { select: {
          channelId: true, rootMessageId: true,
          triggerMessage: { select: {
            id: true, channelId: true, sender: true, senderBotId: true, content: true,
            metadata: true, routineExecution: { select: { id: true } },
          } },
        } } } },
      },
    });
    const round = run?.delivery?.round;
    return !!round && round.channelId === run?.channelId &&
      round.triggerMessage.channelId === round.channelId && round.rootMessageId === round.triggerMessage.id &&
      !round.triggerMessage.routineExecution && isOwnerText(round.triggerMessage) &&
      !(await peerOfRun(db, botId, runId));
  }

  /** Outside a direct chat, never preload the owner's shared facts. */
  async isSharedConversation(botId: string, channelId?: string | null, origin?: string, db: Tx = this.prisma): Promise<boolean> {
    // Direct peer messages are routed through the recipient's owner DM. The
    // channel by itself does not identify who initiated the wake.
    const peer = origin === "agent" || origin === "group";
    if (!channelId) return peer;
    const channel = await db.channel.findFirst({
      where: { id: channelId, archivedAt: null, members: { some: { botId } } },
      select: { kind: true },
    });
    if (!channel) throw new ApiError(403, "memory_context_unavailable", "Bot is not a member of this conversation");
    return peer || channel.kind !== "bot_dm";
  }

  async projectBot(botId: string): Promise<void> {
    await this.initializeBot(botId);
  }

  async initializeBot(botId: string): Promise<void> {
    await this.withFileMutation(botId, "initialize", async (tx) => {
      const bot = await tx.bot.findUnique({
        where: { id: botId },
        include: { subagentIdentity: { select: { id: true } } },
      });
      if (!bot || bot.status === "archived" || bot.subagentIdentity) return;
      await this.ensureSharedRoot();
      const directory = this.botDirectory(botId);
      await ensureEditableBotDirectory(directory);
      if ((await readText(join(directory, "profile.json"))) === null) {
        await writeEditableBotFile(join(directory, "profile.json"), jsonFile(profileDocument(bot)));
      }
      if ((await readText(join(directory, "settings.json"))) === null) {
        await writeEditableBotFile(
          join(directory, "settings.json"),
          jsonFile({ notifyOnAgentUpdates: true })
        );
      }
      // Repair pre-existing server-owned projections as well as new bots.
      for (const file of ["profile.json", "settings.json"]) {
        const path = join(directory, file);
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await handle.stat();
          const mode = info.mode & 0o7777;
          // An agent-owned file is already writable by the agent UID; the
          // server must not fail initialization trying to chmod another owner.
          if (info.isFile() && info.uid === process.getuid?.() && (mode & 0o060) !== 0o060)
            await handle.chmod(mode | 0o060);
        } finally { await handle.close(); }
      }
      if (bot.templateRecipe) {
        // The recipe lives in the creation transaction until all materialization
        // succeeds. Deterministic paths make retries after a crash idempotent.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('root-file:workflows'))`;
        const recipe = parseBotRecipe(bot.templateRecipe);
        const count = await tx.savedSkill.count();
        if (count + recipe.skills.length > MAX_SAVED_SKILLS) throw new Error(`Import would exceed the ${MAX_SAVED_SKILLS} saved-skill limit`);
        for (const memory of recipe.memory) {
          const date = memory.createdAt && Number.isFinite(Date.parse(memory.createdAt)) ? new Date(memory.createdAt) : bot.createdAt;
          await this.insertMemoryFact(tx, botId, {
            scope: "agent", tier: memory.kind ?? "profile", fact: memory.content, at: date,
            path: memory.kind === "log" ? "/bot/workstream/template-import" : "/bot/rules",
          }, { source: "template" });
        }
        // Keep quoted names to at most two characters per input unit. JSON
        // escapes for controls alone could otherwise crowd out the setup steps.
        const quotedName = (name: string) => JSON.stringify(name.replace(/[\p{Cc}\p{Cs}]/gu, " "));
        const setupFacts: string[] = [];
        for (const [index, skill] of recipe.skills.entries()) {
          const slug = `template-${botId}-${index}`;
          const input = { slug, name: skill.name, description: skill.description || `Reusable ${skill.name} workflow`, body: skill.content };
          await writeSkillFile(this.workflowsDirectory(), input);
          await tx.savedSkill.upsert({ where: { slug }, create: { ...input, botId: null }, update: {} });
          setupFacts.push(`Imported skill ${quotedName(skill.name)} is available in the shared skills library.`);
        }
        for (const [index, routine] of recipe.routines.entries()) {
          // Include the ordinal when slugifying so a non-Latin name never
          // falls back to a timestamp or changes its filename on retry.
          const file = `template-routines/${slugify(`${index}-${routine.slug}`, "routine")}.md`;
          await atomicWrite(join(directory, file), `# ${routine.name || routine.slug}\n\n${routine.description}\n\n${routine.content}\n`);
          setupFacts.push(`Proposed routine ${quotedName(routine.name || routine.slug)} is in this Bot's ${file}. It is not scheduled. Configure its destinations and trigger with the user before enabling it.`);
        }
        for (const plugin of recipe.plugins) {
          setupFacts.push(`Template plugin requirement: ${plugin.pluginId}. Import grants no account access.`);
        }
        if (recipe.gettingStarted) {
          setupFacts.push(`On the first conversation, read the imported skill ${quotedName(recipe.gettingStarted.skill)} and use it to guide setup with the user.`);
        }
        // Template setup uses the existing memory path, not a private bot-instructions field.
        // Keep each bounded recipe item separate so memory normalization cannot truncate later notes.
        for (const fact of setupFacts) {
          await this.insertMemoryFact(tx, botId, {
            scope: "agent", tier: "profile", path: "/bot/rules", fact, at: bot.createdAt,
          }, { source: "template" });
        }
        await tx.bot.update({ where: { id: botId }, data: { templateRecipe: Prisma.DbNull } });
      }
    });
  }

  async writeBotFiles(
    botId: string,
    targets: BotFileTarget[] = ["profile", "settings", "avatar"]
  ): Promise<void> {
    await this.initializeBot(botId);
    await this.withFileMutation(botId, "bot-files", (tx) =>
      this.writeBotFilesInTransaction(tx, botId, targets)
    );
  }

  async mutateBotFiles<T>(
    botId: string,
    targets: BotFileTarget[],
    mutate: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    await this.initializeBot(botId);
    return this.withFileMutation(botId, "bot-files", async (tx) => {
      const result = await mutate(tx);
      await this.writeBotFilesInTransaction(tx, botId, targets);
      return result;
    });
  }

  private async writeBotFilesInTransaction(
    tx: Prisma.TransactionClient,
    botId: string,
    targets: BotFileTarget[]
  ): Promise<void> {
    const bot = await tx.bot.findUnique({
      where: { id: botId },
      include: { subagentIdentity: { select: { id: true } } },
    });
    if (!bot || !["active", "provisioning"].includes(bot.status) || bot.subagentIdentity) return;
    const directory = this.botDirectory(botId);
    if (targets.includes("profile")) {
      const path = join(directory, "profile.json");
      const current = await readText(path);
      let binding: Record<string, string> = {};
      if (current) {
        try {
          const value = parseJsonObject(current, "profile.json");
          const serverId =
            typeof value.serverId === "string" && value.serverId.trim()
              ? value.serverId.trim()
              : null;
          const harness =
            value.harness === "temporal" || value.harness === "box" ? value.harness : null;
          binding = {
            ...(serverId ? { serverId } : {}),
            ...(harness ? { harness } : {}),
          };
        } catch {
          binding = {};
        }
      }
      await writeEditableBotFile(path, jsonFile({ ...profileDocument(bot), ...binding }));
    }
    if (targets.includes("settings")) {
      const path = join(directory, "settings.json");
      const current = await readText(path);
      let value: Record<string, unknown> = {};
      if (current !== null) {
        try {
          value = parseJsonObject(current, "settings.json");
        } catch {
          value = {};
        }
      }
      delete value.hiddenFromSidebar;
      await writeEditableBotFile(path, jsonFile({ ...value, ...settingsDocument(bot) }));
    }
    if (targets.includes("avatar")) {
      const existing = await this.avatarFiles(botId);
      if (!bot.avatarPath) {
        await this.clearAvatarFiles(botId);
      } else if (existing.length === 0) {
        await this.installAvatarFromPath(botId, bot.avatarPath);
      }
    }
  }

  async writeBotSettings(
    botId: string,
    update: {
      notifyOnAgentUpdates?: boolean;
    }
  ): Promise<void> {
    await this.initializeBot(botId);
    await this.withFileMutation(botId, "settings", async (tx) => {
      if ((await tx.bot.count({ where: { id: botId, status: "active" } })) === 0) return;
      const path = join(this.botDirectory(botId), "settings.json");
      const current = await readText(path);
      let value: Record<string, unknown> = {};
      if (current !== null) {
        try {
          value = parseJsonObject(current, "settings.json");
        } catch {
          value = {};
        }
      }
      const definedUpdate = Object.fromEntries(
        Object.entries(update).filter(([, candidate]) => candidate !== undefined)
      );
      delete value.hiddenFromSidebar;
      await writeEditableBotFile(path, jsonFile({ ...value, ...definedUpdate }));
    });
  }

  async setAvatarFromPath(
    botId: string,
    supplied: string | null
  ): Promise<{
    path: string | null;
    resolvedPath: string | null;
    bytes: number;
  }> {
    await this.initializeBot(botId);
    return this.withFileMutation(botId, "avatar", async (tx) => {
      if ((await tx.bot.count({ where: { id: botId, status: "active" } })) === 0) {
        throw new Error("Cannot update the avatar for an inactive bot");
      }
      if (supplied === null) {
        await tx.bot.update({
          where: { id: botId },
          data: { avatarPath: null },
        });
        await this.clearAvatarFiles(botId);
        return { path: null, resolvedPath: null, bytes: 0 };
      }
      return this.installAvatarFromPath(botId, supplied);
    });
  }

  private async migrateBot(botId: string): Promise<void> {
    await this.withFileMutation(botId, "migration", async (tx) => {
      const migrationKey = `migration:file-native-v3:${botId}`;
      if (await tx.agentFileState.findUnique({ where: { path: migrationKey } })) return;
      const bot = await tx.bot.findUnique({ where: { id: botId } });
      if (!bot || bot.status === "archived") return;

      const migrated = { skills: 0, automations: 0 };

      const globalSkillRoot = this.workflowsDirectory();
      await mkdir(globalSkillRoot, { recursive: true, mode: 0o755 });
      const globalSkillFolders = new Set(await listDirectories(globalSkillRoot));
      const skills = await tx.savedSkill.findMany({
        where: { botId },
        orderBy: { createdAt: "asc" },
      });
      const legacyRoots = [
        join(this.botDirectory(botId), "skills"),
        join(this.botDirectory(botId), "workflows"),
      ];
      for (const legacyRoot of legacyRoots) {
        for (const sourceSlug of await listDirectories(legacyRoot)) {
          const sourcePath = join(legacyRoot, sourceSlug, "SKILL.md");
          const text = await readText(sourcePath, 116_384);
          if (text === null) continue;
          const parsed = parseSkillFile(text, `legacy skill ${sourceSlug}`);
          let targetSlug = sourceSlug;
          if (globalSkillFolders.has(targetSlug)) {
            const globalText = await readText(
              join(globalSkillRoot, targetSlug, "SKILL.md"),
              116_384
            );
            if (globalText === text) {
              await rm(join(legacyRoot, sourceSlug), { recursive: true, force: true });
              continue;
            }
            targetSlug = uniqueSlug(parsed.name, "skill", globalSkillFolders);
          }
          await rename(join(legacyRoot, sourceSlug), join(globalSkillRoot, targetSlug));
          globalSkillFolders.add(targetSlug);
          const existing = skills.find(
            (skill) => skill.slug === sourceSlug || skill.id === sourceSlug
          );
          if (existing) {
            await tx.savedSkill.update({
              where: { id: existing.id },
              data: {
                slug: targetSlug,
                botId: null,
                name: parsed.name,
                description: parsed.description,
                body: parsed.body,
                frontmatter: asInputJson(parsed.frontmatter),
              },
            });
          } else {
            await tx.savedSkill.create({
              data: {
                botId: null,
                slug: targetSlug,
                name: parsed.name,
                description: parsed.description,
                body: parsed.body,
                frontmatter: asInputJson(parsed.frontmatter),
              },
            });
          }
          migrated.skills += 1;
        }
        await rm(legacyRoot, { recursive: true, force: true });
      }
      for (const skill of skills) {
        const current = await tx.savedSkill.findUnique({ where: { id: skill.id } });
        if (!current || globalSkillFolders.has(current.slug)) continue;
        const targetSlug = uniqueSlug(current.name, "skill", globalSkillFolders);
        await writeSkillFile(globalSkillRoot, {
          slug: targetSlug,
          name: current.name,
          description: current.description,
          body: current.body,
          frontmatter:
            current.frontmatter &&
            typeof current.frontmatter === "object" &&
            !Array.isArray(current.frontmatter)
              ? (current.frontmatter as Record<string, unknown>)
              : undefined,
        });
        globalSkillFolders.add(targetSlug);
        if (current.slug !== targetSlug) {
          await tx.savedSkill.update({
            where: { id: current.id },
            data: { slug: targetSlug },
          });
        }
        migrated.skills += 1;
      }

      const automationRoot = join(this.botDirectory(botId), "automations");
      const automationFolders = new Set(await listDirectories(automationRoot));
      const routines = await this.prisma.routine.findMany({
        where: { botId, deletedAt: null },
        orderBy: { createdAt: "asc" },
      });
      for (const routine of routines) {
        const sourceSlug = automationFolders.has(routine.slug)
          ? routine.slug
          : automationFolders.has(routine.id)
            ? routine.id
            : null;
        const targetSlug =
          sourceSlug && sourceSlug !== routine.id
            ? sourceSlug
            : uniqueSlug(routine.name, "automation", automationFolders);
        if (sourceSlug && sourceSlug !== targetSlug) {
          await rename(join(automationRoot, sourceSlug), join(automationRoot, targetSlug));
          automationFolders.delete(sourceSlug);
        } else if (!sourceSlug) {
          await writeAutomationFiles(this.botDirectory(botId), {
            ...routine,
            slug: targetSlug,
            runLedger: routine.runLedger,
          });
        }
        automationFolders.add(targetSlug);
        if (routine.slug !== targetSlug) {
          await this.prisma.routine.update({
            where: { id: routine.id },
            data: { slug: targetSlug },
          });
        }
        migrated.automations += 1;
      }

      const legacyManifest = join(this.botDirectory(botId), ".openteam-projection.json");
      await Promise.all([
        rm(join(this.botDirectory(botId), "instructions.md"), { force: true }),
        rm(legacyManifest, { force: true }),
        rm(join(this.botDirectory(botId), ".openteam-projection.legacy.json"), { force: true }),
      ]);
      await tx.agentFileState.upsert({
        where: { path: migrationKey },
        create: {
          path: migrationKey,
          botId,
          kind: "migration",
          digest: "3",
          validDigest: "3",
          exists: true,
        },
        update: {
          botId,
          kind: "migration",
          digest: "3",
          validDigest: "3",
          exists: true,
          error: null,
        },
      });
    });
  }

  async reconcileBot(botId: string): Promise<ReconcileResult> {
    safeFolderId(botId, "bot id");
    const active = await this.prisma.bot.findFirst({
      where: { id: botId, status: { not: "archived" } },
      select: { id: true, subagentIdentity: { select: { id: true } } },
    });
    if (!active || active.subagentIdentity) return { warnings: [] };
    await this.initializeBot(botId);
    await this.migrateBot(botId);
    const warnings: string[] = [];
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${botId}`}))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${AGENT_LOCK}:${botId}`}))`;
        const bot = await tx.bot.findUnique({ where: { id: botId } });
        if (!bot || bot.status === "archived") return;
        await this.reconcileProfile(tx, botId, warnings);
        await this.reconcileSettings(tx, botId, warnings);
        await this.reconcileAvatar(tx, botId, warnings);
        await this.reconcileConnectors(tx, botId, warnings);
        await this.reconcileSkills(tx, warnings);
        await this.reconcileAutomations(tx, botId, warnings);
        await this.reconcileGroups(tx, botId, warnings);
        await mkdir(this.workflowsDirectory(), { recursive: true, mode: 0o755 });
      },
      { maxWait: 10_000, timeout: 60_000 }
    );
    return { warnings: warnings.slice(0, MAX_FILE_WARNINGS) };
  }

  async reconcileAllActiveBots(): Promise<ReconcileResult> {
    // Restore chats hidden before sidebar hiding was removed.
    await this.prisma.bot.updateMany({
      where: { subagentIdentity: { is: null }, hiddenFromSidebar: true },
      data: { hiddenFromSidebar: false },
    });
    await this.prisma.channel.updateMany({
      where: { kind: { in: ["bot_dm", "group"] }, hiddenFromSidebar: true },
      data: { hiddenFromSidebar: false },
    });
    // Subagents are durable runtime actors, not user-manageable agents. Repair
    // legacy rows defensively and keep their visibility independent of files.
    await this.prisma.bot.updateMany({
      where: {
        subagentIdentity: { isNot: null },
        OR: [{ hiddenFromSidebar: false }, { notificationsEnabled: true }],
      },
      data: { hiddenFromSidebar: true, notificationsEnabled: false },
    });
    const bots = await this.prisma.bot.findMany({
      where: { status: "active", subagentIdentity: { is: null } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    const warnings: string[] = [];
    for (const bot of bots) warnings.push(...(await this.reconcileBot(bot.id)).warnings);
    const obsolete = await this.prisma.bot.findMany({
      where: { OR: [{ status: "archived" }, { subagentIdentity: { isNot: null } }] },
      select: { id: true },
    });
    for (const bot of obsolete) {
      // A directory whose SQLite store is still open (or was already half deleted) may refuse the
      // removal; that must not abort the rest of the reconciliation pass.
      await rm(this.botDirectory(bot.id), { recursive: true, force: true }).catch((error) => {
        warnings.push(
          `obsolete agent directory ${bot.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }
    return { warnings: warnings.slice(0, 100) };
  }

  async reconcileAllAutomationFiles(): Promise<ReconcileResult> {
    const bots = await this.prisma.bot.findMany({
      where: { status: "active", subagentIdentity: { is: null } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    const warnings: string[] = [];
    for (const bot of bots) {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${bot.id}`}))`;
          await this.reconcileAutomations(tx, bot.id, warnings);
        },
        { maxWait: 10_000, timeout: 60_000 }
      );
    }
    return { warnings: warnings.slice(0, MAX_FILE_WARNINGS) };
  }

  /**
   * Reconcile one bounded page of automation folders. The filesystem watcher is
   * the low-latency path; this round-robin scan is the recovery path for missed
   * or unavailable watcher events and deliberately caps database/file work.
   */
  async reconcileAutomationFilesBatch(
    afterBotId: string | null,
    limit: number
  ): Promise<AutomationReconcileBatchResult> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("automation reconciliation batch size must be an integer from 1 to 100");
    }
    const bots = await this.prisma.bot.findMany({
      where: {
        status: "active",
        subagentIdentity: { is: null },
        ...(afterBotId ? { id: { gt: afterBotId } } : {}),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: limit + 1,
    });
    const page = bots.slice(0, limit);
    const warnings: string[] = [];
    for (const bot of page) {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${bot.id}`}))`;
          await this.reconcileAutomations(tx, bot.id, warnings);
        },
        { maxWait: 10_000, timeout: 60_000 }
      );
    }
    return {
      warnings: warnings.slice(0, MAX_FILE_WARNINGS),
      reconciled: page.length,
      nextCursor: bots.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  startWatching(): Promise<void> {
    if (this.watcherStarting) return this.watcherStarting;
    if (this.watcher) return Promise.resolve();
    this.watcherStarting = this.openWatcher().finally(() => { this.watcherStarting = null; });
    return this.watcherStarting;
  }

  private async openWatcher(): Promise<void> {
    await this.ensureRuntimeDirectories();
    try {
      let snapshot = await snapshotWatchedFiles(this.root, privateRuntimePath);
      this.watcher = watch(this.root, {
        ignoreInitial: true,
        ignored: [
          // The computer and its plugins keep private files in the other folders.
          // One this process cannot read would stop the whole watch.
          (path) => !inWatchedRoot(this.root, path),
          // Ignore these before Chokidar creates an fs.watch handle. The
          // computer's SQLite snapshots can create and remove `-journal`
          // sidecars quickly enough for Bun on Docker shared volumes to return
          // EINVAL and leave the server's event loop unresponsive.
          (path) => privateRuntimePath(path),
        ],
        awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 },
      });
      const onFileChange = (_event: string, path: string) => {
        const normalized = relative(this.root, path).split(sep).join("/");
        if (privateRuntimePath(normalized)) return;
        const globalSkillScope = ["workflows", "managed-skills", "plugin-skills"].find((scope) =>
          normalized.startsWith(`${scope}/`)
        );
        if (globalSkillScope && !normalized.endsWith(".part")) {
          const key = `__global_${globalSkillScope}__`;
          const previous = this.watcherTimers.get(key);
          if (previous) clearTimeout(previous);
          this.watcherTimers.set(
            key,
            setTimeout(() => {
              this.watcherTimers.delete(key);
              const task = this.reconcileAllActiveBots()
                .then(async () => {
                  const botIds = (
                    await this.prisma.bot.findMany({
                      where: { status: "active", subagentIdentity: { is: null } },
                      select: { id: true },
                    })
                  ).map(({ id }) => id);
                  await this.prisma.event.create({
                    data: {
                      topic: "bot.state.filesystem_changed",
                      entityId: null,
                      payload: { scope: globalSkillScope, botIds, path: normalized },
                    },
                  });
                })
                .catch((error) => console.warn("global workflow watcher", error));
              this.watcherTasks.add(task);
              void task.then(() => this.watcherTasks.delete(task));
            }, 50)
          );
          return;
        }
        const botId = normalized.match(/^agents\/([^/]+)\//)?.[1];
        if (!botId || normalized.includes("/.openteam") || normalized.endsWith(".part")) return;
        const previous = this.watcherTimers.get(botId);
        if (previous) clearTimeout(previous);
        this.watcherTimers.set(
          botId,
          setTimeout(() => {
            this.watcherTimers.delete(botId);
            const task = this.reconcileWatchedFolder(botId, normalized).catch((error) =>
              console.warn("agent-data watcher", error)
            );
            this.watcherTasks.add(task);
            void task.then(() => this.watcherTasks.delete(task));
          }, 50)
        );
      };
      this.watcher.on("all", onFileChange);
      this.watcher.on("error", (error) => console.warn("agent-data watcher", error));
      // With ignoreInitial, edits made during Chokidar's initial scan can be
      // mistaken for initial contents and never emitted. Callers may edit as
      // soon as this method resolves, so wait until subscriptions are ready.
      const watcher = this.watcher;
      await new Promise<void>((resolveReady, rejectReady) => {
        const ready = () => {
          watcher.off("error", failed);
          resolveReady();
        };
        const failed = (error: unknown) => {
          watcher.off("ready", ready);
          rejectReady(error);
        };
        watcher.once("ready", ready);
        watcher.once("error", failed);
      });
      // Native notifications (and watchFile polling) can silently miss changes.
      // Compare metadata as a backstop; unchanged stores do no database work.
      this.watcherScanTimer = setInterval(() => {
        if (this.watcherScan) return;
        this.watcherScan = snapshotWatchedFiles(this.root, privateRuntimePath)
          .then((next) => {
            if (this.watcher !== watcher) return;
            for (const [path, signature] of next) {
              if (snapshot.get(path) !== signature) onFileChange("change", path);
            }
            for (const path of snapshot.keys()) {
              if (!next.has(path)) onFileChange("unlink", path);
            }
            snapshot = next;
          })
          .catch((error) => console.warn("agent-data watcher reconciliation", error))
          .finally(() => { this.watcherScan = null; });
      }, 1_000);
      this.watcherScanTimer.unref();
    } catch (error) {
      console.warn("agent-data recursive watch unavailable; turn-start scans remain active", error);
    }
  }

  private async reconcileWatchedFolder(folderId: string, normalizedPath: string): Promise<void> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: folderId, status: { not: "archived" } },
      select: { id: true, status: true, subagentIdentity: { select: { id: true } } },
    });
    let affectedBotIds: string[];
    if (bot?.subagentIdentity) {
      return;
    }
    if (bot) {
      if (
        bot.status === "provisioning" &&
        /^agents\/[^/]+\/(?:profile|settings)\.json$/.test(normalizedPath)
      ) {
        return;
      }
      await this.reconcileBot(bot.id);
      affectedBotIds = [bot.id];
    } else {
      const group = await this.prisma.channel.findFirst({
        where: { id: folderId, kind: "group", archivedAt: null },
        select: {
          members: { orderBy: { ordinal: "asc" }, select: { botId: true } },
        },
      });
      const owner = group?.members[0]?.botId;
      if (!owner) return;
      await this.reconcileBot(owner);
      affectedBotIds = group.members.map((member) => member.botId);
    }
    await this.prisma.event.create({
      data: {
        topic: "bot.state.filesystem_changed",
        entityId: folderId,
        payload: { botIds: affectedBotIds, path: normalizedPath },
      },
    });
  }

  async stopWatching(): Promise<void> {
    await this.watcherStarting;
    if (this.watcherScanTimer) clearInterval(this.watcherScanTimer);
    this.watcherScanTimer = null;
    const watcher = this.watcher;
    this.watcher = null;
    await this.watcherScan;
    if (watcher) await watcher.close();
    for (const timer of this.watcherTimers.values()) clearTimeout(timer);
    this.watcherTimers.clear();
    this.pendingIdentityAnnouncements.clear();
    await Promise.allSettled([...this.watcherTasks]);
  }

  private async trackFile(
    tx: Tx,
    botId: string | null,
    kind: string,
    path: string,
    text: string | Uint8Array | null,
    error: string | null = null
  ): Promise<void> {
    const currentDigest = text === null ? null : digest(text);
    await tx.agentFileState.upsert({
      where: { path },
      create: {
        path,
        botId,
        kind,
        digest: currentDigest,
        validDigest: error ? null : currentDigest,
        exists: text !== null,
        error,
      },
      update: {
        digest: currentDigest,
        ...(error ? {} : { validDigest: currentDigest }),
        exists: text !== null,
        error,
        lastSeenAt: new Date(),
        generation: { increment: 1 },
      },
    });
  }

  private async reconcileProfile(tx: Tx, botId: string, warnings: string[]): Promise<void> {
    const path = join(this.botDirectory(botId), "profile.json");
    const previous = await tx.bot.findUniqueOrThrow({ where: { id: botId } });
    let text = await readText(path);
    let value: unknown;
    try {
      if (text === null) throw new Error("missing");
      value = JSON.parse(text) as unknown;
    } catch {
      value = profileDocument({ ...previous, name: "New Bot" });
      text = jsonFile(value);
      await writeEditableBotFile(path, text);
    }
    const parsed = profileValues(value);
    await tx.bot.update({ where: { id: botId }, data: parsed });
    await tx.channel.updateMany({
      where: { directKey: `bot:${botId}`, name: { not: parsed.name } },
      data: { name: parsed.name },
    });
    if (previous.name && previous.name !== parsed.name && this.timelineEventSink) {
      await this.timelineEventSink(tx, {
        botId,
        clientId: `profile-file:${randomUUID()}`,
        event: { type: "name-changed", from: previous.name, to: parsed.name },
      });
    }
    await this.trackFile(tx, botId, "profile", path, text);
  }

  private async reconcileSettings(tx: Tx, botId: string, warnings: string[]): Promise<void> {
    const path = join(this.botDirectory(botId), "settings.json");
    let text = await readText(path);
    if (text === null) {
      text = jsonFile({ notifyOnAgentUpdates: true });
      await writeEditableBotFile(path, text);
    }
    try {
      const value = parseJsonObject(text, "settings.json");
      await tx.bot.update({
        where: { id: botId },
        data: {
          notificationsEnabled:
            typeof value.notifyOnAgentUpdates === "boolean" ? value.notifyOnAgentUpdates : true,
          hiddenFromSidebar: false,
        },
      });
      await this.trackFile(tx, botId, "settings", path, text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await tx.bot.update({
        where: { id: botId },
        data: {
          notificationsEnabled: true,
          hiddenFromSidebar: false,
        },
      });
      await this.trackFile(tx, botId, "settings", path, text, message);
    }
  }

  private async reconcileAvatar(tx: Tx, botId: string, warnings: string[]): Promise<void> {
    const path = (await this.avatarFiles(botId))[0] ?? null;
    if (path === null) {
      await tx.bot.update({ where: { id: botId }, data: { avatarPath: null } });
      return;
    }
    try {
      const { bytes, canonical } = await this.readStoredAvatar(botId, path);
      await tx.bot.update({ where: { id: botId }, data: { avatarPath: canonical } });
      await this.trackFile(tx, botId, "avatar", path, bytes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`${path}: ${message}`);
      await tx.bot.update({ where: { id: botId }, data: { avatarPath: null } });
      await this.trackFile(tx, botId, "avatar", path, null, message);
    }
  }

  private async avatarFiles(botId: string): Promise<string[]> {
    const directory = this.botDirectory(botId);
    const rank = new Map(AVATAR_EXTENSIONS.map((extension, index) => [extension, index]));
    return (await listFiles(directory))
      .filter((name) => /^avatar\.(?:png|jpg|jpeg|webp|gif|svg)$/i.test(name))
      .sort(
        (left, right) =>
          (rank.get(extname(left).toLowerCase() as (typeof AVATAR_EXTENSIONS)[number]) ?? 999) -
            (rank.get(extname(right).toLowerCase() as (typeof AVATAR_EXTENSIONS)[number]) ?? 999) ||
          left.localeCompare(right)
      )
      .map((name) => join(directory, name));
  }

  private async clearAvatarFiles(botId: string): Promise<void> {
    await Promise.all((await this.avatarFiles(botId)).map((path) => rm(path, { force: true })));
  }

  private async readStoredAvatar(
    botId: string,
    path: string
  ): Promise<{ bytes: Uint8Array; canonical: string; extension: string }> {
    const directory = await realpath(this.botDirectory(botId)).catch(() =>
      this.botDirectory(botId)
    );
    const canonical = await realpath(path).catch(() => null);
    if (!canonical || !this.isInside(canonical, directory)) {
      throw new Error("avatar path must stay inside the agent directory");
    }
    const bytes = await readBytes(canonical, MAX_AVATAR_BYTES);
    const extension = bytes ? sniffAvatarExtension(bytes) : null;
    if (!bytes || !extension) {
      throw new Error("avatar must be a supported non-empty image no larger than 5 MB");
    }
    return { bytes, canonical, extension };
  }

  private async installAvatarFromPath(
    botId: string,
    supplied: string
  ): Promise<{ path: string; resolvedPath: string; bytes: number }> {
    const directory = this.botDirectory(botId);
    const canonical = await realpath(resolve(directory, supplied)).catch(() => null);
    const agentDirectory = await realpath(directory).catch(() => directory);
    const unreadable = `could not read "${basename(supplied)}" from your agent directory. The avatar source must stay inside ${directory}: write or copy the image there first, then pass that path.`;
    if (!canonical || !this.isInside(canonical, agentDirectory)) throw new Error(unreadable);
    const bytes = await readBytes(canonical, MAX_AVATAR_BYTES).catch((error: unknown) => {
      throw new Error(error instanceof Error && error.message.includes("is larger than") ? AVATAR_SIZE_REFUSAL : unreadable);
    });
    if (!bytes?.length) throw new Error(AVATAR_SIZE_REFUSAL);
    const extension = sniffAvatarExtension(bytes);
    if (!extension) throw new Error("that file is not a recognized image (png, jpg, webp, gif, or svg).");
    await this.clearAvatarFiles(botId);
    const destination = join(directory, `avatar${extension}`);
    await atomicWrite(destination, bytes);
    const resolvedPath = await realpath(destination);
    await this.prisma.bot.update({ where: { id: botId }, data: { avatarPath: resolvedPath } });
    return { path: supplied, resolvedPath, bytes: bytes.length };
  }

  private async reconcileConnectors(tx: Tx, botId: string, warnings: string[]): Promise<void> {
    const root = join(this.botDirectory(botId), "channels");
    const platforms = await listDirectories(root);
    if (!(await this.directoryExists(root))) return;
    for (const platform of platforms) {
      const path = join(root, platform, "connection.json");
      const text = await readText(path, 100_000);
      if (text === null) {
        await tx.botConnectorState.deleteMany({ where: { botId, platform } });
        continue;
      }
      try {
        const value = parseJsonObject(text, `channels/${platform}/connection.json`);
        if (value.platform !== undefined && value.platform !== platform) {
          throw new Error("connection platform must match its folder name");
        }
        if (typeof value.connected !== "boolean") {
          throw new Error("connection.json connected must be a boolean");
        }
        let disconnectedAt: Date | null = null;
        if (value.disconnectedAt !== undefined && value.disconnectedAt !== null) {
          if (typeof value.disconnectedAt !== "string") {
            throw new Error("connection.json disconnectedAt must be an ISO timestamp or null");
          }
          disconnectedAt = new Date(value.disconnectedAt);
          if (Number.isNaN(disconnectedAt.getTime())) {
            throw new Error("connection.json disconnectedAt must be an ISO timestamp or null");
          }
        }
        await tx.botConnectorState.upsert({
          where: { botId_platform: { botId, platform } },
          create: {
            botId,
            platform,
            connected: value.connected,
            disconnectedAt: value.connected ? null : (disconnectedAt ?? new Date()),
          },
          update: {
            connected: value.connected,
            disconnectedAt: value.connected ? null : (disconnectedAt ?? new Date()),
          },
        });
        await this.trackFile(tx, botId, "channel", path, text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`channels/${platform}/connection.json: ${message}`);
        await this.trackFile(tx, botId, "channel", path, text, message);
      }
    }
    await tx.botConnectorState.deleteMany({
      where: { botId, platform: { notIn: platforms } },
    });
  }

  async writeConnectorFile(botId: string, platform: string): Promise<void> {
    safeFolderId(platform, "connector platform");
    const state = await this.prisma.botConnectorState.findUnique({
      where: { botId_platform: { botId, platform } },
    });
    const directory = join(this.botDirectory(botId), "channels", platform);
    if (!state) {
      await rm(directory, { recursive: true, force: true });
      return;
    }
    await this.withFileMutation(botId, `channel:${platform}`, async (tx) => {
      if ((await tx.bot.count({ where: { id: botId, status: "active" } })) === 0) return;
      await atomicWrite(
        join(directory, "connection.json"),
        jsonFile({
          platform,
          connected: state.connected,
          disconnectedAt: state.disconnectedAt?.toISOString() ?? null,
        })
      );
    });
  }

  private async reconcileSkills(tx: Tx, warnings: string[]): Promise<void> {
    const root = this.workflowsDirectory();
    const slugs = await listDirectories(root);
    const seen = new Set<string>();
    for (const slug of slugs) {
      const path = join(root, slug, "SKILL.md");
      const text = await readText(path, 116_384);
      if (text === null) continue;
      try {
        const parsed = parseSkillFile(text, `workflows/${slug}/SKILL.md`);
        seen.add(slug);
        await tx.savedSkill.upsert({
          where: { slug },
          create: {
            botId: null,
            slug,
            name: parsed.name,
            description: parsed.description,
            body: parsed.body,
            frontmatter: asInputJson(parsed.frontmatter),
          },
          update: {
            botId: null,
            name: parsed.name,
            description: parsed.description,
            body: parsed.body,
            frontmatter: asInputJson(parsed.frontmatter),
          },
        });
        await this.trackFile(tx, null, "skill", path, text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`workflows/${slug}/SKILL.md: ${message}`);
        await this.trackFile(tx, null, "skill", path, text, message);
      }
    }
    if (await this.directoryExists(root)) {
      await tx.savedSkill.deleteMany({
        where: { slug: { notIn: [...seen] } },
      });
    }
  }

  async recoverRoutineCreation(botId: string, callId: string, tx: Tx): Promise<void> {
    // The caller already holds the owner/file locks. Recover only this uncertain
    // creation, without a nested transaction or unrelated deletion/import work.
    const warnings: string[] = [];
    await this.reconcileAutomations(tx, botId, warnings, callId);
    const recovered = await tx.routineRevision.findFirst({ where: { callId, revision: 1, routine: { botId } }, select: { id: true } });
    if (!recovered && warnings.length) throw new Error(`Cannot recover routine creation: ${warnings.join("; ")}`);
  }

  /** Import one bot's routine files now. A turn does this before it gives up its lease, so a
   * routine file it wrote is attributed to it and not to whatever runs next. */
  async reconcileAutomationFiles(botId: string): Promise<ReconcileResult> {
    const warnings: string[] = [];
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${botId}`}))`;
        const active = await tx.bot.count({ where: { id: botId, status: "active", subagentIdentity: { is: null } } });
        if (active) await this.reconcileAutomations(tx, botId, warnings);
      },
      { maxWait: 10_000, timeout: 60_000 }
    );
    return { warnings: warnings.slice(0, MAX_FILE_WARNINGS) };
  }

  /** A delayed watcher can observe an edit during an unrelated turn. Only a
   * lease already held at the file change can own it. If several runs overlap,
   * prefer the restricted sender or room over a direct-chat turn. */
  private async routineFileWriter(tx: Tx, botId: string, changedAt: Date | undefined): Promise<string | null> {
    if (!changedAt) return null;
    const leases = await tx.botRunLease.findMany({
      where: {
        createdAt: { lt: changedAt },
        OR: [{ botId }, { bot: { subagentIdentity: { is: { parentBotId: botId } } } }],
      },
      orderBy: { createdAt: "desc" },
      select: { runId: true, bot: { select: { subagentIdentity: { select: { parentRunId: true } } } } },
    });
    const runIds = leases.map((lease) => lease.bot.subagentIdentity?.parentRunId ?? lease.runId);
    for (const runId of runIds) if (await peerOfRun(tx, botId, runId)) return runId;
    if (runIds.length > 1) {
      const group = await tx.run.findFirst({
        where: { id: { in: runIds }, botId, channel: { kind: "group" } }, select: { id: true },
      });
      if (group) return group.id;
    }
    return runIds[0] ?? null;
  }

  private async reconcileAutomations(tx: Tx, botId: string, warnings: string[], creationCallId?: string): Promise<void> {
    const root = join(this.botDirectory(botId), "automations");
    const slugs = await listDirectories(root);
    const seen = new Set<string>();
    const snapshots = new Map<string, string>();
    const changedAt = new Map<string, Date>();
    const projectedFolders = new Map<string, string[]>();
    for (const slug of slugs) {
      try {
        const path = join(root, slug, "automation.json");
        // Capture before reading: a later edit must never make an older snapshot
        // look like it was written during the new lease.
        const info = await lstat(path);
        if (info.isFile()) changedAt.set(slug, new Date(Math.min(info.mtimeMs, info.ctimeMs)));
        const text = await readText(path, Number.MAX_SAFE_INTEGER);
        if (text === null) continue;
        snapshots.set(slug, text);
        const projection = JSON.parse(text)?.projection;
        if (typeof projection?.routineId === "string") {
          const folders = projectedFolders.get(projection.routineId) ?? [];
          folders.push(slug);
          projectedFolders.set(projection.routineId, folders);
        }
      } catch { /* The per-file import below reports unreadable/invalid files. */ }
    }
    const userZone = await readUserTimeZone(tx);
    for (const slug of slugs) {
      const path = join(root, slug, "automation.json");
      let text: string | null = null;
      try {
        if (creationCallId) {
          const snapshot = snapshots.get(slug);
          if (!snapshot) continue;
          try { if (JSON.parse(snapshot)?.projection?.creationCallId !== creationCallId) continue; }
          catch { continue; }
        }
        text = snapshots.get(slug) ?? await readText(path, Number.MAX_SAFE_INTEGER);
        if (text === null) continue;
        seen.add(slug);
        const parsed = await parseAutomationFile(path, text, userZone);
        let existing = await tx.routine.findUnique({ where: { botId_slug: { botId, slug } } });
        if (creationCallId && existing) continue;
        if (existing) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine:${existing.id}`}))`;
          existing = await tx.routine.findUnique({ where: { id: existing.id } });
        }
        let clonedProjection = false;
        if (parsed.projection) {
          const identified = await tx.routine.findUnique({ where: { id: parsed.projection.routineId } });
          const originPresent = parsed.projection.originSlug && snapshots.has(parsed.projection.originSlug);
          if ((existing && existing.id !== parsed.projection.routineId) ||
              (identified && (identified.botId !== botId || identified.slug !== slug)) ||
              (parsed.projection.originBotId && parsed.projection.originBotId !== botId) ||
              (!identified && parsed.projection.originSlug !== slug && originPresent)) {
            // Folder-authored copies replace the destination's definition or
            // create a fresh routine. Internal source metadata must never move
            // another routine's UUID or creation receipt into the destination.
            parsed.projection = null;
            parsed.projectionUnchanged = false;
            clonedProjection = true;
          }
          if (!identified && parsed.projection && (projectedFolders.get(parsed.projection.routineId)?.length ?? 0) > 1 &&
              (!parsed.projection.originBotId || !parsed.projection.originSlug || !originPresent)) {
            // Old receipts did not record an owner/folder. If several folders
            // claim a missing UUID, choosing by scan order would attach the
            // original receipt to arbitrary instructions. Require disambiguation.
            throw new Error("Ambiguous routine recovery: retain projection metadata only on the original folder, and remove it from copied definitions.");
          }
          // A stale, untouched projection is never a new user edit. In particular
          // it cannot undo an edit/pause/delete committed before projection failed.
          if (existing && parsed.projectionUnchanged && parsed.projection && parsed.projection.revision < existing.revision) {
            if (existing.validationError) await tx.routine.update({ where: { id: existing.id }, data: { validationError: null } });
            await this.trackFile(tx, botId, "automation", path, text);
            continue;
          }
          if (existing?.deletedAt && parsed.projectionUnchanged) {
            if (existing.validationError) await tx.routine.update({ where: { id: existing.id }, data: { validationError: null } });
            await this.trackFile(tx, botId, "automation", path, text);
            continue;
          }
        }
        const projectedRevisionNumber = parsed.projection?.routineId === existing?.id ? parsed.projection?.revision
          : !parsed.projection && existing && existing.revision > 1 ? existing.revision - 1 : null;
        if (existing && projectedRevisionNumber && projectedRevisionNumber < existing.revision) {
          const projectedRevision = await tx.routineRevision.findUnique({
            where: { routineId_revision: { routineId: existing.id, revision: projectedRevisionNumber } },
            select: { enabled: true },
          });
          // A pending prompt/name edit must not undo a more recent pause/resume.
          // An explicit file change to enabled still takes effect.
          if (projectedRevision && projectedRevision.enabled === parsed.enabled && projectedRevision.enabled !== existing.enabled) parsed.enabled = existing.enabled;
        }
        const triggerChanged = !existing || triggerIdentity(existing.trigger as Record<string, unknown>) !== triggerIdentity(parsed.trigger);
        const authoredChanged = !existing || existing.name !== parsed.name || existing.prompt !== parsed.prompt || triggerChanged;
        const enabledChanged = Boolean(existing) && existing?.enabled !== parsed.enabled;
        const changed = authoredChanged || enabledChanged || Boolean(existing?.deletedAt);
        const revision = existing ? existing.revision + Number(changed) : 1;
        const schedule = parsed.schedule ?? {
          scheduleText: JSON.stringify(parsed.trigger), scheduleKind: "event" as const,
          cronExpression: null, intervalSeconds: null, timezoneMode: "installation" as const, timezone: userZone,
        };
        const now = new Date();
        const schedulingChanged = triggerChanged || enabledChanged || Boolean(existing?.deletedAt);
        const scheduleAnchorAt = !existing ? parsed.scheduleAnchorAt : schedulingChanged ? now :
          await inferRoutineScheduleAnchor(tx, existing);
        let nextRunAt = existing ? existing.nextRunAt : parsed.nextRunAt;
        if (existing && schedulingChanged) {
          nextRunAt = parsed.enabled && parsed.schedule
            ? nextRoutineTriggerRun(parsed.trigger, schedule, now, userZone, scheduleAnchorAt ?? now)
            : null;
        } else if (existing && !existing.scheduleAnchorAt && parsed.enabled && parsed.schedule && (!existing.nextRunAt || existing.nextRunAt > now)) {
          // Repair first-listener state across calendar and interval mixtures.
          // Keep due occurrences for dispatch and preserve legacy interval phase
          // when scheduled history exists, rather than re-anchor at wall time.
          const earliest = nextRoutineTriggerRun(parsed.trigger, schedule, now, userZone, scheduleAnchorAt ?? undefined);
          if (!existing.nextRunAt || earliest < existing.nextRunAt) nextRunAt = earliest;
        }
        const actualExecutions = existing ? await tx.routineExecution.count({ where: { routineId: existing.id } }) : 0;
        const common = {
          name: parsed.name, prompt: parsed.prompt, trigger: asInputJson(parsed.trigger),
          triggerPresentation: parsed.triggerPresentation && !(triggerChanged && existing && JSON.stringify(existing.triggerPresentation) === JSON.stringify(parsed.triggerPresentation))
            ? asInputJson(parsed.triggerPresentation) : Prisma.JsonNull,
          provenance: parsed.provenance, ...schedule, enabled: parsed.enabled, revision, validationError: null,
          pausedAt: parsed.enabled ? null : (existing?.pausedAt ?? now), deletedAt: null,
          imessageActivations: iMessageActivations(parsed.trigger, now,
            existing?.enabled && !existing.deletedAt ? existing.imessageActivations : undefined),
          ...(!existing ? {
            nextRunAt, scheduleAnchorAt, lastRunAt: parsed.lastRunAt,
            pendingNotices: parsed.pendingNotices, raisedNotices: parsed.raisedNotices,
            runLedger: asInputJson(parsed.runs), createdAt: parsed.createdAt,
          } : {
            // Never copy committed runtime state back from its file projection.
            ...(schedulingChanged ? { nextRunAt, scheduleAnchorAt } :
              {
                ...(!existing.scheduleAnchorAt ? { scheduleAnchorAt } : {}),
                ...(nextRunAt?.getTime() !== existing.nextRunAt?.getTime() ? { nextRunAt } : {}),
              }),
            // Retain the established ledger-edit contract for file-only imports,
            // but actual execution rows make database history authoritative.
            ...(actualExecutions === 0 && !parsed.historyError ? { runLedger: asInputJson(parsed.runs) } : {}),
          }),
        };
        const routine = existing
          ? await tx.routine.update({ where: { id: existing.id }, data: common })
          : await tx.routine.create({ data: { ...(parsed.projection ? { id: parsed.projection.routineId } : {}), botId, slug, ...common } });
        // A projection's creationRunId is file content, not proof of who made this edit.
        const revisionRunId = !existing || changed ? await this.routineFileWriter(tx, botId, changedAt.get(slug)) : null;
        if (clonedProjection || !parsed.projection || changed || !parsed.projectionUnchanged) {
          // Acknowledge imported edits without stripping authored extension
          // fields. Later runtime projections can recognize this valid baseline.
          const document = { ...JSON.parse(text), enabled: routine.enabled } as Record<string, unknown>;
          const destinationCreation = existing ? await tx.routineRevision.findUnique({
            where: { routineId_revision: { routineId: existing.id, revision: 1 } },
            select: { callId: true, runId: true },
          }) : parsed.projection ? {
            // Recovery itself may roll back after this file is acknowledged.
            // Keep the durable receipt until its database revision commits.
            callId: parsed.projection.creationCallId,
            runId: revisionRunId,
          } : { callId: null, runId: revisionRunId };
          const acknowledged = jsonFile({ ...document, projection: {
            routineId: routine.id, revision, definitionDigest: automationDefinitionDigest(document),
            scheduleAnchorAt: scheduleAnchorAt?.getTime() ?? null,
            creationCallId: destinationCreation?.callId ?? null, creationRunId: destinationCreation?.runId ?? null,
            originBotId: botId, originSlug: slug,
          } });
          // A later filesystem edit belongs to the next reconciliation pass.
          // Do not replace it while acknowledging this earlier snapshot.
          if (await readText(path, Number.MAX_SAFE_INTEGER) === text) {
            await atomicWrite(path, acknowledged);
            text = acknowledged;
          }
        }
        if (!existing || changed) {
          await tx.routineRevision.create({ data: {
            routineId: routine.id, revision, name: parsed.name, prompt: parsed.prompt,
            ...schedule, enabled: parsed.enabled, source: "filesystem",
            ...(!existing && parsed.projection ? { callId: parsed.projection.creationCallId } : {}),
            runId: revisionRunId,
          } });
        }
        if (changed && this.timelineEventSink) {
          await this.timelineEventSink(tx, {
            botId, clientId: `automation-file:${randomUUID()}`,
            event: {
              type: "automation-changed",
              action: !existing ? "created" : authoredChanged ? "updated" : parsed.enabled ? "enabled" : "disabled",
              automationId: routine.id, automationName: routine.name,
            },
          });
        }
        await this.trackFile(tx, botId, "automation", path, text);
        if (parsed.historyError) {
          warnings.push(`automations/${slug}/runs.json: ${parsed.historyError}`);
          await this.trackFile(tx, botId, "automation-history", join(root, slug, "runs.json"), null, parsed.historyError);
        }
      } catch (error) {
        // A present invalid definition is quarantined, not interpreted as a
        // deletion. Keep it visible and prevent obsolete instructions running.
        seen.add(slug);
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`automations/${slug}/automation.json: ${message}`);
        const invalid = await tx.routine.findUnique({ where: { botId_slug: { botId, slug } }, select: { id: true } });
        if (invalid) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine:${invalid.id}`}))`;
          await tx.routine.updateMany({ where: { id: invalid.id, deletedAt: null }, data: { enabled: false, nextRunAt: null, validationError: message } });
        }
        await this.trackFile(tx, botId, "automation", path, text, message);
      }
    }
    if (!creationCallId && await this.directoryExists(root)) {
      const removed = await tx.routine.findMany({
        where: { botId, deletedAt: null, slug: { notIn: [...seen] } },
        select: { id: true, name: true },
      });
      for (const routine of removed) {
        await tx.routine.update({
          where: { id: routine.id },
          data: { enabled: false, nextRunAt: null, deletedAt: new Date() },
        });
        if (this.timelineEventSink) {
          await this.timelineEventSink(tx, {
            botId,
            clientId: `automation-file:${randomUUID()}`,
            event: {
              type: "automation-changed",
              action: "deleted",
              automationId: routine.id,
              automationName: routine.name,
            },
          });
        }
      }
    }
  }

  private async reconcileGroups(tx: Tx, botId: string, warnings: string[]): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('root-file:groups'))`;
    const groups = await tx.channel.findMany({
      where: { kind: "group", archivedAt: null, members: { some: { botId } } },
      include: {
        members: {
          orderBy: { ordinal: "asc" },
          include: { bot: { select: { name: true } } },
        },
      },
    });
    for (const group of groups) {
      const directory = join(this.root, "agents", safeFolderId(group.id, "group id"));
      const groupPath = join(directory, "group.json");
      let text = await readText(groupPath, 200_000);
      if (text === null) {
        text = jsonFile({
          version: 1,
          memberIds: group.members.map((member) => member.botId),
        });
        await atomicWrite(groupPath, text);
      } else {
        try {
          const value = parseJsonObject(text, "group.json");
          if (value.version !== undefined && value.version !== 1)
            throw new Error("group.json version must be 1");
          if (
            !Array.isArray(value.memberIds) ||
            value.memberIds.length < 1 ||
            value.memberIds.length > 6
          ) {
            throw new Error("group.json must contain 1-6 memberIds");
          }
          const memberIds = value.memberIds.map((entry) => {
            if (typeof entry !== "string") throw new Error("group member ID must be a string");
            return safeFolderId(entry.trim(), "group member id");
          });
          if (new Set(memberIds).size !== memberIds.length) {
            throw new Error("group.json member IDs must be unique");
          }
          const validMembers = await tx.bot.findMany({
            where: { id: { in: memberIds }, status: "active" },
            select: { id: true },
          });
          if (validMembers.length !== memberIds.length) {
            throw new Error("group.json contains an unknown or inactive member");
          }
          const profileText = await readText(join(directory, "profile.json"), 100_000);
          if (profileText === null) throw new Error("group profile.json is missing");
          const profile = profileValues(parseJsonObject(profileText, "group profile.json"));
          if (!profile.name) throw new Error("group profile.json name must be non-empty");
          await tx.channel.update({
            where: { id: group.id },
            data: { name: profile.name, description: profile.description },
          });
          await tx.channelMember.deleteMany({ where: { channelId: group.id } });
          await tx.channelMember.createMany({
            data: memberIds.map((memberId, ordinal) => ({
              channelId: group.id,
              botId: memberId,
              ordinal,
            })),
          });
        } catch (error) {
          warnings.push(
            `groups/${group.id}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if ((await readText(join(directory, "profile.json"))) === null) {
        await writeEditableBotFile(
          join(directory, "profile.json"),
          jsonFile({ name: group.name, description: group.description })
        );
      }
      if ((await readText(join(directory, "settings.json"))) === null) {
        await writeEditableBotFile(
          join(directory, "settings.json"),
          jsonFile({ notifyOnAgentUpdates: true })
        );
      }
    }
  }

  /** A call takes the same active rules and shared profile as the owner's direct chat. */
  async liveCallMemory(botId: string): Promise<{ rules: string[]; profile: string[] }> {
    botId = canonicalMemoryBotId(botId);
    await this.requireManagedMemoryBot(this.prisma, botId);
    const rows = await this.prisma.memoryFact.findMany({
      where: {
        supersededAt: null, tier: "profile",
        OR: [
          { namespace: memoryNamespace(botId, "agent"), path: { in: ["", "/bot/rules"] } },
          { namespace: { startsWith: "user:agent:" }, scope: "user", path: { in: ["", "/me/profile"] } },
        ],
      },
      select: { path: true, fact: true },
      orderBy: [{ createdAt: "desc" }, { sourceOrdinal: "desc" }, { id: "desc" }],
    });
    const rules: string[] = [], profile: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.path === "/bot/rules") rules.push(row.fact);
      else {
        const key = normalizeMemoryContent(row.fact).toLowerCase();
        if (!seen.has(key)) profile.push(row.fact);
        seen.add(key);
      }
    }
    return { rules, profile };
  }

  private async requireManagedMemoryBot(tx: Tx, botId: string): Promise<void> {
    if (!UUID_FOLDER.test(botId)) throw new ApiError(404, "bot_not_found", "Bot not found");
    const bot = await tx.bot.findFirst({
      where: { id: botId, status: "active", subagentIdentity: { is: null } }, select: { id: true },
    });
    if (!bot) throw new ApiError(404, "bot_not_found", "Bot not found");
  }

  /** List the bot's active facts, excluding shared user memory and superseded versions. */
  private async managedMemoryList(tx: Tx, botId: string): Promise<BotMemoryList> {
    const facts = await tx.memoryFact.findMany({
      where: { namespace: memoryNamespace(botId, "agent"), supersededAt: null },
      orderBy: [{ createdAt: "desc" }, { sourceOrdinal: "desc" }],
      select: { logicalId: true, fact: true, tier: true, path: true, origin: true, createdAt: true },
    });
    const unique = new Map<string, BotMemoryEntry>();
    for (const fact of [...facts].sort((a, b) => Number(b.tier === "profile") - Number(a.tier === "profile"))) {
      if (!unique.has(fact.logicalId)) unique.set(fact.logicalId, {
        id: fact.logicalId, content: fact.fact, createdAt: fact.createdAt.getTime(),
        ...(fact.path ? { path: fact.path } : {}),
        ...(fact.path || fact.origin === "dream" ? {origin: fact.origin} : {}),
        kind: fact.tier === "profile" ? "profile" : "log",
      });
    }
    const memories = [...unique.values()].sort((a, b) =>
      Number(b.kind === "profile") - Number(a.kind === "profile") || b.createdAt - a.createdAt);
    return { botId, memories: memories.slice(0, BOT_MEMORY_LIST_LIMIT), total: memories.length, limit: BOT_MEMORY_LIST_LIMIT };
  }

  async listBotMemories(botId: string): Promise<BotMemoryList> {
    botId = canonicalMemoryBotId(botId);
    await this.requireManagedMemoryBot(this.prisma, botId);
    return this.managedMemoryList(this.prisma, botId);
  }

  /** Clearing also fences earlier learning, even if no active facts remain. */
  async deleteBotMemories(botId: string, memoryId?: string): Promise<BotMemoryList> {
    botId = canonicalMemoryBotId(botId);
    if (memoryId !== undefined && !/^[a-f0-9]{16}$/.test(memoryId))
      throw new ApiError(400, "invalid_memory_id", "Invalid memory id");
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      await this.requireManagedMemoryBot(tx, botId);
      const namespace = memoryNamespace(botId, "agent");
      await lockMemoryNamespace(tx, namespace);
      const count = memoryId
        ? await this.deleteFactVersions(tx, namespace, { logicalId: memoryId })
        : (await tx.memoryFact.deleteMany({ where: { namespace } })).count;
      if (count > 0 || memoryId === undefined) await this.invalidateMemory(tx, botId, "agent");
      // The owner's deletion reaches the bot at once: unpin memory in every conversation, even on an idempotent clear.
      await tx.$executeRaw`UPDATE "ContextPromptSnapshot" SET "promptSections" = "promptSections" - 'memory' WHERE "contextSessionId" IN (SELECT "id" FROM "ContextSession" WHERE "botId" = ${botId}::uuid)`;
      return this.managedMemoryList(tx, botId);
    }, { maxWait: 10_000, timeout: 60_000 });
  }

  /** Append one fact unless the namespace already records the same text. The caller checks the bot is active. */
  private async insertMemoryFact(
    tx: Tx,
    botId: string,
    input: MemoryWrite,
    provenance: MemoryProvenance,
    { skipRetired = false } = {}
  ): Promise<MemoryInsertResult> {
    const content = normalizeMemoryContent(input.fact);
    const path = checkedPath(input);
    const logicalId = memoryFileId(content, path);
    const namespace = memoryNamespace(botId, input.scope);
    if (!content) return { saved: false, logicalId, content, reason: "empty" };
    if (containsMemorySecret(input.fact) || containsMemorySecret(input.path ?? "")) {
      if (provenance.source === "template") return { saved: false, logicalId, content, reason: "private" };
      throw new ApiError(400, "memory_private", "Keep contact, payment and sign-in details out of memory.");
    }
    await lockMemoryNamespace(tx, namespace);
    // /me/profile shows user_profile facts beside older shared_profile ones. The
    // same sentence is one fact there, whichever type first recorded it.
    const twinPath = profileTwinPath(input.scope, input.tier, path);
    const recorded = await tx.memoryFact.findFirst({
      where: {
        namespace, supersededAt: null,
        OR: [{ logicalId }, ...(twinPath === undefined ? [] : [{ logicalId: memoryFileId(content, twinPath), tier: "profile" as const, path: twinPath }])],
      },
      select: { id: true },
    });
    if (recorded) return { saved: false, logicalId, content, reason: "duplicate", existingId: recorded.id };
    // An automatic add must not bring back wording that a correction or merge
    // retired, in this file or another. An owner or the bot itself can still
    // save it deliberately.
    if (skipRetired && (await this.sameMemoryText(tx, namespace, content, true)).length)
      return { saved: false, logicalId, content, reason: "retired" };
    const last = await tx.memoryFact.aggregate({ where: { namespace }, _max: { sourceOrdinal: true } });
    const saved = await tx.memoryFact.create({
      data: {
        namespace, path,
        scope: input.scope,
        tier: path ? input.tier : memoryTier(content, input.tier),
        fact: content,
        factHash: createHash("sha256").update(content).digest("hex"),
        logicalId,
        sourceOrdinal: (last._max.sourceOrdinal ?? -1) + 1,
        importance: memoryImportance(content),
        origin: provenance.source,
        turnId: provenance.turnId ?? null,
        writtenByBotId: botId,
        createdAt: input.at ?? new Date(),
      },
    });
    // A content-free invalidation reaches every connected client.
    if (input.scope === "agent") await tx.event.create({ data: { topic: "memory.changed", entityId: botId, payload: { botId } } });
    return { saved: true, logicalId, content, id: saved.id };
  }

  /** Active or retired facts holding this sentence in any file of the namespace,
   * whatever its case or spacing. A write that depends on the answer holds the
   * namespace lock. */
  private async sameMemoryText(tx: Tx, namespace: string, content: string, retired: boolean) {
    const state = { namespace, supersededAt: retired ? { not: null } : null };
    const files = await tx.memoryFact.groupBy({ by: ["path"], where: state });
    if (!files.length) return [];
    // An id covers one file, so the sentence has one id per file that could hold it.
    const ids = new Set(files.map((file) => memoryFileId(content, file.path)));
    // Unfiled ids predate accent folding: try both spellings.
    if (files.some((file) => !file.path))
      for (const form of ["NFC", "NFD"] as const) ids.add(memoryLogicalId(content.normalize(form)));
    const rows = await tx.memoryFact.findMany({
      where: { ...state, logicalId: { in: [...ids] } },
      orderBy: { createdAt: "desc" },
      distinct: ["logicalId"],
      select: { id: true, scope: true, tier: true, path: true, logicalId: true },
    });
    if (!retired || !rows.length) return rows;
    // A sentence still active in its own file was retyped or recapitalised, not retired.
    const current = await tx.memoryFact.findMany({
      where: { namespace, supersededAt: null, logicalId: { in: rows.map((row) => row.logicalId) } },
      distinct: ["logicalId"],
      select: { logicalId: true },
    });
    return rows.filter((row) => !current.some((active) => active.logicalId === row.logicalId));
  }

  /** Whether another assistant's shard holds an active copy of this shared sentence at one of these addresses. */
  private async otherWriterHolds(
    tx: Tx,
    botId: string,
    content: string,
    addresses: Array<{ path: string; tier?: "profile" }>
  ): Promise<boolean> {
    const copy = await tx.memoryFact.findFirst({
      where: {
        scope: "user",
        supersededAt: null,
        namespace: { startsWith: "user:agent:", not: memoryNamespace(botId, "user") },
        OR: addresses.map((address) => ({ ...address, logicalId: memoryFileId(content, address.path) })),
      },
      select: { id: true },
    });
    return copy !== null;
  }

  private async deleteMemoryFact(tx: Tx, botId: string, scope: MemoryScope, fact: string, path: string): Promise<boolean> {
    const namespace = memoryNamespace(botId, scope);
    await lockMemoryNamespace(tx, namespace);
    const count = await this.deleteFactVersions(tx, namespace, { path, logicalId: memoryFileId(fact, path) });
    // Even when a first save has not materialized yet, an explicit forget
    // must take precedence over older private learning already in flight.
    if (count > 0 || scope === "agent") await this.invalidateMemory(tx, botId, scope);
    return count > 0;
  }

  /** Delete the matching facts and every earlier version a correction or merge
   * retired into them. Otherwise history keeps what the owner asked to remove.
   * Returns how many facts matched directly. The caller holds the namespace lock. */
  private async deleteFactVersions(tx: Tx, namespace: string, where: { path?: string; logicalId: string; tier?: "profile" }): Promise<number> {
    const matched = await tx.memoryFact.findMany({ where: { namespace, ...where }, select: { id: true } });
    // An owner correction made through another bot can have predecessors in
    // other user shards. Only follow explicit version links in that shared scope.
    const lineage = namespace.startsWith("user:agent:")
      ? { scope: "user" as const, namespace: { startsWith: "user:agent:" } }
      : { namespace };
    const ids = new Set(matched.map((row) => row.id));
    let frontier = [...ids];
    while (frontier.length) {
      const earlier = await tx.memoryFact.findMany({
        where: { ...lineage, supersededById: { in: frontier }, id: { notIn: [...ids] } },
        select: { id: true },
      });
      frontier = earlier.map((row) => row.id);
      for (const id of frontier) ids.add(id);
    }
    if (ids.size) await tx.memoryFact.deleteMany({ where: { ...lineage, id: { in: [...ids] } } });
    return matched.length;
  }

  private async suppressTurnLearning(tx: Tx, botId: string, turnId?: string) {
    if (turnId && UUID_FOLDER.test(turnId)) {
      await tx.run.updateMany({
        where: { id: turnId, botId, memoryLearningSuppressed: false },
        data: {
          memoryLearningSuppressed: true,
          memoryReviewPending: false,
          memoryDreamPending: false,
        },
      });
    }
  }

  // Explicit calls share a transaction with their tool receipt. Standalone callers
  // still get the same lock and transaction boundaries.
  private memoryTransaction<T>(tx: Tx | undefined, work: (db: Tx) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.prisma.$transaction(work);
  }

  async writeMemory(
    botId: string,
    input: MemoryWrite,
    provenance: MemoryProvenance = { source: "tool" },
    transaction?: Tx
  ): Promise<MemoryInsertResult> {
    botId = canonicalMemoryBotId(botId);
    // Text with nothing to save, or too much, changes nothing at all.
    refuseOverlongFact(input.fact, provenance);
    const content = normalizeMemoryContent(input.fact);
    if (!content) return { saved: false, logicalId: memoryFileId(content, checkedPath(input)), content, reason: "empty" };
    return this.memoryTransaction(transaction, async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({ where: { id: botId }, select: { status: true } });
      if (!bot || bot.status !== "active") throw new Error("Cannot write memory for an inactive bot");
      if (input.scope === "user" && provenance.source === "tool")
        await this.suppressTurnLearning(tx, botId, provenance.turnId);
      return this.insertMemoryFact(tx, botId, input, provenance);
    });
  }

  /** A refused attempt to forget or to change shared memory keeps its turn out of automatic learning too. */
  async suppressMemoryLearning(botId: string, runId: string): Promise<void> {
    await this.suppressTurnLearning(this.prisma, canonicalMemoryBotId(botId), runId);
  }

  async forgetMemory(
    botId: string,
    input: {
      scope: MemoryScope;
      fact: string;
      path?: string;
      /** The other address of the same file: /me/profile also lists older shared_profile facts. */
      aliasPath?: string;
      sharedId?: string;
      ownerRunId?: string;
    },
    transaction?: Tx
  ): Promise<{
    forgotten: boolean;
    logicalId: string;
    content: string;
    reason?: "owner_turn_required";
    /** Another assistant's shard still holds an active copy of this shared sentence. */
    otherCopy?: boolean;
    /** Nothing matched where asked, but the caller's memory holds the sentence in these files. */
    elsewhere?: Array<{ type: string; path: string }>;
  }> {
    botId = canonicalMemoryBotId(botId);
    // Only full sentences can match. A copied prompt line may exceed the
    // storage limit before decoding, so decode once before testing lengths.
    const raw = tidyMemoryContent(input.fact);
    const decoded = unescapeMemoryText(raw);
    if (decoded.length > MAX_MEMORY_CONTENT)
      throw new ApiError(400, "memory_fact_too_long",
        `a fact can contain at most ${MAX_MEMORY_CONTENT} characters. Call RecallMemory for its exact text.`);
    const shown = normalizeMemoryContent(decoded);
    const literal = raw.length <= MAX_MEMORY_CONTENT ? normalizeMemoryContent(raw) : shown;
    const path = checkedPath(input);
    // No text is nothing to match: no learning is suppressed and no cache dropped.
    if (!literal) return { forgotten: false, logicalId: memoryFileId(literal, path), content: literal };
    // The prompt shows facts with &, < and > escaped. Text copied from there is
    // tried as written first, then as the fact it stands for.
    const wordings = shown && shown !== literal ? [literal, shown] : [literal];
    let reason: "owner_turn_required" | undefined;
    const outcome = await this.memoryTransaction(transaction, async (tx) => {
      let result = { forgotten: false, content: literal, otherCopy: false, elsewhere: [] as Array<{ type: string; path: string }> };
      await lockAgentLifecycle(tx, botId);
      if (!(await tx.bot.count({ where: { id: botId, status: "active" } }))) return result;
      await this.suppressTurnLearning(tx, botId, input.ownerRunId);
      const paths = input.aliasPath !== undefined && input.aliasPath !== path ? [path, input.aliasPath] : [path];
      // The other address of /me/profile lists profile facts only: a journal
      // entry with the same text is another file and cannot satisfy this forget.
      const addresses = paths.map((candidate) => ({
        path: candidate,
        ...(candidate !== path && !candidate ? { tier: "profile" as const } : {}),
      }));
      const ownNamespace = memoryNamespace(botId, input.scope);
      // The bot's own records need no further proof, with or without an id.
      // Every address is cleared, so no live or historical copy of the sentence
      // stays in the file.
      const own = async (content: string) => {
        let count = 0;
        for (const address of addresses)
          count += await this.deleteFactVersions(tx, ownNamespace, { ...address, logicalId: memoryFileId(content, address.path) });
        return count > 0;
      };
      // An id names one record, possibly another writer's. Find it before taking
      // any namespace lock, then lock in a fixed order: two bots removing each
      // other's records at once must not wait on one another.
      const named = input.scope === "user" && input.sharedId && UUID_FOLDER.test(input.sharedId)
        ? await tx.memoryFact.findFirst({
            where: { id: input.sharedId, scope: "user", OR: addresses, fact: { in: wordings }, supersededAt: null },
            select: { writtenByBotId: true, namespace: true, path: true, logicalId: true, fact: true },
          })
        : null;
      const foreign = named?.writtenByBotId && named.writtenByBotId !== botId &&
        named.namespace === memoryNamespace(named.writtenByBotId, "user") &&
        named.logicalId === memoryFileId(named.fact, named.path)
        ? { ...named, writtenByBotId: named.writtenByBotId } : null;
      for (const namespace of [...new Set([ownNamespace, ...(foreign ? [foreign.namespace] : [])])].sort())
        await lockMemoryNamespace(tx, namespace);
      const other = async () => {
        if (!foreign) return false;
        // An owner-authored message is required even when the record id and text match.
        const direct = input.ownerRunId && await tx.run.findFirst({
          where: {
            id: input.ownerRunId,
            botId,
            origin: "user",
            status: "running",
            inboxEvents: { some: { type: "user.message" } },
            channel: { kind: "bot_dm", archivedAt: null, members: { some: { botId } } },
          },
          select: { id: true },
        });
        if (!direct && !await this.ownerGroupTurn(botId, input.ownerRunId, tx)) {
          reason = "owner_turn_required";
          return false;
        }
        if (
          !(await tx.memoryFact.count({
            where: { id: input.sharedId, namespace: foreign.namespace, logicalId: foreign.logicalId, supersededAt: null },
          }))
        )
          return false;
        return this.deleteMemoryFact(tx, foreign.writtenByBotId, "user", foreign.fact, foreign.path);
      };
      let removedOwn = false;
      for (const content of wordings) {
        const mine = await own(content);
        const theirs = foreign?.fact === content ? await other() : false;
        removedOwn ||= mine;
        // A copy this call could not or did not remove is still recalled; the reply says so.
        const otherCopy = input.scope === "user" && await this.otherWriterHolds(tx, botId, content, addresses);
        result = { ...result, forgotten: mine || theirs, content, otherCopy };
        if (result.forgotten || reason || otherCopy) break;
      }
      // Even when a first save has not materialized yet, an explicit forget
      // must take precedence over older private learning already in flight.
      if (removedOwn || input.scope === "agent") await this.invalidateMemory(tx, botId, input.scope);
      // A first automatic save can still be in flight on any assistant.
      if (!result.forgotten && !reason && input.scope === "user") await this.invalidateMemory(tx, botId, "user");
      if (!result.forgotten && !reason && !result.otherCopy) {
        // The text may be right and the file wrong. Only a caller already allowed
        // to change shared memory is told about its own shared files.
        result.content = literal;
        for (const content of wordings)
          for (const namespace of input.scope === "user" ? [ownNamespace, memoryNamespace(botId, "agent")] : [ownNamespace])
            for (const row of await this.sameMemoryText(tx, namespace, content, false)) {
              const file = { type: storedMemoryType(row), path: row.path };
              if (!result.elsewhere.some((seen) => seen.type === file.type && seen.path === file.path)) result.elsewhere.push(file);
            }
      }
      return result;
    });
    return {
      forgotten: outcome.forgotten,
      logicalId: memoryFileId(outcome.content, path),
      content: outcome.content,
      ...(reason ? { reason } : {}),
      ...(outcome.otherCopy ? { otherCopy: true } : {}),
      ...(outcome.elsewhere.length ? { elsewhere: outcome.elsewhere } : {}),
    };
  }

  /** The file one of the bot's own facts lives in, so a change by id need not repeat it. */
  async memoryFactPath(botId: string, id: string, db: Tx = this.prisma): Promise<string | undefined> {
    if (!UUID_FOLDER.test(id)) return undefined;
    const row = await db.memoryFact.findFirst({
      where: { id, namespace: memoryNamespace(canonicalMemoryBotId(botId), "agent") },
      select: { path: true },
    });
    return row?.path || undefined;
  }

  /** Why a correction cannot use this id as asked, when the id rather than a path was to name the file. */
  async memoryReplaceRefusal(botId: string, id: string, scope: MemoryScope, db: Tx = this.prisma): Promise<ApiError> {
    if (!UUID_FOLDER.test(id)) return new ApiError(400, "invalid_memory_id", "Use the fact id returned by RecallMemory");
    return this.replaceTargetError(db, canonicalMemoryBotId(botId), id, scope);
  }

  /** The real reason a correction cannot reach the fact an id names. */
  private async replaceTargetError(db: Pick<Tx, "memoryFact">, botId: string, id: string, scope: MemoryScope): Promise<ApiError> {
    const row = await db.memoryFact.findFirst({
      where: { id },
      select: { namespace: true, scope: true, tier: true, path: true, supersededAt: true },
    });
    const mine = row !== null && [memoryNamespace(botId, "agent"), memoryNamespace(botId, "user")].includes(row.namespace);
    // Every assistant reads shared facts, so a caller correcting shared memory
    // may be told whose this one is. Another bot's private fact is never confirmed.
    if (row && !mine && scope === "user" && row.scope === "user" && !row.supersededAt && row.namespace.startsWith("user:agent:"))
      return new ApiError(403, "memory_fact_other_writer",
        "another assistant recorded that fact and only that assistant can replace it. If the owner asked for this correction in a message typed in this direct chat, forget that fact with its id and exact text, then write the corrected fact as your own user_profile.");
    if (!row || !mine)
      return new ApiError(404, "memory_fact_not_found", "No fact with that id is recorded in your memory. Call RecallMemory for the active fact's id.");
    const type = storedMemoryType(row);
    return new ApiError(400, "memory_type_mismatch",
      `That id names a ${type} fact${row.path ? ` in ${row.path}` : ""}. Repeat the correction with type ${type}${type === "workstream" || type === "world" ? " and leave the path out" : ""}.`);
  }

  private async currentMemoryRevision(db: Pick<Tx, "bot" | "memoryRevision">, botId: string): Promise<number | null> {
    const bot = await db.bot.findUnique({ where: { id: botId }, select: { memoryRevision: true } });
    const shared = await db.memoryRevision.findUnique({ where: { scope: "user" } });
    return bot ? bot.memoryRevision + (shared?.revision ?? 0) : null;
  }

  // Automatic changes to a shared fact must refresh every reader's prompt and
  // cursor, but must not throw away unrelated pending exchanges on other bots.
  private async visibleMemoryRevision(botId: string): Promise<number> {
    const revision = await this.currentMemoryRevision(this.prisma, botId);
    if (revision === null) throw new ApiError(404, "bot_not_found", "Bot not found");
    const automatic = await this.prisma.memoryRevision.findUnique({ where: { scope: "profile-review" } });
    return revision + (automatic?.revision ?? 0);
  }

  /** Invalidate corrections immediately, including shared facts pinned by other bots. */
  private async invalidateMemory(tx: Tx, botId: string, scope: MemoryScope, automatic = false): Promise<void> {
    // A stale prompt preparation may finish after invalidation. Its old revision
    // ensures the next turn cannot keep that stale snapshot pinned indefinitely.
    if (scope === "agent") {
      await tx.bot.updateMany({ where: { id: botId }, data: { memoryRevision: { increment: 1 } } });
      if (!automatic) {
        const key = privateInputScope(botId);
        await tx.memoryRevision.upsert({ where: { scope: key }, create: { scope: key, revision: 1 }, update: { revision: { increment: 1 } } });
      }
    } else {
      // Shared invalidation must not update every Bot row: archival locks a
      // parent's children before the parent and can otherwise deadlock here.
      const key = automatic ? "profile-review" : "user";
      await tx.memoryRevision.upsert({ where: { scope: key }, create: { scope: key, revision: 1 }, update: { revision: { increment: 1 } } });
    }
    if (scope === "agent") {
      await tx.event.create({ data: { topic: "memory.changed", entityId: botId, payload: { botId } } });
      await tx.$executeRaw`UPDATE "ContextPromptSnapshot" SET "promptSections" = "promptSections" - 'memory' WHERE "contextSessionId" IN (SELECT "id" FROM "ContextSession" WHERE "botId" = ${botId}::uuid)`;
    } else {
      await tx.$executeRaw`UPDATE "ContextPromptSnapshot" SET "promptSections" = "promptSections" - 'memory' WHERE "promptSections" ? 'memory'`;
    }
  }

  /** Compare-and-replace within the writer's namespace. Concurrent stale corrections fail. */
  async replaceMemory(
    botId: string,
    input: MemoryWrite & { id: string },
    provenance: MemoryProvenance = { source: "tool" },
    transaction?: Tx
  ): Promise<MemoryReplaceResult> {
    botId = canonicalMemoryBotId(botId);
    if (!UUID_FOLDER.test(input.id)) throw new ApiError(400, "invalid_memory_id", "Use the fact id returned by RecallMemory");
    refuseOverlongFact(input.fact, provenance);
    const content = normalizeMemoryContent(input.fact);
    if (!content) throw new ApiError(400, "empty_memory_fact", "The replacement fact must not be empty");
    return this.memoryTransaction(transaction, async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({ where: { id: botId }, select: { status: true } });
      if (!bot || bot.status !== "active") throw new Error("Cannot write memory for an inactive bot");
      if (input.scope === "user" && provenance.source === "tool") await this.suppressTurnLearning(tx, botId, provenance.turnId);
      return this.replaceMemoryFact(tx, botId, input, provenance);
    });
  }

  private async replaceMemoryFact(
    tx: Tx,
    botId: string,
    input: MemoryWrite & { id: string },
    provenance: MemoryProvenance
  ): Promise<MemoryReplaceResult> {
    const content = normalizeMemoryContent(input.fact);
    if (containsMemorySecret(input.fact) || containsMemorySecret(input.path ?? ""))
      throw new ApiError(400, "memory_private", "Keep contact, payment and sign-in details out of memory.");
    const requested = checkedPath(input);
    const namespace = memoryNamespace(botId, input.scope);
    await lockMemoryNamespace(tx, namespace);
    // The id names the stored fact. /me/profile has two addresses, so either
    // profile type reaches a fact filed under the other and corrects it there.
    const stored = await tx.memoryFact.findFirst({ where: { id: input.id, namespace } });
    const previous = stored && (stored.path === requested ||
      (stored.tier === "profile" && profileTwinPath(input.scope, input.tier, requested) === stored.path)) ? stored : null;
    if (!previous) throw await this.replaceTargetError(tx, botId, input.id, input.scope);
    const path = previous.path;
    const logicalId = memoryFileId(content, path);
    const tier = path ? input.tier : memoryTier(content, input.tier);
    // The same sentence at the other address of /me/profile is the same fact.
    const twinPath = profileTwinPath(input.scope, input.tier, path);
    const twin = twinPath === undefined ? undefined
      : { path: twinPath, tier: "profile" as const, target: memoryFileId(content, twinPath), source: memoryFileId(previous.fact, twinPath) };
    // A correction says the truth about the old sentence: another assistant's
    // active copy of it is not superseded and is still recalled.
    const remains = async () =>
      input.scope === "user" && previous.logicalId !== logicalId &&
      await this.otherWriterHolds(tx, botId, previous.fact, previous.tier === "profile" && (previous.path === "/me/profile" || !previous.path)
        ? [{ path: "/me/profile" }, { path: "", tier: "profile" }] : [{ path: previous.path }])
        ? { otherCopy: true } : {};
    if (previous.supersededAt && previous.supersededById) {
      const applied = await tx.memoryFact.findFirst({ where: {
        id: previous.supersededById, namespace, supersededAt: null,
        OR: [{ logicalId, tier }, ...(twin ? [{ logicalId: twin.target, tier: twin.tier, path: twin.path }] : [])],
      } });
      if (applied) return { saved: true, logicalId: applied.logicalId, content: applied.fact, id: applied.id, supersededId: previous.id, ...(await remains()) };
    }
    if (previous.supersededAt) throw new ApiError(409, "memory_fact_changed", "That fact is already superseded. Call RecallMemory for the active fact's id before correcting it.");
    const copies = await tx.memoryFact.findMany({
      where: { namespace, supersededAt: null, OR: [
        { logicalId: { in: [previous.logicalId, logicalId] } },
        ...(twin ? [{ logicalId: { in: [twin.source, twin.target] }, tier: twin.tier, path: twin.path }] : []),
      ] },
      select: { id: true, logicalId: true, tier: true, path: true, fact: true },
    });
    // A target may have been outside the bounded model prompt or saved while
    // inference was running. Only an owner-directed edit can change its tier.
    const automatic = provenance.source === "extract" || provenance.source === "dream";
    if (automatic && copies.some(copy => copy.tier !== tier)) throw new MemoryPlanRejected("Automatic review cannot change a memory tier");
    const sameFact = previous.logicalId === logicalId && previous.tier === tier;
    // Identity ignores capitalisation, so the same sentence in new capitals is still a correction.
    if (sameFact && copies.length === 1 && previous.fact === content)
      return { saved: false, logicalId: previous.logicalId, content: previous.fact, id: previous.id, supersededId: previous.id };
    const targetCopies = copies.filter(copy => copy.logicalId === logicalId || (copy.path === twin?.path && copy.logicalId === twin.target));
    // A legacy duplicate cleanup, like new capitalisation, needs an honest
    // successor for the named source even when its sentence and type already
    // match. Otherwise a fact that already holds the new sentence is the target,
    // at either address of /me/profile, and the source merges into it.
    const existing = sameFact ? undefined
      : targetCopies.find(copy => copy.tier === tier && copy.path === path) ?? targetCopies.find(copy => copy.tier === tier);
    // Automatic learning must not bring back wording a correction retired, in any file.
    if (automatic && !sameFact && !targetCopies.length && (await this.sameMemoryText(tx, namespace, content, true)).length)
      return { saved: false, logicalId: previous.logicalId, content: previous.fact, id: previous.id, supersededId: previous.id };
    const retiredAt = new Date();
    if (!existing && targetCopies.length) {
      // A type change is a new revision too. Retire wrong-type copies before
      // insertion so text deduplication cannot silently ignore the requested type.
      await tx.memoryFact.updateMany({ where: { id: { in: targetCopies.map(copy => copy.id) } },
        data: { supersededAt: retiredAt } });
    }
    let replacement: { id: string; logicalId: string; fact: string } | null | undefined = existing;
    if (!replacement) {
      const inserted = await this.insertMemoryFact(tx, botId, { scope: input.scope, tier: input.tier, path, fact: content, at: input.at }, provenance);
      // Whatever already holds the sentence is the target, so no outcome here is a database error.
      const id = inserted.id ?? inserted.existingId;
      replacement = id === undefined ? null
        : await tx.memoryFact.findFirst({ where: { id, namespace, supersededAt: null }, select: { id: true, logicalId: true, fact: true } });
    }
    if (!replacement) throw new ApiError(409, "memory_fact_changed", "Memory changed while that fact was being corrected. Call RecallMemory, then try again.");
    const successor = replacement.id;
    // Merge duplicate sources/targets into one correctly typed active revision.
    await tx.memoryFact.updateMany({ where: { id: { in: copies.filter(copy => copy.id !== successor).map(copy => copy.id) } },
      data: { supersededAt: retiredAt, supersededById: successor } });
    await this.invalidateMemory(tx, botId, input.scope, automatic);
    if (input.scope === "agent" && !automatic && provenance.turnId && UUID_FOLDER.test(provenance.turnId)) {
      // A private correction supersedes previous inputs, but the typed turn making
      // the correction is still reviewable. Advance only by its own change: never
      // jump over an intervening deletion or another turn's correction.
      await tx.$executeRaw`
        UPDATE "InboxEvent"
        SET "payload" = jsonb_set("payload", '{memoryInputRevision}',
          to_jsonb(("payload"->>'memoryInputRevision')::bigint + 1))
        WHERE "botId" = ${botId}::uuid AND "runId" = ${provenance.turnId}::uuid
          AND type = 'user.message' AND "payload" ? 'memoryInputRevision'`;
    }
    return { saved: true, logicalId: replacement.logicalId, content: replacement.fact, id: successor, supersededId: previous.id, ...(await remains()) };
  }

  async writeSkill(
    botId: string,
    input: {
      id?: string;
      name: string;
      description: string;
      body: string;
      frontmatter?: Record<string, unknown>;
    }
  ) {
    await this.reconcileBot(botId);
    const written = await this.withRootFileMutation("workflows", async (tx) => {
      if ((await tx.bot.count({ where: { id: botId, status: "active" } })) === 0) {
        throw new Error("Cannot write a skill for an inactive bot");
      }
      const existing = input.id
        ? await tx.savedSkill.findFirst({
            where: UUID_FOLDER.test(input.id)
              ? { OR: [{ id: input.id }, { slug: input.id }] }
              : { slug: input.id },
          })
        : null;
      if (input.id && !existing) throw new Error("Skill not found");
      if (!existing && (await tx.savedSkill.count()) >= MAX_SAVED_SKILLS) {
        throw new Error(`The global workflow library may have at most ${MAX_SAVED_SKILLS} skills`);
      }
      const existingFrontmatter =
        existing?.frontmatter &&
        typeof existing.frontmatter === "object" &&
        !Array.isArray(existing.frontmatter)
          ? (existing.frontmatter as Record<string, unknown>)
          : {};
      const result = await writeSkillFile(this.workflowsDirectory(), {
        slug: existing?.slug,
        name: input.name,
        description: input.description,
        body: input.body,
        frontmatter: {
          ...existingFrontmatter,
          ...(input.frontmatter ?? {}),
          name: input.name,
          description: input.description,
        },
      });
      await tx.savedSkill.upsert({
        where: { slug: result.slug },
        create: {
          botId: null,
          slug: result.slug,
          name: input.name,
          description: input.description,
          body: input.body,
          frontmatter: asInputJson({
            ...existingFrontmatter,
            ...(input.frontmatter ?? {}),
            name: input.name,
            description: input.description,
          }),
        },
        update: {
          botId: null,
          name: input.name,
          description: input.description,
          body: input.body,
          frontmatter: asInputJson({
            ...existingFrontmatter,
            ...(input.frontmatter ?? {}),
            name: input.name,
            description: input.description,
          }),
        },
      });
      return result;
    });
    await this.reconcileBot(botId);
    return this.prisma.savedSkill.findUniqueOrThrow({
      where: { slug: written.slug },
    });
  }

  async deleteSkill(botId: string, id: string): Promise<boolean> {
    await this.reconcileBot(botId);
    return this.withRootFileMutation("workflows", async (tx) => {
      const skill = await tx.savedSkill.findFirst({
        where: UUID_FOLDER.test(id) ? { OR: [{ id }, { slug: id }] } : { slug: id },
      });
      if (!skill) return false;
      await deleteSkillFolder(this.workflowsDirectory(), skill.slug);
      await tx.savedSkill.delete({ where: { id: skill.id } });
      return true;
    });
  }

  async writeRoutine(botId: string, id: string, transaction?: Tx, options: { authored?: boolean } = {}): Promise<void> {
    const write = async (tx: Tx): Promise<void> => {
      const routine = await tx.routine.findFirst({
        where: { id, botId, deletedAt: null, bot: { status: "active" } },
      });
      // Settlement can finish after a user made an invalid file edit. Never
      // replace that authored edit with the cached last-good definition.
      if (!routine || routine.validationError) return;
      if (!options.authored) {
        const path = join(this.botDirectory(botId), "automations", routine.slug, "automation.json");
        try {
          const current = await readText(path, Number.MAX_SAFE_INTEGER);
          // File deletion and unfinished edits are authored changes too. Runtime
          // receipts must not undo them before the watcher can reconcile them.
          if (current === null) return;
          const document = JSON.parse(current) as Record<string, unknown>;
          const projection = document.projection && typeof document.projection === "object" && !Array.isArray(document.projection)
            ? document.projection as Record<string, unknown> : null;
          if (typeof projection?.definitionDigest === "string") {
            if (projection.routineId !== routine.id || projection.definitionDigest !== automationDefinitionDigest(document)) return;
          } else {
            const previous = await tx.agentFileState.findUnique({ where: { path }, select: { validDigest: true } });
            if (!previous?.validDigest || previous.validDigest !== digest(current)) return;
          }
        } catch {
          return;
        }
      }
      const creation = await tx.routineRevision.findUnique({
        where: { routineId_revision: { routineId: routine.id, revision: 1 } },
        select: { callId: true, runId: true },
      });
      await writeAutomationFiles(this.botDirectory(botId), {
        ...routine,
        slug: routine.slug,
        runLedger: routine.runLedger,
        creationCallId: creation?.callId ?? null,
        creationRunId: creation?.runId ?? null,
      }, async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        await this.trackFile(tx, botId, "automation-history", join(this.botDirectory(botId), "automations", routine.slug, "runs.json"), null, message);
      });
    };
    if (transaction) return write(transaction);
    await this.withFileMutation(botId, `routine:${id}`, write);
  }

  async listRoutineFolderIds(botId: string): Promise<string[]> {
    safeFolderId(botId, "bot id");
    return listDirectories(join(this.botDirectory(botId), "automations"));
  }

  async deleteRoutine(botId: string, id: string, transaction?: Tx): Promise<void> {
    const remove = async (tx: Tx): Promise<void> => {
      const routine = await tx.routine.findFirst({
        where: { id, botId },
      });
      if (routine) await deleteAutomationFolder(this.botDirectory(botId), routine.slug);
    };
    if (transaction) return remove(transaction);
    await this.withFileMutation(botId, `routine:${id}`, remove);
  }

  async promptContext(botId: string, contextSessionId: string, channelId?: string | null, origin?: string, runId?: string): Promise<AgentPromptContext> {
    const reconciliation = await this.reconcileBot(botId);
    const bot = await this.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    const contextSession = await this.prisma.contextSession.findFirstOrThrow({
      where: { id: contextSessionId, botId },
    });
    const epoch = contextSession.compactionEpoch;
    const announcementKey = `${botId}:${contextSessionId}`;
    // The reference titles the profile with the name; OpenTeam's own title takes that line when set.
    const liveProfile = [
      "Agent profile:",
      `Title: ${bot.title || bot.name}`,
      `Your agent name is "${bot.name}". If the user asks for your name, answer with "${bot.name}".`,
      bot.description ? `Description: ${bot.description}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    let snapshot = await this.prisma.contextPromptSnapshot.findUnique({ where: { contextSessionId } });
    let profileSection: string;
    let identityAnnouncement = "";
    if (!snapshot || snapshot.profileEpoch !== epoch) {
      const snapshotData = {
        profileEpoch: epoch,
        profileSection: liveProfile,
        systemName: bot.name,
        systemDescription: bot.description,
        announcedName: bot.name,
        announcedDescription: bot.description,
      };
      snapshot = await this.prisma.contextPromptSnapshot.upsert({
        where: { contextSessionId },
        create: { contextSessionId, ...snapshotData },
        update: snapshotData,
      });
      profileSection = liveProfile;
      this.pendingIdentityAnnouncements.delete(announcementKey);
    } else {
      profileSection = snapshot.profileSection;
      if (
        snapshot.announcedName !== bot.name ||
        snapshot.announcedDescription !== bot.description
      ) {
        identityAnnouncement = renderAgentProfileUpdate(bot.name, bot.description);
        this.pendingIdentityAnnouncements.set(announcementKey, {
          epoch,
          profileSection: snapshot.profileSection,
          systemName: snapshot.systemName,
          systemDescription: snapshot.systemDescription,
          announcedName: bot.name,
          announcedDescription: bot.description,
          previousName: snapshot.announcedName,
          previousDescription: snapshot.announcedDescription,
        });
      } else {
        this.pendingIdentityAnnouncements.delete(announcementKey);
      }
    }

    const sharedConversation = await this.isSharedConversation(botId, channelId, origin);
    const memory = await this.renderMemory(botId, sharedConversation);
    if (origin === "group" && await this.ownerGroupTurn(botId, runId))
      memory.policy += "\n\n" + renderUserMemorySystemPolicyPrompt(true);

    let skillRender: string;
    if (snapshot.skillEpoch === epoch) {
      skillRender = snapshot.skillRender;
    } else {
      const liveSkills = await this.renderSkills(botId);
      skillRender = liveSkills;
      const data = { skillEpoch: epoch, skillRender: liveSkills };
      await this.prisma.contextPromptSnapshot.update({ where: { contextSessionId }, data });
    }
    // Installed capabilities can change between turns without compaction.
    // Keep user workflows frozen, but never freeze a missing managed or plugin catalog.
    // The reference lists managed skills first, then plugin, then the user's own.
    skillRender = [await this.renderManagedSkills(), await this.renderPluginSkills(botId), skillRender]
      .filter(Boolean)
      .join("\n\n");
    return {
      compactionEpoch: epoch,
      profileSection,
      profileSnapshot: {
        version: 1,
        profileSection,
        systemIdentity: {
          name: snapshot.systemName,
          description: snapshot.systemDescription,
        },
        announcedIdentity: {
          name: snapshot.announcedName,
          description: snapshot.announcedDescription,
        },
        compactionEpoch: epoch,
      },
      identityAnnouncement,
      identityReceipt: this.pendingIdentityAnnouncements.get(announcementKey),
      memory,
      skillRender,
      warnings: reconciliation.warnings,
    };
  }

  async preparePlatformSections(
    botId: string,
    contextSessionId: string,
    epoch: number,
    live: Record<string, string>,
    memory?: MemoryContextLive,
    /** The live <automation_status> reminder (null with no routines); undefined skips it. */
    automationStatus?: string | null
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`prompt-sections:${contextSessionId}`}))`;
      const snapshot = await tx.contextPromptSnapshot.findUniqueOrThrow({ where: { contextSessionId } });
      const result = preparePromptSections(snapshot.promptSections, epoch, live);
      const pinned = memory ? prepareMemoryContext(result.snapshots, epoch, memory) : undefined;
      const status = automationStatus === undefined
        ? undefined
        : prepareAutomationStatus(result.snapshots, epoch, automationStatus, AUTOMATION_STATUS_CLEARED);
      const data = { promptSections: JSON.parse(JSON.stringify(result.snapshots)) as Prisma.InputJsonValue };
      await tx.contextPromptSnapshot.update({ where: { contextSessionId }, data });
      return {
        ...result,
        memory: pinned && {
          facts: pinned.facts,
          update: pinned.changed ? renderOtherAssistantMemoryUpdate(memory?.otherAgents?.render ?? "") : null,
          receipt: pinned.receipt,
        },
        automationStatus: status,
      };
    });
  }

  async acknowledgePlatformSections(
    botId: string,
    contextSessionId: string,
    receipts: readonly PromptSectionReceipt[],
    memory?: MemoryContextReceipt,
    automationStatus?: AutomationStatusReceipt
  ) {
    if (!receipts.length && !memory && !automationStatus) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`prompt-sections:${contextSessionId}`}))`;
      const snapshot = await tx.contextPromptSnapshot.findUniqueOrThrow({ where: { contextSessionId } });
      const acknowledged = acknowledgePromptSections(snapshot.promptSections, receipts);
      const remembered = memory ? acknowledgeMemoryContext(acknowledged, memory) : acknowledged;
      const sections = automationStatus ? acknowledgeAutomationStatus(remembered, automationStatus) : remembered;
      const data = { promptSections: JSON.parse(JSON.stringify(sections)) as Prisma.InputJsonValue };
      await tx.contextPromptSnapshot.update({ where: { contextSessionId }, data });
    });
  }

  async acknowledgeIdentityAnnouncement(botId: string, contextSessionId: string, receipt?: PendingIdentityAnnouncement): Promise<void> {
    const announcementKey = `${botId}:${contextSessionId}`;
    const pending = receipt ?? this.pendingIdentityAnnouncements.get(announcementKey);
    if (!pending) return;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`identity-announcement:${botId}`}))`;
        const snapshot = await tx.contextPromptSnapshot.findUnique({ where: { contextSessionId } });
        if (
          !snapshot ||
          snapshot.profileEpoch !== pending.epoch ||
          snapshot.profileSection !== pending.profileSection ||
          snapshot.systemName !== pending.systemName ||
          snapshot.systemDescription !== pending.systemDescription ||
          snapshot.announcedName !== pending.previousName ||
          snapshot.announcedDescription !== pending.previousDescription
        ) {
          return;
        }
        const data = {
          announcedName: pending.announcedName,
          announcedDescription: pending.announcedDescription,
        };
        await tx.contextPromptSnapshot.update({ where: { contextSessionId }, data });
      });
    } finally {
      if (this.pendingIdentityAnnouncements.get(announcementKey) === pending) {
        this.pendingIdentityAnnouncements.delete(announcementKey);
      }
    }
  }

  async recallMemory(botId: string, input: unknown, channelId?: string | null, origin?: string, runId?: string): Promise<string> {
    botId = canonicalMemoryBotId(botId);
    const args = parseRecallInput(input);
    const direct = !(await this.isSharedConversation(botId, channelId, origin));
    const ownerRoom = origin === "group" && !args.includeHistory && args.action !== "dreams" &&
      await this.ownerGroupTurn(botId, runId);
    const userVisible = direct || ownerRoom;
    const audience = JSON.stringify([botId, channelId ?? null, userVisible]);
    if (args.action === "dreams") {
      if (!userVisible)
        throw new ApiError(403, "private_memory", "Dream history is available in private chat only");
      const runs = await this.prisma.memoryDream.findMany({
        where: {
          botId,
          startedAt: {
            gte: args.after ? new Date(args.after) : undefined,
            lt: args.before ? new Date(args.before) : undefined,
          },
        },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      });
      return dreamHistory(args, audience, runs);
    }
    // Read the revision before the facts. A correction that lands between the
    // two reads then makes the next page ask for a restart, never skip a fact.
    const revision = await this.visibleMemoryRevision(botId);
    // A named file can exist even when no fact falls within the requested dates.
    // Read that one file and let recallMemoryResult apply dates after checking existence.
    const opened = args.action === "open" && args.path && isNamedMemoryFile(args.path) ? args.path : undefined;
    const facts = await this.prisma.memoryFact.findMany({
      where: {
        ...(args.includeHistory ? {} : { supersededAt: null }),
        path: opened,
        createdAt: opened ? undefined : {
          gte: args.after ? new Date(args.after) : undefined,
          lt: args.before ? new Date(args.before) : undefined,
        },
        OR: [
          { namespace: memoryNamespace(botId, "agent") },
          ...(userVisible ? [{ namespace: { startsWith: "user:agent:" },
            ...(ownerRoom ? { path: "/me/profile", scope: "user" as const } : {}) }] : []),
        ],
      },
      orderBy: [
        { createdAt: "desc" },
        { writtenByBotId: "asc" },
        { sourceOrdinal: "desc" },
        { id: "desc" },
      ],
    });
    const writerIds = new Set(facts.flatMap((fact) =>
      fact.scope === "user" && fact.writtenByBotId ? [fact.writtenByBotId] : []
    ));
    const writers = await this.prisma.bot.findMany({
      where: { id: { in: [...writerIds] } },
      select: { id: true, name: true },
    });
    const names = new Map(writers.map((writer) => [writer.id, writer.name]));
    const editableNamespace = memoryNamespace(botId, "user");
    return recallMemoryResult(
      args,
      facts.map((fact) => ({
        id: fact.id,
        supersededAt: fact.supersededAt,
        supersededById: fact.supersededById,
        editableId: fact.namespace === editableNamespace && !fact.supersededAt ? fact.id : undefined,
        content: fact.fact,
        createdAt: fact.createdAt,
        tier: fact.tier,
        path: fact.path,
        origin: fact.origin,
        sourceOrdinal: fact.sourceOrdinal,
        scope: fact.scope,
        via: fact.writtenByBotId ? names.get(fact.writtenByBotId) ?? fact.writtenByBotId : undefined,
      })),
      { audience, userVisible, revision }
    );
  }

  async listSections(): Promise<RootSidebarSection[]> {
    const root = await this.loadRootSettings();
    if (!root.valid) throw new Error(root.error ?? "Sidebar settings are invalid");
    return (root.settings.sidebarSections ?? []).filter((section) => section.id !== AGENTS_SECTION_ID);
  }

  async assignAgentSection(botId: string, sectionId: string) {
    await this.withRootFileMutation("settings", async () => {
      const current = await this.loadRootSettings();
      if (!current.valid) throw new Error(current.error ?? "Sidebar settings are invalid");
      const sections = current.settings.sidebarSections ?? [];
      if (!sections.some((section) => section.id === sectionId && section.id !== AGENTS_SECTION_ID)) throw new Error(`No sidebar section found with id ${sectionId}`);
      const next = { ...current.settings, sidebarSections: sections.map((section) => ({
        ...section, agentIds: [...section.agentIds.filter((id) => id !== botId), ...(section.id === sectionId ? [botId] : [])],
      })) };
      await atomicWrite(join(this.root, "settings.json"), jsonFile(next), 0o600);
    });
  }

  /** The memory policy for the system prompt, and the facts for <memory_context>. Rooms never preload the shared profile. */
  private async renderMemory(botId: string, sharedConversation: boolean): Promise<LiveMemory> {
    botId = canonicalMemoryBotId(botId);
    const userVisible = !sharedConversation;
    // Read the revision before the facts: an overlapping correction is caught
    // on the next render even when this preparation finishes after its commit.
    const revision = await this.visibleMemoryRevision(botId);
    const all = await this.prisma.memoryFact.findMany({
      where: {
        supersededAt: null,
        OR: [
          { namespace: memoryNamespace(botId, "agent") },
          ...(userVisible ? [{ namespace: { startsWith: "user:agent:" } }] : []),
        ],
      },
      orderBy: [{ createdAt: "desc" }, { sourceOrdinal: "desc" }],
    });
    const writerIds = [
      ...new Set(
        all
          .map((fact) => fact.writtenByBotId)
          .filter((writer): writer is string => typeof writer === "string")
      ),
    ];
    const writerNames = new Map(
      (
        await this.prisma.bot.findMany({
          where: { id: { in: writerIds } },
          select: { id: true, name: true },
        })
      ).map((writer) => [writer.id, writer.name])
    );
    type Fact = (typeof all)[number];
    const record = (fact: Fact): PromptMemoryRecord => ({
      content: fact.fact, createdAt: fact.createdAt.getTime(), path: fact.path, origin: fact.origin,
      via: fact.writtenByBotId ? writerNames.get(fact.writtenByBotId) ?? fact.writtenByBotId : "",
    });
    // Named projects and entities are fetched on demand. Only standing rules
    // and legacy records are preloaded alongside the authorized shared profile.
    const own = all.filter((fact) => fact.namespace === memoryNamespace(botId, "agent") && (!fact.path || fact.path === "/bot/rules"));
    const recency = (a: Fact, b: Fact) => b.createdAt.getTime() - a.createdAt.getTime() || b.sourceOrdinal - a.sourceOrdinal;
    // Rules and profile facts are capped apart, so neither can push the other
    // out. The hints in the block count what a cap left out as well.
    const ownProfile = own.filter((fact) => fact.tier === "profile").sort(recency);
    const ownRules = ownProfile.filter((fact) => fact.path === "/bot/rules");
    const ownAbout = ownProfile.filter((fact) => fact.path !== "/bot/rules");
    const ownRecent = own.filter((fact) => fact.tier !== "profile").sort((a, b) => scoreFact(b) - scoreFact(a) || recency(a, b));
    const ownFacts = renderMemoryFactSnapshot({
      profile: [...ownRules.slice(0, MEMORY_RULES_PROMPT_LIMIT), ...ownAbout.slice(0, MEMORY_PROFILE_PROMPT_LIMIT)].map(record),
      recent: ownRecent.slice(0, MEMORY_RECENT_PROMPT_LIMIT).map(record),
      capped: {
        rules: Math.max(0, ownRules.length - MEMORY_RULES_PROMPT_LIMIT),
        profile: Math.max(0, ownAbout.length - MEMORY_PROFILE_PROMPT_LIMIT),
        recent: Math.max(0, ownRecent.length - MEMORY_RECENT_PROMPT_LIMIT),
      },
    });
    const ownPolicy = `${MEMORY_HEADING}\n${renderMemorySystemPolicyPrompt()}`;
    // New rules and owner-profile facts refresh immediately without moving the
    // correction fence and invalidating unrelated pending reviews.
    const priorityKey = createHash("sha256")
      .update(
        JSON.stringify(
          all
            .filter(
              (f) =>
                f.path === "/bot/rules" ||
                f.path === "/me/profile" ||
                (f.origin === "dream" && f.tier === "profile")
            )
            .map((f) => f.id)
            .sort()
        )
      )
      .digest("hex");
    if (!userVisible)
      return { policy: ownPolicy, facts: ownFacts, revision, audience: "room", priorityKey };

    // Shards merge with the newest copy winning; other assistants' part is fingerprinted for change notes.
    // How many sentences each tier holds before any cap, counted the way the merge reads them.
    const tierTotals = (facts: Fact[]) => {
      const latest = new Map<string, Fact>();
      for (const fact of facts) {
        const key = normalizeMemoryContent(fact.fact).toLowerCase();
        const current = latest.get(key);
        if (!current || fact.createdAt > current.createdAt) latest.set(key, fact);
      }
      const profile = [...latest.values()].filter((fact) => fact.tier === "profile").length;
      return { profile, recent: latest.size - profile };
    };
    const sharedSelection = (facts: Fact[]) => {
      const merged = mergeWriterShards(facts, MEMORY_USER_RECENT_PROMPT_LIMIT);
      const profile = selectFacts(merged.filter((fact) => fact.tier === "profile"), MEMORY_USER_PROFILE_PROMPT_LIMIT, Number.MAX_SAFE_INTEGER).selected;
      const recent = selectFacts(merged.filter((fact) => fact.tier !== "profile"), MEMORY_USER_RECENT_PROMPT_LIMIT, Number.MAX_SAFE_INTEGER, { rankByImportance: true }).selected;
      const totals = tierTotals(facts);
      return {
        profile,
        recent,
        // The hints in the block count the facts these caps left out as well.
        capped: { profile: Math.max(0, totals.profile - profile.length), recent: Math.max(0, totals.recent - recent.length) },
      };
    };
    const records = (selection: ReturnType<typeof sharedSelection>) => ({
      profile: selection.profile.map(record),
      recent: selection.recent.map(record),
      capped: selection.capped,
    });
    const shared = all.filter((fact) => fact.scope === "user");
    const others = sharedSelection(shared.filter((fact) => fact.writtenByBotId !== botId));
    const otherFacts = [...others.profile, ...others.recent];
    return {
      revision, audience: "owner", priorityKey,
      policy: `${SHARED_USER_MEMORY_HEADING}\n${renderUserMemorySystemPolicyPrompt()}\n\n${ownPolicy}`,
      facts: `${renderUserMemoryFactSnapshot(records(sharedSelection(shared)))}\n\n${ownFacts}`,
      otherAgents: {
        render: otherFacts.length ? renderUserMemoryFactSnapshot(records(others)) : "",
        fingerprint: createHash("sha256")
          .update(JSON.stringify(otherFacts.map((fact) => [fact.writtenByBotId, fact.logicalId, fact.tier === "profile" ? "profile" : "log", fact.createdAt.getTime(), fact.fact])))
          .digest("hex"),
      },
    };
  }

  private async renderManagedSkills(): Promise<string> {
    if (process.env.OPENTEAM_MANAGED_SKILLS === "false") return "";
    const text = await readText(join(this.managedSkillsDirectory(), "cache.json"));
    if (!text) return "";
    try {
      const cache = JSON.parse(text);
      if (!Array.isArray(cache.skills)) return "";
      // The main agent lists every managed skill, including the ones a worker type also carries.
      const allowed = new Set(managedSkills.skills.map((skill) => skill.id));
      const blocks: string[] = [];
      for (const skill of cache.skills.slice(0, MAX_SAVED_SKILLS)) {
        if (!skill || !allowed.has(skill.id) || typeof skill.name !== "string" ||
            typeof skill.description !== "string") continue;
        const path = join(this.managedSkillsDirectory(), skill.id, "SKILL.md");
        if (!(await stat(path).catch(() => null))?.isFile()) continue;
        blocks.push(agentSkillItem(path, skill.description));
      }
      return blocks.join("\n\n");
    } catch { return ""; }
  }

  // Plugin skills join the same catalog once the plugin service has written
  // their files to the computer; until then the worker gives their full text.
  private async renderPluginSkills(botId: string): Promise<string> {
    const text = await readText(join(this.pluginSkillsDirectory(), "cache.json"));
    if (!text) return "";
    let cache: PluginSkillCache;
    try {
      cache = JSON.parse(text) as PluginSkillCache;
    } catch {
      return "";
    }
    const [installations, privateSkills] = await Promise.all([
      this.prisma.pluginInstallation
        .findMany({ where: { status: "installed" }, ...WITHOUT_PLUGIN_PACKAGE })
        .then((rows) => withPluginPackages(this.prisma, rows)),
      this.prisma.pluginPrivateSkill.findMany({
        where: { enabledBotIds: { array_contains: [botId] } },
      }),
    ]);
    return renderPluginSkillCatalog(pluginSkillsForAgent(cache, installations, privateSkills, "main"));
  }

  /** The agent_skills catalog of a worker type that carries managed skills of its own. */
  async renderWorkerSkillCatalog(agent: string): Promise<string> {
    if (process.env.OPENTEAM_MANAGED_SKILLS === "false") return "";
    const text = await readText(join(this.managedSkillsDirectory(), "cache.json"));
    if (!text) return "";
    let records: unknown[];
    try {
      const cache = JSON.parse(text);
      records = Array.isArray(cache.skills) ? cache.skills : [];
    } catch {
      return "";
    }
    const skills: CatalogItem[] = [];
    for (const record of records) {
      const skill = record as Record<string, unknown>;
      if (!Array.isArray(skill.agents) || !skill.agents.includes(agent)) continue;
      if (typeof skill.filePath !== "string" || typeof skill.description !== "string") continue;
      if (!(await stat(skill.filePath).catch(() => null))?.isFile()) continue;
      skills.push({ fullPath: skill.filePath, description: skill.description });
    }
    // Read mode, as in the reference: the worker opens a skill with Read at its listed path.
    return renderSkillCatalog(skills);
  }

  private async renderSkills(botId: string): Promise<string> {
    void botId;
    // Five past the cap name the folders of the first omitted skills, as the reference's notice does.
    const [skills, total] = await Promise.all([
      this.prisma.savedSkill.findMany({
        orderBy: { updatedAt: "desc" },
        take: MAX_SAVED_SKILLS + 5,
      }),
      this.prisma.savedSkill.count(),
    ]);
    const path = (slug: string) => join(this.workflowsDirectory(), slug, "SKILL.md");
    const blocks = skills.slice(0, MAX_SAVED_SKILLS).map((skill) => agentSkillItem(path(skill.slug), skill.description));
    const omitted = Math.max(0, total - blocks.length);
    if (omitted > 0) blocks.push(omittedSkillsNotice(omitted, omittedSkillDirectories(skills.slice(MAX_SAVED_SKILLS).map((skill) => path(skill.slug)))));
    return blocks.join("\n\n");
  }

  async loadRootSettings(): Promise<{
    settings: RootSettings;
    valid: boolean;
    error?: string;
  }> {
    const text = await readText(join(this.root, "settings.json"));
    if (text === null) return { settings: defaultRootSettings(), valid: false };
    try {
      return {
        settings: parseRootSettings(parseJsonObject(text, "settings.json")),
        valid: true,
      };
    } catch (error) {
      return {
        settings: defaultRootSettings(),
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async mapSidebarIds(
    ids: readonly string[],
    direction: "channel-to-agent" | "agent-to-channel"
  ): Promise<string[]> {
    const unique = [...new Set(ids)];
    const uuids = unique.filter((id) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    );
    if (uuids.length === 0) return [...ids];
    const channels = await this.prisma.channel.findMany({
      where:
        direction === "channel-to-agent"
          ? { id: { in: uuids } }
          : {
              OR: [{ id: { in: uuids } }, { directKey: { in: uuids.map((id) => `bot:${id}`) } }],
            },
      select: { id: true, directKey: true },
    });
    const mapping = new Map<string, string>();
    for (const channel of channels) {
      const botId = channel.directKey?.startsWith("bot:")
        ? channel.directKey.slice("bot:".length)
        : null;
      if (direction === "channel-to-agent") mapping.set(channel.id, botId || channel.id);
      else mapping.set(botId || channel.id, channel.id);
    }
    return ids.map((id) => mapping.get(id) ?? id);
  }

  async loadRootSettingsForClient(): Promise<{
    settings: RootSettings;
    valid: boolean;
    error?: string;
  }> {
    const result = await this.loadRootSettings();
    const ids = [
      ...(result.settings.pinnedAgentIds ?? []),
      ...(result.settings.sidebarSections ?? []).flatMap((section) => section.agentIds),
    ];
    const mapped = await this.mapSidebarIds(ids, "agent-to-channel");
    const mapping = new Map(ids.map((id, index) => [id, mapped[index] ?? id]));
    return {
      ...result,
      settings: {
        ...result.settings,
        ...(result.settings.pinnedAgentIds
          ? {
              pinnedAgentIds: result.settings.pinnedAgentIds.map((id) => mapping.get(id) ?? id),
            }
          : {}),
        ...(result.settings.sidebarSections
          ? {
              sidebarSections: result.settings.sidebarSections.map((section) => ({
                ...section,
                agentIds: section.agentIds.map((id) => mapping.get(id) ?? id),
              })),
            }
          : {}),
      },
    };
  }

  async loadInferenceSettings(
    options: { allowUnconfigured?: boolean } = {}
  ): Promise<ServerInferenceSettings> {
    const root = await this.loadRootSettings();
    if (!root.valid) throw new Error(root.error ?? "Server settings are invalid");
    if (!root.settings.inference.modelId && !options.allowUnconfigured) {
      throw new Error("Choose and save an inference model in model settings before starting a task.");
    }
    return root.settings.inference;
  }

  async loadTaskConfiguration(): Promise<TaskConfiguration> {
    const row = await this.prisma.taskSettings.findUnique({ where: { id: "global" } });
    return row ? parseTaskConfiguration(row.configuration) : defaultTaskConfiguration();
  }

  async writeTaskConfiguration(input: unknown): Promise<TaskConfiguration> {
    const configuration = parseTaskConfiguration(input);
    await this.prisma.taskSettings.upsert({
      where: { id: "global" },
      create: { id: "global", configuration: JSON.parse(JSON.stringify(configuration)) },
      update: { configuration: JSON.parse(JSON.stringify(configuration)) },
    });
    return configuration;
  }

  async writeRootSettings(input: Partial<RootSettings>): Promise<RootSettings> {
    return this.withRootFileMutation("settings", async () => {
      const current = await this.loadRootSettings();
      const next = parseRootSettings({
        ...current.settings,
        ...input,
        version: 1,
      });
      await atomicWrite(join(this.root, "settings.json"), jsonFile(next), 0o600);
      return next;
    });
  }

  async writeInferenceSettings(input: ServerInferenceSettings): Promise<ServerInferenceSettings> {
    const settings = await this.writeRootSettings({ inference: input });
    return settings.inference;
  }

  async writeSidebarPreferences(input: unknown): Promise<SidebarPreferences> {
    const sidebarPreferences = parseSidebarPreferences(input);
    const channelIds = [
      ...sidebarPreferences.pinnedIds,
      ...Object.keys(sidebarPreferences.sectionByChannel),
    ];
    const agentIds = await this.mapSidebarIds(channelIds, "channel-to-agent");
    const idMapping = new Map(
      channelIds.map((channelId, index) => [channelId, agentIds[index] ?? channelId])
    );
    await this.writeRootSettings({
      pinnedAgentIds: sidebarPreferences.pinnedIds.map(
        (channelId) => idMapping.get(channelId) ?? channelId
      ),
      sidebarSections: normalizeSidebarSections(
        sidebarPreferences.sections.map((section) => ({
          id: section.id,
          name: section.name,
          agentIds: Object.entries(sidebarPreferences.sectionByChannel)
            .filter(([, sectionId]) => sectionId === section.id)
            .map(([channelId]) => idMapping.get(channelId) ?? channelId),
          isCollapsed: section.collapsed,
        }))
      ),
    });
    return sidebarPreferences;
  }

  async loadActiveAgentId(): Promise<string | null> {
    const text = await readText(join(this.root, "agents", "active-agent.json"));
    if (text === null) return null;
    try {
      const value = parseJsonObject(text, "active-agent.json");
      return typeof value.activeAgentId === "string" && value.activeAgentId.length > 0
        ? value.activeAgentId
        : null;
    } catch {
      return null;
    }
  }

  async writeActiveAgentId(activeAgentId: string): Promise<void> {
    try {
      safeFolderId(activeAgentId, "active agent id");
    } catch {
      throw new ApiError(400, "invalid_active_agent", "activeAgentId must be a safe folder id");
    }
    await this.withRootFileMutation("active-agent", async () => {
      await atomicWrite(
        join(this.root, "agents", "active-agent.json"),
        jsonFile({ activeAgentId })
      );
    });
  }

  async repairActiveAgentAfterDeletion(deletedBotId: string): Promise<string | null> {
    return this.withRootFileMutation("active-agent", async (tx) => {
      if ((await this.loadActiveAgentId()) !== deletedBotId) return null;
      const successor = await tx.bot.findFirst({
        where: {
          id: { not: deletedBotId },
          status: "active",
          subagentIdentity: null,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      if (successor) {
        await atomicWrite(
          join(this.root, "agents", "active-agent.json"),
          jsonFile({ activeAgentId: successor.id })
        );
        return successor.id;
      }
      await rm(join(this.root, "agents", "active-agent.json"), { force: true });
      return null;
    });
  }

  async writeGroupFilesForBot(botId: string, tx?: Tx): Promise<void> {
    if (!tx) return this.withRootFileMutation("groups", (locked) => this.writeGroupFilesForBot(botId, locked));
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('root-file:groups'))`;
    const groups = await tx.channel.findMany({
      where: { kind: "group", archivedAt: null, members: { some: { botId } } },
      include: {
        members: {
          orderBy: { ordinal: "asc" },
          include: { bot: { select: { name: true } } },
        },
      },
    });
    for (const group of groups) {
      const directory = join(this.root, "agents", safeFolderId(group.id, "group id"));
      await atomicWrite(
        join(directory, "group.json"),
        jsonFile({
          version: 1,
          memberIds: group.members.map((member) => member.botId),
        })
      );
      await writeEditableBotFile(
        join(directory, "profile.json"),
        jsonFile({ name: group.name, description: group.description })
      );
      if ((await readText(join(directory, "settings.json"))) === null) {
        await writeEditableBotFile(
          join(directory, "settings.json"),
          jsonFile({ notifyOnAgentUpdates: true })
        );
      }
    }
  }

  async appendAudit(botId: string, entry: Record<string, unknown>): Promise<void> {
    try {
      await this.withFileMutation(botId, "audit", async (tx) => {
        const active = await tx.bot.count({ where: { id: botId, status: "active" } });
        if (active === 0) return;
        const path = join(this.botDirectory(botId), "audit.jsonl");
        await mkdir(this.botDirectory(botId), { recursive: true });
        await appendFile(
          path,
          `${JSON.stringify({ ts: new Date().toISOString(), agentId: botId, ...entry })}\n`,
          {
            encoding: "utf8",
            mode: 0o644,
          }
        );
      });
    } catch {
      // Best effort: audit forwarding must not fail the requested action.
    }
  }

  private async inferMemory(
    request: Omit<MemoryInferenceRequest, "timeoutMs">,
    isCurrent: () => Promise<boolean>,
    deadlineAt = Date.now() + MEMORY_INFERENCE_DEADLINE_MS,
    onProviderExhausted?: () => void
  ): Promise<string | null> {
    if (!this.memoryInference) return null;
    let lastError: unknown;
    let providerFailed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      request.signal?.throwIfAborted();
      // A correction during backoff invalidates the prompt as well as its result.
      if (!await isCurrent()) return null;
      request.signal?.throwIfAborted();
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) break;
      try {
        return await this.memoryInference({ ...request, timeoutMs: remaining });
      } catch (error) {
        request.signal?.throwIfAborted();
        providerFailed = true;
        lastError = error;
        if (attempt >= 2) break;
        const delay = Math.min(2_000 * 2 ** attempt, 30_000, Math.max(0, remaining - 1));
        if (delay > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      }
    }
    // A failed database check between calls must not exhaust the provider budget.
    if (providerFailed) onProviderExhausted?.();
    throw lastError instanceof Error ? lastError : new Error("Memory inference failed");
  }

  /** Shared profile corrections are owner evidence from verified direct turns.
   * Under the shared lock, recheck the exact source, retire identical copies and
   * attribute the new fact to the reviewing bot. Never edit another bot's private data. */
  private async correctReviewedProfile(
    tx: Tx, botId: string, change: Extract<ReturnType<typeof parseMemoryPlan>[number], { action: "replace" }>,
    provenance: MemoryProvenance, at: Date, asOf: Date
  ): Promise<boolean> {
    const { source, fact } = change;
    const path = "/me/profile";
    const oldId = memoryFileId(source.fact, path), newId = memoryFileId(fact, path);
    const rows = await tx.memoryFact.findMany({
      where: {
        scope: "user", tier: "profile", path, namespace: { startsWith: "user:agent:" },
        logicalId: { in: [oldId, newId] },
      },
      select: { id: true, logicalId: true, fact: true, supersededAt: true, createdAt: true },
    });
    const sources = rows.filter(row => row.logicalId === oldId && !row.supersededAt);
    // Do not overwrite a newer correction, or revive a retired value.
    if (!sources.some(row => row.id === source.id && row.fact === source.fact) ||
        sources.some(row => row.createdAt > asOf)) return false;
    const targets = rows.filter(row => row.logicalId === newId);
    let successor = targets.find(row => !row.supersededAt)?.id;
    if (!successor) {
      if (targets.length) return false;
      const inserted = await this.insertMemoryFact(tx, botId,
        { scope: "user", tier: "profile", path, fact, at }, provenance, { skipRetired: true });
      successor = inserted.id;
    }
    if (!successor) return false;
    await tx.memoryFact.updateMany({
      where: { id: { in: sources.map(row => row.id) }, supersededAt: null },
      data: { supersededAt: at, supersededById: successor },
    });
    await this.invalidateMemory(tx, botId, "user", true);
    return true;
  }

  /** The caller holds the bot lifecycle, shared profile and private namespace locks. */
  private async applyMemoryPlan(
    tx: Tx,
    botId: string,
    plan: ReturnType<typeof parseMemoryPlan>,
    provenance: MemoryProvenance,
    at: Date,
    asOf = at
  ) {
    const counts = { added: 0, corrected: 0, retired: 0 };
    const privateNamespace = memoryNamespace(botId, "agent");
    const merged = new Set<MemoryScope>();
    const corrected = new Set<MemoryScope>();
    // A change the store refuses is the plan's fault, not an outage.
    const checked = async <T>(write: Promise<T>): Promise<T> => {
      try {
        return await write;
      } catch (error) {
        throw error instanceof ApiError ? new MemoryPlanRejected(error.message) : error;
      }
    };
    for (const change of plan) {
      // Destinations come only from the validated type or an id in the
      // reviewer's own bounded snapshot, never from a model-supplied scope.
      const path = change.action === "add" ? change.path : change.source.path;
      const scope: MemoryScope = path === "/me/profile" ? "user" : "agent";
      const namespace = memoryNamespace(botId, scope);
      if (change.action !== "merge") {
        // Never publish a private record as a profile fact or copy a shared
        // sentence back into a private file. Retired values stay retired even
        // when a different assistant or file is proposed as the destination.
        const content = change.fact;
        if ((scope !== "user" || change.action !== "replace") && await tx.memoryFact.findFirst({
          where: { scope: "user", path: "/me/profile", logicalId: memoryFileId(content, "/me/profile") },
          select: { id: true },
        })) continue;
        if (scope === "user" && (
          (await this.sameMemoryText(tx, privateNamespace, content, false)).length ||
          (await this.sameMemoryText(tx, privateNamespace, content, true)).length
        )) continue;
      }
      if (change.action === "add") {
        const result = await checked(this.insertMemoryFact(
          tx,
          botId,
          {
            scope,
            tier: change.tier,
            path: change.path,
            fact: change.fact,
            at,
          },
          provenance,
          { skipRetired: true }
        ));
        if (result.saved) counts.added++;
      } else if (change.action === "replace") {
        if (scope === "user") {
          if (await checked(this.correctReviewedProfile(tx, botId, change, provenance, at, asOf))) {
            counts.corrected++;
            corrected.add(scope);
          }
          continue;
        }
        const { source } = change;
        const result = await checked(this.replaceMemoryFact(
          tx,
          botId,
          {
            scope,
            tier: source.tier === "profile" ? "profile" : "log",
            path: source.path,
            id: source.id,
            fact: change.fact,
            at,
          },
          provenance
        ));
        if (result.saved) {
          counts.corrected++;
          corrected.add(scope);
        }
      } else {
        const ids = [change.source.id, change.into.id];
        if (
          (await tx.memoryFact.count({
            where: { namespace, id: { in: ids }, supersededAt: null },
          })) !== 2
        )
          throw new MemoryPlanRejected("Memory merge changed during review");
        await tx.memoryFact.update({
          where: { id: change.source.id },
          data: { supersededAt: at, supersededById: change.into.id },
        });
        merged.add(scope);
        counts.retired++;
      }
    }
    for (const scope of merged)
      if (!corrected.has(scope)) await this.invalidateMemory(tx, botId, scope, true);
    return counts;
  }

  /** Called by the worker. An injected clock lets tests cover a night without waiting. */
  async reviewMemoryDreams(now?: Date) {
    if (!this.memoryInference || !memoryDreamingEnabled()) return;
    this.dreamCursor = await reviewDreams(this.prisma, now, {
      revision: (tx, id) => this.currentMemoryRevision(tx, id),
      lock: async (tx) => { await lockSharedMemory(tx); },
      infer: (prompt, current) =>
        this.inferMemory(
          { kind: "dream", instructions: MEMORY_DREAM_SYSTEM_PROMPT, prompt },
          current
        ),
      apply: async (tx, id, plan, dreamId, at, asOf) => {
        await lockMemoryNamespace(tx, memoryNamespace(id, "agent"));
        return this.applyMemoryPlan(tx, id, plan, { source: "dream", turnId: dreamId }, at, asOf);
      },
    }, this.dreamCursor);
  }

  private async runMemoryExtraction(
    botId: string,
    input: { exchange: MemoryExchange; earlier: readonly HeldMemoryExchange[]; occurredAt: number; timeZone: string; runId?: string; ownerId: string; signal: AbortSignal; reviewRevision?: number; requirePendingRun?: boolean;
      confirmSource?: ConfirmMemorySource;
      /** Set when the provider failed rather than answered, so the caller can bound its retries. */
      provider: { failed: boolean } }
  ): Promise<boolean> {
    const observed = await this.currentMemoryRevision(this.prisma, botId);
    if (observed === null || (input.reviewRevision !== undefined && observed !== input.reviewRevision)) return true;
    // The worker verifies the typed message lineage. Require the same durable
    // receipt at selection and publication. A group turn or an ad-hoc caller
    // without a verified direct exchange cannot reach the shared profile.
    const direct = async (db: Pick<Tx, "run">) =>
      !!input.requirePendingRun && !!input.runId && !!(await db.run.count({
        where: {
          ...directMemoryRunFilter, id: input.runId, botId, status: "completed",
          memoryReviewPending: true, memoryLearningSuppressed: false,
          channel: { kind: "bot_dm", archivedAt: null, members: { some: { botId } } },
        },
      }));
    const allowUserProfile = await direct(this.prisma);
    if (input.requirePendingRun && !allowUserProfile && isProfileIntroduction(input.exchange.user)) return true;
    const records = await this.prisma.memoryFact.findMany({
      where: { OR: [
        { namespace: memoryNamespace(botId, "agent") },
        ...(allowUserProfile ? [{ namespace: { startsWith: "user:agent:" }, scope: "user" as const, path: "/me/profile" }] : []),
      ], supersededAt: null },
      orderBy: { sourceOrdinal: "asc" },
      select: { id: true, path: true, fact: true, tier: true, createdAt: true, importance: true, writtenByBotId: true },
    });
    // Do not carry a pre-correction exchange into a later inference after an outage.
    const earlier = input.earlier.filter(held =>
      !held.applied && (held.memoryRevision === undefined || held.memoryRevision === observed) &&
      !excludeReviewEvidence(held.user, held.agent)
    );
    const selected = gatherExtractionMemories(
      records.map((fact) => ({ ...fact, content: fact.fact })),
      [...earlier, input.exchange].map((held) => `${held.user}\n${held.agent}`).join("\n")
    );
    const chosen = new Set(selected);
    const shown = records.filter(row => chosen.has(row.fact)).slice(-140).map(row => ({
      ...row, peer: row.path === "/me/profile" && row.writtenByBotId !== botId,
    }));
    const current = async () =>
      (await this.ownsMemoryReview(this.prisma, botId, input.ownerId)) &&
      (await this.currentMemoryRevision(this.prisma, botId)) === observed &&
      (!input.confirmSource || await input.confirmSource(this.prisma));
    const response = await this.inferMemory({
      kind: "extraction",
      signal: input.signal,
      instructions: memoryExtractionPrompt(allowUserProfile),
      prompt: buildExtractionUserPrompt(
        input.exchange.user,
        input.exchange.agent,
        shown.length ? [reviewRecords(shown)] : [],
        earlier,
        renderTurnMemoryDate(new Date(input.occurredAt), input.timeZone)
      ),
    }, current, undefined, () => { input.provider.failed = true; });
    input.signal.throwIfAborted();
    if (!response) return true;
    // The only accepted replies are NONE or one JSON array. Anything else,
    // including a tagged line such as "note: nothing to save", is refused whole.
    const plan = parseMemoryPlan(response, shown, {
      asOf: new Date(input.occurredAt), allowUserProfile,
      ownerEvidence: [...earlier.map(exchange => exchange.user), input.exchange.user],
    });
    if (!plan.length) return true;
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      if (!await this.ownsMemoryReview(tx, botId, input.ownerId)) return false;
      await lockSharedMemory(tx);
      await lockMemoryNamespace(tx, memoryNamespace(botId, "agent"));
      input.signal.throwIfAborted();
      if (allowUserProfile && !await direct(tx)) return true;
      if (input.requirePendingRun && !await tx.run.count({ where: { id: input.runId, botId, status: "completed", memoryReviewPending: true,
        inboxEvents: { some: { status: "completed" } } } })) return true;
      const bot = await tx.bot.findUnique({ where: { id: botId }, select: { status: true, memoryRevision: true } });
      // Addition-only output can be stale too: it may have been generated before
      // the fact existed and then restore a value a newer correction retired.
      // Discard the entire inference result after any intervening correction.
      const shared = await tx.memoryRevision.findUnique({ where: { scope: "user" } });
      if (!bot || bot.status !== "active" || bot.memoryRevision + (shared?.revision ?? 0) !== observed) return true;
      if (input.confirmSource && !await input.confirmSource(tx)) return true;
      await this.applyMemoryPlan(tx, botId, plan, { source: "extract", turnId: input.runId }, new Date(input.occurredAt));
      // Later completed turns must advance past this ordered learner's own
      // corrections, while preserving any older fence invalidated by a tool.
      const updatedBot = await tx.bot.findUniqueOrThrow({
        where: { id: botId }, select: { memoryRevision: true, pendingMemoryExchanges: true },
      });
      // An addition need not advance the revision. If the worker dies before
      // acknowledgement, a second model answer could add a contradictory fact.
      // Commit the receipt with the changes, under the same lease and bot lock.
      const held = parseHeldMemoryExchanges(updatedBot.pendingMemoryExchanges);
      for (const exchange of held) exchange.applied = true;
      await tx.bot.update({ where: { id: botId }, data: { pendingMemoryExchanges: asInputJson(held) } });
      // Keep the checked shared component fixed: a peer can correct shared
      // memory concurrently, and its invalidation must not be rebased away.
      input.signal.throwIfAborted();
      const resultingRevision = updatedBot.memoryRevision + (shared?.revision ?? 0);
      if (resultingRevision !== observed) {
        // Exchanges already queued for the overnight review were read at the same
        // revision. They advance too: only a change by the owner or a tool, which
        // does not pass through here, invalidates queued evidence.
        await tx.run.updateMany({ where: { botId, memoryReviewRevision: observed, OR: [{ memoryReviewPending: true }, { memoryDreamPending: true }] },
          data: { memoryReviewRevision: resultingRevision } });
      }
      input.signal.throwIfAborted();
      return true;
    });
  }

  // Lifecycle locks serialize claims with archival and extraction. Database time
  // prevents clock skew or a paused worker from extending an expired lease.
  private async ownsMemoryReview(tx: Tx, botId: string, ownerId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ botId: string }>>`
      SELECT "botId" FROM "MemoryReviewLease"
      WHERE "botId" = ${botId}::uuid AND "ownerId" = ${ownerId}::uuid
        AND "expiresAt" > clock_timestamp() FOR UPDATE`;
    return rows.length > 0;
  }

  private async claimMemoryReview(botId: string, ownerId: string, runId?: string, requirePendingRun = false): Promise<"claimed" | "busy" | "complete"> {
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      if (!await tx.bot.count({ where: { id: botId, status: "active" } })) return "complete";
      // A worker may have read a pending Run before another owner acknowledged
      // it. Recheck under the same lifecycle lock used by atomic acknowledgement.
      if (runId && UUID_FOLDER.test(runId)) {
        const run = await tx.run.findFirst({ where: { id: runId, botId }, select: { memoryReviewPending: true, status: true,
          inboxEvents: { where: { status: "completed" }, take: 1, select: { id: true } } } });
        if (requirePendingRun && (!run || run.status !== "completed" || !run.inboxEvents.length)) return "complete";
        if (run && !run.memoryReviewPending) return "complete";
        if (run) {
          const oldest = await tx.run.findFirst({
            where: { botId, memoryReviewPending: true, status: "completed", inboxEvents: { some: { status: "completed" } } },
            orderBy: [{ completedAt: "asc" }, { id: "asc" }], select: { id: true },
          });
          if (oldest && oldest.id !== runId) return "busy";
        }
      }
      const rows = await tx.$queryRaw<Array<{ botId: string }>>`
        INSERT INTO "MemoryReviewLease" ("botId", "ownerId", "expiresAt")
        VALUES (${botId}::uuid, ${ownerId}::uuid, clock_timestamp() + INTERVAL '30 seconds')
        ON CONFLICT ("botId") DO UPDATE SET "ownerId" = EXCLUDED."ownerId", "expiresAt" = EXCLUDED."expiresAt"
        WHERE "MemoryReviewLease"."expiresAt" <= clock_timestamp() RETURNING "botId"`;
      return rows.length > 0 ? "claimed" : "busy";
    });
  }

  /** Persist the exchange before inference; only its durable lease owner may claim the backlog. */
  private async holdMemoryExchange(
    botId: string, ownerId: string, exchange: HeldMemoryExchange, claimed: string[], requirePendingRun: boolean
  ): Promise<{ earlier: HeldMemoryExchange[]; latest: HeldMemoryExchange } | null> {
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      if (!await this.ownsMemoryReview(tx, botId, ownerId)) return null;
      const bot = await tx.bot.findUniqueOrThrow({ where: { id: botId }, select: { pendingMemoryExchanges: true } });
      let held = parseHeldMemoryExchanges(bot.pendingMemoryExchanges);
      if (requirePendingRun) {
        // Worker receipts are durable, ordered and independently retryable.
        // Never attach a different wake's held text to this turn: that wake
        // may have been cancelled, suppressed, or had its inbox removed.
        const live = await tx.run.findFirst({
          where: { id: exchange.id, botId, status: "completed", memoryReviewPending: true,
            memoryLearningSuppressed: false, inboxEvents: { some: { status: "completed" } } },
          select: { id: true },
        });
        if (!live) return null;
        held = held.filter(entry => entry.id === exchange.id);
      }
      const previous = held.find(entry => entry.id === exchange.id);
      const run = UUID_FOLDER.test(exchange.id)
        ? await tx.run.findFirst({ where: { id: exchange.id, botId }, select: { memoryReviewRevision: true } }) : null;
      const revision = await this.currentMemoryRevision(tx, botId);
      const current = holdMemoryExchange({ ...exchange,
        applied: previous?.applied,
        rejectedReplies: previous?.rejectedReplies,
        providerFailures: previous?.providerFailures,
        occurredAt: previous?.occurredAt ?? exchange.occurredAt,
        memoryRevision: previous?.memoryRevision ?? run?.memoryReviewRevision ?? revision ?? 0,
      });
      // Failed/abandoned reviews retain their original correction fence. Never
      // rebase an old user exchange onto a correction committed during an outage.
      // Legacy entries without dates precede dated ones.
      const ordered = [...held.filter(entry => entry.id !== exchange.id), current]
        .sort((a, b) => (a.occurredAt ?? 0) - (b.occurredAt ?? 0)).slice(-MAX_HELD_MEMORY_EXCHANGES);
      const latest = ordered.at(-1)!;
      const earlier = ordered.slice(0, -1);
      claimed.push(...ordered.map(entry => entry.id));
      await tx.bot.update({ where: { id: botId }, data: { pendingMemoryExchanges: asInputJson(ordered) } });
      return { earlier, latest };
    });
  }

  /** A source can disappear between recovery attempts. Remove any copy held for
   * retry as well as the pending receipt, without releasing another review's lease. */
  async discardMemoryReview(botId: string, runId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const cleared = await tx.run.updateMany({
        where: { id: runId, botId, memoryReviewPending: true },
        data: { memoryReviewPending: false, memoryDreamPending: false },
      });
      if (!cleared.count) return;
      const bot = await tx.bot.findUniqueOrThrow({ where: { id: botId }, select: { pendingMemoryExchanges: true } });
      const held = parseHeldMemoryExchanges(bot.pendingMemoryExchanges);
      if (held.some((entry) => entry.id === runId))
        await tx.bot.update({
          where: { id: botId },
          data: { pendingMemoryExchanges: asInputJson(held.filter((entry) => entry.id !== runId)) },
        });
    });
  }

  /** Acknowledge a successful or exhausted review. A retryable failure keeps
   * the exchange and its counts in the same transaction under the current lease. */
  private async settleMemoryExchanges(
    botId: string,
    ownerId: string,
    ids: readonly string[],
    confirmSource?: ConfirmMemorySource,
    failure?: { runId: string; kind: "rejected" | "provider" }
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      if (!(await this.ownsMemoryReview(tx, botId, ownerId))) return false;
      const bot = await tx.bot.findUnique({
        where: { id: botId },
        select: { pendingMemoryExchanges: true },
      });
      if (!bot) return false;
      const held = parseHeldMemoryExchanges(bot.pendingMemoryExchanges);
      if (failure) {
        const exchange = held.find(entry => entry.id === failure.runId);
        if (!exchange || !ids.includes(failure.runId)) return false;
        // Provider failures must be consecutive. A malformed reply counts as
        // an answer and resets that streak, even if another worker takes over.
        if (failure.kind === "rejected") {
          delete exchange.providerFailures;
          exchange.rejectedReplies = (exchange.rejectedReplies ?? 0) + 1;
        } else {
          exchange.providerFailures = (exchange.providerFailures ?? 0) + 1;
        }
        if ((exchange.rejectedReplies ?? 0) < MEMORY_REVIEW_REJECT_LIMIT &&
            (exchange.providerFailures ?? 0) < MEMORY_REVIEW_PROVIDER_FAILURE_LIMIT) {
          await tx.bot.update({
            where: { id: botId },
            data: { pendingMemoryExchanges: asInputJson(held) },
          });
          return false;
        }
      }
      const remaining = held.filter(entry => !ids.includes(entry.id));
      await tx.bot.update({
        where: { id: botId },
        data: { pendingMemoryExchanges: asInputJson(remaining) },
      });
      const pending = {
        botId,
        id: { in: ids.filter((id) => UUID_FOLDER.test(id)) },
        memoryReviewPending: true,
      };
      if (memoryDreamingEnabled() && (!confirmSource || await confirmSource(tx))) {
        // Keep a reference only. Re-read authorized visible messages when due.
        await tx.run.updateMany({
          where: {
            ...pending,
            status: "completed",
            ...directMemoryRunFilter,
            channel: { kind: "bot_dm", members: { some: { botId } } },
            memoryReviewRevision: { not: null },
          },
          data: { memoryDreamPending: true },
        });
      }
      await tx.run.updateMany({ where: pending, data: { memoryReviewPending: false } });
      await tx.memoryReviewLease.deleteMany({ where: { botId, ownerId } });
      return true;
    });
  }

  /**
   * When background recovery may next retry this bot's held memory review. A new
   * turn still reviews at once; only the periodic scan waits, so a model outage is
   * not retried every few seconds for every bot.
   */
  memoryReviewRetryAt(botId: string): number {
    return this.memoryReviewBackoff.get(canonicalMemoryBotId(botId))?.retryAt ?? 0;
  }

  /** A new turn is a fresh reason to try: held reviews may run again right away. */
  retryMemoryReviewsNow(botId: string): void {
    this.memoryReviewBackoff.delete(canonicalMemoryBotId(botId));
  }

  /** After a failed review the periodic scan waits before it tries this bot again; each failure doubles the wait. */
  private delayMemoryReviewRetry(botId: string): void {
    const failures = (this.memoryReviewBackoff.get(botId)?.failures ?? 0) + 1;
    this.memoryReviewBackoff.set(botId, {
      failures,
      retryAt: Date.now() + Math.min(MEMORY_REVIEW_RETRY_MAX_MS, MEMORY_REVIEW_RETRY_BASE_MS * 2 ** (failures - 1)),
    });
  }

  /** True acknowledges review or a skip. False keeps the receipt pending for retry. */
  async recordTurnMemory(
    botId: string,
    input: { user: string; assistant: string; hidden?: boolean; occurredAt?: number; runId?: string; timeZone?: string; requirePendingRun?: boolean; confirmSource?: ConfirmMemorySource }
  ): Promise<boolean> {
    botId = canonicalMemoryBotId(botId);
    if (!this.memoryInference || input.hidden || !input.user.trim() || !isMemorableExchange(input.user) || excludeReviewEvidence(input.user, input.assistant)) {
      if (input.requirePendingRun && input.runId) await this.discardMemoryReview(botId, input.runId);
      return true;
    }
    const bot = await this.prisma.bot.findUnique({ where: { id: botId }, select: { status: true } });
    if (!bot || bot.status !== "active") return true;
    const ownerId = randomUUID();
    const claim = await this.claimMemoryReview(botId, ownerId, input.runId, input.requirePendingRun);
    if (claim !== "claimed") return claim === "complete";
    const abort = new AbortController();
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (heartbeat) return;
      heartbeat = (async () => {
        try {
          const count = await this.prisma.$executeRaw`
            UPDATE "MemoryReviewLease" SET "expiresAt" = clock_timestamp() + INTERVAL '30 seconds'
            WHERE "botId" = ${botId}::uuid AND "ownerId" = ${ownerId}::uuid AND "expiresAt" > clock_timestamp()`;
          if (!count) abort.abort(new Error("Memory review lease lost"));
        } catch (error) { abort.abort(error); }
      })().finally(() => { heartbeat = undefined; });
    }, 5_000);
    const claimed: string[] = [];
    const provider = { failed: false };
    try {
      const exchange = { id: input.runId ?? randomUUID(), user: input.user, agent: input.assistant, occurredAt: input.occurredAt ?? Date.now() };
      const held = await this.holdMemoryExchange(botId, ownerId, exchange, claimed, !!input.requirePendingRun);
      if (held === null) return false;
      const reviewed = held.latest.applied || await this.runMemoryExtraction(botId, {
        exchange: held.latest, earlier: held.earlier, ownerId, signal: abort.signal, provider,
        reviewRevision: held.latest.memoryRevision, requirePendingRun: input.requirePendingRun, confirmSource: input.confirmSource,
        occurredAt: held.latest.occurredAt ?? exchange.occurredAt,
        timeZone: input.timeZone ?? (await readUserTimeZone(this.prisma)), runId: held.latest.id === exchange.id ? input.runId : held.latest.id,
      });
      clearInterval(timer);
      await heartbeat;
      if (!reviewed || abort.signal.aborted) return false;
      const released = await this.settleMemoryExchanges(botId, ownerId, claimed, input.confirmSource);
      if (released) this.memoryReviewBackoff.delete(botId);
      return released;
    } catch (error) {
      const rejected = error instanceof MemoryPlanRejected;
      if (input.runId && (rejected || provider.failed)) {
        try {
          const released = await this.settleMemoryExchanges(botId, ownerId, claimed, input.confirmSource, {
            runId: input.runId,
            kind: rejected ? "rejected" : "provider",
          });
          if (released) {
            // A later dream can still recover the exchange. An outage may
            // also affect the next turn, so preserve its retry delay.
            if (rejected) {
              console.warn(`memory review for ${botId} dropped after ${MEMORY_REVIEW_REJECT_LIMIT} unusable replies`);
              this.memoryReviewBackoff.delete(botId);
            } else {
              console.warn(`memory review for ${botId} dropped after ${MEMORY_REVIEW_PROVIDER_FAILURE_LIMIT} failed provider tries`);
              this.delayMemoryReviewRetry(botId);
            }
            return true;
          }
        } catch {
          console.warn(`memory review settlement failed for ${botId}`);
        }
      }
      // Inference and storage errors can echo the user's text or the entire prompt.
      const reason = error instanceof MemoryPlanRejected ? "unusable reply"
        : provider.failed ? "provider failure" : "review interrupted";
      console.warn(`memory extraction for ${botId}: ${reason}`);
      this.delayMemoryReviewRetry(botId);
      return false;
    } finally {
      clearInterval(timer);
      await heartbeat;
      try {
        await this.prisma.memoryReviewLease.deleteMany({ where: { botId, ownerId } });
      } catch {
        // A lost database connection must not replace the retry result with a
        // cleanup rejection. The owner-qualified lease expires without renewal.
        console.warn(`memory review lease cleanup failed for ${botId}`);
      }
    }
  }

  async materializeAttachments(
    botId: string,
    messageId: string,
    attachments: readonly AssetRef[]
  ): Promise<string[]> {
    void messageId;
    if (attachments.length === 0) return [];
    if (
      (await this.prisma.bot.count({
        where: { id: botId, status: { in: ["active", "provisioning"] } },
      })) === 0
    ) {
      return [];
    }
    const directory = join(this.botDirectory(botId), "attachments");
    const stagingDirectory = join(this.root, ".attachment-staging");
    await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
    const staged: Array<{ assetId: string; temporary: string; path: string }> = [];
    try {
      for (const attachment of attachments) {
        if (!/^[a-f0-9]{64}$/.test(attachment.assetId)) continue;
        if (
          !Number.isSafeInteger(attachment.byteSize) ||
          attachment.byteSize < 0 ||
          attachment.byteSize > MAX_MATERIALIZED_ATTACHMENT_BYTES
        ) {
          continue;
        }
        const source = join(this.assetRoot, `${attachment.assetId}.blob`);
        try {
          const file = await stat(source);
          if (!file.isFile() || file.size !== attachment.byteSize) continue;
        } catch {
          continue;
        }
        const temporary = join(stagingDirectory, `.attachment-part-${randomUUID()}`);
        if (
          !(await stageAttachmentCopy({
            source,
            temporary,
            expectedAssetId: attachment.assetId,
            expectedByteSize: attachment.byteSize,
          }))
        ) {
          continue;
        }
        staged.push({
          assetId: attachment.assetId,
          temporary,
          path: join(directory, attachmentStorageName(attachment)),
        });
      }
      if (staged.length === 0) return [];
      const paths = await this.withFileMutation(botId, `attachments:${botId}`, async (tx) => {
        if (
          (await tx.bot.count({
            where: { id: botId, status: { in: ["active", "provisioning"] } },
          })) === 0
        ) {
          return [];
        }
        await mkdir(directory, { recursive: true, mode: 0o755 });
        const paths: string[] = [];
        for (const entry of staged) {
          await rename(entry.temporary, entry.path);
          paths.push(entry.path);
        }
        const directoryHandle = await open(directory, "r");
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
        return paths;
      });
      for (const entry of staged) {
        if (paths.includes(entry.path)) this.rememberAgentAttachmentPath(entry.assetId, entry.path);
      }
      return paths;
    } finally {
      await Promise.all(
        staged.map(({ temporary }) => rm(temporary, { force: true }).catch(() => undefined))
      );
    }
  }

  async agentAttachmentPath(assetId: string): Promise<string | null> {
    if (!/^[a-f0-9]{64}$/.test(assetId)) return null;
    const cached = this.agentAttachmentPaths.get(assetId);
    if (cached) {
      const canonical = await this.validAgentAttachmentPath(cached);
      if (canonical) {
        this.rememberAgentAttachmentPath(assetId, cached);
        return canonical;
      }
      this.agentAttachmentPaths.delete(assetId);
    }
    const activeLookup = this.agentAttachmentPathLookups.get(assetId);
    if (activeLookup) return activeLookup;
    const lookup = this.findAgentAttachmentPath(assetId);
    this.agentAttachmentPathLookups.set(assetId, lookup);
    try {
      return await lookup;
    } finally {
      if (this.agentAttachmentPathLookups.get(assetId) === lookup) {
        this.agentAttachmentPathLookups.delete(assetId);
      }
    }
  }

  private async findAgentAttachmentPath(assetId: string): Promise<string | null> {
    const agentsRoot = join(this.root, "agents");
    for (const agentId of await listDirectories(agentsRoot)) {
      const attachments = join(agentsRoot, agentId, "attachments");
      const match = (await readdir(attachments).catch(() => []))
        .filter((name) => name.startsWith(`${assetId}.`))
        .sort()[0];
      if (!match) continue;
      const candidate = join(attachments, match);
      const canonical = await this.validAgentAttachmentPath(candidate);
      if (canonical) {
        this.rememberAgentAttachmentPath(assetId, candidate);
        return canonical;
      }
    }
    return null;
  }

  private async validAgentAttachmentPath(candidate: string): Promise<string | null> {
    const canonical = await realpath(candidate).catch(() => null);
    if (!canonical) return null;
    const attachments = dirname(candidate);
    const canonicalRoot = await realpath(attachments).catch(() => attachments);
    return this.isInside(canonical, canonicalRoot) ? canonical : null;
  }

  private rememberAgentAttachmentPath(assetId: string, candidate: string): void {
    this.agentAttachmentPaths.delete(assetId);
    this.agentAttachmentPaths.set(assetId, candidate);
    while (this.agentAttachmentPaths.size > MAX_AGENT_ATTACHMENT_PATH_CACHE_ENTRIES) {
      const oldest = this.agentAttachmentPaths.keys().next().value;
      if (oldest === undefined) break;
      this.agentAttachmentPaths.delete(oldest);
    }
  }

  private async directoryExists(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private isInside(path: string, root: string): boolean {
    const difference = relative(resolve(root), resolve(path));
    return difference === "" || (difference !== ".." && !difference.startsWith(`..${sep}`));
  }
}
