/**
 * Dev-only: serves this branch's Live route in front of a running OpenTeam server that doesn't have it yet, so the
 * desktop call can be tested end to end without redeploying the shared stack. Everything else is proxied unchanged.
 *
 *   OPENAI_API_KEY=… bun apps/server/scripts/live-dev-proxy.ts [--port=8788] [--upstream=http://127.0.0.1:8787]
 *   LIVE_PROVIDER=gemini GEMINI_API_KEY=… bun apps/server/scripts/live-dev-proxy.ts
 *
 * LIVE_HISTORY_LIMIT=10 shrinks the recent chat the call starts with, to try the in-call history search without
 * seeding a long chat.
 *
 * The route runs as shipped (apps/server/src/routes/live.ts); only its app service is stood in for by REST calls made
 * with the caller's own token. The keys come from the environment instead of the server's settings.
 */
import { ApiError } from "@openteam/contracts";
import { DEFAULT_GEMINI_LIVE_CONFIG, DEFAULT_LIVE_CONFIG } from "@openteam/live";
import { Effect } from "effect";
import type { RouteContext } from "../src/routes/context";
import { liveRoutes } from "../src/routes/live";

const arg = (name: string, fallback: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const port = Number(arg("port", "8788"));
const upstream = arg("upstream", "http://127.0.0.1:8787");
const apiKey = process.env.OPENAI_API_KEY ?? null;
const provider = process.env.LIVE_PROVIDER === "gemini" ? "gemini" : "openai";
const geminiKey = process.env.GEMINI_API_KEY ?? null;
if (provider === "openai" && !apiKey) throw new Error("Set OPENAI_API_KEY");
if (provider === "gemini" && !geminiKey) throw new Error("Set GEMINI_API_KEY");
if (process.env.LIVE_HISTORY_LIMIT)
  for (const config of [DEFAULT_LIVE_CONFIG, DEFAULT_GEMINI_LIVE_CONFIG]) config.historyLimit = Number(process.env.LIVE_HISTORY_LIMIT);

const cors = (response: Response, origin: string | null, allowHeaders?: string | null) => {
  const headers = new Headers(response.headers);
  // fetch already decoded the body.
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("access-control-allow-origin", origin ?? "*");
  headers.set("access-control-allow-headers", allowHeaders || "authorization, content-type");
  headers.set("access-control-expose-headers", "set-auth-token, content-type");
  headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  return new Response(response.body, { status: response.status, headers });
};

const upstreamJson = async (path: string, auth: string | null) => {
  const res = await fetch(`${upstream}${path}`, { headers: auth ? { authorization: auth } : {} });
  if (!res.ok) throw new ApiError(res.status, "upstream", `${path} -> ${res.status}`);
  return res.json();
};

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (request.method === "OPTIONS")
      return cors(
        new Response(null, { status: 204 }),
        origin,
        request.headers.get("access-control-request-headers")
      );
    const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
    if (
      (request.method === "POST" && /^\/api\/bots\/[\da-f-]{36}\/live-session$/i.test(path)) ||
      (request.method === "GET" && path === "/api/server-settings/live")
    ) {
      const auth = request.headers.get("authorization");
      const app = {
        listBots: () => Effect.promise(() => upstreamJson("/api/bots", auth)),
        agentData: {
          // This development proxy has the bot-local list only. Never forward a journal as caller facts.
          liveCallMemory: async (botId: string) => {
            const { memories } = await upstreamJson(`/api/bots/${botId}/memories`, auth) as import("@openteam/contracts").BotMemoryList;
            return {
              rules: memories.filter(m => m.path === "/bot/rules").map(m => m.content),
              profile: memories.filter(m => m.kind === "profile" && !m.path).map(m => m.content),
            };
          },
        },
        transcription: { store: { credentials: async () => ({ provider: "openai", apiKey }) } },
        live: {
          provider: async () => provider,
          geminiKey: async () => geminiKey,
          view: async (openaiReady: boolean) => ({ provider, hasGeminiKey: !!geminiKey, geminiKeySuffix: null, openaiReady }),
        },
        channelClientState: (channelId: string) =>
          Effect.promise(() => upstreamJson(`/api/channels/${channelId}/client-state`, auth)),
        channelHistory: (channelId: string, _before: null, limit: number) =>
          Effect.promise(() =>
            upstreamJson(`/api/channels/${channelId}/history?limit=${limit}`, auth)
          ),
      };
      try {
        const response = await liveRoutes({
          app,
          request,
          url,
          path,
          authMode: "required",
          authenticatedSessionId: "proxy",
        } as unknown as RouteContext);
        console.log(`${path} ${response?.status}`);
        return cors(response ?? new Response("not found", { status: 404 }), origin);
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 500;
        console.log(`live-session ${status}: ${(error as Error).message}`);
        return cors(
          Response.json(
            { error: { code: (error as ApiError).code, message: (error as Error).message } },
            { status }
          ),
          origin
        );
      }
    }
    const headers = new Headers(request.headers);
    headers.delete("host");
    // The dev renderer's origin isn't one the server trusts for sign-in; present the upstream's own.
    if (headers.has("origin")) headers.set("origin", new URL(upstream).origin);
    headers.delete("referer");
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.arrayBuffer();
    const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
    });
    return cors(response, origin);
  },
});
console.log(`desktop proxy on http://127.0.0.1:${port} → ${upstream}`);
