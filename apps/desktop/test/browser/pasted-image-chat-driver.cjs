const { ipcMain, protocol } = require("electron");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readdir, writeFile } = require("node:fs/promises");
const http = require("node:http");
const { join } = require("node:path");

/**
 * The server's resumable upload routes (see ASSET_UPLOAD_ID in contracts) on a slow link that
 * drops: every upload loses its connection twice, part-way through a request, and the server
 * keeps what had arrived. While `hold` is set an upload stops short of the end.
 */
async function flakyUploadServer({ bytesPerSecond = 400 * 1024, dropAt = [0.2, 0.6], holdAt = 0.8 } = {}) {
  const uploads = new Map();
  const state = { log: [], hold: false, url: "" };
  let held = () => {};
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "*",
      // One request per connection: Chromium quietly sends a request again when a connection
      // it was reusing is reset, and the app would never see the drop.
      connection: "close",
    };
    const reply = (status, body) => {
      response.writeHead(status, { ...cors, "content-type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (request.method === "OPTIONS") return reply(204);
    const id = /^\/api\/v0\/asset-uploads\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
    if (!id) return reply(404, { error: { code: "not_found", message: "Not found" } });
    const entry = { method: request.method, id, offset: Number(url.searchParams.get("offset")), outcome: "" };
    state.log.push(entry);
    const settle = (status, body) => {
      entry.outcome = String(status);
      reply(status, body);
    };
    if (request.method === "DELETE") {
      uploads.delete(id);
      return settle(204);
    }
    const length = Number(url.searchParams.get("length"));
    if (request.method === "GET") {
      const upload = uploads.get(id);
      return settle(200, upload?.asset ? { offset: upload.bytes, asset: upload.asset } : { offset: upload?.bytes ?? 0 });
    }
    let upload = uploads.get(id);
    if (!upload) uploads.set(id, (upload = { parts: [], bytes: 0, asset: null, drops: dropAt.map((at) => Math.floor(at * length)) }));
    if (upload.asset) return settle(201, { offset: upload.bytes, asset: upload.asset });
    if (entry.offset > upload.bytes) {
      return settle(409, { error: { code: "upload_offset_mismatch", message: "Continue this upload from its offset" }, offset: upload.bytes });
    }
    // Bytes it already holds are read and skipped.
    let skip = upload.bytes - entry.offset;
    const keep = (chunk) => {
      upload.parts.push(chunk);
      upload.bytes += chunk.length;
    };
    request.on("data", (chunk) => {
      if (entry.outcome) return;
      const fresh = chunk.subarray(Math.min(skip, chunk.length));
      skip -= chunk.length - fresh.length;
      const drop = upload.drops[0];
      if (drop !== undefined && upload.bytes + fresh.length > drop) {
        keep(fresh.subarray(0, drop - upload.bytes));
        upload.drops.shift();
        entry.outcome = "dropped";
        request.socket.destroy();
        return;
      }
      keep(fresh);
      request.pause();
      if (state.hold && upload.bytes >= holdAt * length) held = () => request.resume();
      else setTimeout(() => request.resume(), (chunk.length / bytesPerSecond) * 1000);
    });
    request.on("close", () => {
      if (!entry.outcome) entry.outcome = "abandoned";
    });
    request.on("end", () => {
      if (entry.outcome) return;
      if (upload.bytes < length) return settle(200, { offset: upload.bytes });
      const sha256 = createHash("sha256").update(Buffer.concat(upload.parts)).digest("hex");
      if (upload.bytes > length || sha256 !== (url.searchParams.get("sha256") ?? sha256)) {
        uploads.delete(id);
        return settle(422, { error: { code: "upload_corrupt", message: "The uploaded file did not match what was sent." } });
      }
      upload.asset = {
        assetId: sha256,
        fileName: decodeURIComponent(request.headers["x-file-name"] ?? "upload"),
        mimeType: request.headers["content-type"],
        kind: "image",
        byteSize: upload.bytes,
        width: 920,
        height: 500,
      };
      upload.parts = [];
      settle(201, { offset: upload.bytes, asset: upload.asset });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  return Object.assign(state, {
    stored: (id) => uploads.get(id)?.asset ?? null,
    release() {
      state.hold = false;
      held();
      held = () => {};
    },
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  });
}

module.exports = async (fixture) => {
  const { directory, open, load, js, until, check, pause } = fixture;
  const { stageDeliveryFile, readDeliveryFile, discardDeliveryFiles } = require(
    join(directory, "staging.cjs")
  );
  const { DurableSendJournalStore } = require(join(directory, "journal.cjs"));
  const journal = new DurableSendJournalStore(join(directory, "journal"));
  const stageDirectory = join(directory, "staged-files");
  let stagePreviewMissing = false;
  ipcMain.handle("openteam:files:stage-delivery", (_, request) =>
    stageDeliveryFile(stageDirectory, request)
  );
  ipcMain.handle("openteam:files:read-delivery-stage", (_, id) =>
    readDeliveryFile(stageDirectory, id)
  );
  ipcMain.handle("openteam:files:discard-delivery-stages", (_, ids) =>
    discardDeliveryFiles(stageDirectory, ids)
  );
  ipcMain.handle("openteam:delivery-journal:read", (_, scope) => journal.read(scope));
  ipcMain.handle("openteam:delivery-journal:write", (_, { scope, journal: value }) =>
    journal.write(scope, value)
  );
  ipcMain.handle("openteam:shortcuts:get", () => ({ bindings: {} }));
  protocol.handle("openteam-staged", async (request) => {
    try {
      if (stagePreviewMissing) return new Response(null, { status: 404 });
      const url = new URL(request.url);
      const bytes = await readDeliveryFile(stageDirectory, url.pathname.slice(1));
      return new Response(bytes, {
        headers: { "content-type": url.searchParams.get("mime"), "cache-control": "no-store" },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  const win = open({ width: 610, height: 470, preload: join(directory, "preload.cjs") });
  await load();
  const images = `[...document.querySelectorAll('[data-image-tile] img')]`;
  const loaded = (scheme, count) =>
    `${images}.filter(img => img.currentSrc.startsWith(${JSON.stringify(scheme)}) && img.complete && img.naturalWidth > 0).length === ${count}`;
  const unavailable = `document.querySelectorAll('[aria-label^="Image unavailable:"]')`;
  const afterPaint = () =>
    js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const stageCount = async () => (await readdir(stageDirectory)).length;
  const reports = [];
  const evidenceDirectory = process.env.OPENTEAM_PASTE_EVIDENCE;
  const baseline = process.env.OPENTEAM_PASTE_BASELINE === "1";

  async function send(options) {
    const {
      count,
      mime,
      offline,
      fallback,
      unavailable: missingUpload,
      missingStage,
      caption,
      thread,
    } = options;
    stagePreviewMissing = Boolean(missingStage);
    await js(`void window.fixture.begin(${JSON.stringify(options)})`);
    await until(
      "document.querySelector('[data-paste-scenario]')?.dataset.pasteScenario === window.fixture.scenarioId && !!document.querySelector('[data-prompt-editor] [contenteditable=true]')",
      "Composer did not mount"
    );
    if (thread) {
      await until(
        "!!document.querySelector('[data-thread-summary-id]')",
        "Thread opener did not render"
      );
      await js("document.querySelector('[data-thread-summary-id]').click()");
      await until(
        "!!document.querySelector('[data-thread-tray] [contenteditable=true]')",
        "Thread composer did not open"
      );
    }
    await js("window.fixture.paste()");
    await until(
      `document.querySelectorAll('[data-prompt-surface] img[src^="blob:"]').length === ${count} && [...document.querySelectorAll('[data-prompt-surface] img[src^="blob:"]')].every(img => img.complete && img.naturalWidth)`,
      "Pasted preview did not render in the composer"
    );
    assert.equal(await stageCount(), count);
    await js("window.fixture.send()");
    if (missingStage)
      await until(
        `${unavailable}.length === ${count}`,
        "Missing staged previews never reported an error"
      );
    else
      await until(
        loaded("openteam-staged:", count),
        "Staged preview did not render in the transcript"
      );
    await afterPaint();

    if (offline) {
      await check(
        "window.fixture.state.uploads === 0 && window.fixture.state.sends === 0",
        "Offline paste tried to upload or send"
      );
      assert.equal(await stageCount(), count);
      await check(
        "document.querySelector('[data-sent-while-offline]')?.textContent.startsWith('Sent while offline · ')",
        "The offline message did not say when it was written"
      );
      await check(
        "!document.querySelector('[data-send-progress]')",
        "An offline message showed sending progress"
      );
      await js("window.fixture.reconnect()");
    }
    await until("window.fixture.state.uploads > 0", "Staged images did not start uploading");
    if (offline) {
      // The upload is held open, so the send outlasts the reveal delay.
      await until(
          `(() => { const bar = document.querySelector('[data-send-progress][role="progressbar"]');
            return bar?.getAttribute("aria-valuenow") === "0" && bar.getAttribute("aria-label") === "Sending…"; })()`,
        "Upload progress never appeared on the sending message",
        6_000
      );
    }
    await js("window.fixture.releaseUpload()");
    try {
      await until(
        "window.fixture.state.derivative + window.fixture.state.original > 0",
        "Uploaded preview was never requested"
      );
    } catch (error) {
      const details = await js(
        `({state: window.fixture.state, tiles: document.querySelectorAll('[data-image-tile]').length})`
      );
      throw new Error(`${error.message}: ${JSON.stringify(details)}`);
    }
    const sentRows = thread
      ? '[data-thread-message-id$="-accepted"]'
      : '[data-role="user"][data-message-id]';
    await until(
      `document.querySelectorAll(${JSON.stringify(sentRows)}).length === 1 && window.fixture.state.sends === 1`,
      "The send did not settle to one row"
    );
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0);
    await afterPaint();
    if (!missingStage) {
      if (baseline)
        await check(
          `!(${loaded("openteam-staged:", count)})`,
          "Original code did not reproduce the preview gap"
        );
      else
        await check(
          loaded("openteam-staged:", count),
          "The loaded preview vanished during the handoff"
        );
    }
    if (evidenceDirectory && caption) {
      await pause(450);
      await writeFile(
        join(evidenceDirectory, baseline ? "before.png" : "after.png"),
        (await win.webContents.capturePage()).toPNG()
      );
    }
    if (baseline)
      return "original renderer reproduced the preview gap after the staged file was removed";

    await js("window.fixture.releaseImage()");
    if (missingUpload)
      await until(
        `${unavailable}.length === ${count}`,
        "Missing uploaded image did not report an error"
      );
    else await until(loaded("blob:", count), "Uploaded previews did not replace the staged images");
    await check(
      `window.fixture.state.uploads === ${count} && window.fixture.ordered() && window.fixture.state.sends === 1`,
      "Pasted order changed or the message was sent twice"
    );
    if (thread) {
      await check(
        "document.querySelectorAll('[data-thread-message-id]').length === 3",
        "The thread retained a second copy of the sent reply"
      );
      assert.ok(
        !fixture.errors.some((error) =>
          error.includes("Encountered two children with the same key")
        )
      );
    }
    if (fallback) {
      await check(
        "window.fixture.state.derivative > 0 && window.fixture.state.original > 0",
        "Unavailable resized preview did not fall back to the original"
      );
      await js(`document.querySelector('[data-image-tile] button').click()`);
      await until(
        `!!document.querySelector('[data-media-viewer] img')?.getBoundingClientRect().width`,
        "Full-size viewer did not load the original image"
      );
      await js(`(() => {
        const image = document.querySelector('[data-media-viewer] img');
        const { x, y, width, height } = image.getBoundingClientRect();
        const touch = (type, distance) => {
          const touches = [-1, 1].map((side, identifier) => new Touch({
            identifier, target: image, clientX: x + width / 2 + side * distance / 2, clientY: y + height / 2,
          }));
          image.dispatchEvent(new TouchEvent(type, {
            bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : touches, changedTouches: touches,
          }));
        };
        touch('touchstart', 40);
        touch('touchmove', 80);
        if (image.getBoundingClientRect().width < width * 1.9) throw new Error('Touch pinch did not enlarge the image');
        touch('touchmove', 40);
        if (Math.abs(image.getBoundingClientRect().width - width) > 1) throw new Error('Touch pinch did not restore the image size');
        touch('touchend', 40);
      })()`);
      await js(`document.querySelector('[aria-label="Close media preview"]').click()`);
    }
    return [
      mime,
      `${count} image(s)`,
      caption && "caption",
      offline && "offline then reconnected",
      thread && "thread reply",
      missingStage && "missing staged preview",
      fallback && "original fallback and two-finger zoom in the full-size viewer",
      missingUpload && "missing upload shows an error",
    ]
      .filter(Boolean)
      .join(", ");
  }

  /**
   * The app's own uploader against a slow link that drops the connection twice. Sent `early`,
   * the message goes while its image is still uploading; otherwise once the chip says it is done.
   */
  async function flaky(server, early) {
    const seenSoFar = async () =>
      JSON.stringify({ requests: server.log.slice(first), chip: await js("window.fixture.chip") });
    const waitFor = async (test, message, timeout = 60_000) => {
      for (const started = Date.now(); Date.now() - started < timeout; await pause(25)) if (test()) return;
      throw new Error(`${message}: ${await seenSoFar()}`);
    };
    /** `until`, saying what the server and the chip saw when it gives up. */
    const untilPage = (source, message, timeout = 30_000) =>
      until(source, message, timeout).catch(async (error) => {
        throw new Error(`${error.message}: ${await seenSoFar()}`);
      });
    const first = server.log.length;
    const requests = (outcome) => server.log.slice(first).filter((entry) => !outcome || entry.outcome === outcome);
    const mark = "document.querySelector('[data-prompt-surface] [data-attachment-upload]')";
    const preview = "document.querySelectorAll('[data-prompt-surface] img[src^=\"blob:\"]').length";
    server.hold = early;
    await js(`void window.fixture.begin(${JSON.stringify({ count: 1, mime: "image/png", flaky: true })})`);
    await untilPage(
      "document.querySelector('[data-paste-scenario]')?.dataset.pasteScenario === window.fixture.scenarioId && !!document.querySelector('[data-prompt-editor] [contenteditable=true]')",
      "Composer did not mount",
      30_000
    );
    await js("window.fixture.paste()");
    await untilPage(`${preview} === 1`, "Pasted preview did not render in the composer", 30_000);
    await waitFor(() => requests("dropped").length >= 1, "The link never dropped the upload");
    const id = requests()[0].id;
    if (early) {
      await untilPage("window.fixture.chip.includes('retrying')", "The chip never showed the upload retrying", 30_000);
      await check(`!!${mark}`, "The chip showed no upload while the file was still on its way");
      assert.equal(server.stored(id), null, "The upload finished before the message could be sent");
      await js("window.fixture.send()");
      await untilPage(loaded("openteam-staged:", 1), "Staged preview did not render in the transcript", 30_000);
      await check("window.fixture.state.sends === 0", "The message was sent before its image was uploaded");
      assert.equal(server.stored(id), null, "The upload finished before the message was on screen");
      server.release();
    } else {
      await waitFor(() => server.stored(id), "The upload never finished");
      await untilPage(`!${mark} && ${preview} === 1`, "The chip did not clear once the image was uploaded", 30_000);
      const chip = await js("window.fixture.chip");
      const rings = chip.filter((shown) => shown.startsWith("uploading ")).map((shown) => Number(shown.slice(10)));
      assert.ok(chip.find((shown) => shown !== "none")?.startsWith("uploading "), `The chip did not start as a ring: ${chip}`);
      assert.ok(rings.some((percent) => percent > 0 && percent < 100), `The ring never showed part of the file: ${chip}`);
      assert.ok(rings.every((percent) => percent >= 0 && percent < 100), `The ring filled before the server had the file: ${chip}`);
      assert.ok(chip.filter((shown) => shown === "retrying").length >= 2, `The chip did not show both interruptions: ${chip}`);
      assert.ok(!chip.includes("failed"), `The chip showed a failure: ${chip}`);
      assert.equal(chip.at(-1), "none");
      const before = requests().length;
      await js("window.fixture.send()");
      await untilPage("window.fixture.state.sends === 1", "The message with an uploaded image was not sent", 30_000);
      assert.equal(requests().length, before, "Sending an uploaded image talked to the upload server again");
    }
    await untilPage(
      `document.querySelectorAll('[data-role="user"][data-message-id]').length === 1 && window.fixture.state.sends === 1`,
      "The send did not settle to one row",
      90_000
    );
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 200; attempt++) await pause(25);
    assert.equal(await stageCount(), 0);
    await js("window.fixture.releaseImage()");
    await untilPage(loaded("blob:", 1), "The uploaded image did not replace the staged one", 30_000);
    await pause(1_500);
    await check(
      `window.fixture.state.sends === 1 && window.fixture.state.uploads === 1 && window.fixture.ordered() && document.querySelectorAll('[data-role="user"][data-message-id]').length === 1`,
      "The message was sent twice, or without the pasted image"
    );
    // What the server saw: one file, whole and undamaged, sent on from where each drop left it.
    const seen = requests();
    assert.deepEqual([...new Set(seen.map((entry) => entry.id))], [id]);
    assert.equal(server.stored(id)?.assetId, (await js("window.fixture.expectedHashes"))[0]);
    assert.equal(requests("201").length, 1);
    assert.equal(requests("dropped").length, 2);
    assert.equal(requests("422").length + requests("409").length, 0);
    assert.equal(seen.filter((entry) => entry.method === "POST" && entry.offset === 0).length, 1, "The upload started over");
    for (const [index, entry] of seen.entries()) {
      if (entry.outcome !== "dropped" && entry.outcome !== "abandoned") continue;
      assert.equal(seen[index + 1]?.method, "GET", "A lost connection was not followed by asking where the upload stands");
      assert.ok(seen[index + 2]?.method === "POST" && seen[index + 2].offset > entry.offset, "The upload did not continue past the drop");
    }
    const abandoned = requests("abandoned").length;
    return `image/png over a slow link that dropped twice, ${early ? "sent while uploading" : "sent once the chip cleared"}: ${
      seen.filter((entry) => entry.method === "POST").length
    } chunk requests${abandoned ? `, ${abandoned} given up on by the app` : ""}, delivered once`;
  }

  reports.push(await send({ count: 1, mime: "image/png", caption: "Here’s the image I pasted." }));
  if (!baseline) {
    reports.push(await send({ count: 1, mime: "image/jpeg", fallback: true }));
    reports.push(await send({ count: 3, mime: "image/webp", offline: true }));
    reports.push(await send({ count: 1, mime: "image/png", thread: true }));
    reports.push(await send({ count: 1, mime: "image/png", missingStage: true }));
    reports.push(
      await send({ count: 1, mime: "image/png", missingStage: true, unavailable: true })
    );
    const server = await flakyUploadServer();
    try {
      stagePreviewMissing = false;
      // The page takes its server from the query before the app's modules load.
      await load(`&server=${encodeURIComponent(server.url)}`);
      reports.push(await flaky(server, true));
      reports.push(await flaky(server, false));
      await js("localStorage.removeItem('openteam:server-url')");
    } finally {
      await server.close();
    }
  }
  return { reports };
};
