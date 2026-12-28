// Pages that replace eval and Function with functions that throw. Snapshots
// and every tool that resolves an element ref must still work on them, in the
// top frame and in child frames, and read the same as on an ordinary page.
import { expect } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outOfProcessPlaywright } from "../../src/browser/playwright-driver";
import { BrowserUseSession } from "../../src/browser/use";
import { realBrowserTest, refIn, text, withRealSession } from "./real-browser";

const LOCK = `<script>
  window.eval = () => { throw new Error("eval is disabled"); };
  window.Function = function () { throw new Error("Function is disabled"); };
  Object.getPrototypeOf(function () {}).constructor = window.Function;
  const probe = (run) => { try { run(); return "ran"; } catch (error) { return error.message; } };
  document.documentElement.dataset.locks = [probe(() => eval("1")), probe(() => (0, eval)("1")),
    probe(() => new Function("return 1")), probe(() => (() => {}).constructor("return 1"))].join(", ");
</script>`;

const inner = (locked: boolean) => `<!doctype html>${locked ? LOCK : ""}
<button onclick="this.textContent = 'Confirmed'">Confirm</button>`;

const ledger = (locked: boolean, port: string) => `<!doctype html><title>Ledger</title>${locked ? LOCK : ""}
<h1>Monthly statement</h1>
<label for="memo">Memo</label><input id="memo">
<label for="payee">Payee</label><input id="payee">
<label><input type="checkbox" id="paperless"> Paperless</label>
<select id="period" aria-label="Period"><option value="3">March</option><option value="4">April</option></select>
<button id="save" onmouseover="this.dataset.hovered = 'yes'"
  onclick="document.getElementById('out').textContent = 'Saved ' + document.getElementById('memo').value">Save</button>
<output id="out"></output>
<iframe title="Receipts" style="width:300px;height:80px" src="/inner${locked ? "" : "?plain"}"></iframe>
<iframe title="Bank" style="width:300px;height:80px" src="http://localhost:${port}/inner${locked ? "" : "?plain"}"></iframe>`;

const pages = (request: Request) => {
  const url = new URL(request.url);
  const locked = !url.searchParams.has("plain");
  return url.pathname === "/inner" ? inner(locked) : ledger(locked, url.port);
};

realBrowserTest("snapshots and ref tools work on a page that disables eval and Function", () => withRealSession(async ({ session, serve, page }) => {
  const server = serve(pages);
  const open = async (path: string) => {
    await session.execute("browser_navigate", { url: server.url.origin + path });
    const live = await page();
    for (const frame of live.frames()) await frame.waitForSelector("button");
    return live;
  };
  const snapshot = async () => text(await session.execute("browser_snapshot", {}));
  // The header names the page, and ref numbers keep counting across a tab's pages.
  const body = (snapshotText: string) => snapshotText.split("\n").filter((line) => line.includes("- ") && !line.startsWith("- Page "))
    .join("\n").replace(/\[ref=e\d+\]/g, "[ref]");

  const plain = await open("/?plain");
  expect(await plain.locator("html").getAttribute("data-locks")).toBeNull();
  const expected = body(await snapshot());
  expect(expected).toContain('heading "Monthly statement"');

  const live = await open("/");
  // The page really is locked: its own eval and Function throw.
  expect(await live.locator("html").getAttribute("data-locks"))
    .toBe("eval is disabled, eval is disabled, Function is disabled, Function is disabled");

  const first = await snapshot();
  expect(body(first)).toBe(expected);
  expect(first).toContain('- frame "Bank localhost:' + server.port + '" (cross-origin, walked in its own context)');

  await session.execute("browser_type", { target: refIn(first, 'textbox "Memo"'), text: "rent" });
  await session.execute("browser_fill_form", { fields: [
    { target: refIn(first, 'textbox "Payee"'), name: "Payee", type: "textbox", value: "Landlord" },
    { target: refIn(first, "checkbox"), name: "Paperless", type: "checkbox", value: true },
  ] });
  await session.execute("browser_select_option", { target: refIn(first, "combobox"), values: ["April"] });
  await session.execute("browser_hover", { target: refIn(first, 'button "Save"') });
  await session.execute("browser_click", { target: refIn(first, 'button "Save"') });
  expect(await live.locator("#out").innerText()).toBe("Saved rent");
  expect(await live.locator("#payee").inputValue()).toBe("Landlord");
  expect(await live.locator("#paperless").isChecked()).toBe(true);
  expect(await live.locator("#period").inputValue()).toBe("4");
  expect(await live.locator("#save").getAttribute("data-hovered")).toBe("yes");

  // One Confirm button per frame: the same-origin one, then the cross-origin one.
  const confirms = first.split("\n").filter((line) => line.includes('button "Confirm"')).map((line) => line.match(/\[ref=(e\d+)\]/)![1]!);
  expect(confirms).toHaveLength(2);
  for (const ref of confirms) await session.execute("browser_click", { target: ref });
  const [receipts, bank] = live.frames().filter((frame: any) => frame !== live.mainFrame());
  expect(await receipts.locator("button").innerText()).toBe("Confirmed");
  expect(await bank.locator("button").innerText()).toBe("Confirmed");

  // Refs survive on the locked page as they do elsewhere, and a new snapshot reads the changes.
  const second = await snapshot();
  expect(refIn(second, 'button "Save"')).toBe(refIn(first, 'button "Save"'));
  expect(second).toContain('textbox "Memo"');
  expect(second).toContain('value="rent"');
  expect(second.split("\n").filter((line) => line.includes('button "Confirmed"'))).toHaveLength(2);

  // And a replaced element retires its ref.
  await live.locator("#save").evaluate((button: Element) => button.replaceWith(button.cloneNode(true)));
  await expect(session.execute("browser_click", { target: refIn(first, 'button "Save"') })).rejects.toThrow(/Unknown or stale ref/);
}, ["--site-per-process"]), 90_000);

