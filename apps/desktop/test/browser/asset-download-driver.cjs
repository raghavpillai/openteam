const { app, BrowserWindow, dialog, Menu } = require("electron");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const directory = process.env.ASSET_DOWNLOAD_DIR;
const settings = JSON.parse(fs.readFileSync(path.join(directory, "settings.json"), "utf8"));
const profile = path.join(directory, "profile");
const downloads = path.join(directory, "downloads");
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(downloads, { recursive: true });
fs.writeFileSync(path.join(profile, "auth-session.json"), JSON.stringify({ version: 1, token: settings.token }));
app.setPath("userData", profile);
let pickerCalls = 0;
let pickerAction = "save";
const warnings = [];
const checks = [];
let copyMenuShown = false;
const popup = Menu.prototype.popup;
Menu.prototype.popup = function (options) {
  if (this.items.length === 1 && this.items[0].role === "copy") {
    copyMenuShown = true;
    return;
  }
  return popup.call(this, options);
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async check => {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await pause(50);
  }
  throw new Error("Timed out waiting for native download result");
};
dialog.showOpenDialog = async window => {
  pickerCalls++;
  if (pickerAction === "switch") {
    await window.webContents.executeJavaScript(`window.openteam.auth.connectMachine(${JSON.stringify(settings.otherServer)})`);
  }
  return { canceled: pickerAction === "cancel", filePaths: pickerAction === "cancel" ? [] : [downloads] };
};
dialog.showMessageBox = async (_window, options) => {
  warnings.push(options);
  return { response: 0 };
};

