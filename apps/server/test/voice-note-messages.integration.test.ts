import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { corsHeaders } from "../src/http";
import { VOICE_NOTE_UPLOAD_HEADER } from "@openteam/contracts/transcription";
import { clientRoutes } from "../src/routes/client";
import type { RouteContext } from "../src/routes/context";
import { ChannelService } from "../src/services/channel-service";
import { TranscriptionService } from "../src/transcription/service";
import { TranscriptionStore } from "../src/transcription/store";
import { dbIt, gate, type Harness } from "./harness";

/** An M4A header: enough for the asset store and the transcription sniffer. */
const m4a = (seed: string) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypM4A \0\0\0\0isomM4A "), Buffer.from(seed.repeat(40))]);
const webm = (seed: string) =>
  Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(seed.repeat(40))]);

/** A voice-note fixture: a real asset store, a real transcription service and a scripted provider. */
async function fixture(h: Harness) {
  const root = await mkdtemp(join(tmpdir(), "openteam-voice-notes-"));
  h.onClose(() => rm(root, { recursive: true, force: true }));
  const store = new TranscriptionStore(join(root, "transcription.json"), () => "a".repeat(40));
  await store.save({ enabled: true, provider: "openai-compatible", baseUrl: "http://audio.test/v1", model: "speech", language: "" });
  const uploads: Array<{ name: string; type: string }> = [];
  let reply: () => Promise<Response> | Response = () => Response.json({ text: "  remember to water the plants  " });
  const transcription = new TranscriptionService(store, (async (_url: unknown, init?: RequestInit) => {
    const file = (init?.body as FormData).get("file") as File;
    uploads.push({ name: file.name, type: file.type });
    return reply();
  }) as typeof fetch);
  const assets = h.messaging.assets!;
  const service = new ChannelService(h.db, h.messaging, h.dir, async () => new Response(null), h.store, assets,
    (voiceNote) => transcription.transcribeStored(voiceNote.assetId, () => readFile(assets.contentPath(voiceNote.assetId))));
  const voiceNote = (bytes: Buffer, fileName = "Voice note.m4a") =>
    assets.ingestBytes({ fileName, mimeType: fileName.endsWith(".webm") ? "audio/webm" : "audio/mp4", bytes });
  return { service, transcription, uploads, voiceNote, assets, respond: (next: typeof reply) => { reply = next; } };
}

const direct = (service: ChannelService, conversationId: string, input: Parameters<ChannelService["sendDirectMessage"]>[1]) =>
  Effect.runPromise(service.sendDirectMessage(conversationId, input));
const group = (service: ChannelService, channelId: string, input: Parameters<ChannelService["sendGroupMessage"]>[1]) =>
  Effect.runPromise(service.sendGroupMessage(channelId, input));
/** The error a send fails with: its HTTP status, code and message. */
const failure = (effect: Effect.Effect<unknown, Error>) =>
  Effect.runPromise(Effect.flip(effect)) as Promise<{ status?: number; code?: string; message?: string }>;

test("the server advertises voice notes sent with their message, and browsers may send the upload header", () => {
  expect(CLIENT_CAPABILITIES.voiceNoteMessages).toBe(true);
  expect(corsHeaders["access-control-allow-headers"].split(",")).toContain(VOICE_NOTE_UPLOAD_HEADER);
});

