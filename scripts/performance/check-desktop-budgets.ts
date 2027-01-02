import { expectedReleaseArtifactKinds } from "./desktop-build-measurement-utils";

const measure = Bun.spawn([process.execPath, "scripts/performance/measure-desktop-build.ts"], {
  cwd: new URL("../..", import.meta.url).pathname,
  stdout: "pipe",
  stderr: "inherit",
});
const output = await new Response(measure.stdout).text();
if ((await measure.exited) !== 0) throw new Error("Desktop measurement failed");

const result = JSON.parse(output) as {
  electron: {
    files: Array<{ path: string; bytes: number; gzipBytes: number }>;
    bytes: number;
    gzipBytes: number;
  };
  renderer: {
    workspaceStartup: { bytes: number } | null;
    bytes: number;
    gzipBytes: number;
    buildMetadata: { bytes: number };
    byExtension: { css: { bytes: number } };
    lazyClosures: Record<
      string,
      {
        bytes: number;
        isDynamicEntry: boolean;
        nonDynamicSources: string[];
      } | null
    > | null;
    lazyBoundaryAudit: {
      coveredSources: string[];
      dynamicSources: string[];
      nestedDynamicGroups: Record<
        "mermaidDiagrams" | "shikiLanguages",
        {
          bytes: number;
          entries: number;
          largest: { bytes: number; source: string } | null;
          missingEntries: string[];
          startupEntries: string[];
        } | null
      >;
      shikiLanguageEntries: number;
      shikiThemeEntries: number;
      uncoveredDynamicSources: string[];
    } | null;
    violations: {
      sourceMaps: string[];
      wasm: string[];
    };
    startup: { bytes: number; files: Array<{ path: string; bytes: number }> };
  };
  package: {
    platform: NodeJS.Platform;
    arch: string;
    releaseArtifacts: Array<{
      bytes: number;
      kind: "appImage" | "asar" | "dmg" | "nsis" | "zip";
      mtimeMs: number;
      path: string;
    }>;
    asarCandidates: string[];
    newestBuildMtimeMs: number;
    asarBytes: number | null;
    asarMtimeMs: number | null;
    zipBytes: number | null;
    zipMtimeMs: number | null;
    dmgBytes: number | null;
    dmgMtimeMs: number | null;
    zipAsarVerification: {
      embeddedPath: string | null;
      verified: boolean;
      error: string | null;
    } | null;
    asar: {
      headerBytes: number;
      files: number;
      buildComparison: {
        expected: number;
        matched: number;
        missing: string[];
        changed: string[];
        unexpected: string[];
      };
      violations: Record<string, string[]>;
    } | null;
  };
};

const failures: string[] = [];
const requirePackage =
  process.argv.includes("--release") || process.env.OPENTEAM_REQUIRE_PACKAGE === "1";
const atMost = (label: string, actual: number, maximum: number) => {
  if (actual > maximum) failures.push(`${label}: ${actual} > ${maximum}`);
};
const entry = result.renderer.startup.files
  .filter((file) => file.path.endsWith(".js") && !file.path.includes("rolldown-runtime"))
  .sort((left, right) => right.bytes - left.bytes)[0];
