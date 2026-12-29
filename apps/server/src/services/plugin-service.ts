import {
  clearDeviceLinkState,
  deviceLinkChallenge,
  deviceLinkTransition,
  deviceLinkDefinition,
  deviceLinkResult,
  publicDeviceLink,
} from "./plugin/device-link";
import { createHash } from "node:crypto";
import { equalOAuthState, validateDesktopCallback, parseManualCallback, oauthCallbackMode, MANUAL_OAUTH_REDIRECT, type PluginOAuthDesktopContext } from "../plugins/oauth-callback";
import type { PluginOAuthCallbackInput } from "@openteam/contracts/plugin-management";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { normalizeAccountLabel, pluginToolArguments } from "./plugin/tool-arguments";
import { connectionNamespaces } from "@openteam/plugin-sdk";
import type { ConfigurePluginConnectionInput, PluginTestInput, RunOrigin } from "@openteam/contracts";
import { ApiError, routineEmailAddress, type RoutineEmailMailbox } from "@openteam/contracts";
import { Prisma, type PrismaClient } from "@openteam/db";
import { WITHOUT_PLUGIN_PACKAGE, withPluginManifest, withPluginManifests, type AgentDataStore } from "@openteam/messaging";
import { Effect, Either } from "effect";
import { McpHttpClientManager } from "../plugins/mcp-client-manager";
import { OAuthReauthorizationRequiredError } from "../plugins/packaged-oauth";
import { OpenTeamMarketplaceSource } from "../plugins/openteam-marketplace";
import { PluginManagement } from "./plugin/management";
import { PluginConfiguration } from "./plugin/configuration";
import { accountIdentityCheck, readAccountIdentity } from "./plugin/account-details";
import {
  assertComputerMcpRuntime,
  fieldsForConnector,
  validateValues,
  type ConfigValue,
  type PluginDefinition,
  type PluginToolDefinition,
} from "@openteam/plugin-sdk";
import { PluginConnectors } from "./plugin/connectors";
import { emailPluginKeys, type PollableConnection } from "./plugin/events";
import { PluginInstallations } from "./plugin/installations";
import { PluginInvocations } from "./plugin/invocations";
import { PluginQueries } from "./plugin/queries";
import { PluginTransport } from "./plugin/transport";
import {
  connectionConfigured,
  runtimeConfiguration,
  runtimeEndpoint,
  redactConnectionSecrets,
  canonicalJson,
  hasPlaceholder,
  definitionFromManifest,
  jsonObject,
  oauthRedirectUrl,
  redact,
  stringArray,
  stringRecord,
  toolSnapshot,
  validAlias,
  validateJsonSchema,
} from "./plugin/values";
import { appendEvent, forwardServiceMethod, serviceEffect, toJson } from "./service-utils";
import { ConnectorFileTransfers } from "./plugin/file-transfers";
import { parseAuthMode } from "../auth-mode";

// Health checks before stopped processes resumed on use wrote this for every
// connection whose process was missing after a restart.
const STOPPED_RUNTIME_MESSAGE = "Local runtime unavailable: MCP process is not connected. Reconnect to try again.";
const COMPUTER_UNREACHABLE_MESSAGE = "Local runtime unavailable: The computer is not reachable. This reconnects when it is back.";
/** A bot that misses a tool may list a remote account again after this long. */
const REMOTE_TOOL_REFRESH_INTERVAL_MS = 60_000;
/** The background check lists each ready remote account at most this often. */
const REMOTE_TOOL_BACKGROUND_INTERVAL_MS = 5 * 60_000;
const REMOTE_TOOL_REFRESH_TIMEOUT_MS = 10_000;

const runAuthentication = async <A>(effect: Effect.Effect<A, Error>): Promise<A> => {
  const result = await Effect.runPromise(Effect.either(effect));
  if (Either.isLeft(result)) throw result.left;
  return result.right;
};

/** Typed user turns; wakes from revivals, agents, events, routines and channels are not the user asking. */
const USER_STARTED_RUN_ORIGINS: ReadonlySet<RunOrigin> = new Set(["user"]);

const describeInstallNotUserTurn = (displayName: string, origin?: RunOrigin) =>
  origin === "group"
    // Adapted: a user can start a room turn, so the reference's "did not start this turn" would be false there.
    ? `Nothing was installed: this is a group-room turn, and installing adds ${displayName} to your user's account, which happens only when they ask for it in their own 1:1 chat with you. If your user wants ${displayName}, ask them to continue in your 1:1 chat (pass "to":"dm" on SendToUser to reach it) or to add it themselves in OpenTeam.`
    : `Nothing was installed: the user did not start this turn, and installing adds ${displayName} to their account. Only install when the user asks for it in their own chat with you, never on a turn a routine, another agent, or a Slack or Teams message started. Tell the user this needs ${displayName}, which they can add themselves in OpenTeam.`;

export class PluginService {
  readonly fileTransfers: ConnectorFileTransfers;
  private readonly invocations: PluginInvocations;

  private readonly connectors: PluginConnectors;

  readonly configuration: PluginConfiguration;
  readonly management: PluginManagement;

  private readonly installations: PluginInstallations;

  private readonly transport: PluginTransport;

  private readonly queries: PluginQueries;

  private readonly http = new McpHttpClientManager();
  private healthTimer?: ReturnType<typeof setInterval>;
  private healthCheckRunning = false;

