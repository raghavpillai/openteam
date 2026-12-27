import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BotCompactionArchiveStore, BotCompactionCoordinator, type BotMessage, canonicalJson, closeBotPreservedTail, sha256 } from "../../src/bot-compaction";
import { BOT_IMAGE_TRIGGER, STORED_IMAGE_NOTE } from "../../src/compaction/messages";
import type { BotArchiveBlob, BotArchiveManifest } from "../../src/compaction/types";
import { prepareCompactionHistory } from "../../src/runtime/compaction-history";
import { dropSummarizedImagesFromFile } from "../../src/runtime/session-images";
import { existingContextSessionPath } from "../../src/runtime/session-path";
import { tempDirs } from "../temp";
import { answer, offlineComputerRuntime, offlineModel, openSession, piTurn, sseStep, toolCall } from "./pi-fixtures";
const tempDir = tempDirs();

const model = offlineModel("screenshot-fixture", { input: ["text", "image"] });
const SHOT_BYTES = 12_000;
const SHOT_BASE64 = Math.ceil(SHOT_BYTES / 3) * 4;

/** A distinct image per `n` that passes the model-boundary check without being decoded. */
const shot = (n: number): string => {
  const bytes = Buffer.alloc(SHOT_BYTES);
  for (let i = 30; i < SHOT_BYTES; i++) bytes[i] = (n * 131 + i * 7) & 255;
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(SHOT_BYTES - 8, 4);
  bytes.write("WEBPVP8X", 8, "ascii");
  bytes.writeUIntLE(1279, 24, 3);
  bytes.writeUIntLE(799, 27, 3);
  return bytes.toString("base64");
};
const image = (n: number) => ({ type: "image", data: shot(n), mimeType: "image/webp" });
const screenshotResult = (n: number): BotMessage => ({
  role: "toolResult", toolCallId: `shot-${n}`, toolName: "Screenshot", isError: false, timestamp: n,
  content: [{ type: "text", text: `Screenshot ${n}` }, image(n)],
});
const screenshotCall = (...ns: number[]) => ({
  ...answer(model, ""), stopReason: "toolUse" as const,
  content: ns.map((n) => ({ type: "toolCall" as const, id: `shot-${n}`, name: "Screenshot", arguments: {} })),
});
const imagesIn = (value: unknown): number => JSON.stringify(value).match(/"type":"image"/g)?.length ?? 0;
const storedEntries = (path: string): any[] =>
  readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try { return line ? [JSON.parse(line)] : []; } catch { return []; }
  });

