import { Plus, Search } from "lucide-react";
import type { ComponentProps, CSSProperties } from "react";
import { getAuthSnapshot } from "../../client/auth";
import { accountPresentation } from "../../lib/account";
import { cn } from "../../lib/cn";
import {
  COMPACT_SIDEBAR_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  maxSidebarWidthForLayout,
  readSidebarWidth,
  shouldForceCompactSidebar,
} from "../../lib/panel-resize";
import { readWorkspaceShape, type ShapeBox, type WorkspaceShape } from "../../lib/workspace-shape";
import {
  BotMicIcon,
  BotPlusIcon,
  SECONDARY_ACTION_CLASS,
  VOICE_ACTION_CLASS,
} from "../ai-elements/composer-icons";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";

// Startup mounts this three times in a row (session check, workspace bundle, first snapshot).
// Tying the pulse to the clock keeps it from restarting at each hand-off.
const PULSE_MS = 2000;
const pulsePhase = () =>
  ({ "--skeleton-phase": `-${Math.round(performance.now() % PULSE_MS)}ms` }) as CSSProperties;
function Bone({ className, ...props }: ComponentProps<"div">) {
  return <Skeleton className={cn("[animation-delay:var(--skeleton-phase)]", className)} {...props} />;
}

// Before any layout has been remembered: the sidebar's row geometry (row 54 px on a 58 px pitch,
// 36 px avatar, 14/20 name over 13/16 preview) and a short exchange above the composer.
const ROW_PITCH = 58;
const DEFAULT_ROWS = [0.42, 0.3, 0.36, 0.26];
const DEFAULT_PREVIEWS = [0.76, 0.66, 0.8, 0.6];
function defaultSidebar(width: number, compact: boolean): WorkspaceShape["sidebar"] {
  const sidebar: WorkspaceShape["sidebar"] = { selected: [], avatars: [], lines: [] };
  DEFAULT_ROWS.forEach((name, index) => {
    if (compact) {
      const top = 48 + index * ROW_PITCH;
      sidebar.avatars.push([26, top + 9, 36, 36, 999]);
      return;
    }
    const top = 64 + index * ROW_PITCH;
    const text = width - 12 - 4 - 66;
    sidebar.avatars.push([20, top + 9, 36, 36, 999]);
    sidebar.lines.push([66, top + 8 + 4.5, Math.round(text * name), 11, 4]);
    sidebar.lines.push([66, top + 29 + 3, Math.round(text * DEFAULT_PREVIEWS[index]!), 10, 4]);
  });
  return sidebar;
}
const DEFAULT_BUBBLES: WorkspaceShape["bubbles"] = [
  { side: "left", from: "bottom", x: 16, y: 244, width: 560, height: 80, radius: "18px" },
  { side: "right", from: "bottom", x: 16, y: 184, width: 380, height: 36, radius: "18px" },
  { side: "left", from: "bottom", x: 16, y: 102, width: 520, height: 58, radius: "18px" },
];
const DEFAULT_PILL = { width: 114, name: 60 };

