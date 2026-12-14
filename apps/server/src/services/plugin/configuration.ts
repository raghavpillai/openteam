import { oauthCallbackMode, MANUAL_OAUTH_REDIRECT } from "../../plugins/oauth-callback";
import {
  ApiError,
  type PluginConfigurationInput,
  type PluginConfigurationView,
} from "@openteam/contracts";
import type { Prisma, PrismaClient } from "@openteam/db";
import { WITHOUT_PLUGIN_PACKAGE, withPluginManifest } from "@openteam/messaging";
import {
  applySecretEdits,
  assertComputerMcpRuntime,
  fieldsForConnector,
  isSecretKey,
  validateValues,
  validateMcpUrl,
  type PluginField,
} from "@openteam/plugin-sdk";
import { serviceEffect, toJson } from "../service-utils";
import { loadConnectionNamespaces } from "./namespaces";
import { clearDeviceLinkState } from "./device-link";
import {
  definitionFromManifest,
  connectionConfigured,
  connectionSetupPhase,
  jsonObject,
  oauthRedirectUrl,
  stringArray,
  stringRecord,
  runtimeEndpoint,
  hasPlaceholder,
} from "./values";

const authenticationFields = (auth: string): PluginField[] =>
  auth === "token"
    ? [{ key: "token", label: "Access token", required: false, secret: true }]
    : auth === "oauth"
      ? [
          { key: "clientId", label: "OAuth client ID", required: false, secret: false },
          { key: "clientSecret", label: "OAuth client secret", required: false, secret: true },
          { key: "scope", label: "OAuth scopes", required: false, secret: false },
        ]
      : [];

/** Setup values a person typed are a bad request, not a server failure. */
const checkSetup = <T>(validate: () => T): T => {
  try {
    return validate();
  } catch (error) {
    throw new ApiError(400, "plugin_setup_invalid", (error as Error).message);
  }
};

const usesUrlField = (endpoint: string | undefined, fields: readonly PluginField[]): boolean =>
  fields.some(field => field.format === "mcp-url" && endpoint === `\${${field.key}}`);

