import { publicDeviceLink } from "./device-link";
import { rankPluginsLexically } from "@openteam/contracts/reference-formatters";
import { PLUGIN_WORKFLOW_HOST_CONTEXT } from "@openteam/contracts/plugin-workflows";
import { pluginDynamicNamespaces } from "@openteam/contracts/plugin-namespaces";
import type {
  PluginActivityView,
  PluginConnectionStatusesView,
  PluginDynamicNamespace,
  PluginInstallView,
  PluginSettingsView,
} from "@openteam/contracts";
import {
  ApiError,
  PLUGIN_BOT_ACCESS_PAGE_SIZE,
  PLUGIN_BOT_ACCESS_QUERY_MAX_LENGTH,
  PLUGIN_CONNECTION_ID_MAX_LENGTH,
  PLUGIN_CONNECTION_STATUS_MAX_IDS,
} from "@openteam/contracts";
import { Prisma, type PrismaClient } from "@openteam/db";
import { WITHOUT_PLUGIN_PACKAGE, withPluginManifests, withPluginPackages } from "@openteam/messaging";
import type { PluginDefinition } from "@openteam/plugin-sdk";
import { loadConnectionNamespaces } from "./namespaces";
import { serviceEffect } from "../service-utils";
import { backfillManifestDigest, listedManifests, storedManifestDigest } from "./manifests";
import {
  catalogView,
  connectionConfigured,
  connectionSetupPhase,
  connectionCallbackMode,
  connectionView,
  oauthAuthorizationExpiry,
  definitionFromManifest,
  jsonObject,
  namespaceName,
  publicTools,
  toolSnapshot,
} from "./values";
import { pluginSecretOwner } from "../process-secrets";
import { accountDetails } from "./account-details";

