import type { SystemActivityView } from "@openteam/contracts";
import { useEffect, useState } from "react";
import { api } from "../../../client/openteam-api";
import { isWindowVisible, WINDOW_VISIBILITY_EVENT } from "../../../lib/window-visibility";
import { SettingsRow, SkeletonText } from "./ui";

const percentage = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "—"
    : `${Math.round(Math.max(0, Math.min(100, value)))}%`;

export function ServerActivity() {
  const [activity, setActivity] = useState<SystemActivityView | null>(null);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(isWindowVisible);
  useEffect(() => {
    const update = () => setVisible(isWindowVisible());
    window.addEventListener(WINDOW_VISIBILITY_EVENT, update);
    update();
    return () => window.removeEventListener(WINDOW_VISIBILITY_EVENT, update);
  }, []);
  useEffect(() => {
    if (!visible) return;
    setActivity(null);
    setFailed(false);
    let disposed = false;
    let pending = false;
    let controller: AbortController | undefined;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 4_500);
      try {
        const next = await api.systemActivity(controller.signal);
        if (!disposed) {
          setActivity(next);
          setFailed(false);
        }
      } catch {
        if (!disposed) {
          setActivity(null);
          setFailed(true);
        }
      } finally {
        window.clearTimeout(timeout);
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [visible]);

  const loading = visible && !failed && !activity;
  return (
    <SettingsRow
      title="Server activity"
      description={
        loading ? (
          <SkeletonText width={140} />
        ) : !visible ? (
          "Paused"
        ) : failed || !activity ? (
          "Unavailable"
        ) : (
          <span className="tabular-nums">
            CPU {percentage(activity.cpuPercent)} · RAM {percentage(activity.memoryPercent)} · Disk{" "}
            {percentage(activity.diskPercent)}
          </span>
        )
      }
    />
  );
}
