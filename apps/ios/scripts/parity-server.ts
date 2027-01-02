/** Loopback-only, in-memory contract fixture for the Swift UI/system tests and manual simulator QA.
 * Never use this harness as a product server. No model, external messages, or real accounts run here.
 * Unimplemented routes answer 404 `not_implemented_in_fixture`.
 */
import { CLIENT_CAPABILITIES } from "../../../packages/contracts/src/capabilities";
import { VOICE_NOTE_UPLOAD_HEADER, appendVoiceTranscript } from "../../../packages/contracts/src/transcription";
import { ApiError } from "../../../packages/contracts/src/index";
import { AssetStore } from "../../../packages/messaging/src/asset-store";
import { AssetUploadSessions, type AssetUploadResult } from "../../../packages/messaging/src/asset-upload-sessions";
import { chatViewJson } from "../../server/src/chat-view-delta";
import { assetImagePreview } from "../../server/src/asset-image-preview";
import { mobileFixture } from "./fixtures/snapshot";
import type { ChannelMessageView, ClientBootstrapView, ClientSnapshot } from "../../../packages/contracts/src/index";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateFixtureRequest } from "./validate-fixture-request";
import { ServerSetupFixture } from "./server-setup-fixture";

const port = Number(process.env.SWIFT_PARITY_PORT || 19997);
let snapshot: ClientSnapshot;
let hapticAudit: unknown[] = [];
let settings: any;
let events: any[];
let sequence = 14;
let offline = false;
let dropNextSend = false;
// Delays delivery lookups after a lost send acknowledgement.
let deliveryDelayMs = 0;
let authRequired = false;
let pagedHistory = false;
// Answers like a server from before voice notes were sent with their message.
let legacyVoiceNotes = false;
// Like the server while it transcribes: the delivery lookup answers "pending" until the
// message exists. `dropVoiceNoteSubmission` answers the next submission with a 503 at once,
// as if its connection dropped, while transcription carries on.
let voiceNoteTranscriptionMs = 0;
let dropVoiceNoteSubmission = false;
// Answers like a server from before resumable uploads: no capability, and no such route.
let legacyUploads = false;
// The real upload sessions over a throwaway folder, so the app meets the server's own rules.
let uploadStore = new AssetStore({ root: mkdtempSync(join(tmpdir(), "openteam-parity-uploads-")) });
let uploadSessions = new AssetUploadSessions(uploadStore);
const receivedUploads = new Set<string>();
const forgetUploadSessions = () => {
  uploadStore = new AssetStore({ root: mkdtempSync(join(tmpdir(), "openteam-parity-uploads-")) });
  uploadSessions = new AssetUploadSessions(uploadStore);
  receivedUploads.clear();
};
const transcribing = new Map<string, Promise<void>>();
const voiceTranscript = "Native voice QA transcription";
let failures: Record<string, {status?: number; message?: string; count?: number; delayMs?: number; body?: unknown}> = {};
let serverSetup = new ServerSetupFixture();
let contentReceipts: any[] = [];
const screen = { state: "ready", width: 1280, height: 800, humanTakeover: false, controlSession: null, apps: ["chromium", "thunar", "terminal"] };
const serverRelease = { releaseVersion: "0.0.0", apiProtocolVersion: 1, minimumClientVersion: "0.0.0", maximumClientVersionExclusive: "1.0.0", recommendedClientVersion: "0.0.0", updateChannel: "beta" };
const deliveries = new Map<string, ChannelMessageView>();
const uploadedAssets = new Map<string, { data: Uint8Array; mimeType: string }>();
const wakeups = new Set<() => void>();
const requestLog: Array<{ method: string; path: string; query?: string; clientId?: string; cachedView?: boolean }> = [];
const emptySidebar = () => ({ version: 2, pinnedIds: [], unreadIds: [], unassignedCollapsed: false, sections: [], sectionByChannel: {}, channelOrderByGroup: {} });
function reset() {
  uploadedAssets.clear();
  snapshot = structuredClone(mobileFixture);
  snapshot.runtime.transcription = "configured";
  sequence = 14; events = []; deliveries.clear(); offline = false; dropNextSend = false; authRequired = false;
  legacyUploads = false; forgetUploadSessions();
  deliveryDelayMs = 0; pagedHistory = false; legacyVoiceNotes = false; voiceNoteTranscriptionMs = 0; dropVoiceNoteSubmission = false; transcribing.clear(); requestLog.length = 0; failures = {}; contentReceipts = [];
  serverSetup = new ServerSetupFixture();
  settings = emptySidebar();
}
reset();
/** "history-pages": one read Bot chat (`visual-chat`) with 180 alternating messages, served 60 at a time.
 * "attachment": the Research chat holds one private image message.
 * "bot-reply": the Research chat holds one empty bot reply for /__qa/update-message to fill.
 * "photo": the Research chat holds one 2400×1800 JPEG, served with the server's previews. */
