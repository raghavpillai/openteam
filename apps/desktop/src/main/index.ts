import { TailscaleManager } from "./tailscale-manager";
import { KeyboardShortcutStore } from "./keyboard-shortcuts";
import { FN_KEY } from "../renderer/lib/keyboard-shortcuts";
import type { DesktopBrowserNetwork } from "./browser-network";
import { randomBytes } from "node:crypto";
import { loadMachineIdentity } from "./host/machine-identity";
import { DesktopMachineEnrollment } from "./host/machine-enrollment";
import { MessagesAccess } from "./host/messages-access";
import { nativeCommand } from "./host/native-command";
import { mkdtemp, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  compareOpenTeamVersions,
} from "@openteam/contracts/version-compatibility";
import { safeErrorMessage } from "@openteam/product-core/redaction";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  powerMonitor,
  session,
  shell,
  systemPreferences,
} from "electron";
import type { AppUpdater } from "electron-updater";
import { applicationMenuTemplate } from "./application-menu";
import { LiveCallPill } from "./live-call-pill";
import { DesktopScreenBot } from "./screenbot";
import { ScreenBotShortcutController, requestInputMonitoring } from "./screenbot-shortcut";
import { desktopSignIn, desktopSignOut } from "./auth-client";
import { downloadAssetRequests } from "./asset-downloads";
import { DesktopPluginOAuth } from "./plugin-oauth";
import { ProviderSignInCallback } from "./provider-sign-in";
import { DesktopAuthTokenStore } from "./auth-token-store";
import { resolveControlToken } from "./control-token";
import {
  MAX_IMAGE_SAVE_BYTES,
  writeBytesFully,
  writeDataUrlToFileAtomically,
} from "./data-url-file";
import { discardDeliveryFiles, readDeliveryFile, stageDeliveryFile, sweepIncompleteDeliveryStages } from "./delivery-file-stage";
import { DurableSendJournalStore } from "./durable-send-journal-store";
import { createLinkFavicons, LINK_FAVICON_SCHEME } from "./link-favicons";
import { startHostBridge } from "./host/bridge";
import { HostCapabilities } from "./host/capabilities";
import { NativeActionReceipts } from "./host/action-receipts";
import { isAddressInUseError } from "./host/bridge-listener";
import { HostJobManager } from "./host/job-manager";
import {
  DesktopNotificationManager,
  type DesktopNotificationSnapshot,
  parseNotificationChannels,
  parseNotificationTarget,
  parseNotificationReadState,
} from "./notifications";
import {
  createComputerSettingsStore,
  type ComputerSettings,
  type ComputerSettingsStore,
} from "./computer-settings";
import { readManagedInstallation } from "./local-installation";
import { bindWindowActivity, windowIsActive, windowIsVisible } from "./window-activity";
import {
  assertDesktopUpdateTarget,
  classifyDesktopUpdateError,
  type DesktopUpdateSnapshot,
  hasDesktopUpdateFeed,
  parseDesktopReleaseManifest,
} from "./update-status";
import { DesktopDownloadGate } from "./update-download";
import { readNativePosition } from "./location";

let mainWindow: BrowserWindow | null = null;
const isMainWindowVisible = () => Boolean(mainWindow && windowIsVisible(mainWindow));
ipcMain.handle("openteam:window-visibility", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Window is unavailable");
  return isMainWindowVisible();
});
ipcMain.handle("openteam:window-activity", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Window is unavailable");
  return windowIsActive(mainWindow);
});
let authTokenStore: DesktopAuthTokenStore | null = null;
let computerSettings: ComputerSettingsStore | null = null;
let desktopNotifications: DesktopNotificationManager | null = null;
let durableSendJournals: DurableSendJournalStore | null = null;
const activeNotifications = new Set<Notification>();
const activityNotifications = new Map<string, Notification>();
let isQuitting = false;
const localMachine = { machineId: "", label: hostname() };
let machineEnrollment: DesktopMachineEnrollment | null = null;
let browserNetwork: DesktopBrowserNetwork | null = null;
// Messages is macOS-only: other platforms report no Messages support at all.
const messagesAccess = process.platform === "darwin"
  ? new MessagesAccess(undefined, undefined, [...new Set([process.env.__CFBundleIdentifier, "dev.openteam.desktop"].filter((id): id is string => !!id))])
  : null;
let enrollmentServerUrl: string | null = null;
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? "#080808" : "#fbfbfb");
const releasePage = "https://github.com/raghavpillai/openteam/releases/latest";
// Builds without an update feed check the latest release and link to its download instead.
const desktopSelfUpdates = app.isPackaged && hasDesktopUpdateFeed(process.resourcesPath);

protocol.registerSchemesAsPrivileged([
  {
    scheme: "openteam-staged",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
  { scheme: LINK_FAVICON_SCHEME, privileges: { standard: true, secure: true } },
]);

let desktopUpdateSnapshot: DesktopUpdateSnapshot = {
  currentVersion: app.getVersion(),
  latestVersion: null,
  downloadUrl: releasePage,
  status: "idle",
  progress: null,
  message: null,
  failureKind: null,
  track: "stable",
};

let desktopUpdaterConfigured = false;
let desktopUpdaterPromise: Promise<AppUpdater> | null = null;
let desktopUpdateTimer: ReturnType<typeof setInterval> | null = null;
const publishDesktopUpdate = (next: Partial<DesktopUpdateSnapshot>) => {
  desktopUpdateSnapshot = { ...desktopUpdateSnapshot, ...next };
  mainWindow?.webContents.send("openteam:desktop-update-progress", desktopUpdateSnapshot);
};

const loadDesktopUpdater = () => {
  desktopUpdaterPromise ??= import("electron-updater").then((module) => module.autoUpdater);
  return desktopUpdaterPromise;
};

const configureDesktopUpdater = async (): Promise<AppUpdater | null> => {
  if (!desktopSelfUpdates) return null;
  const autoUpdater = await loadDesktopUpdater();
  if (desktopUpdaterConfigured) return autoUpdater;
  desktopUpdaterConfigured = true;
  autoUpdater.autoDownload = false;
  // Quitting during a server-first queue must not install a predownloaded desktop early.
  // Installation belongs to the explicit "Restart to update" action.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.on("checking-for-update", () =>
    publishDesktopUpdate({ status: "checking", progress: null, message: null, failureKind: null })
  );
  autoUpdater.on("update-available", (info) =>
    publishDesktopUpdate({
      status: "available",
      latestVersion: info.version,
      progress: null,
      message: null,
      failureKind: null,
    })
  );
  autoUpdater.on("update-not-available", (info) =>
    publishDesktopUpdate({
      status: "up-to-date",
      latestVersion: info.version,
      progress: null,
      message: "You’re up to date",
      failureKind: null,
    })
  );
  autoUpdater.on("download-progress", (progress) =>
    publishDesktopUpdate({
      status: "downloading",
      progress: Math.max(0, Math.min(100, progress.percent)),
      message: `Downloading ${Math.round(progress.percent)}%`,
      failureKind: null,
    })
  );
  autoUpdater.on("update-downloaded", (info) =>
    publishDesktopUpdate({
      status: "downloaded",
      latestVersion: info.version,
      progress: 100,
      message: "Restart OpenTeam to finish installing the update",
      failureKind: null,
    })
  );
  autoUpdater.on("error", (error) => {
    const failure = classifyDesktopUpdateError(error, desktopUpdateSnapshot.status);
    publishDesktopUpdate({ status: "error", progress: null, ...failure });
  });
  return autoUpdater;
};