dbIt("a direct voice note becomes one text message after the typed text, keeps other attachments and drops its audio", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Voice DM");
  const photo = await f.assets.ingestBytes({ fileName: "plant.txt", bytes: Buffer.from("a plant") });
  const note = await f.voiceNote(m4a("one"));
  const input = { clientId: crypto.randomUUID(), content: "Before I forget:  ", richText: "{\"type\":\"doc\"}", attachments: [photo], voiceNote: note };
  const accepted = await direct(f.service, bot.conversationId, input) as { message: { id: string; content: string; metadata: Record<string, unknown> } };
  expect(accepted.message.content).toBe("Before I forget: remember to water the plants");
  expect(accepted.message.metadata.attachments).toEqual([photo]);
  expect(accepted.message.metadata.richText).toBeUndefined();
  // The provider saw the recording as audio, whatever the asset store filed it as.
  expect(f.uploads).toEqual([{ name: "voice-note.m4a", type: "audio/mp4" }]);
  const prompt = await h.db.message.findFirstOrThrow({ where: { botId: bot.id, role: "user" } });
  expect(prompt.content).toContain("remember to water the plants");
  expect(prompt.content).not.toContain("Voice note.m4a");

  // A retry after a dropped response is the same message and is not transcribed again.
  const retried = await direct(f.service, bot.conversationId, input) as { message: { id: string } };
  expect(retried.message.id).toBe(accepted.message.id);
  expect(f.uploads).toHaveLength(1);
  expect(await h.db.channelMessage.count({ where: { channelId: bot.channelId! } })).toBe(1);

  // The same client ID cannot later carry a different recording.
  const other = await f.voiceNote(m4a("two"));
  expect(await failure(f.service.sendDirectMessage(bot.conversationId, { ...input, voiceNote: other }))).toMatchObject({ status: 409, code: "idempotency_conflict" });
}, 20_000);

dbIt("a voice note alone, in WebM, is the whole message", async h => {
  const f = await fixture(h);
  const bot = await h.bot("WebM DM");
  const note = await f.voiceNote(webm("solo"), "voice-note.webm");
  const accepted = await direct(f.service, bot.conversationId, { clientId: crypto.randomUUID(), content: "", voiceNote: note }) as { message: { content: string; metadata: Record<string, unknown> } };
  expect(accepted.message.content).toBe("remember to water the plants");
  expect(accepted.message.metadata.attachments).toBeUndefined();
  expect(f.uploads).toEqual([{ name: "voice-note.webm", type: "audio/webm" }]);
}, 20_000);

dbIt("no speech rejects the message without accepting anything, and a later retry transcribes again", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Silent DM");
  const note = await f.voiceNote(m4a("quiet"));
  const input = { clientId: crypto.randomUUID(), content: "", voiceNote: note };
  f.respond(() => Response.json({ text: "   " }));
  expect(await failure(f.service.sendDirectMessage(bot.conversationId, input))).toMatchObject({ status: 422, code: "no_speech" });
  expect(await h.db.channelMessage.count({ where: { channelId: bot.channelId! } })).toBe(0);
  expect(await h.db.idempotencyRecord.count({ where: { key: input.clientId } })).toBe(0);
  // A provider outage is retryable and is not remembered either.
  f.respond(() => new Response("busy", { status: 503 }));
  expect(await failure(f.service.sendDirectMessage(bot.conversationId, input))).toMatchObject({ status: 502, code: "transcription_provider_error" });
  f.respond(() => Response.json({ text: "spoken at last" }));
  const accepted = await direct(f.service, bot.conversationId, input) as { message: { content: string } };
  expect(accepted.message.content).toBe("spoken at last");
  expect(f.uploads).toHaveLength(3);
}, 20_000);

dbIt("duplicate submissions during a slow transcription share one provider request and one message", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Slow DM");
  const note = await f.voiceNote(m4a("slow"));
  const release = gate();
  f.respond(async () => { await release.promise; return Response.json({ text: "slow but sure" }); });
  const input = { clientId: crypto.randomUUID(), content: "", voiceNote: note };
  const status = () => Effect.runPromise(f.service.messageDeliveryStatus(bot.channelId!, input.clientId));
  expect(await status()).toMatchObject({ status: "not_found" });
  const first = direct(f.service, bot.conversationId, input);
  const second = direct(f.service, bot.conversationId, input);
  while (f.uploads.length < 1) await Bun.sleep(5);
  await Bun.sleep(20);
  // While it is transcribed, a client checking on it is told to wait, not to send it again.
  expect(await status()).toMatchObject({ status: "pending" });
  release.resolve();
  const [a, b] = await Promise.all([first, second]) as Array<{ message: { id: string; content: string } }>;
  expect(a!.message.id).toBe(b!.message.id);
  expect(a!.message.content).toBe("slow but sure");
  expect(f.uploads).toHaveLength(1);
  expect(await h.db.channelMessage.count({ where: { channelId: bot.channelId! } })).toBe(1);
  expect(await status()).toMatchObject({ status: "accepted" });
}, 20_000);

