// The page's side of an unchanged read: a real page fingerprints its own local storage, IndexedDB
// and Cache Storage, and answers a read with the fingerprint alone while they stay the same. Real Chromium.
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserBroker } from "../../src/browser/broker";
import { CdpConnection } from "../../src/browser/cdp-connection";
import { browserStateExportExpression, type BrowserStateAnswer } from "../../src/browser/origin-state";
import { realBrowserTest } from "./real-browser";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const LIMIT = 64 * 1024 * 1024;

// A site with about 300 KB in each kind of storage, as a signed-in web app keeps.
const PAGE = `<title>site</title><script>
(async () => {
  localStorage.setItem("session", "s".repeat(300000));
  const database = await new Promise((resolve, reject) => {
    const opening = indexedDB.open("app", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("rows", { keyPath: "id" });
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  await new Promise((resolve, reject) => {
    const writing = database.transaction("rows", "readwrite");
    writing.objectStore("rows").put({ id: 1, at: new Date(0), bytes: new Uint8Array(300000).fill(7) });
    writing.oncomplete = resolve;
    writing.onerror = () => reject(writing.error);
  });
  database.close();
  const cache = await caches.open("assets");
  await cache.put("/asset.js", new Response("a".repeat(300000)));
  document.title = "ready";
})();
</script>`;

async function withChrome(run: (cdp: CdpConnection, port: number, url: string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-broker-unchanged-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
  const profile = join(root, "profile");
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank",
  ], { stdio: "ignore" });
  let cdp: CdpConnection | undefined;
  try {
    let port = 0;
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = Number(await readFile(join(profile, "DevToolsActivePort"), "utf8").then(value => value.split("\n")[0], () => 0));
      if (!port) await sleep(100);
    }
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    cdp = await CdpConnection.connect(webSocketDebuggerUrl);
    // localhost is a secure context, which Cache Storage needs.
    await run(cdp, port, `http://localhost:${server.port}`, root);
  } finally {
    cdp?.close();
    chrome.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

/** Opens the site in a tab and waits until it has stored its data. */
async function open(cdp: CdpConnection, url: string): Promise<string> {
  const { targetId } = await cdp.call<{ targetId: string }>("Target.createTarget", { url: `${url}/` });
  const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  for (let attempt = 0; attempt < 150; attempt++) {
    const reply = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.title", returnByValue: true }, sessionId).catch(() => ({} as { result?: { value?: unknown } }));
    if (reply.result?.value === "ready") return sessionId;
    await sleep(100);
  }
  throw new Error("the test page did not store its data");
}

const run = async <T>(cdp: CdpConnection, sessionId: string, expression: string): Promise<T> =>
  (await cdp.call<{ result: { value: T } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
const read = (cdp: CdpConnection, sessionId: string, known: string | null, limit = LIMIT) =>
  run<BrowserStateAnswer & { unchanged?: true; tooLarge?: true; state?: any }>(cdp, sessionId, browserStateExportExpression(known, limit));

realBrowserTest("a page answers with its fingerprint alone until one of its stores changes", async () => {
  await withChrome(async (cdp, _port, url) => {
    const page = await open(cdp, url);
    const first = await read(cdp, page, null);
    expect(first.state.origin).toBe(url);
    expect(first.state.localStorage).toEqual([["session", "s".repeat(300000)]]);
    expect(first.state.indexedDb[0].stores[0].records).toHaveLength(1);
    expect(first.state.cacheStorage[0].entries).toHaveLength(1);
    expect(JSON.stringify(first).length).toBeGreaterThan(900_000);

    // The capture time differs on every read and is not part of what is compared.
    const again = await read(cdp, page, first.fingerprint!);
    expect(again).toEqual({ fingerprint: first.fingerprint!, unchanged: true });
    expect((await read(cdp, page, null)).fingerprint).toBe(first.fingerprint!);
    expect((await read(cdp, page, "another")).state.origin).toBe(url);

    // Each kind of storage changes the fingerprint.
    let known = first.fingerprint!;
    for (const change of [
      `localStorage.setItem("seen", "1")`,
      `new Promise((resolve) => { const o = indexedDB.open("app"); o.onsuccess = () => { const t = o.result.transaction("rows", "readwrite"); t.objectStore("rows").put({ id: 2 }); t.oncomplete = () => { o.result.close(); resolve(1); }; }; })`,
      `caches.open("assets").then((cache) => cache.put("/other.js", new Response("b"))).then(() => 1)`,
    ]) {
      await run(cdp, page, change);
      const changed = await read(cdp, page, known);
      expect(changed.unchanged).toBeUndefined();
      expect(changed.fingerprint).not.toBe(known);
      expect(changed.state.origin).toBe(url);
      known = changed.fingerprint!;
      expect(await read(cdp, page, known)).toEqual({ fingerprint: known, unchanged: true });
    }

    // Over the limit, the page says so instead of sending the data.
    expect(await read(cdp, page, null, 1_000)).toEqual({ fingerprint: known, tooLarge: true });

    // A page that has replaced JSON.stringify still hands over its data, as it did before fingerprints.
    for (const replacement of [`() => { throw new Error("replaced by the site") }`, `() => 42`, `() => undefined`]) {
      await run(cdp, page, `JSON.stringify = ${replacement}, 1`);
      const plain = await read(cdp, page, known);
      expect(plain.fingerprint).toBeUndefined();
      expect(plain.unchanged).toBeUndefined();
      expect(plain.state.localStorage).toHaveLength(2);
    }
  });
}, 120_000);

realBrowserTest("an idle tab's site data crosses the DevTools connection once", async () => {
  await withChrome(async (cdp, port, url, root) => {
    const page = await open(cdp, url);
    const broker = new BrowserBroker(root);
    const internals = broker as unknown as {
      origins: Map<string, { localStorage?: Array<[string, string]> }>;
      evaluate(...args: unknown[]): Promise<unknown>;
      enqueueSync(): Promise<void>;
    };
    // The size of every answer a page gives the broker.
    const sizes: number[] = [];
    const evaluate = internals.evaluate.bind(broker);
    internals.evaluate = async (...args) => {
      const answer = await evaluate(...args);
      sizes.push(JSON.stringify(answer ?? null).length);
      return answer;
    };
    try {
      await broker.attach("bot", port);
      await internals.enqueueSync();
      expect(internals.origins.get(url)?.localStorage).toEqual([["session", "s".repeat(300000)]]);
      expect(Math.max(...sizes.splice(0))).toBeGreaterThan(900_000);

      for (let pass = 0; pass < 5; pass++) await internals.enqueueSync();
      expect(sizes).toHaveLength(5);
      expect(Math.max(...sizes.splice(0))).toBeLessThan(500);

      await run(cdp, page, `localStorage.setItem("seen", "1")`);
      await internals.enqueueSync();
      expect(internals.origins.get(url)?.localStorage).toEqual([["seen", "1"], ["session", "s".repeat(300000)]]);
      await internals.enqueueSync();
      expect(sizes.at(-1)).toBeLessThan(500);
    } finally {
      await broker.detach("bot");
    }
  });
}, 120_000);
