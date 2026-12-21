import AVFoundation
import Observation
import SwiftUI
import UIKit
import WebKit

/// Live calls on iOS: a full-duplex voice call with a Bot. The call itself (WebRTC to the voice, the echo-cancelled
/// microphone, handoffs to the Bot's agent and its results) is the desktop's call engine, bundled as
/// `LiveCall.html` and run in a hidden web view, so both apps make the same call. Native code draws the call (a card
/// floating over the chat) and owns everything private: the owner token never enters WebKit, and the engine reaches only the few endpoints a call uses.
@MainActor @Observable final class LiveCallEngine: NSObject {
  struct Line: Decodable, Equatable, Hashable {
    let who: String
    let text: String
  }
  struct State: Decodable, Equatable {
    var status = "idle"
    var botId: String?
    var botName: String?
    var startedAt: Double?
    var muted = false
    var speaking = false
    var listening = false
    var transcript: [Line] = []
    var note: String?
    var provider: String?
    var error: String?
    /// What the call has handed to the agent so far, oldest first.
    var work: [Work] = []
    var active: Bool { status == "connecting" || status == "live" || status == "reconnecting" }
  }
  struct Work: Decodable, Equatable, Identifiable {
    let id: String
    var title: String
    /// Milliseconds since 1970, like `startedAt`.
    var startedAt: Double
    /// When its result landed in the chat (nil while the agent has it), and the message it landed as.
    var landedAt: Double?
    var messageId: String?
  }
  /// What the engine offers to pick from (its own lists, so both apps match).
  struct Options: Decodable, Equatable {
    var voices: [String: [String]] = [:]
    var speeds: [Speed] = []
    var languages: [String] = []
    struct Speed: Decodable, Equatable, Hashable {
      let value: Double
      let label: String
    }
  }

  static let shared = LiveCallEngine()

  private(set) var state = State()
  /// The call that just ended, held on screen for a moment as "Call ended", and how long it ran ("4:58").
  private(set) var ended: State?
  private(set) var endedLength: String?
  private(set) var options = Options()
  private(set) var bot: Bot?
  /// The caller folded the card down to its top row (no captions or settings) in the call's own chat.
  var collapsed = false
  /// Anywhere else the card stays folded, out of the way, unless the caller opens it there.
  private var peeking = false
  /// The card shows the call's settings in place of its captions.
  var showsSettings = false
  /// Where the open chat wants the card (see `LiveCallAnchor`), in screen coordinates; nil with no chat open.
  private(set) var anchor: CGRect?
  @ObservationIgnored private var anchorOwner: UUID?
  /// The Bot whose chat is open, if one is.
  private var anchorBot: String?
  private var atHome: Bool { anchorBot != nil && anchorBot == state.botId }
  var folded: Bool {
    get { atHome ? collapsed : !peeking }
    set { if atHome { collapsed = newValue } else { peeking = !newValue } }
  }
  /// How loud each side is right now (RMS, 0 to about 0.3). Not observed: the waveform reads it every frame.
  struct Levels {
    var voice = 0.0
    var mic = 0.0
  }
  @ObservationIgnored private(set) var levels = Levels()
  @ObservationIgnored private let sound = LiveCallSound()
  /// The call's sound as of this frame, for the waveform and what moves with the voice.
  func heard(at date: Date) -> LiveCallSound {
    sound.step(to: date, levels: levels, status: state.status, muted: state.muted)
    return sound
  }
  /// A call is up, has just ended, or failed to start: the card is on screen.
  var showsCard: Bool { state.active || state.status == "error" || ended != nil }
  /// The web view the engine runs in, made at the first call; `LiveCallHost` keeps it in the window so its audio and
  /// timers run.
  private(set) var webView: WKWebView?
  @ObservationIgnored private var api: API?
  @ObservationIgnored private var ready = false
  @ObservationIgnored private var queued: [String] = []

  private static let voiceKey = "live.voice."
  private static let speedKey = "live.speed"
  private static let languageKey = "live.language"
  private static let engineKey = "live.engine"

  private func prepare() {
    guard webView == nil else { return }
    let configuration = WKWebViewConfiguration()
    configuration.allowsInlineMediaPlayback = true
    configuration.mediaTypesRequiringUserActionForPlayback = []
    configuration.websiteDataStore = .nonPersistent()
    configuration.userContentController.add(LiveCallMessages(owner: self), name: "live")
    let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
    webView.isUserInteractionEnabled = false
    webView.alpha = 0.01
    webView.uiDelegate = self
    webView.navigationDelegate = self
    self.webView = webView
    load()
  }

  private func load() {
    ready = false
    guard let webView, let url = Bundle.main.url(forResource: "LiveCall", withExtension: "html"),
      let html = try? String(contentsOf: url, encoding: .utf8)
    else { return }
    // An https base makes the document a secure context, which WebRTC and the microphone need. It never loads
    // anything from there: server requests go through native, media goes straight to the voice.
    webView.loadHTMLString(html, baseURL: URL(string: "https://live.openteam.invalid/"))
  }

  // MARK: Calls

  func start(_ bot: Bot, api: API) {
    guard !state.active || state.botId != bot.id else {
      folded = false
      return
    }
    self.api = api
    self.bot = bot
    ended = nil
    collapsed = false
    peeking = false
    showsSettings = false
    prepare()
    state = State(status: "connecting", botId: bot.id, botName: bot.name)
    Task {
      // Recording permission first, so the engine's microphone request doesn't wait on the system prompt.
      let granted = await AVAudioApplication.requestRecordPermission()
      guard granted else {
        state = State(status: "error", botId: bot.id, botName: bot.name,
          error: "Allow microphone access for OpenTeam in Settings to make calls.")
        return
      }
      configureAudioSession()
      sendPreferences()
      let values = UserDefaults.standard.dictionary(forKey: Self.engineKey) as? [String: String] ?? [:]
      call("start", [
        "id": bot.id, "name": bot.name, "dmChannelId": bot.dmChannelId, "conversationId": bot.conversationId,
      ], values)
    }
  }

