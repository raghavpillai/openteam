import type { PluginSettingsView } from "@openteam/contracts";
import type { PluginPackageView } from "@openteam/contracts/plugin-management";
import { CircleAlert, CircleArrowUp, CircleCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../../client/openteam-api";
import { AnimatedCollapse } from "../../ui/animated-collapse";
import { PluginButton, usePluginOperation } from "./plugin-ui";

// The update notice and Advanced settings read the same package view. Key the
// request by the settings snapshot so both share one fetch, and any refresh
// (update, rollback, skill sync) produces a new snapshot and a fresh read.
const requests = new WeakMap<PluginSettingsView, Map<string, Promise<PluginPackageView>>>();
const packageRequest = (settings: PluginSettingsView, key: string) => {
  let byKey = requests.get(settings);
  if (!byKey) requests.set(settings, (byKey = new Map()));
  let request = byKey.get(key);
  if (!request) {
    request = api.pluginPackage(key);
    byKey.set(key, request);
    // A failed read should be retried by the next render, not cached.
    request.catch(() => byKey!.delete(key));
  }
  return request;
};

/** The installed package, or null while it loads. Keeps the previous value during a refresh. */
export function usePluginPackage(settings: PluginSettingsView, key: string) {
  const [view, setView] = useState<{ key: string; value: PluginPackageView } | null>(null);
  const installed = settings.installs.some((install) => install.pluginKey === key);
  useEffect(() => {
    if (!key || !installed) return;
    let active = true;
    void packageRequest(settings, key)
      .then((value) => {
        if (active) setView({ key, value });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [settings, key, installed]);
  return view?.key === key && installed ? view.value : null;
}

/** "Version N → M" is already the headline; list only what changes inside the package. */
const describeChange = (change: string) =>
  change
    .replace(/^Add connector: /, "New connector: ")
    .replace(/^Change connector: /, "Updated connector: ")
    .replace(/^Remove connector and its accounts: /, "Removed connector (its accounts are removed): ")
    .replace(/^Add skill: /, "New skill: ")
    .replace(/^Change skill: /, "Updated skill: ")
    .replace(/^Remove skill: /, "Removed skill: ")
    .replace(/^Change setup fields$/, "Updated setup fields")
    .replace(/^Change supporting package files$/, "Updated supporting files");

/** Shown at the top of an installed plugin's page when a newer package is ready to review. */
export function PluginUpdateNotice({
  pluginKey,
  settings,
  refresh,
}: {
  pluginKey: string;
  settings: PluginSettingsView;
  refresh: () => Promise<unknown>;
}) {
  const packageView = usePluginPackage(settings, pluginKey);
  const operation = usePluginOperation(refresh);
  // After updating, the notice stays in place and confirms the new version instead of vanishing.
  const [applied, setApplied] = useState<{ version: string; seen: boolean } | null>(null);
  const update = packageView?.update ?? null;
  // A later restore or update replaces what was applied, so the confirmation only holds while that version is installed.
  const installedVersion = packageView?.definition.version;
  const confirmed = applied && installedVersion === applied.version ? applied.version : null;
  // Between the update finishing and the package view catching up, keep the button busy instead of offering it again.
  const waiting = Boolean(applied && !applied.seen && !confirmed);
  useEffect(() => {
    if (confirmed && applied && !applied.seen) setApplied({ ...applied, seen: true });
  }, [confirmed, applied]);
  const showUpdate = Boolean(update) && !confirmed;
  const changes = update?.changes.filter((change) => !/^Version /.test(change)).map(describeChange) ?? [];
  const reconnects = update?.changes.some((change) => /requires reconnect|Remove connector/.test(change)) ?? false;
  return (
    <AnimatedCollapse open={showUpdate || Boolean(confirmed)}>
      <div className="pt-5">
        {confirmed ? (
          packageView?.skillSyncStatus === "error" ? (
            <section
              aria-label="Plugin updated"
              className="flex items-start gap-3 rounded-[14px] bg-amber-500/[0.1] px-3.5 py-3 dark:bg-amber-400/[0.12]"
            >
              <CircleAlert aria-hidden className="mt-px size-4 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.8} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium leading-[18px]">Updated to version {confirmed}, but skills didn’t copy</div>
                <div className="mt-0.5 text-[12px] leading-4 text-foreground-secondary">
                  Your Bots still have the old skill files. Retry from Skill files in Advanced settings.
                </div>
              </div>
            </section>
          ) : (
            <section
              aria-label="Plugin updated"
              className="flex items-start gap-3 rounded-[14px] bg-emerald-500/[0.08] px-3.5 py-3 dark:bg-emerald-400/[0.1]"
            >
              <CircleCheck aria-hidden className="mt-px size-4 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={1.8} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium leading-[18px]">Updated to version {confirmed}</div>
                <div className="mt-0.5 text-[12px] leading-4 text-foreground-secondary">
                  To go back, use Restore in Advanced settings.
                </div>
              </div>
            </section>
          )
        ) : update ? (
          <section
            aria-label="Update available"
            className="rounded-[14px] bg-blue-500/[0.08] px-3.5 py-3 dark:bg-blue-400/[0.12]"
          >
            <div className="flex items-start gap-3">
              <CircleArrowUp aria-hidden className="mt-px size-4 shrink-0 text-blue-600 dark:text-blue-400" strokeWidth={1.8} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium leading-[18px]">
                  Version {update.definition.version} is available
                </div>
                <div className="mt-0.5 text-[12px] leading-4 text-foreground-secondary">
                  You have {packageView!.definition.version}. Accounts and tool preferences carry over
                  {reconnects ? "; reconnect accounts after updating." : "."}
                </div>
                {changes.length ? (
                  <ul className="mt-2 space-y-0.5 text-[12px] leading-[18px]">
                    {changes.map((change) => (
                      <li className="flex gap-2" key={change}>
                        <span aria-hidden className="mt-[7px] size-1 shrink-0 rounded-full bg-foreground-tertiary" />
                        <span className="min-w-0 break-words">{change}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {operation.error ? <div className="mt-2">{operation.feedback}</div> : null}
              </div>
              <PluginButton
                primary
                disabled={operation.busy || waiting}
                loading={operation.busy || waiting}
                loadingLabel="Updating…"
                onClick={() => {
                  const version = update.definition.version;
                  void operation
                    .run(() => api.updatePlugin(pluginKey, update.digest))
                    .then((done) => {
                      if (done) setApplied({ version, seen: false });
                    });
                }}
              >
                Update to {update.definition.version}
              </PluginButton>
            </div>
          </section>
        ) : null}
      </div>
    </AnimatedCollapse>
  );
}
