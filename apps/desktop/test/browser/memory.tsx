import type { BotMemoryEntry } from "@openteam/contracts";
import { createRoot } from "react-dom/client";
import { mobileFixture } from "../../../ios/scripts/fixtures/snapshot";
import { api } from "../../src/renderer/client/openteam-api";
import { Inspector } from "../../src/renderer/components/openteam/inspector";
import "../../src/renderer/styles.css";

const report = (result: object) => console.log(`FIXTURE_RESULT ${JSON.stringify(result)}`);
window.fetch = async () => {
  throw new Error("Network disabled in memory fixture");
};
const bot = mobileFixture.bots[0];
if (!bot) throw new Error("The fixture needs a bot");
const project = "/bot/workstream/green-finch";
const content = "Print the İstanbul report on recycled paper.";
const createdAt = Date.UTC(2026, 8, 28);
let entries: BotMemoryEntry[] = [
  { id: "first", content, path: project, origin: "dream", kind: "log", createdAt },
  { id: "second", content: "Lead with decisions.", path: "/bot/rules", kind: "profile", createdAt },
];
const list = () => ({ botId: bot.id, memories: entries, limit: 1000, total: entries.length });
let attempts = 0;
Object.assign(api, {
  routines: async () => [],
  botMemories: async () => list(),
  deleteBotMemory: async (id: string, fact: string) => {
    if (id !== bot.id || fact !== "first") throw new Error("Unexpected memory");
    if (++attempts === 1) throw new Error("Simulated outage");
    entries = entries.filter((entry) => entry.id !== fact);
    return list();
  },
  clearBotMemories: async (id: string) => {
    if (id !== bot.id || entries.length !== 1) throw new Error("Unexpected clear");
    entries = [];
    return list();
  },
});

async function waitFor<T>(find: () => T | null | undefined | false, label: string) {
  for (let i = 0; i < 300; i++) {
    const value = find();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Missing ${label}. Rendered: ${document.body.innerText}`);
}
const click = async (label: string, root = "") => {
  const button = await waitFor(
    () =>
      [...document.querySelectorAll<HTMLButtonElement>(`${root} button`)].find(
        (item) => !item.disabled && item.textContent?.trim() === label
      ),
    label
  );
  button.click();
};
const text = (phrase: string) => waitFor(() => document.body.innerText.includes(phrase), phrase);
const alert = '[role="alertdialog"]';

async function run() {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing fixture root");
  const channel = mobileFixture.channels.find(
    (room) => room.kind === "bot_dm" && room.members.some((member) => member.botId === bot.id)
  );
  if (!channel) throw new Error("The fixture needs the bot's direct chat");
  const unused = () => {
    throw new Error("Unexpected inspector action");
  };
  createRoot(root).render(
    <Inspector
      channel={channel}
      botById={new Map([[bot.id, bot]])}
      active
      screenEnabled={false}
      mode="summary"
      onEnableScreen={unused}
      onModeChange={unused}
      onUpdateBot={unused}
      onRetryBot={unused}
      onOpenTeam={unused}
      onSetGroupAvatar={unused}
      onSetMembers={unused}
      onUpdateGroupProfile={unused}
      onOpenRoutine={unused}
      onRoutineSectionFocused={unused}
      onDraftRoutinePrompt={unused}
    />
  );
  await click("Memories", '[aria-label="Conversation details"]');
  await text("2 saved memories");
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search memories"]');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!input || !set) throw new Error("Missing memory search");
  set.call(input, "istanbul");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(
    () => document.querySelectorAll('[role="dialog"] li').length === 1,
    "filtered list"
  );
  const item = document.querySelector<HTMLButtonElement>('[role="dialog"] li button');
  if (!item) throw new Error("Missing detail link");
  item.click();
  await text("All memories");
  await text(`${project} · Saved by a dream · 2026-09-28`);
  await click("Delete memory");
  await click("Cancel", alert);
  await waitFor(() => !document.querySelector(alert), "cancelled dialog");
  if (attempts) throw new Error("Cancel removed a memory");
  await click("Delete memory");
  await click("Delete memory", alert);
  await text("Could not delete memories");
  await click("Delete memory", alert);
  await text("1 saved memory");
  await text("No matching memories.");
  await click("Clear memories");
  await text("Shared user memories stay.");
  await click("Clear all memories", alert);
  await text("No saved memories yet.");
  if (entries.length || attempts !== 2) throw new Error("Unexpected deletion count");
  report({
    reports: ["Memories dialog, search, dream provenance, cancel, failure, retry and clear"],
  });
}

run().catch((error) => report({ error: error.message, stack: error.stack }));
