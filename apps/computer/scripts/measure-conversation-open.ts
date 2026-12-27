/**
 * Measures what opening a screenshot-heavy conversation costs, before and after the
 * screenshots a summary covers are dropped from it. Each measurement runs in its own
 * process so one does not inflate the next.
 *
 *   bun scripts/measure-conversation-open.ts [conversations=3] [screenshots=900] [bytesEach=211000]
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const megabytes = (bytes: number) => Math.round(bytes / (1024 * 1024));
const directoryBytes = (path: string): number =>
  readdirSync(path, { withFileTypes: true }).reduce(
    (total, entry) => total + (entry.isDirectory() ? directoryBytes(join(path, entry.name)) : statSync(join(path, entry.name)).size),
    0
  );

/** Writes one conversation the way an earlier version left it: every screenshot in the file and in its archives. */
async function generate(root: string, screenshots: number, bytesEach: number): Promise<{ id: string; path: string }> {
  const { BOT_IMAGE_TRIGGER, canonicalJson, sha256 } = await import("../src/compaction/messages");
  const id = crypto.randomUUID();
  const path = join(root, "sessions", `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  const archive = join(root, "archive", id);
  mkdirSync(join(archive, "blobs"), { recursive: true });
  mkdirSync(join(root, "sessions"), { recursive: true });
  const file = openSync(path, "w");
  let parentId: string | null = null;
  let messages: unknown[] = [];
  let count = 0;
  const append = (message: Record<string, unknown>): string => {
    const entryId = randomBytes(4).toString("hex");
    writeSync(file, `${JSON.stringify({ type: "message", id: entryId, parentId, timestamp: new Date().toISOString(), message })}\n`);
    parentId = entryId;
    messages.push(message);
    count += 1;
    return entryId;
  };
  writeSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: root })}\n`);
  const request = { role: "user", content: [{ type: "text", text: "Watch the page and report when it changes." }], timestamp: 1 };
  append(request);
  const records = [];
  for (let n = 1; n <= screenshots; n++) {
    append({
      role: "assistant", api: "openai-completions", provider: "openai", model: "fixture", stopReason: "toolUse", timestamp: n,
      content: [{ type: "toolCall", id: `shot-${n}`, name: "browser_screenshot", arguments: {} }],
      usage: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1010 },
    });
    const leafId = append({
      role: "toolResult", toolCallId: `shot-${n}`, toolName: "browser_screenshot", isError: false, timestamp: n,
      content: [{ type: "text", text: `Screenshot ${n}` }, { type: "image", data: randomBytes(bytesEach).toString("base64"), mimeType: "image/png" }],
    });
    if (n % BOT_IMAGE_TRIGGER !== 0) continue;
    const summary = `Summary ${records.length + 1}: the page has not changed yet.`;
    const blob = {
      version: 1, id: crypto.randomUUID(), sequence: records.length + 1, reason: "approaching_image_limit", summary,
      prefixDigest: sha256(`prefix-${n}`), summaryDigest: sha256(summary), piBaseMessageCount: count,
      piBoundary: { leafId, compactionEntryId: null }, userInfoMessage: null, lastUserMessage: request,
      preservedTailMessages: [], durableBlocks: [], summarizedMessages: messages, selfSummaryCount: records.length + 1,
      tokensBefore: 90_000, tokensAfter: 1_000, imageCount: BOT_IMAGE_TRIGGER, turnCount: 1, usage: null,
      startedAt: new Date(n).toISOString(), completedAt: new Date(n + 1).toISOString(),
    };
    const source = canonicalJson(blob);
    const summaryBlob = sha256(source);
    writeFileSync(join(archive, "blobs", `${summaryBlob}.json`), source);
    const { id: archiveId, sequence, reason, prefixDigest, summaryDigest, tokensBefore, tokensAfter, imageCount, turnCount, startedAt, completedAt } = blob;
    records.push({ id: archiveId, sequence, reason, prefixDigest, summaryDigest, summaryBlob, tokensBefore, tokensAfter, imageCount, turnCount, startedAt, completedAt });
    messages = [];
  }
  closeSync(file);
  writeFileSync(join(archive, "manifest.json"), canonicalJson({
    version: 1, epoch: records.length, selfSummaryCount: records.length, latestArchiveId: records.at(-1)?.id ?? null, archives: records,
  }));
  return { id, path };
}

const [mode, root, ...ids] = process.argv.slice(2);
if (mode === "open" || mode === "upgrade") {
  // Child process: one measurement, reported as a line of JSON.
  const sessions = join(root!, "sessions");
  const paths = ids.map((id) => join(sessions, readdirSync(sessions).find((name) => name.endsWith(`_${id}.jsonl`))!));
  // Loaded here so the opening measurement starts from the session library alone.
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const upgrade = mode === "upgrade"
    ? { ...(await import("../src/compaction/archive")), ...(await import("../src/runtime/session-images")) }
    : null;
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const started = performance.now();
  let messages = 0;
  if (!upgrade) {
    // What each turn does with the file.
    const open = paths.map((path) => SessionManager.open(path, sessions, root));
    messages = open.reduce((total, manager) => total + manager.buildSessionContext().messages.length, 0);
  } else {
    const { BotCompactionArchiveStore, dropSummarizedImagesFromFile } = upgrade;
    const store = new BotCompactionArchiveStore(join(root!, "archive"));
    for (const [index, id] of ids.entries()) {
      await store.redactStoredImages(id);
      const leafId = (await store.latest(id))?.piBoundary?.leafId;
      if (leafId) await dropSummarizedImagesFromFile(paths[index]!, leafId);
    }
  }
  const ms = Math.round(performance.now() - started);
  console.log(JSON.stringify({ before, after: process.memoryUsage().rss, peak: process.resourceUsage().maxRSS, ms, messages }));
  process.exit(0);
}

const conversations = Number(mode ?? 3);
const screenshots = Number(root ?? 900);
const bytesEach = Number(ids[0] ?? 211_000);
const work = mkdtempSync(join(tmpdir(), "openteam-conversation-open-"));
try {
  const generated: Array<{ id: string; path: string }> = [];
  for (let index = 0; index < conversations; index++) generated.push(await generate(work, screenshots, bytesEach));
  const measure = (child: "open" | "upgrade", count: number) => {
    const result = spawnSync("bun", [import.meta.path, child, work, ...generated.slice(0, count).map(({ id }) => id)], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { before: number; after: number; peak: number; ms: number; messages: number };
  };
  const sizes = () => ({
    file: megabytes(statSync(generated[0]!.path).size),
    withArchive: megabytes(statSync(generated[0]!.path).size + directoryBytes(join(work, "archive", generated[0]!.id))),
  });
  const report = (label: string) => {
    const size = sizes();
    console.log(`\n${label}: conversation file ${size.file} MB, with its archive ${size.withArchive} MB`);
    for (const count of [...new Set([1, conversations])]) {
      const opened = measure("open", count);
      console.log(`  open ${count}: process memory ${megabytes(opened.before)} -> ${megabytes(opened.after)} MB, ${opened.ms} ms, ${opened.messages} messages`);
    }
  };
  report("As stored before");
  const upgraded = measure("upgrade", conversations);
  // maxRSS is bytes on macOS and kilobytes on Linux.
  const peak = process.platform === "darwin" ? upgraded.peak : upgraded.peak * 1024;
  console.log(`\nOne-time upgrade of ${conversations}: process memory ${megabytes(upgraded.before)} MB, peak ${megabytes(peak)} MB, ${upgraded.ms} ms`);
  report("After");
} finally {
  rmSync(work, { recursive: true, force: true });
}