const scheduleDesktopUpdateChecks = () => {
  if (!app.isPackaged || desktopUpdateTimer) return;
  const check = () => {
    if (
      ["checking", "downloading", "downloaded", "installing"].includes(desktopUpdateSnapshot.status)
    ) {
      return;
    }
    void checkForDesktopUpdate().catch((error) =>
      console.warn("Automatic desktop update check failed", safeErrorMessage(error))
    );
  };
  const initial = setTimeout(check, 15_000);
  initial.unref?.();
  desktopUpdateTimer = setInterval(check, 6 * 60 * 60_000);
  desktopUpdateTimer.unref?.();
};

const tailscaleManager = new TailscaleManager({
  cliPath: app.isPackaged
    ? join(process.resourcesPath, "app.asar.unpacked", "dist-electron", "openteam-cli.js")
    : join(import.meta.dirname, "openteam-cli.js"),
  executablePath: process.execPath,
});

const checkForDesktopUpdate = async (): Promise<DesktopUpdateSnapshot> => {
  publishDesktopUpdate({
    status: "checking",
    progress: null,
    message: null,
    failureKind: null,
  });
  try {
    if (desktopSelfUpdates) {
      const autoUpdater = await configureDesktopUpdater();
      if (!autoUpdater) throw new Error("The desktop update service is unavailable");
      const result = await autoUpdater.checkForUpdates();
      if (!result) throw new Error("The desktop update service did not return a result");
      desktopUpdateSnapshot = {
        ...desktopUpdateSnapshot,
        latestVersion: result.updateInfo.version,
        status: result.isUpdateAvailable ? "available" : "up-to-date",
        message: result.isUpdateAvailable ? null : "You’re up to date",
        failureKind: null,
      };
      return desktopUpdateSnapshot;
    }
    const manifestUrl =
      process.env.OPENTEAM_UPDATE_MANIFEST_URL ??
      "https://api.github.com/repos/raghavpillai/openteam/releases/latest";
    const response = await net.fetch(manifestUrl, {
      headers: { accept: "application/vnd.github+json", "user-agent": "OpenTeam-Desktop" },
    });
    if (response.status === 404) {
      desktopUpdateSnapshot = {
        ...desktopUpdateSnapshot,
        latestVersion: null,
        status: "up-to-date",
        progress: null,
        message: "No published desktop release is available yet.",
        failureKind: null,
      };
      return desktopUpdateSnapshot;
    }
    if (!response.ok) throw new Error(`Update service returned ${response.status}`);
    const release = parseDesktopReleaseManifest(await response.json(), releasePage);
    const updateAvailable = (compareOpenTeamVersions(release.version, app.getVersion()) ?? 0) > 0;
    desktopUpdateSnapshot = {
      currentVersion: app.getVersion(),
      latestVersion: release.version,
      downloadUrl: release.downloadUrl,
      status: updateAvailable ? "available" : "up-to-date",
      progress: null,
      message: updateAvailable
        ? `Desktop ${release.version} is available. This copy can’t update itself, so download the new version to replace it.`
        : "You’re up to date",
      failureKind: null,
      track: "stable",
    };
  } catch (error) {
    const failure = classifyDesktopUpdateError(error, desktopUpdateSnapshot.status);
    desktopUpdateSnapshot = {
      ...desktopUpdateSnapshot,
      status: "error",
      progress: null,
      ...failure,
    };
  } finally {
    publishDesktopUpdate(desktopUpdateSnapshot);
  }
  return desktopUpdateSnapshot;
};

interface ImageContextMenuRequest {
  altText: string;
  sourceUrl: string;
  x: number;
  y: number;
  suggestedFilename?: string;
}

const imageExtensionFor = (sourceUrl: string) => {
  const mime = /^data:(image\/[^;,]+)/i.exec(sourceUrl)?.[1]?.toLowerCase();
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  if (mime === "image/svg+xml") return ".svg";
  try {
    const extension = new URL(sourceUrl).pathname.match(/\.(png|jpe?g|webp|gif|svg)$/i)?.[0];
    if (extension) return extension.toLowerCase() === ".jpeg" ? ".jpg" : extension.toLowerCase();
  } catch {
    // Data URLs and malformed external URLs fall back to PNG.
  }
  return ".png";
};

const imageFilenameFor = (sourceUrl: string, altText: string) => {
  const candidate = altText || "image";
  const withoutControls = Array.from(candidate, (character) =>
    character.charCodeAt(0) < 32 ? "-" : character
  ).join("");
  const safe =
    withoutControls
      .replace(/[\\/:*?"<>|]/g, "-")
      .trim()
      .slice(0, 180) || "image";
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(safe)
    ? safe
    : `${safe}${imageExtensionFor(sourceUrl)}`;
};

const saveRendererBlobTo = (window: BrowserWindow, sourceUrl: string, destination: string) =>
  new Promise<void>((resolve, reject) => {
    const session = window.webContents.session;
    const timeout = setTimeout(() => finish(new Error("Image download did not start")), 10_000);
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      session.removeListener("will-download", onDownload);
      if (error) reject(error);
      else resolve();
    };
    const onDownload = (
      _event: Electron.Event,
      item: Electron.DownloadItem,
      webContents: Electron.WebContents
    ) => {
      if (webContents !== window.webContents || item.getURL() !== sourceUrl) return;
      item.setSavePath(destination);
      item.once("done", (_doneEvent, state) => {
        finish(state === "completed" ? undefined : new Error(`Image download ${state}`));
      });
    };
    session.on("will-download", onDownload);
    try {
      window.webContents.downloadURL(sourceUrl);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });

const saveImageTo = async (window: BrowserWindow, sourceUrl: string, destination: string) => {
  if (sourceUrl.startsWith("blob:")) {
    await saveRendererBlobTo(window, sourceUrl, destination);
    return;
  }
  if (sourceUrl.startsWith("data:")) {
    await writeDataUrlToFileAtomically(sourceUrl, destination, {
      maxBytes: MAX_IMAGE_SAVE_BYTES,
    });
    return;
  }
  const temporary = `${destination}.openteam-${crypto.randomUUID()}.tmp`;
  const url = new URL(sourceUrl);
  const loopbackHttp =
    url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) throw new Error("Unsupported image URL");
  const response = await net.fetch(url.toString());
  if (!response.ok) throw new Error(`Image request failed (${response.status})`);
  if (!response.body) throw new Error("Image response was empty");
  const file = await open(temporary, "wx", 0o600);
  let bytesWritten = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytesWritten += chunk.byteLength;
      if (bytesWritten > MAX_IMAGE_SAVE_BYTES) throw new Error("Image exceeds 100 MiB");
      await writeBytesFully(file, chunk);
    }
    await file.close();
    await rename(temporary, destination);
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
};

