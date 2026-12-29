import { expect, test } from "bun:test";
import type { PrismaClient } from "@openteam/db";
import { PluginService } from "../../src/services/plugin-service";

const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" } });

test("a catalog refresh lists ready remote accounts again, at most once a minute", async () => {
  const updatedAt = new Date("2026-12-07T12:00:00Z");
  let connection = {
    id: crypto.randomUUID(), installationId: crypto.randomUUID(), name: "T3 Code", alias: "default",
    connectorKey: "t3-code", transport: "http", status: "ready", authType: "oauth",
    endpoint: "http://127.0.0.1:3791/mcp", configuration: {}, credentials: {}, runtimeGeneration: 3,
    lastCheckedAt: null as Date | null, updatedAt, toolSnapshot: [tool("t3_thread_read")] as unknown[],
    installation: { id: crypto.randomUUID(), updatedAt: new Date(), status: "installed", pluginKey: "t3-code" },
  };
  const claims: unknown[] = [];
  const prisma = { pluginInstallation: { findUnique: async () => ({ manifest: {} }) }, pluginConnection: {
    findMany: async () => [structuredClone(connection)],
    updateMany: async ({ where, data }: { where: { OR: [unknown, { lastCheckedAt: { lt: Date } }] }; data: { lastCheckedAt: Date; updatedAt: Date } }) => {
      const due = !connection.lastCheckedAt || connection.lastCheckedAt < where.OR[1].lastCheckedAt.lt;
      if (!due) return { count: 0 };
      claims.push(data);
      connection = { ...connection, lastCheckedAt: data.lastCheckedAt, updatedAt: data.updatedAt };
      return { count: 1 };
    },
  } } as unknown as PrismaClient;
  const service = new PluginService(prisma);
  let remote: unknown[] | Error = [tool("t3_thread_read"), tool("t3_environment_links")];
  const listed: string[] = [], changed: string[] = [], authChecks: unknown[] = [];
  const internal = service as unknown as {
    http: { discover(id: string): Promise<unknown[]> };
    transport: { recoverHttpAuthorization(connection: unknown, error: unknown): Promise<void> };
    markReady(connection: unknown, tools: unknown[], kind?: string): Promise<void>;
  };
  internal.http.discover = async (id) => { listed.push(id); if (remote instanceof Error) throw remote; return remote; };
  internal.transport.recoverHttpAuthorization = async (_, error) => { authChecks.push(error); };
  internal.markReady = async (_, tools, kind) => { changed.push(kind ?? ""); connection = { ...connection, toolSnapshot: tools }; };
  try {
    // A tool that appeared on the remote server is picked up, without touching updatedAt.
    await service.refreshRemoteTools();
    expect(changed).toEqual(["connection.tools_changed"]);
    expect(connection.toolSnapshot).toHaveLength(2);
    expect(connection.updatedAt).toEqual(updatedAt);

    // Within the minute nothing is listed again, even when several turns ask at once.
    await Promise.all([service.refreshRemoteTools(), service.refreshRemoteTools()]);
    expect(listed).toHaveLength(1);

    // Later, an unchanged list writes nothing beyond the check time.
    connection = { ...connection, lastCheckedAt: new Date(Date.now() - 61_000) };
    await service.refreshRemoteTools();
    expect(listed).toHaveLength(2);
    expect(changed).toHaveLength(1);

    // A failed listing keeps the last known tools and goes through the sign-in check.
    connection = { ...connection, lastCheckedAt: new Date(Date.now() - 61_000) };
    remote = new Error("401 Unauthorized");
    await service.refreshRemoteTools();
    expect(authChecks).toEqual([remote]);
    expect(connection.toolSnapshot).toHaveLength(2);
    expect(claims).toHaveLength(3);

    // The background check waits five minutes between listings; a missed tool waits one.
    remote = [tool("t3_thread_read"), tool("t3_environment_links")];
    connection = { ...connection, lastCheckedAt: new Date(Date.now() - 120_000) };
    await (service as unknown as { refreshRemoteToolsInBackground(): Promise<void> }).refreshRemoteToolsInBackground();
    expect(listed).toHaveLength(3);
    connection = { ...connection, lastCheckedAt: new Date(Date.now() - 301_000) };
    await (service as unknown as { refreshRemoteToolsInBackground(): Promise<void> }).refreshRemoteToolsInBackground();
    expect(listed).toHaveLength(4);
  } finally {
    await service.close();
  }
});
