/**
 * Dev-only: serves this branch's Live route in front of a running OpenTeam server that doesn't have it yet, so the
 * desktop call can be tested end to end without redeploying the shared stack. Everything else is proxied unchanged.
 *
 *   OPENAI_API_KEY=… bun apps/server/scripts/live-dev-proxy.ts [--port=8788] [--upstream=http://127.0.0.1:8787]
 *   CHATGPT_ACCESS_TOKEN=… bun apps/server/scripts/live-dev-proxy.ts   # ChatGPT's voice, with a ChatGPT sign-in token
 *
 * The route runs as shipped (apps/server/src/routes/live.ts); only its app service is stood in for by REST calls made
 * with the caller's own token. The OpenAI key comes from the environment instead of the Voice notes settings, and the
 * ChatGPT call is made here with the given token instead of by the computer (same code: apps/computer's chatgpt-voice).
 */
import { ApiError } from "@openteam/contracts";
import { Effect } from "effect";
import type { RouteContext } from "../src/routes/context";
import { liveRoutes } from "../src/routes/live";
import { ChatgptVoiceError, parseChatgptVoiceCall, startChatgptVoiceCall } from "../../computer/src/chatgpt-voice";

const arg = (name: string, fallback: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const port = Number(arg("port", "8788"));
const upstream = arg("upstream", "http://127.0.0.1:8787");
const apiKey = process.env.OPENAI_API_KEY ?? null;
const chatgptToken = process.env.CHATGPT_ACCESS_TOKEN ?? null;
if (!apiKey && !chatgptToken) throw new Error("Set OPENAI_API_KEY, or CHATGPT_ACCESS_TOKEN for ChatGPT's voice");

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
    if (request.method === "POST" && /^\/api\/bots\/[\da-f-]{36}\/live-session$/i.test(path)) {
      const auth = request.headers.get("authorization");
      const app = {
        listBots: () => Effect.promise(() => upstreamJson("/api/bots", auth)),
        listBotMemories: (botId: string) =>
          Effect.promise(() => upstreamJson(`/api/bots/${botId}/memories`, auth)),
        transcription: { store: { credentials: async () => ({ provider: "openai", apiKey }) } },
        startChatgptLiveCall: async (sdp: string, session: unknown) => {
          if (!chatgptToken) throw new ApiError(409, "live_requires_openai", "No ChatGPT token");
          try {
            return await startChatgptVoiceCall(parseChatgptVoiceCall({ sdp, session }), chatgptToken);
          } catch (error) {
            if (error instanceof ChatgptVoiceError)
              throw new ApiError(error.status === 409 ? 409 : 502, "live_session_failed", error.message);
            throw error;
          }
        },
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
        console.log(`live-session ${response?.status}`);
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
