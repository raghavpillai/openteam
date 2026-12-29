import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { PluginDefinition } from "@openteam/plugin-sdk";
import type { RouteContext } from "../../src/routes/context";
import { pluginQueryRoutes } from "../../src/routes/plugin-query";
import { PluginService } from "../../src/services/plugin-service";
import { canonicalJson, catalogView, definitionFromManifest } from "../../src/services/plugin/values";
import { dbIt } from "../harness";

const run = <T>(effect: Effect.Effect<T, unknown>) => Effect.runPromise(effect);
/** How listings and package views digested the stored manifest when they read it whole. */
const joined = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

dbIt("listings and package views keep their digests, update checks and rollback without reading package files", async ({ db: prisma, onClose }) => {
  const key = `views-${crypto.randomUUID()}`, scalarKey = `views-scalar-${crypto.randomUUID()}`;
  onClose(async () => {
    await service.close();
    await prisma.pluginInstallation.deleteMany({ where: { pluginKey: { in: [key, scalarKey] } } });
  });
  // A bundled package with a native binary, like the messaging connectors.
  const release = (payload: string): PluginDefinition => ({
    key, version: "1.0.0", name: "Views fixture", description: "Package view fixture", publisher: "OpenTeam",
    category: "Test", featured: false, components: ["mcp", "skills"],
    connections: [{ key: "remote", name: "Remote", transport: "http", auth: "none", endpoint: "https://example.test/mcp", tools: [] }],
    skills: [{ name: "fixture", description: "Fixture skill", body: "Read references/notes.md", path: "skills/fixture" }],
    icon: "assets/icon.png",
    files: { "skills/fixture/references/notes.md": "Notes ünïcödé 😀" },
    binaryFiles: { "assets/icon.png": "aWNvbg==", "connector/bin/linux.br": payload.repeat(512 * 1024) },
  });
  let catalog = [release("QUJD")];
  let packageReads = 0;
  const start = () => {
    const started = new PluginService(prisma, undefined, { syncPluginSkillCache: async () => {}, writeConnectorSecret: async () => {} });
    (started as unknown as { marketplace: unknown }).marketplace = {
      plugins: async () => catalog,
      plugin: async (candidate: string) => {
        packageReads++;
        return catalog.find((plugin) => plugin.key === candidate);
      },
    };
    return started;
  };
  let service = start();
  // A new catalog arrives with a new server version.
  const upgrade = async (next: PluginDefinition) => {
    await service.close();
    catalog = [next];
    service = start();
  };
  // As the app asks on every catalog change: whether this plugin has an update, and the package reads it took.
  const updateCheck = async () => {
    packageReads = 0;
    const { pluginKeys } = await run(service.management.packageUpdates());
    return { available: pluginKeys.includes(key), packageReads };
  };
  const row = () => prisma.pluginInstallation.findUniqueOrThrow({ where: { pluginKey: key } });
  const listed = async (pluginKey = key) => {
    const install = (await run(service.settings())).installs.find((candidate) => candidate.pluginKey === pluginKey);
    if (!install) throw new Error(`${pluginKey} is not listed`);
    return install;
  };

  const requestPackage = async (query: string) => {
    const url = new URL(`http://localhost/api/plugins/${key}/package${query}`);
    const response = await pluginQueryRoutes({
      app: { plugins: service } as RouteContext["app"],
      request: new Request(url), path: url.pathname, url, authMode: "disabled", authenticatedSessionId: null,
    });
    expect(response?.status).toBe(200);
    return response!.text();
  };

  await run(service.install(key));
  const installed = await row();
  expect(installed.sourceDigest).toBe(`sha256:${joined(installed.manifest)}`);
  const listing = await listed();
  expect(listing.packageDigest).toBe(joined(installed.manifest));
  expect(JSON.stringify(listing.catalog)).toBe(JSON.stringify(catalogView(definitionFromManifest(installed.manifest) as PluginDefinition, true)));
  expect(listing.catalog?.logoUrl).toBe("data:image/png;base64,aWNvbg==");
  expect(listing.hasSkills).toBe(true);
  let view = await run(service.management.package(key));
  expect(JSON.stringify(view.definition)).toBe(JSON.stringify(installed.manifest));
  expect(view).toMatchObject({ digest: joined(installed.manifest), hasRollback: false, update: null, skillSyncStatus: "ready" });

  expect(await updateCheck()).toEqual({ available: false, packageReads: 1 });
  expect(await updateCheck()).toEqual({ available: false, packageReads: 0 });

  // A new catalog revision with the same contents is not an update.
  await upgrade({ ...release("QUJD"), sourceRevision: "next-revision" });
  expect(await updateCheck()).toEqual({ available: false, packageReads: 1 });
  expect(await updateCheck()).toEqual({ available: false, packageReads: 0 });
  expect((await run(service.management.package(key))).update).toBeNull();

  // The same version with other files is still an update.
  await upgrade(release("REVG"));
  expect(await updateCheck()).toEqual({ available: true, packageReads: 1 });
  expect(await updateCheck()).toEqual({ available: true, packageReads: 0 });
  view = await run(service.management.package(key));
  expect(view.update?.digest).toBe(joined(catalog[0]));
  expect(view.update?.changes).toContain("Change supporting package files");
  // Both versions carry multi-megabyte binaries. A review needs only the change list and identifiers.
  const [summary, full] = await Promise.all([requestPackage("?view=summary"), requestPackage("")]);
  expect(Buffer.byteLength(summary)).toBeLessThan(1024);
  expect(JSON.parse(summary)).toEqual({
    definition: { version: "1.0.0", skills: [{ name: "fixture" }] },
    digest: view.digest, hasRollback: false, skillSyncStatus: "ready", skillSyncError: null,
    update: {
      definition: { version: "1.0.0", connections: [{ key: "remote" }] },
      digest: view.update!.digest, changes: view.update!.changes,
    },
  });
  expect(JSON.parse(full)).toEqual(view);
  await run(service.management.update(key, view.update?.digest ?? ""));
  const updated = await row();
  expect(updated.sourceDigest).toBe(`sha256:${joined(updated.manifest)}`);
  expect((await listed()).packageDigest).toBe(joined(updated.manifest));
  expect(await run(service.management.package(key))).toMatchObject({ digest: joined(updated.manifest), hasRollback: true, update: null });
  expect(JSON.parse(await requestPackage("?view=summary"))).toMatchObject({
    digest: joined(updated.manifest), hasRollback: true, update: null,
  });
  expect((await updateCheck()).available).toBe(false);

  await run(service.management.update(key, "", { rollback: true }));
  const restored = await row();
  expect(JSON.stringify(restored.manifest)).toBe(JSON.stringify(installed.manifest));
  expect(restored.sourceDigest).toBe(`sha256:${joined(installed.manifest)}`);
  view = await run(service.management.package(key));
  expect(view).toMatchObject({ digest: joined(installed.manifest), hasRollback: true });
  expect(view.update?.digest).toBe(joined(catalog[0]));
  expect((await updateCheck()).available).toBe(true);

  // Rows written by older servers: no digest, or a digest of something else. Each is computed once
  // and stored without touching updatedAt, which updates lock against.
  for (const stale of [null, "0".repeat(64)]) {
    await prisma.$executeRaw`UPDATE "PluginInstallation" SET "sourceDigest" = ${stale} WHERE "pluginKey" = ${key}`;
    const before = await row();
    const [first, second] = await Promise.all([listed(), listed()]);
    expect([first.packageDigest, second.packageDigest]).toEqual([joined(before.manifest), joined(before.manifest)]);
    const after = await row();
    expect(after.sourceDigest).toBe(`sha256:${joined(before.manifest)}`);
    expect(after.updatedAt).toEqual(before.updatedAt);
    await prisma.$executeRaw`UPDATE "PluginInstallation" SET "sourceDigest" = ${stale} WHERE "pluginKey" = ${key}`;
    expect((await run(service.management.package(key))).digest).toBe(joined(before.manifest));
    expect((await row()).sourceDigest).toBe(`sha256:${joined(before.manifest)}`);
  }

  // A manifest that is not an object is still listed, as before.
  await prisma.pluginInstallation.create({ data: { pluginKey: scalarKey, version: "0.0.0", name: "Scalar", publisher: "Test", manifest: "scalar" } });
  const scalar = await listed(scalarKey);
  expect(scalar.packageDigest).toBe(joined("scalar"));
  expect(scalar.catalog).toBeUndefined();
  await expect(run(service.management.packageSummary(scalarKey))).rejects.toThrow("Plugin not installed");
  await expect(run(service.management.package(scalarKey))).rejects.toThrow("Plugin not installed");
}, 60_000);