const showImageContextMenu = (window: BrowserWindow, request: ImageContextMenuRequest) => {
  const menu = Menu.buildFromTemplate([
    {
      label: "Copy image",
      click: () => window.webContents.copyImageAt(request.x, request.y),
    },
    {
      label: "Save image…",
      click: () => {
        void (async () => {
          const filename =
            request.suggestedFilename || imageFilenameFor(request.sourceUrl, request.altText);
          const result = await dialog.showSaveDialog(window, {
            defaultPath: join(app.getPath("downloads"), filename),
          });
          if (result.canceled || !result.filePath) return;
          try {
            await saveImageTo(window, request.sourceUrl, result.filePath);
          } catch (error) {
            await dialog.showMessageBox(window, {
              type: "error",
              title: "Couldn’t save image",
              message: "The image could not be saved.",
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        })();
      },
    },
    {
      label: "Copy image address",
      click: () => clipboard.writeText(request.sourceUrl),
    },
  ]);
  menu.popup({ window });
};

const writeUniqueDownload = async (directory: string, name: string, url: string, token: string | null) => {
  const extension = extname(name);
  const base = extension ? name.slice(0, -extension.length) : name;
  for (let suffix = 0; suffix < 1_000; suffix += 1) {
    const candidate = join(directory, suffix === 0 ? name : `${base}-${suffix + 1}${extension}`);
    let file: Awaited<ReturnType<typeof open>> | null = null;
    try {
      file = await open(candidate, "wx", 0o600);
      // Requests reach this path only after canonical asset/origin validation.
      // Native sign-in stores a bearer token, not a renderer session cookie.
      const response = await net.fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        redirect: "error",
      });
      if (!response.ok) throw new Error(`request failed (${response.status})`);
      if (!response.body) throw new Error("request returned an empty body");
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        await writeBytesFully(file, chunk);
      }
      await file.close();
      return candidate;
    } catch (error) {
      await file?.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      if (file) await unlink(candidate).catch(() => undefined);
      throw error;
    }
  }
  throw new Error(`Could not choose an unused filename for ${name}`);
};

