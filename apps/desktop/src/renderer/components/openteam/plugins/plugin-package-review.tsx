import type { PluginCatalogItemView, PluginInstallView } from "@openteam/contracts";
import type { PluginPackageSummary } from "@openteam/contracts/plugin-management";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { Check, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../client/openteam-api";
import { PluginMark } from "./plugin-mark";
import { PluginButton, usePluginOperation } from "./plugin-ui";

export function usePluginPackage(key: string, installedDigest: string | undefined, settingsEpoch: number, updateAvailable?: boolean) {
  const [view, setView] = useState<PluginPackageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    setView(null);
    setError(null);
    void api.pluginPackageSummary(key, AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]))
      .then((value) => {
        if (!controller.signal.aborted) setView(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(clientErrorMessage(cause, "Could not load the package."));
      });
    return () => controller.abort();
  }, [key, installedDigest, settingsEpoch, attempt, updateAvailable]);

  return { view, error, retry };
}

export function PluginPackageReview({
  plugin, installed, settingsEpoch, updateAvailable, refresh, onBack, onOpenPlugin,
}: {
  plugin: PluginCatalogItemView;
  installed: PluginInstallView;
  settingsEpoch: number;
  updateAvailable: boolean;
  refresh: () => Promise<unknown>;
  onBack: () => void;
  onOpenPlugin: () => void;
}) {
  const { view, error, retry } = usePluginPackage(plugin.key, installed.packageDigest, settingsEpoch, updateAvailable);
  const operation = usePluginOperation(() => refresh().catch(retry));
  const [applied, setApplied] = useState<{ version: string; hasConnectors: boolean } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (applied) headingRef.current?.focus({ preventScroll: true });
  }, [applied]);
  const update = view?.update;
  const nextVersion = update?.definition.version;
  const installedVersion = applied?.version ?? view?.definition.version ?? installed.version;
  const nextConnectorKeys = new Set(update?.definition.connections.map((connector) => connector.key));
  const removedAccounts = installed.connections.filter((account) => !nextConnectorKeys.has(account.connectorKey)).length;
  const reconnectAccounts = installed.connections.length > removedAccounts;
  const onApply = async () => {
    if (!view || !update) return;
    const done = await operation.run(() => api.updatePlugin(plugin.key, update.digest, view.digest));
    if (done) setApplied({ version: update.definition.version, hasConnectors: update.definition.connections.length > 0 });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-6 max-sm:px-5">
        <h1 ref={headingRef} tabIndex={-1} className="mb-4 text-[16px] font-semibold">
          {applied ? "Update complete" : "Review update"}
        </h1>
        <div className="flex items-center gap-3">
          <PluginMark logoUrl={plugin.logoUrl} name={plugin.name} size="lg" />
          <div className="min-w-0">
            <h2 className="break-words text-[15px] font-medium">{plugin.name}</h2>
            <p className="mt-0.5 flex flex-wrap items-center gap-1 text-[12px] text-foreground-secondary">
              {!applied && nextVersion && nextVersion !== installedVersion ? (
                <>
                  <span>Version {installedVersion}</span>
                  <ChevronRight aria-hidden="true" className="size-3" />
                  <span className="sr-only">to version</span>
                  <span className="font-medium text-foreground">{nextVersion}</span>
                </>
              ) : <span>Version {installedVersion}</span>}
            </p>
          </div>
        </div>
        <div className="mt-5 grid gap-4">
          {operation.feedback}
          {applied ? (
            <div role="status" className="flex items-center gap-2 text-[13px] font-medium">
              <Check aria-hidden="true" className="size-4 text-emerald-600 dark:text-emerald-400" />
              {plugin.name} was updated.
            </div>
          ) : error ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]">
              <p>{error}</p>
              <PluginButton onClick={retry}>Retry</PluginButton>
            </div>
          ) : !view ? (
            <p role="status" className="text-[13px] text-foreground-secondary">Loading update…</p>
          ) : update ? (
            <section className="plugin-management-card p-4">
              <h3 className="text-[13px] font-medium">What’s changing</h3>
              <ul className="mt-2 grid list-disc gap-1 pl-4 text-[13px] text-foreground-secondary">
                {update.changes.map((change) => <li key={change}>{change}</li>)}
              </ul>
              {(removedAccounts > 0 || reconnectAccounts) && (
                <div className="mt-3 grid gap-1 border-t border-foreground/10 pt-3 text-[12px] text-foreground-secondary">
                  {removedAccounts > 0 && <p>{removedAccounts === 1 ? "One saved account will be removed." : `${removedAccounts} saved accounts will be removed.`}</p>}
                  {reconnectAccounts && <p>Connect your accounts after updating to use their tools.</p>}
                </div>
              )}
            </section>
          ) : (
            <p role="status" className="text-[13px] text-foreground-secondary">No update available.</p>
          )}
        </div>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-foreground/10 px-8 py-4 max-sm:px-5">
        {applied?.hasConnectors && <PluginButton onClick={onOpenPlugin}>Manage accounts</PluginButton>}
        <PluginButton disabled={operation.busy} onClick={onBack}>{applied || (view && !update) ? "Done" : "Cancel"}</PluginButton>
        {!applied && (update || operation.busy) && (
          <PluginButton primary disabled={!update || operation.busy} loading={operation.busy} loadingLabel="Updating…" onClick={() => void onApply()}>
            Update plugin
          </PluginButton>
        )}
      </footer>
    </div>
  );
}
