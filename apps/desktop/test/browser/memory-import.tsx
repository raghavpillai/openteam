import { createRoot } from "react-dom/client";
import type { BotView } from "@openteam/contracts";
import { api } from "../../src/renderer/client/openteam-api";
import { SettingsPanel } from "../../src/renderer/components/openteam/settings/panel";
import "../../src/renderer/styles.css";

const bot = (name: string, day: number, hidden = false) =>
  ({
    id: name,
    name,
    createdAt: `2026-12-0${day}`,
    dmChannelId: `dm-${name}`,
    conversationId: `chat-${name}`,
    status: "active",
    hiddenFromSidebar: hidden,
  }) as BotView;
const bots = [bot("Birch", 3), bot("Hidden", 1, true), bot("Alder", 2)];
const sent: Parameters<typeof api.sendMessage>[] = [];
let copied = "";
let opened = "";
Object.assign(window, {
  openteam: { auth: {}, computer: { get: async () => null }, versions: { app: "test" } },
});
Object.defineProperty(navigator, "clipboard", {
  value: {
    writeText: async (text: string) => {
      copied = text;
    },
  },
});
Object.assign(api, {
  notificationPreferences: async () => ({ smartEnabled: true, serverTime: 1 }),
  userTimeZone: async () => {
    throw new Error("time zone unavailable");
  },
  sendMessage: async (...args: Parameters<typeof api.sendMessage>) => {
    sent.push(args);
    if (sent.length === 1) throw new Error("ambiguous delivery");
  },
});
const until = async <T,>(query: () => T | null | false | undefined, reason: string) => {
  for (const deadline = Date.now() + 7000; Date.now() < deadline; ) {
    const result = query();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(reason);
};
const find = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") || b.textContent?.trim()) === name
  );
const click = async (name: string) =>
  (
    await until(() => {
      const b = find(name);
      return b && !b.disabled && b;
    }, `Missing ${name}`)
  ).click();
const input = () => document.querySelector<HTMLTextAreaElement>("#memory-import-response");

try {
  const root = createRoot(document.getElementById("root")!);
  const render = (key: string, list = bots) =>
    root.render(
      <SettingsPanel
        key={key}
        open
        onOpenChange={() => {}}
        memoryImport={{
          bots: list,
          onImported: (chosen) => {
            opened = chosen.dmChannelId;
          },
        }}
      />
    );
  render("first");
  await click("Start import");
  const selector = await until(() => find("Primary bot for imports"), "Missing primary bot");
  await until(() => selector.textContent?.trim() === "Alder", "Wrong initial bot");
  if (!find("Add to memory")?.disabled) throw new Error("An empty import was enabled");
  await click("Copy prompt");
  if (!copied.includes("one fact per line")) throw new Error("Prompt was not copied");
  selector.focus();
  selector.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  const list = await until(() => document.querySelector('[role="listbox"]'), "Missing bot choices");
  if (list.textContent?.includes("Hidden")) throw new Error("Hidden bot offered");
  const option = await until(
    () =>
      [...list.querySelectorAll('[role="option"]')].find((x) => x.textContent?.trim() === "Birch"),
    "Missing Birch"
  );
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(
    () => !list.isConnected && selector.textContent?.trim() === "Birch",
    "Bot selection lost"
  );
  const field = input()!;
  const value = "I like short reports.\nI prefer metric units.";
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Add to memory");
  await until(
    () => document.body.textContent?.includes("Couldn’t confirm delivery"),
    "Failed delivery was hidden"
  );
  if (opened || field.value !== value)
    throw new Error("Failed import left settings or lost its contents");
  await click("Add to memory");
  await until(() => opened === "dm-Birch", "Did not open the selected chat");
  if (
    sent.length !== 2 ||
    sent[0]![0] !== "chat-Birch" ||
    !sent[0]![1].includes(JSON.stringify(value)) ||
    !sent[0]![4]?.clientId ||
    sent[0]![4]?.clientId !== sent[1]![4]?.clientId
  )
    throw new Error("The retry lost its original destination, content or message ID");
  render("reopened");
  await click("Start import");
  await until(
    () => find("Primary bot for imports")?.textContent?.trim() === "Birch",
    "Primary bot wasn't remembered"
  );
  if (input()?.value) throw new Error("Previous import text persisted");
  await click("Cancel");
  render("empty", []);
  await until(() => find("Start import")?.disabled, "Import without an active bot was enabled");
  console.log(
    "FIXTURE_RESULT " +
      JSON.stringify({
        reports: [
          "General settings copies a prompt, selects an active bot, retries once and opens its direct chat",
          "Remembers only the destination and disables import without a bot",
        ],
      })
  );
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error) }));
}
