import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";
import { mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  clampPillSpot,
  type LiveCallPillState,
  LEAVE_MS,
  parseLiveCallPillState,
  parsePillSpot,
  PILL,
  type PillSpot,
  restorePillSpot,
  SHOW_AFTER_MS,
} from "./live-call-pill-model";
import { windowIsActive } from "./window-activity";

interface Options {
  preloadPath: string;
  loadPage(window: BrowserWindow): Promise<void>;
  mainWindow(): BrowserWindow | null;
  focusMainWindow(): void;
  /** Where the pill's place on screen is kept between launches. */
  spotPath: string;
}

/**
 * A call, kept in view while OpenTeam isn't: a small window above everything else, shown whenever a call is on and
 * the main window isn't the one in use. It can be dragged anywhere and stays where it is left. It only draws the
 * call: mute, hang up and "take me back" are sent to the main window, which holds the call.
 */
export class LiveCallPill {
  private call: LiveCallPillState | null = null;
  private window: BrowserWindow | null = null;
  private loading: Promise<BrowserWindow> | null = null;
  private ready = false;
  private shown = false;
  private showTimer: ReturnType<typeof setTimeout> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private dragTimer: ReturnType<typeof setInterval> | null = null;
  private spot: PillSpot | null | undefined;
  private watchingDisplays = false;

  /** Made before the app is ready, so nothing here may touch `screen`: Electron throws on any use of it until then. */
  constructor(private readonly options: Options) {
    ipcMain.on("openteam:live-pill:state", this.onState);
    ipcMain.on("openteam:live-pill:levels", this.onLevels);
    ipcMain.on("live-pill:ready", this.onReady);
    ipcMain.on("live-pill:action", this.onAction);
    ipcMain.on("live-pill:drag", this.onDrag);
  }

