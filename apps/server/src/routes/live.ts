import { ApiError, type BotView } from "@openteam/contracts";
import type { LiveSessionView } from "@openteam/contracts/transcription";
import {
  DEFAULT_LIVE_CONFIG,
  isLiveSpeed,
  isLiveVoice,
  landedSince,
  liveHistoryEntry,
  liveSession,
} from "@openteam/live";
import { json } from "../http";
import { type RouteContext, run } from "./context";

const OPENAI_BASE = "https://api.openai.com/v1";

/**
 * POST /api/bots/:id/live-session → { clientSecret, expiresAt, model, conversationId }
 *
 * Mints a short-lived OpenAI Realtime client secret for one Live call with this bot. The session (instructions with the
 * bot's identity, saved facts and recent chat, tools, VAD, voice) is fixed in the secret, so the client can't widen it. Uses the
 * Voice notes OpenAI key; the client never sees it.
 */
export async function liveRoutes({ app, request, path }: RouteContext): Promise<Response | undefined> {
  const match = path.match(/^\/api\/bots\/([\da-f-]{36})\/live-session$/i);
  if (!match || request.method !== "POST") return undefined;
  const body = (await request.json().catch(() => ({}))) as {
    timeZone?: unknown;
    callerName?: unknown;
    voice?: unknown;
    speed?: unknown;
    lastCallEndedAt?: unknown;
  };
  const bots = await run(app.listBots(true));
  const bot = (bots as BotView[]).find((b) => b.id === match[1]);
  if (!bot) throw new ApiError(404, "bot_not_found", "That bot doesn't exist.");

  const settings = await app.transcription.store.credentials();
  if (settings.provider !== "openai" || !settings.apiKey)
    throw new ApiError(
      409,
      "live_requires_openai",
      "Live calls use OpenAI Realtime. Set Voice notes to OpenAI with an API key first."
    );

  const page = await run(app.channelHistory(bot.dmChannelId, null, DEFAULT_LIVE_CONFIG.historyLimit));
  const history = page.messages.map((m) => liveHistoryEntry(m, bot.name));
  const endedAt = Number(body.lastCallEndedAt);
  const landed = landedSince(page.messages, Number.isFinite(endedAt) && endedAt > 0 ? endedAt : undefined);
  // What the agent saved about the caller; a call still starts if memories can't be read.
  const memories = await Promise.resolve()
    .then(() => run(app.listBotMemories(bot.id)))
    .then((list) => list.memories.filter((m) => m.kind === "profile").map((m) => m.content))
    .catch(() => []);
  const timeZone = typeof body.timeZone === "string" && body.timeZone.length < 64 ? body.timeZone : undefined;
  const config = {
    ...DEFAULT_LIVE_CONFIG,
    ...(isLiveVoice(body.voice) ? { voice: body.voice } : {}),
    ...(isLiveSpeed(body.speed) ? { speed: body.speed } : {}),
  };
  const session = liveSession(config, {
    botName: bot.name,
    botDescription: bot.description,
    botInstructions: bot.instructions,
    callerName: typeof body.callerName === "string" ? body.callerName.slice(0, 80) : undefined,
    history,
    landed,
    memories,
    now: new Date(),
    timeZone,
  });

  const response = await fetch(`${OPENAI_BASE}/realtime/client_secrets`, {
    method: "POST",
    headers: { authorization: `Bearer ${settings.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ expires_after: { anchor: "created_at", seconds: 120 }, session }),
    signal: AbortSignal.timeout(15_000),
  });
  const minted = (await response.json().catch(() => null)) as { value?: string; expires_at?: number } | null;
  if (!response.ok || !minted?.value)
    throw new ApiError(502, "live_session_failed", "OpenAI didn't start the Live session. Check the Voice notes key.");
  const view: LiveSessionView = {
    clientSecret: minted.value,
    expiresAt: minted.expires_at ?? null,
    model: DEFAULT_LIVE_CONFIG.model,
    conversationId: bot.conversationId,
  };
  return json(view);
}
