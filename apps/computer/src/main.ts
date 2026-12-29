import { FormPreparationError } from "./user-form-host";
import { startBrowserNetwork } from "./browser-network";
import { ComputerDisplaySettings } from "./display-settings";
import { startMemoryLimits } from "./desktop-memory";
import { desktopIdleCloseMs } from "./screen/idle";
import { FORM_PREPARATION_FAILURE_MESSAGES } from "@openteam/contracts";
import { timingSafeEqual } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type BotTranscriptView,
  ComputerTurnRequest,
  ScreenActionInput,
  ScreenClipboardInput,
  ScreenPauseInput,
  ScreenTakeoverInput,
  ScreenControlIdentity,
  serverInferenceSettings,
  type TranscriptEventView,
} from "@openteam/contracts";
import {
  COMPUTER_API_PATHS,
  parseComputerInferenceRequest,
} from "@openteam/contracts/service-protocol";
import { Schema } from "effect";
import { keepSources } from "./apt-packages";
import { createBoxClock } from "./box-clock";
import { BoxStoreSync } from "./box-store-sync";
import { computerEventStream } from "./computer-event-stream";
import { BotAgentStore } from "./bot-agent-store";
import { StdioMcpManager } from "./mcp-manager";
import { McpRuntimeRouter } from "./mcp-runtime-router";
import { resolveWorkspacePath } from "./paths";
import { ComputerRuntime } from "./runtime";
import { turnStartStatus } from "./turn-start-errors";
import { checkWebProvider, parseWebProviderCheck } from "./web-provider-check";
import { inferenceFailure } from "./inference-error";
import { boundToolImage } from "./runtime/image-input";
import { checkAgentWorkspace, checkDesktopAvailable, ComputerReadiness } from "./readiness";
import { ScreenBroker } from "./screen-broker";
import { TranscriptMirror } from "./transcript-mirror";

const port = Number(process.env.OPENTEAM_COMPUTER_PORT ?? 8790);
const controlToken = process.env.OPENTEAM_CONTROL_TOKEN ?? "local-compose-only-change-me";
const workspaceRoot = resolve(process.env.OPENTEAM_WORKSPACE_ROOT ?? "/workspace");
const browserNetwork = await startBrowserNetwork(process.env.OPENTEAM_SERVER_URL ?? "http://127.0.0.1:8787", controlToken);
const readiness = new ComputerReadiness(() => checkAgentWorkspace(workspaceRoot));
const setBoxClock = createBoxClock();
const displaySettings = new ComputerDisplaySettings(async () => {
  const response = await fetch(
    `${process.env.OPENTEAM_SERVER_URL ?? "http://127.0.0.1:8787"}/api/v0/internal/computer-display`,
    { headers: { authorization: `Bearer ${controlToken}` }, signal: AbortSignal.timeout(5_000) }
  );
  if (!response.ok) throw new Error("Computer display settings are unavailable");
  return response.json();
});
const screens = new ScreenBroker(undefined, () => displaySettings.get());
const agentStores = new BotAgentStore();
const boxStore = new BoxStoreSync({
  hasLiveAgentHandle: (agentId) => agentStores.hasLiveHandle(agentId),
});
await boxStore.start();
const transcripts = new TranscriptMirror();
const runtime = new ComputerRuntime(screens, agentStores, ({ botId, screenBotId }) => {
  // Only the browser this turn used; other running profiles keep the periodic interval.
  const profile = screens.takeBrowserUse(screenBotId);
  boxStore.scheduleSnapshot(5_000, {
    agentIds: [botId],
    workspace: true,
    pi: true,
    ...(profile ? { chromeProfiles: [profile] } : {}),
  });
});
screens.startTabUnload((botId) => runtime.screenBusy(botId), (botId) => runtime.formTabs(botId));
// Settings > Computers > Advanced can set how much memory the computer and each desktop may use.
startMemoryLimits(async () => {
  const response = await fetch(
    `${process.env.OPENTEAM_SERVER_URL ?? "http://127.0.0.1:8787"}/api/v0/internal/computer-memory`,
    { headers: { authorization: `Bearer ${controlToken}` }, signal: AbortSignal.timeout(5_000) }
  );
  if (!response.ok) throw new Error("Computer memory settings are unavailable");
  return response.json();
});
// Settings > Computers can ask for browsers and desktops nobody has used for a while to be closed.
// It is off unless set there, and a server that cannot be asked changes nothing.
let idleCloseMs = 0;
screens.startIdleClose((botId) => runtime.screenBusy(botId), async () => {
  try {
    const response = await fetch(
      `${process.env.OPENTEAM_SERVER_URL ?? "http://127.0.0.1:8787"}/api/v0/internal/computer-browser`,
      { headers: { authorization: `Bearer ${controlToken}` }, signal: AbortSignal.timeout(5_000) }
    );
    if (response.ok) idleCloseMs = desktopIdleCloseMs(((await response.json()) as { idleCloseMinutes?: unknown }).idleCloseMinutes);
    else await response.body?.cancel();
  } catch { /* keep the last answer */ }
  return idleCloseMs;
});
const stdioMcp = new McpRuntimeRouter(new StdioMcpManager());

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });

