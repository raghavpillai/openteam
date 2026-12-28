import { contextBridge, ipcRenderer } from "electron";
import type { LiveCallPillAction, LiveCallPillState } from "../main/live-call-pill-model";

/** The call pill's whole bridge. It holds no call and no account: it draws what the main window reports, and asks. */
contextBridge.exposeInMainWorld("callPill", {
  onState: (callback: (state: LiveCallPillState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: LiveCallPillState) => callback(state);
    ipcRenderer.on("live-pill:state", listener);
    return () => ipcRenderer.removeListener("live-pill:state", listener);
  },
  /** Main is showing the window, or about to hide it. */
  onShown: (callback: (shown: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, shown: unknown) => callback(shown === true);
    ipcRenderer.on("live-pill:shown", listener);
    return () => ipcRenderer.removeListener("live-pill:shown", listener);
  },
  /** How loud the Bot's voice and the caller's mic are, many times a second. */
  onLevels: (callback: (voice: number, mic: number) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, voice: number, mic: number) => callback(voice, mic);
    ipcRenderer.on("live-pill:levels", listener);
    return () => ipcRenderer.removeListener("live-pill:levels", listener);
  },
  ready: () => ipcRenderer.send("live-pill:ready"),
  act: (action: LiveCallPillAction) => ipcRenderer.send("live-pill:action", action),
  drag: (phase: "start" | "end") => ipcRenderer.send("live-pill:drag", phase),
});
