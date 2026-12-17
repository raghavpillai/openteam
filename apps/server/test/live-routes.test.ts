import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import type { RouteContext } from "../src/routes/context";
import { liveRoutes } from "../src/routes/live";

const BOT_ID = "11111111-2222-4333-8444-555555555555";
const bot = {
  id: BOT_ID,
  name: "Relay",
  description: "Posts things",
  instructions: "Be brief.",
  dmChannelId: "dm-1",
  conversationId: "conv-1",
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const context = (
  path: string,
  credentials: { provider: string; apiKey: string | null } = { provider: "openai", apiKey: "sk-test" },
  extra: Record<string, unknown> = {}
) => {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timeZone: "America/Los_Angeles", callerName: "Sam", ...extra }),
  });
  return {
    path,
    request,
    url: new URL(request.url),
    authMode: "required",
    authenticatedSessionId: "session",
    app: {
      listBots: () => Effect.succeed([bot]),
      listBotMemories: () =>
        Effect.succeed({
          botId: BOT_ID,
          memories: [
            { id: "m1", content: "The user's gate code is origami five one nine.", createdAt: 1, kind: "profile" },
            { id: "m2", content: "Ran the nightly digest.", createdAt: 2, kind: "log" },
          ],
          total: 2,
          limit: 1000,
        }),
      transcription: { store: { credentials: async () => credentials } },
      channelHistory: () =>
        Effect.succeed({
          messages: [
            { sender: "user", content: "the code is A1", metadata: null, createdAt: "2026-12-16T00:00:00Z" },
            { sender: "bot", content: "ping", metadata: { toAgent: { name: "Worker" } } },
          ],
        }),
    },
  } as unknown as RouteContext;
};

test("mints a short-lived secret with the bot's session fixed in it", async () => {
  let sent: { url: string; headers: Headers; body: any } | null = null;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
    return Response.json({ value: "ek_123", expires_at: 1_900_000_000 });
  }) as typeof fetch;
  const response = await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`));
  expect(response?.status).toBe(200);
  expect(await response!.json()).toEqual({
    clientSecret: "ek_123",
    expiresAt: 1_900_000_000,
    model: expect.any(String),
    conversationId: "conv-1",
  });
  expect(sent!.url).toBe("https://api.openai.com/v1/realtime/client_secrets");
  expect(sent!.headers.get("authorization")).toBe("Bearer sk-test");
  expect(sent!.body.expires_after).toEqual({ anchor: "created_at", seconds: 120 });
  const session = sent!.body.session;
  expect(session.tools.map((t: { name: string }) => t.name)).toEqual(["delegate", "keep_listening", "search_chat", "set_speed", "end_call"]);
  expect(session.instructions).toContain("You are Relay, on a live voice call with Sam");
  expect(session.instructions).toContain("Caller: the code is A1");
  expect(session.instructions).toContain("Relay → Worker: ping");
  expect(session.instructions).toContain("Be brief.");
  expect(session.instructions).toContain("- The user's gate code is origami five one nine.");
  expect(session.instructions).not.toContain("nightly digest");
});

test("the caller's voice choice is used only when it's a known voice", async () => {
  const voices: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    voices.push(JSON.parse(String(init.body)).session.audio.output.voice);
    return Response.json({ value: "ek_123", expires_at: 1_900_000_000 });
  }) as typeof fetch;
  const openai = { provider: "openai", apiKey: "sk-test" };
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, openai, { voice: "cedar" }));
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, openai, { voice: "../etc" }));
  expect(voices).toEqual(["cedar", "marin"]);
});

test("a speaking rate in range is used; anything else is normal speed", async () => {
  const speeds: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    speeds.push(JSON.parse(String(init.body)).session.audio.output.speed);
    return Response.json({ value: "ek_123", expires_at: 1_900_000_000 });
  }) as typeof fetch;
  const openai = { provider: "openai", apiKey: "sk-test" };
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, openai, { speed: 1.15 }));
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, openai, { speed: 9 }));
  expect(speeds).toEqual([1.15, undefined]);
});

test("needs Voice notes on OpenAI with a key", async () => {
  const route = liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { provider: "deepgram", apiKey: "k" }));
  await expect(route).rejects.toMatchObject({ status: 409, code: "live_requires_openai" });
});

test("unknown bots and other paths", async () => {
  await expect(
    liveRoutes(context("/api/bots/99999999-2222-4333-8444-555555555555/live-session"))
  ).rejects.toMatchObject({ status: 404 });
  expect(await liveRoutes(context(`/api/bots/${BOT_ID}/other`))).toBeUndefined();
});

test("an OpenAI failure is a 502, not a leaked error body", async () => {
  globalThis.fetch = (async () => Response.json({ error: { message: "bad key sk-test" } }, { status: 401 })) as unknown as typeof fetch;
  await expect(liveRoutes(context(`/api/bots/${BOT_ID}/live-session`))).rejects.toMatchObject({
    status: 502,
    code: "live_session_failed",
  });
});
