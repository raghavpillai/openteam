import { ButtonPrimitive } from "../ui/button-primitive";
import { PluginSelect } from "./plugins/plugin-select";
import type {
PluginCatalogItemView,
PluginConnectionView,
PluginInstallView,
PluginSettingsView,
PluginConfigurationView,
} from "@openteam/contracts";
import { GOOGLE_PLUGIN_KEYS, pluginAuthorization } from "@openteam/product-core/plugin-authorization";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import type { ConfigValue } from "@openteam/plugin-sdk";
import {
Check,
ChevronDown,
ChevronLeft,
ChevronRight,
CircleArrowUp,
Copy,
ExternalLink,
KeyRound,
Plus,
Search
} from "lucide-react";
import { Accordion } from "radix-ui";
import { lazy,Suspense,useEffect,useLayoutEffect,useMemo,useRef,useState } from "react";
import { uniquePluginTools } from "../../lib/plugin-tools";
import { api } from "../../client/openteam-api";
import { cn } from "../../lib/cn";
import { pluginSetupValues, tokenSetupValues } from "../../lib/plugin-setup-values";
import { AnimatedCollapse } from "../ui/animated-collapse";
const loadPluginSettingsDetail = () => import("./plugin-settings-detail");
const PluginAuthSelect = lazy(() =>
  loadPluginSettingsDetail().then((module) => ({ default: module.PluginAuthSelect }))
);

import { AddPluginAccount,PluginAccountRow } from "./plugins/plugin-accounts";
import { PluginPreferences } from "./plugins/plugin-preferences";
import { PluginSetupFields } from "./plugins/plugin-setup-fields";
import { PluginMark } from "./plugins/plugin-mark";

type MarketplacePage = "marketplace" | "installed" | "detail" | "custom" | "manage";
type OAuthCallbackSettings = { oauthCallbackMode: "auto" | "desktop" | "server" | "manual"; oauthLoopbackPort: number };

const primaryButton =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1.5 cursor-pointer rounded-full bg-black px-3 text-[13px] font-medium text-white outline-none transition-opacity duration-120 ease-out enabled:hover:opacity-80 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:bg-[#77777717] disabled:text-foreground disabled:opacity-60 dark:bg-white dark:text-black dark:disabled:bg-[#77777717] dark:disabled:text-foreground";
const secondaryButton =
  "inline-flex h-[26px] shrink-0 items-center justify-center gap-1.5 cursor-pointer rounded-full bg-[#77777717] px-3 text-[13px] text-foreground outline-none transition-colors duration-120 ease-out hover:bg-[#7777772b] focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-45";

const errorMessage = (cause: unknown) => clientErrorMessage(cause, "Plugin operation failed");

const installFor = (data: PluginSettingsView, pluginKey: string) =>
  data.installs.find((plugin) => plugin.pluginKey === pluginKey);

const catalogPluginForInstall = (install: PluginInstallView): PluginCatalogItemView => ({
  key: install.pluginKey,
  version: install.version,
  name: install.name,
  description: install.description,
  publisher: install.publisher,
  category: "MCP",
  featured: false,
  installed: true,
  components: [
    ...(install.hasSkills ? (["skills"] as const) : []),
    ...(install.connections.length ? (["mcp"] as const) : []),
  ],
  connections: install.connections.map((connection) => ({
    key: connection.connectorKey,
    name: connection.name,
    transport: connection.transport,
    auth: connection.auth,
    tools: connection.tools,
  })),
  skills: [],
  homepageUrl: null,
  sourceUrl: null,
  sourceRevision: null,
  logoUrl: null,
  setupFields: [],
  setup: null,
});

export function CustomMcpView({
  busy,
  onBack,
  onSubmit,
}: {
  busy: boolean;
  onBack: () => void;
  onSubmit: (input: {
    name: string;
    url?: string;
    command?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    auth: "none" | "token" | "oauth";
    alias: string;
  }) => void;
}) {
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [name, setName] = useState("");
  const [location, setLocation] = useState("");
  const [args, setArgs] = useState("[]");
  const [cwd, setCwd] = useState("");
  const [configuration, setConfiguration] = useState("");
  const [auth, setAuth] = useState<"none" | "token" | "oauth">("none");
  const [alias, setAlias] = useState("default");
  const field =
    "h-9 w-full rounded-[8px] border border-black/10 bg-black/[0.035] px-3 text-[13px] outline-none focus:border-black/20 dark:border-white/10 dark:bg-[#222] dark:focus:border-white/20";
  const parsedConfiguration = (() => {
    if (!configuration.trim()) return {};
    try {
      const value = JSON.parse(configuration) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const entries = Object.entries(value);
      if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) {
        return null;
      }
      return Object.fromEntries(entries);
    } catch {
      return null;
    }
  })();
  const parsedArgs = (() => {
    try {
      const value: unknown = JSON.parse(args);
      return Array.isArray(value) && value.every((entry) => typeof entry === "string")
        ? (value as string[])
        : null;
    } catch {
      return null;
    }
  })();
  const valid =
    name.trim().length >= 2 &&
    location.trim().length > 0 &&
    parsedConfiguration !== null &&
    (transport !== "stdio" || parsedArgs !== null);
  return (
    <form
      className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-2 max-sm:px-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        onSubmit({
          name: name.trim(),
          ...(transport === "http"
            ? { url: location.trim() }
            : {
                command: location.trim(),
                args: parsedArgs ?? [],
                cwd: cwd.trim() || undefined,
              }),
          ...(transport === "stdio"
            ? { env: parsedConfiguration ?? undefined }
            : { headers: parsedConfiguration ?? undefined }),
          auth,
          alias: alias.trim() || "default",
        });
      }}
    >
      <div className="mb-6">
        <h2 tabIndex={-1} className="text-[16px] font-medium">Add custom MCP</h2>
        <p className="mt-1 text-[12px] leading-5 text-foreground-secondary">
          Connect a remote MCP server or run one on your Bot’s computer.
        </p>
      </div>
      <div className="space-y-4 rounded-[14px] bg-[#77777717] p-4">
        <label className="block text-[12px] text-foreground-secondary">
          Name
          <input
            className={cn(field, "mt-1.5")}
            onChange={(e) => setName(e.target.value)}
            value={name}
          />
        </label>
        <div>
          <div className="mb-1.5 text-[12px] text-foreground-secondary">Transport</div>
          <div className="inline-flex rounded-[8px] bg-black/[0.06] p-0.5 dark:bg-black/30">
            {(["http", "stdio"] as const).map((value) => (
              <ButtonPrimitive
                className={cn(
                  "h-7 rounded-[6px] px-3 text-[12px]",
                  transport === value && "bg-background shadow-sm"
                )}
                key={value}
                onClick={() => setTransport(value)}
                type="button"
              >
                {value === "http" ? "Remote HTTP" : "Local stdio"}
              </ButtonPrimitive>
            ))}
          </div>
        </div>
        <label className="block text-[12px] text-foreground-secondary">
          {transport === "http" ? "MCP URL" : "Command"}
          <input
            className={cn(field, "mt-1.5 font-mono")}
            onChange={(e) => setLocation(e.target.value)}
            placeholder={transport === "http" ? "https://example.com/mcp" : "npx"}
            value={location}
          />
        </label>
        {transport === "stdio" ? (
          <>
            <label className="block text-[12px] text-foreground-secondary">
              Arguments (JSON array)
              <input
                className={cn(field, "mt-1.5 font-mono")}
                onChange={(e) => setArgs(e.target.value)}
                placeholder={'["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]'}
                value={args}
              />
            </label>
            <label className="block text-[12px] text-foreground-secondary">
              Working directory on Bot computer
              <input
                className={cn(field, "mt-1.5 font-mono")}
                value={cwd}
                onChange={(event) => setCwd(event.target.value)}
                placeholder="/workspace"
              />
            </label>
            <label className="block text-[12px] text-foreground-secondary">
              Environment JSON (optional)
              <textarea
                className={cn(field, "mt-1.5 h-20 resize-none py-2 font-mono")}
                onChange={(e) => setConfiguration(e.target.value)}
                placeholder={'{"API_KEY":"value"}'}
                value={configuration}
              />
            </label>
          </>
        ) : (
          <>
            <div className="text-[12px] text-foreground-secondary">
              <span>Authentication</span>
              <Suspense
                fallback={
                  <span
                    aria-hidden="true"
                    className={cn(
                      field,
                      "mt-1.5 flex items-center text-foreground capitalize shadow-none"
                    )}
                  >
                    {auth}
                  </span>
                }
              >
                <PluginAuthSelect
                  className={cn(field, "mt-1.5 text-foreground shadow-none")}
                  onChange={setAuth}
                  value={auth}
                />
              </Suspense>
            </div>
            <label className="block text-[12px] text-foreground-secondary">
              Headers JSON (optional)
              <textarea
                className={cn(field, "mt-1.5 h-20 resize-none py-2 font-mono")}
                onChange={(e) => setConfiguration(e.target.value)}
                placeholder={'{"X-API-Key":"value"}'}
                value={configuration}
              />
            </label>
          </>
        )}
        <label className="block text-[12px] text-foreground-secondary">
          Account label
          <input
            className={cn(field, "mt-1.5")}
            onChange={(e) => setAlias(e.target.value)}
            value={alias}
          />
        </label>
      </div>
      <div className="sticky bottom-0 mt-5 flex justify-end gap-2 bg-background py-3">
        <ButtonPrimitive className={secondaryButton} onClick={onBack} type="button">
          Cancel
        </ButtonPrimitive>
        <ButtonPrimitive className={primaryButton} disabled={!valid || busy} type="submit" loading={busy}>
          {!busy && <Plus className="size-3" />} Add server
        </ButtonPrimitive>
      </div>
    </form>
  );
}