ipcMain.handle("openteam:files:download-all", async (event, value: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Downloads are unavailable");
  }
  const serverUrl = enrollmentServerUrl;
  const requests = downloadAssetRequests(value, serverUrl);
  if (!requests) throw new Error("Download request is invalid");
  const choice = await dialog.showOpenDialog(mainWindow, {
    defaultPath: app.getPath("downloads"),
    message: requests.length === 1 ? "Choose where to save the file" : "Choose where to save files",
    properties: ["openDirectory", "createDirectory"],
  });
  const directory = choice.filePaths[0];
  if (choice.canceled || !directory) return { canceled: true, saved: 0, directory: null };

  // Bind the token and destination to the same server even if sign-in changes
  // while the native folder picker is open or token storage is being read.
  const token = (await authTokenStore?.read())?.token ?? null;
  if (enrollmentServerUrl !== serverUrl) throw new Error("The server changed. Try downloading again.");

  const failures: string[] = [];
  let saved = 0;
  for (const request of requests) {
    try {
      await writeUniqueDownload(directory, request.fileName, request.url, token);
      saved += 1;
    } catch (error) {
      failures.push(
        `${request.fileName}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  if (failures.length > 0) {
    await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: saved > 0 ? "Some files couldn’t be downloaded" : "Couldn’t download files",
      message: `${saved} of ${requests.length} files saved.`,
      detail: failures.join("\n").slice(0, 4_000),
    });
  }
  return { canceled: false, saved, directory };
});

const deliveryStageDirectory = () => join(app.getPath("userData"), "durable-send-files");
const requireDeliveryStageSender = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Delivery file staging is unavailable");
  }
};

ipcMain.handle("openteam:files:stage-delivery", async (event, value: unknown) => {
  requireDeliveryStageSender(event);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Delivery staging request is invalid");
  }
  const request = value as Record<string, unknown>;
  const bytes = request.bytes;
  if (
    typeof request.stagingId !== "string" ||
    !(bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes))
  ) {
    throw new Error("Delivery staging request is invalid");
  }
  await stageDeliveryFile(deliveryStageDirectory(), {
    stagingId: request.stagingId,
    bytes:
      bytes instanceof ArrayBuffer
        ? bytes
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
});

ipcMain.handle("openteam:files:read-delivery-stage", async (event, stagingId: unknown) => {
  requireDeliveryStageSender(event);
  if (typeof stagingId !== "string") throw new Error("Delivery staging ID is invalid");
  return readDeliveryFile(deliveryStageDirectory(), stagingId);
});

ipcMain.handle("openteam:files:discard-delivery-stages", async (event, stagingIds: unknown) => {
  requireDeliveryStageSender(event);
  if (
    !Array.isArray(stagingIds) ||
    stagingIds.length > 24 ||
    !stagingIds.every((value) => typeof value === "string")
  ) {
    throw new Error("Delivery staging IDs are invalid");
  }
  await discardDeliveryFiles(deliveryStageDirectory(), stagingIds);
});

const requireDurableSendJournals = (event: Electron.IpcMainInvokeEvent) => {
  requireDeliveryStageSender(event);
  durableSendJournals ??= new DurableSendJournalStore(
    join(app.getPath("userData"), "durable-send-journal")
  );
  return durableSendJournals;
};

ipcMain.handle("openteam:delivery-journal:read", (event, scope: unknown) => {
  if (typeof scope !== "string") throw new Error("Delivery journal scope is invalid");
  return requireDurableSendJournals(event).read(scope);
});

ipcMain.handle("openteam:delivery-journal:write", (event, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Delivery journal write is invalid");
  }
  const request = value as Record<string, unknown>;
  if (typeof request.scope !== "string") throw new Error("Delivery journal scope is invalid");
  return requireDurableSendJournals(event).write(request.scope, request.journal);
});

ipcMain.handle("openteam:updates:status", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  return desktopUpdateSnapshot;
});

const requireAuthTokenStore = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !authTokenStore) {
    throw new Error("Secure authentication storage is unavailable");
  }
  return authTokenStore;
};

ipcMain.handle("openteam:auth-token:read", (event) => requireAuthTokenStore(event).read());
ipcMain.handle("openteam:auth-token:write", (event, value: unknown) => {
  if (typeof value !== "string" || !value.trim() || value.length > 16 * 1024) {
    throw new Error("Authentication token is invalid");
  }
  const store = requireAuthTokenStore(event);
  pluginOAuth.closeAll();
  return store.write(value);
});
ipcMain.handle("openteam:auth-token:clear", async (event) => {
  const store = requireAuthTokenStore(event);
  pluginOAuth.closeAll();
  providerSignIn.cancel();
  enrollmentServerUrl = null;
  const [result] = await Promise.all([store.clear(), machineEnrollment?.stop()]);
  return result;
});

const requireAuthSender = (event: Electron.IpcMainInvokeEvent) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error("Authentication is unavailable");
  }
};

const pluginOAuth = new DesktopPluginOAuth(result => {
  if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send("openteam:plugin-oauth:result", result);
});
ipcMain.handle("openteam:plugin-oauth:start", async (event, connectionId: unknown, force: unknown) => {
  requireAuthSender(event);
  if (typeof connectionId !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(connectionId) || typeof force !== "boolean") throw new Error("Invalid plugin sign-in request");
  const serverUrl = enrollmentServerUrl;
  if (!serverUrl) throw new Error("Connect to your OpenTeam server before authorizing a plugin.");
  const generation = pluginOAuth.sessionGeneration;
  const token = (await requireAuthTokenStore(event).read()).token;
  const { createOpenTeamClient } = await import("@openteam/client-core/client");
  if (enrollmentServerUrl !== serverUrl || generation !== pluginOAuth.sessionGeneration) throw new Error("The server or sign-in session changed. Try again.");
  const client = createOpenTeamClient({ baseUrl: serverUrl, getAuthToken: () => token,
    fetch: (input, init) => net.fetch(input instanceof Request ? input.url : String(input), {
      ...init, signal: AbortSignal.timeout(45_000), redirect: "error",
    }),
  });
  return pluginOAuth.start(`${serverUrl}:${token ?? ""}`, connectionId, client, force);
});
ipcMain.handle("openteam:plugin-oauth:cancel", (event, connectionId: unknown, state: unknown) => {
  requireAuthSender(event);
  if (typeof connectionId !== "string" || connectionId.length > 128 || typeof state !== "string" || state.length > 4096) throw new Error("Invalid plugin cancellation");
  return pluginOAuth.cancel(connectionId, state);
});
ipcMain.handle("openteam:plugin-oauth:close", event => {
  requireAuthSender(event);
  pluginOAuth.closeAll();
});

// A server installed on this computer can be offered without typing its address.
ipcMain.handle("openteam:local-server:detect", (event) => {
  requireAuthSender(event);
  const installation = readManagedInstallation();
  return installation
    ? {
        url: `http://127.0.0.1:${installation.apiPort}`,
        ...(installation.ownerUsername ? { username: installation.ownerUsername } : {}),
      }
    : null;
});

const providerSignIn = new ProviderSignInCallback();
ipcMain.handle(
  "openteam:provider-sign-in:capture",
  (event, authorizationUrl: unknown, redirectUri: unknown) => {
    requireAuthSender(event);
    if (
      typeof authorizationUrl !== "string" ||
      authorizationUrl.length > 16_384 ||
      typeof redirectUri !== "string" ||
      redirectUri.length > 2048
    )
      throw new Error("Invalid provider sign-in request");
    return providerSignIn.capture(authorizationUrl, redirectUri, (url) => shell.openExternal(url));
  }
);
ipcMain.handle("openteam:provider-sign-in:cancel", (event) => {
  requireAuthSender(event);
  providerSignIn.cancel();
});

ipcMain.handle("openteam:machine:connect", (event, serverUrl: unknown) => {
  requireAuthSender(event);
  if (typeof serverUrl !== "string" || serverUrl.length > 8192) throw new Error("Invalid server URL");
  const url = new URL(serverUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid server URL");
  const nextServerUrl = url.href.replace(/\/$/, "");
  if (enrollmentServerUrl !== nextServerUrl) {
    pluginOAuth.closeAll();
    providerSignIn.cancel();
  }
  enrollmentServerUrl = nextServerUrl;
  machineEnrollment?.configure(enrollmentServerUrl);
  return { machineId: localMachine.machineId };
});

ipcMain.handle("openteam:machine:status", event => {
  requireAuthSender(event);
  return { machineId: localMachine.machineId, ...(machineEnrollment?.status() ?? { connected: false, configured: false, error: null }) };
});

ipcMain.handle("openteam:auth:sign-in", (event, serverUrl, username, password) => {
  requireAuthSender(event);
  return desktopSignIn(serverUrl, username, password);
});
ipcMain.handle("openteam:auth:sign-out", (event, serverUrl, token) => {
  requireAuthSender(event);
  return desktopSignOut(serverUrl, token);
});

ipcMain.handle("openteam:updates:check", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  return checkForDesktopUpdate();
});

const desktopDownloadGate = new DesktopDownloadGate();
ipcMain.handle("openteam:updates:open-download", async (event, expectedVersion: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Update status is unavailable");
  }
  return desktopDownloadGate.run(
    expectedVersion,
    desktopUpdateSnapshot.latestVersion,
    async () => {
      if (desktopSelfUpdates) {
        const autoUpdater = await configureDesktopUpdater();
        if (!autoUpdater) throw new Error("The desktop update service is unavailable");
        if (desktopUpdateSnapshot.status !== "available") {
          throw new Error("Check for a desktop update before downloading it");
        }
        assertDesktopUpdateTarget(desktopUpdateSnapshot.latestVersion, expectedVersion);
        publishDesktopUpdate({
          status: "downloading",
          progress: 0,
          message: "Starting download",
          failureKind: null,
        });
        await autoUpdater.downloadUpdate();
        return;
      }
      assertDesktopUpdateTarget(desktopUpdateSnapshot.latestVersion, expectedVersion);
      await shell.openExternal(desktopUpdateSnapshot.downloadUrl || releasePage);
    }
  );
});

ipcMain.handle("openteam:updates:install-client", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Desktop update installation is unavailable");
  }
  if (!desktopSelfUpdates || desktopUpdateSnapshot.status !== "downloaded") {
    throw new Error("Download the desktop update before installing it");
  }
  publishDesktopUpdate({
    status: "installing",
    message: "Restarting to install the update",
    failureKind: null,
  });
  const autoUpdater = await configureDesktopUpdater();
  if (!autoUpdater) throw new Error("The desktop update service is unavailable");
  // quitAndInstall closes every window without emitting before-quit. Without this, the macOS
  // close-to-hide handler cancels the close, so the app neither quits nor installs.
  isQuitting = true;
  mainWindow?.webContents.send("openteam:notifications:activity-changed");
  autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle("openteam:tailscale", async (event, value) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Tailscale management is unavailable");
  return tailscaleManager.request(value);
});


const desktopNotificationSnapshot = (value: unknown): DesktopNotificationSnapshot | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as { cursor?: unknown; channels?: unknown };
  const channels = parseNotificationChannels(candidate.channels);
  if (channels === null) return null;
  if (
    candidate.cursor !== undefined &&
    (typeof candidate.cursor !== "string" || !/^\d+$/.test(candidate.cursor))
  ) {
    return null;
  }
  return { channels, ...(candidate.cursor ? { cursor: candidate.cursor } : {}) };
};

