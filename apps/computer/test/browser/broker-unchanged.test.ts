// What sign-in sharing costs while nothing changes: a tab sends its site data once, and a save
// hashes only the sites that changed. Fake browser-level CDP endpoints that answer as a page does.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import * as authorityParts from "../../src/browser/authority-parts";
import { BrowserBroker } from "../../src/browser/broker";
import { tempDirs } from "../temp";
const tempDir = tempDirs();

type OriginState = { origin: string; capturedAt: string; localStorage: Array<[string, string]> };
type Tab = { id: string; origin: string; context?: string; localStorage: Array<[string, string]> };
type Answer = "state" | "unchanged" | "tooLarge";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/**
 * A browser whose pages answer a state read the way the real export script does: the state with a
 * fingerprint, `unchanged` when asked with that fingerprint, or `tooLarge` over the limit.
 * `fingerprints: false` is a page that cannot fingerprint its state and sends it every time.
 */
const fakeBrowser = (tabs: Tab[], options: { fingerprints?: boolean; cookies?: number } = {}) => {
  const answers: Array<{ tab: string; answer: Answer }> = [];
  const imports: string[] = [];
  const jar = new Map<string, Record<string, unknown>>();
  for (let index = 0; index < (options.cookies ?? 0); index++) jar.set(`c${index}`, { name: `c${index}`, value: "v", domain: "example.test", path: "/", expires: 2_000_000_000 });
  const fingerprint = (tab: Tab) => createHash("md5").update(JSON.stringify([tab.origin, tab.localStorage])).digest("hex");
  const server: Bun.Server<undefined> = Bun.serve<undefined>({
    port: 0,
    fetch(request, bunServer): Response | undefined {
      const url = new URL(request.url);
      if (url.pathname === "/json/version") return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/cdp` });
      if (url.pathname === "/cdp" && bunServer.upgrade(request, { data: undefined })) return;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(socket, raw) {
        const message = JSON.parse(String(raw)) as { id: number; method: string; params?: { expression?: string; targetId?: string; cookies?: Array<Record<string, unknown>> }; sessionId?: string };
        let result: unknown = {};
        if (message.method === "Storage.getCookies") result = { cookies: [...jar.values()] };
        if (message.method === "Storage.setCookies") for (const cookie of message.params?.cookies ?? []) jar.set(String(cookie.name), cookie);
        if (message.method === "Target.getTargets")
          result = { targetInfos: tabs.map((tab) => ({ targetId: tab.id, type: "page", url: `${tab.origin}/page`, browserContextId: tab.context })) };
        if (message.method === "Target.attachToTarget") result = { sessionId: message.params?.targetId };
        if (message.method === "Runtime.evaluate") {
          const tab = tabs.find(({ id }) => id === message.sessionId)!;
          const expression = message.params?.expression ?? "";
          const imported = expression.startsWith("(async (state)") ? expression.match(/\}\)\((\{[\s\S]*\})\)$/)?.[1] : undefined;
          if (imported) {
            tab.localStorage = (JSON.parse(imported) as OriginState).localStorage;
            imports.push(tab.id);
            result = { result: { value: true } };
          } else {
            const [, known, limit] = expression.match(/\}\)\((null|"[^"]*"), (\d+)\)$/)!;
            const state: OriginState = { origin: tab.origin, capturedAt: new Date().toISOString(), localStorage: tab.localStorage };
            const own = fingerprint(tab);
            const answer: Answer = options.fingerprints === false ? "state"
              : JSON.parse(known!) === own ? "unchanged"
              : JSON.stringify(state).length > Number(limit) || tab.localStorage.some(([key]) => key === "too-large") ? "tooLarge" : "state";
            answers.push({ tab: tab.id, answer });
            result = { result: { value: options.fingerprints === false ? { state }
              : answer === "state" ? { fingerprint: own, state } : { fingerprint: own, [answer]: true } } };
          }
        }
        socket.send(JSON.stringify({ id: message.id, result, sessionId: message.sessionId }));
      },
    },
  });
  cleanup.push(() => server.stop(true));
  return {
    port: server.port as number, tabs, imports, jar,
    /** The answers given since the last call. */
    answered: () => answers.splice(0).map(({ tab, answer }) => `${tab}:${answer}`),
    value: (id: string) => tabs.find((tab) => tab.id === id)!.localStorage[0]?.[1],
    set: (id: string, value: string) => { tabs.find((tab) => tab.id === id)!.localStorage = [["preference", value]]; },
  };
};
const tab = (id: string, value: string, origin = "https://example.test", context?: string): Tab =>
  ({ id, origin, context, localStorage: [["preference", value]] });

const attach = async (browsers: Record<string, ReturnType<typeof fakeBrowser>>) => {
  const home = await tempDir("openteam-broker-unchanged-");
  const broker: any = new BrowserBroker(home);
  for (const [botId, browser] of Object.entries(browsers)) {
    cleanup.push(() => broker.detach(botId));
    await broker.attach(botId, browser.port);
  }
  return { broker, home };
};

test("a tab sends its site data once, and again only when it changes", async () => {
  const browser = fakeBrowser([tab("page", "first")]);
  const { broker } = await attach({ bot: browser });
  await broker.reconcile();
  browser.answered();
  for (let pass = 0; pass < 3; pass++) await broker.reconcile();
  expect(browser.answered()).toEqual(["page:unchanged", "page:unchanged", "page:unchanged"]);
  expect(broker.origins.get("https://example.test").localStorage).toEqual([["preference", "first"]]);

  browser.set("page", "second");
  await broker.reconcile();
  await broker.reconcile();
  expect(browser.answered()).toEqual(["page:state", "page:unchanged"]);
  expect(broker.origins.get("https://example.test").localStorage).toEqual([["preference", "second"]]);
});

test("a change still reaches another browser's tab that had nothing new to send", async () => {
  const source = fakeBrowser([tab("source", "old")]);
  const destination = fakeBrowser([tab("destination", "old")]);
  const { broker } = await attach({ source, destination });
  await broker.reconcile();
  await broker.reconcile();
  source.answered(); destination.answered();
  expect(destination.imports).toEqual([]);

  source.set("source", "new");
  await broker.reconcile();
  expect(destination.imports).toEqual(["destination"]);
  expect(destination.value("destination")).toBe("new");
  // The destination is read back in full after the write, and is quiet from then on.
  expect(destination.answered()).toEqual(["destination:unchanged", "destination:state"]);
  await broker.reconcile();
  expect([...source.answered(), ...destination.answered()]).toEqual(["source:state", "source:unchanged", "destination:unchanged"]);
  expect(destination.imports).toEqual(["destination"]);

  // The other direction, from the tab that was just written to.
  destination.set("destination", "newer");
  await broker.reconcile();
  expect(source.value("source")).toBe("newer");
});

test("two profiles of one site that differ are read in full until they agree", async () => {
  const browser = fakeBrowser([tab("usual", "one"), tab("private", "two", "https://example.test", "private")]);
  const { broker } = await attach({ bot: browser });
  for (let pass = 0; pass < 3; pass++) await broker.reconcile();
  expect(browser.value("usual")).toBe(browser.value("private"));
  browser.answered();
  await broker.reconcile();
  expect(browser.answered()).toEqual(["usual:unchanged", "private:unchanged"]);
});

test("site data over the size limit is not sent, and not shared until it changes", async () => {
  const browser = fakeBrowser([{ id: "page", origin: "https://example.test", localStorage: [["too-large", "x"]] }]);
  const { broker } = await attach({ bot: browser });
  for (let pass = 0; pass < 3; pass++) await broker.reconcile();
  // Asked again with the fingerprint it gave, the page has nothing new, and nothing is shared.
  expect(new Set(browser.answered())).toEqual(new Set(["page:tooLarge", "page:unchanged"]));
  expect(broker.origins.has("https://example.test")).toBe(false);

  browser.set("page", "small again");
  await broker.reconcile();
  await broker.reconcile();
  expect(broker.origins.get("https://example.test").localStorage).toEqual([["preference", "small again"]]);
});

test("a page that cannot fingerprint its data is read in full every pass, as before", async () => {
  const browser = fakeBrowser([tab("page", "first")], { fingerprints: false });
  const { broker } = await attach({ bot: browser });
  await broker.reconcile();
  browser.answered();
  browser.set("page", "second");
  await broker.reconcile();
  await broker.reconcile();
  expect(browser.answered()).toEqual(["page:state", "page:state"]);
  expect(broker.origins.get("https://example.test").localStorage).toEqual([["preference", "second"]]);
});

test("a save hashes only the sites whose data changed", async () => {
  const large = "x".repeat(40_000);
  const quiet = { id: "quiet", origin: "https://quiet.test", localStorage: [["cache", large]] as Array<[string, string]> };
  const busy = { id: "busy", origin: "https://busy.test", localStorage: [["cache", `${large}1`]] as Array<[string, string]> };
  const browser = fakeBrowser([quiet, busy], { cookies: 3 });
  const split = spyOn(authorityParts, "splitAuthorityParts");
  cleanup.push(() => split.mockRestore());
  const { broker, home } = await attach({ bot: browser });
  await broker.reconcile();
  const parts = async () => (await readdir(join(home, ".openteam", "browser-authority.parts"))).sort();
  const saved = await parts();
  expect(saved).toHaveLength(2);
  /** The sites a save split, from the calls made on whole site states. */
  const splitSites = () => {
    const sites = split.mock.calls.map(([state]) => (state as { origin?: string }).origin).filter((origin) => typeof origin === "string");
    split.mockClear();
    return sites.sort();
  };
  splitSites();

  // A cookie changes: the save has nothing to hash.
  browser.jar.set("c0", { ...browser.jar.get("c0")!, value: "rotated" });
  await broker.reconcile();
  expect(splitSites()).toEqual([]);
  expect(await parts()).toEqual(saved);

  // One site changes: only it is split, and the other keeps its part.
  busy.localStorage = [["cache", `${large}2`]];
  await broker.reconcile();
  expect(splitSites()).toEqual(["https://busy.test"]);
  // The replaced part stays for one more save, then goes; the quiet site's part is never rewritten.
  expect((await parts()).filter((name) => saved.includes(name))).toHaveLength(2);
  browser.jar.set("c1", { ...browser.jar.get("c1")!, value: "rotated" });
  await broker.reconcile();
  expect(splitSites()).toEqual([]);
  const after = await parts();
  expect(after).toHaveLength(2);
  expect(after.filter((name) => saved.includes(name))).toHaveLength(1);

  // A broker started later on the same folder restores both sites from what was saved.
  const restarted: any = new BrowserBroker(home);
  await restarted.load();
  expect(restarted.origins.get("https://quiet.test").localStorage).toEqual([["cache", large]]);
  expect(restarted.origins.get("https://busy.test").localStorage).toEqual([["cache", `${large}2`]]);
});
