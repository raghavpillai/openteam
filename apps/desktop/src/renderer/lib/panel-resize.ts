export const COMPACT_SIDEBAR_WIDTH = 88;
export const MIN_EXPANDED_SIDEBAR_WIDTH = 240;
// The sidebar's saved width, also read before the workspace loads (workspace-skeleton.tsx).
export const SIDEBAR_WIDTH_KEY = "openteam:sidebar-width";
export const DEFAULT_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 400;
export const maxSidebarWidth = () =>
  Math.max(
    DEFAULT_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, Math.round(window.innerWidth * 0.45))
  );
export const clampSidebarWidth = (width: number) =>
  Math.min(maxSidebarWidth(), Math.max(COMPACT_SIDEBAR_WIDTH, width));
export const normalizeSidebarWidth = (width: number) =>
  width < MIN_EXPANDED_SIDEBAR_WIDTH ? COMPACT_SIDEBAR_WIDTH : clampSidebarWidth(width);
export const readSidebarWidth = () => {
  const stored = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  return normalizeSidebarWidth(
    Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_SIDEBAR_WIDTH
  );
};

const SIDEBAR_SNAP_DISTANCE = 30;
const SIDEBAR_EXPAND_THRESHOLD = 220;
const CHAT_MIN_WIDTH = 424;

export type SnappedSidebarResizeState = {
  startX: number;
  startWidth: number;
  width: number;
  mode: "compact" | "expanded";
};

export function moveSnappedSidebar(
  session: SnappedSidebarResizeState,
  pointerX: number
): SnappedSidebarResizeState {
  const rawWidth = session.startWidth + pointerX - session.startX;

  if (session.mode === "expanded") {
    if (rawWidth < MIN_EXPANDED_SIDEBAR_WIDTH - SIDEBAR_SNAP_DISTANCE) {
      return {
        ...session,
        width: COMPACT_SIDEBAR_WIDTH,
        mode: "compact",
      };
    }
    return {
      ...session,
      width: Math.max(MIN_EXPANDED_SIDEBAR_WIDTH, rawWidth),
    };
  }

  if (rawWidth >= SIDEBAR_EXPAND_THRESHOLD) {
    return {
      ...session,
      width: Math.max(MIN_EXPANDED_SIDEBAR_WIDTH, rawWidth),
      mode: "expanded",
    };
  }
  return { ...session, width: COMPACT_SIDEBAR_WIDTH };
}

export const MIN_INSPECTOR_WIDTH = 280;
const INSPECTOR_CLOSE_DISTANCE = 36;

export function shouldForceCompactSidebar(windowWidth: number, sidebarWidth: number) {
  return sidebarWidth !== COMPACT_SIDEBAR_WIDTH && windowWidth < sidebarWidth + CHAT_MIN_WIDTH;
}

export function canShowInspector(windowWidth: number, sidebarWidth: number) {
  return windowWidth >= sidebarWidth + CHAT_MIN_WIDTH + MIN_INSPECTOR_WIDTH;
}

export function maxInspectorWidthForLayout(windowWidth: number, sidebarWidth: number) {
  return Math.max(MIN_INSPECTOR_WIDTH, windowWidth - sidebarWidth - CHAT_MIN_WIDTH);
}

export function resizeInspector(startWidth: number, startX: number, pointerX: number) {
  const rawWidth = startWidth - (pointerX - startX);
  return {
    width: Math.max(MIN_INSPECTOR_WIDTH, rawWidth),
    shouldClose: rawWidth < MIN_INSPECTOR_WIDTH - INSPECTOR_CLOSE_DISTANCE,
  };
}

// Reserve the preferred details width before shrinking it, down to the roster minimum.
export function maxSidebarWidthForLayout(windowWidth: number, inspectorWidth = 0) {
  const docked = inspectorWidth > 0 && canShowInspector(windowWidth, MIN_EXPANDED_SIDEBAR_WIDTH);
  return Math.max(MIN_EXPANDED_SIDEBAR_WIDTH, Math.min(400, windowWidth - CHAT_MIN_WIDTH - (docked ? inspectorWidth : 0)));
}
