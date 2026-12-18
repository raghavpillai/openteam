import { ApiError, type BotView } from "@openteam/contracts";
import type { LiveSessionView } from "@openteam/contracts/transcription";
import {
  chatgptLiveSession,
  DEFAULT_LIVE_CONFIG,
  isLiveSpeed,
  isLiveVoice,
  landedSince,
  liveHistoryEntry,
  liveSession,
} from "@openteam/live";
import { json } from "../http";
import { type RouteContext, run } from "./context";

const OPENAI_LIVE_SESSIONS = "https://api.openai.com/v1/live/sessions";
const MAX_SDP_LENGTH = 20_000;

/** What went wrong starting an OpenAI Live call, in words the caller can act on (never OpenAI's raw error body). */
export function openaiLiveError(status: number, error?: { type?: string; code?: string }): ApiError {
  if (status === 401) return new ApiError(502, "live_session_failed", "OpenAI rejected the Voice notes key.");
  if (error?.type === "insufficient_quota")
    return new ApiError(502, "live_session_failed", "The OpenAI account for the Voice notes key is out of credits.");
  if (status === 429) return new ApiError(429, "live_session_failed", "OpenAI is busy. Try the call again in a moment.");
  return new ApiError(502, "live_session_failed", "OpenAI didn't start the Live call. Check the Voice notes key.");
}

/**
 * POST /api/bots/:id/live-session { sdp, … } → { provider, sdp, sessionId, model, conversationId }
 *
 * Starts a full-duplex Live call with this bot from the client's WebRTC offer and returns the answer. The session
 * (instructions with the bot's identity, saved facts and recent chat; voice; client delegation) is fixed here, so the
 * client can't widen it. Runs on OpenAI Live with the Voice notes OpenAI key when there is one (the client never sees
 * it), otherwise on ChatGPT's voice with the ChatGPT sign-in.
 */
export async function liveRoutes({ app, request, path }: RouteContext): Promise<Response | undefined> {
  const match = path.match(/^\/api\/bots\/([\da-f-]{36})\/live-session$/i);
  if (!match || request.method !== "POST") return undefined;
  const body = (await request.json().catch(() => ({}))) as {
    sdp?: unknown;
    timeZone?: unknown;
    callerName?: unknown;
    voice?: unknown;
    speed?: unknown;
    lastCallEndedAt?: unknown;
  };
  if (typeof body.sdp !== "string" || !body.sdp.startsWith("v=") || body.sdp.length > MAX_SDP_LENGTH)
    throw new ApiError(400, "invalid_live_offer", "A WebRTC offer is required to start a Live call.");
  const sdp = body.sdp;
  const bots = await run(app.listBots(true));
  const bot = (bots as BotView[]).find((b) => b.id === match[1]);
  if (!bot) throw new ApiError(404, "bot_not_found", "That bot doesn't exist.");

  const config = {
    ...DEFAULT_LIVE_CONFIG,
    ...(isLiveVoice(body.voice) ? { voice: body.voice } : {}),
    ...(isLiveSpeed(body.speed) ? { speed: body.speed } : {}),
  };
  const page = await run(app.channelHistory(bot.dmChannelId, null, config.historyLimit));
  const history = page.messages.map((m) => liveHistoryEntry(m, bot.name));
  const endedAt = Number(body.lastCallEndedAt);
  const landed = landedSince(page.messages, Number.isFinite(endedAt) && endedAt > 0 ? endedAt : undefined);
  // What the agent saved about the caller; a call still starts if memories can't be read.
  const memories = await Promise.resolve()
    .then(() => run(app.listBotMemories(bot.id)))
    .then((list) => list.memories.filter((m) => m.kind === "profile").map((m) => m.content))
    .catch(() => []);
  const timeZone = typeof body.timeZone === "string" && body.timeZone.length < 64 ? body.timeZone : undefined;
  const ctx = {
    botName: bot.name,
    botDescription: bot.description,
    botInstructions: bot.instructions,
    callerName: typeof body.callerName === "string" ? body.callerName.slice(0, 80) : undefined,
    history,
    landed,
    memories,
    now: new Date(),
    timeZone,
  };

  const settings = await app.transcription.store.credentials();
  if (settings.provider === "openai" && settings.apiKey) {
    const response = await fetch(OPENAI_LIVE_SESSIONS, {
      method: "POST",
      headers: { authorization: `Bearer ${settings.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ session: liveSession(config, ctx, "webrtc"), transport: { type: "webrtc", sdp } }),
      signal: AbortSignal.timeout(20_000),
    });
    const started = (await response.json().catch(() => null)) as {
      session?: { id?: string };
      transport?: { sdp?: string };
      error?: { type?: string; code?: string };
    } | null;
    if (!response.ok || typeof started?.transport?.sdp !== "string") throw openaiLiveError(response.status, started?.error);
    const view: LiveSessionView = {
      provider: "openai",
      sdp: started.transport.sdp,
      sessionId: started.session?.id ?? null,
      model: config.model,
      conversationId: bot.conversationId,
    };
    return json(view);
  }

  // No OpenAI key: ChatGPT's voice, through the computer that holds the ChatGPT sign-in (409 without one).
  const answer = await app.startChatgptLiveCall(sdp, chatgptLiveSession(config, ctx)).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 409)
      throw new ApiError(
        409,
        "live_requires_openai",
        "Live calls need an OpenAI API key in Voice notes, or Sign in with ChatGPT."
      );
    throw error;
  });
  const view: LiveSessionView = {
    provider: "chatgpt",
    sdp: answer,
    sessionId: null,
    model: "chatgpt-voice",
    conversationId: bot.conversationId,
  };
  return json(view);
}
