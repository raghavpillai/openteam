const { app, BrowserWindow, nativeImage } = require("electron");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (process.env.ISSUE_239_DPR) {
  app.commandLine.appendSwitch("force-device-scale-factor", process.env.ISSUE_239_DPR);
}

if (process.env.ISSUE_239_PROFILE) app.setPath("userData", process.env.ISSUE_239_PROFILE);
app
  .whenReady()
  .then(async () => {
    if (process.env.ISSUE_239_GENERATE) {
      // Persistent deterministic inputs, generated in a process excluded from measurements.
      const directory = process.env.ISSUE_239_GENERATE;
      const manifest = [];
      for (let index = 0; index < 9; index++) {
        const width = 4032,
          height = 3024;
        const pixels = Buffer.alloc(width * height * 4);
        let seed = index + 239;
        for (let offset = 0; offset < pixels.length; offset += 4) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          // Detailed photographic-size payload; noise is a stress fixture, not a typical photo.
          pixels[offset] = seed & 255;
          pixels[offset + 1] = (seed >>> 8) & 255;
          pixels[offset + 2] = (seed >>> 16) & 255;
          pixels[offset + 3] = 255;
        }
        const image = nativeImage.createFromBitmap(pixels, { width, height });
        const content = image.toJPEG(80);
        const file = `original-${index}.jpg`;
        fs.writeFileSync(path.join(directory, file), content);
        manifest.push({
          file,
          bytes: content.length,
          sha256: crypto.createHash("sha256").update(content).digest("hex"),
        });
      }
      fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
      app.exit(0);
      return;
    }
    const samples = [],
      checks = [],
      switchMs = [];
    const smoke = process.env.ISSUE_239_SMOKE === "1";
    const dwellMs = smoke ? 500 : 65_000;
    const win = new BrowserWindow({
      show: false,
      paintWhenInitiallyHidden: true,
      width: 1000,
      height: 850,
      webPreferences: { backgroundThrottling: false },
    });
    const evaluate = (source) => win.webContents.executeJavaScript(source);
    const check = (condition, message) => {
      if (!condition) throw Error(message);
      checks.push(message);
    };
    const probe = () => evaluate("window.memoryProbe?.()");
    const waitFor = async (predicate, label) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        const value = await probe();
        if (value && predicate(value)) return value;
        await pause(25);
      }
      throw Error(`Timed out: ${label}: ${JSON.stringify(await probe())}`);
    };
    const cdp = (method, params = {}) => win.webContents.debugger.sendCommand(method, params);
    const sample = async (name) => {
      await cdp("HeapProfiler.collectGarbage");
      await pause(250);
      const heap = await cdp("Runtime.getHeapUsage");
      const dom = await cdp("Memory.getDOMCounters");
      const processes = app.getAppMetrics().map(({ pid, type, memory }) => ({ pid, type, memory }));
      const rss = execFileSync(
        "/bin/ps",
        ["-o", "pid=,rss=", "-p", processes.map((p) => p.pid).join(",")],
        { encoding: "utf8" }
      )
        .trim()
        .split("\n")
        .map((line) => {
          const [pid, rssKiB] = line.trim().split(/\s+/).map(Number);
          return { pid, rssKiB };
        });
      const footprint = JSON.parse(
        execFileSync(
          process.env.ISSUE_239_FOOTPRINT,
          processes.map((p) => String(p.pid)),
          { encoding: "utf8" }
        )
      );
      const value = {
        name,
        at: new Date().toISOString(),
        heap,
        dom,
        processes,
        rss,
        footprint,
        totalPhysicalFootprintBytes: footprint.reduce(
          (sum, p) => sum + p.physicalFootprintBytes,
          0
        ),
        totalRssKiB: rss.reduce((sum, p) => sum + p.rssKiB, 0),
        probe: await probe(),
      };
      samples.push(value);
      console.log(
        `${name}: footprint ${(value.totalPhysicalFootprintBytes / 1048576).toFixed(1)}MiB RSS ${(value.totalRssKiB / 1024).toFixed(1)}MiB heap ${(heap.usedSize / 1048576).toFixed(1)}MiB blobs ${value.probe.liveBlobs}/${(value.probe.liveBlobBytes / 1048576).toFixed(1)}MiB`
      );
      return value;
    };
    const select = async (index) => {
      const started = performance.now();
      await evaluate(`window.selectMemoryChat(${index})`);
      await waitFor((value) => {
        const pane = value.panes.find((p) => p.index === index && p.active);
        return (
          pane &&
          pane.rows > 0 &&
          pane.images.length >= value.imageCount &&
          pane.images.every((image) => image.width > 0)
        );
      }, `chat ${index}`);
      switchMs.push(performance.now() - started);
      await pause(150);
    };
    try {
      await win.loadURL(process.env.ISSUE_239_URL);
      win.webContents.debugger.attach("1.3");
      if (process.env.ISSUE_239_DPR) {
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: 1000,
          height: 818,
          mobile: false,
          deviceScaleFactor: Number(process.env.ISSUE_239_DPR),
        });
        check(
          (await evaluate("devicePixelRatio")) === Number(process.env.ISSUE_239_DPR),
          "the browser exposes the requested device pixel ratio"
        );
      }
      await waitFor(() => true, "fixture ready");
      await sample("empty");
      await evaluate("window.mountMemoryChats()");
      await select(0);
      await select(1);
      await select(2);
      await select(0);
      await sample("three-warm-panes");
      const preview = await probe();
      const activeImages = preview.panes.find((p) => p.index === 0).images;
      if (preview.arm === "thumbnail") {
        check(preview.originalRequests === 0, "chat previews defer all original asset requests");
      }
      {
        check(
          activeImages.every((image) =>
            preview.arm === "thumbnail" ? image.width < 4032 : image.width === 4032
          ),
          "preview payload dimensions match the intended arm"
        );
        check(
          activeImages.every(
            (image) =>
              image.width >= image.displayedWidth * preview.viewport.dpr &&
              image.height >= image.displayedHeight * preview.viewport.dpr
          ),
          "preview resolution covers its displayed width at the measured device pixel ratio"
        );
      }
      await evaluate(
        `document.querySelector('[data-pane="0"] [contenteditable="true"][role="textbox"]').focus()`
      );
      win.webContents.insertText("Issue 239 draft survives chat switches");
      await waitFor((value) => value.panes[0].draft?.includes("Issue 239"), "draft insertion");
      await evaluate(
        `(() => { const port = document.querySelector('[data-pane="0"] .conversation-scroll'); port.scrollTop = port.scrollHeight - port.clientHeight - 30; })()`
      );
      await pause(500);
      const preserved = (await probe()).panes.find((p) => p.index === 0);
      console.log(`Waiting ${dwellMs} real ms for resource parking and blob expiry`);
      // Real shipping 30s resource grace + 30s unused-blob TTL, without fake clocks.
      await pause(dwellMs);
      const parked = await sample(`parked-${dwellMs / 1000}s`);
      check(parked.probe.panes.length === 3, "three chat panes remain mounted");
      check(
        parked.probe.panes.filter((p) => !p.active).every((p) => p.rows === 0),
        "inactive chat panes already unmount their transcript rows"
      );
      if (!smoke)
        check(
          parked.probe.liveBlobs === parked.probe.imageCount,
          "inactive image blobs expire; only the active chat's blobs remain"
        );
      for (let cycle = 0; cycle < 12; cycle++) {
        await select(1);
        await select(2);
        await select(0);
        {
          const before = await probe();
          await evaluate(
            `document.querySelector('[data-pane="0"] button[style*="zoom-in"]').click()`
          );
          await waitFor(() => true, "gallery");
          for (let attempt = 0; attempt < 200; attempt++) {
            if (
              await evaluate(
                `document.querySelector('[data-media-viewer] img')?.naturalWidth === 4032`
              )
            )
              break;
            if (attempt === 199) throw Error("gallery did not decode");
            await pause(25);
          }
          await pause(100);
          const after = await probe();
          if (parked.probe.arm === "thumbnail") {
            check(
              after.originalRequests >= before.originalRequests &&
                after.originalRequests <= before.originalRequests + 1,
              `gallery cycle ${cycle + 1} displays the 4032px original and reuses it while cached`
            );
          }
          await evaluate(
            `document.querySelector('button[aria-label="Close media preview"]').click()`
          );
        }
        if ((cycle + 1) % 4 === 0) await sample(`cycles-${cycle + 1}`);
      }
      const restored = (await probe()).panes.find((p) => p.index === 0);
      check(
        restored.draft === preserved.draft,
        "draft text survives 36 chat switches and gallery cycles"
      );
      check(
        Math.abs(restored.scrollTop - preserved.scrollTop) <= 1,
        `reading position survives within 1px (${preserved.scrollTop} -> ${restored.scrollTop})`
      );
      console.log(`Waiting ${dwellMs} real ms to return to the same idle state after cycles`);
      await pause(dwellMs);
      const settled = await sample(`post-cycles-idle-${dwellMs / 1000}s`);
      if (!smoke)
        check(
          settled.probe.liveBlobs === settled.probe.imageCount,
          "after repeated cycles the cache returns to the same active blobs"
        );
      if (!smoke && settled.probe.arm === "thumbnail" && settled.probe.viewport.dpr === 1) {
        check(
          settled.probe.liveBlobBytes <= 1024 * 1024,
          "three active photo previews fit within the 1 MiB fixture budget"
        );
      }
      await evaluate("window.dropHiddenMemoryChats()");
      await pause(1000);
      await sample("hidden-panes-unmounted");
      await evaluate("window.unmountMemoryChats()");
      await pause(500);
      const final = await sample("all-panes-unmounted");
      check(final.probe.errors.length === 0, "no renderer errors or unhandled rejections");
      const result = {
        protocol: "sized-previews-original-viewer-v2",
        smoke,
        dwellMs,
        platform: process.platform,
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        url: process.env.ISSUE_239_URL,
        checks,
        switchMs,
        samples,
      };
      fs.writeFileSync(process.env.ISSUE_239_RESULT, JSON.stringify(result, null, 2));
      app.exit(0);
    } catch (error) {
      fs.writeFileSync(
        process.env.ISSUE_239_RESULT,
        JSON.stringify(
          { error: error.stack, checks, switchMs, samples, probe: await probe().catch(() => null) },
          null,
          2
        )
      );
      console.error(error);
      app.exit(1);
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