if (!entry) failures.push("entry JavaScript was not found in index.html");
else atMost("entry bytes", entry.bytes, 800_000);
atMost("startup bytes", result.renderer.startup.bytes, 1_200_000);
if (!result.renderer.workspaceStartup) failures.push("Workspace startup closure is missing");
// noVNC's new dynamic boundary changes shared chunk layout: 1,205,086 bytes
// versus 1,192,236 in the previous desktop. The 187 KB RFB client stays lazy.
// Current main (69b13a34) measures 1,216,024 bytes after composer motion;
// the shared Model/Voice notes settings bring it to 1,216,277 bytes.
// Settings → Computer's Update Bot's Computer card with Stop brings it to 1,217,389.
// Settings → Timezone and the device time zone report bring it to 1,218,399.
// Messages settings and its permissions dialog (#165) bring it to 1,221,328; the Settings
// cleanup (#187) and the open-chat reply fix (#191), 1,224,485.
// November 3: update notices/recovery and attachment previews measure 1,244,722
// after durable-delivery imports capabilities directly. Keep the contracts barrel's
// tool definitions and Effect runtime out: that regression measures 1,700,685.
// v0.0.13: contextual send failures, account controls and settings styling measure
// 1,248,419 bytes. The settings Select stays outside pages that do not use it.
// v0.0.14: delivery/loading UI and shared resource ownership measure 1,258,168.
// Automatic lifecycle chunking avoids a React initialization cycle in built entries.
// Grok Bot conversation chrome, attachment stages and opt-in message colors:
// 1,278,577 bytes after integrating main's in-app links. Library stays lazy (6,201 B).
// Main at 4bb02542 measures 1,279,660. ScreenBot add no startup code (the bridge is lazy),
// but a second page shares React DOM and delivery modules: chunk glue measures 1,280,840;
// the voice recorder taking its transcriber as a parameter (for dictation), 1,281,496;
// the theme helper taking an explicit preference (the overlay's own storage), 1,281,509.
// Main at 2090e228 measures 1,287,125 (over its own 1,280,000); with ScreenBot, 1,288,966.
// Email review forwarding, revision highlights, validation and read-only history:
// 1,293,288 B on this baseline. File previews reuse the lazy attachment viewer.
// Rebindable shortcuts: windows match key presses against the saved bindings and show them in
// hints (the rules and labels load with Settings): 1,292,846.
// Both together on main at 3f91add4 (#309 email review + rebindable shortcuts): 1,297,183.
// Hold-to-dictate and double-press gestures for the Dictate shortcut: 1,298,156.
// The "microphone still starting" message for a hold released too early: 1,298,850.
// Main at f17447de (#315 file previews) measures 1,322,729, over its own limit; with this
// branch, 1,328,296.
// Main at 02abba39 with the rich map presentations (the lazy presentation hook in rich
// messages; the map renderer itself stays on demand): 1,329,632.
// v0.0.18: the reviewed account fences and authenticated photo resources measure
// 1,332,858 B; maps and the ScreenBot bridge retain their lazy boundaries.
// Question lifecycle and immutable history receipts: 1,339,214 B versus the same
// untouched main build's 1,334,586 B (+4,628 B). Action/status copy and motion handling stay within this allowance.
// Keep the 5 KB feature allowance bounded.
// Question card redesign (option tiles with checkbox/radio controls, inline custom
// answer, Skip/Send footer, receipts), with its motion in a lazy module. The draft cards'
// send-off brought the same-base build to 1,341,722 B; with the question work: 1,349,562 B.
// Live bot avatars on that base (motion specs, expressions and
// activity states for every avatar on screen; gaze and pokes stay lazy): 1,389,111.
// v0.0.20: the persistent update queue shared with workspace update status measures
// 1,399,867 B. The Updates and plugin detail panels remain dynamic entries.
// The startup skeleton (the workspace's remembered layout drawn while the session, bundle and
// snapshot load, then held in the transcript until it lays out): 1,409,698 B versus the same
// main build's 1,399,740 B. Measuring the layout stays out of the entry bundle.
// v0.0.21 QA: the server footer, photo recovery and view delta handling are present at
// startup. Loading the layout recorder after the first snapshot brings this to 1,414,174 B
// from 1,416,872 B.
// v0.0.22 chat send and scroll updates with routine and plugin navigation measure 1,432,534 B.
// The user-form card redesign (site header, pill actions, focus rings, and the hooks and
// styles its lazily loaded seal motion needs) measures 1,437,827 B on that base (+5,293).
// Its buttons reuse the permission-button styles.
// Loading the Markdown renderers and common plugins with the first snapshot, and the
// early workspace import, measure 1,438,218 B on that base (+391).
// Main at 34e1142a measures 1,440,351 B (over its own limit). Upload-on-attach, send progress,
// the durable voice note and its journal, which restores at startup: 1,453,901 B (+13,550).
// Resumable uploads that retry by themselves, the upload badge on a composer chip and
// sending a message with files again when the connection returns: 1,461,994 B (+8,093).
// Their chaos-test fixes, and a time limit on the message request and on the delivery lookup
// so that one which never answers cannot hold the outbox: 1,462,895 B.
// A send with files whose delivery could not be confirmed is checked and sent again by
// itself, and an upload the server cannot store is given up: 1,464,196 B.
// Live calls: the call's bar on the composer with its captions and settings, its styles, the
// call button, the mark on the sidebar row and in the header, a call's record in the chat, and
// the voices, speeds and languages a call can be set to: 1,526,753 B (+62,179). The call engine
// is not in it: it loads when a call is first started (liveCallEngine below).
else atMost("signed-in workspace startup bytes", result.renderer.workspaceStartup.bytes, 1_527_300);
const startupCssBytes = result.renderer.startup.files
  .filter((file) => file.path.endsWith(".css"))
  .reduce((total, file) => total + file.bytes, 0);
