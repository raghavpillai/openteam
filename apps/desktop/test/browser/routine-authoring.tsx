import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import type { ChannelMessageView, RoutineExecutionView, RoutineWebhookAddress, RoutineWebhookView } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { emptySidebarPreferences } from "@openteam/contracts/client-preferences";
import type { RemoteAccessRequest, WebhookTunnelStatus } from "@openteam/contracts/tailscale";
import { mobileFixture } from "../../../ios/scripts/fixtures/snapshot";
import App from "../../src/renderer/App";
import { api, openTeamClient } from "../../src/renderer/client/openteam-api";
import "../../src/renderer/styles.css";

const channel = mobileFixture.channels[0]!;
const routine = {
  id: "routine-qa", folder: "vendor-replies", name: "Vendor replies",
  prompt: "Summarize vendor replies.", enabled: false, revision: 1,
  schedule: "Event: email", schedules: [], scheduleKind: "event",
  trigger: { type: "email", mailboxId: "173f15c2-831c-4a6e-8bf0-17637ccedd5b", inbox: "agent@example.test" },
};
const timed = {
  ...routine,
  id: "routine-timed", folder: "morning-check", name: "Morning check",
  enabled: true, schedule: "6 8-19 * * *", schedules: ["6 8-19 * * *"], scheduleKind: "cron",
  trigger: { type: "cron", schedule: "6 8-19 * * *" },
};
const webhookRoutine = { ...routine, id: "routine-webhook", name: "Build webhook", enabled: true,
  trigger: { type: "webhook" } };
const messageRoutine = {
  ...routine, id: "routine-imessage", name: "Family dinner", enabled: true,
  iMessageMachines: [{ machineId: "mac-fixture", label: "Kitchen Mac", supportsIncomingIMessages: true }],
  prompt: "Suggest a time for dinner in this chat.", schedule: "Event: imessage", trigger: {
    type: "imessage", machineId: "mac-fixture", chatGuid: "iMessage;+;chat".padEnd(132, "4"),
    from: ["+15555550101", "alex@example.test"], contains: "dinner plans",
  },
};
const messageRun: RoutineExecutionView = {
  id: "message-run", routineId: messageRoutine.id, runId: null, kind: "scheduled", status: "completed",
  scheduledFor: "2026-12-09T13:01:00.000Z", createdAt: "2026-12-09T13:01:00.000Z",
  enqueuedAt: null, startedAt: null, completedAt: null, skipReason: null, error: null,
};
const routineMessages: ChannelMessageView[] = [
  {
    id: "routine-help", sequence: "10", channelId: channel.id, sender: "assistant",
    senderBotId: mobileFixture.bots[0]!.id, sourceRunId: null, metadata: {},
    content: "Manage saved instructions under [Routines](openteam://app/v1/routines).",
    createdAt: "2026-12-09T13:00:00.000Z",
  },
  {
    id: "routine-created", sequence: "11", channelId: channel.id, sender: "system",
    senderBotId: null, sourceRunId: null, content: "",
    metadata: { type: "event", event: {
      type: "automation-changed", action: "created", automationId: routine.id, automationName: routine.name,
    } },
    createdAt: "2026-12-09T13:00:03.000Z",
  },
  {
    id: "webhook-created", sequence: "12", channelId: channel.id, sender: "system",
    senderBotId: null, sourceRunId: null, content: "",
    metadata: { type: "event", event: { type: "automation-changed", action: "created",
      automationId: webhookRoutine.id, automationName: webhookRoutine.name, webhook: true } },
    createdAt: "2026-12-09T13:00:04.000Z",
  },
];
let savedRoutine = routine;
let webhookAddress: RoutineWebhookAddress | null = null;
let lastDelivery: RoutineWebhookView["lastDelivery"] = null;
const recentDeliveries: RoutineWebhookView["recentDeliveries"] = [];
const showDelivery = (delivery: NonNullable<RoutineWebhookView["lastDelivery"]>) => {
  lastDelivery = delivery;
  recentDeliveries.unshift({ ...delivery, id: String(recentDeliveries.length + 1), previousCredentials: false });
};
const funnelOrigin = "https://fixture.tailnet.ts.net:8443";
const offline: WebhookTunnelStatus = { enabled: false, verified: false, publicUrl: null, issue: null };
let funnel = offline;
Object.assign(window, {
  openteam: {
    versions: { app: "0.0.21" },
    onNotificationClick: () => () => {},
    notifications: { setVisibleChannel: () => {}, sync: () => {} },
    updates: { status: async () => ({ status: "idle" }), onClientProgress: () => () => {} },
    auth: {},
    computer: { get: async () => null },
    tailscale: {
      request: async (request: RemoteAccessRequest) => {
        if (request.provider !== "funnel") return { canManage: true, status: null, message: null };
        if (request.action === "enable") {
          if (request.httpsPort !== "8443") throw new Error("Funnel should use its default port");
          funnel = { enabled: true, verified: true, publicUrl: funnelOrigin, issue: null };
        }
        return { canManage: true, status: { supported: true, funnel, cloudflare: offline }, message: null };
      },
    },
  },
});
const copied: string[] = [];
let clipboardAvailable = true;
Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value: string) => {
  if (!clipboardAvailable) throw new Error("Clipboard permission denied");
  copied.push(value);
} } });
const toggles: boolean[] = [];
const mutations: string[] = [];
const unexpectedMutation = (method: string) => async () => {
  mutations.push(method);
  throw new Error(`Unexpected mutation: ${method}`);
};