ipcMain.on("openteam:notifications:sync", (event, request: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const snapshot = desktopNotificationSnapshot(request);
  if (snapshot) desktopNotifications?.sync(snapshot);
});

ipcMain.on("openteam:notifications:clear", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) desktopNotifications?.clear();
});

ipcMain.on("openteam:notifications:read", (event, request: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const state = parseNotificationReadState(request);
  if (state) desktopNotifications?.markRead(state);
});

ipcMain.on("openteam:notifications:visible-channel", (event, channelId: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (
    channelId !== null &&
    (typeof channelId !== "string" || !channelId.trim() || channelId.length > 512)
  ) {
    return;
  }
  desktopNotifications?.setVisibleChannel(channelId as string | null);
});

let notificationScreenLocked = false;
let notificationSuspended = false;
let notificationDeliveryFailed = false;
ipcMain.handle("openteam:notifications:activity", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Activity is unavailable");
  const idleSeconds = powerMonitor.getSystemIdleTime();
  return { idleSeconds, active: process.platform === "darwin" && !isQuitting &&
    !notificationScreenLocked && !notificationSuspended && !notificationDeliveryFailed &&
    powerMonitor.getSystemIdleState(300) !== "locked" && Notification.isSupported() && idleSeconds < 300 };
});

ipcMain.handle("openteam:notifications:status", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Notification status is unavailable");
  }
  const supported = Notification.isSupported();
  const delivered =
    process.platform === "darwin" && supported
      ? await Notification.getHistory()
          .then((notifications) =>
            notifications.map((notification) => ({
              id: notification.id,
              title: notification.title,
              body: notification.body,
            }))
          )
          .catch(() => [])
      : [];
  return { supported, platform: process.platform, delivered };
});

ipcMain.handle("openteam:notifications:open-settings", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Notification settings are unavailable");
  }
  if (process.platform === "darwin") {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
    );
    return;
  }
  await shell.openExternal("ms-settings:notifications");
});

const requireMicrophoneWindow = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Microphone settings are unavailable");
  }
};

ipcMain.handle("openteam:microphone:status", (event) => {
  requireMicrophoneWindow(event);
  const supported = process.platform === "darwin" || process.platform === "win32";
  return {
    permission: supported ? systemPreferences.getMediaAccessStatus("microphone") : "unknown",
    canOpenSettings: supported,
    canRequestPermission: process.platform === "darwin",
  };
});

ipcMain.handle("openteam:microphone:request-permission", (event) => {
  requireMicrophoneWindow(event);
  if (process.platform !== "darwin") {
    throw new Error("Use system settings to allow microphone access.");
  }
  return systemPreferences.askForMediaAccess("microphone");
});

ipcMain.handle("openteam:microphone:open-settings", async (event) => {
  requireMicrophoneWindow(event);
  if (process.platform === "darwin") {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    );
  } else if (process.platform === "win32") {
    await shell.openExternal("ms-settings:privacy-microphone");
  } else {
    throw new Error("Open your system's microphone settings to manage access.");
  }
});

const requireLocationWindow = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error("Location settings are unavailable");
  }
};

ipcMain.handle("openteam:location:read-position", (event) => {
  requireLocationWindow(event);
  if (process.platform !== "darwin") throw new Error("Native location is only available on macOS.");
  return readNativePosition(join(app.getAppPath(), "dist-electron", "location.node"));
});

ipcMain.handle("openteam:location:open-settings", async (event) => {
  requireLocationWindow(event);
  if (process.platform === "darwin") {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices");
  } else if (process.platform === "win32") {
    await shell.openExternal("ms-settings:privacy-location");
  } else {
    throw new Error("Open your system's location settings to manage access.");
  }
});

const requireComputerSettings = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !computerSettings) {
    throw new Error("Computer settings are unavailable");
  }
  return computerSettings;
};