/** One long turn of screenshots, then a second turn on the reopened conversation. */
async function screenshotTurns(shots: number, release: boolean) {
  const root = await tempDir("session-images-");
  const sessions = join(root, "sessions");
  const requests: Array<{ digest: string; images: number; note: boolean }> = [];
  let path = "";
  let largestFile = 0;
  let taken = 0;
  const runtime = await offlineComputerRuntime(model, root, async (_url, init) => {
    const body = await new Response(init.body).text();
    requests.push({
      digest: sha256(body),
      images: body.match(/data:image\/webp;base64,/g)?.length ?? 0,
      note: body.includes(STORED_IMAGE_NOTE),
    });
    if (path && existsSync(path)) largestFile = Math.max(largestFile, statSync(path).size);
    return taken < shots
      ? sseStep(model, [toolCall(0, `shot-${++taken}`, "Screenshot")])
      : sseStep(model, "Status: done\nThe page was checked.");
  });
  let summaries = 0;
  runtime.modelRuntime.completeSimple = async () => answer(model, `Summary ${++summaries}: keep checking the page.`);
  runtime.compactionArchive = new BotCompactionArchiveStore(join(root, "archive"));
  runtime.compaction = new BotCompactionCoordinator(runtime.compactionArchive, 0);
  // The comparison run keeps every screenshot, as the conversation file used to.
  if (!release) runtime.compaction.summarizedLeafId = async () => null;
  runtime.tools = {
    userForms: { beginTurn: async () => {}, endTurn: async () => {} },
    customTools: () => [{
      name: "Screenshot", label: "Screenshot", description: "Capture the page", parameters: { type: "object", properties: {} },
      execute: async (id: string) => ({ content: screenshotResult(Number(id.slice(5))).content, details: {} }),
    }],
    acknowledgeToolOutcomes: async () => {},
    cancelApprovals() {},
  };
  const contextSessionId = "7b1f6a52-93c4-4d1e-8a35-0c5d2e9f4b61";
  const sessionsOpened: any[] = [];
  const turn = async (manager: SessionManager, prompt: string) => {
    const active: any = piTurn(model, root, { contextSessionId });
    const session = await openSession(runtime, active, manager);
    // Pi resizes each tool image in a worker thread of its own. These need no resizing, and
    // hundreds of short-lived workers in one process crash this Bun every few runs.
    session.settingsManager.setImageAutoResize(false);
    sessionsOpened.push(session);
    path = session.sessionFile;
    runtime.activeByRun.set(active.runId, active);
    await runtime.execute(active, prompt, []);
    return session;
  };
  const first = SessionManager.create(root, sessions, { id: contextSessionId });
  const session = await turn(first, "Check the page until it settles.");
  const heldAfterFirstTurn = { entries: imagesIn(first.getEntries()), agent: imagesIn(session.messages) };
  const fileAfterFirstTurn = statSync(path).size;
  const entriesAfterFirstTurn = storedEntries(path);
  await turn(SessionManager.open(path, sessions, root), "Anything else to report?");
  for (const opened of sessionsOpened) opened.dispose();
  return {
    requests, summaries, largestFile, fileAfterFirstTurn, entriesAfterFirstTurn, heldAfterFirstTurn,
    archiveBytes: await runtime.compactionArchive.bytes(contextSessionId),
  };
}

test("hundreds of screenshots leave a small conversation file, and the model is sent exactly what it was before", async () => {
  const shots = 200;
  const released = await screenshotTurns(shots, true);
  const kept = await screenshotTurns(shots, false);

  // Both runs summarized twice, and every request of both turns is byte-identical.
  expect(released.summaries).toBe(2);
  expect(released.requests).toHaveLength(shots + 2);
  expect(released.requests.map((request) => request.digest)).toEqual(kept.requests.map((request) => request.digest));
  expect(released.requests.some((request) => request.note)).toBe(false);
  expect(Math.max(...released.requests.map((request) => request.images))).toBe(BOT_IMAGE_TRIGGER - 1);

  // Without the release the file holds every screenshot ever taken.
  expect(kept.fileAfterFirstTurn).toBeGreaterThan(shots * SHOT_BASE64);
  // With it, never more than the screenshots since the last summary, plus the text.
  const bound = (BOT_IMAGE_TRIGGER + 1) * SHOT_BASE64 + 300_000;
  expect(released.largestFile).toBeLessThan(bound);
  expect(released.fileAfterFirstTurn).toBeLessThan((shots - 2 * BOT_IMAGE_TRIGGER + 1) * SHOT_BASE64 + 300_000);
  expect(released.archiveBytes).toBeLessThan(300_000);
  // The open session lets go of them too, not only the file.
  expect(released.heldAfterFirstTurn.entries).toBe(shots - 2 * BOT_IMAGE_TRIGGER);
  expect(released.heldAfterFirstTurn.agent).toBeLessThanOrEqual(shots - 2 * BOT_IMAGE_TRIGGER);
  expect(kept.heldAfterFirstTurn.entries).toBe(shots);

  // The stored conversation has every entry, in order; only summarized screenshots became notes.
  const before = kept.entriesAfterFirstTurn;
  const after = released.entriesAfterFirstTurn;
  expect(after.map((entry) => [entry.type, entry.message?.role, entry.message?.toolCallId])).toEqual(
    before.map((entry) => [entry.type, entry.message?.role, entry.message?.toolCallId])
  );
  const results = after.filter((entry) => entry.message?.role === "toolResult");
  expect(results).toHaveLength(shots);
  results.forEach((entry, index) => {
    const summarized = index < 2 * BOT_IMAGE_TRIGGER;
    expect(entry.message.content).toEqual(summarized
      ? [{ type: "text", text: `Screenshot ${index + 1}` }, { type: "text", text: STORED_IMAGE_NOTE }]
      : screenshotResult(index + 1).content);
  });
}, 120_000);

