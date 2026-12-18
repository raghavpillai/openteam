import { afterEach, expect, test } from "bun:test";
import { ApiError } from "@openteam/contracts";
import { Effect } from "effect";
import type { RouteContext } from "../src/routes/context";
import { liveRoutes } from "../src/routes/live";

const BOT_ID = "11111111-2222-4333-8444-555555555555";
const OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";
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

type ChatgptCall = { sdp: string; session: any };

const context = (
  path: string,
  options: {
    credentials?: { provider: string; apiKey: string | null };
    body?: Record<string, unknown>;
    chatgpt?: (sdp: string, session: unknown) => Promise<string>;
  } = {}
) => {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sdp: OFFER, timeZone: "America/Los_Angeles", callerName: "Sam", ...options.body }),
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
      transcription: {
        store: { credentials: async () => options.credentials ?? { provider: "openai", apiKey: "sk-test" } },
      },
      channelHistory: () =>
        Effect.succeed({
          messages: [
            { sender: "user", content: "the code is A1", metadata: null, createdAt: "2026-12-16T00:00:00Z" },
            { sender: "bot", content: "ping", metadata: { toAgent: { name: "Worker" } } },
          ],
        }),
      startChatgptLiveCall:
        options.chatgpt ??
        (async () => {
          throw new ApiError(409, "live_requires_openai", "no sign-in");
        }),
    },
  } as unknown as RouteContext;
};

const openaiAnswer = () =>
  (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return Response.json({ session: { id: "live_123" }, transport: { type: "webrtc", sdp: "v=0 answer" } }, { status: 201 });
  }) as unknown as typeof fetch;
let sent: { url: string; headers: Headers; body: any }[] = [];

test("starts an OpenAI Live call from the offer, with the bot's session fixed in it", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  const response = await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`));
  expect(response?.status).toBe(200);
  expect(await response!.json()).toEqual({
    provider: "openai",
    sdp: "v=0 answer",
    sessionId: "live_123",
    model: "gpt-live-1.2",
    conversationId: "conv-1",
  });
  expect(sent[0]!.url).toBe("https://api.openai.com/v1/live/sessions");
  expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-test");
  expect(sent[0]!.body.transport).toEqual({ type: "webrtc", sdp: OFFER });
  const session = sent[0]!.body.session;
  expect(session).toMatchObject({
    model: "gpt-live-1.2",
    audio: { output: { voice: "marin" } },
    delegation: { type: "client", acknowledgement_delay_ms: 800 },
    store: false,
  });
  expect(session.tools).toBeUndefined();
  expect(session.instructions).toContain("You are Relay, on a live voice call with Sam");
  expect(session.instructions).toContain("Caller: the code is A1");
  expect(session.instructions).toContain("Relay → Worker: ping");
  expect(session.instructions).toContain("Be brief.");
  expect(session.instructions).toContain("- The user's gate code is origami five one nine.");
  expect(session.instructions).not.toContain("nightly digest");
});

test("the caller's voice is used only when it's a known voice; a pace in range becomes an instruction", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { body: { voice: "cedar", speed: 1.15 } }));
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { body: { voice: "../etc", speed: 9 } }));
  expect(sent.map((s) => s.body.session.audio.output.voice)).toEqual(["cedar", "marin"]);
  expect(sent[0]!.body.session.instructions).toContain("talk a bit faster than usual");
  expect(sent[1]!.body.session.instructions).not.toContain("faster than usual");
});

test("a call needs a WebRTC offer", async () => {
  for (const sdp of [undefined, "hello", `v=0${"x".repeat(30_000)}`])
    await expect(liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { body: { sdp } }))).rejects.toMatchObject({
      status: 400,
      code: "invalid_live_offer",
    });
});

test("without an OpenAI key, the call runs on ChatGPT's voice through the sign-in", async () => {
  const calls: ChatgptCall[] = [];
  const response = await liveRoutes(
    context(`/api/bots/${BOT_ID}/live-session`, {
      credentials: { provider: "deepgram", apiKey: "k" },
      chatgpt: async (sdp, session) => {
        calls.push({ sdp, session });
        return "v=0 chatgpt";
      },
    })
  );
  expect(await response!.json()).toEqual({
    provider: "chatgpt",
    sdp: "v=0 chatgpt",
    sessionId: null,
    model: "chatgpt-voice",
    conversationId: "conv-1",
  });
  expect(calls[0]!.sdp).toBe(OFFER);
  expect(calls[0]!.session.delegation).toEqual({ type: "client" });
  expect(calls[0]!.session.instructions).toContain("You are Relay");
});

test("with neither an OpenAI key nor a ChatGPT sign-in, it says what's needed", async () => {
  await expect(
    liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { credentials: { provider: "openai", apiKey: null } }))
  ).rejects.toMatchObject({ status: 409, code: "live_requires_openai", message: expect.stringContaining("Sign in with ChatGPT") });
});

test("unknown bots and other paths", async () => {
  await expect(
    liveRoutes(context("/api/bots/99999999-2222-4333-8444-555555555555/live-session"))
  ).rejects.toMatchObject({ status: 404 });
  expect(await liveRoutes(context(`/api/bots/${BOT_ID}/other`))).toBeUndefined();
});

test("an OpenAI failure is a 502, not a leaked error body", async () => {
  globalThis.fetch = (async () =>
    Response.json({ error: { message: "bad key sk-test" } }, { status: 401 })) as unknown as typeof fetch;
  const error = await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`)).catch((e) => e as ApiError);
  expect(error).toMatchObject({ status: 502, code: "live_session_failed" });
  expect((error as ApiError).message).not.toContain("sk-test");
});

test("OpenAI's refusals say what to fix: a bad key, no credits, or busy", async () => {
  const cases: [number, unknown, number, string][] = [
    [401, { error: { message: "Incorrect API key provided: sk-test", type: "invalid_request_error" } }, 502, "rejected the Voice notes key"],
    [
      429,
      { error: { message: "You have no credits remaining.", type: "insufficient_quota", code: "credit_balance_exhausted" } },
      502,
      "out of credits",
    ],
    [429, { error: { message: "Rate limit reached", type: "requests", code: "rate_limit_exceeded" } }, 429, "busy"],
    [500, { error: { message: "boom" } }, 502, "didn't start the Live call"],
  ];
  for (const [status, body, expected, words] of cases) {
    globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch;
    const error = (await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`)).catch((e) => e)) as ApiError;
    expect([status, error.status, error.message.includes(words)]).toEqual([status, expected, true]);
    expect(error.message).not.toContain("sk-test");
  }
});
