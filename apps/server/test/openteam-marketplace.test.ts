import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledOpenTeamMarketplace, OpenTeamMarketplaceSource, parseOpenTeamMarketplace } from "../src/plugins/openteam-marketplace";

test("ships a first-party, versioned marketplace and accepts a deployment-owned manifest", async () => {
  const plugins = await new OpenTeamMarketplaceSource(undefined, bundledOpenTeamMarketplace).plugins();
  expect(plugins.find(plugin => plugin.key === "1password")?.components).toEqual(["skills"]);
  // Upstream packages pin their own revision; unpinned packages use the catalog revision.
  expect(plugins.map((plugin) => plugin.sourceRevision)).toEqual(
    bundledOpenTeamMarketplace.plugins.map((plugin) => plugin.sourceRevision ?? bundledOpenTeamMarketplace.revision));
  const manifest = parseOpenTeamMarketplace({ schemaVersion: 1, revision: "example-7", plugins: [{
    key: "self-hosted-mail-room", version: "1.2.3", name: "Mail Room", description: "Work with a self-hosted mail MCP.", publisher: "Example Company",
    category: "Inbox & Collaboration", featured: false, components: ["mcp"], homepageUrl: null, sourceUrl: null, sourceRevision: null, logoUrl: null,
    setupFields: [{ key: "MAIL_TOKEN", label: "Mail token", required: true, secret: true }], skills: [],
    connections: [{ key: "mail", name: "Mail Room", transport: "http", auth: "token", endpoint: "https://mcp.example.test",
      configuration: { headers: { Authorization: String.raw`Bearer \${MAIL_TOKEN}` } }, tools: [] }],
  }] });
  expect(await new OpenTeamMarketplaceSource(undefined, manifest).plugins()).toEqual([
    expect.objectContaining({ key: "self-hosted-mail-room", version: "1.2.3", sourceRevision: "example-7" }),
  ]);
  // A mounted manifest is complete; its listings are its packages.
  const directory = await mkdtemp(join(tmpdir(), "openteam-marketplace-"));
  try {
    await Bun.write(join(directory, "marketplace.json"), JSON.stringify(manifest));
    const mounted = new OpenTeamMarketplaceSource(join(directory, "marketplace.json"));
    expect(await mounted.plugin("self-hosted-mail-room")).toEqual((await mounted.plugins())[0]!);
    expect(await mounted.plugin("1password")).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bundled listings leave package files on disk until a complete package is read", async () => {
  const source = new OpenTeamMarketplaceSource(null);
  const listed = (await source.plugins()).find((plugin) => plugin.key === "whatsapp")!;
  const complete = (await source.plugin("whatsapp"))!;
  expect(listed.files).toBeUndefined();
  expect(complete.files?.["connector/server.mjs"]).toBeDefined();
  expect(Object.keys(complete.binaryFiles ?? {}).length).toBeGreaterThan(Object.keys(listed.binaryFiles ?? {}).length);
  const { files: _files, binaryFiles: _binaryFiles, ...metadata } = complete;
  const { files: _none, binaryFiles: _icon, ...listedMetadata } = listed;
  expect(listedMetadata).toEqual(metadata);
  expect(await source.plugin("missing-plugin")).toBeUndefined();
});
