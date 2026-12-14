import { expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { tempDirs } from "../temp";
import { offlineComputerRuntime, offlineModel, openSession, piTurn } from "./pi-fixtures";
const tempDir = tempDirs();

const model: any = offlineModel("dropped-connection-fixture", { provider: "openai-codex", api: "openai-codex-responses" } as never);
const apiKey = `e30.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }))}.sig`;

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `https://127.0.0.1:${(server.address() as { port: number }).port}/`;
};
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** A port nothing listens on. */
const refused = async () => {
  const server = createServer();
  const url = await listen(server);
  await close(server);
  return { url, stop: async () => {} };
};
/** A server that hangs up once the TLS handshake starts, as a proxy that can't reach its target does. */
const cutHandshake = async () => {
  const server = createServer((socket) => void socket.on("error", () => {}).once("data", () => socket.end()));
  return { url: await listen(server), stop: () => close(server) };
};

const reply = () => {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered", annotations: [] }] };
  return new Response([
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
};

/** Runs one prompt through the real session; `request` answers each model call in turn. */
async function prompt(request: (call: number) => Promise<Response>) {
  const root = await tempDir("dropped-connection-");
  let calls = 0;
  const runtime = await offlineComputerRuntime(model, root, async () => { throw new Error("unused"); });
  runtime.modelRuntime.streamSimple = (_model: unknown, context: any, options: any) =>
    streamSimple(model, context, { ...options, apiKey, transport: "sse", maxRetries: 0, fetch: (() => request(++calls)) as unknown as typeof fetch });
  const active: any = piTurn(model, root);
  runtime.tools = { customTools: () => [], acknowledgeToolOutcomes: async () => {} };
  const session = await openSession(runtime, active, SessionManager.create(root, root, { id: active.contextSessionId }), false);
  session.settingsManager.getRetrySettings = () => ({ enabled: true, maxRetries: 3, baseDelayMs: 1 });
  const errors: string[] = [];
  session.subscribe((event: any) => { if (event.type === "auto_retry_start") errors.push(event.errorMessage); });
  try {
    await session.prompt("Hello");
    return { calls, errors, last: session.messages.at(-1) as any };
  } finally {
    session.dispose();
  }
}

test.each([
  ["refused", refused, "Unable to connect. Is the computer able to access the url?"],
  ["cut during the TLS handshake", cutHandshake, "unknown certificate verification error"],
] as const)("a model connection that is %s is tried again", async (_name, start, message) => {
  const broken = await start();
  try {
    const run = await prompt(async (call) => (call <= 2 ? fetch(broken.url) : reply()));
    expect(run.errors).toEqual([message, message]);
    expect(run.calls).toBe(3);
    expect(run.last).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Recovered" }] });

    // It gives up after the usual number of attempts.
    const down = await prompt(() => fetch(broken.url));
    expect(down.calls).toBe(4);
    expect(down.last).toMatchObject({ stopReason: "error", errorMessage: message });
  } finally {
    await broken.stop();
  }
});

test.each(["Invalid API key", "self signed certificate", "ERR_TLS_CERT_ALTNAME_INVALID fetching \"https://example.test/\""])(
  "%s is not tried again", async (message) => {
    const run = await prompt(async () => { throw new Error(message); });
    expect(run.calls).toBe(1);
    expect(run.last).toMatchObject({ stopReason: "error", errorMessage: message });
  });