// The shadcn shell and modular responsive sidebar bring the complete startup
// stylesheet to 177,306 bytes. Retain narrow headroom while keeping established
// navigation available at startup.
// v0.0.13 adds sidebar, pending-message and settings styles: 181,253 bytes.
// v0.0.14 delivery/loading styles and background animation controls: 183,131.
// The matching chat/details/media styling brings the measured stylesheet to 200,278 B.
// Main at 2090e228: 201,404 B; ScreenBot' settings row adds 450 (201,854).
// Main at f17447de (#315 file previews): 220,564 B; with this branch, 220,625.
// v0.0.18 measured startup CSS: 221,640 B.
// Main at 34e1142a measures 224,402 B (over its own limit); send progress and the voice note
// pill add 387 (224,789).
atMost("startup CSS bytes", startupCssBytes, 225_000);
// September 16: worker isolation and the complete memory/plugin/settings UI
// measure 15.90 MB / 3.887 MB gzip. Account for the worker's separate runtime;
// retain the existing entry, CSS and grammar-total ceilings.
// The on-demand noVNC client adds ~270 KB / 90 KB gzip, including license notices.
// It must remain outside both startup closures and has its own limits below.
// +15 KB (2026-10) for the first-run sign-in and setup wizard (lazy) and the restored
// model and transcription settings. Measured total: 16,256,908 bytes.
// +19 KB (2026-10) for the setup screens' motion (view transitions, step pictures, the
// "It works!" moment; all lazy). Measured total: 16,282,593 bytes; 16,291,269 with the
// motion review (overlapping screen changes, kept pictures, and setup's frame on the boot
// screen while signing in reloads the app). +28 KB for spring motion, the living stage, the
// first bot's landing, and the official provider icons: measured 16,318,802 bytes;
// 16,333,358 with the server check's live topology and the searchable model picker;
// 16,341,410 with setup's chaos fixes (time limits, plain-words errors and retries, the
// other-device bot, the signed-out step); 16,346,448 with the sign-in-or-key step for ChatGPT
// and Claude, checked keys, and the model select.
// October 20: thinking-orb loaders and the voice note glow add 72 KB / 28 KB gzip on demand.
// With them and the server gauges: 16,425,283 bytes.
// Main at 69b13a34 measures 16,448,915 after auto-review settings and composer
// motion. The dedicated Model/Voice notes pages add 5,358 bytes (16,454,273 total).
// Setup's web search step adds 6,667 bytes (16,460,940 total). Main at 7ae74a08 measures
// 16,461,074; the Update Bot's Computer card with Stop adds 3,458 (16,464,532 total).
// Settings → Timezone adds 3,901 (16,468,433 total). Messages on the desktop (#165) and the
// Settings cleanup (#187) bring it to 16,485,550.
// November 3: update progress/recovery, device networking, saved-key controls and
// attachment previews measure 16,523,942 after the capabilities import fix.
// v0.0.13 measures 16,529,321 bytes after isolating SettingsSelectContent.
// v0.0.14 resource/cache ownership and delivery UI: 16,542,075 after safe chunking.
// Native presentation widgets + MapLibre add 1,089,152 bytes on demand. The
// signed-in startup increases only 689 bytes; retain its existing ceiling.
// Conversation/Library/media styling and bot-color controls: 16,572,650 bytes.
// v0.0.17 persistent computer control and handoff completion: 16,583,992 B.
// ScreenBot' overlay page (capture motion, mascot, composer, its styles) and lazy bridge:
// 16,633,150 B with frame-accurate motion (soft limits, handovers, animated line growth);
// 16,647,600 B with dictation in the composer and Settings › ScreenBot (shortcut recorder);
// 16,649,756 B after the overlay's performance review (off-thread thumbnail and texture,
// bounded goo mask, released images, race fixes);
// 16,650,624 B with dictation on the chat's voice-note bar (the custom strip removed) and
// the adversarial-review fixes (own storage, request guards, reserved shortcuts);
// 16,651,901 B with one continuous card shadow (the goo's SVG copy of the card's two layers);
// 16,652,343 B with Esc leaving early (mid-intro fade, dismissing the sent pill).
// Rebased on main at 2090e228 (16,593,176 B on its own): 16,661,513 B; 16,662,762 B with
// the Bot menu fitting the screen (flips below the chip) and fading where it scrolls.
// Main at 521b9f32 grows to 16,599,431 B (+6,255, routines); with ScreenBot, 16,669,264 B.
// Email review parity on this baseline: 16,673,564 B.
// Settings › Keyboard and rebindable shortcuts: 16,678,696 B.
// Both together on main at 3f91add4: 16,683,510 B.
// With the Dictate hold/double-press gestures: 16,685,425 B; dictation from anywhere in the
// conversation and ScreenBot's fading voice-bar exit: 16,686,084 B.
// Main at f17447de: 16,720,649 B; with this branch, 16,733,081 B; 16,734,520 B with ScreenBot's
// "Sent" check matching the file preview's and dictation inside a preview.
// Main at 02abba39 with the native presentation widgets and MapLibre (lazy), the OpenStreetMap
// plugin move and the presentation polish: 17,867,243 B.
// v0.0.18 after separating Settings Switch: 17,890,302 B / 4,478,603 gzip.
// Includes generation-fenced photo loading and ScreenBot ownership; no new dependency.
// With the draft send-off flight and the question card redesign and its lazy motion module:
// 17,918,336 B / 4,488,047 gzip.
// Live bot avatars on that base: 17,968,276 B / 4,502,509 gzip.
// The map credit that folds into a button brings the renderer to 17,973,455 bytes.
// v0.0.20 independent updates and plugin defaults: 17,990,164 B total renderer.
// Upload-on-attach, send progress and voice notes sent with their message: 18,012,370 B
// (+15,731 on 34e1142a, which measures 17,996,639).
// Resumable uploads, their retries and the upload badge: 18,020,354 B (+7,984).
// With the time limit on the message request and the delivery lookup: 18,021,255 B.
// With unconfirmed sends that carry files sent again by themselves: 18,022,556 B.
// With the "Close unused browsers" setting under Settings → Computers → Advanced: 18,025,125 B.
// With the memory settings beside it: 18,028,196 B.
// Live calls (the call UI, the lazy call engine, the call pill's own page and the Live calls
// settings): 18,138,751 B (+110,555).
atMost("renderer bytes", result.renderer.bytes, 18_139_400);
// +10 KB (2026-09) for Settings → Providers and its provider logos (~9 KB gzip).
// Measured total with the former saved-login screen: 4,016,715 bytes.
// The first-run wizard and settings measure 4,022,126 bytes gzip (2026-10); with the
// setup screens' motion, 4,028,383; with spring motion, the landing and the official
// provider icons, 4,041,683; with the topology and the model picker, 4,046,893; with the
// chaos fixes, 4,050,224; with the sign-in-or-key step and the model select, 4,051,639; with
// the thinking-orb loaders, the voice note glow and the server gauges, 4,083,231.
// Current main measures 4,089,620 gzip; Model/Voice notes settings: 4,092,502; main at
// 7ae74a08 (web search setup, Stop), 4,093,841; the Update Bot's Computer card, 4,095,467;
// Settings → Timezone, 4,096,699; Messages and the Settings cleanup, 4,101,637.
// The same November feature baseline measures 4,113,699 gzip bytes.
// The same v0.0.13 build measures 4,116,499 gzip bytes.
// Resource ownership and background lifecycle controls measure 4,118,074 gzip
// bytes. Allow 2 KB for worker retirement, blob leases and shared activity hooks.
// The same v0.0.14 build measures 4,121,192 gzip bytes, including chunk metadata.
// The same presentation/MapLibre payload adds 276,742 gzip bytes.
// Same feature baseline: 4,125,698 gzip bytes.
// Same v0.0.17 build: 4,131,675 gzip bytes; startup ceilings stay unchanged.
// With the screenbot overlay page and bridge: 4,146,316 gzip bytes; with dictation and the
// shortcut settings: 4,152,175; after the review fixes, the chat's voice bar in the composer
// and one continuous card shadow: 4,153,604; with Esc leaving early: 4,153,714.
// Rebased on main at 2090e228 (4,133,729 on its own): 4,157,884.
// Main at 521b9f32: 4,135,795; with ScreenBot, 4,160,418.
// Same email review feature build: 4,161,640 B gzip.
// Settings › Keyboard and rebindable shortcuts: 4,163,937.
// Both together on main at 3f91add4: 4,165,193.
// With the dictate gestures and microphone indication: 4,166,041.
// Main at f17447de: 4,174,402; with this branch, 4,178,761.
// Main at 02abba39 with the presentation/MapLibre payload and polish: 4,467,610.
// Continuous voice-bar exit/reversal animations bring the v0.0.19 build to 4,490,661 B.
// Main at 331378a9 with shared avatar life, location and the compact map credit:
// 4,506,780 B gzip. Keep the startup and individual lazy-module ceilings unchanged.
// The same production build compresses to 4,511,856 B.
// v0.0.21 QA: remembered workspace and Marketplace layouts, provider-aware voice note
// settings and view delta handling bring the production build to 4,518,322 B gzip.
// v0.0.22 measures 4,535,475 B after isolating routine types, webhook settings and plugin Select.
// The user-form card redesign and its lazily loaded seal motion: 4,538,097 B.
// Main at 34e1142a measures 4,539,563 B; upload-on-attach, send progress and voice notes sent
// with their message, 4,544,961 B (+5,398).
// Resumable uploads, their retries and the upload badge: 4,547,637 B (+2,676).
// With the request time limits and unconfirmed sends sent again by themselves: 4,548,318 B.
// With the "Close unused browsers" setting: 4,549,105 B. With the memory settings: 4,550,533 B.
// Live calls: 4,589,169 B (+38,636).
// v0.1.0 with adaptive plugin artwork and separate sign-in code: 4,591,897 B.
// Keep the raw renderer, startup and workspace limits unchanged.
atMost("renderer gzip bytes", result.renderer.gzipBytes, 4_592_200);
atMost("build-analysis metadata bytes", result.renderer.buildMetadata.bytes, 256_000);
// October 1 release baseline, including the native launcher and current tool
// contracts: 2,447,064 bytes with pinned Bun 1.4.2. The same sources with Bun
// 1.3.8 are 10,758 bytes larger. Retain the individual bundle limits below
// and less than 1% aggregate headroom for this measured feature baseline.
atMost("Electron runtime bytes", result.electron.bytes, 2_460_000);
const electronFileBudget = (path: string, maximum: number) => {
  const file = result.electron.files.find((candidate) => candidate.path === path);
  if (!file) failures.push(`Electron runtime file is missing: ${path}`);
  else atMost(`Electron ${path} bytes`, file.bytes, maximum);
};
// v0.0.18 scoped ScreenBot dictation and pinned public transport: 176,039 B.
// Main at 331378a9 with location sharing and notification focus/read fences: 178,901 B.
// Native location IPC and independent update downloads: 180,733 B.
electronFileBudget("main.js", 182_000);
const updaterChunks = result.electron.files.filter(file => /^chunks\/main(?:-[^.]+)?\.js$/.test(file.path));
if (updaterChunks.length !== 1) failures.push("Expected exactly one Electron updater chunk");
else atMost("Electron updater chunk bytes", updaterChunks[0]!.bytes, 600_000);
// Main with the Share location settings bridge measures 10,154 bytes.
// With the call pill's bridge (the call reported to its floating window, and the pill's buttons back): 10,521.
electronFileBudget("preload.cjs", 10_700);
// AwaitShell adds the bounded RE2 engine and durable job/environment receipts.
// Measured unminified utility: 280,140 bytes; retain the total Electron ceiling.
electronFileBudget("host-utility.js", 285_000);
electronFileBudget("openteam-cli.js", 1_600_000);
if (result.renderer.violations.sourceMaps.length > 0) {
  failures.push(
    `renderer source maps: ${result.renderer.violations.sourceMaps.slice(0, 5).join(", ")}`
  );
}
if (result.renderer.violations.wasm.length > 0) {
  failures.push(`renderer WASM: ${result.renderer.violations.wasm.slice(0, 5).join(", ")}`);
}

