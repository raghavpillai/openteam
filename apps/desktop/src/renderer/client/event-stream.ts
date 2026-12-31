import {
  createLiveSyncController,
  type LiveSyncControllerOptions,
  shouldRefreshForEvent,
} from "@openteam/client-core";
import { openTeamClient } from "./openteam-api";
import { PLUGIN_CATALOG_CHANGED } from "../lib/plugin-settings-scale";

const pluginCatalogTopics = new Set([
  "plugin.catalog.changed",
  "plugin.installed",
  "plugin.uninstalled",
  "plugin.custom_mcp.added",
]);

export { shouldRefreshForEvent };

export const createDesktopLiveSyncController = (
  options: Omit<LiveSyncControllerOptions, "listen">
) =>
  createLiveSyncController({
    ...options,
    listen: (cursor, eventHandlers, signal) =>
      openTeamClient.listenForEvents(cursor, {
        ...eventHandlers,
        onEvent: (event) => {
          if (event.topic === "notification.presence.changed") window.dispatchEvent(new Event("openteam:notification-preferences-changed"));
          if (pluginCatalogTopics.has(event.topic)) window.dispatchEvent(new Event(PLUGIN_CATALOG_CHANGED));
          eventHandlers.onEvent(event);
        },
      }, signal),
  });