// browser_run_code attaches to the browser on its own, so it needs a real endpoint.
realBrowserTest("browser_run_code reads and follows refs on a page that disables eval and Function", async () => {
  const root = await mkdtemp(join(tmpdir(), "eval-disabled-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => new Response(pages(request), { headers: { "content-type": "text/html" } }) });
  const driver = await outOfProcessPlaywright();
  const chrome = await driver.playwright.chromium.launchPersistentContext(join(root, "profile"), {
    executablePath: process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE, headless: true, args: ["--remote-debugging-port=0", "--site-per-process"],
  });
  try {
    const port = (await readFile(join(root, "profile", "DevToolsActivePort"), "utf8")).split("\n")[0];
    const session = await BrowserUseSession.connect(`http://127.0.0.1:${port}`, root, false, join(root, "Downloads"));
    const run = async (code: string) => JSON.parse(text(await session.execute("browser_run_code", { code })));
    await session.execute("browser_navigate", { url: server.url.origin });

    const read = await run(`async (page) => {
      for (const title of ['Receipts', 'Bank']) await page.frameLocator('iframe[title=' + title + ']').getByRole('button').waitFor();
      return [await page.locator('html').getAttribute('data-locks'), await page.ariaSnapshot({ mode: 'ai' })];
    }`);
    expect(read.error).toBeUndefined();
    const [locks, snapshot] = read.result as [string, string];
    expect(locks).toContain("eval is disabled");
    const confirms = snapshot.split("\n").filter((line) => line.includes('button "Confirm"')).map((line) => line.match(/\[ref=(e\d+)\]/)![1]!);
    expect(confirms).toHaveLength(2);

    const acted = await run(`async (page) => {
      await page.locator('aria-ref=${refIn(snapshot, 'textbox "Memo"')}').fill('rent');
      await page.locator('aria-ref=${refIn(snapshot, 'button "Save"')}').click();
      for (const ref of ${JSON.stringify(confirms)}) await page.locator('aria-ref=' + ref).click();
      return [await page.locator('#out').innerText(), await page.locator('aria-ref=${refIn(snapshot, 'textbox "Memo"')}').inputValue(),
        await page.locator('aria-ref=${refIn(snapshot, 'button "Save"')}').innerText(), await page.locator('#save').ariaSnapshot({ mode: 'ai' })];
    }`);
    expect(acted.error).toBeUndefined();
    expect(acted.result.slice(0, 3)).toEqual(["Saved rent", "rent", "Save"]);
    expect(acted.result[3]).toContain('button "Save"');
    expect(text(await session.execute("browser_snapshot", {})).split("\n").filter((line) => line.includes('button "Confirmed"'))).toHaveLength(2);
  } finally {
    await chrome.close(); await driver.stop(); server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
