import { PluginSelect } from "./plugin-select";
import type { PluginSettingsView } from "@openteam/contracts";
import type { PluginManagementView } from "@openteam/contracts/plugin-management";
import { Check, Copy } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { api } from "../../../client/openteam-api";
const ConnectionConfiguration = lazy(() => import("./connection-configuration").then(module => ({default:module.ConnectionConfiguration})));
const loadPackageStudio = () => import("./package-studio");
const PackageStudio = lazy(() => loadPackageStudio().then(module => ({default:module.PackageStudio})));
const loadPrivateSkills = () => import("./private-skills");
const PrivateSkills = lazy(() => loadPrivateSkills().then(module => ({default:module.PrivateSkills})));
export const preloadPluginManagement = () => Promise.all([loadPrivateSkills(), loadPackageStudio()]);
import { cn } from "../../../lib/cn";
import { ButtonPrimitive } from "../../ui/button-primitive";
import { Skeleton } from "../../ui/skeleton";
import { usePluginPackage } from "./plugin-package-review";
import {
  cardFieldClass,
  downloadPlugin,
  PluginButton,
  SettingRow,
  SettingsGroup,
  SettingsRowsSkeleton,
  StatusLabel,
  usePluginOperation,
} from "./plugin-ui";

type Section = "installed" | "private" | "develop";

const skillSync = (status: string | undefined) =>
  status === "ready"
    ? { tone: "good" as const, label: "Ready" }
    : status === "error"
      ? { tone: "bad" as const, label: "Couldn't sync" }
      : { tone: "neutral" as const, label: "Syncing" };

