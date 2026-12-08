import { expect, test } from "bun:test";
import { Effect } from "effect";
import { PluginService } from "../../src/services/plugin-service";
import { accountDetails, readAccountIdentity } from "../../src/services/plugin/account-details";
import { dbIt, gate } from "../harness";

const run = Effect.runPromise;

test("account checks extract only the supported display identity from MCP results", () => {
  expect(readAccountIdentity("github", {
    structuredContent: { login: "maya-work", email: "hidden@example.test", token: "private" },
  })).toBe("@maya-work");
  expect(readAccountIdentity("gmail", {
    content: [{ type: "text", text: JSON.stringify({ emailAddress: "maya@example.test", messagesTotal: 7 }) }],
  })).toBe("maya@example.test");
  expect(readAccountIdentity("gmail", {
    structuredContent: { emailAddress: "[redacted]@example.test" },
  })).toBeUndefined();
  expect(readAccountIdentity("github", {
    isError: true, structuredContent: { login: "maya-work" },
  })).toBeUndefined();
});

test.each([
  ["google-calendar", { emailAddress: "maya@example.test" }, "maya@example.test"],
  ["google-drive", { displayName: "Maya Chen" }, "Maya Chen"],
  ["linear", { email: "maya@example.test", teams: [{ name: "Private" }] }, "maya@example.test"],
  ["granola", { account: { email: "maya@example.test" }, active_workspace: { name: "Other" } }, "maya@example.test"],
  ["notion", { results: [{ bot: { workspace_name: "Research" } }] }, "Research"],
  ["t3-code", { environmentId: "environment-a", label: "Build machine" }, "Build machine"],
  ["signal", { linked: true, account: { number: "+15551234567" } }, "•••• 4567"],
  ["whatsapp", { authenticated: true, linked_jid: "15551234567:2@s.whatsapp.net" }, "•••• 4567"],
] as const)("%s exposes only the selected profile detail", (plugin, structuredContent, identity) => {
  expect(readAccountIdentity(plugin, { structuredContent })).toBe(identity);
});

test("linked-device checks omit unlinked accounts and opaque WhatsApp identifiers", () => {
  expect(readAccountIdentity("signal", { structuredContent: { linked: false, account: { number: "+15551234567" } } }))
    .toBeUndefined();
  expect(readAccountIdentity("whatsapp", { structuredContent: { authenticated: true, linked_jid: "123456789012345@lid" } }))
    .toBeUndefined();
});

test("remote connection details expose only the configured host", () => {
  const connection = {
    authType: "oauth",
    connectorKey: "t3-code",
    transport: "http",
    endpoint: "${mcpUrl}",
    configuration: { values: { mcpUrl: "https://fixture.example.test/mcp?account=internal" } },
    credentials: { values: { mcpUrl: "https://private.example.test/" } },
    status: "disconnected",
    toolSnapshot: [],
    accountIdentity: "old identity",
  };
  expect(accountDetails("t3-code", connection)).toEqual({
    method: "Browser sign-in",
    configuredTarget: "fixture.example.test",
    verifiedIdentity: undefined,
  });
  const ready = { ...connection, status: "ready", accountIdentity: "Build machine" };
  const tool = { name: "t3_environment_read", description: "Read the environment label", inputSchema: { type: "object" }, risk: "read" };
  expect(accountDetails("t3-code", { ...ready, toolSnapshot: [tool] })).toMatchObject({
    verifiedDestination: "Build machine", canCheck: true,
  });
  expect(accountDetails("t3-code", { ...ready, toolSnapshot: [{ ...tool, risk: "write" }] }).canCheck)
    .toBeUndefined();
});

dbIt("account details stay on the checked account and a delayed check cannot restore a replaced identity", async ({ db, onClose }) => {
  const checkStarted = gate();
  const releaseCheck = gate();
  let checkCalls = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = await request.json();
      if (message.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (message.method === "initialize") {
        result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "Account check fixture", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = { tools: [{
          name: "get_me", inputSchema: { type: "object" }, annotations: { readOnlyHint: true },
        }] };
      } else if (message.method === "tools/call" && message.params.name === "get_me") {
        checkCalls++;
        const token = request.headers.get("authorization");
        if (checkCalls === 2) {
          checkStarted.resolve();
          await releaseCheck.promise;
        }
        result = { structuredContent: { login: token === "Bearer fixture-work-token" ? "maya-work" : "maya-personal" }, content: [] };
      } else {
        return new Response(null, { status: 400 });
      }
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    },
  });
  const service = new PluginService(db);
  const otherServer = new PluginService(db);
  onClose(async () => {
    releaseCheck.resolve();
    await service.close();
    await otherServer.close();
    provider.stop(true);
    await db.pluginInstallation.deleteMany({ where: { pluginKey: "github" } });
  });
  await run(service.install("github"));
  const settings = async () => (await run(service.settings())).installs.find(plugin => plugin.pluginKey === "github")!.connections;
  const [work] = await settings();
  const { id: personalId } = await run(service.addAccount(work!.id, "Personal"));
  const configure = async (server: PluginService, id: string, token: string) => {
    await run(server.configuration.save(id, {
      endpoint: `${provider.url.origin}/mcp`,
      secrets: { token: { action: "replace", value: token } },
    }));
    await run(server.connect(id));
  };
  await configure(service, work!.id, "fixture-work-token");
  await configure(service, personalId, "fixture-personal-token");
  await settings();
  expect(checkCalls).toBe(0);

  await run(service.checkAccount(work!.id));
  const identities = (await settings()).map(account => [account.id, account.accountDetails?.verifiedIdentity]);
  expect(identities).toContainEqual([work!.id, "@maya-work"]);
  expect(identities).toContainEqual([personalId, undefined]);
  expect((await run(service.pollConnectionStatuses([work!.id]))).connections[0]?.accountDetails)
    .toMatchObject({ method: "Access token", canCheck: true, verifiedIdentity: "@maya-work" });

  const delayedCheck = run(Effect.flip(service.checkAccount(work!.id)));
  await checkStarted.promise;
  try {
    await configure(otherServer, work!.id, "fixture-replacement-token");
  } finally {
    releaseCheck.resolve();
  }
  expect(await delayedCheck).toMatchObject({ code: "plugin_connection_changed" });
  expect((await settings()).find(account => account.id === work!.id)?.accountDetails?.verifiedIdentity)
    .toBeUndefined();
  await run(service.checkAccount(personalId));
  expect((await settings()).find(account => account.id === personalId)?.accountDetails?.verifiedIdentity)
    .toBe("@maya-personal");
}, 20_000);