  func end() { call("end") }

  func dismissError() {
    call("dismiss")
    state = State()
  }

  /// A chat's anchor moved, or went away (nil). The newest chat on screen owns the card's place.
  func place(_ owner: UUID, _ frame: CGRect?, botId: String? = nil) {
    if let frame {
      if anchorOwner != owner { peeking = false }
      anchorOwner = owner
      if anchor != frame { anchor = frame }
      if anchorBot != botId { anchorBot = botId }
    } else if anchorOwner == owner {
      anchorOwner = nil
      anchor = nil
      anchorBot = nil
      peeking = false
    }
  }

  func setMuted(_ muted: Bool) { call("mute", muted) }

  // MARK: Preferences (this device's; the engine reads them at the start of each call, and a voice or pace picked
  // mid-call applies right away)

  static func voice(for provider: String) -> String? {
    UserDefaults.standard.string(forKey: voiceKey + provider)
  }
  static var speed: Double {
    let value = UserDefaults.standard.double(forKey: speedKey)
    return value > 0 ? value : 1
  }
  static var language: String? { UserDefaults.standard.string(forKey: languageKey) }

  func setVoice(_ voice: String, for provider: String) {
    UserDefaults.standard.set(voice, forKey: Self.voiceKey + provider)
    sendPreferences()
  }
  func setSpeed(_ speed: Double) {
    UserDefaults.standard.set(speed, forKey: Self.speedKey)
    sendPreferences()
  }
  func setLanguage(_ language: String?) {
    UserDefaults.standard.set(language, forKey: Self.languageKey)
    sendPreferences()
  }

  private func sendPreferences() {
    var voices: [String: String] = [:]
    for provider in ["openai", "gemini"] { voices[provider] = Self.voice(for: provider) }
    call("preferences", ["voice": voices, "speed": Self.speed, "language": Self.language ?? NSNull()] as [String: Any])
  }

  private func configureAudioSession() {
    // A call: both directions at once, voice processing, the speaker unless headphones are in.
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playAndRecord, mode: .voiceChat,
      options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
    try? session.setActive(true)
  }

  // MARK: Engine bridge

  private func call(_ method: String, _ arguments: Any...) {
    guard let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.fragmentsAllowed]),
      let json = String(data: data, encoding: .utf8)
    else { return }
    let script = "window.openteamLive.\(method)(...\(json))"
    if ready, let webView { webView.evaluateJavaScript(script) } else if webView != nil { queued.append(script) }
  }

  fileprivate func received(_ body: [String: Any]) {
    switch body["type"] as? String {
    case "ready":
      ready = true
      if let raw = body["options"],
        let data = try? JSONSerialization.data(withJSONObject: raw),
        let options = try? JSONDecoder().decode(Options.self, from: data)
      { self.options = options }
      let pending = queued
      queued = []
      for script in pending { webView?.evaluateJavaScript(script) }
    case "state":
      guard let raw = body["state"], let data = try? JSONSerialization.data(withJSONObject: raw),
        let next = try? JSONDecoder().decode(State.self, from: data)
      else { return }
      let previous = state
      state = next
      if previous.active && next.status == "idle" {
        levels = Levels()
        sound.reset()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        // Like a phone call: the card says the call ended, then leaves. (One that never got through just leaves.)
        guard let startedAt = previous.startedAt else { return }
        ended = previous
        endedLength = clockLength(Date().timeIntervalSince1970 - startedAt / 1000)
        Task {
          try? await Task.sleep(for: .seconds(1.3))
          if self.ended == previous { self.ended = nil }
        }
      }
    case "levels":
      levels = Levels(voice: body["voice"] as? Double ?? 0, mic: body["mic"] as? Double ?? 0)
    case "request":
      guard let id = body["id"] as? Int, let method = body["method"] as? String,
        let path = body["path"] as? String
      else { return }
      let payload = (body["body"] as? String)?.data(using: .utf8)
      Task { await respond(id: id, method: method, path: path, body: payload) }
    case "store":
      guard let key = body["key"] as? String, let value = body["value"] as? String else { return }
      var values = UserDefaults.standard.dictionary(forKey: Self.engineKey) as? [String: String] ?? [:]
      values[key] = value
      UserDefaults.standard.set(values, forKey: Self.engineKey)
    case "speed":
      // The caller asked on the call for another pace: it sticks, like picking it here.
      if let value = body["value"] as? Double { UserDefaults.standard.set(value, forKey: Self.speedKey) }
    case "log":
      #if DEBUG
        print("[live]", body["message"] as? String ?? "")
      #endif
    default:
      break
    }
  }

  private func clockLength(_ seconds: Double) -> String {
    let seconds = max(0, Int(seconds))
    return String(format: "%d:%02d", seconds / 60, seconds % 60)
  }

  /// The endpoints a call uses, and nothing else, may be reached with the owner's token.
  static func allowed(method: String, path: String) -> Bool {
    let id = "[A-Za-z0-9_-]+"
    let routes: [(String, String)] = [
      ("GET", "/api/v0/server-settings/live"),
      ("GET", "/api/v0/bots"),
      ("POST", "/api/v0/bots/\(id)/live-session"),
      ("POST", "/api/v0/conversations/\(id)/messages"),
      ("GET", "/api/v0/channels/\(id)/history"),
      ("GET", "/api/v0/channels/\(id)/client-state"),
      ("GET", "/api/v0/search"),
      ("GET", "/api/v0/channel-messages/\(id)/context"),
    ]
    return routes.contains { route in
      route.0 == method && path.range(of: "^\(route.1)$", options: .regularExpression) != nil
    }
  }

  private func respond(id: Int, method: String, path: String, body: Data?) async {
    var reply: [String: Any] = ["ok": false, "status": 0, "body": ""]
    if let components = URLComponents(string: path), let api,
      Self.allowed(method: method, path: components.path)
    {
      var query: [String: String] = [:]
      for item in components.queryItems ?? [] { query[item.name] = item.value ?? "" }
      do {
        let (data, response) = try await api.raw(
          components.path, method: method, data: body, query: query, timeout: 30)
        reply = ["ok": true, "status": response.statusCode, "body": String(decoding: data, as: UTF8.self)]
      } catch let error as APIError {
        let message = error.errorDescription ?? "The request failed."
        let json = (try? JSONSerialization.data(withJSONObject: ["error": ["message": message]]))
          .map { String(decoding: $0, as: UTF8.self) } ?? ""
        reply = ["ok": false, "status": error.status, "body": json]
      } catch {
        reply = ["ok": false, "status": 0, "body": ""]
      }
    } else {
      reply["status"] = 403
    }
    call("respond", id, reply)
  }
}