function scene(name: string) {
  if (name === "history-pages") {
    const bot = { ...mobileFixture.bots[0]!, id: "bot-visual-chat", name: "New Bot", title: "New Bot", color: "#FF6600", icon: "chip", description: "", conversationId: "conversation-visual-chat", dmChannelId: "visual-chat" };
    const channel = { ...mobileFixture.channels[0]!, id: "visual-chat", name: "New Bot", directKey: bot.id, members: [{ botId: bot.id, ordinal: 0 }], unreadCount: 0,
      notificationState: { lastReadSequence: "999", lastReadNotificationSequence: "0", notificationCursor: "0", notifications: [], activityUnreadCount: 0 } } as any;
    const start = new Date(); start.setHours(22, 45, 0, 0);
    snapshot.bots = [bot]; snapshot.channels = [channel]; snapshot.runs = [];
    snapshot.channelMessages = Array.from({ length: 180 }, (_, index) => {
      const i = index + 1, sender = i % 2 ? "user" : "agent";
      return { id: `visual-message-visual-chat-${i}`, clientId: null, sequence: String(i), channelId: "visual-chat", sender, senderBotId: sender === "agent" ? bot.id : null,
        sourceRunId: null, content: `Page message ${i}`, metadata: { type: "text" }, createdAt: new Date(start.getTime() + i * 1000).toISOString() } as any;
    });
    pagedHistory = true; sequence = 180;
  } else if (name === "attachment" || name === "bot-reply" || name === "photo") {
    snapshot.runs = [];
    snapshot.channelMessages = snapshot.channelMessages.filter(m => m.channelId !== "channel-research");
    snapshot.channelMessages.push({ id: "content-fixture", sequence: "400", channelId: "channel-research", sender: "bot", senderBotId: "bot-research", sourceRunId: null, content: "", createdAt: "2026-09-16T12:00:00.000Z",
      metadata: name === "bot-reply" ? {} : { attachments: [name === "photo" ? photo : { assetId: "private-fixture-image", fileName: "Fixture image.png", mimeType: "image/png", byteSize: 6000, kind: "image" }] } } as any);
    sequence = 400;
  } else throw new Error(`Unknown scene: ${name}`);
}
function emit(topic = "channel.message.created", entityId: string | null = null, payload: unknown = {}) {
  const cursor = String(++sequence);
  events.push({ sequence: cursor, topic, entityId, payload, createdAt: new Date().toISOString() });
  for (const wake of wakeups) wake(); wakeups.clear();
  return cursor;
}
function bootstrap(): ClientBootstrapView {
  return { cursor: String(sequence), workspace: snapshot.workspace, bots: snapshot.bots, channels: snapshot.channels,
    latestMessages: pagedHistory ? snapshot.channelMessages.slice(-60) : snapshot.channelMessages, activeRuns: snapshot.runs,
    channelRounds: [], subagents: snapshot.subagents, runtime: snapshot.runtime, capabilities: legacyVoiceNotes ? { uploads: CLIENT_CAPABILITIES.uploads }
      : legacyUploads ? { ...CLIENT_CAPABILITIES, resumableUploads: false } : CLIENT_CAPABILITIES };
}
const response = (data: unknown, status = 200) => Response.json(data, { status });
// A camera-sized photo, so clients ask for the server's preview of it.
const photoPath = join(mkdtempSync(join(tmpdir(), "openteam-parity-photo-")), "photo.jpg");
{
  const { default: sharp } = await import(Bun.resolveSync("sharp", new URL("../../server/src/", import.meta.url).pathname));
  const shapes = Array.from({ length: 24 }, (_, i) => `<circle cx="${(i * 397) % 2400}" cy="${(i * 263) % 1800}" r="${90 + (i * 37) % 160}" fill="hsl(${i * 15},70%,55%)" fill-opacity="0.7"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1800"><defs><linearGradient id="g"><stop offset="0" stop-color="#0b3d91"/><stop offset="1" stop-color="#f6a623"/></linearGradient></defs><rect width="2400" height="1800" fill="url(#g)"/>${shapes}</svg>`;
  await Bun.write(photoPath, await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer());
}
const photo = { assetId: "photo-fixture", fileName: "Photo.jpg", mimeType: "image/jpeg", byteSize: Bun.file(photoPath).size, kind: "image", width: 2400, height: 1800 };
const fixturePNG = () => new Response(Bun.file(new URL("./fixtures/attachment.png", import.meta.url)), { headers: { "Content-Type": "image/png" } });
const server = Bun.serve({
  hostname: "127.0.0.1", port, idleTimeout: 40,
  async fetch(request) {
    const url = new URL(request.url), path = decodeURIComponent(url.pathname), method = request.method;
    let input: any = {};
    const upload = path === "/api/v0/assets" && method === "POST" ? new Uint8Array(await request.arrayBuffer()) : null;
    // A resumable upload's body is read as it arrives, by the upload sessions.
    const resumable = path.startsWith("/api/v0/asset-uploads/");
    if (!upload && !resumable && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) { try { input = await request.json(); } catch {} }
    if (path === "/__qa/reset" && method === "POST") { reset(); emit("snapshot.reset"); return response({ ok: true }); }
    if (path === "/__qa/scene" && method === "POST") { reset(); scene(input.scene); emit("snapshot.reset"); return response({ ok: true }); }
    if (path === "/__qa/update-message" && method === "POST") {
      // Server-side edits of an existing row: reactions, card answers or content.
      const message: any = snapshot.channelMessages.find(m => m.id === input.id);
      if (!message) return response({ error: "Unknown message" }, 404);
      if (typeof input.content === "string") message.content = input.content;
      if (input.metadata) message.metadata = { ...message.metadata, ...input.metadata };
      emit("channel.message.updated", message.channelId); return response({ ok: true });
    }
    if (path === "/__qa/push-message" && method === "POST") {
      // A new reply in a Bot chat, as its bot would send it.
      const bot = snapshot.bots.find(b => b.dmChannelId === input.channelId);
      if (!bot) return response({ error: "Unknown chat" }, 400);
      snapshot.channelMessages.push({ id: randomUUID(), clientId: null, sequence: String(++sequence), channelId: input.channelId, sender: "agent", senderBotId: bot.id,
        sourceRunId: null, content: input.content, metadata: { type: "text" }, createdAt: new Date().toISOString() } as any);
      emit("channel.message.created", input.channelId); return response({ ok: true });
    }
    if (path === "/__qa/replay-read" && method === "POST") {
      const channel = snapshot.channels.find(c => c.id === input.channelId);
      if (!channel) return response({ error: "Unknown chat" }, 404);
      return response({ cursor: emit("channel.read", channel.id, {
        channelId: channel.id, lastReadSequence: input.lastReadSequence,
        lastReadNotificationSequence: input.lastReadNotificationSequence, unreadCount: input.unreadCount,
      }) });
    }
    if (path === "/__qa/control" && method === "POST") {
      if (input.onboarding) {
        snapshot.bots = []; snapshot.channels = []; snapshot.runs = []; snapshot.channelMessages = [];
        snapshot.runtime.transcription = "missing";
      }
      offline = input.offline ?? offline; dropNextSend = input.dropNextSend ?? dropNextSend; authRequired = input.authRequired ?? authRequired;
      deliveryDelayMs = input.deliveryDelayMs ?? deliveryDelayMs;
      legacyVoiceNotes = input.legacyVoiceNotes ?? legacyVoiceNotes;
      legacyUploads = input.legacyUploads ?? legacyUploads;
      voiceNoteTranscriptionMs = input.voiceNoteTranscriptionMs ?? voiceNoteTranscriptionMs;
      dropVoiceNoteSubmission = input.dropVoiceNoteSubmission ?? dropVoiceNoteSubmission;
      // Like the server pruning uploads no message references, which it does after a day.
      if (input.forgetUploads) { uploadedAssets.clear(); forgetUploadSessions(); }
      if (input.failures) failures = input.failures;
      emit("snapshot.reset"); return response({ ok: true });
    }
    if (path === "/__qa/state") return response({ messages: snapshot.channelMessages, requests: requestLog, contentReceipts, settings, bots: snapshot.bots, channels: snapshot.channels,
      transcription: serverSetup.voice, modelSettings: { inference: serverSetup.inference, saves: serverSetup.saves, tests: serverSetup.tests } });
    if (path === "/__qa/haptics") {
      if (method === "POST") hapticAudit.push(input);
      if (method === "DELETE") hapticAudit = [];
      return response(hapticAudit);
    }
    if (path === "/health") return response({ status: "ready", purpose: "swift-parity-fixture" });
    if (offline) return response({ error: { message: "Fixture offline", code: "offline" } }, 503);
    // Count attempts before injected latency/failures, including canceled searches.
    const view = request.headers.get("accept")?.match(/openteam-view=([^;]+)/)?.[1];
    if (path.startsWith("/api/v0/")) requestLog.push({ method, path, query: url.search,
      ...(view ? { cachedView: view !== "1" } : {}),
      ...(input.clientId ? { clientId: input.clientId } : {}) });
    // "POST /api/v0/assets" fails an upload however it is sent: whole, or in resumable pieces.
    const failure = failures[`${method} ${path}`] ?? Object.entries(failures).find(
      ([key]) => key.endsWith("/*") && `${method} ${path}`.startsWith(key.slice(0, -1))
    )?.[1] ?? (resumable && method === "POST" ? failures["POST /api/v0/assets"] : undefined);
    if (failure && (failure.count ?? 1) > 0) {
      failure.count = (failure.count ?? 1) - 1;
      if (failure.delayMs) await Bun.sleep(failure.delayMs);
      if (failure.status) return response(failure.body ?? (failure.message ? { message: failure.message } : {}), failure.status);
    }
    if (path === "/api/auth/config") return response({ mode: authRequired ? "required" : "disabled" });
    if (path === "/api/auth/login") {
      if (input.username !== "fixture" || input.password !== "fixture-only") return response({ message: "Incorrect username or password" }, 401);
      return Response.json({ user: { id: "fixture-owner", name: "Fixture owner", username: "fixture", email: "fixture@example.invalid", image: null } }, { headers: { "set-auth-token": "fixture-token-not-a-real-credential" } });
    }
    if (authRequired && request.headers.get("authorization") !== "Bearer fixture-token-not-a-real-credential") return response({ message: "Session expired" }, 401);
    if (path === "/api/auth/sign-out") return response({ success: true });
    if (path === "/api/auth/get-session") return response({ session: { id: "fixture" }, user: { id: "fixture-owner", name: "Fixture owner", username: "fixture", email: "fixture@example.invalid" } });
    const invalid = validateFixtureRequest(path, method, input); if (invalid) return response({ message: invalid }, 400);
    if (upload) {
      const assetId = new Bun.CryptoHasher("sha256").update(upload).digest("hex");
      const fileName = decodeURIComponent(request.headers.get("x-file-name") ?? "File");
      const mimeType = request.headers.get("content-type") ?? "application/octet-stream";
      uploadedAssets.set(assetId, { data: upload, mimeType });
      contentReceipts.push({ path, fileName, mimeType, byteSize: upload.byteLength, authenticated: request.headers.has("authorization"),
        voiceNote: request.headers.get(VOICE_NOTE_UPLOAD_HEADER) === "1" });
      return response({ assetId, fileName, mimeType, byteSize: upload.byteLength,
        kind: mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "file" });
    }
    if (resumable) {
      if (legacyUploads) return response({ error: { code: "not_found", message: "Not found" } }, 404);
      const id = path.slice("/api/v0/asset-uploads/".length);
      const reply = (result: AssetUploadResult) => result.status === "mismatch"
        ? response({ error: { code: "upload_offset_mismatch", message: "Continue this upload from its offset" }, offset: result.offset }, 409)
        : result.status === "partial" ? response({ offset: result.offset })
        : response({ offset: result.offset, asset: result.asset }, 201);
      try {
        // A file can also become whole on a status request, when the reply to its last bytes was lost.
        const stored = (result: AssetUploadResult) => {
          if (result.status !== "complete" || receivedUploads.has(id)) return result;
          receivedUploads.add(id);
          const data = new Uint8Array(readFileSync(uploadStore.contentPath(result.asset.assetId)));
          uploadedAssets.set(result.asset.assetId, { data, mimeType: result.asset.mimeType });
          // One receipt per stored file, under the same path as an upload sent whole.
          contentReceipts.push({ path: "/api/v0/assets", fileName: result.asset.fileName, mimeType: result.asset.mimeType,
            byteSize: result.asset.byteSize, authenticated: request.headers.has("authorization"),
            voiceNote: request.headers.get(VOICE_NOTE_UPLOAD_HEADER) === "1", resumable: true, uploadId: id });
          return result;
        };
        if (method === "GET") return reply(stored(await uploadSessions.status(id)));
        if (method === "DELETE") { await uploadSessions.discard(id); return new Response(null, { status: 204 }); }
        const whole = (name: string) => {
          const value = url.searchParams.get(name);
          return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
        };
        const result = await uploadSessions.append({
          id, offset: whole("offset"), length: whole("length"),
          fileName: decodeURIComponent(request.headers.get("x-file-name") ?? "File"),
          mimeType: request.headers.get("content-type") ?? "application/octet-stream",
          sha256: url.searchParams.get("sha256") ?? undefined, body: request.body, signal: request.signal,
        });
        return reply(stored(result));
      } catch (error) {
        if (error instanceof ApiError) return response({ error: { code: error.code, message: error.message } }, error.status);
        throw error;
      }
    }
    const setupResponse = serverSetup.handle(path, method, input, url);
    if (setupResponse) return setupResponse;
    if (path === "/api/v0/transcriptions" && method === "POST") return response({ text: voiceTranscript });
    if (path.endsWith("/screen")) return response(screen);
    if (path.endsWith("/avatar")) return fixturePNG();
    if (path.endsWith("/screen/frame")) return new Response(Bun.file(new URL("./fixtures/computer.png", import.meta.url)), { headers: { "Content-Type": "image/png" } });
    if (path.startsWith("/api/v0/assets/")) {
      contentReceipts.push({ path, authenticated: request.headers.has("authorization") });
      if (path === "/api/v0/assets/photo-fixture/preview") {
        const bytes = await assetImagePreview(photoPath, photo.mimeType, photo.byteSize, url.searchParams, request.signal);
        return bytes ? new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/webp" } }) : response({}, 404);
      }
      if (path === "/api/v0/assets/photo-fixture") return new Response(Bun.file(photoPath), { headers: { "Content-Type": photo.mimeType } });
      const uploaded = uploadedAssets.get(path.split("/").at(-1)!);
      return uploaded ? new Response(uploaded.data, { headers: { "Content-Type": uploaded.mimeType } }) : fixturePNG();
    }
    if (path === "/api/v0/system/version") return response(serverRelease);
    const chatView = { request, path, authenticatedSessionId: request.headers.get("authorization") };
    if (path === "/api/v0/client-bootstrap") return chatViewJson(chatView, bootstrap());
    if (path === "/api/v0/client-snapshot") return response({ ...snapshot, cursor: String(sequence) });
    if (path === "/api/v0/client-runtime") return response({ runtime: snapshot.runtime });
    if (path === "/api/v0/settings") return response({ settings: { sidebarPreferences: settings }, valid: true });
    if (path === "/api/v0/settings/sidebar") { settings = input; emit("settings.updated"); return response(settings); }
    if (path === "/api/v0/events/poll") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!events.some(e => Number(e.sequence) > after) && Number(url.searchParams.get("waitMs")) > 0) {
        await new Promise<void>(resolve => { const wake = () => { clearTimeout(timeout); resolve(); }; const timeout = setTimeout(() => { wakeups.delete(wake); resolve(); }, 2000); wakeups.add(wake); });
      }
      return response({ events: events.filter(e => Number(e.sequence) > after) });
    }
    if (path.endsWith("/history")) {
      const channelId = path.split("/")[4]; const before = url.searchParams.get("before");
      const messages = snapshot.channelMessages.filter(m => m.channelId === channelId && (!before || Number(m.sequence) < Number(before)));
      const limit = Number(url.searchParams.get("limit")) || 60;
      const page = pagedHistory || limit < 60 ? messages.slice(-limit) : messages;
      const value = { channelId, messages: page, threadContext: [], threadContextTruncated: false, beforeSequence: page[0]?.sequence ?? null, hasMore: messages.length > page.length, revision: String(sequence) };
      // Like the server, only the latest page is a reusable view.
      return before ? response(value) : chatViewJson(chatView, value);
    }
    if (path.endsWith("/client-state")) return response({ channelId: path.split("/")[4], revision: String(sequence), channelRounds: [], runs: snapshot.runs, runItems: [], subagents: snapshot.subagents.filter(task => task.parentChannelId === path.split("/")[4]), truncated: { channelRounds: false, runs: false, runItems: false, subagents: false } });
    if (path.includes("/message-deliveries/")) {
      if (deliveryDelayMs) await Bun.sleep(deliveryDelayMs);
      const message = deliveries.get(path.split("/").at(-1)!);
      const status = message ? "accepted" : transcribing.has(path.split("/").at(-1)!) ? "pending" : "not_found";
      return response({ clientId: path.split("/").at(-1), status, message: message ?? null, acceptedAtMs: message ? Date.now() : null });
    }
    if (path.endsWith("/messages") && method === "POST") {
      const accept = (): Response | ChannelMessageView => {
        let message = deliveries.get(input.clientId);
        if (message) return message;
        const owner = path.split("/")[4];
        const channelId = path.includes("/conversations/") ? snapshot.bots.find(b => b.conversationId === owner)?.dmChannelId : owner;
        if (!channelId) return response({ error: { message: "Unknown conversation" } }, 404);
        // Like the server: the voice note is transcribed into the text and is not attached.
        if (input.voiceNote && !legacyVoiceNotes && !uploadedAssets.has(input.voiceNote.assetId))
          return response({ error: { code: "asset_not_found", message: "Attachment is missing" } }, 404);
        const content = input.voiceNote && !legacyVoiceNotes ? appendVoiceTranscript(input.content, voiceTranscript) : input.content;
        message = { id: randomUUID(), clientId: input.clientId, sequence: String(++sequence), channelId, sender: "user", senderBotId: null, sourceRunId: null, content,
          metadata: { attachments: input.attachments ?? [], ...(input.replyToMessageId ? { replyTo: input.replyToMessageId } : {}), ...(input.isFork ? { branched: true } : {}) }, createdAt: new Date().toISOString() } as ChannelMessageView;
        deliveries.set(input.clientId, message); snapshot.channelMessages.push(message); emit("channel.message.created", channelId);
        return message;
      };
      if (input.voiceNote && !legacyVoiceNotes && voiceNoteTranscriptionMs && !deliveries.has(input.clientId)) {
        let transcription = transcribing.get(input.clientId);
        if (!transcription) {
          transcription = Bun.sleep(voiceNoteTranscriptionMs).then(() => { accept(); transcribing.delete(input.clientId); });
          transcribing.set(input.clientId, transcription);
        }
        if (dropVoiceNoteSubmission) {
          dropVoiceNoteSubmission = false;
          return response({ error: { message: "Simulated connection loss while transcribing" } }, 503);
        }
        await transcription;
      }
      const message = accept();
      if (message instanceof Response) return message;
      if (dropNextSend) { dropNextSend = false; return response({ error: { message: "Simulated lost acknowledgment after durable acceptance" } }, 503); }
      return response({ message });
    }
    if (path.endsWith("/read")) {
      const channel = snapshot.channels.find(c => c.id === path.split("/")[4]);
      if (channel) { channel.unreadCount = 0; channel.notificationState = { channelId: channel.id, lastReadNotificationSequence: "0", notificationCursor: "0", notifications: [], activityUnreadCount: 0, ...channel.notificationState, lastReadSequence: input.throughSequence ?? "0" } as any; }
      return response({ channelId: path.split("/")[4], lastReadSequence: input.throughSequence ?? "0", unreadCount: 0 });
    }
    if (path === "/api/v0/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      return response({ query: q, results: snapshot.channelMessages.filter(m => m.content.toLowerCase().includes(q)).map(m => ({ id: m.id, kind: "message", title: snapshot.channels.find(c => c.id === m.channelId)?.name, subtitle: m.content, channelId: m.channelId, messageId: m.id, botId: m.senderBotId, url: null, createdAt: m.createdAt })) });
    }
    if (path.endsWith("/context")) {
      const message = snapshot.channelMessages.find(m => m.id === path.split("/")[4]);
      if (!message) return response({ error: { message: "Message not found" } }, 404);
      const history = snapshot.channelMessages.filter(m => m.channelId === message.channelId);
      const index = history.findIndex(m => m.id === message.id), limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 60)));
      const direction = url.searchParams.get("direction");
      const before = Number(url.searchParams.get("before") ?? 20), after = Number(url.searchParams.get("after") ?? 20);
      const start = direction === "after" ? index + 1 : direction === "before" ? Math.max(0, index - limit) : Math.max(0, index - before);
      const end = direction === "before" ? index : direction === "after" ? Math.min(history.length, start + limit) : Math.min(history.length, index + after + 1);
      const messages = history.slice(start, end);
      return response({ channelId: message.channelId, targetMessageId: message.id, messages, threadContext: [], threadContextTruncated: false, beforeSequence: messages[0]?.sequence ?? null, afterSequence: messages.at(-1)?.sequence ?? null, hasMoreBefore: start > 0, hasMoreAfter: end < history.length, revision: String(sequence) });
    }
    if (path.endsWith("/reaction")) {
      const message = snapshot.channelMessages.find(m => m.id === path.split("/")[4])!;
      const previous = ((message.metadata as any).reactions ?? []) as Array<{ emoji: string; by: string }>;
      const own = previous.some(r => r.emoji === input.emoji && r.by === "me");
      const reactions = own ? previous.filter(r => !(r.emoji === input.emoji && r.by === "me")) : [...previous, { by: "me", emoji: input.emoji }];
      message.metadata = { ...(message.metadata as object), reactions }; emit("channel.message.updated", message.channelId); return response({ message, messageId: message.id, emoji: input.emoji, reacted: !own, removed: own, runId: null });
    }
    if (path === "/api/v0/bots" && method === "POST") {
      const id = randomUUID(), now = new Date().toISOString();
      // First-run setup has no existing bot/channel to use as a complete template.
      const bot = { ...mobileFixture.bots[0]!, id, name: input.name, title: input.title ?? "", description: input.description ?? "", color: input.color ?? "#FD6A3A", icon: input.icon ?? "hexagon", conversationId: "conversation-" + id, dmChannelId: "channel-" + id, createdAt: now, updatedAt: now };
      snapshot.bots.push(bot); snapshot.channels.push({ ...mobileFixture.channels[0]!, id: bot.dmChannelId, name: bot.name, directKey: id, members: [{ botId: id, ordinal: 0 }], createdAt: now, updatedAt: now }); emit("bot.created"); return response(bot);
    }
    if (path === "/api/v0/channels" && method === "POST") {
      const channel = { ...snapshot.channels[0]!, id: randomUUID(), kind: "group" as const, name: input.name, directKey: null, members: input.botIds.map((botId: string, ordinal: number) => ({ botId, ordinal })) };
      snapshot.channels.push(channel); emit("channel.created"); return response(channel);
    }
    if (path.match(/^\/api\/v0\/bots\/[^/]+$/) && method === "PATCH") {
      const bot = snapshot.bots.find(b => b.id === path.split("/")[4])!; Object.assign(bot, input);
      if (input.icon || input.color) bot.hasAvatar = false;
      snapshot.channels.find(c => c.id === bot.dmChannelId)!.name = bot.name; emit("bot.updated"); return response(bot);
    }
    if (path === "/api/v0/plugins") return response({ catalog: [], installs: [], activity: [], botCount: snapshot.bots.length });
    if (path === "/api/v0/plugin-management") return response({ sources: [], drafts: [], skills: [] });
    if (path.startsWith("/api/v0/plugins/composer")) return response({ items: [] });
    const channel = snapshot.channels.find(c => c.id === path.split("/")[4]);
    if (path.endsWith("/profile") && method === "PATCH") { Object.assign(channel ?? {}, input); emit("channel.updated"); return response(channel); }
    if (path.endsWith("/members") && method === "PUT") { channel!.members = input.botIds.map((botId: string, ordinal: number) => ({ botId, ordinal })); emit("channel.updated"); return response(channel); }
    if (path.endsWith("/hidden") && method === "PATCH") { channel!.hiddenFromSidebar = input.hidden; emit("channel.updated"); return response(channel); }
    if (path.match(/^\/api\/v0\/(?:bots|channels)\/[^/]+$/) && method === "DELETE") { const id = path.split("/")[4]; const bot = snapshot.bots.find(b => b.id === id); snapshot.bots = snapshot.bots.filter(b => b.id !== id); snapshot.channels = snapshot.channels.filter(c => c.id !== id && c.id !== bot?.dmChannelId); emit("channel.deleted"); return response({ ok: true }); }
    if (path.match(/^\/api\/v0\/runs\/[^/]+\/cancel$/)) { snapshot.runs = []; emit("run.updated"); return response({ ok: true }); }
    if (method === "GET" && path === "/api/v0/bots/bot-research/routines") {
      return response([{
        id: "routine-fixture", folder: "vendor-replies", name: "Vendor replies",
        prompt: "Summarize new vendor replies.", schedule: "Event: agent-email", scheduleKind: "event",
        timezone: "UTC", enabled: false, revision: 1, schedules: [],
        trigger: { type: "agent-email", mailboxId: "95bd8088-8cfe-4c34-b1b2-7dd00a223465", inbox: "agent@example.test" },
      }, {
        id: "routine-webhook-fixture", folder: "build-alerts", name: "Build alerts",
        prompt: "Report failures in this chat.", schedule: "Event: webhook", scheduleKind: "event",
        timezone: "UTC", enabled: true, revision: 1, schedules: [], trigger: { type: "webhook" },
      }, {
        id: "routine-imessage-fixture", folder: "family-dinner", name: "Family dinner",
        iMessageMachines: [{ machineId: "mac-fixture", label: "Kitchen Mac", supportsIncomingIMessages: true }],
        prompt: "Suggest a time for dinner in this chat.", schedule: "Event: imessage", scheduleKind: "event",
        timezone: "UTC", enabled: true, revision: 1, schedules: [],
        trigger: {
          type: "imessage", machineId: "mac-fixture", chatGuid: "iMessage;+;chat".padEnd(132, "4"),
          from: ["+15555550101", "alex@example.test"], contains: "dinner plans",
        },
      }]);
    }
    if (method === "GET" && ["/api/v0/routines/routine-fixture/executions",
        "/api/v0/routines/routine-imessage-fixture/executions"].includes(path)) return response([]);
    if (method === "GET" && path === "/api/v0/routines/routine-webhook-fixture/executions") return response([]);
    if (method === "GET" && path === "/api/v0/routines/routine-webhook-fixture/webhook")
      return response({ url: "https://hooks.example.test/api/v0/automation-hooks/fixture-private-url",
        mode: "url", signingKey: null, lastDelivery: null });
    if (path === "/api/v0/bots") return response(snapshot.bots);
    if (path === "/api/v0/groups") return response(snapshot.channels.filter(c => c.kind === "group"));
    return response({ error: { code: "not_implemented_in_fixture", message: `Fixture does not implement ${method} ${path}` } }, 404);
  }
});
console.log(`Swift parity fixture listening on http://127.0.0.1:${server.port}`);
