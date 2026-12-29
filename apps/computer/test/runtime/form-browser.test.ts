import { expect, test } from "bun:test";
import type { BrowserUseSession } from "../../src/browser/use";
import { runtimeTools } from "./tool-fixtures";
import { tempDirs } from "../temp";
const tempDir = tempDirs();

const form = { title: "Code", instruction: "Enter the code", domain: "example.com", fields: [
  { id: "otp", label: "Code", type: "otp", target: { kind: "selector", value: "#otp" } },
] };

test("a form reaches a browser whose session lost a tab by reconnecting it, not by a new connection", async () => {
  const root = await tempDir("form-browser-");
  const tools = runtimeTools({ noteBrowserUse() {}, browserEndpointForAgent: async () => "http://127.0.0.1:1" }, "http://unused.invalid", root);
  let reconnects = 0;
  const revived = {
    connected: true,
    formPages: async () => [{ pageId: "tab", domain: "example.com", url: "https://example.com/verify" }],
    prepareForm: async () => ({ reachable: ["otp"], failureKinds: {} }),
  } as unknown as BrowserUseSession;
  // What a session looks like once one of its tabs has crashed, or after it was given up on.
  const stale = { connected: false, reconnect: async () => { reconnects++; return revived; } } as unknown as BrowserUseSession;
  tools.browserUseSessions.set("worker", stale);
  tools.browserSessionScreens.set("worker", "bot");
  const shown = await tools.userForms.prepare("bot", "form-1", form);
  expect(shown.fields.map((field: { id: string }) => field.id)).toEqual(["otp"]);
  expect(reconnects).toBe(1);
  // Every holder of the old session now has the new one, so the next call does not reconnect again.
  expect(tools.browserUseSessions.get("worker")).toBe(revived);
  expect(tools.browserUseSessions.get("bot")).toBe(revived);
  await tools.userForms.prepare("bot", "form-2", form);
  expect(reconnects).toBe(1);
});
