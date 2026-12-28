// Full-page screenshots and embedded frames from another origin, against a real headed Chromium.
// Run on Linux with a DISPLAY and OPENTEAM_BROWSER_TEST_EXECUTABLE.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUseSession } from "../../src/browser/use";
import { text } from "./real-browser";

const enabled = Boolean(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE && process.env.DISPLAY);

test.skipIf(!enabled)("a full-page screenshot says which embedded frames it leaves blank", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-frames-"));
  const server = Bun.serve({
    hostname: "0.0.0.0", port: 0,
    fetch(request, self) {
      const path = new URL(request.url).pathname;
      const body = path === "/card" ? `<label>Card number <input></label>`
        : path === "/low" ? `<h1>Order</h1><div style="height:3000px"></div><iframe title="Card" src="http://localhost:${self.port}/card"></iframe>`
        : path === "/high" ? `<h1>Order</h1><iframe title="Card" src="http://localhost:${self.port}/card"></iframe><div style="height:3000px"></div>`
        : `<h1>Order</h1><div style="height:3000px"></div><iframe title="Card" src="/card"></iframe>`;
      return new Response(`<link rel="icon" href="data:,"><title>Page ${path}</title>${body}`, { headers: { "content-type": "text/html" } });
    },
  });
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--no-sandbox", "--test-type", "--no-first-run", "--site-per-process", `--user-data-dir=${join(root, "profile")}`, "--remote-debugging-port=0",
    "--remote-allow-origins=*", "--window-size=1000,700", "about:blank",
  ], { stdio: "ignore" });
  try {
    let port = 0;
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = Number(await readFile(join(root, "profile", "DevToolsActivePort"), "utf8").then((value) => value.split("\n")[0], () => "0"));
      if (!port) await Bun.sleep(100);
    }
    const session = await BrowserUseSession.open(`http://127.0.0.1:${port}`, root);
    try {
      const shot = async (path: string, fullPage: boolean) => {
        await session.execute("browser_navigate", { url: `http://127.0.0.1:${server.port}${path}` });
        return text(await session.execute("browser_take_screenshot", { fullPage }));
      };
      const note = /Embedded content from localhost:\d+ lies outside the visible area/;
      // A frame from another origin below the fold: named in the full-page result only.
      expect(await shot("/low", true)).toMatch(note);
      expect(await shot("/low", false)).not.toMatch(note);
      // The same frame inside the visible area, and a same-origin frame below it, are painted.
      expect(await shot("/high", true)).not.toMatch(note);
      expect(await shot("/same", true)).not.toMatch(note);
    } finally {
      session.retire();
    }
  } finally {
    chrome.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}, 120_000);