extension LiveCallEngine: WKUIDelegate, WKNavigationDelegate {
  /// The engine's own document asks for the microphone once a call starts (the app already holds the permission).
  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
  ) {
    decisionHandler(type == .microphone && origin.host == "live.openteam.invalid" ? .grant : .deny)
  }
  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    // Only the bundled document itself.
    decisionHandler(navigationAction.navigationType == .other && navigationAction.targetFrame?.isMainFrame == true ? .allow : .cancel)
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    if state.active { state = State(status: "error", botId: state.botId, botName: state.botName, error: "The call dropped.") }
    load()
  }
}

@MainActor private final class LiveCallMessages: NSObject, WKScriptMessageHandler {
  weak var owner: LiveCallEngine?
  init(owner: LiveCallEngine) { self.owner = owner }
  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard let body = message.body as? [String: Any] else { return }
    owner?.received(body)
  }
}

/// Keeps the engine's web view in the window (hidden), so its audio plays and its timers run while the app is open.
private struct LiveCallHost: UIViewRepresentable {
  let webView: WKWebView?
  func makeUIView(context: Context) -> UIView {
    let view = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    view.isUserInteractionEnabled = false
    return view
  }
  func updateUIView(_ uiView: UIView, context: Context) {
    if let webView, webView.superview !== uiView { uiView.addSubview(webView) }
  }
}

/// At the app's root: hosts the call engine and floats the call's card over whatever is open.
struct LiveCallPresenter: ViewModifier {
  @Bindable var engine = LiveCallEngine.shared
  /// The root's place on screen; the card is placed from a chat's anchor, which is in screen coordinates.
  @State private var root = CGRect.zero
  func body(content: Content) -> some View {
    content
      .background {
        LiveCallHost(webView: engine.webView).frame(width: 1, height: 1).allowsHitTesting(false)
          .accessibilityHidden(true)
      }
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { root = $0 }
      // Only the card itself, so nothing else here can take a touch meant for the app under it.
      .overlay(alignment: .topLeading) {
        ZStack(alignment: .topLeading) {
          if engine.showsCard {
            // Under the open chat's header; with no chat open, under the navigation bar.
            let column = engine.anchor
              ?? CGRect(x: root.minX, y: root.minY + LiveCallCard.barHeight, width: root.width, height: 0)
            let width = max(0, min(column.width - 2 * LiveCallCard.margin, LiveCallCard.maxWidth))
            LiveCallCard()
              .frame(width: width)
              .offset(x: column.midX - root.minX - width / 2, y: column.minY - root.minY + LiveCallCard.gap)
              .transition(.modifier(active: LiveCallDrop(away: true), identity: LiveCallDrop(away: false)))
          }
        }
        .animation(.spring(duration: 0.46, bounce: 0.3), value: engine.showsCard)
      }
  }
}

/// Where the call's card goes in a chat: just under its header, centered on the chat's column. During a call it keeps
/// room for the folded card, so the card never hides a short chat's messages for good; the captions open over the chat.
struct LiveCallAnchor: View {
  /// The Bot this chat is with, when it's a Bot's own chat: the card opens its captions there.
  var botId: String?
  @Bindable var engine = LiveCallEngine.shared
  @State private var id = UUID()
  var body: some View {
    Color.clear.frame(height: engine.showsCard ? LiveCallCard.foldedHeight + 2 * LiveCallCard.gap : 0)
      .frame(maxWidth: .infinity)
      // The chat makes room as the card arrives, and takes it back as it goes.
      .animation(.liveSettle, value: engine.showsCard)
      // Only where the card hangs from: the room below it is changing size while it animates.
      .onGeometryChange(for: CGRect.self) {
        let frame = $0.frame(in: .global)
        return CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: 0)
      } action: { engine.place(id, $0, botId: botId) }
      .onChange(of: botId) { _, botId in if let anchor = engine.anchor { engine.place(id, anchor, botId: botId) } }
      .onDisappear { engine.place(id, nil) }
      .accessibilityHidden(true)
  }
}

// MARK: - The call card

private func clock(_ seconds: Double) -> String {
  let seconds = max(0, Int(seconds))
  return String(format: "%d:%02d", seconds / 60, seconds % 60)
}

/// The call's motion: `pop` overshoots a little (things arriving, things pressed), `settle` barely does (things moving
/// or changing size).
private extension Animation {
  static let livePop = Animation.spring(duration: 0.42, bounce: 0.34)
  static let liveSettle = Animation.spring(duration: 0.4, bounce: 0.14)
}

