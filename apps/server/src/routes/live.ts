import { ApiError, type BotView } from "@openteam/contracts";
import type { LiveSessionView } from "@openteam/contracts/transcription";
import {
  geminiInteraction,
  isLiveLanguage,
  isLiveSpeed,
  isLiveVoice,
  landedSince,
  liveConfig,
  liveHistoryEntry,
  liveSession,
  type LiveProvider,
  type LiveTranscriptLine,
} from "@openteam/live";
import { json } from "../http";
import { type RouteContext, run } from "./context";

const OPENAI_LIVE_SESSIONS = "https://api.openai.com/v1/live/sessions";
const GEMINI_INTERACTIONS = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MAX_HANDOFF_CHARS = 3000;
const MAX_SDP_LENGTH = 20_000;
const MAX_RESUME_LINES = 400;
const MAX_RESUME_LINE_CHARS = 2000;

/** The transcript a reconnecting call sends, kept to well-formed lines. */
function resumeLines(value: unknown): LiveTranscriptLine[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines = value
    .slice(-MAX_RESUME_LINES)
    .filter(
      (l): l is LiveTranscriptLine =>
        !!l && (l.who === "caller" || l.who === "assistant") && typeof l.text === "string" && !!l.text.trim()
    )
    .map((l) => ({ who: l.who, text: l.text.slice(0, MAX_RESUME_LINE_CHARS) }));
  return lines.length ? lines : undefined;
}

/** The account of the call so far that a bot putting the caller through sends along. */
function handoffOf(value: unknown): { from: string; summary: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { from, summary } = value as Record<string, unknown>;
  if (typeof from !== "string" || typeof summary !== "string" || !from.trim()) return undefined;
  return { from: from.trim().slice(0, 80), summary: summary.slice(-MAX_HANDOFF_CHARS) };
}

/** What went wrong starting a Gemini Live call, in words the caller can act on (never Google's raw error body). */
export function geminiLiveError(status: number, error?: { status?: string; message?: string }): ApiError {
  if (status === 400 && /api key/i.test(error?.message ?? ""))
    return new ApiError(502, "live_session_failed", "Gemini rejected the Live calls key.");
  if (status === 401 || status === 403) return new ApiError(502, "live_session_failed", "Gemini rejected the Live calls key.");
  if (status === 429)
    return new ApiError(429, "live_session_failed", "Gemini's rate limit was hit (its free tier allows 5 calls a day). Try again later.");
  return new ApiError(502, "live_session_failed", "Gemini didn't start the Live call. Check the Live calls key.");
}

/** Whether Voice notes hold an OpenAI key (what OpenAI Live calls use). */
const openaiKey = async (app: RouteContext["app"]): Promise<string | null> => {
  const settings = await app.transcription.store.credentials().catch(() => null);
  return settings?.provider === "openai" && settings.apiKey ? settings.apiKey : null;
};

/**
 * The request never got an answer (no route, a name that wouldn't resolve, no reply in time): said as that, since the
 * network's own words ("getaddrinfo ETIMEOUT …") tell the caller nothing and it is usually gone on the next try.
 */
const unreached = (service: "OpenAI" | "Gemini") => () => {
  throw new ApiError(502, "live_session_failed", `Couldn't reach ${service} to start the call. Try again in a moment.`);
};

/** POSTs JSON to Gemini with the key; the parsed body, or the error mapped for the caller. */
async function gemini<T>(url: string, key: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  }).catch(unreached("Gemini"));
  const parsed = (await response.json().catch(() => null)) as (T & { error?: { status?: string; message?: string } }) | null;
  if (!response.ok || !parsed) throw geminiLiveError(response.status, parsed?.error);
  return parsed;
}

/** What went wrong starting an OpenAI Live call, in words the caller can act on (never OpenAI's raw error body). */
export function openaiLiveError(status: number, error?: { type?: string; code?: string }): ApiError {
  if (status === 401) return new ApiError(502, "live_session_failed", "OpenAI rejected the Voice notes key.");
  if (error?.type === "insufficient_quota")
    return new ApiError(502, "live_session_failed", "The OpenAI account for the Voice notes key is out of credits.");
  if (status === 429) return new ApiError(429, "live_session_failed", "OpenAI is busy. Try the call again in a moment.");
  return new ApiError(502, "live_session_failed", "OpenAI didn't start the Live call. Check the Voice notes key.");
}

/**
 * POST /api/bots/:id/live-session { sdp, … } → { sdp, sessionId, model, conversationId }
 *
 * Starts a full-duplex Live call with this bot from the client's WebRTC offer and returns the answer. The session
 * (instructions with the bot's identity, saved facts and recent chat; voice; client delegation) is fixed here, so the
 * client can't widen it. Runs on OpenAI Live with the Voice notes OpenAI key, which the client never sees.
 */
