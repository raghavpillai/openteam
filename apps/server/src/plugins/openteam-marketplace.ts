import { clonePluginDefinition, type PluginDefinition, validatePluginCatalog } from "@openteam/plugin-sdk";
import { pluginCatalog, readPluginPackage } from "@openteam/plugins";

type JsonObject = Record<string, unknown>;

interface OpenTeamMarketplaceManifest {
  schemaVersion: 1;
  revision: string;
  plugins: readonly PluginDefinition[];
}

const objectValue = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};

const isPluginDefinition = (value: unknown): value is PluginDefinition => {
  const plugin = objectValue(value);
  return (
    typeof plugin.key === "string" &&
    typeof plugin.version === "string" &&
    typeof plugin.name === "string" &&
    typeof plugin.description === "string" &&
    typeof plugin.publisher === "string" &&
    typeof plugin.category === "string" &&
    typeof plugin.featured === "boolean" &&
    Array.isArray(plugin.components) &&
    Array.isArray(plugin.connections) &&
    Array.isArray(plugin.skills)
  );
};

/** Bundled listings omit package files; `OpenTeamMarketplaceSource.plugin` reads a complete package. */
export const bundledOpenTeamMarketplace: OpenTeamMarketplaceManifest = {
  schemaVersion: 1,
  revision: "2026.10.28.1",
  plugins: pluginCatalog,
};

const withRevision = (plugin: PluginDefinition, revision: string): PluginDefinition => ({
  ...clonePluginDefinition(plugin),
  sourceRevision: plugin.sourceRevision ?? revision,
});

/**
 * Parse the deployment-owned OpenTeam marketplace format.
 *
 * The manifest is intentionally just JSON: self-hosters can mount a registry file without
 * running another service. Installed packages remain pinned because PluginService stores the
 * complete normalized plugin definition on installation.
 */
export const parseOpenTeamMarketplace = (value: unknown): OpenTeamMarketplaceManifest => {
  const manifest = objectValue(value);
  if (manifest.schemaVersion !== 1) {
    throw new Error("OpenTeam marketplace schemaVersion must be 1");
  }
  if (typeof manifest.revision !== "string" || !manifest.revision.trim()) {
    throw new Error("OpenTeam marketplace revision is required");
  }
  if (!Array.isArray(manifest.plugins) || !manifest.plugins.every(isPluginDefinition)) {
    throw new Error("OpenTeam marketplace plugins are invalid");
  }
  const plugins = (manifest.plugins as PluginDefinition[]).map(clonePluginDefinition);
  validatePluginCatalog(plugins);
  return {
    schemaVersion: 1,
    revision: manifest.revision,
    plugins,
  };
};

export class OpenTeamMarketplaceSource {
  private snapshot: Promise<OpenTeamMarketplaceManifest> | null = null;

  constructor(
    private readonly manifestPath = process.env.OPENTEAM_MARKETPLACE_FILE?.trim() || null,
    private readonly bundledManifest: OpenTeamMarketplaceManifest = bundledOpenTeamMarketplace,
    /** Complete packages behind the bundled manifest's listings. */
    private readonly readBundledPackage: (key: string) => Promise<PluginDefinition | undefined> = readPluginPackage
  ) {}

  async manifest(): Promise<OpenTeamMarketplaceManifest> {
    if (this.snapshot) return this.snapshot;
    this.snapshot = this.load();
    return this.snapshot;
  }

  /** Listings: bundled ones carry no package files. */
  async plugins(): Promise<PluginDefinition[]> {
    const manifest = await this.manifest();
    return manifest.plugins.map((plugin) => withRevision(plugin, manifest.revision));
  }

  /** One complete package. A mounted manifest is complete already; a bundled package is read from disk each time. */
  async plugin(key: string): Promise<PluginDefinition | undefined> {
    const manifest = await this.manifest();
    const listed = manifest.plugins.find((plugin) => plugin.key === key);
    const plugin = listed && !this.manifestPath ? await this.readBundledPackage(key) : listed;
    return plugin && withRevision(plugin, manifest.revision);
  }

  private async load(): Promise<OpenTeamMarketplaceManifest> {
    if (!this.manifestPath) return parseOpenTeamMarketplace(this.bundledManifest);
    const file = Bun.file(this.manifestPath);
    if (!(await file.exists())) {
      throw new Error(`OpenTeam marketplace file does not exist: ${this.manifestPath}`);
    }
    return parseOpenTeamMarketplace(await file.json());
  }
}