// v0.0.18 settings add skeletons, motion, sections and Keyboard navigation. Moving
// InteractiveSwitch out of the shared layout saves ~3.1 KB in affected closures.
// Measured shell/initial: 19,493 / 54,628 B; microphone stays below its unchanged
// 12 KB limit. Adjust only measured feature closures; retain all boundary audits.
const lazyBudgets: Record<string, number> = {
  // Live bot avatars measure 834,003 B. v0.0.22 measures 848,931 B; the user-form card
  // redesign and its motion, 854,131 B. Upload-on-attach, send progress and voice notes
  // sent with their message, 867,138 B (+12,802 on 34e1142a, which measures 854,336).
  // Resumable uploads, their retries and the upload badge: 875,226 B (+8,088).
  // With the time limit on the message request and the delivery lookup: 876,127 B.
  // With unconfirmed sends that carry files sent again by themselves: 877,428 B.
  // With the client calls for the computer memory settings: 877,910 B.
  // Live calls, without the engine (see the startup budget above): 939,713 B (+61,803).
  workspace: 939_800,
  // The recorder starts after the workspace loads. Its incremental closure is 3,174 B.
  workspaceShapeCapture: 3_500,
  largeCode: 600_000,
  // Sign-in recovery (Start again, session-mismatch guidance) and plugin setup
  // secrets for Bot processes bring the measured October closure to 51,380 bytes.
  // The Settings cleanup's shared Select (#187) adds about 21.6 KB to each plugin closure:
  // 73,336, 46,419, 40,512 and 36,231.
  // The Library API method adds shared client code: measured 73,850 bytes.
  // Main at 2090e228 measures 75,627 (unchanged by ScreenBot).
  // Optional setup and default preferences: 77,950 B; keep this panel lazy.
  // Adaptive plugin artwork in the detail header brings this to 79,943 B.
  pluginDetail: 80_000,
  pluginConnection: 49_000,
  pluginStudio: 43_000,
  privateSkills: 36_600,
  settingsMicrophone: 13_500,
  basicMarkdown: 600_000,
  advancedRich: 600_000,
  cjk: 600_000,
  code: 800_000,
  math: 1_050_000,
  mermaid: 1_300_000,
  emojiPanel: 350_000,
  a2aExchange: 5_000,
  // Question card motion (arrival, selection, the answer morph, the Skip flight and chip bud)
  // loads with the first question card: 18,947 B of script and 3,194 B of styles.
  questionMotion: 23_000,
  // The draft card's Send/Discard flight loads on the first press: measured 7,655 B.
  draftSendFlight: 8_000,
  // The user-form card's seal (the typed characters gathered into a drop that lands in the
  // tile) loads on the first press: measured 9,763 B.
  userFormSeal: 10_500,
  asyncTasks: 20_000,
  desktopDialogs: 25_000,
  templateDetails: 16_000,
  // forms.tsx no longer has a caller or manifest entry in the baseline build.
  // Lazy: loads only with a map or ranked-list message. Glass surfaces, spring
  // curves, the card-to-preview morph, photo pins and the weighted carousel
  // measured 207,406 B with MapLibre's CSS; the round-2 review fixes brought
  // it to 214,168 B.
  richPresentation: 219_000,
  mapRenderer: 925_000,
  inspector: 150_000,
  // Conversation attachment index; document parsers remain separately lazy.
  // Main at f17447de (#315): 6,725, unchanged by this branch. Voice notes in the shared
  // delivery payload: 7,013.
  channelLibrary: 7_100,
  avatarPicker: 20_000,
  // The main window's half of ScreenBots: Bot list and durable delivery for the overlay.
  // The call pill is given a Bot's avatar by the same resizing: 3,517.
  screenBotBridge: 3_550,
  // Bot avatar life: spring-driven pointer gaze, click reactions, idle fidgets, neighbours glancing
  // over, shyness and dozing, loaded on the first hover or press or once the app is idle:
  // measured 12,204 B.
  avatarGaze: 12_500,
  // Settings › Keyboard: the screenbot trigger and the app's rebindable shortcuts, each with a
  // recorder, Change and Reset.
  keyboardSettings: 19_000,
  // Persistent ownership, reconnect recovery and handoff controls: 27,676 B.
  // This closure stays dynamic; noVNC retains its separate lazy boundary.
  botScreen: 28_000,
  vncProtocol: 280_000,
  // Main at f17447de (#315 gooey preview composer): 32,418, unchanged by this branch.
  fileAttachment: 35_000,
  pdfPreview: 1_500_000,
  docxPreview: 550_000,
  spreadsheetPreview: 550_000,
  routineSummary: 40_000,
  // Thinking-orb loading indicators, fetched on first use so startup stays lean.
  loadingOrb: 28_000,
  // Main's compact voice glow and recording bar measure 59,665 bytes; still lazy.
  // v0.0.13 glow smoothing and transition state add 4,479 bytes: 64,144 total.
  // Suspending the shared AudioContext when the last bar unmounts, and the level callback
  // screenbot dictation uses: 64,520.
  // The dimmed, pulsing timer while the microphone opens: 64,801.
  // v0.0.19 continuous exit/reversal and droplet motion: measured 67,330 B, still lazy.
  voiceMemo: 67_700,
  routineEditor: 100_000,
  newBot: 20_000,
  // The first-run wizard with its shared layout, step pictures, provider marks, and
  // robot artwork. Loads only until setup finishes. Measured October closure: 76,968;
  // 81,925 after the QA fixes (retryable sign-ins, saves and bot creation, submit guards,
  // focus and alerts, the narrow-window avatar, "Copied" feedback); 99,904 with motion
  // (~14 KB of view-transition, step-picture and celebration CSS shared with sign-in,
  // the layout's transition helpers, and react-dom's flushSync); 103,828 with the motion
  // review (kept pictures, the gliding terminal highlight, the signed-in browser card,
  // cross-fading titles, and the server check's opening state for the first-run frame);
  // 127,494 with the cinematic pass: ~13 KB of CSS (spring easings, the living stage, depth
  // and parallax in screen changes, the robots' landing, the "It works!" sweep and burst,
  // and the first bot's landing in the app), ~8.7 KB of official ChatGPT and Claude app
  // icons (two 128 px WebP, inlined), and ~2 KB more of official provider marks;
  // 142,817 with the server check's live topology (~8.5 KB of component and CSS), the
  // searchable model picker for OpenRouter's catalog (~5 KB), and the OpenRouter card;
  // 146,262 with the chaos fixes (the saved model's Try again, fresh server checks with an
  // unreachable state, "still waiting" notes, and the other-device bot); 150,671 with the
  // sign-in-or-key step for ChatGPT and Claude, checked keys, and the model select (a
  // select-style trigger with a filtered list, also on "You're already connected");
  // 152,506 with the web search step (a recommended provider, its key and a real check);
  // 153,026 with the Settings cleanup; 153,503 on main at 02abba39 with the presentation
  // contracts export.
  onboarding: 154_000,
  // Welcome, server address, and sign-in; loads only while signed out. Measured
  // October closure: 40,306; 44,595 after the QA fixes (cancellable connects, address
  // checks, and the shared layout's guards and styles); 61,766 with the setup screens'
  // shared motion CSS and transition helpers (see onboarding); 65,416 with the motion
  // review's shared layout and CSS; 66,735 with the cinematic pass's shared CSS (its own
  // pictures, the topology and the model picker live apart, with the setup screens);
  // 69,096 with the web search stage's shared tint and five-step progress.
  signIn: 69_500,
  // 40,608 with Messages (#165); 62,814 with the shared Select (#187).
  // The remembered Marketplace reached 67,068 B. Keeping the shared Select with its
  // callers brings the Marketplace to 43,230 B.
  // v0.0.22 Marketplace measures 48,866 B after restoring the separate Select imports.
  pluginSettings: 50_000,
  pluginSettingsDetail: 30_000,
  pluginManagement: 46_500,
  pluginPackageReview: 17_000,
  skillImport: 100_000,
  search: 100_000,
  groupAvatarEditor: 10_000,
  // Model and Voice notes navigation with the shared Radix chunks: 42,789 bytes;
  // 46,297 with the Timezone page; 56,026 on main with Share location.
  settingsInitial: 59_000,
  // The Voice notes entry and microphone icon bring the settings shell to 10,728;
  // 11,132 with the Messages entry and the Settings cleanup.
  // Shared SettingsLink navigation (#199/#201) brings the closure to 11,557.
  // v0.0.13 shared control styles: 13,550, without the ~21 KB Select dependency.
  // Shared controls/client code with message-color settings: 13,966 bytes.
  // The Keyboard entry and its icon: 14,714.
  settingsShell: 22_000,
  settingsAbout: 10_000,
  // Main already measures 33,930 with auto-review rules; 37,276 with Timezone;
  // 42,696 with Share location.
  settingsGeneral: 45_000,
  // First loaded on Start import. Includes the shared Select controls (32,422 bytes).
  settingsMemoryImport: 34_000,
  settingsComputer: 31_000,
  // Dedicated network priority controls, including their on-demand stylesheet.
  settingsNetwork: 27_500,
  // Provider sign-in, model selection and testing now load only on Settings → Model.
  // Includes onboarding's shared searchable picker and compact popover (53,386 bytes).
  // v0.0.13 styled controls and dropdown wrapper: 56,267 bytes.
  settingsModel: 61_000,
  // Activity and Remote access stay in Server; measured 10,389 after extraction.
  // Connected version/update navigation and the moved machine controls (#201/#211)
  // measure 17,312. Browser network settings retain their separate lazy boundary.
  // v0.0.13 shared control styles: 18,849 bytes; network and Select remain lazy.
  // Same shared client change: 19,319 bytes.
  // Server subpage navigation and connection status measure 34,010 B. The webhook form
  // and its Select load separately when opened, with a measured 47,187 B closure.
  // The "Close unused browsers" row under Advanced: 35,539 B. Its Select loads
  // separately when Advanced opens (settingsIdleClose).
  settingsServer: 36_000,
  settingsWebhooks: 48_000,
  // The Select for that row: 29,379 B.
  settingsIdleClose: 30_000,
  // The memory rows under Advanced, with their Select: 31,415 B. They load separately too,
  // which keeps the Server page at 35,842 B.
  settingsMemory: 32_000,
  // Dedicated Voice notes page: load retry, provider marks, busy indicators and
  // responsive fields. Still lazy; its measured closure is 40,488 bytes; 41,304 after the
  // Settings cleanup.
  // Saved-key replacement and explicit deletion (#197): 41,955.
  // Live calls on the same page (which voice service, its key, voice, speed and language): 48,088.
  settingsTranscription: 48_500,
  // The Live call engine: the session with the voice, handoffs to the agent and their results,
  // reconnects and chat search. Fetched when a call is first started (or its button reached for):
  // 34,580.
  liveCallEngine: 35_000,
  // The attachment composer send animation loads when a preview opens.
  attachmentComposerFlight: 5_000,
  // Search and Fetch pages with inlined 40 px WebP logos (~10 KB of the total).
  settingsProviders: 34_000,
  // Shares lucide's triangle-alert chunk with Providers. The signed-out
  // compatibility guard brings the measured October release closure to 10,250 bytes.
  // Unified server updates with stages, idle confirmation and restart recovery
  // (#201) measure 17,768; this UI remains lazy.
  // v0.0.13 compact shared buttons/styles: 18,677 bytes.
  // Server-first queue review/progress/retry controls: 26,459 B, still lazy.
  settingsUpdates: 28_500,
};
if (!result.renderer.lazyClosures) {
  failures.push("Vite manifest/lazy closures were not found; run a current desktop build");
} else {
  for (const [name, maximum] of Object.entries(lazyBudgets)) {
    const closure = result.renderer.lazyClosures[name];
    if (!closure) failures.push(`${name} lazy boundary was not found in the Vite manifest`);
    else {
      atMost(`${name} static lazy closure bytes`, closure.bytes, maximum);
      if (!closure.isDynamicEntry) {
        failures.push(
          `${name} is not a dynamic manifest entry: ${closure.nonDynamicSources.join(", ")}`
        );
      }
    }
  }
}
if (!result.renderer.lazyBoundaryAudit) {
  failures.push("Vite dynamic-boundary coverage audit was not found");
} else if (result.renderer.lazyBoundaryAudit.uncoveredDynamicSources.length > 0) {
  failures.push(
    `unbudgeted renderer dynamic entries: ${result.renderer.lazyBoundaryAudit.uncoveredDynamicSources.join(", ")}`
  );
}
if ((result.renderer.lazyBoundaryAudit?.shikiThemeEntries ?? 0) > 0) {
  failures.push(
    `Shiki theme registry entries: ${result.renderer.lazyBoundaryAudit?.shikiThemeEntries}`
  );
}
const nestedDynamicBudgets = {
  // The worker audit includes every transitive embedded grammar (Twig: 2.148 MB).
  shikiLanguages: { entries: 250, largest: 2_160_000, total: 8_000_000 },
  mermaidDiagrams: { entries: 50, largest: 2_100_000, total: 3_500_000 },
} as const;
for (const [name, maximum] of Object.entries(nestedDynamicBudgets)) {
  const group =
    result.renderer.lazyBoundaryAudit?.nestedDynamicGroups[
      name as keyof typeof nestedDynamicBudgets
    ];
  if (!group) {
    failures.push(`${name} nested dynamic payload audit was not found`);
    continue;
  }
  if (group.entries === 0) failures.push(`${name} has no demand-loaded entries`);
  atMost(`${name} nested dynamic entries`, group.entries, maximum.entries);
  atMost(`${name} total unique bytes`, group.bytes, maximum.total);
  if (!group.largest) failures.push(`${name} largest nested payload was not measured`);
  else atMost(`${name} largest static closure bytes`, group.largest.bytes, maximum.largest);
  if (group.missingEntries.length > 0) {
    failures.push(
      `${name} missing manifest entries: ${group.missingEntries.slice(0, 5).join(", ")}`
    );
  }
  if (group.startupEntries.length > 0) {
    failures.push(`${name} leaked into startup: ${group.startupEntries.slice(0, 5).join(", ")}`);
  }
}

