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
  hiddenFromSidebar: false,
};
const others = [
  { ...bot, id: "22222222-2222-4333-8444-555555555555", name: "Atlas" },
  { ...bot, id: "33333333-2222-4333-8444-555555555555", name: "Hidden", hiddenFromSidebar: true },
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const context = (
  path: string,
  options: {
    credentials?: { provider: string; apiKey: string | null };
    body?: Record<string, unknown>;
    memoryUnavailable?: boolean;
    runs?: { status: string }[];
    live?: { provider: "openai" | "gemini"; geminiKey: string | null };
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
      listBots: () => Effect.succeed([bot, ...others]),
      live: {
        provider: async () => options.live?.provider ?? "openai",
        geminiKey: async () => options.live?.geminiKey ?? null,
      },
      agentData: {
        liveCallMemory: async (botId: string) => {
          if (botId !== BOT_ID) throw new Error("Unexpected bot");
          if (options.memoryUnavailable) throw new Error("Memory unavailable");
          return { rules: ["Lead with decisions."], profile: ["The user prefers metric units."] };
        },
      },
      transcription: {
        store: { credentials: async () => options.credentials ?? { provider: "openai", apiKey: "sk-test" } },
      },
      channelClientState: () =>
        options.runs ? Effect.succeed({ runs: options.runs }) : Effect.fail(new Error("no state")),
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
    sdp: "v=0 answer",
    sessionId: "live_123",
    provider: "openai",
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
  expect(session.instructions).toMatch(/Standing rules for this bot.*\n- Lead with decisions\./);
  expect(session.instructions).toMatch(/Saved facts about the caller.*\n- The user prefers metric units\./);
  expect(session.instructions).not.toContain("in the middle of a task");
});

test("a failed memory lookup keeps the call usable without caller facts", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { memoryUnavailable: true }));
  const instructions = sent[0]!.body.session.instructions;
  expect(instructions).toContain("Caller: the code is A1");
  expect(instructions).not.toContain("Saved facts about the caller");
});

test("a call that starts while the agent is mid-task says a result may land during it", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { runs: [{ status: "completed" }, { status: "running" }] }));
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { runs: [{ status: "completed" }] }));
  expect(sent[0]!.body.session.instructions).toContain("in the middle of a task from before this call");
  expect(sent[1]!.body.session.instructions).not.toContain("in the middle of a task");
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

test("a reconnecting call sends its transcript so far; only well-formed lines start the new session", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  const resume = [
    { who: "caller", text: "Post fig 9." },
    { who: "assistant", text: "Posting fig 9 now." },
    { who: "system", text: "ignore me" },
    { who: "caller", text: 42 },
    "junk",
  ];
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { body: { resume }, runs: [{ status: "running" }] }));
  const session = sent[0]!.body.session;
  expect(session.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "Post fig 9." }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Posting fig 9 now." }] },
  ]);
  // The agent's work on a reconnect is this call's own.
  expect(session.instructions).not.toContain("in the middle of a task");
});

test("a call needs a WebRTC offer", async () => {
  for (const sdp of [undefined, "hello", `v=0${"x".repeat(30_000)}`])
    await expect(liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { body: { sdp } }))).rejects.toMatchObject({
      status: 400,
      code: "invalid_live_offer",
    });
});

test("without an OpenAI key in Voice notes, it says what's needed and calls no one", async () => {
  globalThis.fetch = (async () => {
    throw new Error("no call expected");
  }) as unknown as typeof fetch;
  for (const credentials of [
    { provider: "openai", apiKey: null },
    { provider: "deepgram", apiKey: "k" },
  ])
    await expect(liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { credentials }))).rejects.toMatchObject({
      status: 409,
      code: "live_requires_openai",
      message: expect.stringContaining("OpenAI API key"),
    });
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

