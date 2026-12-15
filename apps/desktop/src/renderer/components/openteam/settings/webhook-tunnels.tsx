import { Check, CheckCircle2, Copy, ExternalLink, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { RoutineWebhookAddress } from "@openteam/contracts";
import {
  funnelPorts,
  isWebhookHostname,
  type WebhookIngressStatus,
  type WebhookTunnelProvider,
} from "@openteam/contracts/tailscale";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import cloudflareMark from "../../../assets/webhook-providers/cloudflare.svg?url";
import tailscaleDark from "../../../assets/webhook-providers/tailscale-dark.svg?url";
import tailscaleLight from "../../../assets/webhook-providers/tailscale-light.svg?url";
import { API_BASE } from "../../../client/http";
import { api } from "../../../client/openteam-api";
import { routineWebhookChanged } from "../routine-webhook";
import { SettingsSelectContent } from "./select-content";
import {
  SettingsGroup,
  SettingsRow,
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsSelect,
} from "./ui";

const names = { funnel: "Tailscale Funnel", cloudflare: "Cloudflare Tunnel" };
const providers: WebhookTunnelProvider[] = ["funnel", "cloudflare"];
const providerHints = { funnel: "Use your tailnet", cloudflare: "Use your own domain" };
const defaultPort = (servePort: string | null) => (servePort === "8443" ? "10000" : "8443");
const cloudflareOrigin = "http://webhook-gateway:8789";

function cloudflareHostname(value: string) {
  const trimmed = value.trim();
  const url = URL.parse(trimmed);
  return url?.protocol === "https:" &&
    url.pathname === "/" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
    ? url.hostname
    : trimmed;
}

function cloudflareToken(value: string) {
  return (
    value
      .trim()
      .match(
        /(?:^|\s)(?:--token(?:=|\s+)|service\s+install\s+)["']?([a-z\d_+/=-]{32,4096})(?=["']?(?:\s|$))/i
      )?.[1] ?? value.trim()
  );
}

export function TailscaleMark() {
  return (
    <>
      <img alt="" className="size-5 dark:hidden" src={tailscaleDark} />
      <img alt="" className="hidden size-5 dark:block" src={tailscaleLight} />
    </>
  );
}

export function WebhookTunnelSettings({
  canManage,
  checkingAccess,
  sshHost,
  servePort,
  onConnect,
  status,
  onStatusChange,
  onWebhookReady,
}: {
  canManage: boolean;
  checkingAccess: boolean;
  sshHost: string;
  servePort: string | null;
  onConnect?: () => void;
  status: WebhookIngressStatus | null;
  onStatusChange: (status: WebhookIngressStatus | null) => void;
  onWebhookReady?: () => void;
}) {
  const [provider, setProvider] = useState<WebhookTunnelProvider | "">("");
  const [managing, setManaging] = useState(false);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [hostDraft, setHostDraft] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [address, setAddress] = useState<RoutineWebhookAddress | null>(null);
  const requestVersion = useRef(0);
  const retryAfterApproval = useRef(false);

  useEffect(() => {
    let closed = false;
    void api.routineWebhookAddress().then((current) => {
      if (closed || !current) return;
      setAddress(current);
      setProvider((selected) => selected || current.provider);
    }, () => {});
    return () => { closed = true; };
  }, []);

  const selectedTunnel = provider ? status?.[provider] : undefined;
  const approvalUrl = provider === "funnel"
    ? error?.match(/https:\/\/login\.tailscale\.com\/(?:f\/(?:funnel|serve)\b[\w/?=&%.-]*|admin\/(?:acls|dns)\b)/)?.[0]
    : undefined;
  const showSetup = selectedTunnel && (!selectedTunnel.verified || managing);
  const funnel = status?.funnel;
  const cloudflare = status?.cloudflare;
  const savedPort = funnel?.publicUrl ? new URL(funnel.publicUrl).port || "443" : null;
  const funnelPort = savedPort || portDraft || defaultPort(servePort);
  const hostname =
    hostDraft ?? (cloudflare?.publicUrl ? new URL(cloudflare.publicUrl).hostname : "");
  const publishedHostname = cloudflareHostname(hostname);
  const connectorToken = cloudflareToken(token);
  const validCloudflare =
    isWebhookHostname(publishedHostname) &&
    (connectorToken ? /^[a-z\d_+/=-]{32,4096}$/i.test(connectorToken) : !!cloudflare?.enabled);
  async function saveAddress(provider: RoutineWebhookAddress["provider"], origin: string | null) {
    const current = await api.setRoutineWebhookAddress({ provider, origin }).catch(() => {
      throw new Error(origin
        ? "The tunnel is connected, but OpenTeam couldn’t save it. Choose Use this tunnel to retry."
        : "The tunnel was disconnected, but OpenTeam couldn’t clear its saved address. Choose Clear saved tunnel to retry.");
    });
    setAddress(current);
    window.dispatchEvent(new Event(routineWebhookChanged));
    if (origin) {
      setNotice("Webhook delivery connected. Copy a URL from any webhook routine.");
      onWebhookReady?.();
    }
  }
  async function chooseAddress(provider: RoutineWebhookAddress["provider"], origin: string | null) {
    setBusy(origin ? "Saving webhook address…" : "Clearing webhook address…");
    setError(null);
    try { await saveAddress(provider, origin); }
    catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the webhook address.");
    } finally { setBusy(null); }
  }
  async function run(provider: WebhookTunnelProvider, action: "status" | "enable" | "disable") {
    const bridge = window.openteam?.tailscale;
    if (!bridge) return;
    if (provider === "funnel" && action === "enable") retryAfterApproval.current = false;
    const version = ++requestVersion.current;
    setBusy(
      action === "status"
        ? "Checking webhook connections…"
        : action === "enable"
          ? `Connecting ${names[provider]}…`
          : `Disconnecting ${names[provider]}…`
    );
    setError(null);
    setNotice(null);
    try {
      const request = { action, serverUrl: API_BASE, sshHost: sshHost || undefined };
      const result = await bridge.request(
        provider === "funnel"
          ? { ...request, provider, httpsPort: action === "enable" ? funnelPort : undefined }
          : {
              ...request,
              provider,
              hostname: action === "enable" ? publishedHostname : undefined,
              token: action === "enable" ? connectorToken || undefined : undefined,
            }
      );
      if (version !== requestVersion.current) return;
      onStatusChange(result.status);
      const tunnel = result.status?.[provider];
      if (action === "enable" && tunnel?.verified && tunnel.publicUrl)
        await saveAddress(provider, tunnel.publicUrl);
      if (action === "disable") await saveAddress(provider, null);
      if (action !== "status") {
        if (provider === "funnel") setPortDraft(null);
        else {
          setHostDraft(null);
          setToken("");
        }
        if (action === "disable" || tunnel?.verified) setManaging(false);
      }
    } catch (error) {
      if (version !== requestVersion.current) return;
      setError(error instanceof Error ? error.message : String(error));
      // A managed command can fail after changing state. Show what the host now reports.
      if (action !== "status") {
        const current = await bridge
          .request({
            serverUrl: API_BASE,
            sshHost: sshHost || undefined,
            provider: "funnel",
            action: "status",
          })
          .catch(() => null);
        if (version === requestVersion.current) {
          if (current) onStatusChange(current.status);
          if (provider === "cloudflare") setToken("");
        }
      }
    } finally {
      if (version === requestVersion.current) setBusy(null);
    }
  }

  useEffect(() => {
    if (canManage) void run(provider || "funnel", "status");
    else {
      onStatusChange(null);
      setBusy(null);
    }
    return () => {
      requestVersion.current++;
    };
  }, [canManage, sshHost]);

  useEffect(() => {
    if (!approvalUrl || !canManage || busy) return;
    const resume = () => {
      if (!retryAfterApproval.current) return;
      retryAfterApproval.current = false;
      void run("funnel", "enable");
    };
    window.addEventListener("focus", resume);
    return () => window.removeEventListener("focus", resume);
  }, [approvalUrl, canManage, busy, sshHost, funnelPort]);

  const copy = (value: string, label: string) =>
    void navigator.clipboard.writeText(value).then(
      () => setNotice(`${label} copied.`),
      () => setError(`Could not copy ${label.toLowerCase()}.`)
    );

  return (
    <>
      <div className="webhook-provider-picker mb-3" role="group" aria-label="Webhook delivery provider">
        {providers.map((choice) => (
          <Button
            key={choice}
            type="button"
            variant="outline"
            aria-label={names[choice]}
            aria-pressed={provider === choice}
            className="webhook-provider-tile"
            data-provider={choice}
            disabled={!!busy}
            onClick={() => {
              if (choice === provider) return;
              retryAfterApproval.current = false;
              setProvider(choice);
              setManaging(false);
              setToken("");
              setError(null);
              setNotice(null);
            }}
          >
            <span className="webhook-provider-mark" aria-hidden="true">
              {choice === "funnel" ? <TailscaleMark /> : <img alt="" className="w-5" src={cloudflareMark} />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium">{names[choice]}</span>
              <span className="block text-[11px] text-foreground-secondary">{providerHints[choice]}</span>
            </span>
            {provider === choice && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
          </Button>
        ))}
      </div>
      {!provider && (
        <p className="px-1 text-xs text-foreground-secondary">
          Connect once. Each webhook routine gets its own URL.
        </p>
      )}
      <SettingsGroup key={provider} className={provider ? "webhook-setup-enter" : "hidden"}>
        {provider && selectedTunnel?.enabled && (
          <SettingsRow
            stackControl
            title={selectedTunnel.verified ? (
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 aria-hidden="true" className="size-3.5 text-emerald-600 dark:text-emerald-400" />Connected
              </span>
            ) : "Connection needs attention"}
            description={selectedTunnel.publicUrl && <span className="break-all">{selectedTunnel.publicUrl}</span>}
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                {canManage && (
                  <Button
                    size="xs"
                    variant="secondary"
                    className={settingsSecondaryButton}
                    aria-label="Check connections"
                    title="Check connection"
                    disabled={!!busy}
                    onClick={() => void run(provider, "status")}
                  >
                    <RefreshCw aria-hidden="true" className="size-3" />
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="secondary"
                  className={settingsSecondaryButton}
                  aria-label={`Manage ${names[provider]}`}
                  aria-expanded={managing}
                  disabled={!!busy}
                  onClick={() => setManaging(!managing)}
                >
                  {managing ? "Done" : "Manage"}
                </Button>
              </div>
            }
          />
        )}
        {provider && !canManage && (
          <SettingsRow
            stackControl
            title={checkingAccess ? "Checking server access…" : "Server access required"}
            control={
              !checkingAccess &&
              onConnect && (
                <Button
                  size="xs"
                  variant="secondary"
                  className={settingsSecondaryButton}
                  onClick={onConnect}
                >
                  Connect over SSH
                </Button>
              )
            }
          />
        )}
        {provider && status?.supported === false && (
          <SettingsRow
            title="Server update required"
            description="Update OpenTeam on the server to manage webhook tunnels."
          />
        )}
        {provider === "funnel" && showSetup && status?.supported && (
          <SettingsRow
            stackControl
            className="flex-col items-stretch gap-2.5"
            title="Publish your webhook URL"
            description="Tailscale needs to be signed in on your server. OpenTeam will ask if Funnel needs approval."
            control={
              <div className="flex flex-wrap items-end gap-2" data-webhook-instructions="funnel">
                <div className="grid gap-1 text-xs">
                  <span id="webhook-funnel-port">Public HTTPS port</span>
                  <Select
                    value={funnelPort}
                    disabled={!!busy || selectedTunnel.enabled}
                    onValueChange={setPortDraft}
                  >
                    <SelectTrigger aria-labelledby="webhook-funnel-port" className={settingsSelect}>
                      <SelectValue />
                    </SelectTrigger>
                    <SettingsSelectContent>
                      {funnelPorts.map((port) => (
                        <SelectItem key={port} value={port} disabled={port === servePort}>
                          {port}{port === servePort ? " (private Serve)" : ""}
                        </SelectItem>
                      ))}
                    </SettingsSelectContent>
                  </Select>
                </div>
                <Button
                  size="xs"
                  className={settingsPrimaryButton}
                  disabled={!!busy || funnelPort === servePort}
                  onClick={() => void run("funnel", "enable")}
                >
                  {selectedTunnel.enabled ? "Repair Funnel" : "Connect Funnel"}
                </Button>
              </div>
            }
          />
        )}
        {provider === "cloudflare" && showSetup && status?.supported && (
          <>
            <SettingsRow
              stackControl
              className="flex-col items-stretch gap-2.5"
              title="Publish a hostname in Cloudflare"
              description="Create a tunnel, add a public hostname, and paste this address as its HTTP service URL."
              control={
                <div className="flex flex-wrap items-center gap-2" data-webhook-instructions="cloudflare">
                  <a
                    className={settingsSecondaryButton}
                    href="https://dash.cloudflare.com/?to=/:account/tunnels"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open Cloudflare <ExternalLink aria-hidden="true" className="size-3" />
                  </a>
                  <code className="break-all select-all text-xs text-foreground-secondary">
                    {cloudflareOrigin}
                  </code>
                  <Button
                    size="xs"
                    variant="secondary"
                    className={settingsSecondaryButton}
                    onClick={() => copy(cloudflareOrigin, "Origin address")}
                  >
                    <Copy aria-hidden="true" className="size-3" /> Copy origin
                  </Button>
                </div>
              }
            />
            <SettingsRow
              stackControl
              className="flex-col items-stretch gap-2.5"
              title={selectedTunnel.enabled ? "Connector settings" : "Connect the tunnel in OpenTeam"}
              description={selectedTunnel.enabled ? undefined : "Paste the hostname and either the tunnel token or the install command Cloudflare gives you."}
              control={
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (validCloudflare && !busy) void run("cloudflare", "enable");
                  }}
                >
                  <label className="grid gap-1 text-xs">
                    Published hostname
                    <Input
                      className={`${settingsInput} w-44 max-w-full`}
                      placeholder="hooks.example.com"
                      autoComplete="off"
                      value={hostname}
                      disabled={!!busy}
                      onChange={(event) => setHostDraft(event.target.value)}
                    />
                  </label>
                  <label className="grid gap-1 text-xs">
                    Tunnel token
                    <Input
                      type="password"
                      className={`${settingsInput} w-44 max-w-full`}
                      autoComplete="new-password"
                      placeholder={
                        selectedTunnel.enabled
                          ? "Keep existing token"
                          : "Paste token or install command"
                      }
                      value={token}
                      disabled={!!busy}
                      onChange={(event) => setToken(event.target.value)}
                    />
                  </label>
                  <Button
                    size="xs"
                    type="submit"
                    className={settingsPrimaryButton}
                    disabled={!!busy || !validCloudflare}
                  >
                    {selectedTunnel.enabled ? "Apply Cloudflare settings" : "Connect Cloudflare"}
                  </Button>
                </form>
              }
            />
          </>
        )}
        {provider && selectedTunnel?.enabled && managing && (
          <SettingsRow
            title="Disconnect tunnel"
            description="Callbacks using this tunnel will stop receiving events."
            control={
              <Button
                size="xs"
                variant="secondary"
                className={settingsSecondaryButton}
                disabled={!!busy}
                onClick={() => void run(provider, "disable")}
              >
                Disconnect {names[provider]}
              </Button>
            }
          />
        )}
        {busy && (
          <p className="flex items-center gap-1.5 py-2 text-xs text-foreground-secondary" role="status">
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
            {busy}
          </p>
        )}
        {approvalUrl && !busy && (
          <SettingsRow
            stackControl
            title={<span role="alert">Tailscale needs approval</span>}
            description="Open Tailscale to approve access. OpenTeam will retry when you return."
            control={
              <a
                className={settingsSecondaryButton}
                href={approvalUrl}
                target="_blank"
                rel="noreferrer"
                onClick={() => { retryAfterApproval.current = true; }}
              >
                Approve in Tailscale <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            }
          />
        )}
        {error && !approvalUrl && (
          <p className="py-2 text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
        {selectedTunnel?.issue && !error && (
          <p className="py-2 text-xs text-foreground-secondary" role="status">
            {selectedTunnel.issue}
          </p>
        )}
        {notice && (
          <p className="py-2 text-xs text-foreground-secondary" role="status">
            {notice}
          </p>
        )}
      </SettingsGroup>
      {provider && selectedTunnel?.verified && selectedTunnel.publicUrl &&
        (address?.origin !== selectedTunnel.publicUrl || address?.provider !== provider) && (
        <Button size="xs" className={settingsPrimaryButton} disabled={!!busy}
          onClick={() => void chooseAddress(provider, selectedTunnel.publicUrl!)}>
          Use this tunnel
        </Button>
      )}
      {provider && status?.supported && selectedTunnel?.enabled === false && address?.provider === provider && (
        <Button size="xs" variant="secondary" className={settingsSecondaryButton} disabled={!!busy}
          onClick={() => void chooseAddress(provider, null)}>
          Clear saved tunnel
        </Button>
      )}
    </>
  );
}
