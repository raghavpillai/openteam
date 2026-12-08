import type { ClientSnapshot } from "@openteam/contracts";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { api } from "../../src/renderer/client/openteam-api";
import { ModelStatusBanner } from "../../src/renderer/components/openteam/model-status-banner";
import { RUNTIME_REFRESH_EVENT } from "../../src/renderer/lib/runtime-refresh";

type Inference = ClientSnapshot["runtime"]["inference"];
const root = createRoot(document.getElementById("root")!);
let requests = 0;
let refreshes = 0;
let reply: Inference = "ready";
let failNextRequest = false;

api.runtime = async () => {
  requests++;
  if (failNextRequest) {
    failNextRequest = false;
    throw new Error("Injected transport failure");
  }
  return {
    runtime: {
      server: "ready",
      database: "ready",
      queue: "ready",
      computer: "ready",
      inference: reply,
      transcription: "missing",
    },
  };
};
window.addEventListener(RUNTIME_REFRESH_EVENT, () => refreshes++);

const render = (inference: Inference) =>
  flushSync(() =>
    root.render(
      <>
        <Toaster />
        <ModelStatusBanner inference={inference} onOpenSettings={() => {}} />
      </>
    )
  );
const warningVisible = () => document.body.textContent?.includes("Model service unavailable");
const until = async (condition: () => unknown, message: string) => {
  const deadline = performance.now() + 8_000;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

try {
  failNextRequest = true;
  render("unavailable");
  if (warningVisible()) throw new Error("Warning appeared before confirmation");
  await until(() => refreshes === 1, "A healthy retry did not request a runtime refresh");
  if (warningVisible() || requests !== 2)
    throw new Error("A healthy retry should suppress the warning");

  render("ready");
  reply = "unavailable";
  render("unavailable");
  await until(warningVisible, "Warning did not appear after a second unavailable response");
  render("ready");
  await until(() => !warningVisible(), "Recovery did not dismiss the warning");
  console.log(
    "FIXTURE_RESULT " +
      JSON.stringify({
        reports: [
          "suppressed transient failure",
          "showed confirmed failure",
          "dismissed warning on recovery",
        ],
      })
  );
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error) }));
}
