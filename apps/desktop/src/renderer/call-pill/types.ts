/** Mirrors `LiveCallPillState` in src/main/live-call-pill-model.ts. */
export interface CallPillState {
  status: "connecting" | "live" | "reconnecting";
  botName: string;
  color: string;
  icon: string;
  avatarDataUrl?: string;
  startedAt: number | null;
  muted: boolean;
  working: number;
  landed: boolean;
}

export interface CallPillBridge {
  onState(callback: (state: CallPillState) => void): () => void;
  onShown(callback: (shown: boolean) => void): () => void;
  onLevels(callback: (voice: number, mic: number) => void): () => void;
  ready(): void;
  act(action: "mute" | "end" | "open"): void;
  drag(phase: "start" | "end"): void;
}

declare global {
  interface Window {
    callPill?: CallPillBridge;
  }
}
