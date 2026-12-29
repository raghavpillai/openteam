import type { PluginAccountDetailsView } from "@openteam/contracts";
import type { Prisma } from "@openteam/db";
import { fieldsForConnector, type PluginConnectorDefinition, type PluginDefinition } from "@openteam/plugin-sdk";
import { type JsonObject, jsonObject, runtimeEndpoint, toolSnapshot } from "./values";

type AccountConnection = {
  connectorKey: string;
  authType: string;
  transport: string;
  endpoint: string | null;
  configuration: Prisma.JsonValue;
  status: string;
  toolSnapshot: Prisma.JsonValue;
  accountIdentity: string | null;
};

function emailAddress(value: unknown): string | undefined {
  const email = displayName(value, 254);
  return email && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? email : undefined;
}

function displayName(value: unknown, limit = 120): string | undefined {
  if (typeof value !== "string" || value.length > limit ||
    /[\p{Cc}\p{Cf}]/u.test(value) || value.includes("[redacted]")) return;
  return value.trim() || undefined;
}

function maskedPhone(value: unknown): string | undefined {
  if (typeof value === "string" && /^\+?[1-9]\d{6,14}$/.test(value)) {
    return `•••• ${value.slice(-4)}`;
  }
}

type AccountIdentityCheck = {
  connectorKey: string;
  transport: PluginConnectorDefinition["transport"];
  auth: PluginConnectorDefinition["auth"];
  name: string;
  args?: Record<string, string>;
  destination?: boolean;
  deviceStatus?: boolean;
  identity: (profile: JsonObject) => string | undefined;
};

const googleIdentity = (profile: JsonObject) =>
  emailAddress(profile.emailAddress) ?? displayName(profile.displayName);

// Explicit provider operations. Several providers offer other read tools named
// get_user or get_profile that identify an arbitrary user or a document owner.
const identityChecks = new Map<string, AccountIdentityCheck>([
  ["github", {
    connectorKey: "github", transport: "http", auth: "token", name: "get_me",
    identity: ({ login }) => typeof login === "string" && /^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i.test(login)
      ? `@${login}` : undefined,
  }],
  ["x", {
    connectorKey: "x", transport: "http", auth: "oauth", name: "get_users_me",
    identity: ({ data }) => {
      const { username } = jsonObject(data);
      return typeof username === "string" && /^[a-z0-9_]{1,15}$/i.test(username) ? `@${username}` : undefined;
    },
  }],
  ["gmail", {
    connectorKey: "gmail", transport: "stdio", auth: "oauth", name: "get_profile", identity: googleIdentity,
  }],
  ["google-calendar", {
    connectorKey: "calendar", transport: "stdio", auth: "oauth", name: "get_profile", identity: googleIdentity,
  }],
  ["google-drive", {
    connectorKey: "drive", transport: "stdio", auth: "oauth", name: "get_profile", identity: googleIdentity,
  }],
  ["linear", {
    connectorKey: "linear", transport: "http", auth: "oauth", name: "get_user", args: { query: "me" },
    identity: ({ email, name }) => emailAddress(email) ?? displayName(name),
  }],
  ["granola", {
    connectorKey: "granola", transport: "http", auth: "oauth", name: "get_account_info",
    identity: (profile) => emailAddress(profile.email) ?? emailAddress(jsonObject(profile.account).email),
  }],
  ["notion", {
    connectorKey: "notion", transport: "http", auth: "oauth", name: "notion-get-users",
    args: { user_id: "self" }, destination: true,
    identity: (profile) => {
      const user = Array.isArray(profile.results) && profile.results.length === 1
        ? jsonObject(profile.results[0]) : profile;
      return displayName(jsonObject(user.bot).workspace_name ?? user.workspace_name);
    },
  }],
  ["t3-code", {
    connectorKey: "t3-code", transport: "http", auth: "oauth", name: "t3_environment_read", destination: true,
    identity: ({ environmentId, label }) => typeof environmentId === "string" && environmentId
      ? displayName(label) : undefined,
  }],
  ["signal", {
    connectorKey: "signal", transport: "stdio", auth: "none", name: "signal_status", deviceStatus: true,
    identity: (profile) => profile.linked === true ? maskedPhone(jsonObject(profile.account).number) : undefined,
  }],
  ["whatsapp", {
    connectorKey: "whatsapp", transport: "stdio", auth: "none", name: "connection_status",
    identity: ({ authenticated, linked_jid: jid }) =>
      authenticated === true && typeof jid === "string"
        ? maskedPhone(jid.match(/^([1-9]\d{6,14})(?::\d+)?@s\.whatsapp\.net$/)?.[1])
        : undefined,
  }],
]);