const authorized = (request: Request): boolean => {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const expectedBytes = Buffer.from(controlToken);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
};

const safePath = (input: string): string => resolveWorkspacePath(input, workspaceRoot);

const transcriptEventFromStore = (
  botId: string,
  row: { id: string; entry: Record<string, unknown> }
): TranscriptEventView | null => {
  const nested = row.entry.event;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const event = nested as TranscriptEventView;
    if (event.id === row.id && event.botId === botId && typeof event.at === "string") return event;
  }
  const at = typeof row.entry.at === "string" ? row.entry.at : new Date(0).toISOString();
  const metadata =
    row.entry.metadata &&
    typeof row.entry.metadata === "object" &&
    !Array.isArray(row.entry.metadata)
      ? (row.entry.metadata as Record<string, unknown>)
      : {};
  const channel =
    row.entry.channel && typeof row.entry.channel === "object" && !Array.isArray(row.entry.channel)
      ? (row.entry.channel as TranscriptEventView["channel"])
      : null;
  if (row.entry.kind === "message") {
    const role = row.entry.role;
    const fromAgent =
      metadata.fromAgent &&
      typeof metadata.fromAgent === "object" &&
      !Array.isArray(metadata.fromAgent)
        ? (metadata.fromAgent as Record<string, unknown>)
        : null;
    const senderKind = role === "assistant" ? "agent" : role === "user" ? "user" : "system";
    return {
      schemaVersion: 1,
      id: row.id,
      botId,
      at,
      type: "visible_message",
      channel,
      sender: {
        kind: senderKind,
        botId:
          senderKind === "agent" && typeof row.entry.senderBotId === "string"
            ? row.entry.senderBotId
            : null,
        name:
          typeof fromAgent?.name === "string"
            ? fromAgent.name
            : senderKind === "user"
              ? "User"
              : senderKind === "agent"
                ? "Agent"
                : "System",
      },
      content: typeof row.entry.content === "string" ? row.entry.content : "",
      metadata,
    };
  }
  if (row.entry.kind === "event" && typeof row.entry.type === "string") {
    return {
      schemaVersion: 1,
      id: row.id,
      botId,
      at,
      type: row.entry.type as TranscriptEventView["type"],
      channel,
      sender: null,
      content: typeof row.entry.content === "string" ? row.entry.content : null,
      metadata,
    };
  }
  return null;
};

const conversationEnvelopeFromEvent = (event: TranscriptEventView) => ({
  role:
    event.sender?.kind === "agent"
      ? "assistant"
      : event.sender?.kind === "user"
        ? "user"
        : "system",
  content: event.content ?? "",
  eventId: event.id,
  at: event.at,
  channel: event.channel,
});