if (requirePackage && result.package.asarBytes !== null && result.package.asar) {
  atMost("ASAR bytes", result.package.asarBytes, 25 * 1024 * 1024);
  atMost("ASAR header bytes", result.package.asar.headerBytes, 256 * 1024);
  atMost("ASAR files", result.package.asar.files, 1_000);
  for (const [kind, paths] of Object.entries(result.package.asar.violations)) {
    if (paths.length > 0) failures.push(`${kind}: ${paths.slice(0, 5).join(", ")}`);
  }
}
if (requirePackage) {
  const artifactBudgets = {
    appImage: 160 * 1024 * 1024,
    dmg: 135 * 1024 * 1024,
    nsis: 160 * 1024 * 1024,
    zip: 130 * 1024 * 1024,
  } as const;
  for (const artifact of result.package.releaseArtifacts) {
    if (artifact.kind === "asar") continue;
    atMost(
      `${artifact.kind} artifact ${artifact.path}`,
      artifact.bytes,
      artifactBudgets[artifact.kind]
    );
  }
}

if (requirePackage) {
  if (result.package.asarCandidates.length !== 1) {
    failures.push(
      `exactly one packaged app.asar is required; found ${result.package.asarCandidates.length}`
    );
  }
  if (result.package.asarBytes === null || !result.package.asar) {
    failures.push("release app.asar is required");
  }
  for (const kind of expectedReleaseArtifactKinds(result.package.platform)) {
    if (!result.package.releaseArtifacts.some((artifact) => artifact.kind === kind)) {
      failures.push(`${kind} release artifact is required on ${result.package.platform}`);
    }
  }
  if (
    result.package.platform === "darwin" &&
    result.package.releaseArtifacts.some((artifact) => artifact.kind === "zip") &&
    !result.package.zipAsarVerification?.verified
  ) {
    failures.push(
      `ZIP embedded app.asar was not verified: ${result.package.zipAsarVerification?.error ?? "verification unavailable"}`
    );
  }
  if (
    result.package.asarMtimeMs !== null &&
    result.package.asarMtimeMs < result.package.newestBuildMtimeMs
  ) {
    failures.push("release app.asar predates the current desktop build");
  }
  if (result.package.asarMtimeMs !== null) {
    for (const artifact of result.package.releaseArtifacts) {
      if (artifact.kind !== "asar" && artifact.mtimeMs < result.package.asarMtimeMs) {
        failures.push(`${artifact.path} predates app.asar`);
      }
    }
  }
  const comparison = result.package.asar?.buildComparison;
  if (comparison) {
    if (comparison.matched !== comparison.expected) {
      failures.push(
        `packaged build content: ${comparison.matched}/${comparison.expected} current files match`
      );
    }
    if (comparison.missing.length > 0) {
      failures.push(`package missing: ${comparison.missing.slice(0, 5).join(", ")}`);
    }
    if (comparison.changed.length > 0) {
      failures.push(`package changed: ${comparison.changed.slice(0, 5).join(", ")}`);
    }
    if (comparison.unexpected.length > 0) {
      failures.push(`stale package files: ${comparison.unexpected.slice(0, 5).join(", ")}`);
    }
  }
}

if (failures.length > 0) {
  console.error(
    `Desktop performance budgets failed:\n${failures.map((item) => `- ${item}`).join("\n")}`
  );
  process.exit(1);
}
console.log(
  `Desktop performance budgets pass (entry ${entry?.bytes ?? "n/a"} B, startup ${result.renderer.startup.bytes} B, renderer ${result.renderer.bytes} B, ASAR ${requirePackage ? `${result.package.asarBytes ?? "missing"} B` : "not checked; use the release gate"}).`
);