/** Numbered steps behind a quiet chevron disclosure, matching the page's other controls. */
function StepsDisclosure({
  summary,
  steps,
  intro,
  link,
  open = false,
  className,
}: {
  summary: string;
  steps: string[];
  intro?: string;
  link?: { href: string; label: string };
  open?: boolean;
  className?: string;
}) {
  return (
    <details className={cn("animated-disclosure group/steps text-[12px]", className)} open={open}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-md py-0.5 text-foreground-secondary outline-none transition-colors duration-120 ease-out hover:text-foreground focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform duration-200 ease-out group-open/steps:rotate-90 motion-reduce:transition-none" />
        {summary}
      </summary>
      <div className="mt-2 max-w-[720px] rounded-[14px] bg-[#77777717] px-3.5 py-3 leading-[18px]">
        {intro ? <p className="mb-2.5 text-foreground-secondary">{intro}</p> : null}
        <ol className="space-y-2">
          {steps.map((step, index) => (
            <li className="flex gap-2.5" key={step}>
              <span className="grid size-[18px] shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-[10.5px] tabular-nums text-foreground-secondary">
                {index + 1}
              </span>
              <span className="min-w-0 pt-px">{step}</span>
            </li>
          ))}
        </ol>
        {link ? (
          <a className="mt-2.5 inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400" href={link.href} rel="noreferrer" target="_blank">
            {link.label} <ExternalLink className="size-3" />
          </a>
        ) : null}
      </div>
    </details>
  );
}

