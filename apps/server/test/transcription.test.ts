import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptionStore } from "../src/transcription/store";
import { TranscriptionService, readStoredVoiceNote, sniffAudioFormat } from "../src/transcription/service";
import { MAX_VOICE_NOTE_BYTES } from "@openteam/contracts/transcription";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const settings = { enabled: true, provider: "openai-compatible" as const, baseUrl: "http://audio.test:8000/v1", model: "parakeet", language: "en" };
async function store() {
  const root = await mkdtemp(join(tmpdir(), "openteam-transcription-"));
  directories.push(root);
  return new TranscriptionStore(join(root, "transcription.json"), () => "a".repeat(40));
}
const upload = (body: BodyInit, type = "audio/wav") => new Request("http://local", { method: "POST", body, headers: { "content-type": type } });
const audio = () => upload(new Uint8Array(128));
const fakeFetch = (fn: (url: string, init: RequestInit) => Promise<Response> | Response) =>
  ((url: string | URL | Request, init?: RequestInit) => fn(String(url), init ?? {})) as typeof fetch;
const auth = (init: RequestInit) => new Headers(init.headers).get("authorization");

describe("transcription settings and credentials", () => {
  test("encrypted on disk, redacted in views, bound to their endpoint and fail closed", async () => {
    const config = await store();
    expect((await config.view()).configured).toBe(false);
    await expect(config.credentials()).rejects.toMatchObject({ code: "transcription_not_configured" });
    const view = await config.save({ ...settings, apiKey: "test-private-key" });
    expect(view).toMatchObject({ configured: true, hasApiKey: true, apiKeySuffix: "-key" });
    expect(JSON.stringify(view)).not.toContain("test-private-key");
    expect(await readFile(config.path, "utf8")).not.toContain("test-private-key");
    expect((await stat(config.path)).mode & 0o777).toBe(0o600);
    expect((await new TranscriptionStore(config.path, () => "a".repeat(40)).credentials()).apiKey).toBe("test-private-key");
    expect(await new TranscriptionStore(config.path, () => "b".repeat(40)).status()).toBe("invalid");
    await config.save({ ...settings, model: "another" });
    expect((await config.credentials()).apiKey).toBe("test-private-key");
    await expect(config.save({ ...settings, baseUrl: "http://different.test/v1" })).rejects.toThrow("replacement key");
    await config.save({ ...settings, baseUrl: "http://different.test/v1", apiKey: null });
    expect((await config.credentials()).apiKey).toBeNull();
    await writeFile(config.path, "not-json");
    expect(await config.status()).toBe("invalid");
    await config.save({ ...settings, enabled: false });
    expect(await config.status()).toBe("missing");
  });
  test("validates enabled settings and never accepts embedded URL credentials", async () => {
    const config = await store();
    for (const change of [
      { baseUrl: "file:///tmp/audio" }, { baseUrl: "http://user:secret@audio.test/v1" }, { baseUrl: "http://audio.test/v1?key=secret" },
      { model: "" }, { language: "invalid-language" }, { apiKey: "bad\nkey" },
    ]) expect(() => config.save({ ...settings, ...change })).toThrow();
    await expect(config.save({ ...settings, provider: "openai" })).rejects.toThrow("API key");
    expect(await config.status()).toBe("missing");
  });
});