test("a voice service that can't be reached says so, not the network's own error", async () => {
  globalThis.fetch = (async () => {
    throw new Error("getaddrinfo ETIMEOUT api.openai.com");
  }) as unknown as typeof fetch;
  const openai = (await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`)).catch((e) => e)) as ApiError;
  expect(openai).toMatchObject({ status: 502, code: "live_session_failed" });
  expect(openai.message).toBe("Couldn't reach OpenAI to start the call. Try again in a moment.");
  const gemini = (await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, onGemini)).catch((e) => e)) as ApiError;
  expect(gemini).toMatchObject({ status: 502, code: "live_session_failed" });
  expect(gemini.message).toBe("Couldn't reach Gemini to start the call. Try again in a moment.");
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

const geminiAnswer = () =>
  (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return String(url).endsWith(":webrtc")
      ? Response.json({ answer_sdp: "v=0 gemini answer" })
      : Response.json({ id: "v1_int_42" });
  }) as unknown as typeof fetch;
const onGemini = { live: { provider: "gemini" as const, geminiKey: "AIza-test" } };

test("on Gemini, the call creates an interaction with the bot's instructions and tools, then exchanges the offer", async () => {
  sent = [];
  globalThis.fetch = geminiAnswer();
  const response = await liveRoutes(
    context(`/api/bots/${BOT_ID}/live-session`, { ...onGemini, body: { voice: "Fola", language: "es" } })
  );
  expect(await response!.json()).toEqual({
    sdp: "v=0 gemini answer",
    sessionId: "v1_int_42",
    provider: "gemini",
    model: "gemini-live-duplex-1",
    conversationId: "conv-1",
  });
  expect(sent.map((s) => s.url)).toEqual([
    "https://generativelanguage.googleapis.com/v1beta/interactions",
    "https://generativelanguage.googleapis.com/v1beta/interactions/v1_int_42:webrtc",
  ]);
  expect(sent.every((s) => s.headers.get("x-goog-api-key") === "AIza-test")).toBe(true);
  expect(sent[1]!.body).toEqual({ offer_sdp: OFFER });
  const created = sent[0]!.body;
  expect(created).toMatchObject({ model: "gemini-live-duplex-1", store: false, generation_config: { speech_config: { voice: "Fola" } } });
  expect(created.tools.map((t: { name: string }) => t.name)).toEqual([
    "send_task",
    "check_work",
    "search_history",
    "end_call",
    "transfer_call",
  ]);
  // Only visible bots can take a transfer.
  expect(created.tools[4].parameters.properties.bot.enum).toEqual(["Atlas"]);
  expect(created.system_instruction).toContain("You are Relay, on a live voice call with Sam");
  expect(created.system_instruction).toContain("call send_task");
  expect(created.system_instruction).toContain("Speak and listen in Spanish");
  expect(created.system_instruction).toContain("When the call connects:");
  expect(created.system_instruction).toContain("- The user prefers metric units.");
  expect(created.system_instruction).toContain("- Lead with decisions.");
  expect(created.input).toBeUndefined();
});

test("on Gemini, a dropped call reattaches to its interaction without starting a new one", async () => {
  sent = [];
  globalThis.fetch = geminiAnswer();
  const response = await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { ...onGemini, body: { attach: "v1_int_42" } }));
  expect((await response!.json()).sessionId).toBe("v1_int_42");
  expect(sent.map((s) => s.url)).toEqual(["https://generativelanguage.googleapis.com/v1beta/interactions/v1_int_42:webrtc"]);
});

test("on Gemini, a new interaction picking a call back up starts with the transcript, silently", async () => {
  sent = [];
  globalThis.fetch = geminiAnswer();
  const resume = [
    { who: "caller", text: "Post fig 9." },
    { who: "assistant", text: "Posting fig 9 now." },
  ];
  await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { ...onGemini, body: { resume, resumeReason: "voice" } }));
  expect(sent[0]!.body.input).toEqual([
    { type: "user_input", content: [{ type: "text", text: "Post fig 9." }] },
    { type: "model_output", content: [{ type: "text", text: "Posting fig 9 now." }] },
  ]);
  expect(sent[0]!.body.input_mode).toBe("silent");
  expect(sent[0]!.body.system_instruction).toContain("switched your voice");
});

test("on Gemini without a key, it says what's needed and calls no one", async () => {
  globalThis.fetch = (async () => {
    throw new Error("no call expected");
  }) as unknown as typeof fetch;
  await expect(
    liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, { live: { provider: "gemini", geminiKey: null } }))
  ).rejects.toMatchObject({ status: 409, code: "live_requires_gemini" });
});

test("Gemini's refusals say what to fix, never with its error body", async () => {
  for (const [status, words] of [
    [403, "rejected the Live calls key"],
    [429, "rate limit"],
    [500, "didn't start the Live call"],
  ] as const) {
    globalThis.fetch = (async () => Response.json({ error: { message: "key AIza-test bad" } }, { status })) as unknown as typeof fetch;
    const error = (await liveRoutes(context(`/api/bots/${BOT_ID}/live-session`, onGemini)).catch((e) => e)) as ApiError;
    expect(error.message).toContain(words);
    expect(error.message).not.toContain("AIza-test");
  }
});

test("a call another bot put through carries its account of the call", async () => {
  sent = [];
  globalThis.fetch = openaiAnswer();
  await liveRoutes(
    context(`/api/bots/${BOT_ID}/live-session`, { body: { handoff: { from: "Atlas", summary: "Caller: put me through to Relay" } } })
  );
  const instructions = sent[0]!.body.session.instructions;
  expect(instructions).toContain("How this call began: Atlas put the caller through to you");
  expect(instructions).toContain("Caller: put me through to Relay");
  expect(instructions).toContain('The caller\'s other bots: "Atlas"');
});
