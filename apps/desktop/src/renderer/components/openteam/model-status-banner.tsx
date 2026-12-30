import type { ClientSnapshot } from "@openteam/contracts";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { api } from "../../client/openteam-api";
import { requestRuntimeRefresh } from "../../lib/runtime-refresh";
import { showNotice } from "../ui/notice";

const MODEL_STATUS_TOAST_ID = "openteam-model-status";
// Wait for the server's two-second runtime cache to expire.
const CONFIRM_UNAVAILABLE_DELAY_MS = 3_000;
const CONFIRM_REQUEST_TIMEOUT_MS = 5_000;

type Problem = Exclude<ClientSnapshot["runtime"]["inference"], "ready">;

const NOTICES: Record<Problem, { title: string; description: string; action: string }> = {
  missing: {
    title: "No model connected",
    description: "Your bots can't reply until you connect a model.",
    action: "Connect a model",
  },
  invalid: {
    title: "Your model stopped working",
    description: "Your bots can't reply until you connect it again.",
    action: "Connect a model",
  },
  unavailable: {
    title: "Model service unavailable",
    description: "Your server can't reach its model service right now.",
    action: "Open settings",
  },
};

/** Explains why bots are silent while the server has no working model. */
export function ModelStatusBanner({
  inference,
  onOpenSettings,
}: {
  inference: ClientSnapshot["runtime"]["inference"];
  onOpenSettings: () => void;
}) {
  const openSettings = useRef(onOpenSettings);
  openSettings.current = onOpenSettings;

  // Toasts outlive their React owner unless explicitly dismissed on sign-out.
  useEffect(
    () => () => {
      toast.dismiss(MODEL_STATUS_TOAST_ID);
    },
    []
  );

  useEffect(() => {
    if (inference === "ready") {
      toast.dismiss(MODEL_STATUS_TOAST_ID);
      return;
    }
    const present = () => {
      const notice = NOTICES[inference];
      showNotice(MODEL_STATUS_TOAST_ID, {
        stage: inference,
        title: notice.title,
        description: notice.description,
        action: { label: notice.action, onClick: () => openSettings.current() },
      });
    };
    if (inference !== "unavailable") {
      present();
      return;
    }

    toast.dismiss(MODEL_STATUS_TOAST_ID);
    const controller = new AbortController();
    const confirmUnavailable = async () => {
      try {
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(CONFIRM_REQUEST_TIMEOUT_MS),
        ]);
        const view = await api.runtime(signal);
        if (controller.signal.aborted) return;
        if (view.runtime.inference === "unavailable") present();
        else requestRuntimeRefresh();
      } catch {
        if (!controller.signal.aborted) {
          retry = setTimeout(confirmUnavailable, CONFIRM_UNAVAILABLE_DELAY_MS);
        }
      }
    };
    let retry = setTimeout(confirmUnavailable, CONFIRM_UNAVAILABLE_DELAY_MS);
    return () => {
      clearTimeout(retry);
      controller.abort();
    };
  }, [inference]);

  return null;
}