/// The call, floating over the chat it's about (the chat stays usable under it): who's talking as a waveform, the
/// call's settings, mute and hang-up, and under them what's being said. The handle folds it down to the top row.
struct LiveCallCard: View {
  static let margin: CGFloat = 12
  static let maxWidth: CGFloat = 430
  static let barHeight: CGFloat = 52
  static let gap: CGFloat = 4
  private static let rowHeight: CGFloat = 68
  private static let handleHeight: CGFloat = 16
  static let foldedHeight = rowHeight + handleHeight

  @Bindable var engine = LiveCallEngine.shared
  @Environment(\.colorScheme) private var scheme
  /// How far a finger has pulled the card; it gives a little before it folds or opens.
  @GestureState private var pull: CGFloat = 0
  @State private var shakes = 0.0

  /// The call on screen: the one running, or the one that just ended, for a moment.
  private var shown: LiveCallEngine.State {
    guard engine.state.status == "idle", var ended = engine.ended else { return engine.state }
    ended.status = "ended"
    ended.speaking = false
    ended.listening = false
    return ended
  }

  var body: some View {
    let state = shown
    let color = Color(hex: engine.bot?.color ?? "FD6A3A")
    let name = state.botName ?? engine.bot?.name ?? "Bot"
    // Captions once something's been said; until then the card is just its top row.
    let unfolds = state.active && (engine.showsSettings || !state.transcript.isEmpty)
    let open = unfolds && !engine.folded
    let shape = RoundedRectangle(cornerRadius: 30, style: .continuous)
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        LiveCallFace(engine: engine, color: color)
        activity(state, color: color).frame(maxWidth: .infinity, alignment: .leading)
        controls(state)
      }
      .padding(.leading, 16).padding(.trailing, 12).frame(height: Self.rowHeight)
      if open {
        VStack(spacing: 0) {
          hairline.frame(height: 0.5)
          ZStack(alignment: .top) {
            if engine.showsSettings {
              LiveCallOptions(engine: engine).transition(.blurReplace)
            } else {
              LiveCallCaptions(
                lines: state.transcript.map { LiveCaption(caller: $0.who == "caller", text: $0.text) },
                botName: name, live: true
              ).accessibilityIdentifier("live-transcript").transition(.blurReplace)
            }
          }
        }
        .transition(.opacity.combined(with: .offset(y: -8)))
      }
      if unfolds { handle.transition(.opacity) }
    }
    .background(shape.fill(scheme == .dark ? Color(white: 0.13) : Color.white))
    .clipShape(shape)
    .overlay(shape.strokeBorder(hairline, lineWidth: 0.5))
    .shadow(color: .black.opacity(scheme == .dark ? 0.5 : 0.13), radius: 20, y: 8)
    // The bot's voice lights the card from underneath.
    .background { LiveCallGlow(engine: engine, color: color) }
    .contentShape(shape)
    .offset(y: pull == 0 ? 0 : max(-10, min(14, pull / 5)))
    .modifier(LiveCallShake(animatableData: shakes))
    // Pull it up to fold it away, down to bring the captions back.
    .gesture(
      DragGesture(minimumDistance: 10)
        .updating($pull) { drag, pull, _ in pull = drag.translation.height }
        .onEnded { drag in
          let far = drag.predictedEndTranslation.height
          guard unfolds, abs(far) > 28, abs(drag.translation.height) > abs(drag.translation.width) else { return }
          engine.folded = far < 0
        }
    )
    .animation(.liveSettle, value: open)
    .animation(.liveSettle, value: unfolds)
    .animation(.liveSettle, value: engine.showsSettings)
    .animation(.liveSettle, value: state.status)
    .animation(.liveSettle, value: state.note)
    .animation(.spring(duration: 0.3, bounce: 0.3), value: pull)
    .onChange(of: state.status) { _, status in
      if status == "error" { withAnimation(.linear(duration: 0.45)) { shakes += 1 } }
    }
    .sensoryFeedback(trigger: state.status) { old, new in
      switch (old, new) {
      case (_, "live") where old != "live": .impact(weight: .medium)
      case (_, "error"): .error
      case (_, "ended"): .impact(weight: .light)
      default: nil
      }
    }
    .sensoryFeedback(.selection, trigger: state.muted)
    .sensoryFeedback(.selection, trigger: engine.showsSettings)
    .sensoryFeedback(.impact(flexibility: .soft), trigger: engine.folded)
    .accessibilityElement(children: .contain).accessibilityLabel("Call with \(name)")
  }

  private var hairline: Color { scheme == .dark ? Color.white.opacity(0.12) : Color.black.opacity(0.09) }

  /// Between the Bot and the buttons: the waveform and the call's length, or what the call has to say in words.
  @ViewBuilder private func activity(_ state: LiveCallEngine.State, color: Color) -> some View {
    ZStack(alignment: .leading) {
      switch state.status {
      case "error":
        Text(state.error ?? "The call ended.").font(.system(size: 14)).foregroundStyle(NativePalette.text)
          .lineLimit(2).minimumScaleFactor(0.85).transition(.blurReplace)
      case "ended":
        Text("Call ended" + (engine.endedLength.map { " · " + $0 } ?? "")).font(.system(size: 15).monospacedDigit())
          .foregroundStyle(NativePalette.muted).transition(.blurReplace)
      default:
        if let note = state.note {
          // The call saying what it's doing (changing voice, moving to another Bot).
          Text(note).font(.system(size: 14)).foregroundStyle(NativePalette.muted).lineLimit(1)
            .transition(.blurReplace)
        } else {
          HStack(spacing: 10) {
            LiveCallWave(engine: engine, color: color).opacity(state.muted ? 0.45 : 1)
            ZStack(alignment: .trailing) {
              if state.status == "live" {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                  let time = clock(context.date.timeIntervalSince1970 - (state.startedAt ?? 0) / 1000)
                  Text(time).font(.system(size: 13).monospacedDigit()).foregroundStyle(NativePalette.muted)
                    .contentTransition(.numericText()).animation(.liveSettle, value: time).fixedSize()
                }.transition(.blurReplace)
              } else {
                Text(state.status == "reconnecting" ? "Reconnecting…" : "Connecting…")
                  .font(.system(size: 14)).foregroundStyle(NativePalette.muted).fixedSize()
                  .transition(.blurReplace)
              }
            }
          }.transition(.blurReplace)
        }
      }
    }.accessibilityIdentifier("live-status")
  }

  @ViewBuilder private func controls(_ state: LiveCallEngine.State) -> some View {
    if state.status == "error" {
      Button("Dismiss") { engine.dismissError() }
        .font(.system(size: 14, weight: .medium)).foregroundStyle(NativePalette.text)
        .padding(.horizontal, 14).frame(height: 36)
        .background(Capsule().strokeBorder(hairline, lineWidth: 1))
        .buttonStyle(LiveCallPress()).accessibilityIdentifier("live-dismiss")
        .transition(.opacity.combined(with: .scale(scale: 0.9)))
    } else {
      let settings = engine.showsSettings && !engine.folded
      HStack(spacing: 8) {
        LiveCallControl(label: settings ? "Hide settings" : "Show settings", on: settings) {
          // From the folded card, the gear opens it on the settings.
          engine.showsSettings = engine.folded ? true : !engine.showsSettings
          engine.folded = false
        } symbol: {
          Image(systemName: "gearshape").rotationEffect(.degrees(settings ? 90 : 0)).animation(.livePop, value: settings)
        }.accessibilityIdentifier("live-settings")
        LiveCallControl(label: state.muted ? "Unmute" : "Mute", on: state.muted) {
          engine.setMuted(!state.muted)
        } symbol: {
          Image(systemName: state.muted ? "mic.slash" : "mic").contentTransition(.symbolEffect(.replace.downUp))
        }.disabled(state.status != "live").accessibilityIdentifier("live-mute")
        Button { engine.end() } label: {
          Image(systemName: "xmark").font(.system(size: 17, weight: .semibold)).foregroundStyle(.white)
            .frame(width: 44, height: 44).background(Circle().fill(Color(red: 0.86, green: 0.21, blue: 0.31)))
        }.buttonStyle(LiveCallPress()).accessibilityLabel("Hang up").accessibilityIdentifier("live-end")
      }
      // Once the call is over the controls step back and "Call ended" has the card to itself.
      .disabled(!state.active).opacity(state.active ? 1 : 0).scaleEffect(state.active ? 1 : 0.88, anchor: .trailing)
      .transition(.opacity.combined(with: .scale(scale: 0.9)))
    }
  }

  private var handle: some View {
    Button { engine.folded.toggle() } label: {
      Capsule().fill(NativePalette.muted.opacity(pull == 0 ? 0.4 : 0.65))
        .frame(width: pull == 0 ? 36 : 46, height: 4.5)
        .frame(maxWidth: .infinity).frame(height: Self.handleHeight, alignment: .top).contentShape(Rectangle())
    }
    .buttonStyle(LiveCallPress(scale: 0.8)).accessibilityLabel(engine.folded ? "Show captions" : "Hide captions")
    .accessibilityIdentifier("live-handle")
  }
}

