import { ApiError } from "@openteam/contracts";
import type { LiveSettingsView } from "@openteam/contracts/transcription";
import { isLiveProvider, type LiveProvider } from "@openteam/live";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Which full-duplex voice Live calls run on, and the Gemini API key when it's Gemini (OpenAI calls use the Voice notes
 * OpenAI key). The key is encrypted at rest like the Voice notes key and never returned to clients.
 */
type Stored = { version: 1; provider: LiveProvider; encryptedGeminiKey: string | null };

const invalid = (message: string) => new ApiError(400, "invalid_live_settings", message);
const DEFAULTS: Stored = { version: 1, provider: "openai", encryptedGeminiKey: null };

export class LiveStore {
  private pendingWrite: Promise<unknown> = Promise.resolve();
  constructor(
    readonly path: string,
    private readonly secret: () => string | undefined = () => process.env.OPENTEAM_AUTH_SECRET
  ) {}

  private key(): Buffer {
    const secret = this.secret();
    if (!secret || secret.length < 32) throw invalid("Configure OPENTEAM_AUTH_SECRET before saving a Gemini API key.");
    return createHash("sha256").update(`openteam-live-v1:${secret}`).digest();
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  }

  private decrypt(value: string): string {
    try {
      const bytes = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key(), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw invalid("The saved Gemini key can't be decrypted. Save it again in Voice settings.");
    }
  }

  private async read(): Promise<Stored> {
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8"));
      if (
        raw.version !== 1 ||
        !isLiveProvider(raw.provider) ||
        (raw.encryptedGeminiKey !== null && typeof raw.encryptedGeminiKey !== "string")
      )
        throw invalid("Invalid saved Live settings.");
      return { version: 1, provider: raw.provider, encryptedGeminiKey: raw.encryptedGeminiKey };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULTS;
      if (error instanceof ApiError) throw error;
      throw invalid("The saved Live settings couldn't be read.");
    }
  }

  async view(openaiReady: boolean): Promise<LiveSettingsView> {
    const stored = await this.read();
    let geminiKeySuffix: string | null = null;
    if (stored.encryptedGeminiKey) {
      try {
        const key = this.decrypt(stored.encryptedGeminiKey);
        if (key.length > 4) geminiKeySuffix = key.slice(-4);
      } catch {}
    }
    return {
      provider: stored.provider,
      hasGeminiKey: Boolean(stored.encryptedGeminiKey),
      geminiKeySuffix,
      openaiReady,
    };
  }

  async provider(): Promise<LiveProvider> {
    return (await this.read().catch(() => DEFAULTS)).provider;
  }

  /** The Gemini key, or null when none is saved. */
  async geminiKey(): Promise<string | null> {
    const stored = await this.read();
    return stored.encryptedGeminiKey ? this.decrypt(stored.encryptedGeminiKey) : null;
  }

  save(input: unknown): Promise<void> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("Live settings are required.");
    const value = input as Record<string, unknown>;
    if (!isLiveProvider(value.provider)) throw invalid("Choose OpenAI or Gemini for Live calls.");
    const key = value.geminiApiKey;
    if (
      key !== undefined &&
      key !== null &&
      (typeof key !== "string" || key.length > 2000 || /[\x00-\x1f\x7f]/.test(key))
    )
      throw invalid("The Gemini API key is invalid.");
    const provider = value.provider;
    const operation = this.pendingWrite
      .catch(() => undefined)
      .then(async () => {
        const previous = await this.read().catch(() => DEFAULTS);
        // Blank or omitted keeps the saved key; null removes it.
        const encryptedGeminiKey =
          key === undefined || (typeof key === "string" && !key.trim())
            ? previous.encryptedGeminiKey
            : key === null
              ? null
              : this.encrypt(key.trim());
        if (provider === "gemini" && !encryptedGeminiKey) throw invalid("Add a Gemini API key to run Live calls on Gemini.");
        const document: Stored = { version: 1, provider, encryptedGeminiKey };
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(document, null, 2) + "\n", { mode: 0o600 });
          await rename(temporary, this.path);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => undefined);
          throw error;
        }
      });
    this.pendingWrite = operation;
    return operation;
  }
}
