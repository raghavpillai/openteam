import { openTeamCompatibility } from "@openteam/contracts/version-compatibility";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useServerUpdateStatus } from "../../hooks/use-server-update-status";
import { OPENTEAM_DEEP_LINK_EVENT } from "../../lib/app-deep-links";
import { desktopUpdateProgress, requestDesktopUpdateRestart } from "../../lib/desktop-update";
import { type VersionNoticeAction, versionNotice } from "../../lib/version-notice";
import { NoticeProgress, showNotice } from "../ui/notice";

const VERSION_MISMATCH_TOAST_ID = "openteam-version-mismatch";

const openUpdateSettings = (anchor: "update-status" | "server-update") =>
  window.dispatchEvent(
    new CustomEvent(OPENTEAM_DEEP_LINK_EVENT, {
      detail: { url: `openteam://app/v1/settings?id=${anchor}` },
    })
  );

/** Follows the download itself, so progress doesn't re-send the whole toast on every tick. */
function DownloadProgress({ initial }: { initial: number | null }) {
  const [value, setValue] = useState(initial);
  useEffect(
    () =>
      window.openteam?.updates.onClientProgress((next) => {
        if (next.status === "downloading") setValue(desktopUpdateProgress(next));
      }),
    []
  );
  return <NoticeProgress label="Downloading update" value={value} />;
}

/** Says when this app and its server are too far apart to work together, and fixes it. */
export function VersionMismatchBanner() {
  const clientVersion = window.openteam?.versions.app ?? "0.0.0";
  const { status, loading, refresh, updateServer } = useServerUpdateStatus(clientVersion);
  const [desktop, setDesktop] = useState<OpenTeamUpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [openedInBrowser, setOpenedInBrowser] = useState(false);
  const acting = useRef(false);
  // The mismatch on screen, and the one the user closed. A closed notice stays closed until the
  // versions change; status refreshes and update progress don't bring it back.
  const shown = useRef<string | null>(null);
  const dismissed = useRef<string | null>(null);

  // Toasts outlive their React owner unless explicitly dismissed on sign-out.
  useEffect(
    () => () => {
      shown.current = null;
      toast.dismiss(VERSION_MISMATCH_TOAST_ID);
    },
    []
  );

  useEffect(() => {
    let active = true;
    let receivedProgress = false;
    const unsubscribe = window.openteam?.updates.onClientProgress((next) => {
      receivedProgress = true;
      if (active) setDesktop(next);
    });
    void window.openteam?.updates
      .status()
      .then((next) => {
        if (active && !receivedProgress) setDesktop(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const reset = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(reset);
  }, [copied]);

  const compatibility =
    status && !loading
      ? openTeamCompatibility(clientVersion, status.currentVersion, status.apiProtocolVersion, {
          minimumClientVersion: status.minimumClientVersion,
          maximumClientVersionExclusive: status.maximumClientVersionExclusive,
          recommendedClientVersion: status.recommendedClientVersion,
        })
      : null;

  const updateDesktop = async () => {
    if (!window.openteam) throw new Error("Desktop updates are unavailable");
    let update = desktop ?? (await window.openteam.updates.status());
    if (update.status !== "available") {
      update = await window.openteam.updates.check();
      setDesktop(update);
    }
    if (update.status === "downloaded") return requestDesktopUpdateRestart(update);
    if (update.status === "downloading" || update.status === "installing") return;
    if (update.status !== "available") {
      throw new Error(update.message || "No compatible desktop release is currently published");
    }
    await window.openteam.updates.openDownload();
    // An app that updates itself has moved on to downloading by now. Otherwise a page was opened.
    const next = await window.openteam.updates.status();
    setDesktop(next);
    setOpenedInBrowser(next.status === "available");
  };

  const run = async (kind: VersionNoticeAction) => {
    // The download call can still be settling when the update is ready to install.
    if (kind === "restart") {
      if (desktop) requestDesktopUpdateRestart(desktop);
      return;
    }
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    try {
      if (kind === "update-desktop") {
        await updateDesktop();
      } else if (kind === "update-server") {
        await updateServer(clientVersion);
        await refresh();
      } else {
        await navigator.clipboard.writeText(`openteam update --version ${clientVersion}`);
        setCopied(true);
      }
      setFailure(null);
    } catch (error) {
      setFailure(clientErrorMessage(error, "Try again from Update settings."));
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };
  const latest = useRef({ run, progress: null as number | null });
  latest.current = { run, progress: desktop ? desktopUpdateProgress(desktop) : null };

  const notice = versionNotice({
    clientVersion,
    compatibility,
    desktop,
    failure,
    openedInBrowser,
    server: status,
  });
  const mismatch = notice
    ? [compatibility, clientVersion, status?.currentVersion].join(" ")
    : null;
  const stage = notice?.stage;
  const title = notice?.title;
  const description = notice?.description;
  const kind = notice?.action?.kind;
  const label = copied && kind === "copy-command" ? "Copied" : notice?.action?.label;
  const busyLabel = busy && kind !== "restart" ? notice?.action?.busyLabel : undefined;
  const settingsAnchor =
    stage === "server-updating" || compatibility === "server-update-required"
      ? "server-update"
      : "update-status";

  // Another mismatch starts fresh.
  useEffect(() => {
    setFailure(null);
    setOpenedInBrowser(false);
  }, [mismatch]);

  // Every dependency is a string, so a status refresh that changes nothing leaves the toast alone.
  useEffect(() => {
    if (loading) return;
    if (!mismatch || !stage || !title || !description) {
      shown.current = null;
      dismissed.current = null;
      toast.dismiss(VERSION_MISMATCH_TOAST_ID);
      return;
    }
    if (dismissed.current === mismatch) return;
    shown.current = mismatch;
    showNotice(
      VERSION_MISMATCH_TOAST_ID,
      {
        stage,
        title,
        description,
        progress:
          stage === "downloading" ? (
            <DownloadProgress initial={latest.current.progress} />
          ) : stage === "server-updating" ? (
            <NoticeProgress label="Updating server" value={null} />
          ) : undefined,
        secondary:
          stage === "downloading" || stage === "restarting"
            ? undefined
            : {
                label: stage === "server-updating" ? "View progress" : "Details",
                onClick: () => openUpdateSettings(settingsAnchor),
              },
        action:
          kind && label
            ? { label, busyLabel, onClick: () => void latest.current.run(kind) }
            : undefined,
      },
      () => {
        if (shown.current === mismatch) dismissed.current = mismatch;
      }
    );
  }, [busyLabel, description, kind, label, loading, mismatch, settingsAnchor, stage, title]);

  return null;
}