/// A springy press, for everything on the card that's pressed.
private struct LiveCallPress: ButtonStyle {
  var scale: CGFloat = 0.88
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.scaleEffect(configuration.isPressed ? scale : 1)
      .animation(configuration.isPressed ? .easeOut(duration: 0.09) : .livePop, value: configuration.isPressed)
  }
}

/// One of the card's round buttons; filled while its thing is on (settings open, the microphone muted).
private struct LiveCallControl<Symbol: View>: View {
  let label: String
  let on: Bool
  let action: () -> Void
  @ViewBuilder let symbol: Symbol
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    Button(action: action) {
      symbol.font(.system(size: 17, weight: .regular))
        .foregroundStyle(on ? (scheme == .dark ? Color.black : Color.white) : NativePalette.text)
        .frame(width: 44, height: 44)
        .background(Circle().fill(on ? NativePalette.text : (scheme == .dark ? Color.white.opacity(0.07) : .white)))
        .overlay(
          Circle().strokeBorder(
            scheme == .dark ? Color.white.opacity(0.12) : Color.black.opacity(0.1), lineWidth: on ? 0 : 1))
        .opacity(enabled ? 1 : 0.45)
        .contentShape(Circle())
        .animation(.easeOut(duration: 0.18), value: on)
        .animation(.easeOut(duration: 0.2), value: enabled)
    }.buttonStyle(LiveCallPress()).accessibilityLabel(label).accessibilityAddTraits(on ? .isSelected : [])
  }
}

/// A call that fails gets a short shake, like a wrong passcode.
private struct LiveCallShake: GeometryEffect {
  var animatableData: Double
  func effectValue(size: CGSize) -> ProjectionTransform {
    let turn = animatableData - animatableData.rounded(.down)
    return ProjectionTransform(CGAffineTransform(translationX: 7 * sin(turn * .pi * 5) * (1 - turn), y: 0))
  }
}

/// The card's way in and out: it drops from the header, coming into focus, and goes back up.
struct LiveCallDrop: ViewModifier {
  let away: Bool
  func body(content: Content) -> some View {
    content.scaleEffect(away ? 0.86 : 1, anchor: .top).offset(y: away ? -16 : 0).blur(radius: away ? 7 : 0)
      .opacity(away ? 0 : 1)
  }
}

