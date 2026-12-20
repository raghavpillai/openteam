import AVFoundation
import Observation
import SwiftUI
import UIKit
import WebKit

/// Live calls on iOS: a full-duplex voice call with a Bot. The call itself (WebRTC to the voice, the echo-cancelled
/// microphone, handoffs to the Bot's agent and its results) is the desktop's call engine, bundled as
/// `LiveCall.html` and run in a hidden web view, so both apps make the same call. Native code draws the call and owns
/// everything private: the owner token never enters WebKit, and the engine reaches only the few endpoints a call uses.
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
    var active: Bool { status == "connecting" || status == "live" || status == "reconnecting" }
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
  /// The call that just ended, held on screen for a moment as "Call ended".
  private(set) var ended: State?
  private(set) var options = Options()
  private(set) var bot: Bot?
  /// The full-screen call is showing (otherwise a banner in the chat leads back to it).
  var presented = false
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
      presented = true
      return
    }
    self.api = api
    self.bot = bot
    ended = nil
    presented = true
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

  func end() {
    call("end")
    presented = false
  }

  func dismissError() {
    call("dismiss")
    state = State()
    presented = false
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
        // Like a phone call: the screen says the call ended, then goes back to the chat.
        ended = previous
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        Task {
          try? await Task.sleep(for: .seconds(1.1))
          if !self.state.active { self.presented = false }
        }
      }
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

/// At the app's root: hosts the call engine and shows the full-screen call over whatever is open.
struct LiveCallPresenter: ViewModifier {
  @Bindable var engine = LiveCallEngine.shared
  func body(content: Content) -> some View {
    content
      .background {
        LiveCallHost(webView: engine.webView).frame(width: 1, height: 1).allowsHitTesting(false)
          .accessibilityHidden(true)
      }
      .fullScreenCover(isPresented: $engine.presented) { LiveCallView() }
  }
}

// MARK: - The call screen

private func elapsed(_ since: Double?, now: Date) -> String {
  guard let since else { return "" }
  let seconds = max(0, Int(now.timeIntervalSince1970 - since / 1000))
  return String(format: "%d:%02d", seconds / 60, seconds % 60)
}

private func status(_ state: LiveCallEngine.State, now: Date) -> String {
  if let note = state.note { return note }
  switch state.status {
  case "connecting": return "Connecting…"
  case "reconnecting": return "Reconnecting…"
  case "error": return state.error ?? "The call ended."
  case "ended": return "Call ended"
  default: return elapsed(state.startedAt, now: now)
  }
}

/// The full-screen call: who you're talking to, what's being said, and mute, transcript and hang-up.
struct LiveCallView: View {
  @Bindable var engine = LiveCallEngine.shared
  @State private var showsTranscript = true
  @State private var settings = false
  var body: some View {
    let state = engine.state.status == "idle" ? engine.ended.map { ended in
      var shown = ended
      shown.status = "ended"
      shown.speaking = false
      shown.listening = false
      return shown
    } ?? engine.state : engine.state
    ZStack {
      LinearGradient(colors: [Color(red: 0.07, green: 0.08, blue: 0.11), Color(red: 0.13, green: 0.12, blue: 0.18)],
        startPoint: .top, endPoint: .bottom).ignoresSafeArea()
      VStack(spacing: 0) {
        HStack {
          Button { engine.presented = false } label: {
            Image(systemName: "chevron.down").font(.system(size: 18, weight: .semibold)).frame(width: 44, height: 44)
          }.accessibilityLabel("Back to chat").accessibilityIdentifier("live-minimize")
          Spacer()
          Button { settings = true } label: {
            Image(systemName: "gearshape").font(.system(size: 18, weight: .regular)).frame(width: 44, height: 44)
          }.accessibilityLabel("Call settings").accessibilityIdentifier("live-settings")
        }.padding(.horizontal, 12).foregroundStyle(.white.opacity(0.85))
        Spacer(minLength: 12)
        LiveCallAvatar(bot: engine.bot, speaking: state.speaking, listening: state.listening)
        Text(state.botName ?? engine.bot?.name ?? "Call").font(.title2.weight(.semibold)).foregroundStyle(.white)
          .padding(.top, 22)
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(status(state, now: context.date)).font(.subheadline.monospacedDigit())
            .foregroundStyle(state.status == "error" ? Color.red.opacity(0.9) : .white.opacity(0.6))
            .multilineTextAlignment(.center).padding(.horizontal, 32)
        }.padding(.top, 6).accessibilityIdentifier("live-status")
        Spacer(minLength: 12)
        if showsTranscript { LiveTranscriptView(lines: state.transcript, botName: state.botName ?? "Bot") }
        Spacer(minLength: 16)
        if state.status == "error" {
          Button("Close") { engine.dismissError() }.buttonStyle(.borderedProminent).tint(.white.opacity(0.2))
            .padding(.bottom, 40)
        } else {
          HStack(spacing: 34) {
            LiveCallControl(symbol: state.muted ? "mic.slash.fill" : "mic.fill", label: state.muted ? "Unmute" : "Mute",
              on: state.muted) { engine.setMuted(!state.muted) }
              .disabled(state.status != "live")
            LiveCallControl(symbol: "captions.bubble.fill", label: "Transcript", on: showsTranscript) {
              showsTranscript.toggle()
            }
            Button { engine.end() } label: {
              Image(systemName: "phone.down.fill").font(.system(size: 26, weight: .semibold)).foregroundStyle(.white)
                .frame(width: 72, height: 72).background(Circle().fill(Color.red))
            }.accessibilityLabel("End call").accessibilityIdentifier("live-end")
          }.padding(.bottom, 36).disabled(state.status == "ended").opacity(state.status == "ended" ? 0.5 : 1)
        }
      }
    }
    .preferredColorScheme(.dark)
    .sheet(isPresented: $settings) {
      LiveCallSettings(engine: engine).presentationDetents([.medium, .large]).preferredColorScheme(.dark)
    }
  }
}