describe("voice-note provider requests", () => {
  test("only admits two concurrent notes and frees capacity after completion", async () => {
    const config = await store();
    await config.save(settings);
    const release: Array<() => void> = [];
    const service = new TranscriptionService(config, fakeFetch(() => new Promise((resolve) => release.push(() => resolve(Response.json({ text: "Done" }))))));
    const pending = [service.transcribe(audio()), service.transcribe(audio())];
    while (release.length < 2) await Bun.sleep(1);
    await expect(service.transcribe(audio())).rejects.toMatchObject({ code: "transcription_busy", status: 429 });
    release.splice(0).forEach((done) => done());
    await Promise.all(pending);
    const next = service.transcribe(audio());
    while (release.length < 1) await Bun.sleep(1);
    release[0]!();
    expect(await next).toEqual({ text: "Done" });
  });
  test("OpenAI-compatible and GPT Transcribe uploads carry server credentials and return only the trimmed text", async () => {
    const config = await store();
    await config.save({ ...settings, apiKey: "private" });
    const compatible = new TranscriptionService(config, fakeFetch(async (url, init) => {
      expect(url).toBe("http://audio.test:8000/v1/audio/transcriptions");
      expect(auth(init)).toBe("Bearer private");
      const form = init.body as FormData;
      expect([form.get("model"), form.get("language"), (form.get("file") as File).size]).toEqual(["parakeet", "en", 128]);
      return Response.json({ text: "  Ship this tomorrow.  ", private: "must not reach clients" });
    }));
    expect(await compatible.transcribe(audio())).toEqual({ text: "Ship this tomorrow." });
    await config.save({ ...settings, provider: "openai", model: "gpt-transcribe", apiKey: "synthetic-openai-key" });
    const gpt = new TranscriptionService(config, fakeFetch((url, init) => {
      expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
      const form = init.body as FormData;
      expect([form.get("response_format"), form.get("language"), form.getAll("languages[]")]).toEqual([null, null, ["en"]]);
      return Response.json({ text: "Current model transcript", languages: [{ code: "en" }] });
    }));
    expect(await gpt.transcribe(audio())).toEqual({ text: "Current model transcript" });
  });
  test("disabled, unsupported, empty and oversized uploads never call the provider", async () => {
    const config = await store();
    let called = 0;
    const service = new TranscriptionService(config, fakeFetch(() => { called++; return Response.json({ text: "bad" }); }));
    await expect(service.transcribe(audio())).rejects.toMatchObject({ code: "transcription_not_configured" });
    await config.save(settings);
    await expect(service.transcribe(upload("bad", "text/plain"))).rejects.toMatchObject({ status: 415 });
    await expect(service.transcribe(upload(""))).rejects.toMatchObject({ code: "empty_audio" });
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(MAX_VOICE_NOTE_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close();
    } });
    await expect(service.transcribe(upload(stream))).rejects.toMatchObject({ status: 413 });
    expect(called).toBe(0);
  });
  test("provider errors cannot echo secrets, and no speech is a recoverable error", async () => {
    const config = await store();
    await config.save(settings);
    const respond = (response: () => Response) => new TranscriptionService(config, fakeFetch(response)).transcribe(audio());
    await expect(respond(() => Response.json({ error: "secret echoed here" }, { status: 401 }))).rejects.toMatchObject({
      code: "transcription_provider_error", message: "The transcription provider rejected the API key. Check Voice notes settings.",
    });
    await expect(respond(() => Response.json({ text: " " }))).rejects.toMatchObject({ code: "no_speech" });
    await expect(respond(() => Response.json({ output: "something else" }))).rejects.toMatchObject({ code: "invalid_transcription_response" });
  });
  test("diagnostics and model discovery never send audio, persist drafts, or move a stored key to another endpoint", async () => {
    const config = await store();
    let response = () => Response.json({ data: [{ id: "speech-small" }, { id: "speech-large" }, { id: "speech-small" }, { id: "parakeet" }] });
    const authorizations: Array<string | null> = [];
    const service = new TranscriptionService(config, fakeFetch((url, init) => {
      expect(url.endsWith("/models")).toBe(true);
      expect(init.body).toBeUndefined();
      expect(init.redirect).toBe("error");
      authorizations.push(auth(init));
      return response();
    }));
    expect((await service.check()).status).toBe("missing");
    expect(authorizations).toEqual([]);
    await config.save({ ...settings, enabled: false, apiKey: "saved-private-key" });
    const before = await readFile(config.path, "utf8");
    expect(await service.models({ ...settings, model: "" })).toEqual({ models: ["parakeet", "speech-large", "speech-small"] });
    await service.models({ ...settings, baseUrl: "http://different.test/v1" });
    await service.models({ ...settings, baseUrl: "http://different.test/v1", apiKey: "draft-private-key" });
    expect(authorizations).toEqual(["Bearer saved-private-key", null, "Bearer draft-private-key"]);
    expect(await readFile(config.path, "utf8")).toBe(before);
    await config.save(settings);
    expect((await service.check()).status).toBe("ready");
    response = () => new Response(null, { status: 404 });
    expect((await service.check()).status).toBe("unverified");
    response = () => new Response(null, { status: 401 });
    expect((await service.check()).level).toBe("fail");
  });
});

