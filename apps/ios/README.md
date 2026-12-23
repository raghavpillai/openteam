# OpenTeam for iOS

The native SwiftUI iPhone/iPad client lives in `apps/ios`, together with its
notification and share extensions, QA fixtures, asset generators and the Xcode project.

Debug installs as **OpenTeam Swift** (`dev.openteam.mobile.swift`) with an isolated
Keychain and `openteam-swift://` links. Release installs as **OpenTeam**
(`dev.openbot.mobile`), the TestFlight app's identity, with `openteam://` links.
Version, build number, bundle ID and signing team are configured in `release.json`.

## Build and run

For Siri AI preview development, use macOS with Xcode 27.3 beta or later and Swift 6.
The deployment target is iOS 18. See App Store builds below for stable-toolchain
archive instructions. Open
`OpenTeamNative.xcodeproj`, select the `OpenTeamNative` scheme and an iOS simulator,
and Run. Connect to your OpenTeam server using its reachable HTTP or HTTPS address.
The native target has no Expo, React Native or CocoaPods runtime dependency. Its only
packages are `ThinkingOrbsKit` and `VoiceGlowKit` from
[Libraries.dev](https://github.com/Jakubantalik/Libraries.dev) (MIT), pinned to one
revision in `scripts/generate-project.py`. VoiceGlowKit compiles a Metal shader, so
install Xcode's Metal toolchain once: `xcodebuild -downloadComponent MetalToolchain`.

From the repository root:

```sh
bun install --frozen-lockfile
bun --filter @openteam/ios generate
xcodebuild -project apps/ios/OpenTeamNative.xcodeproj \
  -scheme OpenTeamNative -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath apps/ios/.build-ios CODE_SIGNING_ALLOWED=NO build
swift test --package-path apps/ios -c release
```

`generate` regenerates the checked-in project, shared robot artwork, the
notification avatar artwork, offline Markdown/KaTeX/Mermaid documents, and noVNC
viewer. For a version/build-only release change, run just
`python3 apps/ios/scripts/generate-project.py` and verify that the diff contains only
the intended metadata; preserve the committed renderer and viewer bytes. Its
JavaScript dependencies are pinned in this workspace's `package.json`.
Ordinary messages, chat navigation, composer and state are native Swift views.

## Siri AI preview and app skills

Build with Xcode 27.3 beta or later and explicitly enable the preview SDK features:

```sh
xcodebuild -project apps/ios/OpenTeamNative.xcodeproj -scheme OpenTeamNative \
  -destination 'generic/platform=iOS Simulator' \
  'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) OPENTEAM_SIRI_AI_PREVIEW' \
  EXCLUDED_SOURCE_FILE_NAMES= build
```

App Shortcuts support iOS 18 and later, and
saved Shortcuts (such as a Bot assigned to Back Tap) are keyed to the existing intent
identifiers. Custom Siri tools need iOS 27.3 and the Messages domain schemas need
iOS 27; their `ToolIntent` conformances are availability-scoped extensions, so older
saved actions keep working.

`Resources/Skills.skillsbundle` contains three Apple app skills: delegate a task,
review a conversation, and run an existing routine once. Xcode compiles them to
`Metadata.appintents/Skills.skillsc`. They are instructions for Siri's reasoning,
not executable workflows. Check the compiled output with:

```sh
python3 apps/ios/scripts/check-siri-skills.py <path-to-OpenTeamNative.app>
```

Siri's live reasoning and app-skill selection can only be tested on an Apple
Intelligence-capable device on iOS 27.3 with preview access, running a
development-signed app or an internal TestFlight build. External TestFlight and App
Store builds don't enable preview testing, and the Simulator verifies actions and
indexing only. See Apple's [preview requirements](https://developer.apple.com/documentation/appintents/siri-ai-developer-preview)
and [app skills guide](https://developer.apple.com/documentation/appintents/orchestrating-complex-actions-with-app-skills).

## Shortcuts and Spotlight

App Shortcuts (`Sources/App/TeamIntents.swift`) expose **Open a Bot**, **Record a
voice note to a Bot**, **Send a task to a Bot**, **Open a conversation**, **Run an
OpenTeam routine** and **Find OpenTeam messages**. They need device authentication
and the saved server session; sending, searching and exporting also need a reachable
server. Send and run actions return once the server accepts the work, not when the
Bot answers. Users bind saved shortcuts to Back Tap or the Action button as described
in [Desktop and mobile](../../docs/getting-started/apps.md).

Bot pickers, name searches and saved Bot parameters resolve from the account's local
cache, so known Bots open without waiting for the server; a missing or corrupt cache
falls back to a minimal live directory. The recording action opens the Bot's chat and
starts the normal voice-note flow. `openteam://chat/<channel-id>`
(`openteam-swift://` in Debug) opens a chat, including a link received before the
saved account finishes restoring.

On iOS 27 the Messages App Schemas add drafting and sending through Siri: a Bot is a
message person, a chat is a conversation, and replies are message entities. Drafting
keeps existing composer text and attachments, and unsupported scheduling, location
and subject parameters fail explicitly. Named groups use explicit conversation
send/draft tools because the 27.3 SDK rejects conversation destinations in the
Messages schema. Recipient lists resolve only to a unique existing group; intents
never create one.

The **Siri and Spotlight** switch in Settings gates on-screen message annotations and
the on-device index (`Sources/App/SystemDiscovery.swift`). The protected index holds
at most 30 conversations, 20 messages per conversation and 200 messages in total, and
excludes archived Bots' conversations, drafts and pending sends.
Turning the switch off, signing out, re-authenticating or changing accounts clears
donated content. Entity IDs include the server and account, so an old Shortcut can't
resolve into another account. Message queries can search the server beyond the
index, and attachments are fetched with the current session only when requested.
Shortcuts actions work with the switch off.

## QA

The loopback parity server uses synthetic accounts and content, never a model or
connected service. It serves sign-in, chats, sending, attachments, read state, first-run
setup and voice notes; other screens (plugins, routines, network, providers, updates)
show an empty or unavailable state. Start it with:

```sh
bun apps/ios/scripts/parity-server.ts
```

The default port is 19997; override it with `SWIFT_PARITY_PORT`. The DEBUG-only
launch arguments `--ui-testing --server http://127.0.0.1:19997` use temporary QA
storage and do not persist a real login in Keychain.

Run the core, client-contract and default native UI checks against a booted simulator.
The script needs `bun`, `curl` and ripgrep (`rg`):

```sh
bash apps/ios/scripts/verify.sh <simulator-udid> [result-dir]
```

It starts fixtures on ports 19997 and 19992 (reusing any already running) and writes
logs and the result bundle to `output/swift-native-<timestamp>/` unless you pass a
result directory. The default UI suites are a lean smoke set: sign-in and saved-session
reset plus private attachments (`AuthFlowUITests`) and keyboard send with a lost
acknowledgement (`NativeSmokeTests`). It uses ad hoc simulator signing so the saved-session test can
exercise Keychain persistence across cold launches.

The `NativePush` scheme checks notification taps and read sync against
`scripts/native-push-fixture.ts` (port 20016), which proxies a parity fixture on
20015 and injects real notifications into the disposable simulator named by
`SWIFT_PUSH_QA_SIMULATOR`. `NativeSmokeTests` and `NativePushUITests` read their
fixture address from `NATIVE_SMOKE_SERVER` and `NATIVE_PUSH_SERVER`; pass them to
`xcodebuild` with a `TEST_RUNNER_` prefix.

For throttled notification UI tests, start the parity server, push fixture and
HTTP link in separate terminals. Use an isolated simulator.

```sh
SWIFT_PARITY_PORT=20015 bun apps/ios/scripts/parity-server.ts
SWIFT_PUSH_QA_SIMULATOR=<simulator-udid> bun apps/ios/scripts/native-push-fixture.ts
node apps/ios/scripts/native-push-link.cjs
```

Run the `NativePush` scheme with both endpoints. The test runner controls
notification injection directly while the app's API traffic goes through the link.

```sh
TEST_RUNNER_NATIVE_PUSH_SERVER=http://127.0.0.1:20016 \
TEST_RUNNER_NATIVE_PUSH_APP_SERVER=http://127.0.0.1:20017 \
xcodebuild -project apps/ios/OpenTeamNative.xcodeproj -scheme NativePush \
  -destination 'platform=iOS Simulator,id=<simulator-udid>' \
  -parallel-testing-enabled NO -collect-test-diagnostics never CODE_SIGN_IDENTITY=- test
```

The tests attach fixture and link snapshots on failure. This command skips
Xcode's simulator-wide diagnostic collection so failures can finish promptly.

The link defaults to 96 kbps down, 32 kbps up and 600 ms round-trip latency.
Set `downBytesPerSecond`, `upBytesPerSecond` and `rttMs` by posting JSON to
`http://127.0.0.1:20017/__link/control`. The socket fault test uses this endpoint
to disconnect active requests and restore the link. Request traces are available
at `/__link/state`.

The `SystemIntents` scheme runs hosted tests of the real intents, Keychain and
Spotlight with synthetic data. Start the fixture and the upload proxy (port 20086,
which forwards to the fixture on 20084 and supplies real TCP backpressure) in
separate terminals, then run the scheme on an isolated simulator:

```sh
# Terminal 1
SWIFT_PARITY_PORT=20084 bun apps/ios/scripts/parity-server.ts
# Terminal 2
node apps/ios/scripts/send-upload-proxy.cjs
# Terminal 3
xcodebuild -project apps/ios/OpenTeamNative.xcodeproj -scheme SystemIntents \
  -destination 'platform=iOS Simulator,id=<simulator-udid>' \
  -parallel-testing-enabled NO CODE_SIGN_IDENTITY=- test
```

Use isolated simulators for these suites: they save synthetic sessions in Keychain
and clear the app's Spotlight index. Manual Shortcuts UI checks need a simulator build
signed with a team; with ad hoc signing, `linkd` may not find the App Shortcuts
provider. On the iOS 27.1 Duo simulator the app can stay in the foreground after
Home, so the push suite's background checks skip there.

Simulators don't show the share sheet's per-Bot suggestions until you run
`bash apps/ios/scripts/enable-share-suggestions.sh <simulator-udid>` after each boot
and then send a message.

Two DEBUG-only probes help with performance work. `--trace-composer-latency` saves
`Documents/composer-latency.json` after a real tap (`--composer-latency-control`
opens a plain native field for comparison). `--trace-scroll-frames` saves
`tmp/scroll-frames.json` once scrolling is idle; report on it with
`python3 apps/ios/scripts/scroll-frame-report.py --simulator <udid>`. The same flag
writes `tmp/chat-open-trace.json`: taps, pushes, history reads and positioning beside
each frame's list opacity and the rows playing an entrance, for timing a chat opening
and checking which messages animate in.

```sh
bun run ios:performance
```

This runs Release Swift history benchmarks. Simulator tests don't certify physical
haptic feel, production APNs delivery, microphone or camera interruptions, iPhone
frame rate, or Siri's spoken phrase routing.

## App Store builds

Use a stable Xcode toolchain accepted by App Store Connect for public releases.
The standard iOS 18+ Shortcuts integration remains enabled.
Stable builds omit the preview-only `Skills.skillsbundle` resource and custom
`ToolIntent` conformances by default. A compiler version check is insufficient:
Xcode 27.2 ships Swift 6.4.2 without the preview's `ToolIntent` API. For internal
Siri preview builds, use Xcode 27.3 beta and the explicit opt-in command above.

Public App Store builds use the App Store for updates. The in-app TestFlight
update notice is enabled for sandbox-receipt beta builds and Debug QA builds.
The privacy policy is available before sign-in and in Settings.

## Release

The upload checklist, including how to choose the build number, is in
[`.github/RELEASING.md`](../../.github/RELEASING.md). Keep `release.json`'s version
in sync with this workspace's `package.json`, and regenerate the project after
changing it.

The v0.0.16 App Store submission uses build 67, archived with stable Xcode 27.1
and submitted for review on November 10, 2026. Recheck both builds and build uploads
before choosing another build number.

The v0.0.17 candidate selects build 68, verified unused in both builds and uploads
at preparation. Public TestFlight 0.0.16 (66) is valid, approved and available to
the existing public group, and the notice advertises that build. The separate
App Store build 67 review continues independently. Recheck both Apple inventories
immediately before uploading the candidate.

### In-app update notice

In TestFlight and Debug builds, the home-screen Update badge and the notice at
the top of Settings open the OpenTeam public beta in TestFlight, with the HTTPS
invitation as a fallback.
The app checks `https://openteam.so/ios-update.json` on launch, on returning to
the foreground (at most once every 15 minutes), and every six hours while active.
It compares both the marketing version and build number, independently of the
self-hosted server. Offline checks retain the last successfully fetched release.

After confirming a build is available to the **public TestFlight group**, update
`apps/landing/public/ios-update.json` and deploy the landing site:

```json
{
  "release": {
    "version": "0.0.12",
    "buildNumber": "62",
    "bundleIdentifier": "dev.openbot.mobile"
  }
}
```

Use the version and build number Apple has made available, not a pending archive.
`{"release": null}` advertises no build; set it back to null to withdraw a notice.
Opening TestFlight keeps the notice visible until a new app build is installed or
the published notice is withdrawn.

### Sign with your own team

The Release configuration takes its bundle ID and `DEVELOPMENT_TEAM` from
`release.json`, so set `teamIdentifier` to your Apple Developer team and
`bundleIdentifier` to an App ID your team owns, then run
`python3 apps/ios/scripts/generate-project.py`. There is no separate Release scheme:
archiving the `OpenTeamNative` scheme uses the Release configuration. Distribute the
archive through Organizer.

The app and its `OpenTeamNotifications`, `OpenTeamShare` and `OpenTeamCalls` extensions
each need a matching provisioning profile; their App IDs are the bundle ID, plus
`.notifications`, `.share` and `.calls`. To pin profiles, set the
`APP_PROVISIONING_PROFILE`, `EXTENSION_PROVISIONING_PROFILE`,
`SHARE_PROVISIONING_PROFILE` and `CALLS_PROVISIONING_PROFILE` build settings. The share
extension needs no capabilities beyond the team's Keychain access group, and the calls
extension needs none at all. The TestFlight job (`scripts/ci-testflight.sh`) reads the
four profiles from the `IOS_APP_PROFILE_BASE64`, `IOS_EXTENSION_PROFILE_BASE64`,
`IOS_SHARE_PROFILE_BASE64` and `IOS_CALLS_PROFILE_BASE64` secrets.

## Calls

A call with a Bot runs the desktop's call engine (`packages/live`, bundled as
`Sources/App/Resources/LiveCall.js` by `scripts/export-live-call.ts`) inside the app, in
JavaScriptCore (`Sources/App/LiveCallRuntime.swift`). The engine decides what the call
does; native code does everything else:

- `LiveCallMedia.swift` makes the WebRTC connection to the voice, captures the
  microphone and plays the voice, with the WebRTC framework (a pinned Swift package).
  The engine drives it through messages, as it would a browser's `RTCPeerConnection`
  (`scripts/live-call-media.ts`).
- `LiveCallSystem.swift` makes the call one the phone knows about, with CallKit: the
  system's call screen on the Lock Screen and in the Dynamic Island, its mute and hang
  up, a car's and a headset's buttons, a place in Recents (picking a call there calls
  the Bot again), and a turn with other calls, which can hold this one. On hold neither
  side hears the other; a result that lands meanwhile is told once the caller is back.
  A call that moves to another Bot stays the same call to the phone, still muted or on
  hold if it was. CallKit needs the `voip` background mode. It is left out where it isn't allowed (mainland China)
  and in the simulator, which has no call screen; calls work the same there without it.
- `LiveCall.swift` draws the call in the app and owns everything private: the engine
  never sees the owner token and reaches only the few endpoints a call uses.

A call carries on after you leave the app or lock the phone: the engine and the sound
are in the app's own process, which the `audio` background mode keeps running. The call
also shows as a Live Activity in the Dynamic Island and on the Lock Screen, with the
Bot, the call's length, mute and hang up, and what the Bot's agent is working on.
Tapping it opens the call's chat. `Sources/App/LiveCallActivity.swift` starts and
updates the activity; the `OpenTeamCalls` widget extension (`CallActivity/`) draws it,
and its buttons are App Intents that the system runs in the app. People can turn Live
Activities off for the app in Settings; calls work the same without them.

CallKit and the phone's audio can't be tried in the simulator: it has no call screen,
so its call service hangs up every call at once. `scripts/live-call.test.ts` covers the
engine outside a browser and its side of the native connection, and
`Tests/SystemTests/LiveCallRuntimeTests.swift` the bundled engine in the app.

## Product boundaries

Voice notes are transcribed, added to any draft text and sent. Re-auth clears local
account data and returns to sign-in. Push notifications are delivered through APNs
only. Moving the source directory does not change app identity or data.