/** A conversation as an earlier version stored it: every screenshot in the file and again in its archives. */
async function storedBeforeUpgrade() {
  const root = await tempDir("session-images-upgrade-");
  const sessions = join(root, "sessions");
  const id = crypto.randomUUID();
  const manager = SessionManager.create(root, sessions, { id });
  const attachment = { type: "image" as const, data: shot(9001), mimeType: "image/webp" };
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "Compare the page with this picture" }, attachment], timestamp: 1 });
  manager.appendCustomMessageEntry("openteam-ambient", [{ type: "text", text: "A teammate shared a picture" }, image(9002)] as never, false);
  const boundaries: Array<{ leafId: string; count: number }> = [];
  for (let n = 1; n <= 150; n++) {
    // 119 and 120 were asked for together; the first summary was captured between their results.
    if (n !== 120) manager.appendMessage(n === 119 ? screenshotCall(119, 120) : screenshotCall(n));
    const leafId = manager.appendMessage(screenshotResult(n) as never);
    if (n === 60 || n === 120) boundaries.push({ leafId, count: manager.buildSessionContext().messages.length });
  }
  const path = manager.getSessionFile()!;
  const all = manager.buildSessionContext().messages as BotMessage[];
  const directory = join(root, "archive", id);
  await mkdir(join(directory, "blobs"), { recursive: true });
  const records = [];
  for (const [index, boundary] of boundaries.entries()) {
    const summary = `Summary ${index + 1}: the page is still loading.`;
    const captured = index === 0 ? 0 : boundaries[0]!.count;
    // The second archive summarized through screenshot 119 and preserved the result of 120.
    const summarized = all.slice(captured, boundary.count - index);
    const blob: BotArchiveBlob = {
      version: 1, id: crypto.randomUUID(), sequence: index + 1, reason: "approaching_image_limit", summary,
      prefixDigest: sha256(`prefix-${index}`), summaryDigest: sha256(summary), piBaseMessageCount: boundary.count,
      piBoundary: { leafId: boundary.leafId, compactionEntryId: null }, userInfoMessage: null,
      lastUserMessage: all[0]!, preservedTailMessages: all.slice(boundary.count - index, boundary.count),
      durableBlocks: [], summarizedMessages: summarized, selfSummaryCount: index + 1, tokensBefore: 90_000, tokensAfter: 1_000,
      imageCount: imagesIn(summarized), turnCount: 1, usage: null,
      startedAt: new Date(1_000 + index).toISOString(), completedAt: new Date(2_000 + index).toISOString(),
    };
    const source = canonicalJson(blob);
    await writeFile(join(directory, "blobs", `${sha256(source)}.json`), source);
    const { id: archiveId, sequence, reason, prefixDigest, summaryDigest, tokensBefore, tokensAfter, imageCount, turnCount, startedAt, completedAt } = blob;
    records.push({ id: archiveId, sequence, reason, prefixDigest, summaryDigest, summaryBlob: sha256(source), tokensBefore, tokensAfter, imageCount, turnCount, startedAt, completedAt });
  }
  const manifest: BotArchiveManifest = { version: 1, epoch: 2, selfSummaryCount: 2, latestArchiveId: records[1]!.id, archives: records };
  await writeFile(join(directory, "manifest.json"), canonicalJson(manifest));
  const store = new BotCompactionArchiveStore(join(root, "archive"));
  return { root, sessions, id, path, store, attachment, leafId: boundaries[1]!.leafId, open: () => SessionManager.open(path, sessions, root) };
}

