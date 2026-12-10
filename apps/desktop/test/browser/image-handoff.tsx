import { createRoot } from "react-dom/client";
import { MessageImageGallery } from "../../src/renderer/components/openteam/image-attachment";
import "../../src/renderer/styles.css";

const root = createRoot(document.getElementById("root")!);
const png = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2V0AAAAASUVORK5CYII="
);
const image = () => document.querySelector<HTMLImageElement>("[data-image-tile] img");
const unavailable = () => document.querySelector('[aria-label="Image unavailable: Pasted image"]');
const waitFor = async (condition: () => unknown, message: string) => {
  for (let frame = 0; frame < 120; frame++) {
    if (condition()) return;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(message);
};

const render = (url: string, key: string) => {
  root.render(
    <MessageImageGallery
      key={key}
      images={[
        {
          url,
          width: 320,
          height: 180,
          fileName: "image.png",
          alt: "Pasted image",
          mimeType: "image/png",
        },
      ]}
    />
  );
};

const checkHandoff = async (stage: "saved" | "missing", assetId: string) => {
  let requestStarted = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  window.fetch = async () => {
    requestStarted = true;
    await pending;
    return new Response(png, { headers: { "content-type": "image/png" } });
  };
  const stagedUrl = `openteam-staged://file/${stage}`;
  let stagedLoaded = false;
  const onLoad = (event: Event) => {
    if (event.target instanceof HTMLImageElement && event.target.currentSrc === stagedUrl) {
      // Let React commit the load event and Chromium paint the staged image.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          stagedLoaded = true;
        })
      );
    }
  };
  document.addEventListener("load", onLoad, true);
  try {
    render(stagedUrl, stage);
    await waitFor(
      stage === "saved" ? () => stagedLoaded : unavailable,
      "Staged image did not settle"
    );
  } finally {
    document.removeEventListener("load", onLoad, true);
  }
  render(`/api/v0/assets/${assetId}`, stage);
  await waitFor(() => requestStarted, "Uploaded image was never requested");
  try {
    if (
      stage === "saved" &&
      (image()?.getAttribute("src") !== stagedUrl || !image()?.naturalWidth)
    ) {
      throw new Error("The staged image vanished before the uploaded image was ready");
    }
  } finally {
    release();
  }
  await waitFor(
    () => image()?.currentSrc.startsWith("blob:") && image()?.naturalWidth,
    "The uploaded image did not replace the staged image"
  );
};

try {
  await checkHandoff("saved", "a".repeat(64));
  await checkHandoff("missing", "b".repeat(64));
  console.log(
    "FIXTURE_RESULT " +
      JSON.stringify({
        reports: ["loaded and missing staged images hand off to the uploaded preview"],
      })
  );
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error) }));
}
