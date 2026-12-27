import { expect, test } from "bun:test";
import { BROWSER_ENDPOINT_UNANSWERED } from "../../src/screen-broker";
import { BROWSER_CONNECT_UNANSWERED } from "../../src/browser/use";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";

const turn = { botId: "worker", screenBotId: "bot", cwd: "/tmp", subagentType: "computerUse", taskConfiguration: {} } as unknown as ActiveTurn;
const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((part) => part.text ?? "").join("\n");

/** A desktop whose browser can stop answering, and a connection that follows it. */
const setup = (options: { startsAgain?: boolean } = {}) => {
  const log: string[] = [];
  const browser = { answers: true, hangs: false, endpointError: BROWSER_ENDPOINT_UNANSWERED };
  const connection = (name: string) => {
    let live = true, notice: string | null = null;
    return {
      get connected() { return live; },
      retire() { live = false; },
      configureUploads() {}, registerPrivateValues() {},
      replaceRecoveryNotice(value: string) { notice = value; },
      async reconnect() { log.push(`reconnect:${name}`); return connection(`${name}+`); },
      async execute(tool: string) {
        log.push(`execute:${name}:${tool}`);
        if (browser.hangs) await new Promise(() => {});
        const said = [notice, "page"].filter(Boolean).join("\n");
        notice = null;
        return { content: [{ type: "text", text: said }], details: {} };
      },
    };
  };
  const screens = {
    withAgentBrowserInput: (_botId: string, _cwd: string, operation: (signal?: AbortSignal) => Promise<unknown>) => operation(),
    browserEndpointForAgent: async () => { if (!browser.answers) throw new Error(browser.endpointError); return "http://127.0.0.1:1"; },
    stopUnresponsiveBrowser: async (botId: string) => {
      log.push(`stop:${botId}`);
      if (options.startsAgain !== false) { browser.answers = true; browser.hangs = false; }
    },
  };
  const tools = new RuntimeTools(screens as never, "http://127.0.0.1", "fixture", "/tmp", "/tmp");
  const internals = tools as unknown as {
    browserUseSessions: Map<string, unknown>; browserSessionScreens: Map<string, string>; browserRestartedAt: Map<string, number>; browserCallTimeoutMs: number;
    callBrowserUse(active: ActiveTurn, tool: string, args: unknown, signal?: AbortSignal): Promise<{ content: Array<{ type: string; text?: string }> }>;
  };
  internals.browserUseSessions.set("worker", connection("first"));
  internals.browserSessionScreens.set("worker", "bot");
  const call = (tool = "browser_snapshot", signal?: AbortSignal) => internals.callBrowserUse(turn, tool, {}, signal);
  return { log, browser, internals, call };
};

test("a browser that stopped answering is restarted with its tabs, and the call that found it runs", async () => {
  const { log, browser, call } = setup();
  expect(text(await call())).toBe("page");
  browser.answers = false;
  const result = text(await call("browser_navigate"));
  // Stopped, started again by the reconnect, and the same call made on the new connection.
  expect(log).toEqual(["execute:first:browser_snapshot", "stop:bot", "reconnect:first", "execute:first+:browser_navigate"]);
  expect(result).toStartWith("The browser had stopped answering, so it was restarted and its tabs were reopened.");
  expect(result).toContain("anything typed into a page and not yet submitted is gone");
  expect(result).toContain("Element refs from before no longer work");
  expect(result).toEndWith("\npage");
  // Said once.
  expect(text(await call())).toBe("page");
});

test("a browser that twice in a row accepts no connection is restarted too; once may be a busy moment", async () => {
  const { log, browser, call } = setup();
  browser.answers = false;
  browser.endpointError = `${BROWSER_CONNECT_UNANSWERED} (browserType.connectOverCDP: Timeout 30000ms exceeded.)`;
  await expect(call()).rejects.toThrow(BROWSER_CONNECT_UNANSWERED);
  expect(log).toEqual([]);
  expect(text(await call())).toContain("it was restarted");
  expect(log).toEqual(["stop:bot", "reconnect:first", "execute:first+:browser_snapshot"]);
});

test("a browser that cannot start is restarted once, not in a loop", async () => {
  const { log, browser, internals, call } = setup({ startsAgain: false });
  browser.answers = false;
  await expect(call()).rejects.toThrow(BROWSER_ENDPOINT_UNANSWERED);
  expect(log).toEqual(["stop:bot"]);
  const second = await call().catch((error: Error) => error.message);
  expect(second).toContain(BROWSER_ENDPOINT_UNANSWERED);
  expect(second).toContain("it was not restarted a second time");
  expect(log).toEqual(["stop:bot"]);
  // Later it gets another try.
  internals.browserRestartedAt.set("bot", Date.now() - 6 * 60_000);
  await expect(call()).rejects.toThrow(BROWSER_ENDPOINT_UNANSWERED);
  expect(log).toEqual(["stop:bot", "stop:bot"]);
});

test("one stalled call only reconnects; a second in a row restarts the browser without running the call again", async () => {
  const { log, browser, internals, call } = setup();
  internals.browserCallTimeoutMs = 30;
  browser.hangs = true;
  await expect(call("browser_click")).rejects.toThrow("did not answer within 3 minutes");
  expect(log).toEqual(["execute:first:browser_click"]);
  await expect(call("browser_click")).rejects.toThrow("The browser did not answer two calls in a row, so it was closed. Your next browser call starts it again with its tabs reopened.");
  expect(log).toEqual(["execute:first:browser_click", "reconnect:first", "execute:first+:browser_click", "stop:bot"]);
  expect(text(await call())).toStartWith("The browser had stopped answering, so it was restarted");
});

test("a call that answers between two stalls means the browser is alive", async () => {
  const { log, browser, internals, call } = setup();
  internals.browserCallTimeoutMs = 30;
  browser.hangs = true;
  await expect(call()).rejects.toThrow("did not answer within 3 minutes");
  browser.hangs = false;
  expect(text(await call())).toBe("page");
  browser.hangs = true;
  await expect(call()).rejects.toThrow("did not answer within 3 minutes");
  expect(log.filter((entry) => entry.startsWith("stop"))).toEqual([]);
});

test("failures that are not an unanswering browser leave it running", async () => {
  const { log, browser, internals, call } = setup();
  browser.answers = false;
  browser.endpointError = "The user currently holds the graphical input lease.";
  await expect(call()).rejects.toThrow("graphical input lease");
  // A cancelled call is not a reason either.
  browser.endpointError = BROWSER_ENDPOINT_UNANSWERED;
  await expect(call("browser_snapshot", AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
  // Nor is a page's own error, whatever it says: the call reached the page.
  browser.answers = true;
  internals.browserUseSessions.set("worker", { connected: true, configureUploads() {}, registerPrivateValues() {},
    async execute() { throw new Error(`page said: ${BROWSER_ENDPOINT_UNANSWERED}`); } });
  await expect(call()).rejects.toThrow("page said");
  expect(log).toEqual([]);
});
