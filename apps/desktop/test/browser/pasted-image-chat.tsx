import type { AssetRef, BotView, ChannelMessageView, ChannelView } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { createRoot } from "react-dom/client";
import { api } from "../../src/renderer/client/openteam-api";
import { ChatPane } from "../../src/renderer/components/openteam/chat-pane";
import { setResumableUploads } from "../../src/renderer/lib/asset-upload";
import { TooltipProvider } from "../../src/renderer/components/ui/tooltip";
import "../../src/renderer/styles.css";

const root = createRoot(document.getElementById("root")!);
document.documentElement.dataset.theme = "dark";
const bot = {
  id: "fixture-bot",
  conversationId: "fixture-conversation",
  name: "Studio",
  status: "active",
  onboardingStatus: "completed",
  color: "pink",
  icon: "chip",
} as BotView;
const botById = new Map([[bot.id, bot]]);
const emptyMap = new Map();
const runtime = {
  server: "ready",
  database: "ready",
  queue: "ready",
  computer: "ready",
  inference: "ready",
} as const;
const gate = () => Promise.withResolvers<void>();
const editor = (thread?: boolean) =>
  document.querySelector<HTMLElement>(
    `${thread ? "[data-thread-tray] " : ""}[role="textbox"][contenteditable]`
  )!;

type Scenario = {
  count: number;
  mime: "image/png" | "image/jpeg" | "image/webp";
  offline?: boolean;
  fallback?: boolean;
  unavailable?: boolean;
  thread?: boolean;
  caption?: string;
  /**
   * Upload for real, in resumable chunks, to the server named by ?server= (the driver's
   * stand-in on a slow link that drops). The image is noise, so it is big enough to take a while.
   */
  flaky?: boolean;
};

/** The app's own uploader, before any scenario replaces it. */
const realUpload = api.uploadAttachment;

const makeFile = async (mime: Scenario["mime"], index: number, sequence: number, noise = false) => {
  const canvas = document.createElement("canvas");
  canvas.width = 920;
  canvas.height = 500;
  const context = canvas.getContext("2d")!;
  const gradient = context.createLinearGradient(0, 0, 920, 500);
  gradient.addColorStop(0, `hsl(${238 + sequence * 8} 55% 42%)`);
  gradient.addColorStop(1, "#007f80");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 920, 500);
  if (noise) {
    // Noise does not compress: about 1.4 MB as a PNG.
    const pixels = context.getImageData(0, 0, 920, 500);
    for (let at = 0; at < pixels.data.length; at += 4) {
      pixels.data[at] = Math.random() * 256;
      pixels.data[at + 1] = Math.random() * 256;
      pixels.data[at + 2] = Math.random() * 256;
    }
    context.putImageData(pixels, 0, 0);
  }
  context.fillStyle = "#fff";
  context.font = "600 68px system-ui";
  context.fillText(`Clipboard sample ${index + 1}`, 55, 245);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Could not encode fixture image"))),
      mime
    );
  });
  return new File([blob], `clipboard-${index + 1}.${mime.split("/")[1]}`, { type: mime });
};

const sha256 = async (blob: Blob) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

let scenarioNumber = 0;
let online = true;
Object.defineProperty(navigator, "onLine", { get: () => online });

