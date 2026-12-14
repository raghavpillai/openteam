import { ApiError } from "@openteam/contracts";
import type { Prisma, PrismaClient } from "@openteam/db";
import {
  parsePluginRuntimeComponents,
  pluginWorkflowRoot,
  type PluginRuntimeComponents,
} from "@openteam/plugin-sdk";
import { digest } from "./file-state";
import { pluginPackageRevision } from "./plugin-skill-catalog";

type JsonObject = Record<string, unknown>;

const objectValue = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};

/** Everything a plugin declares, without the files it ships. */
export interface PluginPackageSummary {
  manifest: JsonObject;
  /** Identifies the exact contents, files included. */
  digest: string;
  /** Matches the plugin skill cache's revision for this package. */
  revision: string;
  /** Null when the package's own plugin.json cannot be read. */
  runtime: { components: PluginRuntimeComponents; root: string } | null;
}

type InstalledPlugin = { id: string; updatedAt: Date };
type PluginReader = { pluginInstallation: Pick<PrismaClient["pluginInstallation"], "findUnique"> };

/** Select an installation without its package; pair it with pluginPackageSummary. */
export const WITHOUT_PLUGIN_PACKAGE = { omit: { manifest: true, previousManifest: true } } as const;

// A package is up to about 20 MB of JSON, nearly all of it bundled files, so it is
// read once per change to the installation instead of on every check, call and turn.
const summaries = new Map<string, { updatedAt: number; summary: Promise<PluginPackageSummary> }>();

export const pluginPackageSummary = (
  prisma: PluginReader,
  { id, updatedAt }: InstalledPlugin
): Promise<PluginPackageSummary> => {
  const known = summaries.get(id);
  if (known?.updatedAt === updatedAt.getTime()) return known.summary;
  const entry = { updatedAt: updatedAt.getTime(), summary: readSummary(prisma, id) };
  summaries.set(id, entry);
  entry.summary.catch(() => {
    if (summaries.get(id) === entry) summaries.delete(id);
  });
  return entry.summary;
};

const REMOVED = "plugin_not_installed";

const readSummary = async (prisma: PluginReader, id: string): Promise<PluginPackageSummary> => {
  const row = await prisma.pluginInstallation.findUnique({ where: { id }, select: { manifest: true } });
  if (!row) throw new ApiError(404, REMOVED, "This plugin is no longer installed");
  const { files, binaryFiles: _binaryFiles, ...manifest } = objectValue(row.manifest);
  return {
    manifest,
    digest: digest(JSON.stringify(row.manifest)),
    revision: pluginPackageRevision(row.manifest),
    runtime: packageRuntime(objectValue(files) as Record<string, string>),
  };
};

const packageRuntime = (files: Record<string, string>): PluginPackageSummary["runtime"] => {
  try {
    return { components: parsePluginRuntimeComponents(files), root: pluginWorkflowRoot(files) };
  } catch {
    return null;
  }
};

/** A plugin can be removed between reading the list and reading its package; leave it out. */
const eachInstalled = async <T, R>(rows: readonly T[], read: (row: T) => Promise<R>): Promise<R[]> =>
  (
    await Promise.all(
      rows.map((row) =>
        read(row).then(
          (result) => [result],
          (error) => {
            if (error instanceof ApiError && error.code === REMOVED) return [];
            throw error;
          }
        )
      )
    )
  ).flat(1) as R[];

/** Add each package summary to installations read WITHOUT_PLUGIN_PACKAGE. */
export const withPluginPackages = <T extends InstalledPlugin>(prisma: PluginReader, installations: readonly T[]) =>
  eachInstalled(installations, async (row) => ({ ...row, ...(await pluginPackageSummary(prisma, row)) }));

/** Give a connection read WITHOUT_PLUGIN_PACKAGE its plugin's declarations as `installation.manifest`. */
export const withPluginManifest = async <T extends { installation: InstalledPlugin }>(
  prisma: PluginReader,
  connection: T
) => {
  const { manifest } = await pluginPackageSummary(prisma, connection.installation);
  return {
    ...connection,
    installation: { ...connection.installation, manifest: manifest as Prisma.JsonObject },
  };
};

export const withPluginManifests = <T extends { installation: InstalledPlugin }>(
  prisma: PluginReader,
  connections: readonly T[]
) => eachInstalled(connections, (connection) => withPluginManifest(prisma, connection));