export async function liveRoutes({ app, request, path }: RouteContext): Promise<Response | undefined> {
  if (path === "/api/server-settings/live") {
    if (request.method === "GET") return json(await app.live.view(!!(await openaiKey(app))));
    if (request.method === "PUT") {
      await app.live.save(await request.json().catch(() => null));
      return json(await app.live.view(!!(await openaiKey(app))));
    }
    return undefined;
  }
  const match = path.match(/^\/api\/bots\/([\da-f-]{36})\/live-session$/i);
  if (!match || request.method !== "POST") return undefined;
  const body = (await request.json().catch(() => ({}))) as {
    sdp?: unknown;
    timeZone?: unknown;
    callerName?: unknown;
    voice?: unknown;
    speed?: unknown;
    lastCallEndedAt?: unknown;
    resume?: unknown;
    resumeReason?: unknown;
    language?: unknown;
    attach?: unknown;
    handoff?: unknown;
  };
  if (typeof body.sdp !== "string" || !body.sdp.startsWith("v=") || body.sdp.length > MAX_SDP_LENGTH)
    throw new ApiError(400, "invalid_live_offer", "A WebRTC offer is required to start a Live call.");
  const sdp = body.sdp;
  const bots = await run(app.listBots(true));
  const bot = (bots as BotView[]).find((b) => b.id === match[1]);
  if (!bot) throw new ApiError(404, "bot_not_found", "That bot doesn't exist.");
  const provider: LiveProvider = await app.live.provider();
  const key = provider === "gemini" ? await app.live.geminiKey() : await openaiKey(app);
  if (!key)
    throw provider === "gemini"
      ? new ApiError(409, "live_requires_gemini", "Live calls are set to Gemini. Add a Gemini API key in Voice settings first.")
      : new ApiError(409, "live_requires_openai", "Live calls use OpenAI Live. Add an OpenAI API key in Voice notes first.");

  // Gemini keeps a dropped call's interaction for a minute: the new connection picks it up, conversation and all.
  if (provider === "gemini" && typeof body.attach === "string" && /^[\w./-]{1,200}$/.test(body.attach)) {
    const attached = await gemini<{ answer_sdp?: string }>(
      `${GEMINI_INTERACTIONS}/${encodeURIComponent(body.attach)}:webrtc`,
      key,
      { offer_sdp: sdp }
    );
    if (typeof attached.answer_sdp !== "string") throw geminiLiveError(502);
    return json({
      sdp: attached.answer_sdp,
      sessionId: body.attach,
      provider,
      model: liveConfig(provider).model,
      conversationId: bot.conversationId,
    } satisfies LiveSessionView);
  }

  const config = {
    ...liveConfig(provider),
    ...(isLiveVoice(body.voice, provider) ? { voice: body.voice } : {}),
    ...(isLiveSpeed(body.speed) ? { speed: body.speed } : {}),
  };
  const page = await run(app.channelHistory(bot.dmChannelId, null, config.historyLimit));
  const history = page.messages.map((m) => liveHistoryEntry(m, bot.name));
  const endedAt = Number(body.lastCallEndedAt);
  const landed = landedSince(page.messages, Number.isFinite(endedAt) && endedAt > 0 ? endedAt : undefined);
  // What the agent saved about the caller, and whether it's mid-task; a call still starts if either can't be read.
  const [memories, working] = await Promise.all([
    Promise.resolve()
      .then(() => run(app.listBotMemories(bot.id)))
      .then((list) => list.memories.filter((m) => m.kind === "profile").map((m) => m.content))
      .catch(() => [] as string[]),
    Promise.resolve()
      .then(() => run(app.channelClientState(bot.dmChannelId)))
      .then((state) => state.runs.some((r) => r.status === "queued" || r.status === "running"))
      .catch(() => false),
  ]);
  const timeZone = typeof body.timeZone === "string" && body.timeZone.length < 64 ? body.timeZone : undefined;
  const resume = resumeLines(body.resume);
  const handoff = handoffOf(body.handoff);
  const ctx = {
    botName: bot.name,
    botDescription: bot.description,
    botInstructions: bot.instructions,
    callerName: typeof body.callerName === "string" ? body.callerName.slice(0, 80) : undefined,
    history,
    landed,
    memories,
    // Mid-task on a reconnect is this call's own work, which the conversation so far already covers.
    working: working && !resume,
    resume,
    resumeReason: resume && body.resumeReason === "voice" ? ("voice" as const) : undefined,
    language: isLiveLanguage(body.language) ? body.language : undefined,
    // The caller's other bots, which the call can put them through to.
    bots: (bots as BotView[]).filter((b) => !b.hiddenFromSidebar && b.id !== bot.id).map((b) => b.name),
    handoff,
    now: new Date(),
    timeZone,
  };

  if (provider === "gemini") {
    const created = await gemini<{ id?: string }>(GEMINI_INTERACTIONS, key, geminiInteraction(config, ctx));
    if (typeof created.id !== "string") throw geminiLiveError(502);
    const connected = await gemini<{ answer_sdp?: string }>(
      `${GEMINI_INTERACTIONS}/${encodeURIComponent(created.id)}:webrtc`,
      key,
      { offer_sdp: sdp }
    );
    if (typeof connected.answer_sdp !== "string") throw geminiLiveError(502);
    return json({
      sdp: connected.answer_sdp,
      sessionId: created.id,
      provider,
      model: config.model,
      conversationId: bot.conversationId,
    } satisfies LiveSessionView);
  }

  const response = await fetch(OPENAI_LIVE_SESSIONS, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ session: liveSession(config, ctx, "webrtc"), transport: { type: "webrtc", sdp } }),
    signal: AbortSignal.timeout(20_000),
  }).catch(unreached("OpenAI"));
  const started = (await response.json().catch(() => null)) as {
    session?: { id?: string };
    transport?: { sdp?: string };
    error?: { type?: string; code?: string };
  } | null;
  if (!response.ok || typeof started?.transport?.sdp !== "string") throw openaiLiveError(response.status, started?.error);
  const view: LiveSessionView = {
    sdp: started.transport.sdp,
    sessionId: started.session?.id ?? null,
    provider,
    model: config.model,
    conversationId: bot.conversationId,
  };
  return json(view);
}