const computerSettingsView = (settings: ComputerSettings) => ({
  ...settings, machine: { ...localMachine, label: settings.machineLabel ?? localMachine.label }, messagesSupported: !!messagesAccess,
});
let computerClipboardActive = false;
ipcMain.on("openteam:computer-clipboard-active", (event, active: unknown) => {
  if (event.sender === mainWindow?.webContents && typeof active === "boolean") computerClipboardActive = active;
});
ipcMain.handle("openteam:computer-clipboard-read", event => {
  requireAuthSender(event);
  if (!computerClipboardActive) throw new Error("Focus the computer before using its clipboard.");
  const text = clipboard.readText();
  if (Buffer.byteLength(text, "utf8") > 4_000_000) throw new Error("Clipboard text is too large.");
  return text;
});
ipcMain.handle("openteam:computer-clipboard-write", (event, text: unknown) => {
  requireAuthSender(event);
  if (!computerClipboardActive) throw new Error("Focus the computer before using its clipboard.");
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 4_000_000) throw new Error("Clipboard text is too large.");
  clipboard.writeText(text);
});
ipcMain.handle("openteam:computer:get", async event => computerSettingsView(await requireComputerSettings(event).read()));
ipcMain.handle("openteam:network:get", event => { requireAuthSender(event); return browserNetwork?.status() ?? null; });
ipcMain.handle("openteam:network:share", async (event, enabled: unknown) => {
  requireAuthSender(event);
  if (typeof enabled !== "boolean" || !browserNetwork) throw new Error("Invalid browser network permission");
  return browserNetwork.setAllowed(enabled);
});
ipcMain.handle("openteam:computer:update", async (event, input: unknown) => {
  const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
  if (!record || !Object.keys(record).length || Object.keys(record).some(key => key !== "machineLabel" && key !== "messagesEnabled")) throw new Error("Invalid computer settings");
  if ("machineLabel" in record && (typeof record.machineLabel !== "string" || !record.machineLabel.trim())) throw new Error("A computer label is required");
  if ("messagesEnabled" in record && (typeof record.messagesEnabled !== "boolean" || !messagesAccess)) throw new Error("Messages is available on a Mac only");
  const updated = await requireComputerSettings(event).update({
    ...(typeof record.machineLabel === "string" ? { machineLabel: record.machineLabel } : {}),
    ...(typeof record.messagesEnabled === "boolean" ? { messagesEnabled: record.messagesEnabled } : {}),
  });
  await machineEnrollment?.report();
  return computerSettingsView(updated);
});
// app.getFileIcon crashes the main process on macOS 26 (a SIGTRAP in Chromium's thread pool),
// so the Messages icon is converted once with sips instead.
let messagesIconRequest: Promise<string | null> | undefined;
ipcMain.handle("openteam:computer:messages-icon", async (event) => {
  requireAuthSender(event);
  if (!messagesAccess) return null;
  messagesIconRequest ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "openteam-messages-icon-"));
    try {
      const target = join(directory, "messages.png");
      await nativeCommand("/usr/bin/sips", ["-s", "format", "png", "-Z", "80", "/System/Applications/Messages.app/Contents/Resources/AppIcon.icns", "--out", target]);
      return `data:image/png;base64,${(await readFile(target)).toString("base64")}`;
    } catch {
      return null;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })();
  return messagesIconRequest;
});
ipcMain.handle("openteam:computer:messages-permissions", async (event, request: unknown) => {
  requireAuthSender(event);
  if (!messagesAccess) return null;
  if (request === "fullDiskAccess") {
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    return messagesAccess.permissions(0);
  }
  // macOS never asks twice: after a denial only System Settings can grant it.
  const current = await messagesAccess.permissions(0);
  if ((request === "automation" || request === "contacts") && current[request] === "denied") {
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${request === "automation" ? "Privacy_Automation" : "Privacy_Contacts"}`);
    return messagesAccess.request(request);
  }
  if (request === "automation" || request === "contacts") {
    const permissions = await messagesAccess.request(request);
    await machineEnrollment?.report();
    return permissions;
  }
  return messagesAccess.permissions(0);
});

ipcMain.handle("openteam:performance-snapshot", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Performance metrics are only available to the main window");
  }
  return {
    at: Date.now(),
    app: app.getAppMetrics(),
    main: await process.getProcessMemoryInfo(),
    gpu: app.getGPUFeatureStatus(),
  };
});

const createWindow = async () => {
  mainWindow = new BrowserWindow({
    show: false,
    width: 1470,
    height: 920,
    minWidth: 512,
    minHeight: 520,
    backgroundColor: windowBackground(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      additionalArguments: [`--openteam-app-version=${encodeURIComponent(app.getVersion())}`],
      preload: join(import.meta.dirname, "preload.cjs"),
      // Native completion and needs-input notifications depend on the renderer's
      // product-event stream even while the window is minimized.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());
  const disposeWindowActivity = bindWindowActivity(mainWindow);
  const disposeLiveCallPill = liveCallPill.bind(mainWindow);
  mainWindow.on("close", (event) => {
    if (process.platform === "darwin" && !isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  // A reload or crash mid-recording in Settings must not leave the screenbot shortcut paused.
  // ...and nothing a ScreenBot asked of the old page (a send, a transcription) will be answered.
  mainWindow.webContents.on("did-start-loading", () => {
    screenBotShortcut.setRecording(false);
    if (recordingFn) { recordingFn = false; syncFnWatch(); }
  });
  // Only a new document: subframe loads and in-page navigation keep the page (and its answers).
  mainWindow.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) screenbot.abandonRequests();
  });
  mainWindow.webContents.on("render-process-gone", () => {
    screenBotShortcut.setRecording(false);
    screenbot.abandonRequests();
  });
  mainWindow.once("closed", () => {
    disposeWindowActivity();
    disposeLiveCallPill();
    screenBotShortcut.setRecording(false);
    screenbot.closeOverlay();
    pluginOAuth.closeAll();
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const current = mainWindow?.webContents.getURL();
    if (current && url !== current) event.preventDefault();
  });
  mainWindow.webContents.on("context-menu", (_event, params) => {
    const window = mainWindow;
    if (!window) return;
    if (params.mediaType === "image" && params.hasImageContents && params.srcURL) {
      showImageContextMenu(window, {
        altText: params.altText,
        sourceUrl: params.srcURL,
        x: params.x,
        y: params.y,
        suggestedFilename: params.suggestedFilename,
      });
      return;
    }
    if (params.selectionText && params.editFlags.canCopy) {
      Menu.buildFromTemplate([{ role: "copy" }]).popup({ window });
    }
  });
  mainWindow.webContents.on("unresponsive", () =>
    console.warn("OpenTeam renderer became unresponsive")
  );
  mainWindow.webContents.on("render-process-gone", (_event, details) =>
    console.error("OpenTeam renderer process exited", details)
  );
  // Never expose the packaged preload bridge to an environment-selected page.
  // Development retains explicit remote/Tailscale renderer support by design.
  const rendererUrl = app.isPackaged ? undefined : process.env.OPENTEAM_RENDERER_URL;
  if (rendererUrl) await mainWindow.loadURL(rendererUrl);
  else await mainWindow.loadFile(join(import.meta.dirname, "..", "dist", "index.html"));
};

// Development retains explicit remote/Tailscale renderer support, as for the main window.
const devRendererUrl = () => (app.isPackaged ? undefined : process.env.OPENTEAM_RENDERER_URL);
const screenbot = new DesktopScreenBot({
  preloadPath: join(import.meta.dirname, "screenbot-preload.cjs"),
  loadPage: async (window) => {
    const rendererUrl = devRendererUrl();
    if (rendererUrl) await window.loadURL(new URL("screenbot.html", rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`).href);
    else await window.loadFile(join(import.meta.dirname, "..", "dist", "screenbot.html"));
  },
  mainWindow: () => mainWindow,
  focusMainWindow: () => focusMainWindow(),
  stageDelivery: (stagingId, bytes) => stageDeliveryFile(deliveryStageDirectory(), { stagingId, bytes }),
  discardDelivery: (stagingId) => discardDeliveryFiles(deliveryStageDirectory(), [stagingId]),
});
const liveCallPill = new LiveCallPill({
  preloadPath: join(import.meta.dirname, "call-pill-preload.cjs"),
  loadPage: async (window) => {
    const rendererUrl = devRendererUrl();
    if (rendererUrl) await window.loadURL(new URL("call-pill.html", rendererUrl.endsWith("/") ? rendererUrl : `${rendererUrl}/`).href);
    else await window.loadFile(join(import.meta.dirname, "..", "dist", "call-pill.html"));
  },
  mainWindow: () => mainWindow,
  focusMainWindow: () => focusMainWindow(),
  spotPath: join(app.getPath("userData"), "live-call-pill.json"),
});

const installApplicationMenu = (screenBotAccelerator: string | null, settingsAccelerator = keyboardShortcuts.get("settings")) => {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      applicationMenuTemplate(process.platform, (action) => {
        if (action === "screenbot") {
          void screenbot.take();
          return;
        }
        focusMainWindow();
        mainWindow?.webContents.send("openteam:app-menu", action);
        if (
          action === "updates" &&
          !["checking", "downloading", "downloaded", "installing"].includes(
            desktopUpdateSnapshot.status
          )
        ) {
          void checkForDesktopUpdate();
        }
      }, (action, window) => {
        if (!computerClipboardActive || window !== mainWindow) return false;
        mainWindow?.webContents.send("openteam:computer-clipboard", action);
        return true;
      }, screenBotAccelerator, settingsAccelerator)
    )
  );
};
const currentScreenBotAccelerator = () => {
  const shortcut = screenBotShortcut.status().shortcut;
  return shortcut.kind === "accelerator" ? shortcut.accelerator : null;
};

