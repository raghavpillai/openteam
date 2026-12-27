import { createRoot } from "react-dom/client";
import type { RemoteAccessRequest, WebhookIngressStatus } from "@openteam/contracts/tailscale";
import type { RoutineWebhookAddress } from "@openteam/contracts";
import { API_BASE } from "../../src/renderer/client/http";
import { api } from "../../src/renderer/client/openteam-api";
import { SettingsPanel } from "../../src/renderer/components/openteam/settings/panel";
import "../../src/renderer/styles.css";

const none = { enabled: false, verified: false, publicUrl: null, issue: null };
const tunnels: WebhookIngressStatus = {
  supported: true,
  funnel: { ...none },
  cloudflare: { ...none },
};
const serve = {
  enabled: true,
  publicUrl: "https://fixture.tailnet.ts.net",
  backendUrl: "http://127.0.0.1:8787",
  httpsPort: "443",
  hostname: "fixture.tailnet.ts.net",
  route: "matching",
  ownership: "openteam",
  issue: null,
  verified: true,
  managedRoutes: 1,
};
const copies: string[] = [];
const cloudflareInstallToken = "fixture-valid-connector-token-payload";
const rejectedToken = "injected-failing-token-for-cloudflare";
let rotationRejected = false;
let failAddressWrite = false;
let funnelConnections = 0;
let requiresFunnelApproval = true;
const approvalUrl = "https://login.tailscale.com/f/funnel?node=fixture";
let deliveryAddress: RoutineWebhookAddress | null = null;
Object.defineProperty(navigator, "clipboard", {
  value: {
    writeText: async (value: string) => {
      copies.push(value);
    },
  },
});
Object.assign(window, {
  openteam: {
    versions: { app: "0.0.21" },
    auth: {},
    computer: {
      get: async () => null,
      network: async () => null,
    },
    tailscale: {
      request: async (request: RemoteAccessRequest) => {
        if (!request.sshHost) return { canManage: false, status: null, message: null };
        if (request.provider !== "funnel" && request.provider !== "cloudflare")
          return { canManage: true, status: serve, message: null };
        if (request.action === "enable") {
          if (request.provider === "funnel") {
            if (requiresFunnelApproval) throw new Error(`Enable Funnel for this node in your tailnet policy, then retry. ${approvalUrl}`);
            funnelConnections++;
          }
          if (request.provider === "cloudflare") {
            if (request.token === rejectedToken) {
              rotationRejected = true;
              throw new Error("Cloudflare could not connect with the replacement token.");
            }
            if (
              request.token !== cloudflareInstallToken ||
              request.hostname !== "hooks.example.com"
            )
              throw new Error("The install command and HTTPS URL were not parsed.");
          }
          tunnels[request.provider] = {
            enabled: true,
            verified: true,
            issue: null,
            publicUrl:
              request.provider === "cloudflare"
                ? `https://${request.hostname}`
                : `https://fixture.tailnet.ts.net:${request.httpsPort}`,
          };
        }
        if (request.action === "disable") tunnels[request.provider] = { ...none };
        return { canManage: true, status: structuredClone(tunnels), message: null };
      },
    },
  },
});
Object.assign(api, {
  browserNetwork: async () => null,
  browserNetworkEgress: async () => null,
  computerDisplay: async () => ({ width: 1280, height: 800 }),
  computerBrowser: async () => ({ idleCloseMinutes: 0 }),
  computerMemory: async () => ({ computerMemoryGb: 16, desktopMemoryGb: null }),
  machines: async () => [],
  systemActivity: async () => ({
    sampledAt: new Date().toISOString(),
    cpuPercent: 12,
    memoryPercent: 34,
    diskPercent: 56,
  }),
  systemVersion: async () => ({ releaseVersion: "0.0.21" }),
  serverUpdateStatus: async () => null,
  routineWebhookAddress: async () => deliveryAddress,
  setRoutineWebhookAddress: async (input: Parameters<typeof api.setRoutineWebhookAddress>[0]) => {
    if (failAddressWrite) {
      failAddressWrite = false;
      throw new Error("Fixture temporarily could not save the address");
    }
    if (input.origin) deliveryAddress = { origin: input.origin, provider: input.provider };
    else if (deliveryAddress?.provider === input.provider) deliveryAddress = null;
    return deliveryAddress;
  },
});

const until = async <T,>(condition: () => T | undefined | null | false, message: string) => {
  const deadline = performance.now() + 6_000;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const activePage = () => document.querySelector<HTMLElement>("[data-server-page]:not([inert])");
const seePage = (title: string) =>
  until(() => activePage()?.querySelector("h2")?.textContent === title, `Missing page: ${title}`);
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (element) =>
      (element.getAttribute("aria-label") ?? element.textContent?.trim()) === label &&
      !element.disabled &&
      !element.closest("[inert]")
  );
const click = async (label: string) => {
  const element = await until(() => button(label), `Missing button: ${label}`);
  element.focus();
  element.click();
};
const see = (value: string) =>
  until(() => activePage()?.textContent?.includes(value), `Missing text: ${value}`);
