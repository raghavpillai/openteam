import { useEffect, useState } from "react";
import { ClientError } from "../client/http";
import { api } from "../client/openteam-api";
import { createCoalescedRefresh, PLUGIN_CATALOG_CHANGED } from "../lib/plugin-settings-scale";
import { useWindowActive } from "./use-window-active";

export function usePluginUpdates(enabled: boolean, marketplaceOpen: boolean, liveConnected: boolean) {
  const windowActive = useWindowActive();
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!enabled || !windowActive) return;
    const controller = new AbortController();
    let revision = 0;
    const load = createCoalescedRefresh(
      async () => ({
        revision,
        result: await api.pluginUpdates(
          AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
        ).catch((error) => error instanceof ClientError && error.status === 404 ? { pluginKeys: [] } : null),
      }),
      ({ revision: requestedRevision, result }) => {
        if (controller.signal.aborted || requestedRevision !== revision) return;
        const pluginKeys = result?.pluginKeys;
        if (!Array.isArray(pluginKeys) || !pluginKeys.every((key) => typeof key === "string")) return;
        const next = new Set<string>(pluginKeys);
        setKeys((current) =>
          current.size === next.size && pluginKeys.every((key) => current.has(key)) ? current : next
        );
      }
    );
    const refresh = () => {
      revision++;
      void load();
    };

    refresh();
    const timer = window.setInterval(refresh, 5 * 60_000);
    window.addEventListener("online", refresh);
    window.addEventListener("openteam:plugins-changed", refresh);
    window.addEventListener(PLUGIN_CATALOG_CHANGED, refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("openteam:plugins-changed", refresh);
      window.removeEventListener(PLUGIN_CATALOG_CHANGED, refresh);
    };
  }, [enabled, marketplaceOpen, liveConnected, windowActive]);

  return keys;
}