// Rebindable app shortcuts (Settings › Keyboard). Every window follows them; the menu shows
// Settings', and dictation on Fn needs the native helper, which only main runs.
const keyboardShortcuts = new KeyboardShortcutStore({
  path: join(app.getPath("userData"), "keyboard-shortcuts.json"),
  platform: process.platform,
  screenBotAccelerator: () => currentScreenBotAccelerator(),
  onChange: (view) => {
    syncFnWatch(view.bindings.dictate);
    if (app.isReady()) installApplicationMenu(currentScreenBotAccelerator(), view.bindings.settings);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send("openteam:shortcuts-changed", view);
    }
  },
});
// Fn is watched while dictation is bound to it, or while Settings records Dictate's shortcut
// (a page never sees Fn on its own, so main hears it and passes it on).
let recordingFn = false;
const syncFnWatch = (dictate = keyboardShortcuts.get("dictate")) =>
  screenBotShortcut.setWatchFn(dictate === FN_KEY || recordingFn);
ipcMain.handle("openteam:shortcuts:record-fn", (event, recording: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Shortcuts are unavailable");
  recordingFn = recording === true;
  syncFnWatch();
});
const isOwnWindowSender = (event: Electron.IpcMainInvokeEvent) =>
  BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.webContents === event.sender);
ipcMain.handle("openteam:shortcuts:get", (event) => {
  if (!isOwnWindowSender(event)) throw new Error("Shortcuts are unavailable");
  return keyboardShortcuts.view();
});
ipcMain.handle("openteam:shortcuts:set", (event, action: unknown, value: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Shortcuts are unavailable");
  return keyboardShortcuts.set(action, value);
});

/** Fn on its own ("fn-down", "fn-up", or "fn-cancel" when it turned into Fn+key): to the
 * window in front. Its composer dictates while Fn is held (or after a double press), and
 * Settings records it. */
const dictateFromFn = (event: string) => {
  const focused = BrowserWindow.getFocusedWindow();
  if (!focused || focused.isDestroyed()) return;
  focused.webContents.send(focused === mainWindow ? "openteam:shortcut" : "screenbot:shortcut", event);
};

// The macOS helper that detects both-key chords; packaged apps run it from app.asar.unpacked.
const screenBotHelperPath = process.platform === "darwin"
  ? join(import.meta.dirname.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked"), "screenbot-keys")
  : null;
let lastShortcutMenu: string | null | undefined;
const screenBotShortcut = new ScreenBotShortcutController({
  platform: process.platform,
  settingsPath: join(app.getPath("userData"), "screenbot-settings.json"),
  helperPath: screenBotHelperPath,
  registerAccelerator: (accelerator, onPress) => globalShortcut.register(accelerator, onPress),
  unregisterAccelerator: (accelerator) => globalShortcut.unregister(accelerator),
  onTrigger: () => void screenbot.take(),
  onFn: (event) => dictateFromFn(event),
  onStatus: (status) => {
    const menuAccelerator = status.shortcut.kind === "accelerator" ? status.shortcut.accelerator : null;
    if (app.isReady() && menuAccelerator !== lastShortcutMenu) {
      lastShortcutMenu = menuAccelerator;
      installApplicationMenu(menuAccelerator);
    }
    mainWindow?.webContents.send("openteam:screenbot:shortcut-changed", status);
  },
});
const requireShortcutSender = (event: Electron.IpcMainInvokeEvent) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("ScreenBot settings are unavailable");
};
ipcMain.handle("openteam:screenbot:shortcut:get", (event) => {
  requireShortcutSender(event);
  return { ...screenBotShortcut.status(), platform: process.platform };
});
ipcMain.handle("openteam:screenbot:shortcut:set", async (event, value: unknown) => {
  requireShortcutSender(event);
  // A global shortcut takes the key from the app too: not one of the app's own.
  const accelerator = (value as { kind?: unknown; accelerator?: unknown } | null)?.accelerator;
  if (typeof accelerator === "string") {
    const taken = keyboardShortcuts.conflictWith(accelerator);
    if (taken) throw new Error(taken);
  }
  return { ...(await screenBotShortcut.set(value)), platform: process.platform };
});
ipcMain.handle("openteam:screenbot:shortcut:recording", (event, recording: unknown) => {
  requireShortcutSender(event);
  screenBotShortcut.setRecording(recording === true);
});
ipcMain.handle("openteam:screenbot:shortcut:request-access", async (event) => {
  requireShortcutSender(event);
  if (!screenBotHelperPath) return false;
  const granted = await requestInputMonitoring(screenBotHelperPath);
  // The helper picks tap or polling when it starts, so a grant needs a fresh one.
  if (granted) screenBotShortcut.restartHelper();
  return granted;
});

// The first "Allow…" usually returns before the person has flipped the switch in System
// Settings. When they come back to the app, look again and move to the idle event tap.
let lastAccessCheck = 0;
app.on("browser-window-focus", () => {
  if (!screenBotHelperPath || screenBotShortcut.status().mode !== "poll" || Date.now() - lastAccessCheck < 5_000) return;
  lastAccessCheck = Date.now();
  void requestInputMonitoring(screenBotHelperPath, true).then((granted) => {
    if (granted && screenBotShortcut.status().mode === "poll") screenBotShortcut.restartHelper();
  });
});

let hostBridge: Awaited<ReturnType<typeof startHostBridge>> | null = null;
const hostJobs = new HostJobManager();

const focusMainWindow = () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
};

// Development builds can run beside an installed app by design, but packaged launches should
// reuse the existing desktop instance instead of competing for its host bridge port.
const hasSingleInstanceLock = !app.isPackaged || app.requestSingleInstanceLock();