localStorage.setItem("openteam:selected-channel", channel.id);
const inspection = new URLSearchParams(location.search).get("inspect");
if (!inspection) {
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
}
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method !== "GET" && /\/(routines|messages)(\/|$)/.test(url.pathname)) {
    mutations.push(`${method} ${url.pathname}`);
  }
  return Response.json({});
};
openTeamClient.listenForEvents = async (_after, handlers, signal) => {
  handlers.onOpen?.();
  await new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
};
Object.assign(api, {
  bootstrap: async () => ({ ...mobileFixture, cursor: "1", capabilities: CLIENT_CAPABILITIES,
    latestMessages: routineMessages, activeRuns: [] }),
  rootSettings: async () => ({ valid: true, settings: { sidebarPreferences: emptySidebarPreferences() } }),
  activeAgent: async () => ({ activeAgentId: null }),
  setActiveAgent: async () => ({}),
  updateUserTimeZone: async () => ({}),
  pluginComposer: async () => ({ items: [] }),
  plugins: async () => [],
  routine: async (id: string) => id === timed.id ? timed : id === webhookRoutine.id ? webhookRoutine : id === messageRoutine.id ? messageRoutine : savedRoutine,
  routineWebhookAddress: async () => webhookAddress,
  setRoutineWebhookAddress: async (input: RoutineWebhookAddress) => (webhookAddress = input),
  routineWebhook: async (id: string) => id === webhookRoutine.id ? {
    url: webhookAddress ? webhookAddress.origin + "/api/v0/automation-hooks/fixture-private-link" : null,
    mode: "url", signingKey: null, lastDelivery, recentDeliveries,
    filterDescriptions: ['"status" equals "failed"'],
  } : null,
  routines: async (ownerId: string) => ownerId === mobileFixture.bots[0]!.id ? [savedRoutine, timed, messageRoutine] : [],
  routineExecutions: async (id: string) => id === messageRoutine.id
    ? [messageRun, { ...messageRun, id: "message-manual-run", kind: "test" }]
    : [],
  search: async (query: string) => ({ query, results: query ? [{
    kind: "routine", id: `routine:${routine.id}`, title: routine.name, subtitle: channel.name,
    channelId: channel.id, botId: mobileFixture.bots[0]!.id, messageId: null, url: null,
    createdAt: routineMessages[1]!.createdAt,
  }] : [] }),
  setRoutineEnabled: async (current: typeof routine, enabled: boolean) => {
    if (current.id !== savedRoutine.id || current.revision !== savedRoutine.revision)
      throw new Error("The switch sent the wrong routine or revision");
    toggles.push(enabled);
    savedRoutine = { ...savedRoutine, enabled, revision: savedRoutine.revision + 1 };
    return savedRoutine;
  },
  deleteRoutine: unexpectedMutation("deleteRoutine"),
  sendMessage: unexpectedMutation("sendMessage"),
  sendChannelMessage: unexpectedMutation("sendChannelMessage"),
  channelState: async (id: string) => ({
    channelId: id, revision: "1", channelRounds: [], runs: [], runItems: [], subagents: [],
    truncated: { runs: false, runItems: false, subagents: false, channelRounds: false },
  }),
  channelHistory: async (id: string) => ({
    channelId: id, revision: "1", messages: id === channel.id ? routineMessages : [],
    threadContext: [], threadContextTruncated: false,
    hasMore: false, beforeSequence: null,
  }),
});