/** A runtime that serves one turn of `run()` from a scripted model. */
async function turnRuntime(f: Awaited<ReturnType<typeof storedBeforeUpgrade>>, requests: string[]) {
  const runtime = await offlineComputerRuntime(model, f.root, async (_url, init) => {
    requests.push(await new Response(init.body).text());
    return sseStep(model, "Status: done\nNothing changed.");
  });
  runtime.start = async () => {};
  runtime.diskPressure = runtime.installNotice = runtime.processNotice = { claim: async () => null };
  runtime.sessionsDir = f.sessions;
  runtime.contextSessionsDir = join(f.root, "archive");
  runtime.compactionArchive = f.store;
  runtime.compaction = new BotCompactionCoordinator(f.store, 0);
  runtime.tools = {
    customTools: () => [], contextCatalog: () => [], recoverFormOutcomes: async () => {}, messagesAvailable: async () => false,
    acknowledgeToolOutcomes: async () => {}, cancelApprovals() {}, userForms: { beginTurn: async () => {}, endTurn: async () => {} },
  };
  return runtime;
}

test("an oversized conversation from an earlier version shrinks before its next turn opens it", async () => {
  const f = await storedBeforeUpgrade();
  const entriesBefore = storedEntries(f.path);
  const sizeBefore = statSync(f.path).size;
  const archiveBefore = await f.store.bytes(f.id);
  expect(sizeBefore).toBeGreaterThan(150 * SHOT_BASE64);
  expect(archiveBefore).toBeGreaterThan(120 * SHOT_BASE64);
  // What the next request is built from, as the earlier version would have built it.
  const contextBefore = await f.store.contextMessages(f.id, f.open().buildSessionContext().messages as BotMessage[]);
  expect(imagesIn(contextBefore)).toBe(1 + 2 + 30);

  const requests: string[] = [];
  const runtime = await turnRuntime(f, requests);
  let sizeAtOpen = -1;
  const createSession = runtime.createSession.bind(runtime);
  runtime.createSession = async (...args: any[]) => {
    sizeAtOpen = statSync(f.path).size;
    return createSession(...args);
  };
  const events = await runtime.run({
    runId: crypto.randomUUID(), botId: "main", contextSessionId: f.id, conversationId: crypto.randomUUID(), channelId: null,
    deliveryId: null, clientMessageId: crypto.randomUUID(), sessionPath: f.path, cwd: f.root, model: `${model.provider}/${model.id}`,
    reasoning: "off", content: "Is it done?", instructions: "System fixture", runtimeProfile: "subagent", subagentType: "executor", requestSource: "agent",
  });
  let status = "";
  for await (const event of events) if (event.type === "turn.completed") status = event.status;
  expect(status).toBe("completed");

  // Only the 30 screenshots after the last summary, the attachments and the text remain.
  const bound = 33 * SHOT_BASE64 + 300_000;
  expect(sizeAtOpen).toBeLessThan(bound);
  expect(sizeAtOpen).toBeLessThan(sizeBefore / 3);
  expect(await f.store.bytes(f.id)).toBeLessThan(5 * SHOT_BASE64 + 100_000);

  // The request carries the same images, in the same order, as before the upgrade.
  const sent = (value: string) => [...value.matchAll(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/g)].map((match) => match[1]!);
  const expected = [...JSON.stringify(contextBefore).matchAll(/"data":"([A-Za-z0-9+/=]+)"/g)].map((match) => match[1]!);
  expect(requests).toHaveLength(1);
  expect(sent(requests[0]!)).toEqual(expected);
  expect(requests[0]).not.toContain(STORED_IMAGE_NOTE);

  // Every stored entry is still there. Only summarized tool screenshots changed.
  const entriesAfter = storedEntries(f.path).slice(0, entriesBefore.length);
  const boundary = entriesBefore.findIndex((entry) => entry.id === f.leafId);
  expect(entriesAfter).toEqual(entriesBefore.map((entry, index) =>
    index <= boundary && entry.message?.role === "toolResult"
      ? { ...entry, message: { ...entry.message, content: [entry.message.content[0], { type: "text", text: STORED_IMAGE_NOTE }] } }
      : entry));
  expect(entriesAfter[1].message.content[1]).toEqual(f.attachment);
  expect(imagesIn(entriesAfter[2])).toBe(1);
}, 60_000);

