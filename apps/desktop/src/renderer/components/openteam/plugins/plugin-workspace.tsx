import type { PluginSettingsView } from "@openteam/contracts";
import type {
  PluginManagementView,
  PluginPackageView,
} from "@openteam/contracts/plugin-management";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../../client/openteam-api";
const ConnectionConfiguration = lazy(() => import("./connection-configuration").then(module => ({default:module.ConnectionConfiguration})));
const loadPackageStudio = () => import("./package-studio");
const PackageStudio = lazy(() => loadPackageStudio().then(module => ({default:module.PackageStudio})));
const loadPrivateSkills = () => import("./private-skills");
const PrivateSkills = lazy(() => loadPrivateSkills().then(module => ({default:module.PrivateSkills})));
export const preloadPluginManagement = () => Promise.all([loadPrivateSkills(), loadPackageStudio()]);
import {
  downloadPlugin,
  inputClass,
  PluginButton,
  PluginField,
  PluginSelect,
  usePluginOperation,
} from "./plugin-ui";

type Section = "installed" | "private" | "develop";
export default function PluginWorkspace({
  settings,
  refresh,
  initialSection = "installed",
  initialPluginKey,
  updateAvailable,
  reviewRequest = 0,
  settingsEpoch = 0,
}: {
  settings: PluginSettingsView;
  refresh: () => Promise<unknown>;
  initialSection?: Section;
  initialPluginKey?: string | null;
  updateAvailable?: boolean;
  reviewRequest?: number;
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
  const installedDigest = installed?.packageDigest;
  const [packageView, setPackage] = useState<PluginPackageView | null>(null);
  const [packageError, setPackageError] = useState<string | null>(null);
  const [packageReload, setPackageReload] = useState(0);
  const reviewTarget = useRef<HTMLElement>(null);
  const handledReviewRequest = useRef(0);
  const [connectionId, setConnectionId] = useState("");
  const load = useCallback(async () => {
    try {
      await refresh();
      if (section !== "installed") setData(await api.pluginManagement());
    } catch (error) {
      if (section === "installed") setPackageReload((count) => count + 1);
      throw error;
    }
  }, [refresh, section]);
  const operation = usePluginOperation(load);
  useEffect(() => {
    if (section !== "installed")
      void operation.run(async () => setData(await api.pluginManagement()));
  }, []);
  useEffect(() => {
    if (!key || section !== "installed") return;
    const controller = new AbortController();
    setPackage(null);
    setPackageError(null);
    void api
      .pluginPackage(key, AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]))
      .then((value) => {
        if (!controller.signal.aborted) setPackage(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setPackageError(clientErrorMessage(cause, "Could not load the package."));
      });
    return () => controller.abort();
  }, [key, installedDigest, settingsEpoch, section, packageReload, reviewRequest, updateAvailable]);
  useLayoutEffect(() => {
    if (!reviewRequest) handledReviewRequest.current = 0;
    const target = reviewTarget.current;
    if (!target || reviewRequest === handledReviewRequest.current) return;

    const details = target.closest("details");
    if (details) details.open = true;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      const animations = [
        ...(target.closest(".animated-collapse")?.getAnimations() ?? []),
        ...(details?.getAnimations() ?? []),
      ];
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
        if (cancelled) return;
        handledReviewRequest.current = reviewRequest;
        target.scrollIntoView({ block: "start" });
        target.focus({ preventScroll: true });
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [packageView, packageError, reviewRequest]);
  const connection =
    installed?.connections.find((entry) => entry.id === connectionId) ?? installed?.connections[0];
  const resolvedConnectionId = connection?.id ?? "";
  useEffect(() => {
    // Keep the implicit first selection stable when saving reorders the accounts.
    setConnectionId(resolvedConnectionId);
  }, [resolvedConnectionId]);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className={section === "installed" ? "grid gap-4" : "bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-2 max-sm:px-5"}>
        <Suspense fallback={<p className="text-sm">Loading plugin management…</p>}>
        {operation.feedback}
        {data && section === "develop" ? (
          <PackageStudio data={data} refresh={load} />
        ) : data && section === "private" ? (
          <PrivateSkills data={data} refresh={load} />
        ) : section !== "installed" ? (
          <p className="text-sm">Loading plugin management…</p>
        ) : (
          <div className="grid gap-5">
            {installed && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <PluginButton
                    disabled={operation.busy}
                    onClick={() => void operation.run(() => downloadPlugin(key))}
                  >
                    Export package
                  </PluginButton>
                </div>
                {packageError ? (
                  <div
                    className="flex scroll-mt-3 flex-wrap items-center gap-2 text-sm"
                    role="alert"
                    tabIndex={-1}
                    ref={(element) => { reviewTarget.current = element; }}
                  >
                    <p>{packageError}</p>
                    <PluginButton onClick={() => {
                      handledReviewRequest.current = 0;
                      setPackageReload((count) => count + 1);
                    }}>
                      Retry loading package
                    </PluginButton>
                  </div>
                ) : !packageView ? (
                  <p className="text-sm text-foreground-secondary" role="status">Loading package…</p>
                ) : (
                  <details
                    className="animated-disclosure rounded-xl border border-black/10 p-4 dark:border-white/10"
                    open={Boolean(reviewRequest || packageView.update || packageView.skillSyncStatus === "error")}
                  >
                    <summary className="cursor-pointer text-sm font-medium">
                      Package version and updates
                    </summary>
                    <div className="mt-4 grid gap-4">
                      <p className="text-xs text-foreground-secondary">
                        Installed {packageView.definition.version} ·{" "}
                        {packageView.definition.publisher}
                        <br />
                        Snapshot {packageView.digest.slice(0, 16)}
                      </p>
                      {packageView.definition.skills.length > 0 && (
                        <div className="text-sm">
                          <p>Skill files: {packageView.skillSyncStatus}</p>
                          {packageView.skillSyncError && (
                            <p role="alert">{packageView.skillSyncError}</p>
                          )}
                          <PluginButton
                            disabled={operation.busy}
                            onClick={() =>
                              void operation.run(
                                () => api.syncPluginSkills(),
                                "Skill synchronization retried."
                              )
                            }
                          >
                            Retry skill sync
                          </PluginButton>
                        </div>
                      )}
                      {packageView.update && (
                        <section
                          aria-label="Package update"
                          className="scroll-mt-3 rounded-lg bg-blue-500/10 p-3"
                          ref={reviewTarget}
                          tabIndex={-1}
                        >
                          <p className="font-medium">
                            Available package: {packageView.update.definition.version}
                          </p>
                          <ul className="my-2 list-disc pl-5 text-sm">
                            {packageView.update.changes.map((change) => (
                              <li key={change}>{change}</li>
                            ))}
                          </ul>
                          <p className="mb-3 text-xs">
                            Compatible accounts and tool preferences are retained. Removed
                            connectors lose their accounts. Reconnect after updating to refresh
                            available tools.
                          </p>
                          <PluginButton
                            primary
                            disabled={operation.busy}
                            onClick={() =>
                              void operation.run(
                                () => api.updatePlugin(key, packageView.update!.digest, packageView.digest),
                                "Package updated."
                              )
                            }
                          >
                            Apply reviewed update
                          </PluginButton>
                        </section>
                      )}
                      {!packageView.update && reviewRequest > 0 && (
                        <p
                          className="scroll-mt-3 text-sm text-foreground-secondary"
                          role="status"
                          tabIndex={-1}
                          ref={(element) => { reviewTarget.current = element; }}
                        >
                          No package update available.
                        </p>
                      )}
                      {packageView.hasRollback && (
                        <PluginButton
                          disabled={operation.busy}
                          onClick={() =>
                            void operation.run(
                              () => api.rollbackPlugin(key, packageView.digest),
                              "Previous package restored. Reconnect its accounts."
                            )
                          }
                        >
                          Restore previous package
                        </PluginButton>
                      )}
                    </div>
                  </details>
                )}
                {installed.connections.length > 0 ? (
                  <>
                    <PluginField label="Connection / account">
                      <PluginSelect
                        label="Connection / account"
                        value={connection?.id ?? ""}
                        onChange={setConnectionId}
                        options={installed.connections.map((entry) => ({
                          value: entry.id,
                          label: `${entry.name} · ${entry.alias} · ${entry.status.replaceAll("_", " ")}`,
                        }))}
                      />
                    </PluginField>
                    {connection && (
                      <ConnectionConfiguration
                        key={`${connection.id}:${installed.packageDigest ?? installed.version}`}
                        connection={connection}
                        settings={settings}
                        refresh={load}
                      />
                    )}
                  </>
                ) : (
                  <p className="text-sm text-foreground-secondary">
                    This package provides skills for your Bots.
                  </p>
                )}
              </>
            )}
            {!settings.installs.length && (
              <p className="text-sm text-foreground-secondary">
                Browse plugins or load a package from Develop to get started.
              </p>
            )}
          </div>
        )}
        </Suspense>
      </div>
    </div>
  );
}