function DetailAccordion({
  children,
  summary,
  onOpenChange,
  open = false,
  revealOnOpen = false,
}: {
  children: React.ReactNode;
  summary: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
  /** Scroll the opened content into view when it would land below the fold. */
  revealOnOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(open);
  const itemRef = useRef<HTMLDivElement>(null);
  const reveal = () =>
    window.setTimeout(() => {
      const item = itemRef.current;
      const scroller = item?.closest<HTMLElement>(".bot-scrollbar");
      if (!item || !scroller) return;
      const itemBox = item.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const below = itemBox.bottom + 16 - viewport.bottom;
      if (below <= 0) return;
      // Show as much as fits, but never push the header out of view.
      const top = Math.min(below, itemBox.top - viewport.top - 12);
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroller.scrollBy({ top, behavior: reduce ? "auto" : "smooth" });
    }, 220);
  return (
    <Accordion.Root
      type="single"
      collapsible
      value={expanded ? "content" : ""}
      onValueChange={(value) => {
        const nextOpen = value === "content";
        setExpanded(nextOpen);
        onOpenChange?.(nextOpen);
        if (nextOpen && revealOnOpen) reveal();
      }}
      className="plugin-management-card overflow-hidden"
    >
      <Accordion.Item ref={itemRef} value="content">
        <Accordion.Header>
          <Accordion.Trigger className="group flex min-h-[42px] w-full cursor-pointer items-center px-3.5 py-3 text-left text-[13px] font-normal leading-[18px] outline-none transition-colors duration-120 ease-out hover:bg-black/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 motion-reduce:transition-none dark:hover:bg-white/[0.08]">
            <span className="flex-1">{summary}</span>
            <ChevronDown className="size-3.5 text-foreground-tertiary transition-transform duration-200 ease-out group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
          </Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content forceMount inert={!expanded} aria-hidden={!expanded}>
          <AnimatedCollapse open={expanded}>{children}</AnimatedCollapse>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>
  );
}

function DetailBlock({
  children,
  count,
  label,
  summary,
  onOpenChange,
  open = false,
}: {
  children: React.ReactNode;
  count: number;
  label: string;
  summary?: string;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
}) {
  const singular =
    label === "Connectors"
      ? "connector"
      : label === "Skills"
        ? "skill"
        : label === "Accounts"
          ? "account"
          : "event";
  return (
    <section className="mt-6">
      <h3 className="mb-2 px-3.5 text-[13px] font-normal text-foreground-tertiary">{label}</h3>
      <DetailAccordion
        summary={summary ?? `${count} ${singular}${count === 1 ? "" : "s"}`}
        open={open}
        onOpenChange={onOpenChange}
      >
        {children}
      </DetailAccordion>
    </section>
  );
}

function SquareToggle({
  busy,
  checked,
  label,
  onClick,
}: {
  busy: boolean;
  checked: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <ButtonPrimitive
      aria-label={label}
      aria-pressed={checked}
      className={cn(
        "grid size-5 cursor-pointer place-items-center rounded-[6px] border outline-none transition-colors duration-120 ease-out focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-wait",
        checked
          ? "border-black bg-black text-white dark:border-white dark:bg-white dark:text-black"
          : "border-black/15 bg-background dark:border-white/20"
      )}
      disabled={busy}
      onClick={onClick}
      type="button"
      loading={busy}
      loadingSize={16}
    >
      {!busy && (checked ? <Check className="size-3" strokeWidth={2.6} /> : null)}
    </ButtonPrimitive>
  );
}

function PluginSetupCard({
  busy,
  connection,
  focusRequest,
  plugin,
  onAuthenticate,
  onConfigureOAuth,
  onConfigureToken,
  onConfigureValues,
  onDismiss,
}: {
  busy: boolean;
  connection: PluginConnectionView;
  focusRequest: number;
  plugin: PluginCatalogItemView;
  onAuthenticate: () => void;
  onConfigureOAuth: (input: { clientId: string; clientSecret: string; scope: string }) => void;
  onConfigureToken: (token: string) => void;
  onConfigureValues: (values: Record<string, ConfigValue>) => void;
  onDismiss: () => void;
}) {
  const setup = plugin.setup;
  const [values, setValues] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!focusRequest || !section) return;
    const target = section.querySelector<HTMLElement>("input:required") ??
      section.querySelector<HTMLElement>("input") ??
      section.querySelector<HTMLElement>("[data-setup-action]:not(:disabled)") ?? section;
    section.scrollIntoView({ block: "start", behavior: "instant" });
    target.scrollIntoView({ block: "nearest", behavior: "instant" });
    target.focus({ preventScroll: true });
  }, [focusRequest]);
  useEffect(() => {
    if (connection.configured) setValues({});
  }, [connection.id, connection.configured]);
  if (!setup || pluginAuthorization(connection) || connection.deviceLink) return null;

  const ready = connection.status === "ready";
  const requiresHttps = connection.oauthCallbackMode === "manual" && connection.manualCallbackSupported === false;
  const missingRequired = setup.fields.some(
    (field) => field.required && !values[field.key]?.trim() && field.default === undefined
  );
  const copy = async (label: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(null), 1_500);
  };
  const submit = () => {
    if (setup.kind === "token") {
      if (connection.configured) onAuthenticate();
      else {
        // Save the token with the account's other setup values, such as its MCP URL.
        let submitted: Record<string, ConfigValue> | null;
        try { submitted = tokenSetupValues(setup.fields, values); } catch (error) {
          setValidationError(error instanceof Error ? error.message : "Check the connection details.");
          return;
        }
        setValidationError(null);
        if (submitted) onConfigureValues(submitted);
        else onConfigureToken(values.token?.trim() ?? "");
      }
      return;
    }
    if (setup.kind === "oauth_client" && (!connection.configured || Object.keys(values).length)) {
      onConfigureOAuth({
        clientId: values.clientId?.trim() ?? "",
        clientSecret: values.clientSecret ?? "",
        scope: values.scope?.trim() || setup.requiredScopes.join(" "),
      });
      return;
    }
    // Save account setup (including a remote URL) before OAuth discovery.
    if ((setup.kind === "none" || setup.kind === "oauth") && !connection.configured && setup.fields.length) {
      let submitted: Record<string, ConfigValue>;
      try { submitted = pluginSetupValues(setup.fields, values); } catch (error) {
        setValidationError(error instanceof Error ? error.message : "Check the connection details.");
        return;
      }
      setValidationError(null);
      onConfigureValues(submitted);
      return;
    }
    onAuthenticate();
  };
  const actionLabel = ready
    ? "Connected"
    : setup.kind === "token"
      ? connection.configured
        ? "Reconnect"
        : "Save token and connect"
      : setup.kind === "oauth_client"
        ? connection.configured
          ? "Authorize account"
          : "Save credentials and continue"
        : setup.kind === "none" ? "Connect" : !connection.configured && setup.fields.some(field => field.format === "mcp-url")
          ? "Validate URL and connect" : "Continue to authorization";

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={setup.title}
      className={cn(
        "mt-5 overflow-hidden rounded-[12px] border",
        ready
          ? "border-emerald-500/20 bg-emerald-500/[0.045]"
          : "border-black/[0.07] bg-black/[0.025] dark:border-white/[0.08] dark:bg-white/[0.035]"
      )}
    >
      <div className="flex items-start gap-3 px-4 py-3.5">
        <span
          className={cn(
            "mt-0.5 grid size-7 shrink-0 place-items-center rounded-full",
            ready
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "bg-black/[0.06] text-foreground-secondary dark:bg-white/[0.08]"
          )}
        >
          {ready ? (
            <Check className="size-3.5" strokeWidth={2.4} />
          ) : (
            <KeyRound className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <div className="text-[12px] font-medium">
              {ready ? `${plugin.name} is connected` : setup.title}
            </div>
            {setup.documentationUrl ? (
              <a
                className="inline-flex shrink-0 items-center gap-1 text-[10px] text-foreground-tertiary hover:text-foreground"
                href={setup.documentationUrl}
                rel="noreferrer"
                target="_blank"
              >
                Setup guide <ExternalLink className="size-2.5" />
              </a>
            ) : null}
          </div>
          <p className="mt-0.5 text-[10.5px] leading-4 text-foreground-secondary">
            {ready
              ? `${connection.tools.length} tools are available from this account.`
              : setup.description}
          </p>
        </div>
      </div>

      {!ready ? (
        <div className="border-t border-black/[0.055] px-4 py-4 dark:border-white/[0.07]">
          {setup.steps.length ? (
            <ol className="grid gap-2.5">
              {setup.steps.map((step, index) => (
                <li
                  className="flex gap-2.5 text-[10.5px] leading-4 text-foreground-secondary"
                  key={step}
                >
                  <span className="grid size-[18px] shrink-0 place-items-center rounded-full border border-black/10 text-[9px] font-medium text-foreground dark:border-white/15">
                    {index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          ) : null}

          {requiresHttps ? (
            <p className="mt-3 text-[10px] leading-4 text-foreground-secondary">
              This provider requires an HTTPS OpenTeam address. Configure Tailscale Serve or your own HTTPS domain before signing in. Callback paste is not supported.
            </p>
          ) : setup.kind === "oauth_client" && connection.oauthRedirectUrl ? (
            <div className="mt-3 rounded-[8px] border border-black/[0.06] bg-background px-3 py-2.5 dark:border-white/[0.08] dark:bg-black/15">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[9.5px] font-medium uppercase tracking-[0.04em] text-foreground-tertiary">
                  {connection.oauthCallbackMode === "manual" ? "Manual callback URI" : "Authorized redirect URI"}
                </span>
                <ButtonPrimitive
                  className="inline-flex items-center gap-1 text-[9.5px] text-foreground-secondary hover:text-foreground"
                  onClick={() => void copy("callback", connection.oauthRedirectUrl ?? "")}
                  type="button"
                >
                  {copied === "callback" ? (
                    <Check className="size-3" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                  {copied === "callback" ? "Copied" : "Copy"}
                </ButtonPrimitive>
              </div>
              <code className="mt-1 block select-all break-all text-[10px] text-foreground">
                {connection.oauthRedirectUrl}
              </code>
              {<p className="mt-2 text-[10px] leading-4 text-foreground-secondary">
                {connection.oauthCallbackMode === "manual"
                  ? GOOGLE_PLUGIN_KEYS.includes(plugin.key)
                    ? "Your server uses HTTP. For Google, create a Desktop app OAuth client. Approve access in your browser, then paste the complete callback URL into OpenTeam on this device."
                    : "Approve access in your browser, then paste the complete callback URL into OpenTeam on this device, even if the localhost page cannot load."
                  : "Register this exact URL with your provider’s Web application OAuth client. HTTPS sign-in returns automatically on desktop or iOS."}
              </p>}
            </div>
          ) : null}

          {setup.requiredScopes.length ? (
            <details className="animated-disclosure mt-3 text-[10px] text-foreground-secondary">
              <summary className="cursor-pointer select-none text-foreground-secondary">
                Required provider scopes ({setup.requiredScopes.length})
              </summary>
              <div className="mt-2 flex items-start gap-2 rounded-[8px] bg-black/[0.025] p-2.5 dark:bg-black/15">
                <code className="min-w-0 flex-1 whitespace-pre-wrap break-all leading-4">
                  {setup.requiredScopes.join("\n")}
                </code>
                <ButtonPrimitive
                  aria-label="Copy required scopes"
                  className="grid size-6 shrink-0 place-items-center rounded-[6px] hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                  onClick={() => void copy("scopes", setup.requiredScopes.join(" "))}
                  type="button"
                >
                  {copied === "scopes" ? <Check className="size-3" /> : <Copy className="size-3" />}
                </ButtonPrimitive>
              </div>
            </details>
          ) : null}

          {setup.fields.length && !connection.configured ? (
            <PluginSetupFields fields={setup.fields} values={values} onChange={(key, value) => {
              setValues(current => ({ ...current, [key]: value }));
              setValidationError(null);
            }} />
          ) : connection.configured && setup.fields.length ? (
            <div className="mt-3 text-[10px] text-foreground-secondary">
              Settings saved. {connection.status === "ready" ? "Connection verified." : "A successful connection is required to verify access."}
            </div>
          ) : null}

          {validationError ? <p role="alert" className="mt-3 text-[10.5px] text-red-600 dark:text-red-400">{validationError}</p> : null}
          {connection.statusMessage ? (
            <p className="mt-3 text-[10px] leading-4 text-foreground-tertiary">
              {connection.statusMessage}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <ButtonPrimitive
              data-setup-action
              className={primaryButton}
              disabled={busy || requiresHttps || (!connection.configured && missingRequired)}
              onClick={submit}
              type="button"
              loading={busy}
            >
              {requiresHttps ? "HTTPS required" : actionLabel}
            </ButtonPrimitive>
            <ButtonPrimitive className={secondaryButton} type="button" disabled={busy} onClick={onDismiss}>Set up later</ButtonPrimitive>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ConnectionSettingsRow({
  busy,
  connection,
  onAuthenticate,
  onConfigureOAuth,
  onConfigureCallback,
  onConfigureToken,
  onInstructions,
  onRemove,
  onRename,
  onRestart,
  onSavePreferences,
}: {
  busy: boolean;
  connection: PluginConnectionView;
  onAuthenticate: () => void;
  onConfigureOAuth: (input: { clientId: string; clientSecret: string; scope: string }) => void;
  onConfigureCallback?: (input: OAuthCallbackSettings) => void;
  onConfigureToken: (token: string) => void;
  onInstructions: (instructions: string) => void;
  onRemove: () => void;
  onRename: (alias: string) => void;
  onRestart: () => void;
  onSavePreferences: (values: Record<string, ConfigValue>) => Promise<boolean>;
}) {
  const [alias, setAlias] = useState(connection.alias);
  const [instructions, setInstructions] = useState(connection.instructions);
  const [token, setToken] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthScope, setOauthScope] = useState("");
  const [callbackMode, setCallbackMode] = useState<OAuthCallbackSettings["oauthCallbackMode"]>("auto");
  const [manualSupported, setManualSupported] = useState(true);
  const [configuration, setConfiguration] = useState<PluginConfigurationView | null>(null);
  useEffect(() => { let active = true; void api.pluginConfiguration(connection.id).then(config => { if (active) { setConfiguration(config); setCallbackMode(config.oauthCallbackMode ?? "auto"); setManualSupported(config.manualCallbackSupported !== false); } }).catch(() => {}); return () => { active = false; }; }, [connection.id]);
  const [callbackPort, setCallbackPort] = useState(connection.oauthLoopbackPort ?? 0);
  const field =
    "h-8 rounded-[7px] border border-black/[0.08] bg-background px-2 text-[10.5px] outline-none dark:border-white/10 dark:bg-[#1d1d1d]";
  useEffect(() => setAlias(connection.alias), [connection.alias]);
  useEffect(() => setInstructions(connection.instructions), [connection.instructions]);
  useEffect(() => {
    setCallbackPort(connection.oauthLoopbackPort ?? 0);
  }, [connection.oauthLoopbackPort]);
  return (
    <div className="border-t border-black/[0.055] px-3 py-3 first:border-t-0 dark:border-white/[0.065]">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium">
          {connection.name} · {connection.alias}
        </span>
        <span className="text-[10px] capitalize text-foreground-tertiary">
          {connection.transport} · {connection.status.replace("_", " ")}
        </span>
        {connection.auth === "oauth" && connection.status !== "ready" ? (
          <ButtonPrimitive
            className={secondaryButton}
            disabled={busy}
            onClick={onAuthenticate}
            type="button"
          >
            Authenticate
          </ButtonPrimitive>
        ) : null}
        <ButtonPrimitive className={secondaryButton} disabled={busy} onClick={onRestart} type="button">
          Restart
        </ButtonPrimitive>
      </div>
      <div className="mt-3 grid grid-cols-[minmax(110px,0.7fr)_minmax(180px,1.4fr)_auto] gap-2 max-sm:grid-cols-1">
        <input
          aria-label="Account alias"
          className={field}
          onChange={(e) => setAlias(e.target.value)}
          value={alias}
        />
        <input
          aria-label="Connector instructions"
          className={field}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="Instructions, e.g. reply in threads"
          value={instructions}
        />
        <div className="flex gap-1.5">
          <ButtonPrimitive
            className={secondaryButton}
            disabled={busy || alias.trim() === connection.alias}
            onClick={() => onRename(alias.trim())}
            type="button"
          >
            Rename
          </ButtonPrimitive>
          <ButtonPrimitive
            className={secondaryButton}
            disabled={busy || instructions.trim() === connection.instructions}
            onClick={() => onInstructions(instructions)}
            type="button"
          >
            Save
          </ButtonPrimitive>
        </div>
      </div>
      {connection.auth === "token" && connection.status !== "ready" ? (
        <div className="mt-2 flex gap-2">
          <input
            aria-label="Bearer token"
            className={cn(field, "min-w-0 flex-1 font-mono")}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Bearer token"
            type="password"
            value={token}
          />
          <ButtonPrimitive
            className={secondaryButton}
            disabled={busy || !token}
            onClick={() => onConfigureToken(token)}
            type="button"
          >
            Save token
          </ButtonPrimitive>
        </div>
      ) : null}
      {connection.auth === "oauth" && onConfigureCallback ? (
        <div className="mt-3 grid gap-2 text-[10.5px]">
          <label className="grid gap-1">Sign-in callback
            <PluginSelect
              className={field}
              label="Sign-in callback"
              value={callbackMode}
              onChange={value => setCallbackMode(value as OAuthCallbackSettings["oauthCallbackMode"])}
              options={[
                { value: "auto", label: "Automatic (recommended)" },
                { value: "manual", label: "Paste callback URL", disabled: !manualSupported },
                { value: "desktop", label: "Desktop listener (advanced)" },
                { value: "server", label: "Server callback" },
              ]}
            />
          </label>
          {callbackMode === "desktop" && <label className="grid gap-1">Desktop callback port (0 = automatic)
            <input className={field} aria-label="Desktop callback port" type="number" min={0} max={65535} value={callbackPort} onChange={event => setCallbackPort(Number(event.target.value))} />
          </label>}
          <p className="text-foreground-secondary">Automatic uses HTTPS when your server has it, or callback paste for HTTP. For Google use a Web application client with HTTPS, or a Desktop app client for manual paste. Changing the method may require a new provider client.</p>
          {!manualSupported && <p className="text-foreground-secondary">This provider requires an HTTPS server callback. Use Tailscale Serve or your own HTTPS domain.</p>}
          <ButtonPrimitive className={cn(secondaryButton, "justify-self-start")} type="button" disabled={busy} onClick={() => onConfigureCallback({ oauthCallbackMode: callbackMode, oauthLoopbackPort: callbackPort })}>Save callback settings</ButtonPrimitive>
        </div>
      ) : null}
      {connection.auth === "oauth" && connection.status !== "ready" ? (
        <div className="mt-3 rounded-[9px] bg-black/[0.035] p-3 dark:bg-black/20">
          <div className="mb-2 text-[10.5px] leading-4 text-foreground-secondary">
            {connection.oauthCallbackMode === "manual" ? "Manual sign-in uses a loopback callback. For Google, create a Desktop app client:" : "Current callback URL (save callback settings before registering it):"}
            <code className="mt-1 block select-all break-all text-[10px] text-foreground">
              {connection.oauthRedirectUrl}
            </code>
          </div>
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <input
              aria-label="OAuth client ID"
              className={field}
              onChange={(event) => setOauthClientId(event.target.value)}
              placeholder="OAuth client ID"
              value={oauthClientId}
            />
            <input
              aria-label="OAuth client secret"
              className={field}
              onChange={(event) => setOauthClientSecret(event.target.value)}
              placeholder="OAuth client secret (optional)"
              type="password"
              value={oauthClientSecret}
            />
            <input
              aria-label="OAuth scopes"
              className={cn(field, "col-span-2 max-sm:col-span-1")}
              onChange={(event) => setOauthScope(event.target.value)}
              placeholder="Scopes (optional, space separated)"
              value={oauthScope}
            />
          </div>
          <ButtonPrimitive
            className={cn(secondaryButton, "mt-2")}
            disabled={busy || !oauthClientId.trim()}
            onClick={() =>
              onConfigureOAuth({
                clientId: oauthClientId.trim(),
                clientSecret: oauthClientSecret,
                scope: oauthScope.trim(),
              })
            }
            type="button"
          >
            Save client and authenticate
          </ButtonPrimitive>
        </div>
      ) : null}
      <PluginPreferences config={configuration} busy={busy} onSave={async values => {
        const saved = await onSavePreferences(values);
        if (saved) setConfiguration(current => current ? { ...current, values: { ...current.values, ...values } } : current);
        return saved;
      }} />
      <ButtonPrimitive
        className="mt-3 text-[10.5px] text-red-600 hover:underline dark:text-red-400"
        disabled={busy}
        onClick={onRemove}
        type="button"
      >
        Remove account
      </ButtonPrimitive>
    </div>
  );
}

export function PluginDetail({
  advancedSettings,
  onReviewUpdate,
  busy,
  data,
  plugin,
  onAddAccount,
  onCheckAccount,
  onAuthenticate,
  onCancelAuthentication,
  onConfigureToken,
  onConfigureOAuth,
  onConfigureCallback,
  onConfigureValues,
  onSavePreferences,
  onInstructions,
  onInstall,
  onRemoveAccount,
  onRename,
  onRemove,
  onRestart,
  onToggle,
  onUpdateEnvironment,
  updateAvailable,
}: {
  busy: string | null;
  data: PluginSettingsView;
  plugin: PluginCatalogItemView;
  onAddAccount: (connection: PluginConnectionView, alias: string, onCreated: () => void) => void;
  onCheckAccount: (connection: PluginConnectionView) => void;
  onAuthenticate: (connection: PluginConnectionView, force?: boolean) => void;
  onCancelAuthentication: (connection: PluginConnectionView) => void;
  onConfigureToken: (connection: PluginConnectionView, token: string) => void;
  onConfigureOAuth: (
    connection: PluginConnectionView,
    input: { clientId: string; clientSecret: string; scope: string }
  ) => void;
  onConfigureCallback?: (connection: PluginConnectionView, input: OAuthCallbackSettings) => void;
  onConfigureValues: (connection: PluginConnectionView, values: Record<string, ConfigValue>) => void;
  onSavePreferences: (connection: PluginConnectionView, values: Record<string, ConfigValue>) => Promise<boolean>;
  onInstructions: (connection: PluginConnectionView, instructions: string) => void;
  onInstall: (plugin: PluginCatalogItemView, values?: Record<string, string>) => void;
  onRemoveAccount: (connection: PluginConnectionView) => void;
  onRename: (connection: PluginConnectionView, alias: string) => Promise<boolean>;
  onRemove: (plugin: PluginCatalogItemView) => void;
  onRestart: (connection: PluginConnectionView) => void;
  onToggle: (connection: PluginConnectionView) => void;
  onUpdateEnvironment?: (plugin: PluginCatalogItemView, values: Record<string, string>) => Promise<boolean>;
  advancedSettings?: React.ReactNode;
  onReviewUpdate: () => void;
  updateAvailable: boolean;
}) {
  const [setupValues, setSetupValues] = useState<Record<string, string>>({});
  const [environmentValues, setEnvironmentValues] = useState<Record<string, string>>({});
  const [setupRequest, setSetupRequest] = useState<{ accountId: string; sequence: number } | null>(null);
  const [dismissedSetupIds, setDismissedSetupIds] = useState<string[]>([]);
  // Install, uninstall and environment saves share one busy key; remember which
  // control started the work so only that one shows progress.
  const [pluginAction, setPluginAction] = useState<"install" | "uninstall" | "environment" | null>(null);
  const pluginBusy = busy === plugin.key;
  const install = installFor(data, plugin.key);
  const connections = install?.connections ?? [];
  const pluginTools = uniquePluginTools(connections);
  const accountsWithTools = connections.filter(connection => connection.tools.length > 0).length;
  const setupConnection =
    connections.find((c) => c.id === setupRequest?.accountId && c.status !== "ready") ??
    connections.find((c) => !dismissedSetupIds.includes(c.id) && c.status !== "ready" && !c.configured);
  const recentActivity = data.activity
    .filter((entry) => entry.pluginKey === plugin.key)
    .slice(0, 8);
  return (
    <div className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 max-sm:px-5">
      <div className="group/plugin-heading flex items-center gap-3 pt-1">
        <PluginMark logoUrl={plugin.logoUrl} name={plugin.name} size="lg" />
        <div className="min-w-0 flex-1 pt-1">
          <h1 tabIndex={-1} className="flex items-center gap-1.5 text-[16px] font-medium">{plugin.name}</h1>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12px] text-foreground-secondary">
            <span>{plugin.publisher}</span>
            {plugin.sourceUrl || plugin.homepageUrl ? (
              <a
                className="inline-flex items-center gap-1 hover:text-foreground"
                href={plugin.sourceUrl ?? plugin.homepageUrl ?? undefined}
                rel="noreferrer"
                target="_blank"
              >
                {plugin.sourceUrl ? "View Source" : "Website"} <ExternalLink className="size-2.5" />
              </a>
            ) : null}
          </div>
        </div>
        {!install ? (
          <ButtonPrimitive
            className={cn(primaryButton, "h-9 px-4")}
            disabled={
              pluginBusy ||
              plugin.setupFields.some((field) => field.required && !setupValues[field.key]?.trim())
            }
            onClick={() => {
              setPluginAction("install");
              onInstall(plugin, setupValues);
            }}
            type="button"
            loading={pluginBusy && pluginAction === "install"}
            loadingLabel="Adding…"
          >
            Add
          </ButtonPrimitive>
        ) : (
          <ButtonPrimitive
            className={cn(secondaryButton, "h-9 px-4")}
            disabled={pluginBusy}
            onClick={() => {
              setPluginAction("uninstall");
              onRemove(plugin);
            }}
            type="button"
            loading={pluginBusy && pluginAction === "uninstall"}
            loadingLabel="Uninstalling…"
          >
            Uninstall
          </ButtonPrimitive>
        )}
      </div>
      <p className="mt-4 max-w-[720px] text-[12px] leading-[18px] text-foreground-secondary">
        {plugin.description}
      </p>
      {install && updateAvailable && (
        <div className="mt-4 flex items-center gap-3 rounded-[14px] bg-blue-500/[0.08] px-3.5 py-3 dark:bg-blue-400/[0.12]">
          <CircleArrowUp aria-hidden className="size-4 shrink-0 text-blue-600 dark:text-blue-400" strokeWidth={1.8} />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium leading-[18px]">Update available</p>
            <p className="mt-0.5 text-[12px] leading-4 text-foreground-secondary">See what changes before you update.</p>
          </div>
          <ButtonPrimitive
            className={secondaryButton}
            onClick={onReviewUpdate}
            type="button"
          >
            Review update
          </ButtonPrimitive>
        </div>
      )}

      {plugin.installationSteps?.length ? (
        <StepsDisclosure
          className="mt-4"
          open={!install && plugin.setupFields.some((field) => field.required)}
          steps={plugin.installationSteps}
          summary="Installation steps"
        />
      ) : null}
      {!install && plugin.setup ? (
        <StepsDisclosure
          className="mt-2"
          intro={plugin.setup.description}
          link={plugin.setup.documentationUrl ? { href: plugin.setup.documentationUrl, label: "Provider setup guide" } : undefined}
          steps={plugin.setup.steps}
          summary={`Provider setup: ${plugin.setup.title}`}
        />
      ) : null}
      {!install && plugin.setupFields.length ? (
        <div className="mt-5 grid grid-cols-2 gap-2 rounded-[10px] bg-black/[0.035] p-3 dark:bg-white/[0.045] max-sm:grid-cols-1">
          {plugin.setupFields.map((field) => (
            <label className="space-y-1" key={field.key}>
              <span className="block text-[10.5px] text-foreground-secondary">{field.label}</span>
              <input
                className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[11px] outline-none placeholder:text-foreground-tertiary dark:border-white/[0.09]"
                onChange={(event) =>
                  setSetupValues((current) => ({ ...current, [field.key]: event.target.value }))
                }
                placeholder={field.placeholder}
                type={field.secret ? "password" : "text"}
                value={setupValues[field.key] ?? ""}
              />
              {field.helpText ? (
                <span className="block text-[9.5px] leading-3.5 text-foreground-tertiary">{field.helpText}</span>
              ) : null}
            </label>
          ))}
        </div>
      ) : null}
      {install && onUpdateEnvironment && plugin.setupFields.some((field) => field.environment) ? (
        <form
          className="mt-5 rounded-[10px] bg-black/[0.035] p-3 dark:bg-white/[0.045]"
          onSubmit={(event) => {
            event.preventDefault();
            const values = Object.fromEntries(
              Object.entries(environmentValues).filter(([, value]) => value.trim())
            );
            setPluginAction("environment");
            void onUpdateEnvironment(plugin, values).then((saved) => {
              if (saved) setEnvironmentValues({});
            });
          }}
        >
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            {plugin.setupFields
              .filter((field) => field.environment)
              .map((field) => (
                <label className="space-y-1" key={field.key}>
                  <span className="block text-[10.5px] text-foreground-secondary">
                    {field.label} ·{" "}
                    {install.configuredEnvironment?.includes(field.environment!) ? "Saved" : "Not set"}
                  </span>
                  <input
                    className="h-8 w-full rounded-[7px] border border-black/[0.08] bg-background px-2.5 text-[11px] outline-none dark:border-white/[0.09]"
                    onChange={(event) =>
                      setEnvironmentValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder="Enter a new value to replace it"
                    type="password"
                    value={environmentValues[field.key] ?? ""}
                  />
                </label>
              ))}
          </div>
          <ButtonPrimitive
            className={cn(secondaryButton, "mt-2 h-8 px-3")}
            disabled={pluginBusy || !Object.values(environmentValues).some((value) => value.trim())}
            type="submit"
            loading={pluginBusy && pluginAction === "environment"}
            loadingLabel="Saving…"
          >
            Save
          </ButtonPrimitive>
        </form>
      ) : null}

      {connections.length ? (
        <section className="mt-8">
          <h3 className="mb-1.5 px-3.5 text-[13px] text-foreground-tertiary">Accounts</h3>
          <div className="overflow-hidden rounded-[14px] bg-[#77777717]">
            {connections.map((connection) => (
              <PluginAccountRow
                key={connection.id}
                connection={connection}
                busy={busy === connection.id}
                onRename={(alias) => onRename(connection, alias)}
                onCheckAccount={() => onCheckAccount(connection)}
                onRemove={() => onRemoveAccount(connection)}
                onCancelAuthentication={() => onCancelAuthentication(connection)}
                onConnect={(force = false) => {
                  if (!connection.configured && plugin.setup) {
                    setSetupRequest(request => ({ accountId: connection.id, sequence: (request?.sequence ?? 0) + 1 }));
                  }
                  else if (connection.auth === "oauth")
                    onAuthenticate(connection, force);
                  else onRestart(connection);
                }}
              >
                <ConnectionSettingsRow
                  busy={busy === connection.id}
                  connection={connection}
                  onAuthenticate={() => onAuthenticate(connection)}
                  onConfigureOAuth={(input) => onConfigureOAuth(connection, input)}
                  onConfigureCallback={onConfigureCallback ? input => onConfigureCallback(connection, input) : undefined}
                  onConfigureToken={(token) => onConfigureToken(connection, token)}
                  onInstructions={(instructions) => onInstructions(connection, instructions)}
                  onRemove={() => onRemoveAccount(connection)}
                  onRename={(alias) => onRename(connection, alias)}
                  onRestart={() => onRestart(connection)}
                  onSavePreferences={(values) => onSavePreferences(connection, values)}
                />
                {connection.status === "ready" && (
                  <ButtonPrimitive
                    type="button"
                    className="my-2 text-[12px] text-foreground-secondary hover:text-foreground"
                    onClick={() => onToggle(connection)}
                  >
                    Disconnect
                  </ButtonPrimitive>
                )}
              </PluginAccountRow>
            ))}
            <AddPluginAccount connections={connections} busy={Boolean(busy)} onAdd={onAddAccount} />
          </div>
          {setupConnection && plugin.setup ? (
            <PluginSetupCard
              key={setupConnection.id}
              busy={busy === setupConnection.id}
              connection={setupConnection}
              focusRequest={setupRequest?.accountId === setupConnection.id ? setupRequest.sequence : 0}
              onAuthenticate={() => onAuthenticate(setupConnection)}
              onConfigureOAuth={(input) => onConfigureOAuth(setupConnection, input)}
              onConfigureToken={(token) => onConfigureToken(setupConnection, token)}
              onConfigureValues={(values) => onConfigureValues(setupConnection, values)}
              onDismiss={() => { setDismissedSetupIds(ids => [...ids, setupConnection.id]); setSetupRequest(null); }}
              plugin={plugin}
            />
          ) : null}
        </section>
      ) : null}
      {pluginTools.length ? (
        <DetailBlock count={pluginTools.length} label="Tools" summary={`${pluginTools.length} tools available`}>
          {pluginTools.map(tool => <div key={tool.name} className="border-t border-foreground/[0.06] px-3.5 py-3">
            <div className="flex items-center justify-between gap-3 text-[13px]"><span className="break-all">{tool.name}</span>{tool.aliases.length < accountsWithTools && <span className="shrink-0 text-[12px] text-foreground-secondary">{tool.aliases.join(", ")}</span>}</div>
            <p className="mt-1 text-[12px] leading-5 text-foreground-secondary">{tool.description}</p>
          </div>)}
        </DetailBlock>
      ) : null}
      {plugin.connections.length ? (
        <DetailBlock count={plugin.connections.length} label="Connectors">
          {plugin.connections.map((connection) => (
            <div
              key={connection.key}
              className="flex min-h-[42px] items-center justify-between gap-2 border-t border-black/[0.055] px-3.5 text-[13px] first:border-t-0 dark:border-white/[0.065]"
            >
              <span>{connection.name}</span>
              <span className="text-[12px] text-foreground-secondary">Connector</span>
            </div>
          ))}
        </DetailBlock>
      ) : null}

      {plugin.skills.length ? (
        <DetailBlock count={plugin.skills.length} label="Skills">
          {[...plugin.skills]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((skill) => (
              <div
                className="flex min-h-[42px] items-center gap-2 border-t border-black/[0.055] px-3.5 first:border-t-0 dark:border-white/[0.065]"
                key={skill.name}
              >
                <span className="shrink-0 text-[13px]">{skill.name}</span>
                <span
                  className="min-w-0 flex-1 truncate text-[13px] text-foreground-tertiary"
                  title={skill.description}
                >
                  {skill.description}
                </span>
              </div>
            ))}
        </DetailBlock>
      ) : null}

      <section className="mt-6">
        <h3 className="mb-2 px-3.5 text-[13px] text-foreground-tertiary">Information</h3>
        <dl className="plugin-management-card px-3.5 text-[13px]">
          <div className="flex min-h-[42px] items-center justify-between gap-3"><dt>Publisher</dt><dd className="text-foreground-secondary">{plugin.publisher}</dd></div>
          <div className="flex min-h-[42px] items-center justify-between gap-3 border-t border-foreground/10"><dt>Version</dt><dd className="text-foreground-secondary">{install?.version ?? plugin.version}</dd></div>
        </dl>
      </section>
      {install && advancedSettings ? <section className="mt-6">
        <h3 className="mb-2 px-3.5 text-[13px] text-foreground-tertiary">Settings</h3>
        <DetailAccordion revealOnOpen summary="Advanced settings">
          <div className="border-t border-foreground/10">{advancedSettings}</div>
        </DetailAccordion>
      </section> : null}
      {recentActivity.length ? (
        <DetailBlock count={recentActivity.length} label="Activity" open={false}>
          {recentActivity.map((entry) => (
            <div
              className="flex min-h-10 items-center gap-3 border-t border-black/[0.055] px-3 text-[10.5px] first:border-t-0 dark:border-white/[0.065]"
              key={entry.id}
            >
              <span className="min-w-0 flex-1 truncate">{entry.summary}</span>
              <span className="text-foreground-tertiary">
                {new Date(entry.createdAt).toLocaleString()}
              </span>
            </div>
          ))}
        </DetailBlock>
      ) : null}
    </div>
  );
}