  private readonly marketplace = new OpenTeamMarketplaceSource();
  private readonly publicUrl =
    process.env.OPENTEAM_PUBLIC_URL ?? `http://127.0.0.1:${process.env.OPENTEAM_PORT ?? "8787"}`;
  private readonly authMode = parseAuthMode(process.env.OPENTEAM_AUTH_MODE);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly computerFetch?: (path: string, init?: RequestInit) => Promise<Response>,
    private readonly agentData?: Pick<
      AgentDataStore,
      "syncPluginSkillCache" | "writeConnectorSecret"
    >
  ) {
    this.management = new PluginManagement(
      prisma,
      () => this.marketplace.plugins(),
      (key) => this.marketplace.plugin(key),
      (key) => Effect.runPromise(this.install(key)),
      () => this.syncFileCaches(),
      (id, transport) => this.stopRuntime(id, transport)
    );
    this.queries = new PluginQueries(
      prisma,
      () => this.catalog(),
      (key) => this.definition(key),
      this.publicUrl
    );

    this.transport = new PluginTransport(prisma, this.http, this.publicUrl, computerFetch);
    this.fileTransfers = new ConnectorFileTransfers(prisma, connection => this.transport.fileAccessToken(connection));

    this.installations = new PluginInstallations(
      prisma,
      (key) => this.catalogPackage(key),
      () => this.syncFileCaches(),
      (id, transport) => this.stopRuntime(id, transport),
      (id) => this.removePersistentAccount(id)
    );

    this.configuration = new PluginConfiguration(prisma, this.publicUrl, (id, transport) =>
      this.stopRuntime(id, transport)
    );
    this.http.onToolsChanged = async (id, tools, options) => {
      const connection = await this.connectionOrThrow(id);
      if (connection.status === "ready" && connection.runtimeGeneration === options.runtimeGeneration)
        await this.markReady(connection, tools, "connection.tools_changed");
    };

    this.connectors = new PluginConnectors(
      prisma,
      this.http,
      (id) => this.connect(id),
      (...args) => this.executeInvocation(...args),
      agentData,
      id => this.transport.providerAccessToken(id)
    );

    this.invocations = new PluginInvocations(prisma, (...args) => this.executeInvocation(...args));
    if (computerFetch) {
      this.healthTimer = setInterval(() => {
        void this.refreshLocalConnections();
        void this.refreshRemoteToolsInBackground();
      }, 15_000);
      this.healthTimer.unref();
    }
  }

  storeConnectorSecret = forwardServiceMethod(() => this.connectors.storeConnectorSecret);

  deliverConnectedChannel = forwardServiceMethod(() => this.connectors.deliverConnectedChannel);

  syncFileCaches = async (): Promise<void> => {
    if (!this.agentData) return;
    const installations = await this.prisma.pluginInstallation.findMany({
      where: { status: "installed" },
      orderBy: { installedAt: "asc" },
    });
    try {
      const privateSkills = await this.prisma.pluginPrivateSkill.findMany();
      await this.agentData.syncPluginSkillCache([
        ...installations.flatMap((installation) => {
          const plugin = definitionFromManifest(installation.manifest);
          if (!plugin) return [];
          return [
            {
              id: plugin.key,
              name: plugin.name,
              version: plugin.version,
              publisher: plugin.publisher,
              skills: plugin.skills,
              files: plugin.files,
              binaryFiles: plugin.binaryFiles,
            },
          ];
        }),
        ...privateSkills.map((skill) => ({
          id: `private-${skill.id}`,
          name: skill.name,
          version: skill.updatedAt.toISOString(),
          publisher: "Private",
          skills: [
            {
              name: skill.name,
              description: skill.description,
              body: skill.body,
              path: "skills/private",
            },
          ],
          files: Object.fromEntries(
            Object.entries(stringRecord(skill.files)).map(([path, content]) => [
              `skills/private/${path}`,
              content,
            ])
          ),
        })),
      ]);
      await this.prisma.pluginInstallation.updateMany({
        where: { id: { in: installations.map((entry) => entry.id) } },
        data: { skillSyncStatus: "ready", skillSyncError: null },
      });
    } catch (error) {
      await this.prisma.pluginInstallation.updateMany({
        where: { id: { in: installations.map((entry) => entry.id) } },
        data: {
          skillSyncStatus: "error",
          skillSyncError:
            error instanceof Error ? error.message.slice(0, 2000) : "Skill sync failed",
        },
      });
    }
  };

  private catalog = async (): Promise<PluginDefinition[]> => {
    return this.management.catalog();
  };

  /** A listing; installs read the complete package through `catalogPackage`. */
  private definition = async (pluginKey: string): Promise<PluginDefinition | undefined> =>
    (await this.catalog()).find((plugin) => plugin.key === pluginKey);

  private catalogPackage = async (pluginKey: string): Promise<PluginDefinition | undefined> =>
    this.management.catalogPackage(pluginKey);

  settings = forwardServiceMethod(() => this.queries.settings);
  composer = forwardServiceMethod(() => this.queries.composer);

  pollConnectionStatuses = forwardServiceMethod(() => this.queries.pollConnectionStatuses);

  searchCatalog = forwardServiceMethod(() => this.queries.searchCatalog);

  catalogDetail = forwardServiceMethod(() => this.queries.catalogDetail);

  connectionStatuses = forwardServiceMethod(() => this.queries.connectionStatuses);

  requestAction = async (request: {
    runId: string;
    botId: string;
    callId: string;
    action: string;
    arguments: unknown;
    origin: RunOrigin;
  }, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted();
    const scope = "plugin-action";
    const key = request.callId;
    const requestHash = createHash("sha256").update(canonicalJson({
      runId: request.runId, botId: request.botId,
      action: request.action, arguments: request.arguments,
    })).digest("hex");
    const where = { scope_key: { scope, key } };
    const completedResponse = async (response: unknown) => ({
      ...jsonObject(response),
      ...((await this.connectionStatuses()) as object),
      ...(request.action === "InstallPlugin" ? {
        detail: await this.catalogDetail(String(pluginToolArguments(request.action, request.arguments).pluginKey)),
      } : {}),
    });
    const replay = (record: { requestHash: string; status: string; response: unknown }) => {
      if (record.requestHash !== requestHash)
        throw new ApiError(409, "plugin_action_mismatch", "This tool call belongs to another action");
      if (record.status === "completed") return completedResponse(record.response);
      throw new ApiError(409, "plugin_action_in_progress", "This action has already started; inspect its result before retrying");
    };
    const existing = await this.prisma.idempotencyRecord.findUnique({ where });
    if (existing) return replay(existing);
    const args = await this.resolveToolArguments(request.action, request.arguments);
    if (request.action === "InstallPlugin" && !USER_STARTED_RUN_ORIGINS.has(request.origin)) {
      const detail = await this.catalogDetail(String(args.pluginKey)) as { plugin?: { name?: string } };
      return describeInstallNotUserTurn(detail.plugin?.name ?? String(args.pluginKey), request.origin);
    }
    signal?.throwIfAborted();
    try {
      await this.prisma.idempotencyRecord.create({ data: {
        scope, key, requestHash, expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60_000),
      } });
    } catch (error) {
      const winner = await this.prisma.idempotencyRecord.findUnique({ where });
      if (winner) return replay(winner);
      throw error;
    }
    // Claim before execution so simultaneous callers cannot repeat an install or write.
    signal?.throwIfAborted();
    const actionResult = await this.executeAction(request.action, args);
    const response = { status: "completed", completed: true, actionResult };
    await this.prisma.idempotencyRecord.update({ where, data: {
      status: "completed", response: toJson(response),
    } });
    return completedResponse(response);
  };

  private executeAction = async (action: string, rawArguments: unknown): Promise<unknown> => {
    const args = pluginToolArguments(action, rawArguments);
    if (action === "InstallPlugin") {
      if (typeof args.pluginKey !== "string")
        throw new ApiError(400, "plugin_key_required", "pluginKey is required");
      return Effect.runPromise(this.install(args.pluginKey, stringRecord(args.values)));
    }
    if (action === "UninstallPlugin") {
      if (typeof args.pluginKey !== "string")
        throw new ApiError(400, "plugin_key_required", "pluginKey is required");
      return Effect.runPromise(this.uninstall(args.pluginKey));
    }
    if (action === "AddMcpServer") {
      const oauth = args.auth && typeof args.auth === "object" ? jsonObject(args.auth) : undefined;
      if (oauth && (!args.url || args.command || typeof oauth.CLIENT_ID !== "string" || !oauth.CLIENT_ID.trim()))
        throw new ApiError(400, "mcp_oauth_invalid", "OAuth client settings require a remote URL and CLIENT_ID");
      return Effect.runPromise(
        this.addCustomMcp({
          name: typeof args.name === "string" ? args.name : "Custom MCP",
          url: typeof args.url === "string" ? args.url : undefined,
          command: typeof args.command === "string" ? args.command : undefined,
          args: stringArray(args.args),
          env: stringRecord(args.env),
          headers: stringRecord(args.headers),
          auth: oauth ? "oauth" :
            args.auth === "oauth" || args.auth === "token" || args.auth === "none"
              ? args.auth
              : undefined,
          ...(oauth ? { oauth: { clientId: String(oauth.CLIENT_ID), clientSecret: typeof oauth.CLIENT_SECRET === "string" ? oauth.CLIENT_SECRET : undefined, scopes: stringArray(oauth.scopes) } } : {}),
          alias: typeof args.accountLabel === "string" ? args.accountLabel : undefined,
          installationRequestId: typeof args.createServerId === "string" ? args.createServerId : undefined,
        })
      );
    }
    if (action === "RestartMcpServers" && Array.isArray(args.connectionIds)) {
      const results = [];
      for (const id of args.connectionIds) {
        try { results.push({ connectionId: id, result: await Effect.runPromise(this.restart(String(id))) }); }
        catch (error) { results.push({ connectionId: id, error: error instanceof Error ? error.message : "Reconnect failed" }); }
      }
      return { servers: results };
    }
    let connectionId = typeof args.connectionId === "string" ? args.connectionId : undefined;
    if (!connectionId) {
      throw new ApiError(400, "connection_id_required", "connectionId is required");
    }
    if (action === "UninstallMcpServer") {
      const connection = await this.connectionOrThrow(connectionId);
      if (!connection.installation.pluginKey.startsWith("custom-mcp-")) {
        const plugin = connection.installation.pluginKey;
        throw new ApiError(
          409,
          "marketplace_plugin_required",
          `${connection.name} was installed from marketplace plugin ${plugin}, so removing it removes that whole plugin, every connector and skill it added, not just this server. Use UninstallPlugin with plugin id ${plugin} instead, and disclose that full scope to the user first.`
        );
      }
      return { ...(await Effect.runPromise(this.uninstall(connection.installation.pluginKey))), name: connection.name };
    }
    if (action === "AuthenticateMcpServer") {
      if (typeof args.createAccountLabel === "string") {
        const created = await Effect.runPromise(this.addAccount(connectionId, args.createAccountLabel, typeof args.createAccountId === "string" ? args.createAccountId : undefined));
        connectionId = created.id;
      }
      const connection = await this.connectionOrThrow(connectionId);
      assertComputerMcpRuntime(runtimeConfiguration(connection));
      return runAuthentication(this.authenticateFromAgent(connectionId, args.forceReauth === true));
    }
    if (action === "RestartMcpServers") return Effect.runPromise(this.restart(connectionId));
    if (action === "RemoveMcpAccount") return Effect.runPromise(this.removeAccount(connectionId));
    if (action === "RenameMcpAccount") {
      if (typeof args.accountLabel !== "string")
        throw new ApiError(400, "account_label_required", "accountLabel is required");
      return Effect.runPromise(this.renameAccount(connectionId, args.accountLabel));
    }
    if (action === "SetMcpInstructions") {
      return Effect.runPromise(
        this.setInstructions(
          connectionId,
          typeof args.instructions === "string" ? args.instructions : ""
        )
      );
    }
    throw new ApiError(400, "plugin_action_unknown", `Unknown plugin action ${action}`);
  };

  resolveToolArguments = async (action: string, value: unknown) => {
    const args = pluginToolArguments(action, value);
    for (const key of ["connectionIds", "createAccountLabel", "createAccountId", "createServerId"]) if (key in args)
      throw new ApiError(400, "private_plugin_argument", `${key} is assigned by the action service`);
    if ((action === "InstallPlugin" || action === "UninstallPlugin") && typeof args.pluginKey === "string") {
      const detail = await this.catalogDetail(args.pluginKey).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "plugin_not_found") return null;
        throw error;
      }) as { installed?: boolean; plugin?: { name?: string } } | null;
      if (!detail)
        throw new ApiError(404, "plugin_not_found", `No plugin with id "${args.pluginKey}". Ids come from SearchPlugins. Run it and use the id it lists.`);
      if (action === "UninstallPlugin" && !detail.installed)
        throw new ApiError(404, "plugin_not_installed", `${detail.plugin?.name ?? args.pluginKey} (plugin ${args.pluginKey}) is not installed, so there is nothing to uninstall.`);
    }
    if (action === "AddMcpServer") args.createServerId = crypto.randomUUID();
    if (action === "RestartMcpServers" && !args.connectionId && !args.server_id) {
      args.connectionIds = (await this.prisma.pluginConnection.findMany({
        where: { installation: { status: "installed" } }, select: { id: true },
      })).map(connection => connection.id);
      return args;
    }
    if (!args.server_id) return args;
    if (typeof args.server_id !== "string") throw new ApiError(400, "server_id_invalid", "server_id must be a string");
    const connections = await this.prisma.pluginConnection.findMany({ include: { installation: WITHOUT_PLUGIN_PACKAGE } });
    const namespaces = connectionNamespaces(connections);
    const matches = connections.filter(c => c.id === args.server_id || namespaces.get(c.id) === args.server_id || c.installation.pluginKey === args.server_id);
    if (!matches.length) throw new ApiError(404, "connection_not_found", `No installed MCP server "${args.server_id}". Run GetMcpServerStatus to list every server with its identifier.`);
    const groups = new Set(matches.map(c => `${c.installationId}/${c.connectorKey}`));
    if (groups.size !== 1) throw new ApiError(409, "account_ambiguous", "Use a server identifier from GetMcpServerStatus");
    const source = matches[0]!;
    const accounts = connections.filter(c => c.installationId === source.installationId && c.connectorKey === source.connectorKey);
    const label = typeof args.account_label === "string" ? normalizeAccountLabel(args.account_label) : undefined;
    const selected = label !== undefined ? accounts.filter(c => normalizeAccountLabel(c.alias) === label) : matches;
    if (!selected.length && action === "AuthenticateMcpServer" && label !== undefined) {
      args.createAccountLabel = label;
      args.createAccountId = crypto.randomUUID();
    } else if (selected.length !== 1) throw new ApiError(409, "account_ambiguous", "Select one account_label from GetMcpServerStatus");
    if (action === "RenameMcpAccount" && typeof args.accountLabel === "string" &&
        accounts.some(c => c.id !== selected[0]!.id && normalizeAccountLabel(c.alias) === args.accountLabel))
      throw new ApiError(409, "connection_alias_exists", "That account alias already exists");
    const id = (selected[0] ?? source).id;
    if (args.connectionId && args.connectionId !== id) throw new ApiError(400, "account_ambiguous", "Conflicting connectionId and server_id");
    args.connectionId = id;
    return args;
  };

  install = (pluginKey: string, values: Record<string, ConfigValue> = {}) =>
    this.installations.install(pluginKey, values);

  addCustomMcp = forwardServiceMethod(() => this.installations.addCustomMcp);

  uninstall = forwardServiceMethod(() => this.installations.uninstall);

  updateEnvironment = forwardServiceMethod(() => this.installations.updateEnvironment);

  testTool = (connectionId: string, input: PluginTestInput) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      if (connection.status !== "ready" || connection.installation.status !== "installed")
        throw new ApiError(
          409,
          "plugin_connection_not_ready",
          "Connect this account before testing tools"
        );
      const tool = toolSnapshot(connection.toolSnapshot).find(
        (entry) => entry.name === input.toolName
      );
      if (!tool) throw new ApiError(404, "plugin_tool_not_found", "Tool not found");
      validateJsonSchema(tool.inputSchema, input.arguments);
      const result = await this.transport.testConnection(connection, tool.name, input.arguments).catch((error: unknown) => {
        // An expired provider grant should prompt plugin sign-in without expiring the OpenTeam session.
        if (error instanceof OAuthReauthorizationRequiredError) throw new ApiError(409, error.code, error.message);
        throw error;
      });
      await this.prisma.pluginActivity.create({
        data: {
          installationId: connection.installationId,
          connectionId,
          kind: "tool.tested",
          summary: `Tested ${tool.name} from plugin settings`,
        },
      });
      return { result };
    });

  listRoutineEmailMailboxes = async (): Promise<RoutineEmailMailbox[]> => {
    const accounts = await this.prisma.pluginConnection.findMany({
      where: {
        status: "ready",
        transport: "stdio",
        installation: { status: "installed", pluginKey: { in: [...emailPluginKeys] } },
      },
      orderBy: [{ alias: "asc" }, { id: "asc" }],
      select: {
        id: true, alias: true, connectorKey: true, configuration: true, accountIdentity: true,
        installation: { select: { pluginKey: true, manifest: true } },
      },
    });
    const mailboxes = await Promise.all(accounts.map(async (account): Promise<RoutineEmailMailbox | null> => {
      const provider = account.installation.pluginKey;
      if (provider !== "gmail" && provider !== "email") return null;
      const events = definitionFromManifest(account.installation.manifest)?.connections.find(
        (connector) => connector.key === account.connectorKey
      )?.events;
      if (events?.source !== "email") return null;
      let inbox = provider === "email"
        ? routineEmailAddress(jsonObject(jsonObject(account.configuration).values).EMAIL_ADDRESS)
        : routineEmailAddress(account.accountIdentity);
      if (provider === "gmail" && !inbox) {
        const checked = await runAuthentication(this.checkAccount(account.id)).catch(() => null);
        inbox = routineEmailAddress(checked?.accountDetails?.verifiedIdentity);
      }
      return inbox ? { id: account.id, inbox, provider, label: account.alias } : null;
    }));
    return mailboxes.filter((mailbox) => mailbox !== null);
  };

  checkAccount = (connectionId: string) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      if (connection.status !== "ready" || connection.installation.status !== "installed")
        throw new ApiError(409, "plugin_connection_not_ready", "Connect this account before checking its identity.");

      const { pluginKey, manifest } = connection.installation;
      const check = accountIdentityCheck(pluginKey, connection, definitionFromManifest(manifest));
      if (!check)
        throw new ApiError(409, "plugin_account_check_unavailable", "This connection does not offer an account check.");

      const args = check.args ?? {};
      if (check.inputSchema) validateJsonSchema(check.inputSchema, args);
      const currentConnection = {
        id: connectionId,
        status: "ready" as const,
        connectedAt: connection.connectedAt,
        runtimeGeneration: connection.runtimeGeneration,
        installation: { status: "installed" as const },
      };
      const connectionChanged = () => new ApiError(409, "plugin_connection_changed", "The connection changed. Check the current account again.");
      const result = await this.transport.testConnection(connection, check.name, args, AbortSignal.timeout(8_000)).catch(async (error: unknown) => {
        // Configuration closes the local client before committing the replacement credentials.
        if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) throw connectionChanged();
        // An expired provider grant should prompt plugin sign-in without expiring the OpenTeam session.
        if (error instanceof OAuthReauthorizationRequiredError) throw new ApiError(409, error.code, error.message);
        const current = await this.prisma.pluginConnection.findFirst({ where: currentConnection, select: { id: true } });
        if (!current) throw connectionChanged();
        throw new ApiError(502, "plugin_account_check_failed", "Could not check this account. Try again.");
      });
      const identity = readAccountIdentity(pluginKey, result);
      if (!identity)
        throw new ApiError(502, "plugin_account_check_failed", "The provider did not return an account identity.");

      const saved = await this.prisma.pluginConnection.updateMany({
        where: currentConnection,
        data: { accountIdentity: identity },
      });
      if (!saved.count) throw connectionChanged();
      const { connections: [status] } = await runAuthentication(this.pollConnectionStatuses([connectionId]));
      if (!status) throw new ApiError(404, "connection_not_found", "Connection not found");
      return status;
    });

  configure = (connectionId: string, input: ConfigurePluginConnectionInput) =>
    this.configuration.save(connectionId, {
      values: {
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
      },
      secrets: {
        ...(input.token ? { token: { action: "replace" as const, value: input.token } } : {}),
        ...(input.clientSecret !== undefined
          ? {
              clientSecret: input.clientSecret
                ? { action: "replace" as const, value: input.clientSecret }
                : { action: "clear" as const },
            }
          : {}),
      },
      ...(input.headers ? { headers: input.headers } : {}),
    });

  private authenticationStarts = new Map<string, Promise<{ connectionId: string; status: string; authorizationUrl: string }>>();

  /** Agents have no browser login session. Let the user start session-bound OAuth in the UI. */
  authenticateFromAgent = (connectionId: string, force = false) => serviceEffect(async () => {
    const connection = await this.connectionOrThrow(connectionId);
    this.assertAvailable(connection);
    const mode = oauthCallbackMode(this.publicUrl, jsonObject(connection.configuration));
    const setupUrl = `openteam://app/v1/plugin/add?id=${encodeURIComponent(connection.installation.pluginKey)}`;
    if (mode === "desktop" || (mode === "manual" && this.authMode === "required")) {
      return {
        connectionId,
        status: "awaiting_user",
        requiresUserAction: true,
        pluginId: connection.installation.pluginKey,
        accountLabel: connection.alias,
        setupUrl,
        instructions: `Open this plugin in OpenTeam and start sign-in for account ${JSON.stringify(connection.alias)}${force ? " (use Reauthorize in account settings for an already connected account)" : ""}. If an older sign-in is pending, select Start again. Complete sign-in there; do not paste the callback into chat.`,
      };
    }
    const started = await runAuthentication(this.authenticate(connectionId, force));
    if (started.status === "ready") return started;
    // The provider's authorization URL stays out of agent results; the user opens it from account settings.
    return {
      connectionId,
      status: started.status,
      pluginId: connection.installation.pluginKey,
      accountLabel: connection.alias,
      setupUrl,
    };
  });

  authenticate = (connectionId: string, force = false, desktop?: PluginOAuthDesktopContext, sessionId: string | null = null) => serviceEffect(async () => {
    if (!desktop) {
      const connection = await this.connectionOrThrow(connectionId);
      const mode = oauthCallbackMode(this.publicUrl, jsonObject(connection.configuration));
      if (mode === "desktop") throw new ApiError(409, "plugin_oauth_desktop_required", "Open this connection in the desktop app, or select Automatic in account settings to sign in from this device.");
      if (mode === "manual")
        desktop = { redirectUrl: MANUAL_OAUTH_REDIRECT, sessionId, mode: "manual" };
    }
    if (desktop && this.authMode === "required" && !desktop.sessionId)
      throw new ApiError(409, "plugin_oauth_session_required", "Open this connection in OpenTeam and start sign-in from your signed-in session.");
    if (desktop) validateDesktopCallback(desktop.redirectUrl);
    const existing = this.authenticationStarts.get(connectionId);
    if (existing) {
      await existing;
      return this.beginAuthentication(connectionId, force, desktop);
    }
    const pending = this.beginAuthentication(connectionId, force, desktop);
    this.authenticationStarts.set(connectionId, pending);
    try { return await pending; }
    finally { if (this.authenticationStarts.get(connectionId) === pending) this.authenticationStarts.delete(connectionId); }
  });

  private beginAuthentication = async (connectionId: string, force: boolean, desktop?: PluginOAuthDesktopContext) => {
      const connection = await this.connectionOrThrow(connectionId);
      this.assertAvailable(connection);
      this.validateConfiguration(connection);
      if (!["http", "stdio"].includes(connection.transport) || connection.authType !== "oauth") {
        throw new ApiError(409, "plugin_oauth_unsupported", "This connection does not use OAuth");
      }
      const connector = definitionFromManifest(connection.installation.manifest)?.connections.find(row => row.key === connection.connectorKey);
      if (connector?.oauth?.supportsLoopbackRedirect === false && (desktop || !this.publicUrl.startsWith("https://")))
        throw new ApiError(409, "plugin_oauth_https_required", "This provider requires an HTTPS server callback. Enable Tailscale Serve or your own HTTPS domain and select Automatic or Server callback.");
      const current = jsonObject(connection.credentials);
      const previousOAuth = jsonObject(current.oauth);
      // A crashed exchange must still be recoverable once its attempt expires.
      if (previousOAuth.exchangeStarted && typeof previousOAuth.stateCreatedAt === "number" &&
          Date.now() - previousOAuth.stateCreatedAt < 15 * 60_000)
        throw new ApiError(409, "plugin_oauth_in_progress", "Sign-in is already completing. Wait for the connection status before starting again.");
      const sameCallback = desktop
        ? previousOAuth.callbackMode === (desktop.mode ?? "desktop") && previousOAuth.redirectUrl === desktop.redirectUrl && previousOAuth.callbackSessionId === desktop.sessionId
        : !["desktop", "manual"].includes(String(previousOAuth.callbackMode)) &&
          (!previousOAuth.redirectUrl || previousOAuth.redirectUrl === oauthRedirectUrl(this.publicUrl, connectionId));
      if (!force && connection.status === "needs_auth" &&
          sameCallback && !previousOAuth.exchangeStarted &&
          previousOAuth.stateGeneration === connection.runtimeGeneration &&
          typeof previousOAuth.stateCreatedAt === "number" &&
          Date.now() - previousOAuth.stateCreatedAt < 15 * 60_000 &&
          typeof previousOAuth.authorizationUrl === "string" && previousOAuth.state) {
        return { connectionId, status: "needs_auth", authorizationUrl: previousOAuth.authorizationUrl };
      }
      const oauth =
        !force && sameCallback && previousOAuth.clientInformation
          ? { clientInformation: previousOAuth.clientInformation }
          : {};
      const state = crypto.randomUUID();
      const next = {
        ...current,
        oauth: {
          ...oauth,
          state,
          stateCreatedAt: Date.now(),
          stateGeneration: connection.runtimeGeneration + 1,
          redirectUrl: oauthRedirectUrl(this.publicUrl, connectionId),
          ...(desktop ? { redirectUrl: desktop.redirectUrl, callbackMode: desktop.mode ?? "desktop", callbackSessionId: desktop.sessionId } : {}),
        },
      };
      const started = await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
        data: {
          credentials: toJson(next),
          runtimeGeneration: { increment: 1 },
          accountIdentity: null,
          status: "needs_auth",
          statusMessage: desktop?.mode === "manual" ? "Approve access in your browser, then paste the complete callback URL into OpenTeam." : "Waiting for authorization in your browser.",
          lastCheckedAt: new Date(),
        },
      });
      if (!started.count)
        throw new ApiError(
          409,
          "plugin_oauth_session_changed",
          "Connection changed; try authorization again"
        );
      const refreshed = await this.connectionOrThrow(connectionId);
      if (refreshed.runtimeGeneration !== connection.runtimeGeneration + 1 ||
          jsonObject(jsonObject(refreshed.credentials).oauth).state !== state)
        throw new ApiError(409, "plugin_oauth_session_changed", "A newer authorization attempt replaced this session.");
      let result: { authorizationUrl: string };
      try {
        result =
          refreshed.transport === "stdio"
            ? await this.transport.beginStdioOAuth(refreshed)
            : await this.http.beginOAuth(connectionId, this.httpOptions(refreshed));
      } catch (error) {
        const message = String(
          redactConnectionSecrets(
            error instanceof Error ? error.message : String(error),
            connection
          )
        );
        await this.prisma.pluginConnection.updateMany({
          where: { id: connectionId, runtimeGeneration: refreshed.runtimeGeneration },
          data: {
            credentials: toJson({ ...current, oauth }),
            status: "error",
            statusMessage: message.includes("dynamic client registration")
              ? "Configure an OAuth client ID for this self-hosted connector."
              : message,
          },
        });
        throw new ApiError(409, "plugin_oauth_failed", message);
      }
      await this.prisma.pluginActivity.create({
        data: {
          installationId: refreshed.installationId,
          connectionId,
          kind: "connection.oauth_started",
          summary: `Started authentication for ${refreshed.name} (${refreshed.alias})`,
        },
      });
      return { connectionId, status: "needs_auth", authorizationUrl: result.authorizationUrl };
    };

  connectionForOAuthState = (state: string) => serviceEffect(async () => {
    if (!state || state.length > 4096) throw new ApiError(400, "plugin_oauth_state_invalid", "OAuth state did not match");
    const matches = await this.prisma.pluginConnection.findMany({
      where: { credentials: { path: ["oauth", "state"], equals: state } }, select: { id: true }, take: 2,
    });
    if (matches.length !== 1) throw new ApiError(400, "plugin_oauth_state_invalid", "OAuth state did not match");
    return matches[0]!.id;
  });

  finishServerAuthentication = (connectionId: string, input: { state: string; code?: string; error?: string; iss?: string }) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      if (input.iss && input.iss !== oauth.issuer)
        throw new ApiError(400, "plugin_oauth_issuer_invalid", "OAuth issuer did not match.");
      return input.error
        ? runAuthentication(this.cancelAuthentication(connectionId, input.state))
        : runAuthentication(this.finishAuthentication(connectionId, input.code!, input.state));
    });

  finishManualAuthentication = (connectionId: string, callbackUrl: string, sessionId: string | null) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      if (oauth.callbackMode !== "manual" || oauth.callbackSessionId !== sessionId || typeof oauth.redirectUrl !== "string")
        throw new ApiError(400, "plugin_oauth_session_changed", "Start sign-in from this session before pasting its callback.");
      const input = parseManualCallback(callbackUrl, oauth.redirectUrl);
      const context: PluginOAuthDesktopContext = { redirectUrl: oauth.redirectUrl, sessionId, mode: "manual" };
      if (input.iss && input.iss !== oauth.issuer)
        throw new ApiError(400, "plugin_oauth_issuer_invalid", "OAuth issuer did not match.");
      if (input.error) return runAuthentication(this.cancelAuthentication(connectionId, input.state, context));
      return runAuthentication(this.finishAuthentication(connectionId, input.code!, input.state, context));
    });

  cancelClientAuthentication = (connectionId: string, state: string, sessionId: string | null, redirectUrl?: string) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      const context: PluginOAuthDesktopContext | undefined = oauth.callbackMode === "manual"
        ? { redirectUrl: String(oauth.redirectUrl), sessionId, mode: "manual" }
        : redirectUrl ? { redirectUrl: validateDesktopCallback(redirectUrl), sessionId } : undefined;
      return runAuthentication(this.cancelAuthentication(connectionId, state, context));
    });

  finishDesktopAuthentication = (connectionId: string, input: PluginOAuthCallbackInput, sessionId: string | null) =>
    serviceEffect(async () => {
      const desktop = { redirectUrl: validateDesktopCallback(input.redirectUrl), sessionId };
      const connection = await this.connectionOrThrow(connectionId);
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      this.assertDesktopCallback(oauth, desktop);
      if (Boolean(input.code) === Boolean(input.error))
        throw new ApiError(400, "plugin_oauth_callback_invalid", "Expected an authorization code or provider error.");
      if (input.iss && input.iss !== oauth.issuer)
        throw new ApiError(400, "plugin_oauth_issuer_invalid", "OAuth issuer did not match.");
      if (input.error) return runAuthentication(this.cancelAuthentication(connectionId, input.state, desktop));
      return runAuthentication(this.finishAuthentication(connectionId, input.code!, input.state, desktop));
    });

  private assertDesktopCallback(oauth: Record<string, unknown>, desktop?: PluginOAuthDesktopContext) {
    if (["desktop", "manual"].includes(String(oauth.callbackMode))
      ? !desktop || oauth.callbackMode !== (desktop.mode ?? "desktop") || oauth.redirectUrl !== desktop.redirectUrl || oauth.callbackSessionId !== desktop.sessionId
      : Boolean(desktop))
      throw new ApiError(400, "plugin_oauth_session_changed", "Authorization belongs to a different session. Start sign-in again.");
  }

  finishAuthentication = (connectionId: string, code: string, state: string, desktop?: PluginOAuthDesktopContext) =>
    serviceEffect(async () => {
      let connection = await this.connectionOrThrow(connectionId);
      this.assertAvailable(connection);
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      this.assertDesktopCallback(oauth, desktop);
      if (
        !equalOAuthState(oauth.state, state) || oauth.exchangeStarted ||
        oauth.stateGeneration !== connection.runtimeGeneration ||
        typeof oauth.stateCreatedAt !== "number" || Date.now() - oauth.stateCreatedAt > 15 * 60_000
      ) {
        throw new ApiError(400, "plugin_oauth_state_invalid", "OAuth state did not match");
      }
      // Claim in the database before redeeming the one-time code, including across server replicas.
      const claimed = await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
        data: {
          runtimeGeneration: { increment: 1 },
          credentials: toJson({ ...jsonObject(connection.credentials), oauth: {
            ...oauth, exchangeStarted: true, stateGeneration: connection.runtimeGeneration + 1,
          } }),
        },
      });
      if (!claimed.count) throw new ApiError(409, "plugin_oauth_session_changed", "This authorization is already completing or has been replaced.");
      connection = { ...connection, runtimeGeneration: connection.runtimeGeneration + 1,
        credentials: toJson({ ...jsonObject(connection.credentials), oauth: {
          ...oauth, exchangeStarted: true, stateGeneration: connection.runtimeGeneration + 1,
        } }) as Prisma.JsonValue };
      let tools: PluginToolDefinition[];
      try {
        tools =
          connection.transport === "stdio"
            ? await this.transport.finishStdioOAuth(connection, code)
            : await this.http.finishOAuth(connectionId, this.httpOptions(connection), code);
      } catch (error) {
        const latest = await this.connectionOrThrow(connectionId);
        const authorized = Boolean(jsonObject(jsonObject(latest.credentials).oauth).tokens);
        const detail = String(
          redactConnectionSecrets(error instanceof Error ? error.message : String(error), latest)
        ).replaceAll(code, "[redacted]").slice(0, 1500);
        const credentials = jsonObject(latest.credentials);
        const failedOAuth = { ...jsonObject(credentials.oauth) };
        for (const key of ["state", "stateCreatedAt", "stateGeneration", "authorizationUrl", "codeVerifier", "callbackSessionId", "callbackMode", "exchangeStarted"]) delete failedOAuth[key];
        await this.prisma.pluginConnection.updateMany({
          where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
          data: {
            runtimeGeneration: { increment: 1 },
            credentials: toJson({ ...credentials, oauth: failedOAuth }),
            status: "error",
            statusMessage: authorized
              ? `Authorization succeeded, but tool discovery failed: ${detail}`
              : `Authorization failed: ${detail}`,
          },
        });
        throw new ApiError(409, "plugin_oauth_failed", authorized ? `Authorization succeeded, but tool discovery failed: ${detail}` : `Authorization failed: ${detail}`);
      }
      await this.markReady(connection, tools, "connection.oauth_completed");
      return { connectionId, status: "ready", toolCount: tools.length };
    });

  cancelAuthentication = (connectionId: string, state: string, desktop?: PluginOAuthDesktopContext) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      const credentials = jsonObject(connection.credentials);
      const oauth = jsonObject(credentials.oauth);
      this.assertDesktopCallback(oauth, desktop);
      if (!equalOAuthState(oauth.state, state) || oauth.exchangeStarted || oauth.stateGeneration !== connection.runtimeGeneration)
        throw new ApiError(400, "plugin_oauth_state_invalid", "OAuth state did not match");
      delete oauth.state;
      delete oauth.stateCreatedAt;
      delete oauth.stateGeneration;
      delete oauth.authorizationUrl;
      delete oauth.codeVerifier;
      delete oauth.callbackMode;
      delete oauth.callbackSessionId;
      delete oauth.exchangeStarted;
      const cancelled = await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
        data: {
          runtimeGeneration: { increment: 1 },
          credentials: toJson({ ...credentials, oauth }),
          status: "needs_auth",
          statusMessage: "Authorization was cancelled. You can try again when ready.",
        },
      });
      if (!cancelled.count)
        throw new ApiError(
          409,
          "plugin_oauth_session_changed",
          "A newer authorization attempt replaced this session"
        );
      return { cancelled: true };
    });

  private readonly connectionStarts = new Map<string, ReturnType<PluginService["beginConnect"]>>();
  private readonly connectionStops = new Map<string, Promise<unknown>>();

  connect = (connectionId: string, sessionId: string | null = null) =>
    serviceEffect(async () => {
      await this.connectionStops.get(connectionId);
      const existing = this.connectionStarts.get(connectionId);
      if (existing) return existing;
      const pending = this.beginConnect(connectionId, sessionId);
      this.connectionStarts.set(connectionId, pending);
      try { return await pending; }
      finally { if (this.connectionStarts.get(connectionId) === pending) this.connectionStarts.delete(connectionId); }
    });

  private beginConnect = async (connectionId: string, sessionId: string | null) => {
    const connection = await this.connectionOrThrow(connectionId);
    this.assertAvailable(connection);
    if (jsonObject(connection.credentials).stateRemovalPending === true)
      throw new ApiError(409, "plugin_account_removal_pending", "Account removal is still pending. Retry removal before reconnecting.");
    this.validateConfiguration(connection);
    if (connection.authType === "oauth") {
      const oauth = jsonObject(jsonObject(connection.credentials).oauth);
      if (!oauth.tokens) return runAuthentication(this.authenticate(connectionId, false, undefined, sessionId));
    }
    if (connection.authType === "token" && !connectionConfigured(connection)) {
      await this.prisma.pluginConnection.update({
        where: { id: connectionId },
        data: { status: "needs_auth", statusMessage: "Add a token or request headers first." },
      });
      throw new ApiError(409, "plugin_token_required", "This connector needs a token or headers");
    }

    let tools = toolSnapshot(connection.toolSnapshot);
    try {
      if (connection.transport === "http") {
        if (!connection.endpoint) throw new Error("Connection endpoint is missing");
        tools = await this.http.discover(connectionId, this.httpOptions(connection));
      } else if (connection.transport === "stdio") {
        // Connect is an explicit user action. A failed process may be retried
        // here, while concurrent connects share this same attempt.
        const runtime = await this.transport.stdioStatus(connectionId);
        if (runtime.state === "error") await this.stopRuntime(connectionId, "stdio");
        const starting = await this.prisma.pluginConnection.updateMany({
          where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
          data: { status: "needs_auth", statusMessage: "Local runtime starting: Complete any browser sign-in prompt. Reconnect to retry." },
        });
        if (!starting.count) throw new ApiError(409, "plugin_connection_changed", "Connection setup changed while connecting");
        tools = await this.discoverStdio(connection);
      }
    } catch (error) {
      if (connection.transport === "http") await this.transport.recoverHttpAuthorization(connection, error);
      // The packaged OAuth boundary already committed needs_auth under its row
      // lock. Do not replace that state with a generic runtime failure.
      if (error instanceof OAuthReauthorizationRequiredError) throw error;
      const raw = error instanceof Error ? error.message : String(error);
      const message = String(redactConnectionSecrets(raw, connection)).slice(0, 1500);
      // Local connectors can manage their own credentials despite authType none.
      const connectorAuthFailure = message.startsWith("Authentication failed:");
      const authFailure =
        connectorAuthFailure ||
        (connection.authType !== "none" &&
          /401|unauthoriz|invalid.token|invalid.grant/i.test(message));
      await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
        data: {
          status: authFailure ? "needs_auth" : "error",
          statusMessage: connectorAuthFailure ? message : `${authFailure ? "Authentication failed" : connection.transport === "stdio" ? "Local runtime unavailable" : "Tool discovery failed"}: ${message}`,
          lastCheckedAt: new Date(),
        },
      });
      // 409, not 401: apps treat a 401 as their own session ending and sign out.
      throw new ApiError(
        authFailure ? 409 : 503,
        authFailure ? "plugin_auth_failed" : "plugin_runtime_failed",
        message
      );
    }
    if (deviceLinkDefinition(connection)) return this.prepareDeviceLink(connection, tools);
    const updated = await this.markReady(connection, tools);
    return { id: updated.id, status: updated.status, toolCount: tools.length };
    };
  private async prepareDeviceLink(
    connection: Awaited<ReturnType<PluginService["connectionOrThrow"]>>,
    tools: PluginToolDefinition[]
  ) {
    // Discovery updates status before reaching setup. Fence against that fresh
    // snapshot, while rejecting an account restart/removal during discovery.
    const current = await this.connectionOrThrow(connection.id);
    if (current.runtimeGeneration !== connection.runtimeGeneration)
      throw new ApiError(409, "plugin_connection_changed", "Account setup changed during discovery.");
    this.assertAvailable(current);
    connection = current;
    const definition = deviceLinkDefinition(connection)!;
    const status = deviceLinkResult(
      await this.transport.callHostTool(connection, definition.statusTool, {})
    );
    const active = jsonObject(jsonObject(connection.credentials).deviceLink);
    const transition = deviceLinkTransition(active, status);
    if (transition.kind === "expired") {
      await this.transport.callHostTool(connection, definition.cancelTool, {
        sessionId: active.sessionId,
      }).catch(() => {});
      await this.prisma.pluginConnection.updateMany({
        where: { id: connection.id, runtimeGeneration: connection.runtimeGeneration,
          updatedAt: connection.updatedAt },
        data: { credentials: toJson(clearDeviceLinkState(connection.credentials)),
          status: "needs_auth", connectedAt: null,
          statusMessage: "Device approval expired. Connect again for a new code." },
      });
      return { id: connection.id, status: "needs_auth", toolCount: 0 };
    }
    if (transition.kind === "stale")
      return { id: connection.id, status: "needs_auth", toolCount: 0 };
    if (transition.kind === "ready") {
      const ready = await this.markReady(connection, tools, "connection.ready", connection.updatedAt);
      return { id: ready.id, status: ready.status, toolCount: tools.length };
    }
    const prior = publicDeviceLink(connection.credentials);
    if (prior && transition.kind === "pending" && transition.linking === true)
      return { id: connection.id, status: "needs_auth", toolCount: 0 };
    let link: ReturnType<typeof deviceLinkResult>;
    try {
      link = deviceLinkResult(
        await this.transport.callHostTool(connection, definition.startTool, {})
      );
    } catch (error) {
      // Background recovery or another approval may complete after the first
      // status snapshot. Accept that success instead of requiring a second click.
      let recovered: ReturnType<typeof deviceLinkTransition> | undefined;
      try {
        recovered = deviceLinkTransition(active, deviceLinkResult(
          await this.transport.callHostTool(connection, definition.statusTool, {})
        ));
      } catch {
        /* Preserve the original setup failure when status is unavailable. */
      }
      if (recovered?.kind === "ready") {
        const ready = await this.markReady(connection, tools, "connection.ready", connection.updatedAt);
        return { id: ready.id, status: ready.status, toolCount: tools.length };
      }
      throw error;
    }
    const stored = {
      sessionId: link.sessionId,
      qrCodeDataUrl: link.qrCodeDataUrl,
      expiresAt: link.expiresAt,
      instructions: definition.instructions,
      ...(link.sessionExpiresAt !== undefined ? { sessionExpiresAt: link.sessionExpiresAt } : {}),
      ...(link.challengeGeneration !== undefined ? { challengeGeneration: link.challengeGeneration } : {}),
    };
    const projected = publicDeviceLink({ deviceLink: stored });
    if (!projected ||
      (projected.sessionExpiresAt ?? projected.expiresAt) > Date.now() + 10 * 60_000)
      throw new Error("Connector returned an invalid device linking code.");
    const updated = await this.prisma.pluginConnection.updateMany({
      where: { id: connection.id, runtimeGeneration: connection.runtimeGeneration, updatedAt: connection.updatedAt },
      data: {
        credentials: toJson({ ...clearDeviceLinkState(connection.credentials), deviceLink: stored }),
        status: "needs_auth",
        accountIdentity: null,
        statusMessage: "Scan the code with your phone to link this account.",
        toolSnapshot: toJson(tools),
        lastCheckedAt: new Date(),
      },
    });
    if (!updated.count) throw new Error("Account setup changed during device linking.");
    deviceLinkResult(
      await this.transport.callHostTool(connection, definition.finishTool, {
        sessionId: link.sessionId,
      })
    );
    return { id: connection.id, status: "needs_auth", toolCount: 0 };
  }

  private readonly deviceLinkPolls = new Map<string, Promise<unknown>>();
  pollDeviceLink = (connectionId: string) =>
    serviceEffect(async () => {
      const prior = this.deviceLinkPolls.get(connectionId);
      if (prior) return prior;
      const pending = this.pollDeviceLinkAccount(connectionId);
      this.deviceLinkPolls.set(connectionId, pending);
      try {
        return await pending;
      } finally {
        if (this.deviceLinkPolls.get(connectionId) === pending)
          this.deviceLinkPolls.delete(connectionId);
      }
    });

  private async pollDeviceLinkAccount(connectionId: string) {
    const connection = await this.connectionOrThrow(connectionId);
    this.assertAvailable(connection);
    const definition = deviceLinkDefinition(connection);
    if (!definition || connection.status === "disconnected") return { pending: false };
    const link = jsonObject(jsonObject(connection.credentials).deviceLink);
    const recovering = jsonObject(connection.credentials).deviceRecoveryPending === true;
    // A working account can become unreachable while its computer restarts.
    // Its persisted keys may resume through the status tool, which never starts
    // approval. Interrupted approvals and explicit disconnects remain stopped.
    const resuming = connection.status === "error" &&
      connection.statusMessage?.startsWith("Local runtime unavailable:") === true &&
      !link.sessionId;
    if (connection.status !== "ready" && !link.sessionId && !recovering && !resuming) return { pending: false };
    if (connection.status !== "ready") {
      const runtime = await this.transport.stdioStatus(connectionId);
      if ((runtime.state === "stopped" && !resuming) || runtime.state === "error") {
        const credentials = clearDeviceLinkState(connection.credentials);
        await this.prisma.pluginConnection.updateMany({ where: { id: connectionId,
          runtimeGeneration: connection.runtimeGeneration, updatedAt: connection.updatedAt }, data: {
          credentials: toJson(credentials), status: "needs_auth", connectedAt: null,
          statusMessage: recovering
              ? "Connection interrupted. Connect again to continue."
              : "Device linking was interrupted. Connect again for a new code.",
        } });
        return { linked: false, interrupted: true };
      }
    }
    const status = deviceLinkResult(
      await this.transport.callHostTool(connection, definition.statusTool, {})
    );
    const transition = deviceLinkTransition(link, status);
    if (transition.kind === "stale")
      return { linked: false, stale: true };
    if (transition.kind === "ready") {
      if (connection.status !== "ready" || recovering)
        await this.markReady(connection, toolSnapshot(connection.toolSnapshot),
          "connection.ready",
          connection.updatedAt
        );
      return { linked: true };
    }
    if (transition.kind === "pending" && link.sessionId &&
      transition.linking !== false && !transition.authorizationError) {
      const next = deviceLinkChallenge(link, status);
      if (next) {
        const updated = await this.prisma.pluginConnection.updateMany({
          where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration,
            updatedAt: connection.updatedAt },
          data: {
            credentials: toJson({ ...jsonObject(connection.credentials), deviceLink: next }),
            lastCheckedAt: new Date(),
          },
        });
        if (!updated.count) return { linked: false, stale: true };
      }
    }
    if (transition.kind === "pending" && transition.recovering && !link.sessionId) {
      await this.prisma.pluginConnection.updateMany({
        where: {
          id: connectionId,
          runtimeGeneration: connection.runtimeGeneration,
          updatedAt: connection.updatedAt,
        },
        data: {
          credentials: toJson({
            ...clearDeviceLinkState(connection.credentials),
            deviceRecoveryPending: true,
          }),
          status: "error",
          connectedAt: null,
          lastCheckedAt: new Date(),
          statusMessage:
            "Connection interrupted. Reconnecting automatically; choose Connect if the device was revoked.",
        },
      });
      return { linked: false, recovering: true };
    }
    const expired = transition.kind === "expired";
    const interrupted = transition.kind === "pending" && transition.linking === false;
    const failed = transition.kind === "pending" && transition.authorizationError;
    if (expired || interrupted || failed || connection.status === "ready" ||
      recovering
    ) {
      if (link.sessionId)
        await this.transport
          .callHostTool(connection, definition.cancelTool, { sessionId: link.sessionId })
          .catch(() => {});
      const credentials = clearDeviceLinkState(connection.credentials);
      await this.prisma.pluginConnection.updateMany({
        where: {
          id: connectionId,
          runtimeGeneration: connection.runtimeGeneration,
          updatedAt: connection.updatedAt,
        },
        data: {
          credentials: toJson(credentials),
          status: "needs_auth",
          connectedAt: null,
          accountIdentity: null,
          statusMessage: expired
            ? "The code expired. Connect again for a new code."
            : interrupted
              ? "Device linking was interrupted. Connect again for a new code."
              : "Device linking is required. Connect again to continue.",
        },
      });
    }
    return { linked: false, expired };
  }

  disconnect = (connectionId: string) => serviceEffect(async () => {
    const existing = this.connectionStops.get(connectionId);
    if (existing) return existing;
    const pending = this.disconnectConnection(connectionId);
    this.connectionStops.set(connectionId, pending);
    try { return await pending; }
    finally { if (this.connectionStops.get(connectionId) === pending) this.connectionStops.delete(connectionId); }
  });

  cancelDeviceLink = (connectionId: string, sessionId: string) =>
    serviceEffect(async () => {
      await this.connectionStops.get(connectionId);
      const pending = this.disconnectConnection(connectionId, sessionId);
      this.connectionStops.set(connectionId, pending);
      try {
        return await pending;
      } finally {
        if (this.connectionStops.get(connectionId) === pending)
          this.connectionStops.delete(connectionId);
      }
    });

  private async disconnectConnection(connectionId: string, expectedDeviceSession?: string) {
      const connection = await this.prisma.pluginConnection.findUnique({
        where: { id: connectionId },
      });
      if (!connection) throw new ApiError(404, "connection_not_found", "Connection not found");
      const generation = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PluginConnection" WHERE id = ${connectionId}::uuid FOR UPDATE`;
      const current = await tx.pluginConnection.findUniqueOrThrow({ where: { id: connectionId } });
      if (
        expectedDeviceSession &&
        jsonObject(jsonObject(current.credentials).deviceLink).sessionId !== expectedDeviceSession
      )
        throw new ApiError(
          409,
          "plugin_connection_changed",
          "A newer linking session replaced this code. Refresh account settings."
        );
      const disconnected = await tx.pluginConnection.update({
          where: { id: connectionId },
          data: {
          credentials: toJson(clearDeviceLinkState(current.credentials)),
          status: "disconnected",
            statusMessage: null,
          accountIdentity: null,
            connectedAt: null,
            runtimeGeneration: { increment: 1 },
          },
        });
        await tx.pluginActivity.create({
          data: {
            installationId: connection.installationId,
            connectionId,
            kind: "connection.disconnected",
            summary: `Disconnected ${connection.name}`,
          },
        });
        await appendEvent(tx, "plugin.connection.disconnected", connectionId, {});
        return disconnected.runtimeGeneration;
      });
      // New explicit connects wait for this stop; a timed-out old request no
      // longer occupies the shared-start slot and is fenced on the computer.
      this.connectionStarts.delete(connectionId);
    try {
      await this.stopRuntime(connectionId, connection.transport, generation);
    } catch (error) {
      await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: generation },
        data: {
          status: "error",
          statusMessage:
            "Could not confirm the runtime stopped. Reconnect the computer and disconnect again.",
        },
      });
      throw error;
    }
    return { disconnected: true };
  }

  addAccount = (connectionId: string, aliasValue: string, reviewedAccountId?: string) =>
    serviceEffect(async () => {
      const alias = aliasValue.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,78}[A-Za-z0-9]$/.test(alias)) {
        throw new ApiError(
          400,
          "connection_alias_invalid",
          "Account alias must be 2–80 letters, numbers, spaces, dots, dashes, or underscores"
        );
      }
      const source = await this.connectionOrThrow(connectionId);
      if (reviewedAccountId) {
        const prior = await this.prisma.pluginConnection.findUnique({ where: { id: reviewedAccountId } });
        if (prior) {
          if (prior.installationId !== source.installationId || prior.connectorKey !== source.connectorKey || prior.alias !== alias)
            throw new ApiError(409, "plugin_connection_changed", "The account changed; start a new action");
          return { id: prior.id, alias: prior.alias, status: prior.status };
        }
      }
      const duplicate = await this.prisma.pluginConnection.findUnique({
        where: {
          installationId_connectorKey_alias: {
            installationId: source.installationId,
            connectorKey: source.connectorKey,
            alias,
          },
        },
      });
      if (duplicate) {
        throw new ApiError(409, "connection_alias_exists", "That account alias already exists");
      }
      const connectorDefinition = definitionFromManifest(
        source.installation.manifest
      )?.connections.find((entry) => entry.key === source.connectorKey);
      const sharedClient =
        connectorDefinition?.oauth?.shareClientCredentials === true
          ? (jsonObject(source.credentials).clientSecret ??
            jsonObject(source.configuration).clientSecret)
          : undefined;
      const account = await this.prisma.$transaction(async (tx) => {
        const created = await tx.pluginConnection.create({
          data: {
            ...(reviewedAccountId ? { id: reviewedAccountId } : {}),
            installationId: source.installationId,
            connectorKey: source.connectorKey,
            name: source.name,
            alias,
            transport: source.transport,
            authType: source.authType,
            endpoint: source.endpoint,
            configuration: toJson({
              ...connectorDefinition?.configuration,
              ...Object.fromEntries(
                Object.entries(jsonObject(source.configuration)).filter(
                  ([key]) => !["headers", "env", "clientSecret", "values"].includes(key)
                )
              ),
            }),
            credentials: toJson(sharedClient ? { clientSecret: sharedClient } : {}),
            status: source.authType === "none" ? "disconnected" : "needs_auth",
            statusMessage:
              source.authType === "none" ? null : "Authentication has not been configured.",
            toolSnapshot: toJson(toolSnapshot(source.toolSnapshot)),
          },
        });
        const tools = toolSnapshot(source.toolSnapshot);
        if (tools.length) {
        }
        await tx.pluginActivity.create({
          data: {
            installationId: source.installationId,
            connectionId: created.id,
            kind: "connection.created",
            summary: `Added ${source.name} account “${alias}”`,
          },
        });
        await appendEvent(tx, "plugin.connection.created", created.id, { alias });
        return created;
      });
      return { id: account.id, alias: account.alias, status: account.status };
    });

  renameAccount = (connectionId: string, aliasValue: string) =>
    serviceEffect(async () => {
      const connection = await this.connectionOrThrow(connectionId);
      const alias = validAlias(aliasValue);
      const updated = await this.prisma.pluginConnection.update({
        where: { id: connectionId },
        data: { alias },
      }).catch((cause: unknown) => {
        if (cause && typeof cause === "object" && "code" in cause && cause.code === "P2002")
          throw new ApiError(409, "connection_alias_exists", "That account alias already exists");
        throw cause;
      });
      await this.prisma.pluginActivity.create({
        data: {
          installationId: connection.installationId,
          connectionId,
          kind: "connection.renamed",
          summary: `Renamed ${connection.alias} to ${alias}`,
        },
      });
      return { id: updated.id, alias: updated.alias };
    });

  removeAccount = (connectionId: string) =>
    serviceEffect(async () => {
      await this.connectionStops.get(connectionId);
      const pending = this.removeAccountNow(connectionId);
      this.connectionStops.set(connectionId, pending);
      try {
        return await pending;
      } finally {
        if (this.connectionStops.get(connectionId) === pending)
          this.connectionStops.delete(connectionId);
      }
    });

  private async removeAccountNow(connectionId: string) {
    const connection = await this.connectionOrThrow(connectionId);
    const siblings = await this.prisma.pluginConnection.count({ where: {
      installationId: connection.installationId, connectorKey: connection.connectorKey,
    } });
    // This durable gate covers other server instances and survives a failed cleanup.
    const removing = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "PluginConnection" WHERE id = ${connectionId}::uuid FOR UPDATE`;
      const current = await tx.pluginConnection.findUniqueOrThrow({ where: { id: connectionId } });
      const credentials = { ...clearDeviceLinkState(current.credentials), stateRemovalPending: true };
      return tx.pluginConnection.update({ where: { id: connectionId }, data: {
        runtimeGeneration: { increment: 1 }, credentials: toJson(credentials),
        status: "disconnected", connectedAt: null, accountIdentity: null,
      } });
    });
    await this.stopRuntime(connectionId, connection.transport, removing.runtimeGeneration);
    await this.removePersistentAccount(connectionId);
    if (siblings <= 1) {
      await this.prisma.pluginConnection.update({ where: { id: connectionId }, data: {
        alias: "default", credentials: toJson({}),
        configuration: toJson(Object.fromEntries(Object.entries(jsonObject(connection.configuration)).filter(
          ([key]) => !["env", "headers", "clientSecret", "values"].includes(key)
        ))),
        status: connection.authType === "none" ? "disconnected" : "needs_auth",
        statusMessage: connection.authType === "none" ? null : "Authentication has not been configured.", connectedAt: null,
      } });
      return { removed: true, reset: true };
    }
    await this.prisma.pluginConnection.delete({ where: { id: connectionId } });
    return { removed: true };
  }

  private async removePersistentAccount(connectionId: string) {
    const connection = await this.connectionOrThrow(connectionId);
    const connector = definitionFromManifest(connection.installation.manifest)?.connections.find(c => c.key === connection.connectorKey);
    if (!connector?.persistentState) return;
    // Provider revocation may require the phone. Local deletion never launches a new process.
    await this.transport.forgetRuntime(connectionId, connection.runtimeGeneration);
  }

  setInstructions = (connectionId: string, instructionsValue: string) =>
    serviceEffect(async () => {
      const instructions = instructionsValue.trim();
      const connection = await this.connectionOrThrow(connectionId);
      await this.prisma.pluginConnection.update({
        where: { id: connectionId },
        data: { instructions },
      });
      await this.prisma.pluginActivity.create({
        data: {
          installationId: connection.installationId,
          connectionId,
          kind: "connection.instructions_updated",
          summary: instructions
            ? `Updated instructions for ${connection.name}`
            : `Cleared instructions for ${connection.name}`,
        },
      });
      return { id: connectionId, instructions };
    });

  private readonly connectionRestarts = new Map<string, ReturnType<PluginService["restartConnection"]>>();

  restart = (connectionId: string, sessionId: string | null = null) =>
    serviceEffect(async () => {
      const existing = this.connectionRestarts.get(connectionId);
      if (existing) return existing;
      const pending = this.restartConnection(connectionId, sessionId);
      this.connectionRestarts.set(connectionId, pending);
      try { return await pending; }
      finally { if (this.connectionRestarts.get(connectionId) === pending) this.connectionRestarts.delete(connectionId); }
    });

  /** Apply plugin updates this release ships; returns the connections to reconnect once the computer is up. */
  updateReleasedPlugins = async (): Promise<string[]> => {
    const updated = await Effect.runPromise(this.management.updateReleased());
    for (const plugin of updated)
      console.log(`Updated plugin ${plugin.key} ${plugin.from} -> ${plugin.to} with this OpenTeam release`);
    return updated.flatMap((plugin) => plugin.reconnect);
  };

  /** Reconnect in the background; a failure stays visible on the connection instead of blocking startup. */
  reconnect = async (connectionIds: string[]): Promise<void> => {
    for (const id of connectionIds)
      await Effect.runPromise(this.connect(id)).catch((error) =>
        console.warn(`Reconnecting plugin connection ${id} failed`, error instanceof Error ? error.message : error)
      );
  };

  private async restartConnection(connectionId: string, sessionId: string | null) {
      await this.connectionStops.get(connectionId);
      const connection = await this.connectionOrThrow(connectionId);
      const updated = await this.prisma.pluginConnection.updateMany({
        where: { id: connectionId, runtimeGeneration: connection.runtimeGeneration },
        data: { runtimeGeneration: { increment: 1 },
          credentials: toJson(clearDeviceLinkState(connection.credentials)) },
      });
      if (!updated.count) throw new ApiError(409, "plugin_connection_changed", "Connection setup changed while restarting");
      await this.stopRuntime(connectionId, connection.transport, connection.runtimeGeneration + 1);
      this.connectionStarts.delete(connectionId);
      if ((await this.connectionOrThrow(connectionId)).runtimeGeneration !== connection.runtimeGeneration + 1)
        throw new ApiError(409, "plugin_connection_changed", "Connection setup changed while restarting");
      return Effect.runPromise(this.connect(connectionId, sessionId));
  }

  dynamicNamespaces = forwardServiceMethod(() => this.queries.dynamicNamespaces);

  invoke = (request: Parameters<PluginInvocations["invoke"]>[0], signal?: AbortSignal) => this.invocations.invoke(request, signal);

  private async executeInvocation(callId: string, signal?: AbortSignal): Promise<unknown> {
    return this.transport.executeInvocation(callId, signal);
  }

  skillInstructions = forwardServiceMethod(() => this.queries.skillInstructions);

  /** Server-initiated connector call (event polls); never exposed to Bots. */
  callHostTool = (
    connection: PollableConnection,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> => this.transport.callHostTool(connection, toolName, args);

  close = async (): Promise<void> => {
    clearInterval(this.healthTimer);
    await this.http.closeAll();
  };

  private connectionOrThrow = async (connectionId: string) => {
    const connection = await this.prisma.pluginConnection.findUnique({
      where: { id: connectionId },
      include: { installation: WITHOUT_PLUGIN_PACKAGE },
    });
    if (!connection) throw new ApiError(404, "connection_not_found", "Connection not found");
    return withPluginManifest(this.prisma, connection);
  };

  private httpOptions(connection: {
    id: string;
    connectorKey: string;
    endpoint: string | null;
    authType: string;
    configuration: Prisma.JsonValue;
    credentials: Prisma.JsonValue;
    runtimeGeneration?: number;
  }) {
    return this.transport.httpOptions(connection);
  }

  private async markReady(
    connection: {
      id: string;
      installationId: string;
      name: string;
      runtimeGeneration: number;
      installation: { pluginKey: string };
    },
    tools: PluginToolDefinition[],
    activityKind = "connection.ready",
    expectedUpdatedAt?: Date
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PluginConnection" WHERE id = ${connection.id}::uuid FOR UPDATE`;
      const current = await tx.pluginConnection.findUnique({
        where: { id: connection.id },
        include: { installation: WITHOUT_PLUGIN_PACKAGE },
      });
      if (!current || current.runtimeGeneration !== connection.runtimeGeneration ||
        (expectedUpdatedAt && current.updatedAt.getTime() !== expectedUpdatedAt.getTime())
      )
        throw new ApiError(
          409,
          "plugin_connection_changed",
          "Connection setup changed while connecting. Try again with the current settings."
        );
      this.assertAvailable(current);
      const value = await tx.pluginConnection.update({
        where: { id: connection.id },
        data: {
          credentials: toJson(clearDeviceLinkState(current.credentials)),
          status: "ready",
          statusMessage: null,
          connectedAt: new Date(),
          lastCheckedAt: new Date(),
          toolSnapshot: toJson(tools),
        },
      });
      await tx.pluginActivity.create({
        data: {
          installationId: connection.installationId,
          connectionId: connection.id,
          kind: activityKind,
          summary: `Connected ${connection.name}`,
          metadata: { toolCount: tools.length },
        },
      });
      await appendEvent(tx, "plugin.connection.ready", connection.id, {
        pluginKey: connection.installation.pluginKey,
        toolCount: tools.length,
      });
      return value;
    });
  }

  private assertAvailable(connection: { installation: { status: string } }) {
    if (
      !["installed", "disabled"].includes(connection.installation.status)
    )
      throw new ApiError(403, "plugin_disabled", "This plugin is not installed");
  }

  private validateConfiguration(connection: {
    connectorKey: string;
    endpoint: string | null;
    configuration: Prisma.JsonValue;
    credentials: Prisma.JsonValue;
    installation: { manifest: Prisma.JsonValue };
  }) {
    const plugin = definitionFromManifest(connection.installation.manifest);
    const config = runtimeConfiguration(connection);
    const credentials = jsonObject(connection.credentials);
    if (plugin) {
      const values = {
        ...jsonObject(config.values),
        ...jsonObject(credentials.values),
        ...(credentials.bearerToken ? { token: credentials.bearerToken } : {}),
        ...(config.clientId ? { clientId: config.clientId } : {}),
        ...(config.clientSecret ? { clientSecret: config.clientSecret } : {}),
        ...(config.scope ? { scope: config.scope } : {}),
      };
      const fields = fieldsForConnector(plugin, connection.connectorKey);
      try {
        validateValues(
          fields,
          Object.fromEntries(
            Object.entries(values).filter(([key]) => fields.some((field) => field.key === key))
          )
        );
      } catch (error) {
        throw new ApiError(
          409,
          "plugin_configuration_required",
          error instanceof Error ? error.message : "Complete connection setup"
        );
      }
    }
    if (hasPlaceholder(config) || hasPlaceholder(runtimeEndpoint(connection)))
      throw new ApiError(
        409,
        "plugin_configuration_required",
        "Complete the connection setup fields first"
      );
  }

  /**
   * Remote MCP servers can change their tools without announcing it (a setting or an
   * upgrade on their side). The health check lists ready remote accounts every few
   * minutes, and a bot that misses a tool asks for a fresh catalog, which lists them
   * again if their last check is over a minute old.
   */
  refreshRemoteTools = async (maxAgeMs = REMOTE_TOOL_REFRESH_INTERVAL_MS): Promise<void> => {
    const checkedBefore = new Date(Date.now() - maxAgeMs);
    const connections = await this.prisma.pluginConnection.findMany({
      where: {
        transport: "http",
        status: "ready",
        installation: { status: "installed" },
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: checkedBefore } }],
      },
      include: { installation: WITHOUT_PLUGIN_PACKAGE },
    }).then((rows) => withPluginManifests(this.prisma, rows));
    await Promise.all(connections.map(async (connection) => {
      if (!connection.endpoint || deviceLinkDefinition(connection)) return;
      // Claim this account's check first, so concurrent refreshes list it once.
      const claimed = await this.prisma.pluginConnection.updateMany({
        where: { id: connection.id, runtimeGeneration: connection.runtimeGeneration, status: "ready",
          OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: checkedBefore } }] },
        // Keep updatedAt: account edits fence on it, and a check is not an edit.
        data: { lastCheckedAt: new Date(), updatedAt: connection.updatedAt },
      });
      if (!claimed.count) return;
      try {
        const tools = await Promise.race([
          this.http.discover(connection.id, this.httpOptions(connection)),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Tool refresh timed out")), REMOTE_TOOL_REFRESH_TIMEOUT_MS).unref()),
        ]);
        if (canonicalJson(tools) !== canonicalJson(connection.toolSnapshot))
          await this.markReady(connection, tools, "connection.tools_changed");
      } catch (error) {
        // A rejected sign-in marks the account as needing sign-in. Anything else keeps
        // the last known tools: the next call reports its own failure.
        await this.transport.recoverHttpAuthorization(connection, error).catch(() => {});
      }
    }));
  };

  private remoteRefreshRunning = false;
  private async refreshRemoteToolsInBackground(): Promise<void> {
    if (this.remoteRefreshRunning) return;
    this.remoteRefreshRunning = true;
    try {
      await this.refreshRemoteTools(REMOTE_TOOL_BACKGROUND_INTERVAL_MS);
    } catch {
      /* A transient database outage is retried on the next health check. */
    } finally {
      this.remoteRefreshRunning = false;
    }
  }

  private async refreshLocalConnections(): Promise<void> {
    if (this.healthCheckRunning) return;
    this.healthCheckRunning = true;
    try {
      const connections = await this.prisma.pluginConnection.findMany({
        where: {
          transport: "stdio",
          installation: { status: "installed" },
          OR: [
            { status: "ready" },
            { status: "error", statusMessage: { startsWith: "Local runtime unavailable:" } },
            { status: "error", credentials: { path: ["deviceRecoveryPending"], equals: true } },
            { status: "needs_auth", statusMessage: { startsWith: "Local runtime starting:" } },
            {
              status: "needs_auth",
              credentials: { path: ["deviceLink", "sessionId"], not: Prisma.DbNull },
            },
          ],
        },
        include: { installation: WITHOUT_PLUGIN_PACKAGE },
      }).then((rows) => withPluginManifests(this.prisma, rows));
      for (const connection of connections) {
        // Native discovery authenticates and may open a consent prompt. A background
        // health check must not request access after the user locks the provider.
        if (jsonObject(connection.configuration).runtime === "desktop") continue;
        try {
          if (deviceLinkDefinition(connection)) {
            await Effect.runPromise(this.pollDeviceLink(connection.id));
            continue;
          }
          // Discovery can spawn an OAuth bridge and open a browser. Background
          // health checks only observe the existing runtime; retries are explicit.
          const runtime = await this.transport.stdioStatus(connection.id).catch(() => null);
          const current = await this.connectionOrThrow(connection.id);
          if (current.updatedAt.getTime() !== connection.updatedAt.getTime()) continue;
          if (!runtime) {
            // While the computer is down, only a working connection changes state,
            // so a pending sign-in or an earlier failure keeps its own reason.
            if (current.status === "ready") await this.prisma.pluginConnection.updateMany({
              where: { id: connection.id, updatedAt: connection.updatedAt },
              data: { status: "error", statusMessage: COMPUTER_UNREACHABLE_MESSAGE, lastCheckedAt: new Date() },
            });
            continue;
          }
          if (runtime.state === "starting") {
            if (current.status !== "needs_auth") await this.prisma.pluginConnection.updateMany({
              where: { id: connection.id, updatedAt: connection.updatedAt },
              data: { status: "needs_auth", statusMessage: "Local runtime starting: Complete any browser sign-in prompt. Reconnect to retry.", lastCheckedAt: new Date() },
            });
            continue;
          }
          if (runtime.state === "stopped") {
            // A restart or plugin update stopped this process. A connection that was
            // working starts on its next call; calls never retry a failed start.
            if (current.status === "ready") continue;
            if (
              current.statusMessage === STOPPED_RUNTIME_MESSAGE ||
              current.statusMessage === COMPUTER_UNREACHABLE_MESSAGE
            ) {
              await this.markReady(current, toolSnapshot(current.toolSnapshot), "connection.resumed");
              continue;
            }
            // A process that failed before the restart keeps its reason.
            if (current.status !== "needs_auth") continue;
            throw new Error("Sign-in was interrupted when the computer restarted. Reconnect to try again.");
          }
          if (runtime.state !== "ready")
            throw new Error(runtime.error ?? "MCP process is not connected. Reconnect to try again.");
          const tools = runtime.tools;
          if (
            current.status !== "ready" ||
            canonicalJson(tools) !== canonicalJson(current.toolSnapshot)
          )
            await this.markReady(current, tools, "connection.tools_changed");
        } catch (error) {
          const message = String(
            redactConnectionSecrets(
              error instanceof Error ? error.message : String(error),
              connection
            )
          );
          const authFailure = message.startsWith("Authentication failed:");
          await this.prisma.pluginConnection.updateMany({
            where: { id: connection.id, updatedAt: connection.updatedAt },
            data: {
              status: authFailure ? "needs_auth" : "error",
              statusMessage: authFailure ? message.slice(0, 1500) : `Local runtime unavailable: ${message.slice(0, 1500)}`,
              lastCheckedAt: new Date(),
            },
          });
        }
      }
    } catch {
      /* A transient database outage is retried on the next health check. */
    } finally {
      this.healthCheckRunning = false;
    }
  }

  private async discoverStdio(connection: {
    id: string;
    configuration: Prisma.JsonValue;
    runtimeGeneration?: number;
  }): Promise<PluginToolDefinition[]> {
    return this.transport.discoverStdio(connection);
  }

  private async stopRuntime(connectionId: string, transport: string, generation?: number): Promise<void> {
    return this.transport.stopRuntime(connectionId, transport, generation);
  }
}

export { boundPluginResult } from "./plugin/values";