const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  idleTimeout: 255,
  async fetch(request, requestServer) {
    const url = new URL(request.url);
    if (url.pathname === "/health" || url.pathname === "/health/authenticated") {
      if (url.pathname === "/health/authenticated" && !authorized(request))
        return json({ error: "unauthorized" }, 401);
      try {
        const timed = async <T,>(step: string, run: () => Promise<T>): Promise<T> => {
          const started = performance.now();
          try {
            return await run();
          } finally {
            const elapsed = performance.now() - started;
            if (elapsed >= 1_000) {
              console.warn(`Computer health: ${step} took ${Math.round(elapsed)}ms`);
            }
          }
        };
        const [inference, agentReady] = await Promise.all([
          timed("inference diagnostics", () =>
            runtime.inferenceDiagnostics(url.searchParams.get("model") ?? undefined)
          ),
          timed("agent workspace readiness", () => readiness.check()),
        ]);
        return json(
          {
            status: agentReady ? "ready" : "degraded",
            inference,
            agentExecution: agentReady ? "ready" : "unavailable",
          },
          agentReady ? 200 : 503
        );
      } catch (error) {
        return json(
          {
            status: "degraded",
            inference: runtime.diagnostics,
            error: error instanceof Error ? error.message : String(error),
          },
          503
        );
      }
    }
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    if (url.pathname === "/v1/browser-network" && request.method === "GET") return json(browserNetwork.status());

    try {
      if (url.pathname === "/v1/browser-network/quality" && request.method === "POST") {
        try { return json(await browserNetwork.quality(), 200, { "cache-control": "no-store" }); }
        catch { return json({ error: "Could not test the active browser connection" }, 503); }
      }
      if (url.pathname === "/v1/browser-network/egress" && request.method === "POST") {
        try { return json(await browserNetwork.egress()); }
        catch { return json({ error: "Could not check browser exit connection" }, 503); }
      }
      if (request.method === "GET" && url.pathname === "/v1/task-capabilities") {
        return json({
          boxAvailable: await readiness.check(),
          desktopAvailable: checkDesktopAvailable(),
        });
      }
      if (request.method === "PUT" && url.pathname === "/v1/directories") {
        const body = (await request.json()) as { paths?: unknown };
        if (!Array.isArray(body.paths) || body.paths.some((path) => typeof path !== "string")) {
          return json({ error: "paths must be an array of strings" }, 400);
        }
        const directories = [];
        for (const requested of body.paths as string[]) {
          const path = safePath(requested);
          await mkdir(path, { recursive: true });
          const actual = await realpath(path);
          safePath(actual);
          directories.push(actual);
        }
        return json({ directories });
      }

      if (request.method === "GET" && url.pathname === COMPUTER_API_PATHS.inferenceProviders) {
        return json(await runtime.providerCatalog(url.searchParams.get("provider") ?? undefined));
      }

      if (
        request.method === "POST" &&
        url.pathname === COMPUTER_API_PATHS.inferenceSettingsVerify
      ) {
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body.providerId !== "string" || typeof body.modelId !== "string") {
          return json({ error: "providerId, modelId, and reasoning are required" }, 400);
        }
        const settings = serverInferenceSettings(body.providerId, body.modelId, body.reasoning);
        await runtime.verifyInferenceSettings(settings);
        return json({ settings });
      }

      const providerAuthStartMatch = url.pathname.match(
        /^\/v1\/inference\/providers\/([^/]+)\/auth-sessions$/
      );
      if (request.method === "POST" && providerAuthStartMatch?.[1]) {
        const body = (await request.json().catch(() => null)) as { authType?: unknown } | null;
        if (body?.authType !== "api_key" && body?.authType !== "oauth") {
          return json({ error: "authType must be api_key or oauth" }, 400);
        }
        return json(
          await runtime.startInferenceProviderAuth(
            decodeURIComponent(providerAuthStartMatch[1]),
            body.authType
          ),
          201
        );
      }

      const providerMatch = url.pathname.match(/^\/v1\/inference\/providers\/([^/]+)$/);
      if (request.method === "DELETE" && providerMatch?.[1]) {
        await runtime.disconnectInferenceProvider(decodeURIComponent(providerMatch[1]));
        return json({ ok: true });
      }

      const authResponseMatch = url.pathname.match(
        /^\/v1\/inference\/auth-sessions\/([^/]+)\/respond$/
      );
      if (request.method === "POST" && authResponseMatch?.[1]) {
        const body = (await request.json().catch(() => null)) as {
          promptId?: unknown;
          value?: unknown;
        } | null;
        if (
          typeof body?.promptId !== "string" ||
          typeof body.value !== "string" ||
          body.value.length === 0 ||
          body.value.length > 20_000
        ) {
          return json({ error: "promptId and value are required" }, 400);
        }
        return json(
          await runtime.respondToInferenceProviderAuth(
            decodeURIComponent(authResponseMatch[1]),
            body.promptId,
            body.value
          )
        );
      }

      const authSessionMatch = url.pathname.match(/^\/v1\/inference\/auth-sessions\/([^/]+)$/);
      if (request.method === "GET" && authSessionMatch?.[1]) {
        return json(
          await runtime.inferenceProviderAuthSession(decodeURIComponent(authSessionMatch[1]))
        );
      }
      if (request.method === "DELETE" && authSessionMatch?.[1]) {
        await runtime.cancelInferenceProviderAuth(decodeURIComponent(authSessionMatch[1]));
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/v1/web-providers/check") {
        let input;
        try {
          input = parseWebProviderCheck(await request.json());
        } catch {
          return json({ error: "Invalid web provider check" }, 400);
        }
        return json(await checkWebProvider(input, AbortSignal.timeout(60_000)));
      }

      if (request.method === "PUT" && url.pathname.startsWith("/v1/workspaces/")) {
        const botId = url.pathname.slice("/v1/workspaces/".length);
        if (!botId) return json({ error: "bot id is required" }, 400);
        const body = (await request.json()) as { path?: string };
        if (!body.path) return json({ error: "path is required" }, 400);
        const path = safePath(body.path);
        await mkdir(path, { recursive: true });
        const actual = await realpath(path);
        safePath(actual);
        // Provision files only. The viewer and graphical tools ensure their actual
        // screen owner on first use; a graphical child's owner is its parent.
        boxStore.scheduleSnapshot(5_000, { workspace: true });
        return json({ path: actual });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.reconcileAgentStores) {
        const body = (await request.json()) as { ownerIds?: unknown };
        if (
          !Array.isArray(body.ownerIds) ||
          body.ownerIds.some((ownerId) => typeof ownerId !== "string")
        ) {
          return json({ error: "ownerIds must be an array of strings" }, 400);
        }
        await agentStores.quarantineUnknownAgents(body.ownerIds as string[]);
        return json({ agents: await agentStores.listAgentDirectories(), quarantined: [] });
      }

      if (request.method === "GET" && url.pathname === COMPUTER_API_PATHS.agentStores) {
        const snapshot = await agentStores.agentDirectorySnapshot();
        const etag = `"${snapshot.revision}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: { "cache-control": "no-store", etag },
          });
        }
        return json({ agents: snapshot.agents }, 200, { etag });
      }

      const agentStoreMatch = url.pathname.match(/^\/v1\/agent-stores\/([^/]+)$/);
      if (request.method === "DELETE" && agentStoreMatch?.[1]) {
        const removed = await agentStores.deleteAgent(agentStoreMatch[1]);
        return json({ ok: true, removed });
      }
      if (request.method === "PUT" && agentStoreMatch?.[1]) {
        const body = (await request.json().catch(() => ({}))) as { createdAt?: unknown };
        const createdAt =
          typeof body.createdAt === "number" && Number.isFinite(body.createdAt)
            ? body.createdAt
            : Date.now();
        await agentStores.initializeAgent(agentStoreMatch[1], createdAt);
        boxStore.scheduleSnapshot(5_000, { agentIds: [agentStoreMatch[1]] });
        return json({ ok: true });
      }

      const transcriptMatch = url.pathname.match(/^\/v1\/transcripts\/([^/]+)$/);
      if (request.method === "GET" && transcriptMatch?.[1]) {
        const botId = transcriptMatch[1];
        const rows = await agentStores.readTranscriptEntries(botId, {
          afterSeq: Number(url.searchParams.get("afterSeq") ?? 0),
          limit: Number(url.searchParams.get("limit") ?? 10_000),
        });
        return json({
          botId,
          generatedAt: new Date().toISOString(),
          revision: Number((await agentStores.readKv(botId, "replicaRevision")) ?? 0),
          coverage: { kind: "complete-transcript" },
          events: rows.flatMap((row) => {
            const event = transcriptEventFromStore(botId, row);
            return event ? [event] : [];
          }),
        });
      }
      if (request.method === "PUT" && transcriptMatch?.[1]) {
        const body = (await request.json()) as {
          botId?: unknown;
          generatedAt?: unknown;
          events?: unknown;
        };
        if (
          body.botId !== transcriptMatch[1] ||
          typeof body.generatedAt !== "string" ||
          !Array.isArray(body.events)
        ) {
          return json({ error: "invalid transcript projection" }, 400);
        }
        const transcript = body as BotTranscriptView;
        const result = await transcripts.replace(transcript);
        await agentStores.withAgentLease(transcript.botId, async () => {
          const existingEntries = await agentStores.readTranscriptEntries(transcript.botId);
          const existingById = new Map(existingEntries.map((entry) => [entry.id, entry]));
          const conversationEnvelopes: unknown[] = [];
          for (const event of transcript.events) {
            const existing = existingById.get(event.id);
            if (!existing) {
              await agentStores.appendTranscriptEntry(
                transcript.botId,
                event.id,
                event.type === "visible_message"
                  ? {
                      kind: "message",
                      event,
                      role:
                        event.sender?.kind === "agent"
                          ? "assistant"
                          : (event.sender?.kind ?? "system"),
                      content: event.content ?? "",
                      at: event.at,
                      channel: event.channel,
                      metadata: event.metadata,
                    }
                  : {
                      kind: "event",
                      event,
                      type: event.type,
                      at: event.at,
                      channel: event.channel,
                      metadata: event.metadata,
                    }
              );
            }
            const durableEvent = existing
              ? transcriptEventFromStore(transcript.botId, existing)
              : event;
            if (durableEvent?.type === "visible_message") {
              conversationEnvelopes.push(conversationEnvelopeFromEvent(durableEvent));
            }
          }
          await agentStores.appendConversationEnvelopes(transcript.botId, conversationEnvelopes);
          await agentStores.refreshDerivedProjections(transcript.botId);
        });
        boxStore.scheduleSnapshot(5_000, {
          agentIds: [transcript.botId],
          sandPaths: ["search-index.db", `transcript-publish/${transcript.botId}.json`],
        });
        return json(result);
      }

      const formMatch = url.pathname.match(
        /^\/v1\/user-forms\/([^/]+)\/([^/]+)\/(prepare|submit|dismiss|prefill)$/
      );
      if (request.method === "POST" && formMatch) {
        const [, botId, formId, action] = formMatch;
        const input = (await request.json()) as {
          form?: unknown;
          values?: unknown;
          saveToVault?: boolean;
          mode?: string;
        };
        if (action === "prepare") {
          try { return json(await runtime.userForms.prepare(botId!, formId!, input.form)); }
          catch (error) {
            if (error instanceof FormPreparationError) return json(error.body, 400);
            const kind = (error as { kind?: unknown } | undefined)?.kind;
            return json({ error: "form_preflight_failed", failureKinds: typeof kind === "string" && Object.hasOwn(FORM_PREPARATION_FAILURE_MESSAGES, kind) ? [kind] : [] }, 400);
          }
        }
        if (action === "prefill") return json(await runtime.userForms.prefill(botId!, formId!));
        if (action === "dismiss")
          return json(
            await runtime.userForms.dismiss(
              botId!,
              formId!,
              input.mode === "escalated" ? "escalated" : "dismissed"
            )
          );
        return json(
          await runtime.userForms.submit(botId!, formId!, input.values, input.saveToVault === true)
        );
      }

      const screenMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)$/);
      if (request.method === "GET" && screenMatch?.[1]) {
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot);
        return json(await screens.status(screenMatch[1], cwd, url.searchParams.get("viewer") === "1"));
      }
      if (request.method === "DELETE" && screenMatch?.[1]) {
        await screens.destroy(screenMatch[1]);
        await agentStores.closeAgent(screenMatch[1]);
        boxStore.scheduleSnapshot(5_000, { chrome: true, agentIds: [screenMatch[1]] });
        return json({ ok: true });
      }

      const streamMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/stream$/);
      if (request.method === "GET" && streamMatch?.[1]) {
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot);
        return new Response(await screens.stream(streamMatch[1], cwd, request.signal), {
          headers: {
            "content-type": "multipart/x-mixed-replace; boundary=openteam-frame",
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          },
        });
      }

      const frameMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/frame$/);
      if (request.method === "GET" && frameMatch?.[1]) {
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot);
        const frame = await screens.screenshot(frameMatch[1], cwd, request.signal);
        return new Response(new Uint8Array(frame), {
          headers: {
            "content-type": "image/png",
            "cache-control": "no-store, max-age=0",
          },
        });
      }

      const clipboardMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/clipboard$/);
      if (request.method === "POST" && clipboardMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; input?: unknown; control?: { controlId?: string; generation?: number } };
        const cwd = safePath(body.cwd ?? workspaceRoot);
        const input = Schema.decodeUnknownSync(ScreenClipboardInput)(body.input);
        return json(await screens.clipboard(clipboardMatch[1], cwd, input, request.signal, { id: body.control?.controlId, generation: body.control?.generation }));
      }

      const actionMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/actions$/);
      if (request.method === "POST" && actionMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; input?: unknown; control?: { controlId?: string; generation?: number } };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const cwd = safePath(body.cwd);
        const input = Schema.decodeUnknownSync(ScreenActionInput)(body.input);
        return json(await screens.act(actionMatch[1], cwd, input, "human", { id: body.control?.controlId, generation: body.control?.generation }));
      }

      const controlMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/control$/);
      if (request.method === "POST" && controlMatch?.[1]) {
        const control = Schema.decodeUnknownSync(ScreenControlIdentity)(await request.json());
        return json({ allowed: screens.viewerMayInput(controlMatch[1], control) });
      }

      const takeoverMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/takeover$/);
      if (request.method === "POST" && takeoverMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; active?: unknown };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const cwd = safePath(body.cwd);
        const raw = body as { renew?: unknown; activity?: unknown };
        const input = Schema.decodeUnknownSync(ScreenTakeoverInput)(body);
        // `activity` is reported only by the server's VNC proxy, never by end-user clients.
        return json(await screens.takeover(takeoverMatch[1], cwd, input.active, {
          ...input,
          activity: raw.activity === true,
        }));
      }

      const pauseMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/pause$/);
      if (request.method === "POST" && pauseMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; paused?: unknown };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const cwd = safePath(body.cwd);
        const input = Schema.decodeUnknownSync(ScreenPauseInput)({ paused: body.paused });
        return json(await screens.pauseAgent(pauseMatch[1], cwd, input.paused));
      }

      const mcpDiscoverMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/discover$/);
      if (request.method === "POST" && mcpDiscoverMatch?.[1]) {
        const body = (await request.json()) as { configuration?: unknown; runtimeGeneration?: number;
        };
        return json({ tools: await stdioMcp.discover(mcpDiscoverMatch[1], body.configuration, body.runtimeGeneration) });
      }

      const mcpCallMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/call$/);
      if (request.method === "POST" && mcpCallMatch?.[1]) {
        const body = (await request.json()) as {
          configuration?: unknown;
          toolName?: unknown;
          arguments?: unknown;
          runtimeGeneration?: number;
        };
        if (typeof body.toolName !== "string") return json({ error: "toolName is required" }, 400);
        // A connector call may outlast the idle timeout; it has its own budget.
        requestServer.timeout(request, 0);
        return json({
          result: await stdioMcp.call(
            mcpCallMatch[1],
            body.configuration,
            body.toolName,
            body.arguments,
            body.runtimeGeneration
          ),
        });
      }

      const mcpForgetMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/state$/);
      if (request.method === "DELETE" && mcpForgetMatch?.[1]) {
        const generation = request.headers.get("x-openteam-mcp-generation");
        if (generation === null) return json({ error: "Runtime generation required" }, 400);
        await stdioMcp.forget(mcpForgetMatch[1], Number(generation));
        return json({ ok: true });
      }

      const mcpConnectionMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)$/);
      if (request.method === "GET" && mcpConnectionMatch?.[1]) {
        return json(stdioMcp.status(mcpConnectionMatch[1]));
      }
      if (request.method === "DELETE" && mcpConnectionMatch?.[1]) {
        const generation = request.headers.get("x-openteam-mcp-generation");
        await stdioMcp.close(mcpConnectionMatch[1], generation === null ? undefined : Number(generation));
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.turns) {
        const input = Schema.decodeUnknownSync(ComputerTurnRequest)(await request.json());
        safePath(input.cwd);
        await setBoxClock(input.timeZone);
        let events;
        try {
          events = await runtime.run(input, request.signal);
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, turnStartStatus(error));
        }
        const body = computerEventStream(events, undefined, {
          onCancel: async () => {
            // A disconnected worker must not leave tools or child tasks
            // alive on a run it has already marked interrupted.
            await runtime.cancel(input.runId).catch(() => {});
          },
        });
        return new Response(body, {
          headers: {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          },
        });
      }

      const cancelMatch = url.pathname.match(/^\/v1\/turns\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelMatch?.[1]) {
        const body = await request.json().catch(() => null) as { reason?: unknown; recovery?: unknown } | null;
        const cancelled = await runtime.cancel(cancelMatch[1], body?.reason === "user_message" || body?.reason === "parent_message" || body?.reason === "stop" ? body.reason : undefined, { recovery: body?.recovery === true });
        return cancelled ? json({ ok: true }) : json({ ok: false, error: "run_not_dispatched" }, 409);
      }

      const backgroundShellsMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/background-shells\/stop$/);
      if (request.method === "POST" && backgroundShellsMatch?.[1])
        return json({ stopped: runtime.stopBackgroundShells(decodeURIComponent(backgroundShellsMatch[1])) });

      const contextSessionMatch = url.pathname.match(/^\/v1\/context-sessions\/([^/]+)$/);
      if (request.method === "GET" && contextSessionMatch?.[1]) {
        return json(await runtime.contextState(contextSessionMatch[1]));
      }
      if (request.method === "DELETE" && contextSessionMatch?.[1]) {
        const body = (await request.json().catch(() => ({}))) as { sessionPath?: unknown };
        await runtime.deleteContextSession(
          contextSessionMatch[1],
          typeof body.sessionPath === "string" ? body.sessionPath : undefined
        );
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.inference) {
        const body = parseComputerInferenceRequest(await request.json());
        const cwd = safePath(typeof body.cwd === "string" ? body.cwd : workspaceRoot);
        try {
          request.signal.throwIfAborted();
          const observation = body.screenBotId
            ? await boundToolImage(await screens.actComputerUse(body.screenBotId, cwd, [{ action: "screenshot" }], request.signal), "image/png", true)
            : undefined;
          request.signal.throwIfAborted();
          if (observation && observation.type !== "image") throw new Error("Review screen observation could not be processed");
          const text = await runtime.infer({
          kind: body.kind,
          instructions: body.instructions,
          prompt: body.prompt,
          ...(observation?.type === "image" ? { images: [observation] } : {}),
          cwd,
          timeoutMs: Math.max(1_000, Math.min(body.timeoutMs, 90_000)),
          model: body.model,
          reasoning: body.reasoning,
          signal: request.signal,
        });
          return json({ text });
        } catch (error) {
          const failure = inferenceFailure(error);
          return json({ error: failure.error }, failure.status);
        }
      }

      return json({ error: "not_found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  },
});

let shutdownPromise: Promise<void> | null = null;
const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;
  server.stop();
  runtime.closeIdleProviderConnections();
  shutdownPromise = Promise.all([
    browserNetwork.close(),
    runtime.recordLeftRunningProcesses().catch((error) => console.warn(`Left-running process record failed: ${String(error)}`)),
    stdioMcp.closeAll(),
    // A source a bot removed without running apt since must not come back at the next start.
    keepSources().catch((error) => console.error(`openteam installs: keeping apt sources failed: ${String(error)}`)),
    (async () => {
      await Promise.all([agentStores.closeAll(), screens.shutdown()]);
      // Include browser profiles: periodic snapshots defer a running browser's profile.
      boxStore.scheduleSnapshot(0, { sand: true, chrome: true });
      await boxStore.flushScheduledSnapshots();
    })(),
  ]).then(() => undefined);
  return shutdownPromise;
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Exit explicitly: desktop processes would otherwise keep the gateway
    // alive until Docker kills the container.
    void shutdown()
      .catch((error) => {
        console.error(`OpenTeam computer gateway shutdown failed: ${String(error)}`);
        process.exitCode = 1;
      })
      .finally(() => process.exit());
  });
}

console.log(`OpenTeam computer gateway listening on ${server.url}`);
