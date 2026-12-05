import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { ChatPane } from "../../src/renderer/components/openteam/chat-pane";
import { TooltipProvider } from "../../src/renderer/components/ui/tooltip";
import { api } from "../../src/renderer/client/openteam-api";
import { mobileFixture } from "../../../ios/scripts/fixtures/snapshot";
import "../../src/renderer/styles.css";

const params = new URLSearchParams(location.search);
const arm = params.get("arm") ?? "original";
const imageCount = params.has("single") ? 1 : 3;
const errors: string[] = [];
window.addEventListener("error", (e) => errors.push(e.message));
window.addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
const requests: Array<{ url: string; bytes: number; payload: string }> = [];
const urls = new Map<string, number>();
let created = 0,
  revoked = 0;
const createUrl = URL.createObjectURL.bind(URL);
const revokeUrl = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (blob) => {
  const url = createUrl(blob);
  urls.set(url, blob.size);
  created++;
  return url;
};
URL.revokeObjectURL = (url) => {
  urls.delete(url);
  revoked++;
  revokeUrl(url);
};
const fetchOriginal = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.href);
  if (!url.pathname.startsWith("/api/")) return fetchOriginal(input, init);
  const match = url.pathname.match(/\/assets\/([0-9a-f]{64})/);
  if (!match) throw Error("Unexpected fixture API call " + url.pathname);
  const payload = url.pathname.endsWith("/preview") ? "thumbnail" : "original";
  const response = await fetchOriginal(input, init);
  if (response.ok)
    requests.push({
      url: url.pathname + url.search,
      bytes: Number(response.headers.get("content-length")),
      payload,
    });
  return response;
};
Object.assign(api, {
  pluginComposer: async () => ({ items: [] }),
  messageDeliveryStatus: async () => ({ status: "not_found", acceptedAtMs: null, message: null }),
});
const empty = new Map();
const botById = new Map(mobileFixture.bots.map((bot) => [bot.id, bot]));
const channels = mobileFixture.bots.slice(0, 3).map((bot, pane) => ({
  ...mobileFixture.channels[0]!,
  id: `memory-${pane}`,
  name: bot.name,
  members: [{ botId: bot.id, ordinal: 0 }],
}));
const messages = channels.map((channel, pane) =>
  Array.from({ length: 100 }, (_, index) => ({
    ...mobileFixture.channelMessages[0]!,
    id: `memory-${pane}-${index}`,
    channelId: channel.id,
    sequence: String(index + 1),
    sender: "user" as const,
    sourceRunId: null,
    senderBotId: null,
    createdAt: new Date(1700000000000 + index * 60_000).toISOString(),
    content:
      `Message ${index}. **Useful content** and a [reference](https://example.com). ` +
      "A retained transcript paragraph. ".repeat(8),
    metadata:
      index === 99
        ? {
            attachments: Array.from({ length: imageCount }, (_, photo) => ({
              assetId: (pane * 3 + photo + 1).toString(16).padStart(64, "0"),
              fileName: `photo-${pane}-${photo}.jpg`,
              mimeType: "image/jpeg",
              byteSize: 1,
              kind: "image",
              width: 4032,
              height: 3024,
            })),
          }
        : {},
  }))
);
let select: (index: number) => void;
let drop: () => void;
function App() {
  const [active, setActive] = useState(0);
  const [visited, setVisited] = useState([0]);
  const [keepHidden, setKeepHidden] = useState(true);
  select = (index) =>
    flushSync(() => {
      setVisited((previous) => [...new Set([...previous, index])]);
      setActive(index);
    });
  drop = () => flushSync(() => setKeepHidden(false));
  return (
    <TooltipProvider>
      {visited
        .filter((index) => keepHidden || index === active)
        .map((index) => (
          <main
            key={index}
            data-pane={index}
            style={{ position: "absolute", inset: 0, display: index === active ? "block" : "none" }}
          >
            <ChatPane
              channel={channels[index]!}
              active={index === active}
              selectedBot={mobileFixture.bots[index]}
              botById={botById}
              agentNameById={empty}
              itemsByRun={empty}
              capabilities={CLIENT_CAPABILITIES}
              messages={messages[index]!}
              runs={[]}
              subagents={[]}
              runtime={mobileFixture.runtime}
              mutate={async (operation) => operation()}
              focusMessage={null}
            />
          </main>
        ))}
    </TooltipProvider>
  );
}
const root = createRoot(document.getElementById("root")!);
const probe = () => ({
  arm,
  imageCount,
  errors,
  requests: requests.length,
  originalRequests: requests.filter((request) => request.payload === "original").length,
  thumbnailRequests: requests.filter((request) => request.payload === "thumbnail").length,
  viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
  // Historical field name: fixture response-body bytes, not production network
  // transfer. HTTP cache hits can still produce a response/blob of this size.
  downloadedBytes: requests.reduce((sum, request) => sum + request.bytes, 0),
  liveBlobBytes: [...urls.values()].reduce((sum, bytes) => sum + bytes, 0),
  liveBlobs: urls.size,
  created,
  revoked,
  elements: document.querySelectorAll("*").length,
  panes: [...document.querySelectorAll<HTMLElement>("[data-pane]")].map((pane) => ({
    index: Number(pane.dataset.pane),
    active: pane.style.display !== "none",
    elements: pane.querySelectorAll("*").length,
    rows: pane.querySelectorAll("[data-virtual-timeline-index]").length,
    draft: pane.querySelector('[contenteditable="true"][role="textbox"]')?.textContent,
    scrollTop: pane.querySelector(".conversation-scroll")?.scrollTop,
    images: [...pane.querySelectorAll("img")].map((image) => ({
      source: image.getAttribute("src"),
      width: image.naturalWidth,
      height: image.naturalHeight,
      displayedWidth: image.getBoundingClientRect().width,
      displayedHeight: image.getBoundingClientRect().height,
    })),
  })),
});
Object.assign(window, {
  memoryProbe: probe,
  mountMemoryChats: () => flushSync(() => root.render(<App />)),
  selectMemoryChat: (index: number) => select(index),
  dropHiddenMemoryChats: () => drop(),
  unmountMemoryChats: () => flushSync(() => root.render(null)),
});