describe("Deepgram transcription", () => {
  test("discovers only languages for the selected batch model without credentials", async () => {
    const service = new TranscriptionService(
      await store(),
      fakeFetch((url, init) => {
        expect(url).toBe("https://api.deepgram.com/v1/models");
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        return Response.json({
          stt: [
            {
              name: "general",
              architecture: "nova-3",
              canonical_name: "nova-3-general",
              batch: true,
              languages: ["en", "fr"],
            },
            {
              name: "general",
              architecture: "nova-3",
              canonical_name: "nova-3-general",
              batch: true,
              languages: ["es-419", "fr", "ml", "invalid-code"],
            },
            { name: "medical", canonical_name: "nova-3-medical", batch: true, languages: ["es"] },
            {
              name: "general",
              architecture: "nova-3",
              canonical_name: "nova-3-general",
              batch: false,
              languages: ["ja"],
            },
            {
              name: "2-general",
              canonical_name: "nova-2-general",
              architecture: "nova-2",
              batch: true,
              languages: ["en", "es-419"],
            },
          ],
        });
      })
    );
    expect(await service.languages("deepgram", "nova-3")).toEqual({
      languages: ["en", "es-419", "fr", "ml", "multi"],
    });
    expect(await service.languages("deepgram", "nova-3-medical")).toEqual({
      languages: ["es", "multi"],
    });
    expect(await service.languages("deepgram", "nova-2")).toEqual({
      languages: ["en", "es-419", "multi"],
    });
    expect(await service.languages("deepgram", "unknown")).toEqual({ languages: [] });
  });

  const deepgram = { ...settings, provider: "deepgram" as const, baseUrl: "https://api.deepgram.com/v1", model: "nova-3", language: "", apiKey: "synthetic-deepgram-key" };
  const { apiKey: _key, ...keyless } = deepgram;
  const catalog = { stt: [
    { name: "general", canonical_name: "nova-3-general", architecture: "nova-3", uuid: "model-uuid", batch: true },
    { name: "general", canonical_name: "nova-3-general", architecture: "nova-3", batch: true },
    { name: "general", canonical_name: "nova-2-general", architecture: "nova-2", batch: true },
    { name: "medical", canonical_name: "nova-3-medical", architecture: "nova-3", batch: true },
    { name: "flux-general-en", canonical_name: "flux-general-en", batch: false },
  ], tts: [{ name: "aura-2" }] };

  test("requires its own key, pins its endpoint, and uploads raw audio with detected or fixed language", async () => {
    const config = await store();
    await config.save({ ...settings, apiKey: "synthetic-custom-key" });
    await expect(config.save(keyless)).rejects.toThrow("replacement key");
    await expect(config.discoveryCredentials(keyless)).rejects.toThrow("Deepgram API key");
    expect(await config.save({ ...deepgram, baseUrl: "https://different.test/v1" })).toMatchObject({ baseUrl: deepgram.baseUrl });
    const recording = new Uint8Array(128).fill(42);
    for (const language of ["", "fr", "es-419"]) {
      await config.save({ ...keyless, language });
      const service = new TranscriptionService(config, fakeFetch(async (url, init) => {
        const endpoint = new URL(url);
        expect(`${endpoint.origin}${endpoint.pathname}`).toBe(`${deepgram.baseUrl}/listen`);
        expect(Object.fromEntries(endpoint.searchParams)).toEqual({ model: "nova-3", smart_format: "true", ...(language ? { language } : { detect_language: "true" }) });
        expect(auth(init)).toBe(`Token ${deepgram.apiKey}`);
        expect(new Uint8Array(await (init.body as Blob).arrayBuffer())).toEqual(recording);
        return Response.json({ results: { channels: [{ alternatives: [{ transcript: "  Hello from Deepgram.  " }, { transcript: "Wrong alternative" }] }] } });
      }));
      expect(await service.transcribe(upload(recording))).toEqual({ text: "Hello from Deepgram." });
    }
  });

  test("browses only batch speech models and checks the key, not just the public catalog", async () => {
    const config = await store();
    await config.save(deepgram);
    let tokenStatus = 200;
    const urls: string[] = [];
    const service = new TranscriptionService(config, fakeFetch((url, init) => {
      urls.push(url);
      expect(auth(init)).toBe(`Token ${deepgram.apiKey}`);
      expect(init.body).toBeUndefined();
      if (url === `${deepgram.baseUrl}/auth/token`) return tokenStatus === 200 ? Response.json({ api_key: deepgram.apiKey }) : new Response(deepgram.apiKey, { status: tokenStatus });
      return Response.json(catalog);
    }));
    expect(await service.models(keyless)).toEqual({ models: ["nova-2-general", "nova-3-general", "nova-3-medical"] });
    for (const [model, status] of [["nova-3", "ready"], ["model-uuid", "ready"], ["nova-4", "unverified"], ["flux-general-en", "unverified"]] as const) {
      await config.save({ ...keyless, model });
      expect((await service.check()).status).toBe(status);
    }
    tokenStatus = 401; urls.length = 0;
    const check = await service.check();
    expect(check).toMatchObject({ level: "fail", status: "unavailable" });
    expect(check.detail).not.toContain(deepgram.apiKey);
    expect(urls).toEqual([`${deepgram.baseUrl}/auth/token`]);
  });

  test.each([401, 429])("redacts HTTP %i transcription and diagnostic failures", async (status) => {
    const config = await store();
    await config.save(deepgram);
    const service = new TranscriptionService(config, fakeFetch(() => new Response(deepgram.apiKey, { status })));
    await expect(service.transcribe(audio())).rejects.toMatchObject({ code: "transcription_provider_error", status: status === 429 ? 429 : 502 });
    const check = await service.check();
    expect(check.level).toBe("fail");
    expect(check.detail).not.toContain(deepgram.apiKey);
  });
});

