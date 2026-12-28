import { expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveStore } from "../src/live/store";

const secret = () => "x".repeat(40);
const store = async () => new LiveStore(join(await mkdtemp(join(tmpdir(), "live-store-")), "live.json"), secret);

test("Live calls default to OpenAI with no Gemini key", async () => {
  const live = await store();
  expect(await live.provider()).toBe("openai");
  expect(await live.geminiKey()).toBeNull();
  expect(await live.view(true)).toEqual({ provider: "openai", hasGeminiKey: false, geminiKeySuffix: null, openaiReady: true });
});

test("Gemini needs a key; the key is encrypted at rest and only its last four characters are shown", async () => {
  const live = await store();
  await expect(live.save({ provider: "gemini" })).rejects.toMatchObject({ code: "invalid_live_settings" });
  await live.save({ provider: "gemini", geminiApiKey: "AIzaSecretKey1234" });
  expect(await live.provider()).toBe("gemini");
  expect(await live.geminiKey()).toBe("AIzaSecretKey1234");
  expect((await live.view(false)).geminiKeySuffix).toBe("1234");
  expect(await readFile(live.path, "utf8")).not.toContain("AIzaSecretKey1234");
  // Switching back keeps the key; blank keeps it too; null removes it.
  await live.save({ provider: "openai", geminiApiKey: "" });
  expect(await live.geminiKey()).toBe("AIzaSecretKey1234");
  await live.save({ provider: "openai", geminiApiKey: null });
  expect(await live.geminiKey()).toBeNull();
});

test("unknown providers and malformed keys are refused", async () => {
  const live = await store();
  expect(() => live.save({ provider: "nova" })).toThrow();
  expect(() => live.save({ provider: "openai", geminiApiKey: "a\nb" })).toThrow();
});