/// The call's sound, eased and remembered, for the waveform and whatever else moves with the voice. One per engine;
/// whoever draws a frame steps it to that frame's time.
@MainActor final class LiveCallSound {
  struct Moment {
    var voice = 0.0
    var mic = 0.0
    var loud: Bool { voice > 0.1 || mic > 0.12 }
  }
  static let sampleSeconds = 0.062
  /// Newest last: each a moment of the call, how loud the Bot was and the caller.
  private(set) var past: [Moment] = []
  /// The moment being heard, still changing.
  private(set) var now = Moment()
  /// How far the wave has glided toward its next moment (0…1).
  private(set) var phase = 0.0
  /// The call is up (0…1, eased), or still dialing.
  private(set) var live = 0.0
  private(set) var dialing = 0.0
  /// The Bot's voice (0…1, eased), for the glow and the face.
  private(set) var glow = 0.0
  private var sounding = 0
  private var last: Date?

  /// RMS level → 0…1, so quiet speech still moves the bars and loud speech doesn't clip them flat.
  private func loudness(_ rms: Double) -> Double { min(1, (max(0, rms) * 7).squareRoot()) }
  nonisolated static func ramp(_ value: Double, _ from: Double, _ to: Double) -> Double {
    let t = min(1, max(0, (value - from) / (to - from)))
    return t * t * (3 - 2 * t)
  }

  func step(to date: Date, levels: LiveCallEngine.Levels, status: String, muted: Bool) {
    let dt = min(0.08, date.timeIntervalSince(last ?? date))
    guard last == nil || dt > 0 else { return }
    last = date
    let up = status == "live"
    // Quick to rise with a syllable, slower to fall, as a voice trails off.
    func toward(_ from: Double, _ to: Double) -> Double {
      from + (to - from) * (1 - exp(-dt / (to > from ? 0.034 : 0.15)))
    }
    now.voice = toward(now.voice, up ? loudness(levels.voice) : 0)
    now.mic = toward(now.mic, up && !muted ? loudness(levels.mic) : 0)
    live += ((up ? 1 : 0) - live) * (1 - exp(-dt / 0.17))
    let dial = status == "connecting" || status == "reconnecting"
    dialing += ((dial ? 1 : 0) - dialing) * (1 - exp(-dt / 0.17))
    // Silence doesn't scroll: a line of dots moving for nothing is noise.
    if up, sounding > 0 || now.loud { phase += dt / Self.sampleSeconds }
    while phase >= 1 {
      phase -= 1
      past.append(now)
      if now.loud { sounding += 1 }
    }
    while past.count > 110 { if past.removeFirst().loud { sounding -= 1 } }
    let speaking = up && now.voice >= now.mic ? Self.ramp(now.voice, 0.08, 0.5) : 0
    glow += (speaking - glow) * (1 - exp(-dt / 0.12))
    if glow < 0.004 { glow = 0 }
  }

  func reset() {
    past = []
    now = Moment()
    phase = 0
    sounding = 0
    glow = 0
  }
}

/// What the call sounds like, gliding right to left: the Bot's voice as bars in its color, the caller's as a low
/// ripple, silence as a dotted line that holds still. Before the call is up, a pulse runs along the dots.
private struct LiveCallWave: View {
  let engine: LiveCallEngine
  let color: Color
  @Environment(\.accessibilityReduceMotion) private var still
  private static let bar: CGFloat = 3
  private static let step: CGFloat = 5.5
  var body: some View {
    TimelineView(.animation) { context in
      let sound = engine.heard(at: context.date)
      let past = sound.past
      let now = sound.now
      let glide = still ? 0 : sound.phase
      let live = sound.live
      let dialing = sound.dialing
      let time = context.date.timeIntervalSinceReferenceDate
      let quiet = NativePalette.muted
      let bar = Self.bar
      let step = Self.step
      Canvas { canvas, size in
        func draw(_ x: CGFloat, _ moment: LiveCallSound.Moment, _ alpha: Double) {
          let speaking = moment.voice >= moment.mic ? LiveCallSound.ramp(moment.voice, 0.08, 0.22) : 0
          let hearing = moment.mic > moment.voice ? LiveCallSound.ramp(moment.mic, 0.1, 0.24) : 0
          let tall = bar + speaking * (4 + moment.voice * 25) + hearing * (2 + moment.mic * 9)
          let path = Path(
            roundedRect: CGRect(x: x, y: (size.height - tall) / 2, width: bar, height: tall),
            cornerRadius: bar / 2)
          if speaking < 1 {
            canvas.fill(path, with: .color(quiet.opacity(alpha * (1 - speaking) * (0.4 + hearing * 0.5))))
          }
          if speaking > 0 { canvas.fill(path, with: .color(color.opacity(alpha * speaking))) }
        }
        let slots = Int((size.width / step).rounded(.up)) + 2
        if live > 0.01 {
          // The moment being heard slides in at the trailing edge; the past keeps its shape.
          draw(size.width - bar + (1 - glide) * step, now, live)
          for back in 0..<slots {
            let moment = back < past.count ? past[past.count - 1 - back] : LiveCallSound.Moment()
            draw(size.width - bar - (CGFloat(back) + glide) * step, moment, live)
          }
        }
        if dialing > 0.01 {
          // Not up yet: a pulse runs along the dots.
          let at = still ? -1 : time.truncatingRemainder(dividingBy: 1.5) / 1.5 * 1.5 - 0.25
          for slot in 0..<slots {
            let x = size.width - bar - CGFloat(slot) * step
            let near = exp(-pow((x / max(1, size.width) - at) / 0.13, 2))
            let tall = bar + near * 11
            let path = Path(
              roundedRect: CGRect(x: x, y: (size.height - tall) / 2, width: bar, height: tall),
              cornerRadius: bar / 2)
            canvas.fill(path, with: .color(color.opacity(dialing * (0.3 + near * 0.7))))
          }
        }
      }
    }
    .frame(height: 36).frame(maxWidth: .infinity)
    // Its ends fade, so bars arrive and leave instead of popping.
    .mask(
      LinearGradient(
        stops: [
          .init(color: .clear, location: 0), .init(color: .black, location: 0.16),
          .init(color: .black, location: 0.95), .init(color: .clear, location: 1),
        ], startPoint: .leading, endPoint: .trailing)
    )
    .accessibilityHidden(true)
  }
}

