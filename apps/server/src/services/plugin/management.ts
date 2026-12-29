import {
  ApiError,
  type PluginManagementView,
  type PluginPackageView,
  type PluginPackageSummary,
  type PluginSkillInput,
  type PluginUpdatesView,
} from "@openteam/contracts";
import { Prisma, type PrismaClient } from "@openteam/db";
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
  backfillManifestDigest,
  listedManifests,
  manifestDigestValue,
  saveManifestDigest,
  storedManifestDigest,
} from "./manifests";
import {
  canonicalDigest,
  canonicalJson,
  definitionFromManifest,
  jsonObject,
  stringArray,
  stringRecord,
} from "./values";

export const pluginDigest = (definition: PluginDefinition): string => canonicalDigest(definition);

const upstreamDownloadRequired = Symbol("upstreamDownloadRequired");
/** Checks for updates leave newly required pinned assets to the review the user opens. */
const noDownloads = async (): Promise<Response> => {
  throw upstreamDownloadRequired;
};

/** A package's digest without its catalog revision or empty asset maps, which do not change its contents. */
const contentsDigest = (definition: PluginDefinition): string =>
  pluginDigest({
    ...definition,
    sourceRevision: undefined,
    files: definition.files ?? {},
    binaryFiles: definition.binaryFiles ?? {},
  });