test("upgrading stored archives leaves the next request's context unchanged and survives a crash at any step", async () => {
  const f = await storedBeforeUpgrade();
  const directory = join(f.root, "archive", f.id);
  const piMessages = f.open().buildSessionContext().messages as BotMessage[];
  const contextBefore = await f.store.contextMessages(f.id, piMessages);
  const manifestBefore = await readFile(join(directory, "manifest.json"), "utf8");
  const blobsBefore = readdirSync(join(directory, "blobs"));
  const oldBlobs = new Map(blobsBefore.map((name) => [name, readFileSync(join(directory, "blobs", name))]));

  expect(await f.store.redactStoredImages(f.id)).toBeGreaterThan(100 * SHOT_BASE64);
  const manifest = await f.store.manifest(f.id);
  expect(manifest.imagesRedacted).toBe(true);
  expect(manifest.archives.map((record) => record.id)).toEqual(JSON.parse(manifestBefore).archives.map((record: any) => record.id));
  const blobsAfter = readdirSync(join(directory, "blobs"));
  expect(blobsAfter.sort()).toEqual(manifest.archives.map((record) => `${record.summaryBlob}.json`).sort());
  expect(blobsAfter.some((name) => blobsBefore.includes(name))).toBe(false);
  // 119's screenshot stays: the preserved result of 120 brings its whole exchange back.
  const latest = await f.store.latest(f.id);
  expect(imagesIn(latest?.summarizedMessages)).toBe(1);
  expect(latest?.summarizedMessages?.filter((message) => JSON.stringify(message).includes(STORED_IMAGE_NOTE))).toHaveLength(58);
  expect(await f.store.contextMessages(f.id, piMessages)).toEqual(contextBefore);
  expect(await f.store.redactStoredImages(f.id)).toBe(0);

  // Crash after the new blobs were written, before the manifest named them.
  for (const [name, bytes] of oldBlobs) writeFileSync(join(directory, "blobs", name), bytes);
  writeFileSync(join(directory, "manifest.json"), manifestBefore);
  expect(await f.store.contextMessages(f.id, piMessages)).toEqual(contextBefore);
  expect(await f.store.redactStoredImages(f.id)).toBeGreaterThan(0);
  expect(await f.store.contextMessages(f.id, piMessages)).toEqual(contextBefore);

  // Crash after the manifest was switched, before the old blobs were removed.
  for (const [name, bytes] of oldBlobs) writeFileSync(join(directory, "blobs", name), bytes);
  expect(await f.store.contextMessages(f.id, piMessages)).toEqual(contextBefore);
  expect(await f.store.collectOrphans(f.id)).toBeGreaterThan(100 * SHOT_BASE64);
  expect(await f.store.contextMessages(f.id, piMessages)).toEqual(contextBefore);
});

test("a new archive stores summarized tool results without their screenshots, except those it sends again", async () => {
  const root = await tempDir("session-images-archive-");
  const store = new BotCompactionArchiveStore(root);
  const id = crypto.randomUUID();
  const attached: BotMessage = { role: "user", content: [{ type: "text", text: "Look at this" }, image(9001)], timestamp: 1 };
  const summarized: BotMessage[] = [attached];
  for (let n = 1; n <= 40; n++) summarized.push(n === 40 ? screenshotCall(40, 41) : screenshotCall(n), screenshotResult(n));
  const tail = [screenshotResult(41)];
  const archive = {
    id: crypto.randomUUID(), reason: "approaching_image_limit" as const, summary: "Still loading", prefixDigest: sha256("prefix"),
    userInfoMessage: null, lastUserMessage: attached, preservedTailMessages: tail, summarizedMessages: summarized,
    tokensBefore: 1, tokensAfter: 1, imageCount: 42, turnCount: 1, usage: null,
    startedAt: new Date(1).toISOString(), completedAt: new Date(2).toISOString(),
  };
  // A staged summary is written the same way as an adopted one.
  await store.stage(id, archive);
  expect(statSync(join(root, id, "compaction.intent.json")).size).toBeLessThan(5 * SHOT_BASE64 + 50_000);
  const blob = await store.commitStaged(id, archive.id, summarized.length + 1);
  expect(statSync(join(root, id, "blobs", `${(await store.manifest(id)).archives[0]!.summaryBlob}.json`)).size).toBeLessThan(5 * SHOT_BASE64 + 50_000);
  expect((await store.manifest(id)).imagesRedacted).toBe(true);
  // The user's attachment and the exchange the tail reopens keep their images.
  expect(blob.summarizedMessages?.[0]).toEqual(attached);
  expect(imagesIn(blob.summarizedMessages)).toBe(2);
  expect(await store.contextMessages(id, new Array(summarized.length + 1).fill(attached))).toEqual([
    attached,
    expect.objectContaining({ role: "user", providerOptions: { cursor: { isSummary: true } } }),
    ...closeBotPreservedTail(summarized.length, [...summarized, ...tail]),
  ]);
  // Input given to the store is not modified.
  expect(imagesIn(summarized)).toBe(41);
});

