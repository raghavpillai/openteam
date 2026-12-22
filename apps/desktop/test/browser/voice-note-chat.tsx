// Voice notes sent with their message: the chat composer records from a synthetic microphone,
// stages the recording on disk, and the durable outbox uploads it and submits it as the
// message's voice note. Driven by voice-note-chat-driver.cjs.
import type { AssetRef, BotView, ChannelMessageView, ChannelView } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { appendVoiceTranscript } from "@openteam/contracts/transcription";
import { OpenTeamClientError } from "@openteam/client-core";
import { createRoot } from "react-dom/client";
import { api } from "../../src/renderer/client/openteam-api";
import { ChatPane } from "../../src/renderer/components/openteam/chat-pane";
import { TooltipProvider } from "../../src/renderer/components/ui/tooltip";
import { VOICE_NOTE_BITS_PER_SECOND } from "../../src/renderer/hooks/use-voice-recorder";
import "../../src/renderer/styles.css";

const root = createRoot(document.getElementById("root")!);
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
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
  transcription: "configured",
} as const;
const gate = () => Promise.withResolvers<void>();
const editor = () => document.querySelector<HTMLElement>('[role="textbox"][contenteditable]')!;
export const TRANSCRIPT = "pick up oat milk on the way home";

type Scenario = {
  /** A fixed chat id, so a reloaded page finds the journal of an earlier one. */
  id?: string;
  offline?: boolean;
  legacy?: boolean;
  noSpeech?: boolean;
  draft?: string;
  attachImage?: boolean;
  /** Upload progress to report before the upload waits for release. */
  partialUpload?: number;
  /** The first submission finds the uploaded recording pruned from the server. */
  prunedRecording?: boolean;
};

// A scenario can jump the clock ahead, say to a recording's length limit.
let clockOffset = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

let speech: AudioBuffer | null = null;
let context: AudioContext | null = null;
const microphone = async (): Promise<MediaStream> => {
  context ??= new AudioContext();
  await context.resume();
  const destination = context.createMediaStreamDestination();
  const source = context.createBufferSource();
  if (speech) {
    source.buffer = speech;
    source.loop = true;
  } else {
    // A warbling tone stands in for speech when no recording was supplied.
    const buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++)
      samples[i] = 0.3 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(i / 3000)) * i) / context.sampleRate);
    source.buffer = buffer;
    source.loop = true;
  }
  source.connect(destination);
  source.start();
  const stream = destination.stream;
  for (const track of stream.getAudioTracks())
    track.addEventListener("ended", () => source.stop(), { once: true });
  return stream;
};
Object.defineProperty(navigator, "mediaDevices", {
  configurable: true,
  value: {
    getUserMedia: () => microphone(),
    enumerateDevices: async () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  },
});

let online = true;
Object.defineProperty(navigator, "onLine", { get: () => online });
let scenarioNumber = 0;

const makeImage = async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 400;
  const context2d = canvas.getContext("2d")!;
  context2d.fillStyle = "#3a5bd9";
  context2d.fillRect(0, 0, 640, 400);
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/png"));
  return new File([blob], "receipt.png", { type: "image/png" });
};

const sha256 = async (blob: Blob) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