export class PluginQueries {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly catalog: () => Promise<PluginDefinition[]>,
    private readonly definition: (pluginKey: string) => Promise<PluginDefinition | undefined>,
    private readonly publicUrl: string
  ) {}
  /** Installations as listings show them: package files stay in Postgres and the digest is the stored one. */
  private listedInstalls = async () => {
    const manifests = await listedManifests(this.prisma);
    const installs = await this.prisma.pluginInstallation.findMany({
      where: { id: { in: [...manifests.keys()] } },
      omit: { manifest: true, previousManifest: true },
      include: { connections: true },
      orderBy: { installedAt: "desc" },
    });
    const listed = [];
    for (const install of installs) {
      const stored = manifests.get(install.id);
      if (!stored) continue;
      // Installed by an older server: one manifest at a time, so a first listing reads a single package at once.
      const packageDigest =
        storedManifestDigest(stored.sourceDigest) ?? (await backfillManifestDigest(this.prisma, install.id));
      if (packageDigest !== undefined) listed.push({ ...install, manifest: stored.manifest, packageDigest });
    }
    return listed;
  };

  settings = () =>
    serviceEffect(async (): Promise<PluginSettingsView> => {
      const [catalog, installs, botCount, activity, pluginSecrets] = await Promise.all([
        this.catalog(),
        this.listedInstalls(),
        this.prisma.bot.count({ where: { status: { not: "archived" } } }),
        this.prisma.pluginActivity.findMany({
          include: { installation: { select: { pluginKey: true } } },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        this.prisma.processSecret.findMany({
          where: { ownerKey: { startsWith: "plugin:" } },
          select: { ownerKey: true, name: true },
        }),
      ]);
      const installedKeys = new Set(installs.map((install) => install.pluginKey));
      return {
        catalog: catalog.map((plugin) => catalogView(plugin, installedKeys.has(plugin.key))),
        installs: installs.map(
          (install): PluginInstallView => ({
            packageDigest: install.packageDigest,
            catalog: definitionFromManifest(install.manifest)
              ? catalogView(definitionFromManifest(install.manifest)!, true)
              : undefined,
            id: install.id,
            pluginKey: install.pluginKey,
            version: install.version,
            name: install.name,
            description: install.description,
            publisher: install.publisher,
            status: install.status,
            installedAt: install.installedAt.toISOString(),
            hasSkills: Boolean(definitionFromManifest(install.manifest)?.components.some(kind=>kind!=="mcp")),
            configuredEnvironment: pluginSecrets
              .filter((secret) => secret.ownerKey === pluginSecretOwner(install.pluginKey))
              .map((secret) => secret.name),
            connections: install.connections.map((connection) => {
              const definition = definitionFromManifest(install.manifest);
              return {
                ...connectionView(this.publicUrl, install.pluginKey, connection, definition),
                accountDetails: accountDetails(install.pluginKey, connection, definition),
              };
            }),
          })
        ),
        botCount,
        activity: activity.map(
          (entry): PluginActivityView => ({
            id: entry.id,
            pluginKey: entry.installation?.pluginKey ?? null,
            connectionId: entry.connectionId,
            botId: entry.botId,
            kind: entry.kind,
            summary: entry.summary,
            createdAt: entry.createdAt.toISOString(),
          })
        ),
      };
    });

  pollConnectionStatuses = (connectionIds: readonly string[]) =>
    serviceEffect(async (): Promise<PluginConnectionStatusesView> => {
      const ids = [
        ...new Set(
          connectionIds.filter(
            (id) => id.length > 0 && id.length <= PLUGIN_CONNECTION_ID_MAX_LENGTH
          )
        ),
      ].slice(0, PLUGIN_CONNECTION_STATUS_MAX_IDS);
      if (ids.length === 0) return { connections: [] };
      return {
        connections:
          // Project only provider setup metadata, never package files/artwork on frequent polls.
          (
            await this.prisma.$queryRaw<Array<{
            id: string;
            authType: string;
            connectorKey: string;
            pluginKey: string;
            endpoint: string | null;
            transport: string;
            accountIdentity: string | null;
            status: PluginConnectionStatusesView["connections"][number]["status"];
            statusMessage: string | null;
            configuration: Prisma.JsonValue;
            credentials: Prisma.JsonValue;
            toolSnapshot: Prisma.JsonValue;
            updatedAt: Date;
            manifest: Prisma.JsonValue;
          }>>(Prisma.sql`
            SELECT c."id", c."authType", c."connectorKey", c."status", c."statusMessage",
              c."configuration", c."credentials", c."toolSnapshot", c."updatedAt",
              c."transport", c."endpoint", c."accountIdentity", i."pluginKey",
              jsonb_build_object(
                'key', i."pluginKey", 'name', i."name", 'skills', '[]'::jsonb,
                'setup', i."manifest"->'setup', 'setupFields', i."manifest"->'setupFields',
                'connections', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                  'key', connector->'key', 'oauth', connector->'oauth', 'setup', connector->'setup', 'deviceLink', connector->'deviceLink'
                )) FROM jsonb_array_elements(i."manifest"->'connections') connector
                  WHERE connector->>'key' = c."connectorKey"), '[]'::jsonb)
              ) AS "manifest"
            FROM "PluginConnection" c JOIN "PluginInstallation" i ON i."id" = c."installationId"
            WHERE c."id" IN (${Prisma.join(ids)}) ORDER BY c."id"
          `)
        ).map((connection) => {
          const definition = definitionFromManifest(connection.manifest);
          return {
            id: connection.id,
            revision: connection.updatedAt.toISOString(),
            accountDetails: accountDetails(connection.pluginKey, connection, definition),
            status: connection.status,
            statusMessage: connection.statusMessage,
            authorizationUrl:
              typeof jsonObject(jsonObject(connection.credentials).oauth).authorizationUrl ===
              "string"
                ? String(jsonObject(jsonObject(connection.credentials).oauth).authorizationUrl)
                : null,
            authorizationExpiresAt: oauthAuthorizationExpiry(connection.credentials),
            ...(definition?.connections.find(
              (c) => c.key === connection.connectorKey
            )?.deviceLink
              ? { deviceLink: publicDeviceLink(connection.credentials) }
              : {}),
            oauthCallbackMode: connectionCallbackMode(this.publicUrl, connection),
            setupPhase: connectionSetupPhase(connection, definition),
            configured: connectionConfigured(connection, definition),
            tools: publicTools(connection.toolSnapshot),
          };
        }),
      };
    });

  searchCatalog = async (queryValue: string): Promise<unknown> => {
    const query = queryValue.trim().toLowerCase();
    const installed = new Set(
      (await this.prisma.pluginInstallation.findMany({ select: { pluginKey: true } })).map(
        (item) => item.pluginKey
      )
    );
    return {
      plugins: (rankPluginsLexically((await this.catalog()).map(plugin => ({ ...plugin, displayName: plugin.name })), query) as PluginDefinition[])
        .map((plugin) => ({
          key: plugin.key,
          plugin_id: plugin.key,
          name: plugin.name,
          description: plugin.description,
          category: plugin.category,
          installed: installed.has(plugin.key),
          components: plugin.components,
          connectorCount: plugin.connections.length,
          skills: plugin.skills.map(({ name, description }) => ({ name, description })),
        })),
      // Installed plugins with a signed-out account say so in the results.
      connections: ((await this.connectionStatuses()) as { connections: unknown[] }).connections,
    };
  };

  catalogDetail = async (pluginKey: string): Promise<unknown> => {
    const plugin = await this.definition(pluginKey);
    const installation = await this.prisma.pluginInstallation.findUnique({
      where: { pluginKey },
      include: {
        connections: true,
      },
    });
    if (!plugin && !installation) throw new ApiError(404, "plugin_not_found", "Plugin not found");
    const namespaces = await loadConnectionNamespaces(this.prisma);
    return {
      plugin: plugin
        ? {
            key: plugin.key,
            plugin_id: plugin.key,
            version: plugin.version,
            name: plugin.name,
            description: plugin.description,
            publisher: plugin.publisher,
            category: plugin.category,
            components: plugin.components,
            skills: plugin.skills.map(({ name, description }) => ({ name, description })),
            connectorCount: plugin.connections.length,
            homepageUrl: plugin.homepageUrl ?? null,
            sourceUrl: plugin.sourceUrl ?? null,
            sourceRevision: plugin.sourceRevision ?? null,
            setupFields: plugin.setupFields ?? [],
            setup: plugin.setup ?? null,
            connections: plugin.connections.map((connection) => ({
              key: connection.key,
              name: connection.name,
              transport: connection.transport,
              auth: connection.auth,
              declaredTools: connection.tools.map((tool) => tool.name),
            })),
          }
        : {
            key: installation?.pluginKey,
            plugin_id: installation?.pluginKey,
            version: installation?.version,
            name: installation?.name,
            description: installation?.description,
            publisher: installation?.publisher,
            components: ["mcp"],
          },
      installed: Boolean(installation),
      connections:
        installation?.connections.map((connection) => ({
          id: connection.id,
          server_id: namespaces.get(connection.id),
          name: connection.name,
          pluginKey: installation.pluginKey,
          toolCount: toolSnapshot(connection.toolSnapshot).length,
          customInstructions: connection.instructions ?? "",
          statusMessage: connection.statusMessage,
          alias: connection.alias,
          status: connection.status,
          transport: connection.transport,
          auth: connection.authType,
        })) ?? [],
    };
  };

  connectionStatuses = async (connectionId?: string): Promise<unknown> => {
    const namespaces = await loadConnectionNamespaces(this.prisma);
    return {
    connections: await this.prisma.pluginConnection
      .findMany({
        where: connectionId ? { id: connectionId } : undefined,
        include: {
          installation: { select: { pluginKey: true, name: true } },
        },
        orderBy: { createdAt: "asc" },
      })
      .then((connections) =>
        connections.map((connection) => ({
          id: connection.id,
          server_id: namespaces.get(connection.id),
          account_label: connection.alias,
          transport: connection.transport,
          customInstructions: connection.instructions ?? "",
          pluginKey: connection.installation.pluginKey,
          pluginName: connection.installation.name,
          name: connection.name,
          alias: connection.alias,
          status: connection.status,
          statusMessage: connection.statusMessage,
          toolCount: toolSnapshot(connection.toolSnapshot).length,
          lastCheckedAt: connection.lastCheckedAt?.toISOString() ?? null,
        }))
      ),
    };
  };

  dynamicNamespaces = async (botId: string): Promise<PluginDynamicNamespace[]> => {
    const connections = await this.prisma.pluginConnection.findMany({
      where: {
        status: { in: ["ready", "needs_auth", "error"] },
        installation: { status: "installed" },
      },
      include: { installation: WITHOUT_PLUGIN_PACKAGE },
      orderBy: { createdAt: "asc" },
    }).then((rows) => withPluginManifests(this.prisma, rows));
    return pluginDynamicNamespaces(connections, await loadConnectionNamespaces(this.prisma));
  };

  skillInstructions = async (botId: string): Promise<string> => {
    const installations = await this.prisma.pluginInstallation.findMany({
      where: { status: "installed" },
      ...WITHOUT_PLUGIN_PACKAGE,
    }).then((rows) => withPluginPackages(this.prisma, rows));
    const sections = installations.flatMap((installation) => {
      const plugin = definitionFromManifest(installation.manifest);
      return (plugin?.skills ?? []).map(
        (skill) =>
          `### ${plugin?.name}: ${skill.name}\n${skill.description}\n\n${skill.body}\n\nSupporting files: find pluginId ${JSON.stringify(installation.pluginKey)} and skill ${JSON.stringify(skill.name)} in ${process.env.OPENTEAM_AGENT_DATA_ROOT ?? "/agent-data"}/plugin-skills/cache.json. Resolve relative file links from that SKILL.md directory.`
      );
    });
    const privateSkills = await this.prisma.pluginPrivateSkill.findMany({
      where: { enabledBotIds: { array_contains: [botId] } },
    });
    sections.push(
      ...privateSkills.map(
        (skill) =>
          `### Private skill: ${skill.name}\n${skill.description}\n\n${skill.body}\n\nSupporting files: find pluginId ${JSON.stringify(`private-${skill.id}`)} in ${process.env.OPENTEAM_AGENT_DATA_ROOT ?? "/agent-data"}/plugin-skills/cache.json and resolve links from its SKILL.md directory.`
      )
    );
    return sections.length ? `\n\n## Installed plugin skills\n\n${PLUGIN_WORKFLOW_HOST_CONTEXT}\n\n${sections.join("\n\n")}` : "";
  };

  composer = (botId: string) =>
    serviceEffect(async () => {
      const [namespaces, installations, privateSkills] = await Promise.all([
        this.dynamicNamespaces(botId),
        this.prisma.pluginInstallation.findMany({
          where: { status: "installed" },
          ...WITHOUT_PLUGIN_PACKAGE,
        }).then((rows) => withPluginPackages(this.prisma, rows)),
        this.prisma.pluginPrivateSkill.findMany({
          where: { enabledBotIds: { array_contains: [botId] } },
        }),
      ]);
      return {
        items: [
          ...namespaces.map((namespace) => ({
            id: namespace.name,
            label: namespace.description.split("\n")[0]!,
            handle: namespace.name,
            trigger: "@" as const,
            kind: "connection" as const,
            status: namespace.namespaceStatus,
          })),
          ...installations.flatMap((installation) =>
            (definitionFromManifest(installation.manifest)?.skills ?? []).map((skill) => ({
              id: `${installation.id}:${skill.name}`,
              label: skill.name,
              handle: `${installation.pluginKey}:${skill.name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`,
              trigger: "/" as const,
              kind: "skill" as const,
              status: installation.skillSyncStatus,
            }))
          ),
          ...privateSkills.map((skill) => ({
            id: skill.id,
            label: skill.name,
            handle: `private:${skill.name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`,
            trigger: "/" as const,
            kind: "skill" as const,
            status: "ready",
          })),
        ],
      };
    });
}