export function accountIdentityCheck(pluginKey: string, connection: AccountConnection, plugin?: PluginDefinition) {
  const check = identityChecks.get(pluginKey);
  if (!check || check.connectorKey !== connection.connectorKey ||
    check.transport !== connection.transport || check.auth !== connection.authType) return;
  if (check.deviceStatus) {
    const connector = plugin?.connections.find(candidate => candidate.key === connection.connectorKey);
    if (connector?.deviceLink?.statusTool === check.name) return { ...check, inputSchema: undefined };
    return;
  }
  const tool = toolSnapshot(connection.toolSnapshot).find(tool => tool.name === check.name && tool.risk === "read");
  if (tool) return { ...check, inputSchema: tool.inputSchema };
}

export function readAccountIdentity(pluginKey: string, response: unknown): string | undefined {
  const check = identityChecks.get(pluginKey);
  const result = jsonObject(response);
  if (!check || result.isError === true) return;
  let profile = jsonObject(result.structuredContent);
  if (Object.keys(profile).length === 0 && Array.isArray(result.content)) {
    const content = result.content.filter(item => jsonObject(item).type === "text");
    if (content.length !== 1) return;
    const value = jsonObject(content[0]).text;
    if (typeof value !== "string") return;
    try {
      profile = jsonObject(JSON.parse(value));
    } catch {
      return;
    }
  }
  return check.identity(profile);
}

export function accountDetails(
  pluginKey: string,
  connection: AccountConnection,
  plugin?: PluginDefinition
): PluginAccountDetailsView {
  const connector = plugin?.connections.find(candidate => candidate.key === connection.connectorKey);
  const method = connector?.deviceLink ? "QR code linking"
    : connection.authType === "oauth" ? "Browser sign-in"
    : connection.authType === "token" ? "Access token"
    : pluginKey === "email" ? "Mailbox sign-in"
    : pluginKey === "google-maps" ? "API key"
    : pluginKey === "slack-stealth" ? "Slack browser session"
    : pluginKey === "openstreetmap" ? "No sign-in required"
    : plugin && fieldsForConnector(plugin, connection.connectorKey).some(field => field.secret)
      ? "Connector credentials"
      : connection.transport === "stdio" ? "Local connector" : "Remote server";

  const values = jsonObject(jsonObject(connection.configuration).values);
  let configuredTarget: string | undefined;
  if (pluginKey === "email") {
    configuredTarget = emailAddress(values.EMAIL_ADDRESS);
  } else if (pluginKey === "t3-code" || pluginKey.startsWith("custom-mcp-")) {
    const endpoint = runtimeEndpoint({
      endpoint: connection.endpoint,
      connectorKey: connection.connectorKey,
      configuration: connection.configuration,
      installation: { manifest: plugin },
    });
    if (endpoint) {
      try {
        const url = new URL(endpoint);
        if (url.protocol === "http:" || url.protocol === "https:") configuredTarget = url.host;
      } catch {
        // New accounts can still have an unresolved endpoint placeholder.
      }
    }
  }

  const check = connection.status === "ready" ? accountIdentityCheck(pluginKey, connection, plugin) : undefined;
  const identity = check ? connection.accountIdentity ?? undefined : undefined;
  return {
    method,
    configuredTarget,
    verifiedIdentity: check?.destination ? undefined : identity,
    ...(check?.destination && identity ? { verifiedDestination: identity } : {}),
    ...(check ? { canCheck: true } : {}),
  };
}