dbIt("an accepted voice note is answered on retry even after its recording was pruned", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Pruned DM");
  const note = await f.voiceNote(m4a("pruned"));
  const input = { clientId: crypto.randomUUID(), content: "", voiceNote: note };
  const accepted = await direct(f.service, bot.conversationId, input) as { message: { id: string } };
  await rm(f.assets.contentPath(note.assetId), { force: true });
  const retried = await direct(f.service, bot.conversationId, input) as { message: { id: string } };
  expect(retried.message.id).toBe(accepted.message.id);
  // A new message pointing at the missing recording is refused rather than sent without it.
  expect(await failure(f.service.sendDirectMessage(bot.conversationId, { ...input, clientId: crypto.randomUUID() }))).toMatchObject({ status: 404 });
}, 20_000);

dbIt("a group voice note is transcribed before its round starts", async h => {
  const f = await fixture(h);
  const bots = [await h.bot("Alpha", {}, { dm: false }), await h.bot("Beta", {}, { dm: false })];
  const channel = await h.channel({ kind: "group", name: "Voice group", members: { create: bots.map((b, ordinal) => ({ botId: b.id, ordinal })) } });
  const note = await f.voiceNote(m4a("group"));
  const accepted = await group(f.service, channel.id, { clientId: crypto.randomUUID(), content: "@Alpha", voiceNote: note }) as { message: { content: string }; round: { id: string } };
  expect(accepted.message.content).toBe("@Alpha remember to water the plants");
  expect(accepted.round.id).toBeTruthy();
  expect(f.uploads).toHaveLength(1);
}, 20_000);

dbIt("uploading with the voice-note header starts transcribing, and the message reuses it", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Prefetch DM");
  const bytes = m4a("prefetch");
  const request = new Request("http://localhost/api/assets", {
    method: "POST",
    body: bytes,
    headers: { "content-type": "audio/mp4", "x-file-name": "Voice%20note.m4a", [VOICE_NOTE_UPLOAD_HEADER]: "1" },
  });
  const prefetched: string[] = [];
  const app = {
    uploadBinaryAsset: (stream: ReadableStream<Uint8Array>, mimeType: string, fileName: string | null, signal?: AbortSignal) =>
      Effect.promise(() => f.assets.ingestStream({ stream, mimeType, fileName: fileName ?? "attachment", signal })),
    prefetchVoiceNote: (asset: { assetId: string }) => {
      prefetched.push(asset.assetId);
      f.transcription.prefetchStored(asset.assetId, () => readFile(f.assets.contentPath(asset.assetId)));
    },
  };
  const response = await clientRoutes({ path: "/api/assets", request, url: new URL(request.url), authMode: "required", authenticatedSessionId: "session", app } as unknown as RouteContext);
  expect(response?.status).toBe(201);
  const asset = await response!.json() as { assetId: string };
  expect(prefetched).toEqual([asset.assetId]);
  while (f.uploads.length < 1) await Bun.sleep(5);
  const accepted = await direct(f.service, bot.conversationId, { clientId: crypto.randomUUID(), content: "", voiceNote: asset as never }) as { message: { content: string } };
  expect(accepted.message.content).toBe("remember to water the plants");
  expect(f.uploads).toHaveLength(1);

  // An ordinary upload never starts a transcription.
  const plain = new Request("http://localhost/api/assets", { method: "POST", body: m4a("plain"), headers: { "content-type": "audio/mp4", "x-file-name": "clip.m4a" } });
  await clientRoutes({ path: "/api/assets", request: plain, url: new URL(plain.url), authMode: "required", authenticatedSessionId: "session", app } as unknown as RouteContext);
  expect(prefetched).toHaveLength(1);
}, 20_000);