export class PluginConfiguration {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly publicUrl: string,
    private readonly stop: (id: string, transport: string) => Promise<void>
  ) {}

  private async connection(id: string) {
    const row = await this.prisma.pluginConnection.findUnique({
      where: { id },
      include: { installation: WITHOUT_PLUGIN_PACKAGE },
    });
    if (!row) throw new ApiError(404, "connection_not_found", "Connection not found");
    const connection = await withPluginManifest(this.prisma, row);
    const plugin = definitionFromManifest(connection.installation.manifest);
    const connector = plugin?.connections.find((entry) => entry.key === connection.connectorKey);
    const declared = plugin ? fieldsForConnector(plugin, connection.connectorKey) : [];
    const fields = [
      ...new Map(
        [...authenticationFields(connection.authType), ...declared].map((field) => [
          field.key,
          field,
        ])
      ).values(),
    ];
    return { connection, plugin, connector, fields };
  }

  get = (id: string) =>
    serviceEffect(async (): Promise<PluginConfigurationView> => {
      const { connection, connector, plugin, fields } = await this.connection(id);
      const config = jsonObject(connection.configuration);
      assertComputerMcpRuntime(config);
      const credentials = jsonObject(connection.credentials);
      const values: Record<string, unknown> = {
        ...jsonObject(config.values),
        ...(typeof config.clientId === "string" ? { clientId: config.clientId } : {}),
        ...(typeof config.scope === "string" ? { scope: config.scope } : {}),
      };
      return {
        connectionId: id,
        namespace: (await loadConnectionNamespaces(this.prisma)).get(id)!,
        endpoint: usesUrlField(connector?.endpoint, fields) ? runtimeEndpoint(connection) : connection.endpoint,
        command: typeof config.command === "string" ? config.command : null,
        runtime: "computer",
        args: stringArray(config.args),
        cwd: typeof config.cwd === "string" ? config.cwd : null,
        fields,
        values: Object.fromEntries(
          fields
            .filter((field) => !field.secret && values[field.key] !== undefined)
            .map((field) => [field.key, values[field.key]])
        ) as PluginConfigurationView["values"],
        configuredSecrets: [
          ...new Set([
            ...Object.keys(jsonObject(credentials.values)),
            ...(credentials.bearerToken ? ["token"] : []),
            ...(credentials.clientSecret || config.clientSecret ? ["clientSecret"] : []),
          ]),
        ],
        headerNames: [
          ...new Set([
            ...Object.keys(jsonObject(config.headers)),
            ...Object.keys(jsonObject(credentials.headers)),
          ]),
        ],
        environmentNames: [
          ...new Set([
            ...Object.keys(jsonObject(config.env)),
            ...Object.keys(jsonObject(credentials.env)),
          ]),
        ],
        setup:
          connector?.setup ??
          (plugin?.setup?.connectionKey === connection.connectorKey ? plugin.setup : null),
        callbackUrl: oauthRedirectUrl(this.publicUrl, id),
        oauthCallbackMode: (["desktop", "server", "manual"].includes(String(config.oauthCallbackMode)) ? config.oauthCallbackMode : "auto") as PluginConfigurationView["oauthCallbackMode"],
        resolvedOAuthCallbackMode: oauthCallbackMode(this.publicUrl, config),
        manualCallbackUrl: MANUAL_OAUTH_REDIRECT,
        manualCallbackSupported: connector?.oauth?.supportsLoopbackRedirect !== false,
        setupPhase: connectionSetupPhase(connection, plugin),
        oauthLoopbackPort: typeof config.oauthLoopbackPort === "number" ? config.oauthLoopbackPort : 0,
        tokenEndpointAuthMethod: String(
          config.tokenEndpointAuthMethod ??
            connector?.oauth?.tokenEndpointAuthMethod ??
            (credentials.clientSecret || config.clientSecret ? "client_secret_post" : "none")
        ),
      };
    });

  save = (id: string, input: PluginConfigurationInput) =>
    serviceEffect(async () => {
      const { connection, fields, plugin, connector } = await this.connection(id);
      const config = { ...jsonObject(connection.configuration) };
      let credentials = { ...jsonObject(connection.credentials) };
      if (credentials.stateRemovalPending === true)
        throw new ApiError(409, "plugin_account_removal_pending", "Account removal must finish before changing configuration.");
      if (input.values) {
        const validated = checkSetup(() => validateValues(fields, input.values!, false));
        // Compact setup clients can submit an empty advanced scope field. Keep the
        // installed provider's required scopes instead of generating invalid OAuth.
        const setup = connector?.setup ??
          (plugin?.setup?.connectionKey === connection.connectorKey ? plugin.setup : null);
        if (typeof validated.scope === "string" && !validated.scope.trim() && setup?.requiredScopes.length) {
          validated.scope = setup.requiredScopes.join(" ");
        }
        const publicValues = { ...jsonObject(config.values) };
        const secretValues = { ...stringRecord(credentials.values) };
        for (const [key, value] of Object.entries(validated)) {
          if (fields.find((field) => field.key === key)?.secret) secretValues[key] = String(value);
          else publicValues[key] = value;
        }
        config.values = publicValues;
        credentials.values = secretValues;
      }
      if (input.secrets) {
        for (const key of Object.keys(input.secrets))
          if (!fields.some((field) => field.key === key && field.secret))
            throw new ApiError(400, "unknown_secret", `Unknown secret field: ${key}`);
        credentials.values = applySecretEdits(
          {
            ...stringRecord(credentials.values),
            ...(typeof credentials.bearerToken === "string"
              ? { token: credentials.bearerToken }
              : {}),
            ...(typeof credentials.clientSecret === "string"
              ? { clientSecret: credentials.clientSecret }
              : {}),
            ...(typeof config.clientSecret === "string"
              ? { clientSecret: config.clientSecret }
              : {}),
          },
          input.secrets
        );
      }
      const secretValues = jsonObject(credentials.values);
      if (input.secrets?.token || secretValues.token) {
        if (secretValues.token) credentials.bearerToken = secretValues.token;
        else delete credentials.bearerToken;
      }
      if (input.secrets?.clientSecret || secretValues.clientSecret) {
        if (secretValues.clientSecret) credentials.clientSecret = secretValues.clientSecret;
        else delete credentials.clientSecret;
        delete config.clientSecret;
      }
      const values = jsonObject(config.values);
      if (values.clientId !== undefined) config.clientId = values.clientId;
      if (values.scope !== undefined) config.scope = values.scope;
      for (const [key, value] of Object.entries({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
        oauthCallbackMode: input.oauthCallbackMode,
        oauthLoopbackPort: input.oauthLoopbackPort,
      }))
        if (value !== undefined) config[key] = value;
      for (const key of ["headers", "env"] as const) {
        // Header and environment values are always treated as credentials, regardless of their names.
        if (input[key] !== undefined) {
          credentials[key] = input[key];
          delete config[key];
        }
      }
      let endpoint = connection.endpoint;
      assertComputerMcpRuntime({ ...config, env: { ...jsonObject(config.env), ...jsonObject(credentials.env) } });
      if (input.endpoint !== undefined && input.endpoint !== connection.endpoint && input.endpoint !== runtimeEndpoint(connection)) {
        const url = new URL(input.endpoint);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
          throw new ApiError(
            400,
            "mcp_url_invalid",
            "Use an HTTP(S) URL without embedded credentials"
          );
        endpoint = url.toString();
      }
      if (usesUrlField(connector?.endpoint, fields)) {
        const resolved = runtimeEndpoint({
          endpoint,
          configuration: toJson(config) as Prisma.JsonValue,
          credentials: toJson(credentials) as Prisma.JsonValue,
        });
        if (resolved && !hasPlaceholder(resolved)) checkSetup(() => validateMcpUrl(resolved));
      }
      const changed =
        JSON.stringify(config) !== JSON.stringify(connection.configuration) ||
        JSON.stringify(credentials) !== JSON.stringify(connection.credentials) ||
        endpoint !== connection.endpoint;
      if (changed) {
        credentials = clearDeviceLinkState(credentials);
        delete credentials.oauth;
        await this.stop(id, connection.transport);
        const updated = await this.prisma.pluginConnection.updateMany({
          // Stop may await another service's removal/reconnect. Never overwrite
          // its durable credentials or generation with the pre-stop snapshot.
          where: { id, runtimeGeneration: connection.runtimeGeneration, installation: { status: "installed" } },
          data: {
            endpoint,
            configuration: toJson(config),
            credentials: toJson(credentials),
            runtimeGeneration: { increment: 1 },
            status: "disconnected",
            statusMessage: null,
            accountIdentity: null,
          },
        });
        if (updated.count !== 1)
          throw new ApiError(409, "plugin_configuration_stale", "This account changed while saving. Refresh its settings and try again.");
      }
      return { id, configured: connectionConfigured({ ...connection, configuration: config, credentials }, plugin) };
    });
}