  /** Follows the main window's focus. Returns the way to stop. */
  bind(mainWindow: BrowserWindow) {
    if (!this.watchingDisplays) {
      // A window exists, so the app is ready.
      this.watchingDisplays = true;
      screen.on("display-metrics-changed", this.onDisplays);
      screen.on("display-removed", this.onDisplays);
    }
    const webContents = mainWindow.webContents;
    const reconcile = () => this.reconcile();
    // The page that held the call is gone, and the call with it.
    const lost = () => this.setCall(null);
    const navigated = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) lost();
    };
    const events = ["focus", "blur", "show", "hide", "minimize", "restore"] as const;
    for (const event of events) mainWindow.on(event as "focus", reconcile);
    webContents.on("did-start-navigation", navigated);
    webContents.on("render-process-gone", lost);
    return () => {
      for (const event of events) mainWindow.off(event as "focus", reconcile);
      webContents.off("did-start-navigation", navigated);
      webContents.off("render-process-gone", lost);
      lost();
    };
  }

  dispose() {
    ipcMain.off("openteam:live-pill:state", this.onState);
    ipcMain.off("openteam:live-pill:levels", this.onLevels);
    ipcMain.off("live-pill:ready", this.onReady);
    ipcMain.off("live-pill:action", this.onAction);
    ipcMain.off("live-pill:drag", this.onDrag);
    if (this.watchingDisplays) {
      this.watchingDisplays = false;
      screen.off("display-metrics-changed", this.onDisplays);
      screen.off("display-removed", this.onDisplays);
    }
    this.setCall(null);
  }

  private setCall(call: LiveCallPillState | null) {
    this.call = call;
    if (call) {
      // Made as the call starts, so it is ready the moment OpenTeam loses focus.
      void this.prepare().then((window) => {
        if (this.call && this.ready && !window.isDestroyed()) window.webContents.send("live-pill:state", this.call);
      }, () => undefined);
    }
    this.reconcile();
    if (!call) this.release();
  }

  private wanted() {
    const mainWindow = this.options.mainWindow();
    return !!this.call && !!mainWindow && !mainWindow.isDestroyed() && !windowIsActive(mainWindow);
  }

  private reconcile() {
    if (this.wanted()) {
      if (this.shown || this.showTimer) return;
      this.showTimer = setTimeout(() => {
        this.showTimer = null;
        if (this.wanted()) void this.reveal();
      }, SHOW_AFTER_MS);
      return;
    }
    if (this.showTimer) clearTimeout(this.showTimer);
    this.showTimer = null;
    if (this.shown) this.conceal();
  }

  private async reveal() {
    let window: BrowserWindow;
    try {
      window = await this.prepare();
    } catch {
      return;
    }
    if (!this.wanted() || window.isDestroyed()) return;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.shown = true;
    this.place(window, this.restore());
    // Never takes focus: the call is shown beside whatever the person is doing.
    if (!window.isVisible()) window.showInactive();
    window.webContents.send("live-pill:shown", true);
    this.tellMainWindow("openteam:live-pill:visible", true);
  }

  private conceal() {
    this.shown = false;
    this.stopDrag();
    this.tellMainWindow("openteam:live-pill:visible", false);
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    window.webContents.send("live-pill:shown", false);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (!this.shown && !window.isDestroyed()) window.hide();
    }, LEAVE_MS);
  }

  /** The call is over: the window goes once the pill has left. */
  private release() {
    const window = this.window;
    if (!window) return;
    setTimeout(() => {
      if (this.call || this.window !== window) return;
      this.window = null;
      this.ready = false;
      if (!window.isDestroyed()) window.destroy();
    }, LEAVE_MS + 50);
  }

  private prepare(): Promise<BrowserWindow> {
    if (this.window && !this.window.isDestroyed()) return Promise.resolve(this.window);
    this.loading ??= this.create().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async create(): Promise<BrowserWindow> {
    const window = new BrowserWindow({
      show: false,
      width: PILL.width + PILL.border * 2,
      height: PILL.height + PILL.border * 2,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Clicking it never takes the keyboard from the app in use.
      focusable: false,
      acceptFirstMouse: true,
      type: process.platform === "darwin" ? "panel" : "toolbar",
      roundedCorners: false,
      hiddenInMissionControl: true,
      title: "OpenTeam call",
      webPreferences: {
        preload: this.options.preloadPath,
        // Nothing to keep, and nothing of the account's to read.
        partition: "live-call-pill",
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("render-process-gone", () => { if (this.window === window) this.discard(); });
    window.once("closed", () => { if (this.window === window) this.discard(); });
    this.window = window;
    this.ready = false;
    try {
      await this.options.loadPage(window);
    } catch (error) {
      this.discard();
      throw error;
    }
    return window;
  }

  private discard() {
    const window = this.window;
    this.window = null;
    this.ready = false;
    this.stopDrag();
    if (this.shown) {
      this.shown = false;
      this.tellMainWindow("openteam:live-pill:visible", false);
    }
    if (window && !window.isDestroyed()) window.destroy();
  }

  private tellMainWindow(channel: string, value: unknown) {
    const mainWindow = this.options.mainWindow();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, value);
  }

  private restore(): PillSpot {
    if (this.spot === undefined) {
      try {
        this.spot = parsePillSpot(JSON.parse(readFileSync(this.options.spotPath, "utf8")));
      } catch {
        this.spot = null;
      }
    }
    const mainWindow = this.options.mainWindow();
    const home = mainWindow && !mainWindow.isDestroyed() ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getPrimaryDisplay();
    return restorePillSpot(this.spot, screen.getAllDisplays(), home.workArea);
  }

  private place(window: BrowserWindow, spot: PillSpot) {
    window.setPosition(spot.x - PILL.border, spot.y - PILL.border);
  }

  private stopDrag() {
    if (!this.dragTimer) return;
    clearInterval(this.dragTimer);
    this.dragTimer = null;
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    const [x = 0, y = 0] = window.getPosition();
    this.spot = { x: x + PILL.border, y: y + PILL.border };
    try {
      mkdirSync(dirname(this.options.spotPath), { recursive: true });
    } catch {}
    void writeFile(this.options.spotPath, JSON.stringify(this.spot)).catch(() => undefined);
  }

  private readonly onState = (event: IpcMainEvent, value: unknown) => {
    if (event.sender !== this.options.mainWindow()?.webContents) return;
    this.setCall(parseLiveCallPillState(value));
  };

  private readonly onLevels = (event: IpcMainEvent, voice: unknown, mic: unknown) => {
    if (!this.shown || !this.ready || event.sender !== this.options.mainWindow()?.webContents) return;
    if (typeof voice !== "number" || typeof mic !== "number") return;
    const window = this.window;
    if (window && !window.isDestroyed()) window.webContents.send("live-pill:levels", voice, mic);
  };

  private readonly onReady = (event: IpcMainEvent) => {
    if (!this.owns(event)) return;
    this.ready = true;
    if (this.call) event.sender.send("live-pill:state", this.call);
    event.sender.send("live-pill:shown", this.shown);
  };

  private readonly onAction = (event: IpcMainEvent, action: unknown) => {
    if (!this.owns(event) || !this.call) return;
    if (action !== "mute" && action !== "end" && action !== "open") return;
    if (action === "open") this.options.focusMainWindow();
    this.tellMainWindow("openteam:live-pill:action", action);
  };

  /** Dragging follows the pointer from here: the page only says when a drag starts and ends. */
  private readonly onDrag = (event: IpcMainEvent, phase: unknown) => {
    if (!this.owns(event)) return;
    const window = this.window;
    if (phase !== "start" || !window || !this.shown) return this.stopDrag();
    if (this.dragTimer) return;
    const [left = 0, top = 0] = window.getPosition();
    const from = screen.getCursorScreenPoint();
    const grip = { x: from.x - left - PILL.border, y: from.y - top - PILL.border };
    this.dragTimer = setInterval(() => {
      if (window.isDestroyed() || !this.shown) return this.stopDrag();
      const pointer = screen.getCursorScreenPoint();
      // Held to the screen the pointer is on, so it can be carried from one display to the next.
      this.place(window, clampPillSpot({ x: pointer.x - grip.x, y: pointer.y - grip.y }, screen.getDisplayNearestPoint(pointer).workArea));
    }, 8);
  };

  /** A screen changed or went away: the pill moves to somewhere that still exists. */
  private readonly onDisplays = () => {
    const window = this.window;
    if (this.shown && window && !window.isDestroyed() && !this.dragTimer) this.place(window, this.restore());
  };

  private owns(event: IpcMainEvent) {
    const window = this.window;
    return !!window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
  }
}
