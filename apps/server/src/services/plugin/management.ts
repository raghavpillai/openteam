import { createHash } from "node:crypto";
import {
  ApiError,
  type PluginManagementView,
  type PluginPackageView,
  type PluginSkillInput,
  type PluginUpdatesView,
} from "@openteam/contracts";
import type { Prisma, PrismaClient } from "@openteam/db";
import { Effect } from "effect";
import {
  environmentFields,
  exportPackage,
  fieldsForConnector,
  importPackage,
  packageChanges,
  parsePluginDefinition,
  validatePackageFiles,
  type PackagePreview,
  type PluginDefinition,
} from "@openteam/plugin-sdk";
import { exportPackageArchive, importPackageArchive } from "@openteam/plugin-sdk/archive";
import { parseOpenTeamMarketplace } from "../../plugins/openteam-marketplace";
import { resolveUpstreamPlugin } from "../../plugins/upstream-package";
import { appendEvent, serviceEffect, toJson } from "../service-utils";
import { retainPluginEnvironment } from "../process-secrets";
import {
  canonicalJson,
  definitionFromManifest,
  jsonObject,
  stringArray,
  stringRecord,
} from "./values";

export const pluginDigest = (definition: PluginDefinition): string =>
  createHash("sha256").update(canonicalJson(definition)).digest("hex");

const upstreamDownloadRequired = Symbol("upstreamDownloadRequired");

const comparablePackage = (definition: PluginDefinition): PluginDefinition => ({
  ...definition,
  sourceRevision: undefined,
  files: definition.files ?? {},
  binaryFiles: definition.binaryFiles ?? {},
});

async function comparePackages(
  installed: PluginDefinition,
  candidate?: PluginDefinition,
  request?: Parameters<typeof resolveUpstreamPlugin>[1]
) {
  const digest = pluginDigest(installed);
  if (!candidate) return { digest, update: null };
  const definition = await resolveUpstreamPlugin(candidate, request, installed);
  const candidateDigest = pluginDigest(definition);
  const sameRepresentation =
    definition.sourceRevision === installed.sourceRevision &&
    Boolean(definition.files) === Boolean(installed.files) &&
    Boolean(definition.binaryFiles) === Boolean(installed.binaryFiles);
  // Catalog revisions and empty asset maps do not change package contents. Keep exact review digests.
  const unchanged = candidateDigest === digest || (
    !sameRepresentation &&
    pluginDigest(comparablePackage(definition)) === pluginDigest(comparablePackage(installed))
  );
  return {
    digest,
    update: unchanged ? null : { definition, digest: candidateDigest },
  };
}

async function fetchPackageResource(value: string): Promise<{ bytes: Uint8Array; url: string }> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(400, "plugin_url_invalid", "Enter a valid package or repository URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new ApiError(
      400,
      "plugin_url_invalid",
      "Use an HTTP(S) URL without embedded credentials"
    );
  if (url.hostname === "github.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 2)
      url = new URL(`https://api.github.com/repos/${parts[0]}/${parts[1]}/zipball`);
    else if (parts[2] === "tree" && parts.length === 4)
      url = new URL(
        `https://api.github.com/repos/${parts[0]}/${parts[1]}/zipball/${encodeURIComponent(parts[3]!)}`
      );
  }
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { "User-Agent": "OpenTeam-Plugins" },
  });
  if (!response.ok)
    throw new ApiError(
      400,
      "plugin_source_failed",
      `Package source returned HTTP ${response.status}`
    );
  if (Number(response.headers.get("content-length")) > 20 * 1024 * 1024)
    throw new ApiError(413, "plugin_package_too_large", "Package exceeds 20 MB");
  const reader = response.body?.getReader();
  if (!reader) throw new ApiError(400, "plugin_source_empty", "Package source returned no content");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      size += chunk.length;
      if (size > 20 * 1024 * 1024)
        throw new ApiError(413, "plugin_package_too_large", "Package exceeds 20 MB");
      chunks.push(chunk);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, url: response.url };
}

