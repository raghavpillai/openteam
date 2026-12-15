import { Copy, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DesktopTailscaleStatus } from "@openteam/contracts/tailscale";
import { API_BASE } from "../../../client/http";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { TailscaleMark } from "./webhook-tunnels";
import {
  SettingsGroup,
  SettingsRow,
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
} from "./ui";

const sshKey = `openteam.remote-access.ssh:${API_BASE}`;

export function useTailscaleAccess() {
  const [result, setResult] = useState<DesktopTailscaleStatus | null>(null);
  const [port, setPort] = useState("443");
  const [sshHost, setSshHost] = useState(() => localStorage.getItem(sshKey) || "");
  const [sshDraft, setSshDraft] = useState(sshHost);
  const [busy, setBusy] = useState<string | null>("Checking Tailscale…");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setBusy("Checking Tailscale…");
    setError(null);
    try {
      const next = await window.openteam?.tailscale?.request({
        serverUrl: API_BASE,
        action: "status",
        sshHost: sshHost || undefined,
      });
      setResult(next ?? { canManage: false, status: null, message: null });
      if (next?.status) setPort(next.status.httpsPort);
      if (sshHost) localStorage.setItem(sshKey, sshHost);
      else localStorage.removeItem(sshKey);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setResult(null);
    } finally {
      setBusy(null);
    }
  }, [sshHost]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const change = async (action: "enable" | "disable") => {
    setBusy(action === "enable" ? "Applying Tailscale settings…" : "Disabling Tailscale Serve…");
    setError(null);
    setNotice(null);
    try {
      const next = await window.openteam!.tailscale.request({
        serverUrl: API_BASE,
        action,
        httpsPort: port,
        sshHost: sshHost || undefined,
      });
      setResult(next);
      if (next.status) setPort(next.status.httpsPort);
      if (sshHost && next.status?.publicUrl)
        localStorage.setItem(`openteam.remote-access.ssh:${next.status.publicUrl}`, sshHost);
      if (next.status?.publicUrl && next.status.publicUrl !== API_BASE)
        setNotice("Reconnect your devices using the address above.");
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  function connect(host: string) {
    if (host === sshHost) {
      void refresh();
      return;
    }
    setResult(null);
    setNotice(null);
    setSshHost(host);
  }

  return {
    result,
    sshHost,
    port,
    setPort,
    busy,
    error,
    setError,
    notice,
    setNotice,
    refresh,
    change,
    connect,
  };
}

export function TailscaleSettings({ access }: { access: ReturnType<typeof useTailscaleAccess> }) {
  const {
    result,
    sshHost,
    port,
    setPort,
    busy,
    error,
    setError,
    notice,
    setNotice,
    refresh,
    change,
    connect,
  } = access;
  const [sshDraft, setSshDraft] = useState(sshHost);
  const status = result?.status;
  const validPort = /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535;
  const accessAddress = status?.publicUrl !== API_BASE ? status?.publicUrl : null;
  const canUseSsh = Boolean(window.openteam?.tailscale);

  return (
    <SettingsGroup>
      {canUseSsh && (!result?.canManage || !!sshHost) && (
        <SettingsRow
          title={result?.canManage ? `Managing ${sshHost} over SSH` : "Connect over SSH"}
          description="Use the server’s alias from your SSH configuration."
          stackControl
          control={
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                connect(sshDraft.trim());
              }}
            >
              <Input
                aria-label="SSH host alias"
                placeholder="my-vps"
                autoComplete="off"
                value={sshDraft}
                className={`${settingsInput} w-32`}
                disabled={!!busy}
                onChange={(event) => setSshDraft(event.target.value)}
              />
              <Button
                size="xs"
                type="submit"
                variant="secondary"
                className={settingsSecondaryButton}
                disabled={!!busy || (!sshHost && !sshDraft.trim())}
              >
                {sshHost && !sshDraft.trim() ? "Disconnect" : "Connect"}
              </Button>
            </form>
          }
        />
      )}
      {result?.canManage && (
        <SettingsRow
          stackControl
          className="flex-col items-stretch gap-2.5"
          title={
            <span className="flex items-center gap-2">
              <TailscaleMark />
              Tailscale Serve
            </span>
          }
          description={
            <>
              {accessAddress ? (
                <span className="block break-all">{accessAddress}</span>
              ) : (
                !status?.enabled && <span className="block">Private HTTPS for your tailnet.</span>
              )}
              Changes restart the server and may disconnect devices.
            </>
          }
          control={
            <div className="flex flex-wrap items-end gap-2">
              <label className="grid gap-1 text-xs">
                HTTPS port
                <Input
                  aria-invalid={!validPort}
                  className={`${settingsInput} w-24`}
                  type="number"
                  min="1"
                  max="65535"
                  value={port}
                  disabled={!!busy}
                  onChange={(event) => setPort(event.target.value)}
                />
              </label>
              <Button
                size="xs"
                className={settingsPrimaryButton}
                disabled={!!busy || !validPort}
                onClick={() => void change("enable")}
              >
                {status?.enabled ? (status.verified ? "Apply" : "Repair") : "Enable"}
              </Button>
              {(status?.enabled || !!status?.managedRoutes) && (
                <Button
                  size="xs"
                  variant="secondary"
                  className={settingsSecondaryButton}
                  disabled={!!busy}
                  onClick={() => void change("disable")}
                >
                  Disable
                </Button>
              )}
              <Button
                size="xs"
                variant="secondary"
                className={settingsSecondaryButton}
                disabled={!!busy}
                aria-label="Check Tailscale status"
                title="Check Tailscale status"
                onClick={() => void refresh()}
              >
                <RefreshCw aria-hidden="true" className="size-3" />
              </Button>
              {accessAddress && (
                <Button
                  size="xs"
                  variant="secondary"
                  className={settingsSecondaryButton}
                  onClick={() =>
                    void navigator.clipboard.writeText(accessAddress).then(
                      () => setNotice("Address copied."),
                      () => setError("Could not copy the server address.")
                    )
                  }
                >
                  <Copy aria-hidden="true" className="size-3" /> Copy address
                </Button>
              )}
            </div>
          }
        />
      )}
      {!canUseSsh && (
        <p className="py-2 text-xs text-foreground-secondary">
          On the server, run <code>openteam tailscale enable</code>.
        </p>
      )}
      {result?.canManage && !validPort && (
        <p className="pb-2 text-xs text-destructive" role="alert">
          Enter a port from 1 to 65535.
        </p>
      )}
      {busy && (
        <p className="pb-2 text-xs text-foreground-secondary" role="status">
          {busy}
        </p>
      )}
      {(error || status?.issue) && (
        <p className="pb-2 text-xs text-destructive" role="alert">
          {error || status?.issue}
        </p>
      )}
      {notice && (
        <p className="pb-2 text-xs text-foreground-secondary" role="status">
          {notice}
        </p>
      )}
    </SettingsGroup>
  );
}