function sidebarWidth() {
  try {
    const stored = readSidebarWidth();
    if (stored === COMPACT_SIDEBAR_WIDTH) return stored;
    const width = Math.min(stored, maxSidebarWidthForLayout(window.innerWidth));
    return shouldForceCompactSidebar(window.innerWidth, width) ? COMPACT_SIDEBAR_WIDTH : width;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

export function SkeletonBubbles({ bubbles }: { bubbles: WorkspaceShape["bubbles"] }) {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden" style={pulsePhase()}>
      {bubbles.map((bubble, index) => (
        <Bone
          key={index}
          style={{
            position: "absolute",
            [bubble.side]: bubble.x,
            [bubble.from]: bubble.y,
            width: `min(${bubble.width}px, calc(100% - ${bubble.x + 16}px))`,
            height: bubble.height,
            borderRadius: bubble.radius,
          }}
        />
      ))}
    </div>
  );
}

/** This conversation's remembered bubbles, for its transcript to show until it lays out. */
export function rememberedBubbles(channelId: string): WorkspaceShape["bubbles"] | null {
  const shape = readWorkspaceShape();
  return shape?.channelId === channelId && shape.bubbles.length ? shape.bubbles : null;
}

const at = ([x, y, width, height, radius]: ShapeBox): CSSProperties => ({
  position: "absolute",
  left: x,
  top: y,
  width,
  height,
  borderRadius: radius,
});

/**
 * The signed-in workspace's frame while the session check, the workspace bundle and the first
 * snapshot load, so a returning launch opens on the app instead of a spinner. It redraws where
 * the sidebar rows, header and messages sat last time (workspace-shape.ts), so the real
 * workspace lands in place. Nothing in it is interactive.
 */
export function WorkspaceSkeleton({
  onRetry,
  problem,
}: {
  onRetry?: () => void;
  problem?: string | null;
}) {
  const width = sidebarWidth();
  const compact = width === COMPACT_SIDEBAR_WIDTH;
  const remembered = readWorkspaceShape();
  // A remembered sidebar only fits when it was drawn at the same width and density.
  const rememberedFits =
    remembered &&
    (compact
      ? remembered.sidebar.lines.length === 0
      : remembered.sidebar.lines.length > 0 &&
        remembered.sidebar.lines.every((line) => line[0] + line[2] <= width));
  const sidebar = rememberedFits ? remembered.sidebar : defaultSidebar(width, compact);
  const bubbles = remembered ? remembered.bubbles : DEFAULT_BUBBLES;
  const pill = remembered ? remembered.pill : DEFAULT_PILL;
  const auth = getAuthSnapshot();
  const account = accountPresentation(auth.user, auth.mode);
  return (
    <main
      aria-busy="true"
      aria-label="Connecting to OpenTeam"
      className="relative flex h-screen overflow-hidden bg-background text-foreground"
      data-workspace-skeleton=""
      style={pulsePhase()}
    >
      <div aria-hidden="true" className="electron-window-drag-strip" />
      <aside
        aria-hidden="true"
        className="relative flex min-w-0 shrink-0 flex-col overflow-hidden border-r border-border bg-sidebar"
        data-sidebar-compact={compact ? "true" : "false"}
        style={{ width }}
      >
        {compact ? (
          <div className="electron-drag h-11 shrink-0" />
        ) : (
          <div className="electron-drag flex h-[60px] shrink-0 items-center justify-end gap-2 px-4 py-3">
            {[Search, Plus].map((Icon, index) => (
              <Button
                className="sidebar-toolbar-button pointer-events-none size-9 rounded-full p-0"
                key={index}
                size="icon"
                tabIndex={-1}
                variant="ghost"
              >
                <Icon className="size-4" strokeWidth={1.8} />
              </Button>
            ))}
          </div>
        )}
        {sidebar.selected.map((rect, index) => (
          <div className="bg-selected" key={`s${index}`} style={at(rect)} />
        ))}
        {sidebar.avatars.map((rect, index) => (
          <Bone key={`a${index}`} style={at(rect)} />
        ))}
        {sidebar.lines.map((rect, index) => (
          <Bone key={`l${index}`} style={at(rect)} />
        ))}
        {compact && (
          <div className="mt-auto flex shrink-0 flex-col items-center gap-0 pt-2">
            <span className="grid size-7 place-items-center text-foreground-tertiary">
              <Plus className="size-5" strokeWidth={1.8} />
            </span>
            <span className="grid size-7 place-items-center text-foreground-tertiary">
              <svg
                className="size-3.5"
                fill="none"
                stroke="currentColor"
                strokeLinejoin="round"
                strokeWidth="1.8"
                viewBox="0 0 24 24"
              >
                <rect height="7" rx="1" width="7" x="3" y="3" />
                <rect height="7" rx="1" width="7" x="14" y="3" />
                <rect height="7" rx="1" width="7" x="3" y="14" />
                <path d="m18 13 4.5 4.5L18 22l-4.5-4.5Z" />
              </svg>
            </span>
          </div>
        )}
        <div className={cn("sidebar-account-footer", !compact && "mt-auto")}>
          <span className="sidebar-account-button">
            <span className="sidebar-account-avatar">{account.initials}</span>
            {!compact && <span className="sidebar-account-name">{account.name}</span>}
          </span>
          {!compact && (
            <span className="sidebar-connect-apps">
              <span className="sidebar-connect-glyph">
                <svg
                  fill="none"
                  height="18"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.7"
                  viewBox="0 0 24 24"
                  width="18"
                >
                  <rect height="7" rx="1" width="7" x="3" y="3" />
                  <rect height="7" rx="1" width="7" x="14" y="3" />
                  <rect height="7" rx="1" width="7" x="3" y="14" />
                  <path d="M17.5 14v7M14 17.5h7" />
                </svg>
              </span>
            </span>
          )}
        </div>
      </aside>

      <section className="relative flex min-w-0 flex-1 flex-col" role="status">
        <span className="sr-only">Connecting to OpenTeam…</span>
        <div className="relative min-h-0 flex-1">
          <SkeletonBubbles bubbles={bubbles} />
        </div>
        {pill && (
          <header
            aria-hidden="true"
            className="desktop-conversation-header pointer-events-none absolute inset-x-0 top-0 z-30 flex h-11 items-center"
          >
            <div className="desktop-conversation-title flex h-full min-w-0 flex-1 items-center px-4">
              <span
                className="desktop-conversation-pill inline-flex min-w-0 items-center"
                style={{ width: pill.width }}
              >
                <span className="desktop-conversation-surface" />
                <span className="desktop-conversation-avatar">
                  <Bone className="size-6 rounded-full" />
                </span>
                <span className="desktop-conversation-name flex h-5 items-center">
                  <Bone className="h-[11px] rounded-[4px]" style={{ width: pill.name }} />
                </span>
              </span>
            </div>
          </header>
        )}
        <div className="absolute inset-x-0 bottom-0 px-4 pb-4">
          {problem ? (
            <div className="mb-3 flex items-center justify-center gap-3 text-xs text-destructive" role="alert">
              <span className="max-w-md">{problem}</span>
              {onRetry && (
                <Button onClick={onRetry} size="sm" variant="ghost">
                  Retry
                </Button>
              )}
            </div>
          ) : null}
          <div
            aria-hidden="true"
            className="flex h-11 items-center justify-between rounded-[22px] border-[0.5px] border-solid border-[#14141426] bg-[#fcfcfc] px-1 py-1 shadow-[0_2px_8px_-1px_#0000000d,0_1px_2px_#00000008,0_0_0_1px_#e4e4e40a] dark:border-[#fcfcfc26] dark:bg-[#1f1f1f]"
          >
            <span className={cn(SECONDARY_ACTION_CLASS, "ml-1 grid place-items-center")}>
              <BotPlusIcon className="size-3.5" />
            </span>
            <span className={cn(VOICE_ACTION_CLASS, "mr-1 grid place-items-center")}>
              <BotMicIcon className="size-3.5" />
            </span>
          </div>
        </div>
      </section>
    </main>
  );
}