const input = async (selector: string, value: string) => {
  const field = await until(
    () => document.querySelector<HTMLInputElement>(selector),
    `Missing input: ${selector}`
  );
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};
const openSelect = async (selector: string) => {
  const trigger = await until(() => activePage()?.querySelector<HTMLButtonElement>(
    `button[role="combobox"]:not(:disabled)${selector}`
  ), `Select trigger is missing: ${selector}`);
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  return until(() => document.querySelector<HTMLElement>('[role="listbox"]'), "Select menu did not open");
};
const chooseOption = async (list: HTMLElement, name: string) => {
  const option = await until(() => Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'))
    .find((item) => item.textContent?.trim() === name), `Missing option: ${name}`);
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => !list.isConnected, "Select menu did not close");
};
const providerSelector = '[aria-label="Webhook delivery provider"]';

try {
  const root = createRoot(document.getElementById("root")!);
  root.render(<SettingsPanel open onOpenChange={() => {}} />);
  await click("Server");
  await seePage("Server");
  await see("Connected server");
  if (
    !document.querySelector('[data-settings-view="server"][aria-current="page"]') ||
    document.querySelector('[data-settings-view="webhooks"]')
  )
    throw new Error("Webhooks must open under Server");
  for (const section of [
    "Webhooks",
    "Remote access",
    "Connected computers",
    "Computer network",
    "Advanced",
  ]) {
    if (!button(section) || button(section)?.hasAttribute("aria-expanded"))
      throw new Error(`${section} must be a navigation row`);
  }
  await see("CPU 12% · RAM 34% · Disk 56%");
  if (document.querySelector('[aria-label="Webhook delivery provider"]'))
    throw new Error("Collapsed Webhooks displayed provider controls");
  await click("Copy server address");
  await see("Copied");
  if (!copies.includes(API_BASE)) throw new Error("The connected server address was not copied");

  await click("Webhooks");
  await seePage("Webhooks");
  if (document.activeElement !== activePage()?.querySelector("h2"))
    throw new Error("Forward navigation did not focus its page title");
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const getFrames = (element: Element | null) =>
      element
        ?.getAnimations()
        .flatMap((animation) =>
          (animation.effect as KeyframeEffect).getKeyframes().map((frame) => frame.transform)
        );
    if (!getFrames(activePage())?.includes("translateX(100%)"))
      throw new Error("The child page must slide in from the right");
    await click("Back to Server");
    await seePage("Server");
    if (
      !getFrames(document.querySelector('[data-server-page="webhooks"][inert]'))?.includes(
        "translateX(100%)"
      )
    )
      throw new Error("Back must slide the child page out to the right");
    if (document.activeElement !== button("Webhooks"))
      throw new Error("Back did not restore focus");
    await click("Webhooks");
    await seePage("Webhooks");
  }
  const providers = await until(() => activePage()?.querySelector(providerSelector), "Provider choices are missing");
  const providerButtons = Array.from(providers.querySelectorAll("button"));
  const providerNames = providerButtons.map((choice) => choice.getAttribute("aria-label"));
  if (JSON.stringify(providerNames) !== '["Tailscale Funnel","Cloudflare Tunnel"]')
    throw new Error("Only managed tunnel providers should be available");
  await until(() => providerButtons.every((choice) => [...choice.querySelectorAll("img")].some((image) => image.naturalWidth > 0)), "Provider logos did not load");
  await click("Tailscale Funnel");
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    !activePage()?.querySelector(".webhook-setup-enter")?.getAnimations().length)
    throw new Error("Provider instructions did not animate in");
  await click("Connect over SSH");
  await until(
    () => document.activeElement?.getAttribute("aria-label") === "SSH host alias",
    "Webhook setup did not focus the SSH alias in Remote access"
  );
  await input('input[aria-label="SSH host alias"]', "fixture-vps");
  await click("Connect");
  await see("Managing fixture-vps over SSH");
  await click("Back to Webhooks");
  await seePage("Webhooks");
  if (
    button("Tailscale Funnel")?.getAttribute("aria-pressed") !== "true"
  )
    throw new Error("Returning from SSH changed the provider selection");
  const ports = await openSelect('[aria-labelledby="webhook-funnel-port"]');
  const privatePort = Array.from(ports.querySelectorAll('[role="option"]'))
    .find((port) => port.textContent?.trim() === "443 (private Serve)");
  if (privatePort?.getAttribute("aria-disabled") !== "true")
    throw new Error("Serve's private port was selectable for Funnel");
  await chooseOption(ports, "8443");
  failAddressWrite = true;
  await click("Connect Funnel");
  const approval = await until(() => [...(activePage()?.querySelectorAll("a") ?? [])]
    .find((link) => link.textContent?.includes("Approve in Tailscale")), "Missing Funnel approval link");
  if (approval.href !== approvalUrl) throw new Error("Funnel approval did not link to Tailscale");
  approval.addEventListener("click", (event) => event.preventDefault(), { once: true });
  approval.click();
  requiresFunnelApproval = false;
  window.dispatchEvent(new Event("focus"));
  await seePage("Webhooks");
  await see("https://fixture.tailnet.ts.net:8443");
  await see("OpenTeam couldn’t save it");
  await click("Use this tunnel");
  await until(() => deliveryAddress?.provider === "funnel", "Verified Funnel address was not saved");
  if (funnelConnections !== 1) throw new Error("Retrying the address reconfigured Funnel");
  await click("Cloudflare Tunnel");
  await see("Publish a hostname in Cloudflare");
  await see("Connect the tunnel in OpenTeam");
  await click("Copy origin");
  await input('input[placeholder="hooks.example.com"]', "https://hooks.example.com");
  await input(
    'input[type="password"]',
    `sudo cloudflared service install ${cloudflareInstallToken}`
  );
  await click("Connect Cloudflare");
  await seePage("Webhooks");
  await until(() => deliveryAddress?.origin === "https://hooks.example.com", "Verified Cloudflare address was not saved");
  await click("Manage Cloudflare Tunnel");
  await input('input[type="password"]', rejectedToken);
  await click("Apply Cloudflare settings");
  await see("Cloudflare could not connect with the replacement token");
  if (!rotationRejected || !activePage()?.textContent?.includes("https://hooks.example.com"))
    throw new Error("Error hid the still-working tunnel");
  tunnels.cloudflare.verified = false;
  await click("Check connections");
  await until(() => button("Apply Cloudflare settings"), "Cloudflare repair settings were not available");
  if (deliveryAddress?.provider !== "cloudflare" || button("Use this tunnel") ||
    !copies.includes("http://webhook-gateway:8789") || activePage()?.querySelector("details"))
    throw new Error("Webhook settings should only manage the selected tunnel");
  failAddressWrite = true;
  await click("Disconnect Cloudflare Tunnel");
  await see("OpenTeam couldn’t clear its saved address");
  await click("Clear saved tunnel");
  await until(() => deliveryAddress === null, "Disconnected tunnel address could not be cleared");
  await click("Back to Server");
  await seePage("Server");
  await see("CPU 12% · RAM 34% · Disk 56%");
  await click("Connected computers");
  await seePage("Connected computers");
  await see("Open the OpenTeam desktop app on a computer and sign in to add it here.");
  await click("Back to Server");
  await click("Computer network");
  await seePage("Computer network");
  await see("Connection test");
  await click("Back to Server");
  await click("Advanced");
  await seePage("Advanced");
  await see("Connect a bridge manually");
  // The saved memory limits, each in its own menu.
  for (const [label, value] of [["Computer memory", "16 GB"], ["Memory per desktop", "Automatic"]] as const)
    await until(() => button(label)?.textContent?.trim() === value, `Missing memory setting: ${label} = ${value}`);
  await click("Server");
  await seePage("Server");

  root.render(
    <SettingsPanel open onOpenChange={() => {}} target={{ anchor: "browser-network", nonce: 2 }} />
  );
  await seePage("Computer network");
  await see("Connection test");
  root.render(
    <SettingsPanel open onOpenChange={() => {}} target={{ anchor: "tailscale-https", nonce: 3 }} />
  );
  await seePage("Remote access");
  await see("Managing fixture-vps over SSH");
  root.render(
    <SettingsPanel open onOpenChange={() => {}} target={{ anchor: "webhook-delivery", nonce: 4 }} />
  );
  await seePage("Webhooks");
  await click("Back to Server");
  await seePage("Server");

  const matchMedia = window.matchMedia;
  window.matchMedia = (query) => {
    const media = matchMedia.call(window, query);
    if (query === "(prefers-reduced-motion: reduce)") {
      Object.defineProperty(media, "matches", { value: true });
    }
    return media;
  };
  try {
    await click("Advanced");
    await seePage("Advanced");
    if (activePage()?.getAnimations().length) throw new Error("Reduced motion animated the page");
    await click("Back to Server");
    await seePage("Server");
    if (document.activeElement !== button("Advanced"))
      throw new Error("Reduced motion back did not restore focus");
  } finally {
    window.matchMedia = matchMedia;
  }
  console.log(
    "FIXTURE_RESULT " +
      JSON.stringify({
        reports: [
          "Compact Server settings with live CPU, RAM, and disk usage visible by default",
          "Forward and back slide in opposite directions and move keyboard focus",
          "Reduced motion switches pages without sliding",
          "Network, Tailscale, and webhook links open their nested pages",
          "The branded provider choices animate and preserve selection through SSH setup",
          "Funnel resumes after the user opens the Tailscale approval link and returns",
          "Distinct Serve and Funnel ports, Cloudflare origin copy, and install command paste",
          "Cloudflare token failure preserves the working URL",
          "A tunnel address can be saved or cleared after a settings outage without reconfiguring the tunnel",
        ],
      })
  );
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error) }));
}