export default function PluginWorkspace({
  settings,
  refresh,
  initialSection = "installed",
  initialPluginKey,
  updateAvailable,
  onReviewUpdate,
  settingsEpoch = 0,
}: {
  settings: PluginSettingsView;
  refresh: () => Promise<unknown>;
  initialSection?: Section;
  initialPluginKey?: string | null;
  updateAvailable?: boolean;
  onReviewUpdate?: () => void;
  settingsEpoch?: number;
}) {
  const section = initialSection;
  const [data, setData] = useState<PluginManagementView | null>(null);
  const [key] = useState(
    settings.installs.some((install) => install.pluginKey === initialPluginKey)
      ? initialPluginKey!
      : (settings.installs[0]?.pluginKey ?? "")
  );
  const installed = settings.installs.find((entry) => entry.pluginKey === key);
  const { view: packageView, error: packageError, retry } = usePluginPackage(
    section === "installed" ? key : "", installed?.packageDigest, settingsEpoch, updateAvailable
  );
  const [connectionId, setConnectionId] = useState("");
  // Sources, drafts and private skills only feed Develop and Private skills.
  const load = useCallback(async () => {
    try {
      await refresh();
      if (section !== "installed") setData(await api.pluginManagement());
    } catch (error) {
      if (section === "installed") retry();
      throw error;
    }
  }, [refresh, retry, section]);
  const operation = usePluginOperation(load);
  useEffect(() => {
    if (section !== "installed") void operation.run(async () => setData(await api.pluginManagement()));
  }, []);
  const connection =
    installed?.connections.find((entry) => entry.id === connectionId) ?? installed?.connections[0];
  const resolvedConnectionId = connection?.id ?? "";
  useEffect(() => {
    // Keep the implicit first selection stable when saving reorders the accounts.
    setConnectionId(resolvedConnectionId);
  }, [resolvedConnectionId]);
  if (section !== "installed")
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-2 max-sm:px-5">
          <Suspense fallback={<p className="text-sm">Loading plugin management…</p>}>
            {operation.feedback}
            {!data ? (
              <p className="text-sm">Loading plugin management…</p>
            ) : section === "develop" ? (
              <PackageStudio data={data} refresh={load} />
            ) : (
              <PrivateSkills data={data} refresh={load} />
            )}
          </Suspense>
        </div>
      </div>
    );
  if (!installed)
    return (
      <p className="px-3.5 py-3 text-[13px] text-foreground-secondary">
        Browse plugins or load a package from Develop to get started.
      </p>
    );
  const hasSkills = packageView ? packageView.definition.skills.length > 0 : installed.hasSkills;
  const hasAccounts = installed.connections.length > 0;
  const sync = skillSync(packageView?.skillSyncStatus);
  const packageGroup = (
    <SettingsGroup title="Package">
      {operation.error || operation.message ? <div className="pb-2">{operation.feedback}</div> : null}
      {packageError ? (
        <SettingRow label="Couldn’t load package details" description={packageError}>
          <PluginButton onClick={retry}>Retry</PluginButton>
        </SettingRow>
      ) : null}
      {packageView?.update && onReviewUpdate ? (
        <SettingRow label={`Version ${packageView.update.definition.version} is available`} description={`You have ${packageView.definition.version}`}>
          <PluginButton primary disabled={operation.busy} onClick={onReviewUpdate}>
            Review update
          </PluginButton>
        </SettingRow>
      ) : null}
      <SettingRow label="Package ID" description="Identifies the exact files installed">
        {packageView ? (
          <>
            <code className="font-mono text-[12px] text-foreground-secondary" title={packageView.digest}>
              {packageView.digest.slice(0, 16)}
            </code>
            <CopyButton value={packageView.digest} label="Copy package ID" />
          </>
        ) : (
          packageError ? null : <Skeleton aria-label="Loading package" className="h-3.5 w-32 rounded-full bg-foreground/[0.08]" />
        )}
      </SettingRow>
      {hasSkills ? (
        <SettingRow
          label="Skill files"
          description={
            !packageView ? (
              "Checking your Bots’ computers"
            ) : packageView.skillSyncStatus === "error" ? (
              <>
                Your Bots don’t have this version’s skills yet
                {packageView.skillSyncError ? (
                  <span
                    className="mt-0.5 line-clamp-2 block break-all font-mono text-[11px] text-foreground-tertiary"
                    title={packageView.skillSyncError}
                  >
                    {packageView.skillSyncError}
                  </span>
                ) : null}
              </>
            ) : packageView.skillSyncStatus === "ready" ? (
              "Copied to your Bots’ computers"
            ) : (
              "Copying to your Bots’ computers"
            )
          }
        >
          {packageView ? (
            <>
              <StatusLabel tone={sync.tone}>{sync.label}</StatusLabel>
              {packageView.skillSyncStatus !== "ready" && (
                <PluginButton
                  disabled={operation.busy}
                  loading={operation.pending === "sync"}
                  loadingLabel="Retrying…"
                  onClick={() =>
                    void operation.run(() => api.syncPluginSkills(), undefined, { key: "sync" })
                  }
                >
                  Retry
                </PluginButton>
              )}
            </>
          ) : (
            <Skeleton aria-hidden className="h-3.5 w-16 rounded-full bg-foreground/[0.08]" />
          )}
        </SettingRow>
      ) : null}
      <SettingRow label="Export package" description="Download this plugin’s files as a ZIP">
        <PluginButton
          disabled={operation.busy}
          loading={operation.pending === "export"}
          loadingLabel="Exporting…"
          onClick={() => void operation.run(() => downloadPlugin(key), undefined, { refreshAfter: false, key: "export" })}
        >
          Export
        </PluginButton>
      </SettingRow>
      {packageView?.hasRollback ? (
        <SettingRow
          label="Previous version"
          description={
            hasAccounts
              ? "Go back to the package installed before the last change, then reconnect its accounts"
              : "Go back to the package installed before the last change"
          }
        >
          <PluginButton
            disabled={operation.busy}
            loading={operation.pending === "restore"}
            loadingLabel="Restoring…"
            onClick={() =>
              void operation.run(
                () => api.rollbackPlugin(key, packageView.digest),
                hasAccounts ? "Previous version restored. Reconnect its accounts." : "Previous version restored.",
                { key: "restore" }
              )
            }
          >
            Restore
          </PluginButton>
        </SettingRow>
      ) : null}
    </SettingsGroup>
  );
  // Account settings are what people open this section for; the package facts apply to every account, so they close it.
  return (
    <div>
      {connection ? (
        <Suspense fallback={<SettingsRowsSkeleton title="Connection" rows={3} />}>
          <ConnectionConfiguration
            key={`${connection.id}:${installed.packageDigest ?? installed.version}`}
            connection={connection}
            settings={settings}
            refresh={load}
            accountPicker={
              installed.connections.length > 1 ? (
                <PluginSelect
                  label="Connection / account"
                  className={cn(cardFieldClass, "h-7 min-h-7 w-auto max-w-[260px] py-0 text-[12px]")}
                  value={connection.id}
                  onChange={setConnectionId}
                  options={installed.connections.map((entry) => ({
                    value: entry.id,
                    label: entry.alias,
                  }))}
                />
              ) : null
            }
          />
        </Suspense>
      ) : null}
      {packageGroup}
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <ButtonPrimitive
      type="button"
      aria-label={label}
      title={copied ? "Copied" : label}
      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-foreground-tertiary outline-none transition-colors duration-120 ease-out hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-blue-500"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </ButtonPrimitive>
  );
}