app.on("second-instance", focusMainWindow);
app.on("child-process-gone", (_event, details) =>
  console.error("OpenTeam child process exited", details)
);

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  void app
    .whenReady()
    .then(async () => {
      installApplicationMenu(null);
      localMachine.machineId = await loadMachineIdentity(join(app.getPath("userData"), "machine-id"));
      authTokenStore = new DesktopAuthTokenStore(
        join(app.getPath("userData"), "auth-session.json")
      );
      const authStorageWarmup = authTokenStore.read().catch(() => null);
      await protocol.handle("openteam-staged", async (request) => {
        try {
          const url = new URL(request.url);
          if (url.hostname !== "file") return new Response("Not found", { status: 404 });
          const id = url.pathname.replace(/^\//, "");
          const mimeType = url.searchParams.get("mime") ?? "application/octet-stream";
          if (!mimeType.startsWith("image/")) return new Response("Not found", { status: 404 });
          const bytes = await readDeliveryFile(deliveryStageDirectory(), id);
          return new Response(Uint8Array.from(bytes).buffer, {
            headers: { "content-type": mimeType, "cache-control": "no-store" },
          });
        } catch {
          return new Response("Not found", { status: 404 });
        }
      });
      // Cookie-free favicon connections pin validated public DNS answers.
      const linkFavicons = createLinkFavicons({
        cacheDir: join(app.getPath("userData"), "link-favicons"),
      });
      await protocol.handle(LINK_FAVICON_SCHEME, (request) => linkFavicons.serve(request));
      computerSettings = createComputerSettingsStore(
        join(app.getPath("userData"), "computer-settings.json")
      );
      const activityChanged = () => mainWindow?.webContents.send("openteam:notifications:activity-changed");
      powerMonitor.on("lock-screen", () => { notificationScreenLocked = true; activityChanged(); });
      powerMonitor.on("unlock-screen", () => { notificationScreenLocked = false; notificationDeliveryFailed = false; activityChanged(); });
      // A sleeping computer goes offline at once, so bots move Messages and other work to one that's awake.
      powerMonitor.on("suspend", () => { notificationSuspended = true; activityChanged(); void machineEnrollment?.stop(); });
      powerMonitor.on("resume", () => { notificationSuspended = false; activityChanged(); if (enrollmentServerUrl) machineEnrollment?.configure(enrollmentServerUrl); });
      powerMonitor.on("user-did-resign-active", () => { notificationScreenLocked = true; activityChanged(); });
      powerMonitor.on("user-did-become-active", () => { notificationScreenLocked = false; activityChanged(); });
      desktopNotifications = new DesktopNotificationManager({
        isFocused: () => mainWindow?.isFocused() ?? false,
        isSupported: () => Notification.isSupported(),
        setBadge: (label) => app.dock?.setBadge(label),
        dismiss: (id) => {
          activityNotifications.get(id)?.close();
          activityNotifications.delete(id);
        },
        deliver: (notificationEvent) => {
          const debugNotifications = process.env.OPENTEAM_NOTIFICATION_DEBUG === "1";
          const notification = new Notification({
            id: notificationEvent.notificationId,
            groupId: notificationEvent.channelId,
            title: notificationEvent.title,
            body: notificationEvent.body,
            icon: notificationEvent.sender?.avatarDataUrl
              ? nativeImage.createFromDataURL(notificationEvent.sender.avatarDataUrl)
              : undefined,
            silent: true,
          });
          activeNotifications.add(notification);
          activityNotifications.set(notificationEvent.notificationId, notification);
          const release = () => {
            activeNotifications.delete(notification);
            activityNotifications.delete(notificationEvent.notificationId);
          };
          notification.once("close", release);
          notification.once("show", () => {
            notificationDeliveryFailed = false;
            if (debugNotifications) {
              console.info(
                "OpenTeam native notification shown",
                notificationEvent.kind,
                notificationEvent.title
              );
            }
          });
          notification.once("failed", (_event, error) => {
            notificationDeliveryFailed = true;
            mainWindow?.webContents.send("openteam:notifications:activity-changed");
            console.error("OpenTeam native notification failed", error);
            release();
          });
          notification.on("click", () => {
            focusMainWindow();
            mainWindow?.webContents.send("openteam:notification-click", parseNotificationTarget(notificationEvent));
          });
          notification.show();
        },
      });
      await Promise.all([createWindow(), authStorageWarmup]);
      await screenBotShortcut.start();
      await keyboardShortcuts.start();
      // Screenshots and attachments half-written when the app last stopped can't be sent.
      void sweepIncompleteDeliveryStages(deliveryStageDirectory()).catch(() => undefined);
      scheduleDesktopUpdateChecks();
      const port = Number(process.env.OPENTEAM_HOST_BRIDGE_PORT ?? 8791);
      const token = resolveControlToken({
        environmentToken: process.env.OPENTEAM_CONTROL_TOKEN,
        cwd: process.cwd(),
        appPath: app.getAppPath(),
        executablePath: process.execPath,
        userDataPath: app.getPath("userData"),
      });
      const legacyBridge = token !== "local-compose-only-change-me";
      const bridgeToken = legacyBridge ? token : randomBytes(32).toString("base64url");
      const startBridge = (bridgePort: number) => startHostBridge({
          token: bridgeToken,
          port: bridgePort,
          hostname: legacyBridge ? "0.0.0.0" : "127.0.0.1",
          terminalDir: join(app.getPath("userData"), "host-terminals"),
          computerSettings: computerSettings!,
          machineId: localMachine.machineId,
          machineLabel: localMachine.label,
          runJob: hostJobs.run,
          capabilities: new HostCapabilities(undefined, undefined, process.platform, new NativeActionReceipts(join(app.getPath("userData"), "native-action-receipts.json")), {
            enabled: async () => (await computerSettings!.read()).messagesEnabled,
            access: messagesAccess ?? undefined,
            onGrantMissing: () => {
              mainWindow?.webContents.send("openteam:messages-grants-needed");
              if (process.platform === "darwin" && !mainWindow?.isFocused()) app.dock?.bounce("informational");
            },
          }),
        });
      try { hostBridge = await startBridge(port); }
      catch (error) {
        if (!isAddressInUseError(error)) throw error;
        hostBridge = await startBridge(0);
      }
      const address = hostBridge.address();
      if (!address || typeof address === "string") throw new Error("Local computer bridge did not start");
      machineEnrollment = new DesktopMachineEnrollment({
        machineId: localMachine.machineId,
        localUrl: `http://127.0.0.1:${address.port}`,
        localToken: bridgeToken,
        onConnection: connection => { void browserNetwork?.configure(connection); },
        getToken: async () => (await authTokenStore!.read()).token,
        getIdentity: async () => {
          const settings = await computerSettings!.read();
          return {
            label: settings.machineLabel ?? localMachine.label,
            ...(messagesAccess ? {
              supportsIncomingIMessages: true,
              messages: { enabled: settings.messagesEnabled, ...await messagesAccess.permissions() },
            } : {}),
          };
        },
      });
      const { DesktopBrowserNetwork, NetworkConsentStore } = await import("./browser-network");
      browserNetwork = new DesktopBrowserNetwork(localMachine.machineId, new NetworkConsentStore(join(app.getPath("userData"), "browser-network-consent.json")));
      powerMonitor.on("suspend", () => browserNetwork?.setSuspended(true));
      powerMonitor.on("resume", () => browserNetwork?.setSuspended(false));
      if (enrollmentServerUrl) machineEnrollment.configure(enrollmentServerUrl);

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) void createWindow();
        else focusMainWindow();
      });
    })
    .catch((error) => {
      console.error("Failed to start OpenTeam desktop", safeErrorMessage(error));
      app.quit();
    });
}

app.on("before-quit", () => {
  pluginOAuth.closeAll();
  screenBotShortcut.dispose();
  screenbot.dispose();
  liveCallPill.dispose();
  isQuitting = true;
  mainWindow?.webContents.send("openteam:notifications:activity-changed");
  if (desktopUpdateTimer) clearInterval(desktopUpdateTimer);
  desktopUpdateTimer = null;
  desktopNotifications?.clear();
  void machineEnrollment?.stop();
  browserNetwork?.stop();
  hostBridge?.close();
  hostJobs.close();
});

nativeTheme.on("updated", () => mainWindow?.setBackgroundColor(windowBackground()));

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