test("the rewrite keeps entries appended while it runs, unreadable lines, and the file when the boundary is unknown", async () => {
  const f = await storedBeforeUpgrade();
  const manager = f.open();
  const original = readFileSync(f.path);
  expect(await dropSummarizedImagesFromFile(f.path, "no-such-entry")).toBeNull();
  expect(await dropSummarizedImagesFromFile(join(f.sessions, "missing.jsonl"), f.leafId)).toBeNull();
  expect(readFileSync(f.path).equals(original)).toBe(true);

  // A line cut short by a crash, and a temporary file a dead rewrite left behind.
  const lines = original.toString("utf8").split("\n");
  lines.splice(40, 0, '{"type":"message","id":"torn","message":{"role":"toolResult","content":[{"type":"image"');
  writeFileSync(f.path, lines.join("\n"));
  const leftover = `${f.path}.999.dead.tmp`;
  writeFileSync(leftover, "partial");
  expect(await existingContextSessionPath(f.sessions, f.id)).toBe(f.path);

  let appendedDuringRewrite = 0;
  let running = true;
  const appended: string[] = [];
  const append = () => {
    if (!running) return;
    appendedDuringRewrite += 1;
    appended.push(manager.appendMessage({ role: "user", content: `appended ${appended.length}`, timestamp: 5 }));
    setImmediate(append);
  };
  setImmediate(append);
  const sizes = await dropSummarizedImagesFromFile(f.path, f.leafId).finally(() => { running = false; });
  appended.push(manager.appendMessage({ role: "user", content: "appended after", timestamp: 6 }));

  expect(appendedDuringRewrite).toBeGreaterThan(0);
  expect(sizes!.after).toBeLessThan(sizes!.before / 2);
  expect(imagesIn(storedEntries(f.path))).toBe(2 + 30);
  expect(existsSync(leftover)).toBe(false);
  expect(readdirSync(f.sessions)).toHaveLength(1);
  const text = readFileSync(f.path, "utf8");
  expect(text).toContain('\n{"type":"message","id":"torn","message":{"role":"toolResult","content":[{"type":"image"\n');
  const reopened = f.open();
  expect(reopened.getEntries().map((entry) => entry.id)).toEqual(manager.getEntries().map((entry) => entry.id));
  expect(reopened.getEntries().slice(-appended.length).map((entry) => entry.id)).toEqual(appended);
  // Nothing left to do: the file is not touched again.
  const inode = statSync(f.path).ino;
  expect(await dropSummarizedImagesFromFile(f.path, f.leafId)).toBeNull();
  expect(statSync(f.path).ino).toBe(inode);

  // The archive still lines up with the rewritten file.
  await f.store.redactStoredImages(f.id);
  const history = await prepareCompactionHistory(new BotCompactionCoordinator(f.store, 0), f.store, reopened, f.id);
  expect(history.archiveLeafId).toBe(f.leafId);
  expect(imagesIn(await f.store.contextMessages(f.id, history.read()))).toBe(1 + 2 + 30);
});