/// The Bot's robot, breathing while it talks and ringed while it hears you.
struct LiveCallAvatar: View {
  let bot: Bot?
  let speaking: Bool
  let listening: Bool
  @State private var pulse = false
  var body: some View {
    ZStack {
      Circle().fill(Color.white.opacity(speaking ? 0.10 : 0.04)).frame(width: 220, height: 220)
        .scaleEffect(speaking && pulse ? 1.08 : 1)
      Circle().stroke(Color.sky.opacity(listening ? 0.8 : 0), lineWidth: 3).frame(width: 180, height: 180)
      RobotAvatar(color: Color(hex: bot?.color ?? "FD6A3A"), size: 150)
    }
    .animation(.easeInOut(duration: 0.18), value: listening)
    .onAppear {
      withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) { pulse = true }
    }
    .accessibilityHidden(true)
  }
}

private extension Color {
  static let sky = Color(red: 0.35, green: 0.68, blue: 1)
}

private struct LiveCallControl: View {
  let symbol: String
  let label: String
  let on: Bool
  let action: () -> Void
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 22, weight: .medium))
        .foregroundStyle(on ? Color.black : Color.white)
        .frame(width: 64, height: 64).background(Circle().fill(on ? Color.white : Color.white.opacity(0.14)))
    }.accessibilityLabel(label)
  }
}

/// The call so far, newest at the bottom.
struct LiveTranscriptView: View {
  let lines: [LiveCallEngine.Line]
  let botName: String
  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          if lines.isEmpty {
            Text("Nothing said yet.").foregroundStyle(.white.opacity(0.4))
          }
          ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
            VStack(alignment: .leading, spacing: 2) {
              Text(line.who == "caller" ? "You" : botName).font(.caption.weight(.semibold))
                .foregroundStyle(.white.opacity(0.5))
              Text(line.text).font(.callout).foregroundStyle(.white.opacity(line.who == "caller" ? 0.75 : 0.95))
            }.frame(maxWidth: .infinity, alignment: .leading).id(index)
          }
        }.padding(16)
      }
      // The newest line stays in view, including when the call screen opens again.
      .defaultScrollAnchor(.bottom)
      .frame(maxHeight: 230)
      .background(RoundedRectangle(cornerRadius: 22).fill(Color.white.opacity(0.06)))
      .padding(.horizontal, 20)
      .onChange(of: lines) { _, lines in
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(lines.count - 1, anchor: .bottom) }
      }
    }.accessibilityIdentifier("live-transcript")
  }
}

