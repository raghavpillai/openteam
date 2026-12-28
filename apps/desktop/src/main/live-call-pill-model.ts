import type { Rectangle } from "electron";

/** What the pill shows of a call. The call itself stays in the main window, which sends this. */
export type LiveCallPillState = {
  status: "connecting" | "live" | "reconnecting";
  botName: string;
  color: string;
  icon: string;
  avatarDataUrl?: string;
  /** When the call connected (epoch ms); the pill counts from it. */
  startedAt: number | null;
  muted: boolean;
  /** How many things the Bot's agent is working on for the caller. */
  working: number;
  /** A result has just landed in the chat. */
  landed: boolean;
};

export type LiveCallPillAction = "mute" | "end" | "open";
export type PillSpot = { x: number; y: number };

/** The pill, and the clear border its window keeps around it for the shadow. */
export const PILL = { width: 284, height: 48, border: 12 } as const;
/** The least the pill keeps from a screen's edge: its window's border, so the window itself never leaves the screen. */
const EDGE = PILL.border;
/** How long OpenTeam has to be out of focus before the pill appears: a glance at another window doesn't raise it. */
export const SHOW_AFTER_MS = 260;
/** The pill's own leaving, before its window is hidden. */
export const LEAVE_MS = 200;
const MAX_AVATAR = 400_000;

const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");

/** The main window's report of its call, checked: null when there is no call to show. */
export function parseLiveCallPillState(value: unknown): LiveCallPillState | null {
  if (!value || typeof value !== "object") return null;
  const call = value as Record<string, unknown>;
  const status = call.status;
  if (status !== "connecting" && status !== "live" && status !== "reconnecting") return null;
  const avatar = typeof call.avatarDataUrl === "string" && call.avatarDataUrl.startsWith("data:image/") && call.avatarDataUrl.length <= MAX_AVATAR
    ? call.avatarDataUrl
    : undefined;
  return {
    status,
    botName: text(call.botName, 80) || "Call",
    color: /^#?[0-9a-f]{3,8}$/i.test(text(call.color, 9)) ? text(call.color, 9) : "",
    icon: text(call.icon, 40),
    ...(avatar ? { avatarDataUrl: avatar } : {}),
    startedAt: typeof call.startedAt === "number" && Number.isFinite(call.startedAt) ? call.startedAt : null,
    muted: call.muted === true,
    working: typeof call.working === "number" && call.working > 0 ? Math.min(99, Math.floor(call.working)) : 0,
    landed: call.landed === true,
  };
}

/** Where the pill starts: centred under the top of the screen, like the island a call has on a phone. */
export function defaultPillSpot(workArea: Rectangle): PillSpot {
  return { x: Math.round(workArea.x + (workArea.width - PILL.width) / 2), y: workArea.y + EDGE };
}

/** The nearest place to `spot` that keeps the whole pill on a screen. */
export function clampPillSpot(spot: PillSpot, workArea: Rectangle): PillSpot {
  const within = (value: number, low: number, high: number) => Math.round(Math.min(Math.max(value, low), Math.max(low, high)));
  return {
    x: within(spot.x, workArea.x + EDGE, workArea.x + workArea.width - PILL.width - EDGE),
    y: within(spot.y, workArea.y + EDGE, workArea.y + workArea.height - PILL.height - EDGE),
  };
}

/**
 * Where the pill goes when it appears: where it was last left, if a screen still holds that place (moved back onto
 * the screen if the Dock or menu bar now covers it), and otherwise the top of `home`, the screen OpenTeam is on.
 */
export function restorePillSpot(
  saved: PillSpot | null,
  displays: readonly { bounds: Rectangle; workArea: Rectangle }[],
  home: Rectangle
): PillSpot {
  if (saved) {
    const centre = { x: saved.x + PILL.width / 2, y: saved.y + PILL.height / 2 };
    const holder = displays.find(
      ({ bounds }) => centre.x >= bounds.x && centre.x < bounds.x + bounds.width && centre.y >= bounds.y && centre.y < bounds.y + bounds.height
    );
    if (holder) return clampPillSpot(saved, holder.workArea);
  }
  return defaultPillSpot(home);
}

export const parsePillSpot = (value: unknown): PillSpot | null => {
  if (!value || typeof value !== "object") return null;
  const { x, y } = value as Record<string, unknown>;
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : null;
};