/** `digest` is the exact one a review is tied to; `contents` decides whether there is anything to update. */
type PackageDigests = { digest: string; contents: string };
const packageDigests = (definition: PluginDefinition): PackageDigests => ({
  digest: pluginDigest(definition),
  contents: contentsDigest(definition),
});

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
    /** Bundled listings, without package files. */
    private readonly bundled: () => Promise<PluginDefinition[]>,
    private readonly bundledPackage: (key: string) => Promise<PluginDefinition | undefined>,
    private readonly install: (key: string) => Promise<unknown>,
    private readonly sync: () => Promise<void>,
    private readonly stop: (id: string, transport: string) => Promise<void>
  ) {}

  private entries = async () => {
    const [bundled, sources, drafts] = await Promise.all([
      this.bundled(),
      this.prisma.pluginSource.findMany({ orderBy: { createdAt: "asc" } }),
      this.prisma.pluginDraft.findMany({ orderBy: { updatedAt: "asc" } }),
    ]);
    const plugins = new Map(bundled.map((plugin) => [plugin.key, { plugin, bundled: true }]));
    for (const source of sources) {
      try {
        for (const plugin of parseOpenTeamMarketplace(source.manifest).plugins)
          if (!plugins.has(plugin.key))
            plugins.set(plugin.key, { plugin: { ...plugin, sourceUrl: source.url }, bundled: false });
      } catch {
        /* Retain successful snapshots only. */
      }
    }
    for (const draft of drafts) {
      try {
        const plugin = parsePluginDefinition(draft.definition);
        plugins.set(plugin.key, { plugin, bundled: false });
      } catch {
        // A draft from an older schema should not block the rest of the catalog.
      }
    }
    return plugins;
  };

  /** Listings; bundled entries carry no package files. */
  catalog = async (): Promise<PluginDefinition[]> =>
    [...(await this.entries()).values()].map((entry) => entry.plugin);

  /** The complete package behind one listing, for operations that install or compare it. */
  catalogPackage = async (key: string): Promise<PluginDefinition | undefined> => {
    const entry = (await this.entries()).get(key);
    return entry?.bundled ? this.bundledPackage(key) : entry?.plugin;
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
        drafts: drafts.map((draft) => {
          const definition = parsePluginDefinition(draft.definition);
          return {
            id: draft.id,
            name: draft.name,
            definition,
            warnings: stringArray(draft.warnings),
            format: "openteam" as const,
            sourceUrl: draft.sourceUrl,
            digest: pluginDigest(definition),
            updatedAt: draft.updatedAt.toISOString(),
          };
        }),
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
      select: { manifest: true },
    });
    const definition = definitionFromManifest(installation?.manifest);
    if (!installation || !definition)
      throw new ApiError(404, "plugin_not_installed", "Plugin not installed");
    return definition;
  }
  /** Digests of complete bundled packages as `package` resolves them, which never change while the server runs. */
  private readonly bundledDigests = new Map<string, Promise<PackageDigests | undefined>>();
  /**
   * Whether a bundled package differs from the installed one is known without reading its files again: the
   * first check of each plugin digests the package once. The listing is part of the key, so a replaced
   * catalog never reuses another package's digests.
   */
  private bundledPackageDigests(
    listed: PluginDefinition,
    installed: () => Promise<PluginDefinition>,
    request?: typeof noDownloads
  ) {
    // A check that may not download fails where a package view would not, so the two never share a pending read.
    const id = `${request ? "local" : "full"}:${listed.key}:${canonicalDigest(listed)}`;
    let digests = this.bundledDigests.get(id);
    if (!digests) {
      digests = (async () => {
        const candidate = await this.bundledPackage(listed.key);
        if (!candidate) return undefined;
        // Upstream files the installation already holds are not downloaded again.
        const held = candidate.upstream?.delivery === "install" ? await installed() : undefined;
        return packageDigests(await resolveUpstreamPlugin(candidate, request, held));
      })();
      this.bundledDigests.set(id, digests);
      // A failed download is retried by the next check.
      digests.catch(() => this.bundledDigests.delete(id));
    }
    return digests;
  }

  private async changesInstalled(
    candidate: PackageDigests,
    digest: string,
    installed: () => Promise<PluginDefinition>
  ) {
    return candidate.digest !== digest && candidate.contents !== contentsDigest(await installed());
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
      select: { id: true, pluginKey: true, sourceDigest: true },
      orderBy: { pluginKey: "asc" },
    });
    const pluginKeys: string[] = [];
    if (installations.length === 0) return { pluginKeys };

    const entries = await this.entries();
    // One installation at a time, and its complete package only when its digest does not settle it.
    for (const { id, pluginKey, sourceDigest } of installations) {
      const entry = entries.get(pluginKey);
      if (!entry) continue;
      let read: Promise<PluginDefinition> | undefined;
      const installed = () => (read ??= this.installedDefinition(pluginKey));
      try {
        const digest = storedManifestDigest(sourceDigest) ?? (await backfillManifestDigest(this.prisma, id));
        if (digest === undefined) continue;
        const candidate = entry.bundled
          ? await this.bundledPackageDigests(entry.plugin, installed, noDownloads)
          : packageDigests(await resolveUpstreamPlugin(entry.plugin, noDownloads, await installed()));
        if (candidate && (await this.changesInstalled(candidate, digest, installed))) pluginKeys.push(pluginKey);
      } catch (error) {
        if (error === upstreamDownloadRequired) pluginKeys.push(pluginKey);
        // An invalid package should not hide updates for other installations.
      }
    }
    return { pluginKeys };
  };

  // Compare complete packages on the server, but never send their files to the review dialog.
  packageSummary = (key: string) =>
    Effect.map(this.package(key), ({ definition, update, digest, skillSyncStatus, skillSyncError, hasRollback }): PluginPackageSummary => ({
      definition: { version: definition.version, skills: definition.skills.map(({ name }) => ({ name })) },
      digest,
      skillSyncStatus,
      skillSyncError,
      hasRollback,
      update: update && {
        definition: {
          version: update.definition.version,
          connections: update.definition.connections.map(({ key }) => ({ key })),
        },
        digest: update.digest,
        changes: update.changes,
      },
    }));

  package = (key: string) =>
    serviceEffect(async (): Promise<PluginPackageView> => {
      const installation = await this.prisma.pluginInstallation.findUnique({
        where: { pluginKey: key },
        select: { id: true, manifest: true, sourceDigest: true, skillSyncStatus: true, skillSyncError: true },
      });
      const definition = definitionFromManifest(installation?.manifest);
      if (!installation || !definition)
        throw new ApiError(404, "plugin_not_installed", "Plugin not installed");
      // Whether a rollback copy exists, from its stored size: the copy itself is never read.
      const [previous] = await this.prisma.$queryRaw<Array<{ copy: unknown }>>`
        SELECT CASE WHEN pg_column_size("previousManifest") > 256 THEN 'true'::jsonb ELSE "previousManifest" END AS "copy"
        FROM "PluginInstallation" WHERE "id" = ${installation.id}::uuid`;
      const digest =
        storedManifestDigest(installation.sourceDigest) ??
        (await saveManifestDigest(this.prisma, installation.id, installation.sourceDigest, definition));
      const installed = async () => definition;
      const entry = (await this.entries()).get(key);
      const bundled = entry?.bundled ? await this.bundledPackageDigests(entry.plugin, installed) : undefined;
      let update: PluginPackageView["update"] = null;
      if (entry && (!bundled || (await this.changesInstalled(bundled, digest, installed)))) {
        const candidate = entry.bundled ? await this.bundledPackage(key) : entry.plugin;
        const next = candidate && (await resolveUpstreamPlugin(candidate, fetch, definition));
        const digests = next && packageDigests(next);
        if (next && digests && (await this.changesInstalled(digests, digest, installed))) {
          const changes = packageChanges(definition, next);
          if (changes.length === 0)
            changes.push(next.version === definition.version ? "Change package metadata" : "Change package version");
          update = { definition: next, digest: digests.digest, changes };
        }
      }
      return {
        definition,
        digest,
        skillSyncStatus: installation.skillSyncStatus,
        skillSyncError: installation.skillSyncError,
        hasRollback: Boolean(previous?.copy),
        update,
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
        omit: { manifest: true, previousManifest: true },
        include: { connections: { select: { id: true, status: true } } },
      });
      const manifests = await listedManifests(
        this.prisma,
        Prisma.sql`"id" = ANY(${installations.map((installation) => installation.id)}::uuid[])`
      );
      const updated: ReleasedPluginUpdate[] = [];
      for (const installation of installations) {
        const listed = released.get(installation.pluginKey)!;
        const current = definitionFromManifest(manifests.get(installation.id)?.manifest);
        if (!current || !newerVersion(listed.version, current.version)) continue;
        try {
          const stored = manifests.get(installation.id)!;
          // The digests cover package files, which listings leave out.
          const next = (await this.bundledPackage(installation.pluginKey))!;
          await Effect.runPromise(this.update(installation.pluginKey, pluginDigest(next), {
            automatic: true,
            installedDigest:
              storedManifestDigest(stored.sourceDigest) ?? (await backfillManifestDigest(this.prisma, installation.id)),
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
        // The rollback copy is read only to roll back.
        omit: { previousManifest: !rollback },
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
        : await this.catalogPackage(key);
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
      const manifest = toJson(next);
      await this.prisma.$transaction(async (tx) => {
        // The UI review is tied to this installed snapshot as well as the candidate digest.
        const locked = await tx.pluginInstallation.updateMany({
          where: {
            id: installation.id,
            updatedAt: installation.updatedAt,
            manifest: { equals: toJson(installation.manifest) },
          },
          data: {
            manifest,
            previousManifest: toJson(installation.manifest),
            version: next.version,
            name: next.name,
            description: next.description,
            publisher: next.publisher,
            sourceDigest: manifestDigestValue(manifest),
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