/// Voice, language and pace for calls on this device. A voice or pace picked during a call applies right away.
struct LiveCallSettings: View {
  let engine: LiveCallEngine
  @Environment(\.dismiss) private var dismiss
  @State private var voice = ""
  @State private var speed = 1.0
  @State private var language = ""
  private var provider: String { engine.state.provider ?? "openai" }
  var body: some View {
    NavigationStack {
      Form {
        Section {
          Picker("Voice", selection: $voice) {
            ForEach(engine.options.voices[provider] ?? [], id: \.self) { name in
              Text(name.prefix(1).uppercased() + name.dropFirst()).tag(name)
            }
          }
          Picker("Speed", selection: $speed) {
            ForEach(engine.options.speeds, id: \.self) { option in Text(option.label).tag(option.value) }
          }
          Picker("Language", selection: $language) {
            Text("Automatic").tag("")
            ForEach(engine.options.languages, id: \.self) { code in
              Text(Locale.current.localizedString(forLanguageCode: code) ?? code).tag(code)
            }
          }
        } footer: {
          Text("You can also ask on the call to talk faster or slower. A new language applies from the next call.")
        }
      }
      .navigationTitle("Call settings").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
    .onAppear {
      voice = LiveCallEngine.voice(for: provider) ?? engine.options.voices[provider]?.first ?? ""
      speed = LiveCallEngine.speed
      language = LiveCallEngine.language ?? ""
    }
    .onChange(of: voice) { old, new in if !old.isEmpty, old != new { engine.setVoice(new, for: provider) } }
    .onChange(of: speed) { old, new in if old != new { engine.setSpeed(new) } }
    .onChange(of: language) { old, new in if old != new { engine.setLanguage(new.isEmpty ? nil : new) } }
  }
}

/// In a chat while a call runs minimized: who you're on with, and the way back to the call.
struct LiveCallBanner: View {
  @Bindable var engine = LiveCallEngine.shared
  var body: some View {
    if engine.state.active && !engine.presented {
      Button { engine.presented = true } label: {
        HStack(spacing: 8) {
          Circle().fill(engine.state.speaking ? Color.green : Color.green.opacity(0.6)).frame(width: 8, height: 8)
          Text(engine.state.botName ?? "Call").font(.subheadline.weight(.semibold))
          TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(status(engine.state, now: context.date)).font(.subheadline.monospacedDigit()).opacity(0.8)
          }
          Spacer(minLength: 8)
          Text("Return to call").font(.subheadline)
        }
        .foregroundStyle(.white).padding(.horizontal, 16).padding(.vertical, 10)
        .background(Capsule().fill(Color.green.opacity(0.85)))
      }.buttonStyle(.plain).padding(.horizontal, 16).padding(.bottom, 6)
        .accessibilityIdentifier("live-return")
    }
  }
}

/// Calls a Bot (or returns to the call with it).
struct LiveCallButton: View {
  @Environment(AppStore.self) private var store
  @Bindable var engine = LiveCallEngine.shared
  let bot: Bot
  var body: some View {
    let here = engine.state.active && engine.state.botId == bot.id
    Button {
      guard let api = store.api else { return }
      engine.start(bot, api: api)
    } label: {
      Image(systemName: here ? "phone.fill" : "phone").font(.system(size: 18, weight: .regular))
        .foregroundStyle(here ? Color.green : NativePalette.text).frame(width: 44, height: 44)
    }.buttonStyle(.plain).accessibilityLabel(here ? "Return to call with \(bot.name)" : "Call \(bot.name)")
      .accessibilityIdentifier("live-call")
  }
}

/// A finished call in the chat: "Live call · what it was about", opening to what was said.
struct LiveCallRecordRow: View {
  let lines: [LiveCallLine]
  @State private var open = false
  var body: some View {
    VStack(spacing: 6) {
      Button { withAnimation(.easeOut(duration: 0.18)) { open.toggle() } } label: {
        HStack(spacing: 5) {
          Image(systemName: "phone").font(.system(size: 11, weight: .medium))
          Text("Live call").fixedSize()
          if let title = LiveCallLine.title(lines) { Text("· " + title).lineLimit(1) }
          Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 10, weight: .semibold))
        }
        .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
        .padding(.horizontal, 10).frame(minHeight: 28).contentShape(Capsule())
      }.buttonStyle(.plain).accessibilityHint(open ? "Hides what was said" : "Shows what was said")
      if open {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
            (Text(line.who.isEmpty ? "" : (line.who == "Caller" ? "You" : line.who) + ": ").fontWeight(.medium)
              .foregroundColor(NativePalette.muted) + Text(line.text))
              .font(.system(size: 14)).frame(maxWidth: .infinity, alignment: .leading)
          }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(NativePalette.muted.opacity(0.3), lineWidth: 0.5))
        .padding(.horizontal, 20)
      }
    }.frame(maxWidth: .infinity)
  }
}