describe("provider language options", () => {
  test("uses OpenAI model presets without calling its API", async () => {
    const service = new TranscriptionService(
      await store(),
      fakeFetch(() => {
        throw new Error("Unexpected provider request");
      })
    );
    expect((await service.languages("openai", "gpt-transcribe")).languages).toContain("yue");
    expect((await service.languages("openai", "whisper-1")).languages).not.toContain("yue");
    expect(await service.languages("openai", "unknown")).toEqual({ languages: [] });
  });

  test("reads optional language metadata from the saved compatible endpoint", async () => {
    const config = await store();
    await config.save({ ...settings, apiKey: "synthetic-key" });
    const service = new TranscriptionService(
      config,
      fakeFetch((url, init) => {
        expect(url).toBe("http://audio.test:8000/v1/models");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-key");
        return Response.json({
          data: [
            { id: "parakeet", languages: ["fr", "fr", "en", "invalid-code"] },
            { id: "another" },
          ],
        });
      })
    );
    expect(await service.languages("openai-compatible", "parakeet")).toEqual({
      languages: ["en", "fr"],
    });
    expect(await service.languages("openai-compatible", "another")).toEqual({ languages: [] });
  });
});

describe("stored voice notes", () => {
  const m4a = (seed = 0) => { const bytes = new Uint8Array(128).fill(seed); bytes.set([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70], 0); return bytes; };
  const webm = () => { const bytes = new Uint8Array(128); bytes.set([0x1a, 0x45, 0xdf, 0xa3]); return bytes; };
  const fileOf = (init: RequestInit) => (init.body as FormData).get("file") as File;

  test("formats come from the bytes, not from what the asset store filed them as", () => {
    const wav = new Uint8Array(64); wav.set(new TextEncoder().encode("RIFF\0\0\0\0WAVE"));
    const ogg = new Uint8Array(64); ogg.set(new TextEncoder().encode("OggS"));
    const flac = new Uint8Array(64); flac.set(new TextEncoder().encode("fLaC"));
    const mp3 = new Uint8Array(64); mp3.set(new TextEncoder().encode("ID3"));
    const frame = new Uint8Array(64); frame.set([0xff, 0xfb]);
    expect([m4a(), webm(), wav, ogg, flac, mp3, frame, new Uint8Array(64), new Uint8Array(4)].map(sniffAudioFormat)).toEqual([
      "audio/mp4", "audio/webm", "audio/wav", "audio/ogg", "audio/flac", "audio/mpeg", "audio/mpeg", null, null,
    ]);
  });

  test("one provider request per recording: shared while running, remembered after, forgotten on failure", async () => {
    const config = await store();
    await config.save(settings);
    const release: Array<(response: Response) => void> = [];
    const files: File[] = [];
    const service = new TranscriptionService(config, fakeFetch((_url, init) => {
      files.push(fileOf(init));
      return new Promise((resolve) => release.push(resolve));
    }));
    let reads = 0;
    const read = async () => { reads++; return m4a(); };
    const first = service.transcribeStored("a".repeat(64), read);
    const second = service.transcribeStored("a".repeat(64), read);
    while (release.length < 1) await Bun.sleep(1);
    release[0]!(Response.json({ text: " First take " }));
    expect(await Promise.all([first, second])).toEqual(["First take", "First take"]);
    expect(await service.transcribeStored("a".repeat(64), read)).toBe("First take");
    expect([reads, files.length, files[0]!.name, files[0]!.type]).toEqual([1, 1, "voice-note.m4a", "audio/mp4"]);

    const failing = service.transcribeStored("b".repeat(64), async () => webm());
    while (release.length < 2) await Bun.sleep(1);
    release[1]!(Response.json({ text: "" }));
    await expect(failing).rejects.toMatchObject({ status: 422, code: "no_speech" });
    const retry = service.transcribeStored("b".repeat(64), async () => webm());
    while (release.length < 3) await Bun.sleep(1);
    release[2]!(Response.json({ text: "Second try" }));
    expect(await retry).toBe("Second try");
    expect(files.map((file) => file.name)).toEqual(["voice-note.m4a", "voice-note.webm", "voice-note.webm"]);

    // New settings are a new transcription of the same recording.
    await config.save({ ...settings, model: "another" });
    const changed = service.transcribeStored("a".repeat(64), read);
    while (release.length < 4) await Bun.sleep(1);
    release[3]!(Response.json({ text: "Other model" }));
    expect(await changed).toBe("Other model");
  });

  test("a caller that gives up does not cancel the shared request, and its result serves the retry", async () => {
    const config = await store();
    await config.save(settings);
    const release: Array<() => void> = [];
    let aborted = false;
    const service = new TranscriptionService(config, fakeFetch((_url, init) => new Promise((resolve) => {
      init.signal?.addEventListener("abort", () => { aborted = true; });
      release.push(() => resolve(Response.json({ text: "Kept" })));
    })));
    const caller = new AbortController();
    const waiting = service.transcribeStored("c".repeat(64), async () => m4a(), caller.signal);
    while (release.length < 1) await Bun.sleep(1);
    caller.abort();
    await expect(waiting).rejects.toMatchObject({ status: 499, code: "transcription_cancelled" });
    release[0]!();
    expect(await service.transcribeStored("c".repeat(64), async () => m4a())).toBe("Kept");
    expect([aborted, release.length]).toEqual([false, 1]);
  });

  test("busy providers queue stored notes instead of refusing them, while dictation is still told to wait", async () => {
    const config = await store();
    await config.save(settings);
    const release: Array<() => void> = [];
    const service = new TranscriptionService(config, fakeFetch(() => new Promise((resolve) => release.push(() => resolve(Response.json({ text: "Done" }))))));
    const notes = [1, 2, 3].map((seed) => service.transcribeStored(String(seed).repeat(64), async () => m4a(seed)));
    while (release.length < 2) await Bun.sleep(1);
    await Bun.sleep(10);
    expect(release).toHaveLength(2);
    await expect(service.transcribe(audio())).rejects.toMatchObject({ code: "transcription_busy", status: 429 });
    release[0]!();
    while (release.length < 3) await Bun.sleep(1);
    release[1]!();
    release[2]!();
    expect(await Promise.all(notes)).toEqual(["Done", "Done", "Done"]);
    const dictation = service.transcribe(audio());
    while (release.length < 4) await Bun.sleep(1);
    release[3]!();
    expect(await dictation).toEqual({ text: "Done" });
  });

  test("missing, unreadable, oversized and non-audio recordings never reach the provider", async () => {
    const config = await store();
    let called = 0;
    const service = new TranscriptionService(config, fakeFetch(() => { called++; return Response.json({ text: "bad" }); }));
    await expect(service.transcribeStored("d".repeat(64), async () => m4a())).rejects.toMatchObject({ code: "transcription_not_configured" });
    await config.save(settings);
    await expect(service.transcribeStored("d".repeat(64), async () => { throw new Error("ENOENT"); })).rejects.toMatchObject({ status: 404, code: "voice_note_missing" });
    await expect(service.transcribeStored("e".repeat(64), async () => new TextEncoder().encode("plain text, not a recording"))).rejects.toMatchObject({ status: 415 });
    await expect(service.transcribeStored("f".repeat(64), async () => new Uint8Array(MAX_VOICE_NOTE_BYTES + 1))).rejects.toMatchObject({ status: 413 });
    // A large stored file (say a video sent as a voice note) is refused before it is read.
    const root = await mkdtemp(join(tmpdir(), "openteam-voice-note-"));
    directories.push(root);
    const large = join(root, "large");
    await writeFile(large, m4a());
    await truncate(large, 200 * 1024 * 1024);
    await expect(service.transcribeStored("0".repeat(64), () => readStoredVoiceNote(large))).rejects.toMatchObject({ status: 413, code: "audio_too_large" });
    await expect(service.transcribeStored("1".repeat(64), () => readStoredVoiceNote(join(root, "gone")))).rejects.toMatchObject({ status: 404, code: "voice_note_missing" });
    expect(called).toBe(0);
  });

  test("prefetching waits for configuration, swallows failures and leaves the result for the message", async () => {
    const config = await store();
    const requests: string[] = [];
    let reply = () => Response.json({ text: "Prefetched" });
    const service = new TranscriptionService(config, fakeFetch((url) => { requests.push(url); return reply(); }));
    service.prefetchStored("1".repeat(64), async () => m4a());
    await Bun.sleep(20);
    expect(requests).toEqual([]);
    await config.save(settings);
    reply = () => new Response(null, { status: 500 });
    service.prefetchStored("2".repeat(64), async () => m4a());
    while (requests.length < 1) await Bun.sleep(1);
    await Bun.sleep(10);
    reply = () => Response.json({ text: "Prefetched" });
    expect(await service.transcribeStored("2".repeat(64), async () => m4a())).toBe("Prefetched");
    service.prefetchStored("3".repeat(64), async () => m4a());
    while (requests.length < 3) await Bun.sleep(1);
    expect(await service.transcribeStored("3".repeat(64), async () => m4a())).toBe("Prefetched");
    expect(requests).toHaveLength(3);
  });

  test("waiting for a provider slot counts against the time limit and gives the slot back", async () => {
    const config = await store();
    await config.save(settings);
    const release: Array<() => void> = [];
    // The provider ignores cancellation, so the first two notes hold both slots throughout.
    const service = new TranscriptionService(config, fakeFetch(() => new Promise((resolve) => {
      release.push(() => resolve(Response.json({ text: "Done" })));
    })), 150);
    const busy = [1, 2].map((seed) => service.transcribeStored(String(seed).repeat(64), async () => m4a(seed)).catch((error: unknown) => error));
    while (release.length < 2) await Bun.sleep(1);
    const queued = service.transcribeStored("3".repeat(64), async () => m4a(3));
    await expect(queued).rejects.toMatchObject({ status: 504, code: "transcription_timeout" });
    expect(release).toHaveLength(2);
    // The two running notes ran out of time too, and their slots are free again once they end.
    release[0]!();
    release[1]!();
    expect(await Promise.all(busy)).toMatchObject([{ status: 504 }, { status: 504 }]);
    const next = service.transcribeStored("4".repeat(64), async () => m4a(4));
    while (release.length < 3) await Bun.sleep(1);
    release[2]!();
    expect(await next).toBe("Done");
  });
});