const fixture = {
  ready: true,
  skipAhead(ms: number) {
    clockOffset += ms;
  },
  async setSpeech(base64: string) {
    context ??= new AudioContext();
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    speech = await context.decodeAudioData(bytes.buffer);
  },
  /** Bytes per second of speech MediaRecorder writes at its default rate and at ours. */
  async measureBitrate(seconds: number) {
    const record = async (options: MediaRecorderOptions) => {
      const stream = await microphone();
      const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus", ...options });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.start(1000);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      recorder.stop();
      await stopped;
      stream.getTracks().forEach((track) => track.stop());
      return new Blob(chunks).size;
    };
    const fallback = await record({});
    const tuned = await record({ audioBitsPerSecond: VOICE_NOTE_BITS_PER_SECOND });
    return { seconds, defaultBytes: fallback, voiceNoteBytes: tuned };
  },
  begin(options: Scenario) {
    const id = options.id ?? `voice-${++scenarioNumber}`;
    const channel = {
      id,
      kind: "bot_dm",
      name: "Studio",
      members: [{ botId: bot.id, ordinal: 0 }],
      unreadCount: 0,
      createdAt: new Date().toISOString(),
    } as ChannelView;
    const delivered: ChannelMessageView[] = [];
    const upload = gate();
    const send = gate();
    const state = {
      uploads: [] as Array<{ fileName: string; mimeType: string; bytes: number; voiceNote: boolean; hash: string }>,
      sends: [] as Array<{
        content: string;
        attachments: AssetRef[];
        voiceNote?: AssetRef;
        richText?: string;
      }>,
      transcriptions: 0,
      noSpeech: Boolean(options.noSpeech),
      prunedRecording: Boolean(options.prunedRecording),
    };
    online = !options.offline;
    const capabilities = options.legacy
      ? { uploads: CLIENT_CAPABILITIES.uploads }
      : CLIENT_CAPABILITIES;

    const draw = () =>
      root.render(
        <TooltipProvider>
          <main data-voice-scenario={id} style={{ width: "100vw", height: "100vh" }}>
            <ChatPane
              key={id}
              channel={channel}
              selectedBot={bot}
              botById={botById}
              agentNameById={emptyMap}
              itemsByRun={emptyMap}
              capabilities={capabilities}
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
      transcribeAudio: async () => {
        state.transcriptions++;
        return { text: TRANSCRIPT };
      },
      uploadAssetWithProgress: async (
        blob: Blob,
        fileName: string,
        mimeType: string,
        options: { onProgress?: (sent: number, total: number) => void; voiceNote?: boolean } = {}
      ): Promise<AssetRef> => {
        if (!online) throw new OpenTeamClientError("OpenTeam server is unreachable", "offline");
        const hash = await sha256(blob);
        state.uploads.push({ fileName, mimeType, bytes: blob.size, voiceNote: options.voiceNote === true, hash });
        if (options.voiceNote) {
          options.onProgress?.(Math.floor(blob.size * (fixture.partialUpload ?? 0)), blob.size);
          await upload.promise;
        }
        options.onProgress?.(blob.size, blob.size);
        return {
          assetId: hash,
          fileName,
          mimeType,
          byteSize: blob.size,
          kind: mimeType.startsWith("image/") ? "image" : "audio",
          ...(mimeType.startsWith("image/") ? { width: 640, height: 400 } : {}),
        };
      },
      sendMessage: async (
        _target: string,
        content: string,
        attachments: AssetRef[],
        _reply: string | undefined,
        opts: { clientId: string; richText?: string; voiceNote?: AssetRef }
      ) => {
        if (!online) throw new OpenTeamClientError("OpenTeam server is unreachable", "offline");
        state.sends.push({
          content,
          attachments,
          ...(opts.voiceNote ? { voiceNote: opts.voiceNote } : {}),
          ...(opts.richText ? { richText: opts.richText } : {}),
        });
        if (opts.voiceNote) await send.promise;
        if (opts.voiceNote && state.prunedRecording) {
          state.prunedRecording = false;
          throw new OpenTeamClientError("Attachment is missing", "asset_not_found", 404);
        }
        if (opts.voiceNote && state.noSpeech) {
          throw new OpenTeamClientError("No speech was detected. Try recording again.", "no_speech", 422);
        }
        const message: ChannelMessageView = {
          id: `${id}-accepted-${state.sends.length}`,
          channelId: id,
          clientId: opts.clientId,
          sequence: String(delivered.length + 1),
          sender: "user",
          senderBotId: null,
          sourceRunId: null,
          content: opts.voiceNote ? appendVoiceTranscript(content, TRANSCRIPT) : content,
          metadata: { type: "text", ...(attachments.length ? { attachments } : {}) },
          createdAt: new Date().toISOString(),
        };
        delivered.push(message);
        draw();
        return { message };
      },
    });
    window.fetch = async () => new Response(null, { status: 404 });
    draw();
    return Object.assign(fixture, {
      scenarioId: id,
      state,
      partialUpload: options.partialUpload,
      async prepareDraft() {
        const input = editor();
        input.focus();
        if (options.attachImage) {
          const transfer = new DataTransfer();
          transfer.items.add(await makeImage());
          input.dispatchEvent(
            new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer })
          );
        }
        if (options.draft) document.execCommand("insertText", false, options.draft);
      },
      reconnect() {
        online = true;
        window.dispatchEvent(new Event("online"));
      },
      speakAgain() {
        state.noSpeech = false;
      },
      releaseUpload: upload.resolve,
      releaseSend: send.resolve,
      composerText: () => editor()?.textContent ?? "",
    });
  },
  partialUpload: undefined as number | undefined,
};
Object.assign(window, { fixture });
