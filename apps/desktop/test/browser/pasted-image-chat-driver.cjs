const { ipcMain, protocol } = require("electron");
const assert = require("node:assert/strict");
const { readdir, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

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

  reports.push(await send({ count: 1, mime: "image/png", caption: "Here’s the image I pasted." }));
  if (!baseline) {
    reports.push(await send({ count: 1, mime: "image/jpeg", fallback: true }));
    reports.push(await send({ count: 3, mime: "image/webp", offline: true }));
    reports.push(await send({ count: 1, mime: "image/png", thread: true }));
    reports.push(await send({ count: 1, mime: "image/png", missingStage: true }));
    reports.push(
      await send({ count: 1, mime: "image/png", missingStage: true, unavailable: true })
    );
  }
  return { reports };
};