/** Strict x.y.z comparison: anything else never counts as an automatic update. */
const newerVersion = (next: string, current: string): boolean => {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
  const [candidate, installed] = [parse(next), parse(current)];
  if (!candidate || !installed) return false;
  for (let index = 0; index < 3; index++)
    if (candidate[index] !== installed[index]) return candidate[index]! > installed[index]!;
  return false;
};

type ReleasedPluginUpdate = { key: string; from: string; to: string; reconnect: string[] };

export class PluginManagement {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly bundled: () => Promise<PluginDefinition[]>,
    private readonly install: (key: string) => Promise<unknown>,
    private readonly sync: () => Promise<void>,
    private readonly stop: (id: string, transport: string) => Promise<void>
  ) {}

  catalog = async (): Promise<PluginDefinition[]> => {
    const [bundled, sources, drafts] = await Promise.all([
      this.bundled(),
      this.prisma.pluginSource.findMany({ orderBy: { createdAt: "asc" } }),
      this.prisma.pluginDraft.findMany({ orderBy: { updatedAt: "asc" } }),
    ]);
    const plugins = new Map(bundled.map((plugin) => [plugin.key, plugin]));
    for (const source of sources) {
      try {
        for (const plugin of parseOpenTeamMarketplace(source.manifest).plugins)
          if (!plugins.has(plugin.key))
            plugins.set(plugin.key, { ...plugin, sourceUrl: source.url });
      } catch {
        /* Retain successful snapshots only. */
      }
    }
    for (const draft of drafts) {
      try {
        const plugin = parsePluginDefinition(draft.definition);
        plugins.set(plugin.key, plugin);
      } catch {
        // A draft from an older schema should not block the rest of the catalog.
      }
    }
    return [...plugins.values()];
  };

  overview = () =>
    serviceEffect(async (): Promise<PluginManagementView> => {
      const [sources, drafts, skills] = await Promise.all([
        this.prisma.pluginSource.findMany({ orderBy: { createdAt: "asc" } }),
        this.prisma.pluginDraft.findMany({ orderBy: { updatedAt: "desc" } }),
        this.prisma.pluginPrivateSkill.findMany({ orderBy: { name: "asc" } }),
      ]);
      return {
        sources: sources.map((source) => ({
          id: source.id,
          name: source.name,
          url: source.url,
          status: source.status,
          error: source.error,
          refreshedAt: source.refreshedAt?.toISOString() ?? null,
          pluginCount: Array.isArray(jsonObject(source.manifest).plugins)
            ? (jsonObject(source.manifest).plugins as unknown[]).length
            : 0,
        })),
        drafts: drafts.map((draft) => ({
          id: draft.id,
          name: draft.name,
          definition: parsePluginDefinition(draft.definition),
          warnings: stringArray(draft.warnings),
          format: "openteam",
          sourceUrl: draft.sourceUrl,
          digest: pluginDigest(parsePluginDefinition(draft.definition)),
          updatedAt: draft.updatedAt.toISOString(),
        })),
        skills: skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          body: skill.body,
          files: stringRecord(skill.files),
          enabledBotIds: stringArray(skill.enabledBotIds),
        })),
      };
    });

  private changeCatalog = <T>(change: (tx: Prisma.TransactionClient) => Promise<T>) =>
    this.prisma.$transaction(async (tx) => {
      const result = await change(tx);
      await appendEvent(tx, "plugin.catalog.changed", null, {});
      return result;
    });

  private savePreview = async (preview: PackagePreview, sourceUrl?: string, id?: string) => {
    // The preview itself is never merged with live connection credentials.
    const data = {
      name: preview.definition.name,
      definition: toJson(preview.definition),
      warnings: toJson(preview.warnings),
      sourceUrl: sourceUrl ?? null,
    };
    const draft = await this.changeCatalog(async (tx) => {
      const draftId = id ?? (await tx.pluginDraft.findFirst({
        where: { definition: { path: ["key"], equals: preview.definition.key } },
        select: { id: true },
      }))?.id;
      return draftId
        ? tx.pluginDraft.update({ where: { id: draftId }, data })
        : tx.pluginDraft.create({ data });
    });
    return { ...preview, id: draft.id, digest: pluginDigest(preview.definition) };
  };
  importFiles = (files: Record<string, string>, sourceUrl?: string) =>
    serviceEffect(async () => this.savePreview(importPackage(files), sourceUrl));
  importArchive = (bytes: Uint8Array) =>
    serviceEffect(async () => this.savePreview(importPackageArchive(bytes)));
  importUrl = (url: string) =>
    serviceEffect(async () => {
      const resource = await fetchPackageResource(url);
      const preview =
        resource.bytes[0] === 0x50 && resource.bytes[1] === 0x4b
          ? importPackageArchive(resource.bytes)
          : importPackage({ "plugin.json": new TextDecoder().decode(resource.bytes) });
      preview.definition.sourceUrl = url;
      return this.savePreview(preview, url);
    });
  saveDraft = (id: string, definition: unknown) =>
    serviceEffect(async () => {
      const current = await this.prisma.pluginDraft.findUnique({ where: { id } });
      if (!current) throw new ApiError(404, "plugin_draft_missing", "Plugin draft not found");
      return this.savePreview(
        {
          definition: parsePluginDefinition(definition),
          warnings: stringArray(current.warnings),
          format: "openteam",
        },
        current.sourceUrl ?? undefined,
        id
      );
    });
  deleteDraft = (id: string) =>
    serviceEffect(async () => {
      await this.changeCatalog((tx) => tx.pluginDraft.delete({ where: { id } }));
      return { deleted: true };
    });
  installDraft = (id: string) =>
    serviceEffect(async () => {
      const draft = await this.prisma.pluginDraft.findUnique({ where: { id } });
      if (!draft) throw new ApiError(404, "plugin_draft_missing", "Plugin draft not found");
      const plugin = parsePluginDefinition(draft.definition);
      const installed = await this.prisma.pluginInstallation.findUnique({
        where: { pluginKey: plugin.key },
      });
      if (installed)
        throw new ApiError(
          409,
          "plugin_already_installed",
          "Review and apply this package as an update from Installed plugins"
        );
      return this.install(plugin.key);
    });
  exportDraft = (id: string) =>
    serviceEffect(async () => {
      const draft = await this.prisma.pluginDraft.findUnique({ where: { id } });
      if (!draft) throw new ApiError(404, "plugin_draft_missing", "Plugin draft not found");
      return exportPackageArchive(parsePluginDefinition(draft.definition));
    });
  exportInstalled = (key: string) =>
    serviceEffect(async () => exportPackageArchive(await this.installedDefinition(key)));

  private async validateSourceKeys(plugins: readonly PluginDefinition[], ownSourceId?: string) {
    const [bundled, sources] = await Promise.all([
      this.bundled(),
      this.prisma.pluginSource.findMany({ where: ownSourceId ? { id: { not: ownSourceId } } : {} }),
    ]);
    const owners = new Map(bundled.map((plugin) => [plugin.key, "the bundled catalog"]));
    for (const source of sources)
      for (const plugin of parseOpenTeamMarketplace(source.manifest).plugins)
        owners.set(plugin.key, source.name);
    for (const plugin of plugins) {
      const owner = owners.get(plugin.key);
      if (owner)
        throw new ApiError(
          409,
          "plugin_source_conflict",
          `Plugin key ${plugin.key} already belongs to ${owner}. Use a distinct package key or update its existing source.`
        );
    }
  }

  private updateCatalogSource(
    id: string,
    updatedAt: Date,
    data: Prisma.PluginSourceUpdateManyMutationInput
  ) {
    return this.changeCatalog(async (tx) => {
      const updated = await tx.pluginSource.updateMany({ where: { id, updatedAt }, data });
      if (!updated.count) throw new ApiError(409, "plugin_source_changed", "This source changed. Refresh it again.");
    });
  }

  addSource = (url: string, name?: string) =>
    serviceEffect(async () => {
      const resource = await fetchPackageResource(url);
      const manifest = parseOpenTeamMarketplace(
        JSON.parse(new TextDecoder().decode(resource.bytes))
      );
      await this.validateSourceKeys(manifest.plugins);
      const source = await this.changeCatalog((tx) => tx.pluginSource.create({
        data: {
          url,
          name: name?.trim() || new URL(url).hostname,
          manifest: toJson(manifest),
          status: "ready",
          refreshedAt: new Date(),
        },
      }));
      return { id: source.id };
    });
  updateSource = (id: string, url: string, name?: string) =>
    serviceEffect(async () => {
      const existing = await this.prisma.pluginSource.findUnique({ where: { id } });
      if (!existing) throw new ApiError(404, "plugin_source_missing", "Source not found");
      const resource = await fetchPackageResource(url);
      const manifest = parseOpenTeamMarketplace(
        JSON.parse(new TextDecoder().decode(resource.bytes))
      );
      await this.validateSourceKeys(manifest.plugins, id);
      await this.updateCatalogSource(id, existing.updatedAt, {
        url,
        name: name?.trim() || existing.name,
        manifest: toJson(manifest),
        status: "ready",
        error: null,
        refreshedAt: new Date(),
      });
      return { id };
    });
  refreshSource = (id: string) =>
    serviceEffect(async () => {
      const source = await this.prisma.pluginSource.findUnique({ where: { id } });
      if (!source) throw new ApiError(404, "plugin_source_missing", "Source not found");
      try {
        const resource = await fetchPackageResource(source.url);
        const manifest = parseOpenTeamMarketplace(
          JSON.parse(new TextDecoder().decode(resource.bytes))
        );
        await this.validateSourceKeys(manifest.plugins, id);
        await this.updateCatalogSource(id, source.updatedAt, {
          manifest: toJson(manifest),
          status: "ready",
          error: null,
          refreshedAt: new Date(),
        });
        return { refreshed: true, pluginCount: manifest.plugins.length };
      } catch (error) {
        await this.prisma.pluginSource.updateMany({
          where: { id, updatedAt: source.updatedAt },
          data: {
            status: "error",
            error: error instanceof Error ? error.message.slice(0, 2000) : "Source refresh failed",
          },
        });
        throw error;
      }
    });
  deleteSource = (id: string) =>
    serviceEffect(async () => {
      await this.changeCatalog((tx) => tx.pluginSource.delete({ where: { id } }));
      return { deleted: true };
    });

  private async installedDefinition(key: string): Promise<PluginDefinition> {
    const installation = await this.prisma.pluginInstallation.findUnique({
      where: { pluginKey: key },
    });
    const definition = definitionFromManifest(installation?.manifest);
    if (!installation || !definition)
      throw new ApiError(404, "plugin_not_installed", "Plugin not installed");
    return definition;
  }
  private updates: { revision: string; view: Promise<PluginUpdatesView> } | null = null;

  /**
   * Comparing every package takes long enough to hold up other requests, and each desktop
   * asks whenever its window becomes active. The answer only changes with these rows: the
   * released catalog is fixed while the server runs.
   */
  packageUpdates = () =>
    serviceEffect(async (): Promise<PluginUpdatesView> => {
      const row = { select: { id: true, updatedAt: true }, orderBy: { id: "asc" } } as const;
      const revision = JSON.stringify(
        await Promise.all([
          this.prisma.pluginInstallation.findMany(row),
          this.prisma.pluginSource.findMany(row),
          this.prisma.pluginDraft.findMany(row),
        ])
      );
      if (this.updates?.revision === revision) return this.updates.view;
      const current = { revision, view: this.findPackageUpdates() };
      this.updates = current;
      current.view.catch(() => {
        if (this.updates === current) this.updates = null;
      });
      return current.view;
    });

  private findPackageUpdates = async (): Promise<PluginUpdatesView> => {
    const installations = await this.prisma.pluginInstallation.findMany({
      select: { pluginKey: true, manifest: true },
      orderBy: { pluginKey: "asc" },
    });
    const pluginKeys: string[] = [];
    if (installations.length === 0) return { pluginKeys };

    const catalog = new Map((await this.catalog()).map((plugin) => [plugin.key, plugin]));
    for (const installation of installations) {
      const installed = definitionFromManifest(installation.manifest);
      const candidate = catalog.get(installation.pluginKey);
      if (!installed || !candidate) continue;
      try {
        // Defer downloading newly required pinned assets until the user opens the review.
        const { update } = await comparePackages(installed, candidate, async () => {
          throw upstreamDownloadRequired;
        });
        if (update) pluginKeys.push(installation.pluginKey);
      } catch (error) {
        if (error === upstreamDownloadRequired) pluginKeys.push(installation.pluginKey);
        // An invalid package should not hide updates for other installations.
      }
    }
    return { pluginKeys };
  };

  package = (key: string) =>
    serviceEffect(async (): Promise<PluginPackageView> => {
      const installation = await this.prisma.pluginInstallation.findUnique({
        where: { pluginKey: key },
      });
      const definition = definitionFromManifest(installation?.manifest);
      if (!installation || !definition)
        throw new ApiError(404, "plugin_not_installed", "Plugin not installed");
      const candidate = (await this.catalog()).find((plugin) => plugin.key === key);
      const { digest, update } = await comparePackages(definition, candidate);
      const changes = update ? packageChanges(definition, update.definition) : [];
      if (update && changes.length === 0) {
        changes.push(update.definition.version === definition.version
          ? "Change package metadata"
          : "Change package version");
      }
      return {
        definition,
        digest,
        skillSyncStatus: installation.skillSyncStatus,
        skillSyncError: installation.skillSyncError,
        hasRollback: Boolean(installation.previousManifest),
        update: update && { ...update, changes },
      };
    });
  /**
   * Packages this release ships whole and no uploaded draft replaces. They update with OpenTeam itself, so they
   * carry the release's trust; packages fetched from upstream at install time still need a reviewed update.
   */
  private async releasedPackages(): Promise<Map<string, PluginDefinition>> {
    const [bundled, drafts] = await Promise.all([
      this.bundled(),
      this.prisma.pluginDraft.findMany({ select: { definition: true } }),
    ]);
    const replaced = new Set(drafts.map((draft) => jsonObject(draft.definition).key));
    return new Map(
      bundled
        .filter((plugin) => plugin.upstream?.delivery !== "install" && !replaced.has(plugin.key))
        .map((plugin) => [plugin.key, plugin])
    );
  }

  /** Apply newer released packages to their installations; report the connections that were connected. */
  updateReleased = () =>
    serviceEffect(async () => {
      const released = await this.releasedPackages();
      const installations = await this.prisma.pluginInstallation.findMany({
        where: { status: "installed", pluginKey: { in: [...released.keys()] } },
        include: { connections: { select: { id: true, status: true } } },
      });
      const updated: ReleasedPluginUpdate[] = [];
      for (const installation of installations) {
        const next = released.get(installation.pluginKey)!;
        const current = definitionFromManifest(installation.manifest);
        if (!current || !newerVersion(next.version, current.version)) continue;
        try {
          await Effect.runPromise(this.update(installation.pluginKey, pluginDigest(next), {
            automatic: true,
            installedDigest: pluginDigest(current),
          }));
          updated.push({
            key: installation.pluginKey,
            from: current.version,
            to: next.version,
            reconnect: installation.connections
              .filter((connection) => connection.status === "ready")
              .map((connection) => connection.id),
          });
        } catch (error) {
          console.error(`Automatic update of ${installation.pluginKey} failed`, error);
        }
      }
      return updated;
    });

  update = (key: string, digest: string, options: {
    rollback?: boolean;
    automatic?: boolean;
    installedDigest?: string;
  } = {}) =>
    serviceEffect(async () => {
      const { rollback, automatic, installedDigest } = options;
      const installation = await this.prisma.pluginInstallation.findUnique({
        where: { pluginKey: key },
        include: { connections: true },
      });
      if (!installation) throw new ApiError(404, "plugin_not_installed", "Plugin not installed");
      const previous = definitionFromManifest(installation.manifest);
      if (!previous) throw new ApiError(409, "plugin_manifest_invalid", "Plugin package is invalid");
      const currentDigest = pluginDigest(previous);
      // Retrying a completed update must preserve the previous snapshot and current accounts.
      if (!rollback && digest === currentDigest) return { updated: true, version: previous.version };
      if (installedDigest !== undefined && installedDigest !== currentDigest)
        throw new ApiError(409, "plugin_update_conflict", "This installation changed; review the update again");
      const candidate = rollback
        ? definitionFromManifest(installation.previousManifest)
        : (await this.catalog()).find((plugin) => plugin.key === key);
      if (!candidate)
        throw new ApiError(404, "plugin_update_missing", "Package update is unavailable");
      const next = await resolveUpstreamPlugin(candidate, fetch, previous);
      const nextDigest = pluginDigest(next);
      if (!rollback && nextDigest !== digest)
        throw new ApiError(
          409,
          "plugin_update_changed",
          "The package changed; review the update again"
        );
      parsePluginDefinition(next);
      if (installation.connections.some(account => jsonObject(account.credentials).stateRemovalPending === true))
        throw new ApiError(409, "plugin_account_removal_pending", "Account removal must finish before updating this plugin.");
      // Retiring the descriptor would make the old private directory unreachable
      // from account removal. Uninstall is the explicit, fenced cleanup path.
      if (previous.connections.some(connector => connector.persistentState &&
        installation.connections.some(account => account.connectorKey === connector.key) &&
        !next.connections.find(candidate => candidate.key === connector.key)?.persistentState))
        throw new ApiError(409, "plugin_persistent_state_retired", "This update removes a connector's private storage. Uninstall the plugin to remove its account data, then install the new version.");
      await Promise.all(
        installation.connections.map((connection) => this.stop(connection.id, connection.transport))
      );
      await this.prisma.$transaction(async (tx) => {
        // The UI review is tied to this installed snapshot as well as the candidate digest.
        const locked = await tx.pluginInstallation.updateMany({
          where: {
            id: installation.id,
            updatedAt: installation.updatedAt,
            manifest: { equals: toJson(installation.manifest) },
          },
          data: {
            manifest: toJson(next),
            previousManifest: toJson(installation.manifest),
            version: next.version,
            name: next.name,
            description: next.description,
            publisher: next.publisher,
            sourceDigest: nextDigest,
            skillSyncStatus: "pending",
            skillSyncError: null,
          },
        });
        if (!locked.count)
          throw new ApiError(
            409,
            "plugin_update_conflict",
            "This installation changed; review the update again"
          );
        await tx.$queryRaw`SELECT id FROM "PluginConnection" WHERE "installationId" = ${installation.id}::uuid ORDER BY id FOR UPDATE`;
        const currentAccounts = await tx.pluginConnection.findMany({ where: { installationId: installation.id } });
        if (currentAccounts.length !== installation.connections.length || currentAccounts.some(account =>
          jsonObject(account.credentials).stateRemovalPending === true ||
          account.runtimeGeneration !== installation.connections.find(previous => previous.id === account.id)?.runtimeGeneration))
          throw new ApiError(409, "plugin_update_conflict", "An account changed while updating. Finish account removal or refresh and review the update again.");
        for (const connector of next.connections) {
          const defaults = Object.fromEntries(
            fieldsForConnector(next, connector.key)
              .filter((field) => !field.secret && field.default !== undefined)
              .map((field) => [field.key, field.default])
          );
          const setup =
            connector.setup ??
            (next.setup?.connectionKey === connector.key ? next.setup : undefined);
          const initialConfiguration = {
            ...(setup?.requiredScopes.length ? { scope: setup.requiredScopes.join(" ") } : {}),
            ...(connector.oauth?.tokenEndpointAuthMethod
              ? { tokenEndpointAuthMethod: connector.oauth.tokenEndpointAuthMethod }
              : {}),
            ...connector.configuration,
            values: defaults,
          };
          const oldDefinition = previous.connections.find(
            (candidate) => candidate.key === connector.key
          );
          const accounts = installation.connections.filter(
            (connection) => connection.connectorKey === connector.key
          );
          if (!accounts.length) {
            await tx.pluginConnection.create({
              data: {
                installationId: installation.id,
                connectorKey: connector.key,
                name: connector.name,
                endpoint: connector.endpoint,
                transport: connector.transport,
                authType: connector.auth,
                configuration: toJson(initialConfiguration),
                toolSnapshot: toJson(connector.tools),
                status: connector.auth === "none" ? "disconnected" : "needs_auth",
              },
            });
            continue;
          }
          const compatible =
            oldDefinition?.auth === connector.auth &&
            oldDefinition.transport === connector.transport &&
            oldDefinition.endpoint === connector.endpoint &&
            canonicalJson(oldDefinition.oauth?.authorizationServer) ===
              canonicalJson(connector.oauth?.authorizationServer);
          const configChanged =
            JSON.stringify(oldDefinition?.configuration) !==
            JSON.stringify(connector.configuration);
          for (const account of accounts) {
            const existingConfiguration = jsonObject(account.configuration);
            const configuration = configChanged
              ? {
                  ...initialConfiguration,
                  ...Object.fromEntries(
                    Object.entries(existingConfiguration).filter(
                      ([key, value]) =>
                        [
                          "values",
                          "clientId",
                          "scope",
                          "clientSecret",
                          "tokenEndpointAuthMethod",
                        ].includes(key) ||
                        canonicalJson(value) !== canonicalJson(oldDefinition?.configuration?.[key])
                    )
                  ),
                }
              : existingConfiguration;
            configuration.values = { ...defaults, ...jsonObject(existingConfiguration.values) };
            await tx.pluginConnection.update({
              where: { id: account.id },
              data: {
                name: connector.name,
                transport: connector.transport,
                authType: connector.auth,
                endpoint: compatible ? account.endpoint : connector.endpoint,
                configuration: toJson(configuration),
                runtimeGeneration: { increment: 1 },
                accountIdentity: null,
                ...(!compatible
                  ? {
                      credentials: {},
                      toolSnapshot: toJson(connector.tools),
                      status: connector.auth === "none" ? "disconnected" : "needs_auth",
                      statusMessage: "The connector changed. Review its setup and reconnect.",
                    }
                  : {
                      status: "disconnected",
                      statusMessage: "Package updated. Reconnect to refresh its tools.",
                    }),
              },
            });
          }
        }
        await tx.pluginConnection.deleteMany({
          where: {
            installationId: installation.id,
            connectorKey: { notIn: next.connections.map((connector) => connector.key) },
          },
        });
        await retainPluginEnvironment(
          tx,
          installation.pluginKey,
          environmentFields(next).map((field) => field.environment!)
        );
        await tx.pluginActivity.create({
          data: {
            installationId: installation.id,
            kind: rollback ? "plugin.rolled_back" : "plugin.updated",
            summary: `${rollback ? "Restored" : "Updated"} ${next.name} ${next.version}${automatic ? " with OpenTeam" : ""}`,
          },
        });
        await appendEvent(tx, "plugin.catalog.changed", installation.id, { pluginKey: key });
      });
      await this.sync();
      return { updated: true, version: next.version };
    });
  retrySync = () =>
    serviceEffect(async () => {
      await this.sync();
      const failed = await this.prisma.pluginInstallation.findFirst({
        where: { status: "installed", skillSyncStatus: "error" },
        select: { skillSyncError: true },
      });
      if (failed)
        throw new ApiError(
          503,
          "plugin_skill_sync_failed",
          failed.skillSyncError ?? "Skill sync failed"
        );
      return { synced: true };
    });

  saveSkill = (id: string | null, input: PluginSkillInput) =>
    serviceEffect(async () => {
      validatePackageFiles(input.files ?? {});
      const enabledBotIds = [...new Set(input.enabledBotIds ?? [])];
      if (
        enabledBotIds.length &&
        (await this.prisma.bot.count({
          where: { id: { in: enabledBotIds }, status: { not: "archived" } },
        })) !== enabledBotIds.length
      )
        throw new ApiError(400, "plugin_skill_bot_missing", "A selected bot is unavailable");
      const data = {
        name: input.name.trim(),
        description: input.description,
        body: input.body,
        files: toJson(input.files ?? {}),
        enabledBotIds: toJson(enabledBotIds),
      };
      const skill = id
        ? await this.prisma.pluginPrivateSkill.update({ where: { id }, data })
        : await this.prisma.pluginPrivateSkill.create({ data });
      await this.sync();
      return { id: skill.id };
    });
  deleteSkill = (id: string) =>
    serviceEffect(async () => {
      await this.prisma.pluginPrivateSkill.delete({ where: { id } });
      await this.sync();
      return { deleted: true };
    });
}