/// The Bot on the card; its face swells a little with each word.
private struct LiveCallFace: View {
  let engine: LiveCallEngine
  let color: Color
  var body: some View {
    TimelineView(.animation) { context in
      RobotAvatar(color: color, size: 34).scaleEffect(1 + engine.heard(at: context.date).glow * 0.08)
    }.accessibilityHidden(true)
  }
}

/// The Bot's voice as light under the card.
private struct LiveCallGlow: View {
  let engine: LiveCallEngine
  let color: Color
  var body: some View {
    TimelineView(.animation) { context in
      RoundedRectangle(cornerRadius: 30, style: .continuous).fill(color)
        .padding(.horizontal, 34).padding(.top, 20).offset(y: 6).blur(radius: 20)
        .opacity(engine.heard(at: context.date).glow * 0.55)
    }.allowsHitTesting(false).accessibilityHidden(true)
  }
}

/// A line of a call, as its captions show it.
struct LiveCaption: Hashable {
  let caller: Bool
  let text: String
}

/// Words laid out the way text wraps, so each can arrive on its own.
private struct LiveWordFlow: Layout {
  var trailing = false
  var space: CGFloat = 4.4
  var leading: CGFloat = 2
  private func rows(_ width: CGFloat, _ subviews: Subviews) -> [(range: Range<Int>, width: CGFloat, height: CGFloat)] {
    var rows: [(range: Range<Int>, width: CGFloat, height: CGFloat)] = []
    var start = 0
    var used: CGFloat = 0
    var tall: CGFloat = 0
    for (index, subview) in subviews.enumerated() {
      let size = subview.sizeThatFits(.unspecified)
      if index > start, used + space + size.width > width {
        rows.append((start..<index, used, tall))
        start = index
        used = 0
        tall = 0
      }
      used += (index > start ? space : 0) + size.width
      tall = max(tall, size.height)
    }
    if start < subviews.count { rows.append((start..<subviews.count, used, tall)) }
    return rows
  }
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let rows = rows(proposal.width ?? .infinity, subviews)
    let height = rows.reduce(0) { $0 + $1.height } + leading * CGFloat(max(0, rows.count - 1))
    return CGSize(width: rows.map(\.width).max() ?? 0, height: height)
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var y = bounds.minY
    // The width given back is the one asked for, rounded to a pixel: a hair of slack keeps the same rows.
    for row in rows(bounds.width + 1, subviews) {
      var x = trailing ? bounds.maxX - row.width : bounds.minX
      for index in row.range {
        let size = subviews[index].sizeThatFits(.unspecified)
        subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
        x += size.width + space
      }
      y += row.height + leading
    }
  }
}

/// How a word (or a line) of the captions arrives: out of a blur.
private struct LiveCallHaze: ViewModifier {
  let on: Bool
  func body(content: Content) -> some View { content.blur(radius: on ? 4 : 0).opacity(on ? 0 : 1) }
}

/// What's being said: the caller's words on the right in gray, the Bot's on the left. It grows with the call up to a
/// few lines, then scrolls, keeping the newest in view. On a call (`live`) each word comes in as it's heard.
struct LiveCallCaptions: View {
  let lines: [LiveCaption]
  let botName: String
  var live = false
  var size: CGFloat = 16
  var maxHeight: CGFloat = 148
  @State private var height: CGFloat = 0
  /// Lines still short enough ago to be changing are laid out word by word.
  private static let flowing = 4
  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        if lines.isEmpty {
          Text("Nothing said yet").foregroundStyle(NativePalette.muted).frame(maxWidth: .infinity)
        }
        ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
          Group {
            if live, index >= lines.count - Self.flowing {
              let words = line.text.split(separator: " ")
              LiveWordFlow(trailing: line.caller, space: size * 0.275) {
                ForEach(Array(words.enumerated()), id: \.offset) { _, word in
                  Text(word).transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
                }
              }
              .animation(.easeOut(duration: 0.28), value: words.count)
            } else {
              Text(line.text).multilineTextAlignment(line.caller ? .trailing : .leading).lineSpacing(2)
            }
          }
          .foregroundStyle(line.caller ? NativePalette.muted : NativePalette.text)
          .frame(maxWidth: .infinity, alignment: line.caller ? .trailing : .leading)
          .padding(line.caller ? .leading : .trailing, 40)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel((line.caller ? "You" : botName) + ": " + line.text)
          .transition(.opacity.combined(with: .offset(y: 10)))
        }
      }
      .font(.system(size: size))
      .padding(.horizontal, 18).padding(.vertical, 14)
      .animation(.liveSettle, value: lines.count)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
    }
    .defaultScrollAnchor(.bottom)
    .scrollBounceBehavior(.basedOnSize)
    .scrollIndicators(.hidden)
    .frame(height: min(max(height, 48), maxHeight))
    // Older lines fade out under the top edge once there's more than fits.
    .mask(
      LinearGradient(
        stops: [
          .init(color: .black.opacity(height > maxHeight ? 0 : 1), location: 0),
          .init(color: .black, location: 0.16), .init(color: .black, location: 1),
        ], startPoint: .top, endPoint: .bottom)
    )
    .animation(.liveSettle, value: height)
  }
}