dbIt("a recording pruned before its message is accepted is refused with a code clients upload again on", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Re-upload DM");
  const bytes = m4a("reupload");
  const note = await f.voiceNote(bytes);
  const input = { clientId: crypto.randomUUID(), content: "Later:  ", voiceNote: note };
  // The six-hourly cleanup, with the day's grace already over: nothing references the upload.
  expect(await f.assets.prune(new Set(), -60_000)).toBeGreaterThan(0);
  const refused = await failure(f.service.sendDirectMessage(bot.conversationId, input));
  expect(refused).toMatchObject({ status: 404 });
  // iOS and desktop upload the recording they kept again on exactly these codes.
  expect(["asset_not_found", "voice_note_missing"].includes(refused.code ?? "")).toBe(true);
  expect(await h.db.idempotencyRecord.count({ where: { key: input.clientId } })).toBe(0);
  expect(await Effect.runPromise(f.service.messageDeliveryStatus(bot.channelId!, input.clientId))).toMatchObject({ status: "not_found" });

  // Only the bytes gone (a restore without the blob): refused the same way.
  const other = await f.voiceNote(m4a("bytes-only"));
  await rm(f.assets.contentPath(other.assetId), { force: true });
  const bytesGone = await failure(f.service.sendDirectMessage(bot.conversationId, { clientId: crypto.randomUUID(), content: "", voiceNote: other }));
  expect(bytesGone).toMatchObject({ status: 404 });
  expect(["asset_not_found", "voice_note_missing"].includes(bytesGone.code ?? "")).toBe(true);

  // The same bytes uploaded again are the same asset, and the same send is accepted once.
  const again = await f.voiceNote(bytes);
  expect(again.assetId).toBe(note.assetId);
  const accepted = await direct(f.service, bot.conversationId, input) as { message: { id: string; content: string } };
  expect(accepted.message.content).toBe("Later: remember to water the plants");
  const retried = await direct(f.service, bot.conversationId, input) as { message: { id: string } };
  expect(retried.message.id).toBe(accepted.message.id);
  expect(await h.db.channelMessage.count({ where: { channelId: bot.channelId! } })).toBe(1);
  expect(f.uploads).toHaveLength(1);
}, 20_000);

dbIt("a burst of duplicate and distinct voice notes during a slow provider is one message each", async h => {
  const f = await fixture(h);
  const bot = await h.bot("Burst DM");
  const release = gate();
  let calls = 0;
  f.respond(async () => {
    calls += 1;
    await release.promise;
    return Response.json({ text: "burst" });
  });
  const notes = await Promise.all(["a", "b", "c"].map((seed) => f.voiceNote(m4a(`burst-${seed}`))));
  const inputs = notes.map((voiceNote) => ({ clientId: crypto.randomUUID(), content: "", voiceNote }));
  // Six tries of each, as from flaky connections retrying on top of one another.
  const sends = inputs.flatMap((input) =>
    Array.from({ length: 6 }, () =>
      direct(f.service, bot.conversationId, input).then(
        (value) => ({ clientId: input.clientId, id: (value as { message: { id: string } }).message.id }),
        (cause: { status?: number; code?: string }) => ({ clientId: input.clientId, status: cause.status, code: cause.code })
      )
    )
  );
  // Two notes reach the provider at once; the third waits for a slot. All three are pending.
  while (calls < 2) await Bun.sleep(5);
  await Bun.sleep(30);
  expect(calls).toBe(2);
  for (const input of inputs) {
    expect(await Effect.runPromise(f.service.messageDeliveryStatus(bot.channelId!, input.clientId))).toMatchObject({ status: "pending" });
  }
  release.resolve();
  const results = await Promise.all(sends);
  for (const input of inputs) {
    const mine = results.filter((result) => result.clientId === input.clientId);
    const ids = new Set(mine.flatMap((result) => ("id" in result ? [result.id] : [])));
    expect(ids.size).toBe(1);
    // A try that lost the race may only be told the message is already being accepted.
    for (const result of mine) if (!("id" in result)) expect(result).toMatchObject({ status: 409, code: "request_in_progress" });
    expect(await Effect.runPromise(f.service.messageDeliveryStatus(bot.channelId!, input.clientId))).toMatchObject({ status: "accepted" });
  }
  expect(await h.db.channelMessage.count({ where: { channelId: bot.channelId! } })).toBe(3);
  expect(calls).toBe(3);
  expect(f.uploads).toHaveLength(3);
}, 30_000);
