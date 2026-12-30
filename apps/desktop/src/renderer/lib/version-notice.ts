import type { openTeamCompatibility } from "@openteam/contracts/version-compatibility";

type Compatibility = ReturnType<typeof openTeamCompatibility>;

export type VersionNoticeAction = "update-desktop" | "restart" | "update-server" | "copy-command";

export type VersionNotice = {
  stage: "outdated" | "failed" | "downloading" | "ready" | "restarting" | "server-updating";
  title: string;
  description: string;
  action: { kind: VersionNoticeAction; label: string; busyLabel: string } | null;
};

/** What to say when this app and its server can't work together, or null when they can. */
export function versionNotice({
  clientVersion,
  compatibility,
  desktop,
  failure,
  openedInBrowser,
  server,
}: {
  clientVersion: string;
  compatibility: Compatibility | null;
  desktop: Pick<OpenTeamUpdateStatus, "status" | "latestVersion"> | null;
  /** Why the last attempt from the notice didn't start. */
  failure: string | null;
  /** The app can't install its own updates here, so the download page was opened instead. */
  openedInBrowser: boolean;
  server: Pick<
    OpenTeamServerUpdateStatus,
    "status" | "currentVersion" | "updaterAvailable" | "safeToCloseDesktop"
  > | null;
}): VersionNotice | null {
  // An unknown version can't establish a mismatch. Update settings explain it instead.
  if (
    !server ||
    (compatibility !== "client-update-required" && compatibility !== "server-update-required")
  )
    return null;

  if (server.status === "updating")
    return {
      stage: "server-updating",
      title: "Updating your server",
      description: server.safeToCloseDesktop
        ? "This keeps going if you close the app."
        : "This can take a few minutes.",
      action: null,
    };

  const versionsDiffer = server.currentVersion !== null && server.currentVersion !== clientVersion;
  if (compatibility === "server-update-required") {
    const versions = versionsDiffer
      ? `Your server is on ${server.currentVersion}, but this app is on ${clientVersion}.`
      : "Your server is too old for this app.";
    const action = server.updaterAvailable
      ? ({ kind: "update-server", label: "Update server", busyLabel: "Starting…" } as const)
      : ({ kind: "copy-command", label: "Copy command", busyLabel: "Copying…" } as const);
    if (failure)
      return {
        stage: "failed",
        title: "Couldn’t update your server",
        description: failure,
        action: { ...action, label: server.updaterAvailable ? "Try again" : action.label },
      };
    return {
      stage: "outdated",
      title: "Update your server",
      description: server.updaterAvailable
        ? versions
        : `${versions} Run the update command on it.`,
      action,
    };
  }

  switch (desktop?.status) {
    case "downloading":
    case "backing-up":
      return {
        stage: "downloading",
        title: "Downloading update",
        description: "You can keep working.",
        action: null,
      };
    case "downloaded":
      return {
        stage: "ready",
        title: "Restart to finish updating",
        description: `OpenTeam${desktop.latestVersion ? ` ${desktop.latestVersion}` : ""} is downloaded and ready.`,
        action: { kind: "restart", label: "Restart", busyLabel: "Restarting…" },
      };
    case "installing":
      return {
        stage: "restarting",
        title: "Restarting OpenTeam",
        description: "Finishing your update.",
        action: null,
      };
  }
  if (failure)
    return {
      stage: "failed",
      title: "Couldn’t update OpenTeam",
      description: failure,
      action: { kind: "update-desktop", label: "Try again", busyLabel: "Checking…" },
    };
  return {
    stage: "outdated",
    title: "Update OpenTeam",
    description: openedInBrowser
      ? "The download opened in your browser. Install it, then reopen OpenTeam."
      : versionsDiffer
        ? `This app is on ${clientVersion}, but your server is on ${server.currentVersion}.`
        : "This app is too old for your server.",
    action: { kind: "update-desktop", label: "Update", busyLabel: "Checking…" },
  };
}
