import { afterEach, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { McpHttpClientManager } from "../../src/plugins/mcp-client-manager";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const idSchema = (type: string) => ({ $id: "https://example.test/result", type: "object", required: ["id"], properties: { id: { type } } });

/** One connection to a server whose tools describe their results, as they are now and after `change`. */
function connect(outputSchema: object, count = 1) {
  let schema = outputSchema, structuredContent: object | undefined = { id: "one" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = await request.json() as { id?: number; method: string };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "typed", version: "1" } }
        : message.method === "tools/list"
          ? { tools: Array.from({ length: count }, (_, index) => ({ name: `tool-${index}`, inputSchema: { type: "object" }, outputSchema: schema })) }
          : { content: [{ type: "text", text: "done" }], structuredContent };
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    },
  });
  const manager = new McpHttpClientManager();
  cleanups.push(() => manager.closeAll(), () => server.stop(true));
  const options = { endpoint: `http://127.0.0.1:${server.port}/mcp` };
  return {
    refresh: () => manager.discover("typed", options),
    call: () => manager.call("typed", options, "tool-0", {}),
    respond: (value: object | undefined) => { structuredContent = value; },
    change: (value: object) => { schema = value; },
  };
}

test("refreshing tools on one connection keeps nothing from the earlier listings", async () => {
  const tools = 20, refreshes = 60;
  const connection = connect({ type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1 } } }, tools);
  const functions = () => { Bun.gc(true); return heapStats().objectTypeCounts.Function ?? 0; };
  await connection.refresh();
  await connection.call();
  const before = functions();
  for (let index = 0; index < refreshes; index++) await connection.refresh();
  expect(functions() - before).toBeLessThan(tools * refreshes / 4);
});

test("a result is checked against the newest listing", async () => {
  const connection = connect(idSchema("string"));
  await connection.refresh();
  expect(await connection.call()).toMatchObject({ structuredContent: { id: "one" } });
  connection.respond({ id: 1 });
  await expect(connection.call()).rejects.toThrow("output schema");
  connection.respond(undefined);
  await expect(connection.call()).rejects.toThrow("did not return structured content");

  connection.change(idSchema("number"));
  connection.respond({ id: 1 });
  await connection.refresh();
  expect(await connection.call()).toMatchObject({ structuredContent: { id: 1 } });
});

test("a result schema that cannot be read neither blocks the connection nor loses the result", async () => {
  const connection = connect({ type: "object", properties: { id: { $ref: "#/$defs/missing" } } });
  expect(await connection.refresh()).toHaveLength(1);
  expect(await connection.call()).toMatchObject({ structuredContent: { id: "one" } });
});

test("a file result may be large or split into lines, but must be base64", async () => {
  const connection = connect({ type: "object", properties: { data: { type: "string", format: "byte" } } });
  await connection.refresh();
  for (const data of [Buffer.alloc(9 * 1024 * 1024, 42).toString("base64"), `${"QUFB".repeat(19)}\r\n${"QUFB".repeat(3)}\n`]) {
    connection.respond({ data });
    expect(await connection.call()).toMatchObject({ structuredContent: { data } });
  }
  connection.respond({ data: "not base64" });
  await expect(connection.call()).rejects.toThrow("output schema");
});