const findButton = (name: string) => [...document.querySelectorAll("button")].find(
  (button) => button.getClientRects().length > 0 && !button.closest("[inert]") &&
    (button.getAttribute("aria-label") === name || button.textContent?.trim().startsWith(name))
);
async function waitFor<T>(description: string, query: () => T | undefined | null | false): Promise<T> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    const result = query();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
const click = async (name: string) => (await waitFor(name, () => findButton(name))).click();
const editor = () => document.querySelector<HTMLElement>("[data-prompt-editor] [contenteditable=true]");
const question = "What's a routine and how do I set one up?";
const edit = 'Change the routine "Vendor replies" (folder vendor-replies) so it';
const panelOpen = () => Boolean(document.querySelector('[aria-label="Conversation details"][aria-hidden="false"]'));
const reports: string[] = [];

try {
  createRoot(document.getElementById("root")!).render(<StrictMode><Toaster /><App /></StrictMode>);
  if (inspection) {
    await click("Open Routines");
    if (inspection === "detail") await click(messageRoutine.name);
    // Leave the real renderer open for manual inspection.
    await new Promise<void>(() => {});
  }
  await click("Connect webhook delivery");
  await click("Tailscale Funnel");
  await click("Connect Funnel");
  await waitFor("the verified Funnel was saved automatically", () => webhookAddress?.origin === funnelOrigin);
  const webhookDetails = await waitFor("return to the original routine", () => {
    const detail = document.querySelector("[data-routine-detail]");
    return detail?.textContent?.includes("Build webhook") && detail.textContent.includes("Waiting for first delivery") && detail;
  });
  const copyWebhook = await waitFor("copy button inside the routine", () =>
    [...webhookDetails.querySelectorAll("button")].find((button) => button.textContent === "Copy webhook URL")
  );
  copyWebhook.click();
  await waitFor("the private URL was copied", () =>
    copied.includes(funnelOrigin + "/api/v0/automation-hooks/fixture-private-link"));
  await waitFor("the copy success toast", () =>
    document.querySelector('[data-sonner-toast][data-type="success"]')?.textContent?.includes("Webhook URL copied"));
  clipboardAvailable = false;
  copyWebhook.click();
  await waitFor("the copy error toast", () =>
    document.querySelector('[data-sonner-toast][data-type="error"]')?.textContent?.includes("Couldn’t copy to clipboard"));
  clipboardAvailable = true;
  reports.push("Copying a webhook URL confirms success or clipboard failure in a toast");
  const webhookCondition = [...webhookDetails.querySelectorAll("p")].find((label) => label.textContent === "Run only when");
  if (webhookCondition?.nextElementSibling?.textContent !== '"status" equals "failed"')
    throw new Error("The webhook routine did not explain the exact condition that starts a run");
  if (document.body.textContent?.includes("fixture-private-link")) throw new Error("Webhook credential was rendered in chat");
  showDelivery({ at: new Date().toISOString(), status: "filtered", filterReason: "field_missing", runStatus: null });
  await waitFor("the latest delivery", () => webhookDetails.textContent?.includes("Filtered out"));
  showDelivery({ at: new Date().toISOString(), status: "failed", failure: "invalid_json", runStatus: null });
  await waitFor("the rejection and how to recover", () =>
    webhookDetails.textContent?.includes("Invalid JSON") &&
    webhookDetails.textContent.includes("Send a valid JSON body or leave it empty."));
  showDelivery({ at: new Date().toISOString(), status: "queued", runStatus: "failed" });
  await waitFor("the failed execution", () => webhookDetails.textContent?.includes("Run failed"));
  showDelivery({ at: new Date().toISOString(), status: "duplicate", runStatus: "completed" });
  await waitFor("the duplicate retry", () => webhookDetails.textContent?.includes("Last delivery · Duplicate retry"));
  const history = await waitFor("the delivery history", () =>
    Array.from(webhookDetails.querySelectorAll<HTMLElement>("summary")).find((summary) => summary.textContent === "Delivery history"));
  history.click();
  const entries = Array.from(webhookDetails.querySelectorAll('[aria-label="Recent webhook deliveries"] li'));
  if (entries.length !== 4 || !entries[2]?.textContent?.includes("Invalid JSON") ||
    !entries[3]?.textContent?.includes("missing a field"))
    throw new Error("The latest retry hid an earlier webhook outcome");
  await click("Close routine");
  reports.push("The routine opens one-time connection setup, returns to its own URL, and shows delivery status");

  const confirmation = await waitFor("the Created routine card", () => findButton("Open routine Vendor replies"));
  confirmation.click();
  await waitFor("the dialog opened from chat", () => document.querySelector('[role="dialog"][data-routine-detail] h2')?.textContent === routine.name);
  if (panelOpen()) throw new Error("Opening from chat should not reveal the Activity panel");
  await click("Close routine");
  await waitFor("focus restored to the confirmation", () => document.activeElement === confirmation);
  reports.push("The chat confirmation opens the shared dialog and closing restores focus");

  await click("Open Routines");
  const list = await waitFor("the saved trigger labels", () => {
    const list = document.querySelector("[data-routines-list]");
    return list?.textContent?.includes("Every hour") && list.textContent.includes("Paused · Email to agent@example.test") && list;
  });
  await waitFor("the Activity section focused by the chat link", () => document.activeElement === list);
  if (findButton("Memories")) throw new Error("Bot memory should be managed in chat, outside the Activity panel");
  if (findButton("Create a routine")) throw new Error("Create should be suggested only in the empty Activity view");
  const resume = await waitFor("a paused row with its own switch", () => findButton("Resume Vendor replies"));
  if (!resume.matches('[role="switch"][aria-checked="false"]'))
    throw new Error("Pause and resume must be exposed as a separate switch");
  resume.click();
  await waitFor("the resumed switch", () => findButton("Pause Vendor replies")?.getAttribute("aria-checked") === "true");
  if (document.querySelector("[data-routine-detail]")) throw new Error("The row switch opened details");
  if (!list.textContent?.includes("Email to agent@example.test")) throw new Error("The trigger label was lost");
  reports.push("Routine rows keep readable triggers visible and resume without opening details");

  const messageRow = await waitFor("the compact iMessage row", () => findButton(messageRoutine.name));
  if (!messageRow.textContent?.includes("Incoming iMessage") || messageRow.textContent.includes(messageRoutine.trigger.chatGuid))
    throw new Error("The list should show the trigger type and keep identifiers in details");
  messageRow.click();
  const messageDetail = await waitFor("iMessage details", () => {
    const dialog = document.querySelector("[data-routine-detail]");
    return dialog?.textContent?.includes("Waiting for an iMessage") && dialog;
  });
  for (const field of ["Kitchen Mac", "From", "Chat identifier", "Contains", messageRoutine.trigger.chatGuid, "dinner plans"]) {
    if (!messageDetail.textContent?.includes(field)) throw new Error(`Missing iMessage detail: ${field}`);
  }
  await waitFor("distinct automatic and manual run labels", () =>
    messageDetail.querySelector('[aria-label="Automatic run"]') &&
    messageDetail.querySelector('[aria-label="Manual run"]')
  );
  const chatDetails = [...messageDetail.querySelectorAll("details")].find(
    details => details.querySelector("summary")?.textContent?.trim() === "Chat identifier"
  );
  if (!chatDetails || chatDetails.open) throw new Error("The chat identifier should start collapsed");
  chatDetails.querySelector("summary")?.click();
  const rules = [...messageDetail.querySelectorAll("dd"), ...chatDetails.querySelectorAll("p")];
  if (rules.some(rule => rule.scrollWidth > rule.clientWidth + 1))
    throw new Error("An iMessage trigger field overflowed");
  await click("Close routine");
  await waitFor("focus restored to the iMessage row", () => document.activeElement === messageRow);
  reports.push("iMessage shows a compact list row, readable filters, accessible run labels, and restored focus");


  const priorDraft = "Keep this draft";
  const input = await waitFor("the chat composer", editor);
  input.focus();
  document.execCommand("insertText", false, priorDraft);
  await click("Vendor replies");
  const detail = await waitFor("the trigger and next run", () => {
    const panel = document.querySelector("[data-routine-detail]");
    return panel?.matches('[role="dialog"]') && panel.textContent?.includes("Waiting for an event") &&
      panel.textContent.includes("Email to agent@example.test") && panel;
  });
  if (!panelOpen()) throw new Error("The routine dialog replaced the Activity panel");
  const instructions = detail.querySelector("details");
  if (!instructions || instructions.open) throw new Error("Instructions should start collapsed");
  instructions.querySelector("summary")?.click();
  await waitFor("the expanded instructions", () => instructions.open && instructions.querySelector("p")?.textContent === routine.prompt);
  await click("Pause");
  await waitFor("the paused next run", () =>
    [...detail.querySelectorAll("dd")].some((value) => value.textContent === "Paused")
  );
  if (JSON.stringify(toggles) !== "[true,false]") throw new Error("Expected one resume and one pause");
  await click("Delete");
  await waitFor("the delete confirmation", () => document.querySelector('[role="alertdialog"]'));
  await click("Cancel");
  await waitFor("the closed confirmation", () => !document.querySelector('[role="alertdialog"]'));
  reports.push("Details show trigger and next run, expand instructions, pause, and confirm deletion");

  await click("Edit");
  await waitFor("the focused edit draft with the existing text preserved", () =>
    !document.querySelector("[data-routine-detail]") &&
    editor()?.textContent?.includes(priorDraft) && editor()?.textContent?.includes(edit) &&
    document.activeElement === editor()
  );
  reports.push("Edit dismisses the dialog and appends the draft in the original chat");

  await click("Ops");
  if (!panelOpen()) await click("View conversation details");
  await waitFor("the empty routine suggestion", () => document.querySelector("[data-routine-suggestion]"));
  await click("Create a routine");
  await waitFor("the focused setup draft", () =>
    editor()?.textContent?.trim() === question && document.activeElement === editor()
  );
  await click("Hide routine suggestion");
  await waitFor("the hidden suggestion", () => !document.querySelector("[data-routine-suggestion]"));
  if (mutations.length) throw new Error(`Drafting sent unexpected requests: ${mutations.join(", ")}`);
  reports.push("The empty Activity panel offers a dismissible Create shortcut and its draft stays unsent");

  await click("Search");
  const search = await waitFor("the search input", () => document.querySelector<HTMLInputElement>('input[aria-label="Search"]'));
  search.focus();
  document.execCommand("insertText", false, routine.name);
  const result = await waitFor("the routine search result", () =>
    [...document.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(
      (option) => option.textContent?.includes(routine.name)
    )
  );
  result.click();
  await waitFor("search to focus the owning bot’s routine list", () => {
    const focus = document.activeElement;
    return focus?.matches("[data-routines-list]") && focus.textContent?.includes(routine.name);
  });
  if (document.querySelector("[data-routine-detail]")) throw new Error("Search opened the dialog instead of the Activity section");
  reports.push("A routine search result switches to its bot and focuses the Activity list");
  console.log("FIXTURE_RESULT " + JSON.stringify({ reports }));
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error), reports }));
}