/// Voice, pace and language for calls on this device, in the card. A voice or pace picked during a call applies
/// right away.
struct LiveCallOptions: View {
  let engine: LiveCallEngine
  @State private var voice = ""
  @State private var speed = 1.0
  @State private var language = ""
  private var provider: String { engine.state.provider ?? "openai" }
  private func name(_ code: String) -> String { Locale.current.localizedString(forLanguageCode: code) ?? code }
  var body: some View {
    VStack(spacing: 0) {
      row("Voice") {
        Menu {
          Picker("Voice", selection: $voice) {
            ForEach(engine.options.voices[provider] ?? [], id: \.self) { name in
              Text(name.prefix(1).uppercased() + name.dropFirst()).tag(name)
            }
          }
        } label: { value(voice.prefix(1).uppercased() + voice.dropFirst()) }
          .accessibilityIdentifier("live-voice")
      }
      row("Speed") {
        Picker("Speed", selection: $speed) {
          ForEach(engine.options.speeds, id: \.self) { option in Text(option.label).tag(option.value) }
        }.pickerStyle(.segmented).labelsHidden().frame(maxWidth: 264).accessibilityIdentifier("live-speed")
      }
      row("Language") {
        Menu {
          Picker("Language", selection: $language) {
            Text("Automatic").tag("")
            ForEach(engine.options.languages, id: \.self) { code in Text(name(code)).tag(code) }
          }
        } label: { value(language.isEmpty ? "Automatic" : name(language)) }
          .accessibilityIdentifier("live-language")
      }
      Text("You can also ask on the call to talk faster or slower. A new language applies from the next call.")
        .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
        .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4).padding(.bottom, 10)
    }
    .padding(.horizontal, 18).padding(.top, 4)
    .onAppear {
      voice = LiveCallEngine.voice(for: provider) ?? engine.options.voices[provider]?.first ?? ""
      speed = LiveCallEngine.speed
      language = LiveCallEngine.language ?? ""
    }
    .onChange(of: voice) { old, new in if !old.isEmpty, old != new { engine.setVoice(new, for: provider) } }
    .onChange(of: speed) { old, new in if old != new { engine.setSpeed(new) } }
    .onChange(of: language) { old, new in if old != new { engine.setLanguage(new.isEmpty ? nil : new) } }
    .sensoryFeedback(.selection, trigger: voice)
    .sensoryFeedback(.selection, trigger: speed)
  }

  private func row<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    HStack(spacing: 12) {
      Text(title).font(.system(size: 16)).foregroundStyle(NativePalette.text)
      Spacer(minLength: 8)
      content()
    }.frame(height: 46)
  }

  private func value<S: StringProtocol>(_ text: S) -> some View {
    HStack(spacing: 5) {
      Text(text).font(.system(size: 16)).contentTransition(.opacity).animation(.easeOut(duration: 0.2), value: String(text))
      Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
    }.foregroundStyle(NativePalette.muted).frame(minHeight: 44).contentShape(Rectangle())
  }
}

/// Calls a Bot. During the call with it, brings the call's captions back up.
struct LiveCallButton: View {
  @Environment(AppStore.self) private var store
  @Bindable var engine = LiveCallEngine.shared
  let bot: Bot
  @State private var taps = 0
  var body: some View {
    let here = engine.state.active && engine.state.botId == bot.id
    Button {
      guard let api = store.api else { return }
      taps += 1
      engine.start(bot, api: api)
    } label: {
      Image(systemName: "waveform").font(.system(size: 18, weight: here ? .semibold : .regular))
        .symbolEffect(.bounce, value: taps)
        .foregroundStyle(here ? Color(hex: bot.color) : NativePalette.text).frame(width: 44, height: 44)
        .animation(.easeOut(duration: 0.25), value: here)
    }.buttonStyle(LiveCallPress()).accessibilityLabel(here ? "On a call with \(bot.name)" : "Call \(bot.name)")
      .sensoryFeedback(.impact(weight: .light), trigger: taps)
      .accessibilityIdentifier("live-call")
  }
}

/// A finished call in the chat: what it was about and how long it ran, opening to what was said.
struct LiveCallRecordRow: View {
  let lines: [LiveCallLine]
  var length: String? = nil
  @State private var open = false
  var body: some View {
    VStack(spacing: 6) {
      Button { withAnimation(.liveSettle) { open.toggle() } } label: {
        HStack(spacing: 5) {
          Image(systemName: "waveform").font(.system(size: 11, weight: .medium))
          Text(LiveCallLine.title(lines) ?? "Call").lineLimit(1)
          if let length { Text("· " + length).monospacedDigit().fixedSize() }
          Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
            .rotationEffect(.degrees(open ? 90 : 0))
        }
        .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
        .padding(.horizontal, 10).frame(minHeight: 28).contentShape(Capsule())
      }.buttonStyle(LiveCallPress(scale: 0.96)).accessibilityHint(open ? "Hides what was said" : "Shows what was said")
      if open {
        VStack(spacing: 8) {
          ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
            let caller = line.who == "Caller"
            Text(line.text)
              .foregroundStyle(caller ? NativePalette.muted : NativePalette.text)
              .multilineTextAlignment(caller ? .trailing : .leading)
              .frame(maxWidth: .infinity, alignment: caller ? .trailing : .leading)
              .padding(caller ? .leading : .trailing, 32)
              .accessibilityLabel((caller ? "You" : line.who.isEmpty ? "Bot" : line.who) + ": " + line.text)
          }
        }
        .font(.system(size: 14)).padding(.horizontal, 14).padding(.vertical, 12)
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(NativePalette.muted.opacity(0.3), lineWidth: 0.5))
        .padding(.horizontal, 20)
        .transition(.modifier(active: LiveCallDrop(away: true), identity: LiveCallDrop(away: false)))
      }
    }.frame(maxWidth: .infinity)
      .sensoryFeedback(.selection, trigger: open)
  }
}
