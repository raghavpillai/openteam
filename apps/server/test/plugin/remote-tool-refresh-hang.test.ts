import { expect, test } from "bun:test";
import type { PrismaClient } from "@openteam/db";
import { McpHttpClientManager } from "../../src/plugins/mcp-client-manager";
import { PluginService } from "../../src/services/plugin-service";

const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" } });

/** A minimal streamable-HTTP MCP server. `hang` accepts requests and never answers them. */
function mcpServer(tools: unknown[], hang = false) {
  const state = { hang };
  const pending: ((response: Response) => void)[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    async fetch(request) {
      if (state.hang) return new Promise<Response>((resolve) => pending.push(resolve));
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = await request.json() as { id?: number; method: string };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } }
        : message.method === "tools/list" ? { tools } : {};
      return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: { "mcp-session-id": "s1" } });
    },
  });
  return { state, url: `http://127.0.0.1:${server.port}/mcp`, stop: () => { for (const resolve of pending) resolve(new Response(null, { status: 503 })); server.stop(true); } };
}

test("a hanging or unreachable remote server cannot stall the refresh or other accounts", async () => {
  const hung = mcpServer([], true);
  const healthy = mcpServer([tool("read"), tool("added")]);
  const down = mcpServer([]);
  const downUrl = down.url;
  down.stop();
  const row = (name: string, endpoint: string) => ({
    id: crypto.randomUUID(), installationId: crypto.randomUUID(), name, alias: "default", connectorKey: name,
    transport: "http", status: "ready", authType: "none", endpoint, configuration: {}, credentials: {},
    runtimeGeneration: 1, lastCheckedAt: null as Date | null, updatedAt: new Date(),
    toolSnapshot: [tool("read")] as unknown[], installation: { id: crypto.randomUUID(), updatedAt: new Date(), status: "installed", pluginKey: name },
  });
  const rows = [row("hung", hung.url), row("healthy", healthy.url), row("down", downUrl)];
  const byId = (id: string) => rows.find((candidate) => candidate.id === id)!;
  const prisma = { pluginInstallation: { findUnique: async () => ({ manifest: {} }) }, pluginConnection: {
    findMany: async () => rows.filter((candidate) => !candidate.lastCheckedAt || candidate.lastCheckedAt.getTime() < Date.now() - 60_000).map((candidate) => structuredClone(candidate)),
    findUnique: async ({ where }: { where: { id: string } }) => structuredClone(byId(where.id)),
    updateMany: async ({ where, data }: { where: { id: string }; data: { lastCheckedAt: Date } }) => {
      const current = byId(where.id);
      if (current.lastCheckedAt && current.lastCheckedAt.getTime() >= Date.now() - 60_000) return { count: 0 };
      current.lastCheckedAt = data.lastCheckedAt;
      return { count: 1 };
    },
  } } as unknown as PrismaClient;
  const service = new PluginService(prisma);
  // The client abandons a hung handshake after this long; real checks are at least a minute apart.
  const connectTimeoutMs = 12_000;
  (service as unknown as { http: McpHttpClientManager }).http = new McpHttpClientManager(connectTimeoutMs);
  const changed: string[] = [];
  const internal = service as unknown as { markReady(connection: { id: string }, tools: unknown[], kind?: string): Promise<void> };
  internal.markReady = async (connection, tools, kind) => { changed.push(`${byId(connection.id).name}:${kind}`); byId(connection.id).toolSnapshot = tools; };
  try {
    const started = performance.now();
    await service.refreshRemoteTools();
    const elapsed = performance.now() - started;
    // Bounded by the 10 s per-account limit, not by the hung server.
    expect(elapsed).toBeGreaterThan(9_000);
    expect(elapsed).toBeLessThan(13_000);
    // The healthy account still picked up its new tool.
    expect(changed).toEqual(["healthy:connection.tools_changed"]);
    expect(rows[1]!.toolSnapshot).toHaveLength(2);
    // The hung and unreachable accounts keep their last known tools and stay ready.
    for (const account of [rows[0]!, rows[2]!]) {
      expect(account.status).toBe("ready");
      expect(account.toolSnapshot).toHaveLength(1);
      expect(account.lastCheckedAt).not.toBeNull();
    }
    // Asking again right away does not pile another request onto the hung server.
    const again = performance.now();
    await service.refreshRemoteTools();
    expect(performance.now() - again).toBeLessThan(1_000);

    // Once the hung server answers again, its next check lists it normally.
    hung.state.hang = false;
    await Bun.sleep(Math.max(0, connectTimeoutMs - (performance.now() - started)) + 500);
    rows[0]!.lastCheckedAt = new Date(Date.now() - 61_000);
    const recovered = performance.now();
    await service.refreshRemoteTools();
    expect(performance.now() - recovered).toBeLessThan(5_000);
    expect(changed).toEqual(["healthy:connection.tools_changed", "hung:connection.tools_changed"]);
    expect(rows[0]!.toolSnapshot).toHaveLength(0);
  } finally {
    hung.stop();
    healthy.stop();
    await service.close();
  }
}, 60_000);
