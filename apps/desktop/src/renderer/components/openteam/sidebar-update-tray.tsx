import { ArrowDownToLine, Boxes, Monitor, RotateCw } from "lucide-react";
import type { RefObject } from "react";
import { desktopUpdateProgress } from "../../lib/desktop-update";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

export function SidebarUpdateTray({
  desktop,
  error,
  handoffFocus,
  onOpenChange,
  onOpenPlugins,
  onUpdate,
  open,
  pluginCount,
  startingDownload,
}: {
  desktop: OpenTeamUpdateStatus | null;
  error: string | null;
  handoffFocus: RefObject<boolean>;
  onOpenChange: (open: boolean) => void;
  onOpenPlugins: () => void;
  onUpdate: () => void;
  open: boolean;
  pluginCount: number;
  startingDownload: boolean;
}) {
  const downloading = desktop?.status === "downloading" || startingDownload;
  const restarting = desktop?.status === "installing";
  const ready = desktop?.status === "downloaded";
  const progress = downloading && desktop ? desktopUpdateProgress(desktop) : null;
  const status = downloading
    ? progress === null
      ? "Updating"
      : `${progress}%`
    : restarting
      ? "Restarting"
      : ready
        ? "Restart"
        : "Update";
  const Icon = ready || restarting ? RotateCw : ArrowDownToLine;
  const plugins = `${pluginCount} plugin ${pluginCount === 1 ? "update" : "updates"}`;
  const description = [
    desktop && (status === "Update" ? "Desktop update" : status),
    pluginCount > 0 && plugins,
  ]
    .filter(Boolean)
    .join(", ");
  const row =
    "flex min-h-11 w-full items-center gap-2.5 rounded-[9px] px-2.5 text-left text-[13px] text-foreground hover:bg-subtle focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default disabled:bg-transparent";
  const action = "ml-auto text-[12px] font-medium tabular-nums text-blue-700 dark:text-blue-300";

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Updates, ${description}`}
          className="sidebar-update-trigger"
          data-desktop-update-badge={desktop?.status}
          title={description}
        >
          <Icon aria-hidden="true" size={14} strokeWidth={2} />
          <span>{status === "Update" ? "Updates" : status}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        alignOffset={-42}
        aria-label="Updates"
        className="sidebar-update-tray w-[248px] max-w-[calc(100vw-16px)] rounded-[14px] border-0 p-1.5 shadow-[0_0_0_1px_var(--border),0_6px_24px_#00000014,0_2px_5px_#00000008]"
        collisionPadding={8}
        side="top"
        sideOffset={12}
        onCloseAutoFocus={(event) => {
          if (handoffFocus.current) event.preventDefault();
        }}
      >
        {desktop && (
          <button
            type="button"
            className={row}
            disabled={downloading || restarting}
            onClick={onUpdate}
          >
            <Monitor aria-hidden="true" className="size-4 text-foreground-secondary" />
            <span className="min-w-0">
              OpenTeam desktop
              {desktop.latestVersion && (
                <span className="block truncate text-[11px] text-foreground-secondary">
                  v{desktop.latestVersion}
                </span>
              )}
            </span>
            <span className={action}>{status}</span>
          </button>
        )}
        {downloading && progress !== null && (
          <div
            role="progressbar"
            aria-label="Downloading update"
            aria-valuenow={progress}
            className="mx-2.5 mb-2 h-0.5 overflow-hidden rounded-full bg-blue-500/10"
          >
            <div
              className="h-full origin-left bg-blue-500 motion-safe:transition-transform"
              style={{ transform: `scaleX(${progress / 100})` }}
            />
          </div>
        )}
        {error && (
          <p className="px-2.5 py-1 text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
        {desktop && pluginCount > 0 && <div className="mx-2.5 my-0.5 h-px bg-border" />}
        {pluginCount > 0 && (
          <button
            type="button"
            className={row}
            onClick={() => {
              handoffFocus.current = true;
              onOpenChange(false);
              onOpenPlugins();
            }}
          >
            <Boxes aria-hidden="true" className="size-4 text-foreground-secondary" />
            {plugins}
            <span className={action}>Review</span>
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}