const fixture = {
  ready: true,
  begin(options: Scenario) {
    const id = `paste-${++scenarioNumber}`;
    const channel = {
      id,
      kind: "bot_dm",
      name: "Studio",
      members: [{ botId: bot.id, ordinal: 0 }],
      unreadCount: 0,
      createdAt: new Date().toISOString(),
    } as ChannelView;
    const delivered: ChannelMessageView[] = [];
    if (options.thread) {
      const threadRoot: ChannelMessageView = {
        id: `${id}-root`,
        channelId: id,
        sequence: "1",
        sender: "agent",
        senderBotId: bot.id,
        sourceRunId: null,
        content: "Share the image in this thread.",
        metadata: {},
        createdAt: new Date().toISOString(),
      };
      delivered.push(threadRoot, {
        ...threadRoot,
        id: `${id}-reply`,
        sequence: "2",
        content: "Ready for the image.",
        metadata: { replyTo: threadRoot.id, branched: true },
      });
    }
    const upload = gate();
    const fetchImage = gate();
    const originals = new Map<string, Blob>();
    const expectedHashes: string[] = [];
    const state = { uploads: 0, sends: 0, derivative: 0, original: 0, accepted: [] as string[] };
    online = !options.offline;
    // What the file's chip in the composer showed, in order: "none", "uploading 37", "retrying"…
    const chip: string[] = [];
    const watchChip = new MutationObserver(() => {
      const mark = document.querySelector<HTMLElement>("[data-prompt-surface] [data-attachment-upload]");
      const shown = !mark
        ? "none"
        : mark.dataset.attachmentUpload === "uploading"
          ? `uploading ${mark.getAttribute("aria-valuenow")}`
          : mark.dataset.attachmentUpload!;
      if (chip.at(-1) !== shown) chip.push(shown);
    });
    if (options.flaky) {
      setResumableUploads(true);
      watchChip.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-attachment-upload", "aria-valuenow"],
      });
    }

    const draw = () =>
      root.render(
        <TooltipProvider>
          <main data-paste-scenario={id} style={{ width: "100vw", height: "100vh" }}>
            <ChatPane
              key={id}
              channel={channel}
              selectedBot={bot}
              botById={botById}
              agentNameById={emptyMap}
              itemsByRun={emptyMap}
              capabilities={CLIENT_CAPABILITIES}
              messages={[...delivered]}
              runs={[]}
              subagents={[]}
              runtime={runtime}
              mutate={(operation) => operation()}
              focusMessage={null}
            />
          </main>
        </TooltipProvider>
      );
    Object.assign(api, {
      pluginComposer: async () => ({ items: [] }),
      messageDeliveryStatus: async () => ({ status: "not_found" }),
      uploadAttachment: async (...input: Parameters<typeof realUpload>): Promise<AssetRef> => {
        const [blob, fileName, mimeType] = input;
        state.uploads++;
        if (options.flaky) return realUpload(...input);
        const assetId = await sha256(blob);
        if (!expectedHashes.includes(assetId))
          throw new Error("The staged bytes did not match the pasted image");
        await upload.promise;
        originals.set(assetId, blob);
        return {
          assetId,
          fileName,
          mimeType,
          kind: "image",
          byteSize: blob.size,
          width: 920,
          height: 500,
        };
      },
      sendMessage: async (
        _target: string,
        content: string,
        attachments: AssetRef[],
        reply: string | undefined,
        opts: { clientId: string; isFork?: boolean }
      ) => {
        state.sends++;
        state.accepted = attachments.map(({ assetId }) => assetId);
        const message: ChannelMessageView = {
          id: `${id}-accepted`,
          channelId: id,
          clientId: opts.clientId,
          sequence: String(delivered.length + 1),
          sender: "user",
          senderBotId: null,
          sourceRunId: null,
          content,
          metadata: {
            attachments,
            ...(reply ? { replyTo: reply } : {}),
            ...(opts.isFork ? { branched: true } : {}),
          },
          createdAt: new Date().toISOString(),
        };
        delivered.push(message);
        draw();
        return { message };
      },
    });
    window.fetch = async (input) => {
      const url = new URL(String(input), location.href);
      const asset = /^\/api\/v0\/assets\/([a-f0-9]{64})(\/preview)?$/.exec(url.pathname);
      if (!asset) return new Response(null, { status: 404 });
      if (asset[2]) state.derivative++;
      else state.original++;
      await fetchImage.promise;
      const bytes = originals.get(asset[1]!);
      if (!bytes || options.unavailable || (asset[2] && options.fallback))
        return new Response(null, { status: 404 });
      return new Response(bytes, { headers: { "content-type": bytes.type } });
    };
    draw();
    return Object.assign(fixture, {
      scenarioId: id,
      state,
      chip,
      expectedHashes,
      async paste() {
        const files = await Promise.all(
          Array.from({ length: options.count }, (_, index) =>
            makeFile(options.mime, index, scenarioNumber, options.flaky)
          )
        );
        expectedHashes.push(...(await Promise.all(files.map(sha256))));
        // The transcript's copy is fetched from this page, not from the stand-in server.
        if (options.flaky) files.forEach((file, index) => originals.set(expectedHashes[index]!, file));
        const transfer = new DataTransfer();
        for (const file of files) transfer.items.add(file);
        const input = editor(options.thread);
        input.focus();
        input.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer })
        );
        if (options.caption) document.execCommand("insertText", false, options.caption);
      },
      send() {
        editor(options.thread).dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            bubbles: true,
            cancelable: true,
          })
        );
      },
      reconnect() {
        online = true;
        window.dispatchEvent(new Event("online"));
      },
      releaseUpload: upload.resolve,
      releaseImage: fetchImage.resolve,
      ordered: () => state.accepted.join() === expectedHashes.join(),
    });
  },
};
Object.assign(window, { fixture });
