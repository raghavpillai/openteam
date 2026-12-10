import type { PluginConnectionView, PluginSettingsView } from "@openteam/contracts";
import type {
  PluginConfigurationInput,
  PluginConfigurationView,
} from "@openteam/contracts/plugin-management";
import { Check, Copy, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { cn } from "../../../lib/cn";
import { ButtonPrimitive } from "../../ui/button-primitive";
import { api } from "../../../client/openteam-api";
import {
  cardFieldClass,
  PluginButton,
  PluginSelect,
  SettingRow,
  SettingsGroup,
  SettingsRowsSkeleton,
  StatusLabel,
  usePluginOperation,
  type StatusTone,
} from "./plugin-ui";
import { PluginAuthorization, openAutomaticPluginSignIn } from "./plugin-authorization";
import { pluginAuthorization, pluginProviderSetupSteps, pluginProviderSetupDescription } from "@openteam/product-core/plugin-authorization";

export function ConnectionConfiguration({
  connection,
  refresh,
  accountPicker,
}: {
  connection: PluginConnectionView;
  settings: PluginSettingsView;
  refresh: () => Promise<unknown>;
  /** Shown beside the group title when the plugin has several accounts. */
  accountPicker?: ReactNode;
}) {
  const [config, setConfig] = useState<PluginConfigurationView | null>(null);
  const [values, setValues] = useState<Record<string, string | number | boolean>>({});
  const [secrets, setSecrets] = useState<NonNullable<PluginConfigurationInput["secrets"]>>({});
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [instructions, setInstructions] = useState(connection.instructions);
  const [endpoint, setEndpoint] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("[]");
  const [cwd, setCwd] = useState("");
  const [headers, setHeaders] = useState("");
  const [env, setEnv] = useState("");
  const [callbackMode, setCallbackMode] = useState<NonNullable<PluginConfigurationInput["oauthCallbackMode"]>>("auto");
  const [loopbackPort, setLoopbackPort] = useState(0);
  const [authMethod, setAuthMethod] =
    useState<PluginConfigurationInput["tokenEndpointAuthMethod"]>("none");
  const [testTool, setTestTool] = useState("");
  const [testArgs, setTestArgs] = useState("{}");
  const [testResult, setTestResult] = useState("");
  const automaticCallbackMode = config?.callbackUrl.startsWith("https://") ? "server" : "manual";
  const resolvedCallbackMode = callbackMode === "auto" ? automaticCallbackMode : callbackMode;
  const load = useCallback(async () => {
    const next = await api.pluginConfiguration(connection.id);
    setConfig(next);
    setValues(next.values);
    setSecrets({});
    setHeaders("");
    setEnv("");
    setEndpoint(next.endpoint ?? "");
    setCommand(next.command ?? "");
    setArgs(JSON.stringify(next.args, null, 2));
    setCwd(next.cwd ?? "");
    setCallbackMode(next.oauthCallbackMode ?? "auto");
    setLoopbackPort(next.oauthLoopbackPort ?? 0);
    setAuthMethod(
      next.tokenEndpointAuthMethod as PluginConfigurationInput["tokenEndpointAuthMethod"]
    );
  }, [connection.id]);
  const operation = usePluginOperation(async () => {
    await refresh();
    await load();
  });
  useEffect(() => {
    void operation.run(load, undefined, { refreshAfter: false });
  }, [load]);
  const save = () =>
    api.savePluginConfiguration(connection.id, {
      values,
      secrets,
      ...(connection.transport === "http"
        ? { endpoint }
        : connection.transport === "stdio" && config?.runtime !== "desktop"
          ? { command, args: JSON.parse(args), cwd }
          : {}),
      ...(headers.trim() ? { headers: JSON.parse(headers) } : {}),
      ...(env.trim() ? { env: JSON.parse(env) } : {}),
      ...(connection.auth === "oauth" ? { tokenEndpointAuthMethod: authMethod, oauthCallbackMode: callbackMode, oauthLoopbackPort: loopbackPort } : {}),
    });
  const connect = async (reauth = false) => {
    await save();
    setHeaders("");
    setEnv("");
    if (connection.auth === "oauth") {
      const result = await api.authenticatePlugin(connection.id, reauth);
      openAutomaticPluginSignIn(resolvedCallbackMode, result.authorizationUrl);
    } else await api.connectPlugin(connection.id);
  };
  const status = connectionStatus(connection);
  const signIn = connection.auth === "oauth";
  const callbackUrl = (resolvedCallbackMode === "manual" ? config?.manualCallbackUrl : config?.callbackUrl) ?? "";
  const field = cardFieldClass;
  const monoField = cn(cardFieldClass, "font-mono text-[12px]");
  if (!config)
    return (
      <>
        {operation.feedback}
        <SettingsRowsSkeleton title="Connection" rows={3} />
      </>
    );
  return (
    <>
      <SettingsGroup title={accountPicker ? "Connection" : `Connection · ${connection.alias}`} action={accountPicker}>
        {operation.error || operation.message ? <div className="pb-2">{operation.feedback}</div> : null}
        <PluginAuthorization connection={connection} busy={operation.busy}
          onRetry={(force = false) => void operation.run(async () => {
            const result = await api.authenticatePlugin(connection.id, force);
            openAutomaticPluginSignIn(connection.oauthCallbackMode, result.authorizationUrl);
          })}
          onCancel={() => { const session = pluginAuthorization(connection); if (session) void operation.run(() => api.cancelPluginAuthentication(connection.id, session.state)); }} />
        <SettingRow
          label="Status"
          description={
            <>
              {config.runtime === "desktop"
                ? "Runs on your computer through OpenTeam desktop"
                : connection.transport === "stdio"
                  ? "Runs on your Bot computer"
                  : "Connects to the configured server"}
              {connection.statusMessage ? <span className="mt-0.5 block text-foreground">{connection.statusMessage}</span> : null}
            </>
          }
        >
          <StatusLabel tone={status.tone}>{status.label}</StatusLabel>
        </SettingRow>
        <SettingRow
          label="Tools"
          description={`${connection.tools.length} ${connection.tools.length === 1 ? "tool" : "tools"} · Reconnect to reload them`}
        >
          <PluginButton
            disabled={operation.busy}
            onClick={() =>
              void operation.run(
                () => api.restartPluginConnection(connection.id),
                "Connection restarted and tools refreshed."
              )
            }
          >
            Restart / refresh tools
          </PluginButton>
        </SettingRow>
        {signIn && (
          <SettingRow label="Sign in again" description="Use this if the wrong account is connected">
            <PluginButton disabled={operation.busy} onClick={() => void operation.run(() => connect(true))}>
              Reauthorize
            </PluginButton>
          </SettingRow>
        )}
        {connection.status === "ready" && (
          <SettingRow label="Disconnect" description="Stops the connection. The sign-in is kept.">
            <PluginButton
              disabled={operation.busy}
              onClick={() => void operation.run(() => api.disconnectPlugin(connection.id), "Disconnected.")}
            >
              Disconnect
            </PluginButton>
          </SettingRow>
        )}
        <SettingRow label="Remove account" description="Deletes this account and its saved sign-in">
          {confirmingRemove ? (
            <>
              <PluginButton disabled={operation.busy} onClick={() => setConfirmingRemove(false)}>
                Cancel
              </PluginButton>
              <PluginButton danger disabled={operation.busy} onClick={() => void operation.run(() => api.removePluginAccount(connection.id))}>
                Remove
              </PluginButton>
            </>
          ) : (
            <PluginButton danger disabled={operation.busy} onClick={() => setConfirmingRemove(true)}>
              Remove account
            </PluginButton>
          )}
        </SettingRow>
      </SettingsGroup>

      {config.setup && connection.status !== "ready" && (
        <SettingsGroup title="Provider setup">
          <div className="pb-3 text-[12px] leading-[18px]">
            <p className="font-medium text-[13px]">{config.setup.title}</p>
            <p className="mt-0.5 text-foreground-secondary">{pluginProviderSetupDescription(connection.pluginKey, config.setup.description)}</p>
            <ol className="mt-2.5 space-y-1.5">
              {pluginProviderSetupSteps(connection.pluginKey, resolvedCallbackMode, config.setup.steps).map((step, index) => (
                <li className="flex gap-2.5" key={step}>
                  <span className="grid size-[18px] shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-[10.5px] tabular-nums text-foreground-secondary">{index + 1}</span>
                  <span className="min-w-0 pt-px">{step}</span>
                </li>
              ))}
            </ol>
            {config.setup.documentationUrl && (
              <a className="mt-2.5 inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400" href={config.setup.documentationUrl} target="_blank" rel="noreferrer">
                Open provider setup guide <ExternalLink className="size-3" />
              </a>
            )}
            {config.setup.requiredScopes.length > 0 && (
              <p className="mt-2 break-words text-[11.5px] text-foreground-tertiary">
                Requested scopes: {config.setup.requiredScopes.join(", ")}
              </p>
            )}
          </div>
        </SettingsGroup>
      )}

      {(signIn || config.fields.length > 0) && (
        <SettingsGroup title={signIn ? "Sign-in" : "Account settings"}>
          {signIn && (
            <SettingRow
              wide
              label="Sign-in callback"
              description="Automatic uses your HTTPS server callback, or manual callback paste for HTTP. Google needs a Web application client for HTTPS and a Desktop app client for manual paste."
            >
              <PluginSelect
                className={field}
                label="Sign-in callback"
                value={callbackMode}
                onChange={value => setCallbackMode(value as NonNullable<PluginConfigurationInput["oauthCallbackMode"]>)}
                options={[
                  { value: "auto", label: "Automatic (recommended)" },
                  { value: "manual", label: "Paste callback URL", disabled: config.manualCallbackSupported === false },
                  { value: "desktop", label: "Desktop listener (advanced)" },
                  { value: "server", label: "Server callback" },
                ]}
              />
            </SettingRow>
          )}
          {signIn && callbackMode === "desktop" && (
            <SettingRow wide label="Desktop callback port" description="0 picks a free port. For a fixed URL, register http://127.0.0.1:PORT/callback and enter that port.">
              <input className={field} aria-label="Desktop callback port" type="number" min={0} max={65535} value={loopbackPort} onChange={event => setLoopbackPort(Number(event.target.value))} />
            </SettingRow>
          )}
          {signIn && resolvedCallbackMode === "manual" && config.manualCallbackSupported === false && (
            <p role="status" className="border-t border-foreground/[0.07] py-2.5 text-[12px] text-amber-700 dark:text-amber-400">This provider requires HTTPS. Configure Tailscale Serve or your own HTTPS domain before authorizing.</p>
          )}
          {signIn && callbackMode !== "desktop" && (
            <SettingRow
              wide
              label="OAuth callback URL"
              description={resolvedCallbackMode === "manual" ? "Use an OAuth client that permits loopback redirects (for Google, a Desktop app client). After signing in, paste the full returned URL into OpenTeam." : "Register this exact URL with the provider’s Web application client"}
            >
              <input readOnly aria-label="OAuth callback URL" className={cn(monoField, "flex-1 text-foreground-secondary")} value={callbackUrl} title={callbackUrl} />
              <CopyIconButton value={callbackUrl} label="Copy callback URL" />
            </SettingRow>
          )}
          {config.fields.map((field) => (
            <SettingRow
              wide
              key={field.key}
              label={`${field.label}${field.required ? " *" : ""}`}
              description={field.helpText}
            >
              {field.secret ? (
                <div className="grid w-full gap-1.5">
                  <PluginSelect
                    className={cardFieldClass}
                    label={`${field.label} action`}
                    value={secrets[field.key]?.action ?? "keep"}
                    onChange={(value) =>
                      setSecrets({
                        ...secrets,
                        [field.key]:
                          value === "replace"
                            ? { action: "replace", value: "" }
                            : { action: value as "keep" | "clear" },
                      })
                    }
                    options={[
                      { value: "keep", label: config.configuredSecrets.includes(field.key) ? "Keep saved value" : "Not configured" },
                      { value: "replace", label: "Replace" },
                      { value: "clear", label: "Clear" },
                    ]}
                  />
                  {secrets[field.key]?.action === "replace" && (
                    <input
                      aria-label={field.label}
                      autoComplete="off"
                      type="password"
                      placeholder={field.placeholder}
                      className={cardFieldClass}
                      value={(secrets[field.key] as { value: string }).value}
                      onChange={(event) =>
                        setSecrets({
                          ...secrets,
                          [field.key]: { action: "replace", value: event.target.value },
                        })
                      }
                    />
                  )}
                </div>
              ) : field.enum ? (
                <PluginSelect
                  className={cardFieldClass}
                  label={field.label}
                  value={String(values[field.key] ?? field.default ?? "")}
                  onChange={(next) =>
                    setValues({
                      ...values,
                      [field.key]: field.enum!.find((value) => String(value) === next)!,
                    })
                  }
                  options={[
                    ...(!field.enum.some(value => String(value) === "") ? [{ value: "", label: "Choose…" }] : []),
                    ...field.enum.map(value => ({ value: String(value), label: String(value) })),
                  ]}
                />
              ) : field.type === "boolean" ? (
                <input
                  aria-label={field.label}
                  type="checkbox"
                  className="size-4 accent-foreground"
                  checked={Boolean(values[field.key] ?? field.default ?? false)}
                  onChange={(event) => setValues({ ...values, [field.key]: event.target.checked })}
                />
              ) : (
                <input
                  aria-label={field.label}
                  className={cardFieldClass}
                  autoComplete="off"
                  type={field.format === "mcp-url" ? "url" : field.type === "number" || field.type === "integer" ? "number" : "text"}
                  step={field.type === "integer" ? 1 : "any"}
                  placeholder={field.placeholder}
                  value={String(values[field.key] ?? field.default ?? "")}
                  onChange={(event) =>
                    setValues({
                      ...values,
                      [field.key]:
                        field.type === "number" || field.type === "integer"
                          ? Number(event.target.value)
                          : event.target.value,
                    })
                  }
                />
              )}
            </SettingRow>
          ))}
        </SettingsGroup>
      )}

      {config.runtime !== "desktop" && (
        <SettingsGroup title="Server">
          {connection.transport === "http" && (
            <SettingRow wide label="MCP server URL">
              <input aria-label="MCP server URL" className={monoField} value={endpoint} onChange={(event) => setEndpoint(event.target.value)} />
            </SettingRow>
          )}
          {connection.transport === "stdio" && (
            <>
              <SettingRow wide label="Command">
                <input aria-label="Command" className={monoField} value={command} onChange={(event) => setCommand(event.target.value)} />
              </SettingRow>
              <SettingRow stack label="Arguments" description="JSON array; each item is one argument, so spaces and quotes are preserved">
                <textarea aria-label="Arguments" className={monoField} rows={3} value={args} onChange={(event) => setArgs(event.target.value)} />
              </SettingRow>
              <SettingRow wide label="Working directory" description="On the Bot computer">
                <input aria-label="Working directory on Bot computer" className={monoField} value={cwd} onChange={(event) => setCwd(event.target.value)} />
              </SettingRow>
              <SettingRow
                stack
                label="Replace environment values"
                description={`Saved keys: ${config.environmentNames.join(", ") || "none"}. Leave blank to keep; use {} to clear.`}
              >
                <textarea aria-label="Environment values" className={monoField} rows={3} placeholder='{"API_KEY":"…"}' value={env} onChange={(event) => setEnv(event.target.value)} />
              </SettingRow>
            </>
          )}
          {connection.transport === "http" && (
            <SettingRow
              stack
              label="Replace request headers"
              description={`Saved keys: ${config.headerNames.join(", ") || "none"}. Leave blank to keep; use {} to clear.`}
            >
              <textarea aria-label="Request headers" className={monoField} rows={2} placeholder='{"Authorization":"Bearer …"}' value={headers} onChange={(event) => setHeaders(event.target.value)} />
            </SettingRow>
          )}
          {signIn && (
            <SettingRow wide label="OAuth client authentication">
              <PluginSelect
                className={field}
                label="OAuth client authentication"
                value={authMethod ?? "none"}
                onChange={(value) => setAuthMethod(value as typeof authMethod)}
                options={[
                  { value: "none", label: "Public client (PKCE)" },
                  { value: "client_secret_post", label: "Client secret in request" },
                  { value: "client_secret_basic", label: "Client secret via HTTP Basic" },
                ]}
              />
            </SettingRow>
          )}
          <SettingRow label="Tool namespace" description="Stable prefix for this account’s tools">
            <code className="max-w-[260px] truncate font-mono text-[12px] text-foreground-secondary" title={config.namespace}>{config.namespace}</code>
          </SettingRow>
        </SettingsGroup>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-foreground/10 px-3.5 py-3">
        <span className="mr-auto text-[12px] text-foreground-tertiary">
          {signIn ? "Saves sign-in and server settings" : "Saves this account’s settings"}
        </span>
        <PluginButton
          disabled={operation.busy}
          onClick={() =>
            void operation.run(save, "Configuration saved. You can finish connecting later.")
          }
        >
          Save configuration
        </PluginButton>
        <PluginButton
          primary
          disabled={operation.busy}
          onClick={() =>
            void operation.run(
              () => connect(),
              signIn ? "Finish authorization in your browser." : "Connected and tools refreshed."
            )
          }
        >
          {signIn ? "Save and authorize" : "Save and connect"}
        </PluginButton>
      </div>

      <SettingsGroup title="Instructions">
        <SettingRow stack label="Instructions for Bots using this connection" description="Up to 500 characters, e.g. “Reply in threads”">
          <textarea
            aria-label="Instructions for Bots using this connection"
            className={field}
            rows={3}
            maxLength={500}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
          />
          <div className="flex justify-end">
            <PluginButton
              disabled={operation.busy || instructions === connection.instructions}
              onClick={() =>
                void operation.run(
                  () => api.setMcpInstructions(connection.id, instructions),
                  "Instructions saved."
                )
              }
            >
              Save instructions
            </PluginButton>
          </div>
        </SettingRow>
      </SettingsGroup>

      {connection.tools.length > 0 && (
        <SettingsGroup title="Test a tool">
          <SettingRow wide label="Tool" description="Runs it once with this account">
            <PluginSelect
              className={field}
              label="Tool to test"
              value={testTool}
              onChange={(value) => {
                setTestTool(value);
                setTestResult("");
              }}
              options={[
                { value: "", label: "Choose a tool…" },
                ...connection.tools.map(tool => ({ value: tool.name, label: tool.name })),
              ]}
            />
          </SettingRow>
          <SettingRow stack label="Arguments (JSON)">
            <textarea
              aria-label="Test arguments (JSON)"
              className={monoField}
              rows={3}
              value={testArgs}
              onChange={(event) => setTestArgs(event.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              {connection.status !== "ready" && (
                <span className="mr-auto text-[12px] text-foreground-tertiary">Connect the account to run tests</span>
              )}
              <PluginButton
                primary
                disabled={operation.busy || !testTool || connection.status !== "ready"}
                onClick={() => {
                  void operation.run(async () => {
                    const response = await api.testPluginConnection(connection.id, {
                      toolName: testTool,
                      arguments: JSON.parse(testArgs),
                    });
                    setTestResult(JSON.stringify(response.result, null, 2));
                  });
                }}
              >
                Run test
              </PluginButton>
            </div>
            {testResult && (
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-[8px] bg-background p-3 font-mono text-[11.5px] leading-[17px] dark:bg-white/[0.06]">
                {testResult}
              </pre>
            )}
          </SettingRow>
        </SettingsGroup>
      )}
    </>
  );
}

type ConnectionStatus = { tone: StatusTone; label: string };
const connectionStatus = (connection: PluginConnectionView): ConnectionStatus =>
  connection.setupPhase === "provider_setup_required"
    ? { tone: "attention", label: "Setup needed" }
    : connection.setupPhase === "authorization_pending"
      ? { tone: "attention", label: "Finish signing in" }
      : connection.status === "ready"
        ? { tone: "good", label: "Connected" }
        : connection.status === "needs_auth"
          ? { tone: "attention", label: "Sign-in needed" }
          : connection.status === "error"
            ? { tone: "bad", label: "Connection error" }
            : { tone: "neutral", label: "Not connected" };

function CopyIconButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <ButtonPrimitive
      type="button"
      aria-label={label}
      title={copied ? "Copied" : label}
      className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-[8px] text-foreground-secondary outline-none transition-colors duration-120 ease-out hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-blue-500"
      onClick={() =>
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        })
      }
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </ButtonPrimitive>
  );
}
