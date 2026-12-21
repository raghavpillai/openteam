import { expect, mock, test } from "bun:test";

// XMLHttpRequest upload: auth, progress and the transport's error mapping.
let expired: Array<string | null> = [];
mock.module("../../src/renderer/client/auth", () => ({
  getAuthToken: () => "token-1",
  expireAuthToken: (token: string | null) => expired.push(token),
}));
mock.module("../../src/renderer/client/http", () => ({ API_BASE: "https://server.invalid" }));
mock.module("../../src/renderer/lib/performance", () => ({ recordPerformance() {} }));

class FakeRequest {
  static last: FakeRequest;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown;
  status = 0;
  responseText = "";
  aborted = false;
  upload: { onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeRequest.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.onload?.();
  }
}
Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: FakeRequest });
const { uploadAssetWithProgress } = await import("../../src/renderer/lib/asset-upload");
const file = new Blob([new Uint8Array(10)], { type: "image/png" });

test("posts the file with auth and a URI-encoded name, reporting progress", async () => {
  const progress: number[] = [];
  const result = uploadAssetWithProgress(file, "Été.png", "image/png", {
    onProgress: (sent) => progress.push(sent),
  });
  const request = FakeRequest.last;
  expect(request.method).toBe("POST");
  expect(request.url).toBe("https://server.invalid/api/v0/assets");
  expect(request.headers["authorization"]).toBe("Bearer token-1");
  expect(request.headers["x-file-name"]).toBe(encodeURIComponent("Été.png"));
  expect(request.headers["content-type"]).toBe("image/png");
  expect(request.body).toBe(file);
  request.upload.onprogress?.({ loaded: 4, total: 10, lengthComputable: true });
  request.respond(201, { assetId: "a".repeat(64), fileName: "Été.png" });
  expect((await result).assetId).toBe("a".repeat(64));
  expect(progress).toEqual([4, 10]);
});

test("a voice note's recording asks the server to start transcribing on arrival", async () => {
  const audio = new Blob([new Uint8Array(10)], { type: "audio/webm" });
  const plain = uploadAssetWithProgress(audio, "clip.weba", "audio/webm");
  expect(FakeRequest.last.headers["x-openteam-voice-note"]).toBeUndefined();
  FakeRequest.last.respond(201, { assetId: "b".repeat(64) });
  await plain;
  const voice = uploadAssetWithProgress(audio, "voice-note.weba", "audio/webm", { voiceNote: true });
  expect(FakeRequest.last.headers["x-openteam-voice-note"]).toBe("1");
  FakeRequest.last.respond(201, { assetId: "c".repeat(64) });
  expect((await voice).assetId).toBe("c".repeat(64));
});

test("maps network loss, server errors and expired sessions like the JSON transport", async () => {
  const lost = uploadAssetWithProgress(file, "a.png", "image/png");
  FakeRequest.last.onerror?.();
  await expect(lost).rejects.toMatchObject({ code: "offline", status: 0 });

  const tooLarge = uploadAssetWithProgress(file, "a.png", "image/png");
  FakeRequest.last.respond(413, { error: { code: "asset_too_large", message: "Too large" } });
  await expect(tooLarge).rejects.toMatchObject({ code: "asset_too_large", status: 413, message: "Too large" });

  expired = [];
  const signedOut = uploadAssetWithProgress(file, "a.png", "image/png");
  FakeRequest.last.respond(401, "not json");
  await expect(signedOut).rejects.toMatchObject({ status: 401 });
  expect(expired).toEqual(["token-1"]);
});

test("aborts the request when the caller cancels", async () => {
  const controller = new AbortController();
  const result = uploadAssetWithProgress(file, "a.png", "image/png", { signal: controller.signal });
  const request = FakeRequest.last;
  controller.abort(new Error("removed"));
  expect(request.aborted).toBe(true);
  await expect(result).rejects.toThrow("removed");
});
