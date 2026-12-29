/** Caller speech fixtures: synthesized with macOS `say`, normalized to 48 kHz mono PCM16 WAV, cached by content hash. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CACHE_DIR = join(import.meta.dir, "..", ".cache", "audio");

export type Speech = { text: string; voice?: string; rate?: number; gainDb?: number };

export const DEFAULT_VOICE = "Samantha";

function run(command: string[]) {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} failed: ${result.stderr.toString()}`);
}

/** Returns the path of a cached WAV for this utterance, synthesizing it on first use. */
export function synthesize({
  text,
  voice = DEFAULT_VOICE,
  rate = 180,
  gainDb = 0,
}: Speech): string {
  mkdirSync(CACHE_DIR, { recursive: true });
  const key = createHash("sha256")
    .update(
      JSON.stringify(gainDb ? { text, voice, rate, gainDb, v: 1 } : { text, voice, rate, v: 1 })
    )
    .digest("hex")
    .slice(0, 16);
  const wav = join(CACHE_DIR, `${key}.wav`);
  if (existsSync(wav)) return wav;
  const aiff = join(CACHE_DIR, `${key}.aiff`);
  run(["say", "-v", voice, "-r", String(rate), "-o", aiff, text]);
  run([
    "ffmpeg",
    "-v",
    "error",
    "-y",
    "-i",
    aiff,
    ...(gainDb ? ["-af", `volume=${gainDb}dB`] : []),
    "-ac",
    "1",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    wav,
  ]);
  return wav;
}

export function wavBase64(path: string): string {
  return readFileSync(path).toString("base64");
}

/** Duration in seconds of a 48 kHz mono PCM16 WAV produced by `synthesize`. */
export function wavSeconds(path: string): number {
  const bytes = readFileSync(path);
  const dataIndex = bytes.indexOf("data");
  const dataBytes = bytes.readUInt32LE(dataIndex + 4);
  return dataBytes / 2 / 48_000;
}
