import { expect, test } from "bun:test";
import { pluginPackageSummary, withPluginManifest, withPluginManifests, withPluginPackages } from "../src/plugin-packages";
import { pluginPackageRevision } from "../src/plugin-skill-catalog";

const setup = () => {
  const row = {
    id: crypto.randomUUID(),
    updatedAt: new Date(1_000),
    manifest: {
      key: "fixture",
      version: "1",
      skills: [],
      connections: [{ key: "main", events: { pollTool: "poll", source: "fixture" } }],
      files: { "commands/hello.md": "---\nname: hello\ndescription: Say hello\n---\nHello." } as Record<string, string>,
      binaryFiles: { "icon.png": "x".repeat(1_000_000) },
    },
  };
  let reads = 0;
  let failure: Error | undefined;
  const prisma = {
    pluginInstallation: {
      findUnique: async () => {
        reads += 1;
        if (failure) throw failure;
        return { manifest: row.manifest };
      },
    },
  } as unknown as Parameters<typeof pluginPackageSummary>[0];
  return { row, prisma, reads: () => reads, fail: (error?: Error) => { failure = error; } };
};

test("a plugin's bundled files are read once, however many checks and accounts need its settings", async () => {
  const { row, prisma, reads } = setup();
  const account = (id: string) => ({ id, installation: { id: row.id, updatedAt: row.updatedAt } });
  for (let check = 0; check < 5; check += 1) {
    const connections = await withPluginManifests(prisma, ["a", "b", "c", "d"].map(account));
    expect(connections.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    for (const { installation } of connections) {
      expect(installation.manifest.connections).toEqual(row.manifest.connections);
      expect(Object.keys(installation.manifest)).not.toContain("files");
      expect(Object.keys(installation.manifest)).not.toContain("binaryFiles");
    }
  }
  expect(reads()).toBe(1);
});

test("an updated plugin is read again, with the revision of its new files", async () => {
  const { row, prisma, reads } = setup();
  const before = await pluginPackageSummary(prisma, row);
  expect(before.revision).toBe(pluginPackageRevision(row.manifest));
  expect(before.runtime?.components.commands.map(({ name }) => name)).toEqual(["hello"]);

  row.manifest = { ...row.manifest, files: {} };
  row.updatedAt = new Date(2_000);
  const after = await pluginPackageSummary(prisma, row);
  expect(after.revision).toBe(pluginPackageRevision(row.manifest));
  expect(after.revision).not.toBe(before.revision);
  expect(after.digest).not.toBe(before.digest);
  expect(after.runtime?.components.commands).toEqual([]);
  expect(reads()).toBe(2);

  // The machine's clock can step back between two updates.
  row.manifest = { ...row.manifest, version: "3" };
  row.updatedAt = new Date(1_500);
  expect((await pluginPackageSummary(prisma, row)).manifest.version).toBe("3");
});

test("a failed read is retried, and an unreadable package still has settings", async () => {
  const { row, prisma, fail } = setup();
  fail(new Error("database unavailable"));
  await expect(pluginPackageSummary(prisma, row)).rejects.toThrow("database unavailable");
  fail();
  row.manifest.files[".cursor-plugin/plugin.json"] = "{";
  const summary = await pluginPackageSummary(prisma, row);
  expect(summary.manifest.key).toBe("fixture");
  expect(summary.runtime).toBeNull();
});

test("a plugin removed while a list is being read is left out, and other failures are not hidden", async () => {
  const kept = setup();
  const removed = { id: crypto.randomUUID(), updatedAt: new Date(1_000) };
  const prisma = {
    pluginInstallation: {
      findUnique: async ({ where }: { where: { id: string } }) => (where.id === removed.id ? null : { manifest: kept.row.manifest }),
    },
  } as unknown as typeof kept.prisma;
  expect((await withPluginPackages(prisma, [removed, kept.row])).map(({ id }) => id)).toEqual([kept.row.id]);
  const accounts = [removed, kept.row].map(({ id, updatedAt }) => ({ installation: { id, updatedAt } }));
  expect((await withPluginManifests(prisma, accounts)).map(({ installation }) => installation.id)).toEqual([kept.row.id]);
  await expect(withPluginManifest(prisma, accounts[0]!)).rejects.toThrow("no longer installed");

  const broken = setup();
  broken.fail(new Error("database unavailable"));
  await expect(withPluginPackages(broken.prisma, [broken.row])).rejects.toThrow("database unavailable");
});
