import { expect, test } from "bun:test";
import type { PrismaClient } from "@openteam/db";
import { Effect } from "effect";
import { PluginManagement } from "../../src/services/plugin/management";

test("checking for updates compares packages once until something changes", async () => {
  const plugin = { key: "fixture", name: "Fixture", version: "1.0.0", description: "Fixture", publisher: "OpenTeam",
    category: "Other", featured: false, components: ["skills"], connections: [],
    skills: [{ name: "fixture", description: "Fixture", body: "Fixture." }] };
  const row = { id: crypto.randomUUID(), pluginKey: plugin.key, updatedAt: new Date(1_000), manifest: plugin };
  let released = { ...plugin };
  let comparisons = 0;
  const prisma = {
    pluginInstallation: { findMany: async ({ select }: { select: { manifest?: boolean } }) => {
      if (select.manifest) comparisons += 1;
      return [structuredClone(row)];
    } },
    pluginSource: { findMany: async () => [] },
    pluginDraft: { findMany: async () => [] },
  } as unknown as PrismaClient;
  const management = new PluginManagement(
    prisma, async () => [released] as never, async () => undefined, async () => undefined, async () => undefined
  );
  const check = async () => (await Effect.runPromise(management.packageUpdates())).pluginKeys;

  released = { ...plugin, version: "1.0.1" };
  // Several desktops becoming active together share one comparison.
  expect(await Promise.all([check(), check(), check()])).toEqual([["fixture"], ["fixture"], ["fixture"]]);
  expect(await check()).toEqual(["fixture"]);
  expect(comparisons).toBe(1);

  row.manifest = released;
  row.updatedAt = new Date(2_000);
  expect(await check()).toEqual([]);
  expect(comparisons).toBe(2);
});