const loadFile = BrowserWindow.prototype.loadFile;
BrowserWindow.prototype.loadFile = function () {
  return loadFile.call(this, settings.renderer, {
    query: { page: "asset-download", server: settings.server, asset: settings.asset, bytes: String(settings.bytes) },
  });
};
app.on("browser-window-created", (_event, window) => {
  window.show = () => {};
  window.webContents.once("did-finish-load", async () => {
    const js = source => window.webContents.executeJavaScript(source);
    const files = [{ fileName: "shipping-label.PDF", url: `${settings.server}/api/v0/assets/${settings.asset}?name=shipping-label.PDF&download=1` }];
    const invoke = () => js(`window.openteam.files.downloadAll(${JSON.stringify(files)})`);
    try {
      await until(() => js('!!document.querySelector(".pdf-preview-scroll canvas") && !!document.querySelector(\'button[aria-label="Download file"]\')'));
      assert.ok(window.webContents.getURL().startsWith("file://"));
      await js("document.querySelector('[data-attachment-stage]').getAnimations().forEach(animation => animation.finish())");
      const pageWidth = () => js('document.querySelector(".pdf-preview-scroll canvas").getBoundingClientRect().width');
      const fittedWidth = await pageWidth();
      const anchor = await js(`(() => {
        const bounds = document.querySelector(".pdf-preview-scroll").getBoundingClientRect();
        return { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) };
      })()`);
      const pinchWheel = (deltaY) => js(`
        document.querySelector(".pdf-preview-scroll").dispatchEvent(new WheelEvent("wheel", {
          ctrlKey: true, cancelable: true, clientX: ${anchor.x}, clientY: ${anchor.y}, deltaY: ${deltaY},
        }))
      `);
      assert.equal(await pinchWheel(-100), false, "The viewer consumes the trackpad zoom event");
      assert.ok(await pageWidth() > fittedWidth * 2, "Trackpad input expands the PDF page");
      const scroll = await js(`(() => {
        const scroll = document.querySelector(".pdf-preview-scroll");
        return [scroll.scrollLeft, scroll.scrollWidth, scroll.clientWidth, getComputedStyle(scroll).overflow];
      })()`);
      assert.ok(scroll[0] > 0 && scroll[1] > scroll[2], `Both sides of the enlarged page are reachable: ${scroll}`);
      await pinchWheel(100);
      assert.ok(Math.abs(await pageWidth() - fittedWidth) < 1, "Reversing the pinch restores the original page size");
      checks.push("trackpad pinch zooms the PDF in and out and keeps the enlarged page scrollable");
      if (!process.env.ASSET_DOWNLOAD_PDF) {
        const text = 'document.querySelector(".pdf-text-layer span")';
        await until(() => js(`${text}?.textContent === "Page one line A"`));
        await js('document.querySelector(".pdf-preview-scroll").scrollTo(0, 0)');
        const word = await js(`(() => {
          const range = document.createRange();
          range.setStart(${text}.firstChild, 5);
          range.setEnd(${text}.firstChild, 8);
          const rect = range.getBoundingClientRect();
          return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        })()`);
        await window.webContents.capturePage();
        for (const type of ["mouseDown", "mouseUp"]) {
          window.webContents.sendInputEvent({ ...word, type, button: "left", clickCount: 2 });
        }
        await until(() => js('window.getSelection()?.toString() === "one"'));
        for (const type of ["mouseDown", "mouseUp"]) {
          window.webContents.sendInputEvent({ ...word, type, button: "right", clickCount: 1 });
        }
        await until(() => copyMenuShown);
        const copied = await js(`(() => {
          const clipboardData = new DataTransfer();
          document.dispatchEvent(new ClipboardEvent("copy", { cancelable: true, clipboardData }));
          return clipboardData.getData("text/plain");
        })()`);
        assert.equal(copied, "one");
        const lines = await js(`(() => {
          const range = document.createRange();
          range.selectNodeContents(${text}.parentElement);
          document.getSelection().removeAllRanges();
          document.getSelection().addRange(range);
          const selected = document.getSelection().toString();
          document.getSelection().removeAllRanges();
          return selected;
        })()`);
        assert.match(lines, /Page one line A\s+Page one line B/);
        checks.push("PDF words can be selected and copied through Chromium's native text selection");
      }
      // Exercise the real preview button and production renderer helper first.
      await js('document.querySelector(\'button[aria-label="Download file"]\').click()');
      {
        const saved = path.join(downloads, "shipping-label.PDF");
        await until(() => fs.existsSync(saved) && fs.statSync(saved).size === settings.bytes);
        assert.equal(createHash("sha256").update(fs.readFileSync(saved)).digest("hex"), settings.asset);
        assert.equal(pickerCalls, 1);
        checks.push("preview button saves the exact source PDF through native IPC and net.fetch");
        assert.equal((await invoke()).saved, 1);
        assert.deepEqual(fs.readFileSync(path.join(downloads, "shipping-label-2.PDF")), fs.readFileSync(saved));
        checks.push("repeat download chooses a unique filename without overwriting");
        pickerAction = "cancel";
        assert.equal((await invoke()).canceled, true);
        assert.equal(fs.readdirSync(downloads).length, 2);
        checks.push("folder-picker cancellation writes no file");
        pickerAction = "save";
        for (const mode of ["unauthorized", "redirect"]) {
          await fetch(`${settings.server}/fixture-mode/${mode}`, { method: "POST" });
          assert.equal((await invoke()).saved, 0);
          assert.equal(fs.readdirSync(downloads).length, 2);
        }
        assert.equal(warnings.length, 2);
        checks.push("401 and redirect failures remove partial files and show native warnings");
        await fetch(`${settings.server}/fixture-mode/success`, { method: "POST" });
        pickerAction = "switch";
        await assert.rejects(invoke(), /server changed/);
        assert.equal(fs.readdirSync(downloads).length, 2);
        checks.push("changing servers while choosing a folder aborts the download");
      }
      fs.writeFileSync(path.join(directory, "results.json"), JSON.stringify({ checks, pickerCalls }));
    } catch (error) {
      fs.writeFileSync(path.join(directory, "results.json"), JSON.stringify({ checks, error: error.stack }));
      process.exitCode = 1;
    } finally {
      app.quit();
    }
  });
});
import(pathToFileURL(path.join(directory, "dist-electron/main.js")).href).catch(error => {
  console.error(error);
  app.exit(1);
});
