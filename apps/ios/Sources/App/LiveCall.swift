import AVFoundation
import AVKit
import Observation
import SwiftUI
import UIKit

/// Live calls on iOS: a full-duplex voice call with a Bot. What the call does (the session with the voice, handoffs to
/// the Bot's agent and their results) is the desktop's call engine, bundled as `LiveCall.js` and run inside the app
/// (`LiveCallRuntime`), so both apps make the same call. Native code carries the call's connection and sound
/// (`LiveCallMedia`), makes it a call the phone knows about (`LiveCallSystem`), draws it (a glass bar on the chat's
/// composer) and owns everything private: the owner token never reaches the engine, which gets only the few endpoints
/// a call uses.
@MainActor @Observable final class LiveCallEngine {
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

  private(set) var state = State() {
    didSet { if state != oldValue { activity.sync(state, was: oldValue, bot: bot, held: held) } }
  }
  /// The call that just ended, held on screen for a moment as "Call ended", and how long it ran ("4:58").
  private(set) var ended: State?
  private(set) var endedLength: String?
  private(set) var options = Options()
  private(set) var bot: Bot?
  /// How much of itself the call's glass shows: the bar alone, the bar under its captions, or under its settings.
  enum Size {
    case bar, open, settings
  }
  /// What the caller last asked for. It applies in the call's own chat; everywhere else the glass is the bar.
  var size = Size.bar
  /// The line the open chat keeps the bar on (see `LiveCallAnchor`), in screen coordinates; nil with no chat open.
  private(set) var anchor: CGRect?
  @ObservationIgnored private var anchorOwner: UUID?
  /// The Bot whose chat is open, if one is.
  private var anchorBot: String?
  /// The chat on screen is the call's own (or, for the moment it says so, that of the call that just ended).
  var atHome: Bool { anchorBot != nil && anchorBot == (state.botId ?? ended?.botId) }
  /// The bar's height as laid out (it grows with Dynamic Type). Chats keep this much room above their composer.
  var barHeight: CGFloat = 56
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
  /// A call is up, has just ended, or failed to start: the bar is on screen.
  var showsBar: Bool { state.active || state.status == "error" || ended != nil }
  /// The phone has this call on hold (the caller took another): neither side is heard until it's resumed.
  private(set) var held = false {
    didSet { if held != oldValue, state.active { activity.sync(state, was: state, bot: bot, held: held) } }
  }
  /// The engine, made at the first call.
  @ObservationIgnored private var runtime: LiveCallRuntime?
  @ObservationIgnored private let media = LiveCallMedia()
  /// The phone's side of calls, where calls go through it.
  @ObservationIgnored private var system: LiveCallSystem?
  /// This call is one the phone has (it went through CallKit), and whether the phone has handed it the audio session.
  @ObservationIgnored private var onPhone = false
  @ObservationIgnored private var audible = false
  /// Counts calls asked for and hung up, so a call ended while it was still starting doesn't start after all.
  @ObservationIgnored private var asked = 0
  /// The call (by its count in `asked`) the engine has been given, and a mute asked for before it was.
  @ObservationIgnored private var given = 0
  @ObservationIgnored private var muteFirst = false
  @ObservationIgnored private var api: API?
  /// Time asked of the phone after a call, for its notes (see `lingerForNotes`).
  @ObservationIgnored private var notesTime = UIBackgroundTaskIdentifier.invalid
  /// The call outside the app: the Dynamic Island and the Lock Screen.
  @ObservationIgnored private let activity = LiveCallActivity()

  private init() {
    // The buttons on the call's Live Activity.
    LiveCallControls.toggleMute = { [weak self] in
      guard let self, self.state.active else { return }
      self.setMuted(!self.state.muted)
    }
    LiveCallControls.end = { [weak self] in self?.end() }
  }

  static let voiceKey = "live.voice."
  static let speedKey = "live.speed"
  static let languageKey = "live.language"
  private static let engineKey = "live.engine"

  /// Loads the engine and joins it to the call's sound and, where calls go through it, the phone.
  private func prepare() -> Bool {
    if runtime != nil { return true }
    guard let runtime = LiveCallRuntime() else { return false }
    self.runtime = runtime
    runtime.received = { [weak self] body in self?.received(body) }
    media.send = { [weak self] event in self?.call("media", event) }
    guard LiveCallSystem.available else { return true }
    let system = LiveCallSystem()
    self.system = system
    system.prepare = { [weak self] in self?.media.prepare(system: true) }
    system.audio = { [weak self] session, active in
      self?.audible = active
      self?.media.activated(session, active)
    }
    // The phone has spoken (whoever asked it): the engine does it.
    system.mute = { [weak self] muted in self?.call("mute", muted) }
    system.hangUp = { [weak self] in
      // Also a call still on its way up: it doesn't start after all.
      self?.asked += 1
      self?.call("end")
    }
    system.hold = { [weak self] held in
      self?.held = held
      self?.media.setHeld(held)
      // The engine too: what lands meanwhile waits to be told, and the voice learns what the caller missed.
      self?.call("hold", held)
    }
    return true
  }

  // MARK: Calls

  func start(_ bot: Bot, api: API) {
    guard !state.active || state.botId != bot.id else {
      size = .open
      return
    }
    // Already on a call the phone has: that call carries on as this one, and the phone is told who it's with now.
    let carried = onPhone && state.active
    self.api = api
    self.bot = bot
    ended = nil
    size = .bar
    spoken = Self.language ?? ""
    func failed(_ message: String) {
      state = State(status: "error", botId: bot.id, botName: bot.name, error: message)
    }
    guard prepare() else { return failed("Calls aren't available in this version of OpenTeam.") }
    state = State(status: "connecting", botId: bot.id, botName: bot.name)
    asked += 1
    let mine = asked
    muteFirst = false
    Task {
      guard await AVAudioApplication.requestRecordPermission() else {
        if mine == asked { failed("Allow microphone access for OpenTeam in Settings to make calls.") }
        return
      }
      guard mine == asked else { return }
      if !(carried && self.onPhone && system?.call != nil) {
        held = false
        media.setHeld(false)
        audible = false
        // The phone first: once it has the call, the call's sound is its to give.
        var phone: UUID?
        if let system, case .started(let id) = await system.begin(botID: bot.id, name: bot.name) { phone = id }
        guard mine == asked else {
          // Hung up, or overtaken by another call, while the phone was being asked: this one is over.
          if let phone { system?.finished(phone, failed: false) }
          return
        }
        let onPhone = phone != nil
        self.onPhone = onPhone
        // A call the phone has already given the audio session to was set up as the phone started it.
        if !(onPhone && audible) { media.prepare(system: onPhone) }
        if onPhone { watchAudio(for: mine) }
      }
      sendPreferences()
      let values = UserDefaults.standard.dictionary(forKey: Self.engineKey) as? [String: String] ?? [:]
      call("start", [
        "id": bot.id, "name": bot.name, "dmChannelId": bot.dmChannelId, "conversationId": bot.conversationId,
      ], values)
      given = mine
      // Begun while the phone has the last call on hold, it is the same call to the phone, and still on hold.
      if held { call("hold", true) }
      if muteFirst { setMuted(true) }
    }
  }

  /// The phone hands a call its audio session a moment after starting it. If it never does, the call takes the
  /// session itself rather than stay silent.
  private func watchAudio(for call: Int) {
    Task {
      try? await Task.sleep(for: .seconds(2))
      if call == asked, onPhone, !audible, state.active { media.activate() }
    }
  }

  func end() {
    asked += 1
    // Hung up here and now, whatever the phone is busy with; it's told, and ends its side.
    system?.hungUp()
    call("end")
  }

  /// The account the call was made on is gone (signed out, or its session ended): the call ends with it, and the
  /// engine no longer reaches the server as that account.
  func signedOut() {
    if state.active { end() } else if state.status == "error" { dismissError() }
    api = nil
    bot = nil
  }

  func dismissError() {
    // Only a call that failed is put away like this: one that is up is hung up, never just taken out of sight.
    guard state.status == "error" else { return }
    call("dismiss")
    state = State()
  }

  /// The same call again, after one that failed.
  func retry() {
    guard state.status == "error" else { return }
    guard let bot, let api else { return dismissError() }
    dismissError()
    start(bot, api: api)
  }

  /// The call was put through to another Bot: the bar and the Live Activity are that Bot's now.
  func adopt(_ bot: Bot?) {
    guard let bot, bot.id != self.bot?.id, bot.id == state.botId else { return }
    self.bot = bot
    if state.active { activity.sync(state, was: state, bot: bot, held: held) }
  }

  /// The language this call began in ("" for automatic): the one it keeps, whatever is picked during it.
  private(set) var spoken = ""

  /// The window the bar is drawn in.
  static var window: CGRect? {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      .first(where: \.isKeyWindow)?.bounds
  }

  /// A chat's anchor moved, or went away (nil). The newest chat on screen owns the bar's place.
  func place(_ owner: UUID, _ frame: CGRect?, botId: String? = nil) {
    // A chat sliding on or off the screen has no say: the bar would ride out with it.
    let window = Self.window
    if let frame, window.map({ frame.minX >= $0.minX - 1 && frame.maxX <= $0.maxX + 1 }) ?? true {
      anchorOwner = owner
      if anchor != frame { anchor = frame }
      if anchorBot != botId { anchorBot = botId }
    } else if anchorOwner == owner {
      anchorOwner = nil
      anchor = nil
      anchorBot = nil
    }
    // Captions and settings belong to the call's own chat: leaving it folds them.
    if !atHome, size != .bar { size = .bar }
  }

  func setMuted(_ muted: Bool) {
    // Asked of a call the engine doesn't have yet (the phone is still being asked for it): it starts that way.
    guard given == asked else {
      muteFirst = muted
      return
    }
    // Through the phone when it has the call, so its own mute button stays in step.
    if onPhone, system?.requestMute(muted) == true { return }
    call("mute", muted)
  }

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

  // MARK: Engine bridge

  private func call(_ method: String, _ arguments: Any...) { runtime?.call(method, arguments) }

  private func received(_ body: [String: Any]) {
    switch body["type"] as? String {
    case "ready":
      if let raw = body["options"],
        let data = try? JSONSerialization.data(withJSONObject: raw),
        let options = try? JSONDecoder().decode(Options.self, from: data)
      { self.options = options }
    case "media":
      media.handle(body)
    case "state":
      guard let raw = body["state"], let data = try? JSONSerialization.data(withJSONObject: raw),
        let next = try? JSONDecoder().decode(State.self, from: data)
      else { return }
      let previous = state
      state = next
      tellPhone(next, was: previous)
      if previous.active, !next.active { lingerForNotes() }
      if previous.active && next.status == "idle" {
        levels = Levels()
        sound.reset()
        // Like a phone call: the bar says the call ended, then leaves. (One that never got through just leaves.)
        guard let startedAt = previous.startedAt else { return }
        ended = previous
        endedLength = Self.clockLength(Date().timeIntervalSince1970 - startedAt / 1000)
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

  /// A call's notes go to the chat once the Bot is idle. The phone is often locked as the call ends, which stops the
  /// app within seconds: this keeps it going a little longer. (Notes that still don't make it post when the app is
  /// next open.)
  private func lingerForNotes() {
    releaseNotesTime()
    notesTime = UIApplication.shared.beginBackgroundTask(withName: "live-call-notes") { [weak self] in
      MainActor.assumeIsolated { self?.releaseNotesTime() }
    }
    let mine = notesTime
    guard mine != .invalid else { return }
    Task { [weak self] in
      try? await Task.sleep(for: .seconds(25))
      if self?.notesTime == mine { self?.releaseNotesTime() }
    }
  }

  private func releaseNotesTime() {
    guard notesTime != .invalid else { return }
    UIApplication.shared.endBackgroundTask(notesTime)
    notesTime = .invalid
  }

  /// Keeps the phone's idea of the call in step with the call.
  private func tellPhone(_ state: State, was previous: State) {
    guard onPhone, let system else { return }
    if state.status == "live" { system.answered() }
    if state.active, let id = state.botId, let name = state.botName, system.renamed(botID: id, name: name),
      system.muted != state.muted
    {
      // The call with the next Bot starts unmuted, whatever the last one was.
      _ = system.requestMute(state.muted)
    }
    if previous.active, !state.active {
      // Hung up through the phone, it already knows; otherwise the voice ended the call, or it dropped.
      system.finished(failed: state.status == "error")
      onPhone = false
      held = false
    }
  }

  static func clockLength(_ seconds: Double) -> String {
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
        // On the app's own connection: a time limit here would open a new one for every request, and the engine
        // looks at the chat a few times a second for the whole call. (The engine gives up on a slow reply itself.)
        let (data, response) = try await api.raw(components.path, method: method, data: body, query: query)
        reply = ["ok": true, "status": response.statusCode, "body": String(decoding: data, as: UTF8.self)]
      } catch {
        // A server that can't be reached says so in the phone's own words ("Could not connect to the server.").
        let failure = error as? APIError
        let message = failure.map { $0.errorDescription ?? "The request failed." } ?? error.localizedDescription
        let json = (try? JSONSerialization.data(withJSONObject: ["error": ["message": message]]))
          .map { String(decoding: $0, as: UTF8.self) } ?? ""
        reply = ["ok": false, "status": failure?.status ?? 0, "body": json]
      }
    } else {
      reply["status"] = 403
    }
    call("respond", id, reply)
  }
}

/// At the app's root: floats the call's bar over whatever is open.
struct LiveCallPresenter: ViewModifier {
  @Bindable var engine = LiveCallEngine.shared
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.accessibilityReduceMotion) private var still
  /// The root's place on screen; the bar is placed from a chat's anchor, which is in screen coordinates.
  @State private var root = CGRect.zero
  /// Where the keyboard's top edge is, with it up.
  @State private var keyboard = CGFloat.infinity
  /// The bar is in the tree: from the moment a call has one until it has finished leaving.
  @State private var mounted = false
  /// Where the bar was when its call ended, so it leaves in the form it had.
  @State private var wasHome = false

  /// The bottom of the screen that is safe to draw on, for when no chat is open.
  private var floor: CGFloat {
    let window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      .first(where: \.isKeyWindow)
    return window.map { $0.bounds.maxY - max($0.safeAreaInsets.bottom, 12) } ?? root.maxY
  }

  func body(content: Content) -> some View {
    content
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { root = $0 }
      // Only the bar itself, so nothing else here can take a touch meant for the app under it.
      .overlay(alignment: .topLeading) {
        ZStack(alignment: .topLeading) {
          if mounted {
            // On the open chat's composer; with no chat open, above the bottom edge.
            let home = engine.anchor
            let column = home ?? CGRect(x: root.minX, y: floor, width: root.width, height: 0)
            let line = min(column.minY - (home == nil ? 2 * LiveCallBar.gap : LiveCallBar.gap), keyboard - 2 * LiveCallBar.gap)
            let width = max(0, min(column.width - 2 * LiveCallBar.margin, LiveCallBar.maxWidth))
            if engine.atHome, engine.size == .settings {
              // Settings are a moment's task: a touch anywhere else puts them away.
              Color.clear.contentShape(Rectangle()).frame(width: root.width, height: root.height)
                .onTapGesture { engine.size = .bar }.accessibilityHidden(true)
            }
            let atHome = engine.atHome || !engine.showsBar && wasHome
            LiveCallBar(away: !atHome, present: engine.showsBar)
              .fixedSize(horizontal: !atHome, vertical: false)
              .frame(width: atHome ? width : nil).frame(maxWidth: width)
              .frame(width: column.width, height: max(0, line - root.minY), alignment: .bottom)
              .offset(x: column.minX - root.minX)
              .allowsHitTesting(engine.showsBar)
          }
        }
        .animation(still ? .liveStill : .liveSettle, value: engine.anchor)
        .animation(still ? .liveStill : .liveSettle, value: engine.atHome)
      }
      .onChange(of: engine.showsBar, initial: true) { _, shows in
        if shows {
          mounted = true
        } else {
          // It draws its own leaving; then it's gone.
          Task {
            try? await Task.sleep(for: .milliseconds(640))
            if !engine.showsBar { mounted = false }
          }
        }
      }
      .onChange(of: engine.atHome) { _, home in if engine.showsBar { wasHome = home } }
      .onChange(of: engine.state.botId) { _, id in engine.adopt(store?.bots.first { $0.id == id }) }
      .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
        keyboard = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.minY ?? .infinity
        // Typing: the chat needs the room.
        if engine.size != .bar { engine.size = .bar }
      }
      .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
        keyboard = .infinity
      }
  }
}

/// Where the call's bar sits in a chat: on top of its composer, as wide as the composer. During a call it keeps room
/// for the bar, so the bar never covers the newest message; the captions and settings open upward, over the chat.
struct LiveCallAnchor: View {
  /// The Bot this chat is with, when it's a Bot's own chat: the bar opens its captions there.
  var botId: String?
  @Bindable var engine = LiveCallEngine.shared
  @Environment(\.accessibilityReduceMotion) private var still
  @State private var id = UUID()
  /// How the room opens and closes; the bar rises and sinks on the same curve.
  static let rise = Animation.spring(duration: 0.5, bounce: 0)
  var body: some View {
    // The chat makes room as the bar arrives, and takes it back as it goes.
    LiveCallRoom(animatableData: engine.showsBar ? engine.barHeight + 2 * LiveCallBar.gap : 0)
      .animation(still ? .liveStill : Self.rise, value: engine.showsBar)
      // Only the line the bar stands on: the room above it is changing size while it animates.
      .onGeometryChange(for: CGRect.self) {
        let frame = $0.frame(in: .global)
        return CGRect(x: frame.minX, y: frame.maxY, width: frame.width, height: 0)
      } action: { engine.place(id, $0, botId: botId) }
      .onChange(of: botId) { _, botId in if let anchor = engine.anchor { engine.place(id, anchor, botId: botId) } }
      .onDisappear { engine.place(id, nil) }
      .allowsHitTesting(false).accessibilityHidden(true)
  }
}

/// No wider than `width`, and told so: text that would be longer wraps (a frame's maximum only cuts it off, when
/// what's around it takes its ideal size, as the bar away from its chat does). With no width, it changes nothing.
private struct LiveCallCap: Layout {
  let width: CGFloat?
  private func offer(_ proposal: ProposedViewSize) -> ProposedViewSize {
    guard let width else { return proposal }
    return ProposedViewSize(width: min(proposal.width ?? width, width), height: proposal.height)
  }
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    subviews.first?.sizeThatFits(offer(proposal)) ?? .zero
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
  }
}

/// The room a chat keeps for the bar. Its height is laid out anew on every frame of its animation, so the messages
/// above glide to make way; a height that only looked animated would move them in one step.
private struct LiveCallRoom: View, Animatable {
  /// Its height.
  var animatableData: CGFloat
  var body: some View { Color.clear.frame(height: max(0, animatableData)).frame(maxWidth: .infinity) }
}

// MARK: - The call bar

private func clock(_ seconds: Double) -> String {
  let seconds = max(0, Int(seconds))
  return String(format: "%d:%02d", seconds / 60, seconds % 60)
}

/// The call's motion. `settle` is for the glass changing size or place (almost no overshoot); `pop` for small things
/// arriving or pressed; `still` is what both become with Reduce Motion on.
private extension Animation {
  static let liveSettle = Animation.spring(duration: 0.46, bounce: 0.14)
  static let livePop = Animation.spring(duration: 0.36, bounce: 0.3)
  static let liveStill = Animation.easeOut(duration: 0.2)
}

private extension Color {
  /// The call's second voice: state, the caller's words, quiet glyphs.
  static let liveQuiet = NativePalette.text.opacity(0.6)
  /// Hang up, and nothing else.
  static let liveEnd = Color(uiColor: .systemRed)
  /// A call that is on, wherever the Bot it is with is named: its row in the list, and the top of its chat.
  static let liveOn = NativePalette.color("248A3D", "30D158")
}

/// The call's glass. One small view, so the iOS 26 Liquid Glass effect can take its place here and nowhere else.
/// Thin and clear, tinted enough to keep its text readable over a white bubble at night or a black one by day; solid
/// with Reduce Transparency on.
struct LiveCallGlass<Outline: InsettableShape>: View {
  let shape: Outline
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceTransparency) private var solid
  var body: some View {
    let dark = scheme == .dark
    ZStack {
      // The shadow is drawn around the glass, never through it.
      shape.fill(.black).shadow(color: .black.opacity(dark ? 0.42 : 0.14), radius: 14, y: 6)
        .mask {
          Rectangle().padding(-60).overlay { shape.blendMode(.destinationOut) }.compositingGroup()
        }
      if solid {
        shape.fill(dark ? Color(white: 0.13) : Color.white)
      } else {
        shape.fill(.thinMaterial)
        shape.fill(dark ? Color(white: 0.08).opacity(0.5) : Color.white.opacity(0.5))
      }
      // A soft light along the top edge, then the hairline.
      shape.strokeBorder(
        LinearGradient(
          colors: dark
            ? [.white.opacity(0.3), .white.opacity(0.09), .white.opacity(0.13)]
            : [.white, .black.opacity(0.1), .black.opacity(0.14)],
          startPoint: .top, endPoint: .bottom),
        lineWidth: dark ? 0.5 : 0.66)
    }
  }
}

/// The glass's outline. Arriving and leaving it is a pill at the middle of its own bottom edge that widens into the
/// whole shape (`presence` 0…1), so the bar is one object from the first frame to the last.
struct LiveCallShell: InsettableShape {
  var radius: CGFloat
  var presence: CGFloat = 1
  var inset: CGFloat = 0
  var animatableData: CGFloat {
    get { presence }
    set { presence = newValue }
  }
  func path(in rect: CGRect) -> Path {
    let rect = rect.insetBy(dx: inset, dy: inset)
    let small = min(rect.width, rect.height)
    let width = small + (rect.width - small) * min(1, max(0, presence))
    let frame = CGRect(x: rect.midX - width / 2, y: rect.minY, width: width, height: rect.height)
    return Path(
      roundedRect: frame, cornerRadius: max(0, min(radius - inset, frame.height / 2)), style: .continuous)
  }
  func inset(by amount: CGFloat) -> LiveCallShell {
    var shell = self
    shell.inset += amount
    return shell
  }
}

/// The glass around the bar's contents, and the bar's way in and out. In, it is a pill on the composer that rises
/// as the chat makes room and widens into the bar, and then what's on it comes into focus; out is the same, backwards.
private struct LiveCallPassage: ViewModifier {
  /// All of it is on screen (not arriving, not leaving).
  let here: Bool
  let radius: CGFloat
  /// How far below its place it starts and ends: on the composer.
  let rise: CGFloat
  @Environment(\.accessibilityReduceMotion) private var still
  func body(content: Content) -> some View {
    let shell = LiveCallShell(radius: radius, presence: here || still ? 1 : 0)
    let inside: Animation = still ? .liveStill : here ? .easeOut(duration: 0.26).delay(0.24) : .easeOut(duration: 0.14)
    let glass: Animation = still ? .liveStill : here ? .easeOut(duration: 0.12) : .easeIn(duration: 0.16).delay(0.26)
    let widen: Animation = still ? .liveStill : .spring(duration: 0.62, bounce: 0.14)
    let lift: Animation = still ? .liveStill : LiveCallAnchor.rise
    content
      .animation(inside) { $0.opacity(here ? 1 : 0).blur(radius: here || still ? 0 : 6) }
      .clipShape(shell)
      .background { LiveCallGlass(shape: shell).animation(glass) { $0.opacity(here ? 1 : 0) } }
      .contentShape(shell)
      // It rises exactly as the chat makes room for it, so it is never over a message on the way.
      .animation(lift) { $0.offset(y: here || still ? 0 : rise) }
      .animation(widen, value: here)
  }
}

/// The call: one piece of glass on the chat's composer, in three sizes. The bar is who you're talking to over a quiet
/// line of state (the timer, "Muted", what just landed), with mute, captions and hang-up. Open, the glass grows upward
/// with the call's captions and the work it handed off; from there it shows the call's settings. The chat stays usable
/// behind and around it.
struct LiveCallBar: View {
  /// The composer's own side margin, so the two line up.
  static let margin: CGFloat = 24
  static let maxWidth: CGFloat = 430
  static let gap: CGFloat = 4
  private static let radius: CGFloat = 28
  private static let rowHeight: CGFloat = 56

  /// Somewhere other than the call's own chat: the small form, which leads back to it.
  var away = false
  /// The call still has its bar. Once it doesn't, the bar draws its own way out.
  var present = true
  @Bindable var engine = LiveCallEngine.shared
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.accessibilityReduceMotion) private var still
  /// The bar has come in; it starts as a pill on the composer and widens into itself.
  @State private var arrived = false
  /// The call as last shown, which is what leaves.
  @State private var held: LiveCallEngine.State?
  /// How far a finger has pulled the glass; it gives a little before it opens or folds.
  @GestureState private var pull: CGFloat = 0
  @State private var shakes = 0.0
  /// The work whose result just landed: the second line says so for a moment.
  @State private var landed: LiveCallEngine.Work?
  @State private var bounces = 0

  /// The call on screen: the one running, or the one that just ended, for a moment.
  private var shown: LiveCallEngine.State {
    if !present, let held { return held }
    guard engine.state.status == "idle", var ended = engine.ended else { return engine.state }
    ended.status = "ended"
    ended.speaking = false
    ended.listening = false
    return ended
  }

  /// What the second line is saying.
  private enum Line: Hashable {
    case timer, muted
    case landed(String)
    case text(String)
  }

  private func line(_ state: LiveCallEngine.State) -> Line {
    switch state.status {
    case "error": return .text(Self.sentence(state.error ?? "The call ended."))
    case "ended": return .text("Call ended" + (engine.endedLength.map { " · " + $0 } ?? ""))
    case "connecting": return .text("Connecting…")
    case "reconnecting": return .text("Reconnecting…")
    default:
      // The call saying what it's doing (changing voice, moving to another Bot).
      if let note = state.note { return .text(note) }
      if engine.held { return .text("On hold") }
      if let landed { return .landed(landed.title) }
      return state.muted ? .muted : .timer
    }
  }

  /// An error's first sentence: the buttons beside it say the rest.
  private static func sentence(_ text: String) -> String {
    guard let end = text.range(of: ". ") else { return text }
    return String(text[..<end.upperBound]).trimmingCharacters(in: .whitespaces)
  }

  var body: some View {
    let state = shown
    let color = Color(hex: engine.bot?.color ?? "FD6A3A")
    let name = state.botName ?? engine.bot?.name ?? "Bot"
    let size: LiveCallEngine.Size = !away && (state.status == "live" || state.status == "reconnecting") ? engine.size : .bar
    // Here: all of it. Not yet, or no longer: a pill at the middle of its own bottom edge.
    let here = arrived && present
    let settle: Animation = still ? .liveStill : .liveSettle
    let landings = state.work.filter { $0.landedAt != nil }.map(\.id)
    // Laid out upside down and drawn the right way up: a stack's children are placed from its first edge, and this
    // way that edge is the bottom, the one that stands still. The bar keeps its place and the glass grows above it,
    // with what it shows already where it will be.
    VStack(spacing: 0) {
      row(state, size: size, name: name, color: color)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { engine.barHeight = $0 }
        .scaleEffect(x: 1, y: -1)
      if size != .bar {
        upper(state, size: size, name: name, color: color)
          .scaleEffect(x: 1, y: -1)
          .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
      }
    }
    .frame(maxWidth: away ? nil : .infinity)
    .scaleEffect(x: 1, y: -1)
    .modifier(LiveCallPassage(here: here, radius: Self.radius, rise: engine.barHeight + 2 * Self.gap))
    .offset(y: pull == 0 ? 0 : max(-8, min(8, pull / 6)))
    .onAppear { arrived = true }
    .onChange(of: engine.showsBar ? shown : nil, initial: true) { _, state in if let state { held = state } }
    .modifier(LiveCallShake(animatableData: shakes))
    // Pull it up for the captions, down to fold it.
    .gesture(
      DragGesture(minimumDistance: 10)
        .updating($pull) { drag, pull, _ in pull = drag.translation.height }
        .onEnded { drag in
          let far = drag.predictedEndTranslation.height
          guard !away, state.status == "live", abs(far) > 28,
            abs(drag.translation.height) > abs(drag.translation.width)
          else { return }
          engine.size = far < 0 ? (size == .bar ? .open : size) : .bar
        }
    )
    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    .animation(settle, value: size)
    .animation(settle, value: away)
    .animation(settle, value: state.status)
    .animation(settle, value: state.work.count)
    .animation(still ? .liveStill : .spring(duration: 0.3, bounce: 0.3), value: pull)
    .onChange(of: state.status) { _, status in
      if status == "error", !still { withAnimation(.linear(duration: 0.4)) { shakes += 1 } }
    }
    // A result is in the chat: the second line says which, for a moment.
    .onChange(of: landings) { old, new in
      guard let id = new.last(where: { !old.contains($0) }) else { return }
      landed = state.work.first { $0.id == id }
    }
    .task(id: landed?.id) {
      guard landed != nil else { return }
      try? await Task.sleep(for: .milliseconds(260))
      bounces += 1
      try? await Task.sleep(for: .seconds(3))
      if !Task.isCancelled { landed = nil }
    }
    .sensoryFeedback(trigger: state.status) { old, new in
      switch (old, new) {
      case ("connecting", "live"): .impact(weight: .medium)
      case (_, "error"): .error
      case (_, "ended"): .impact(weight: .light)
      default: nil
      }
    }
    .sensoryFeedback(.selection, trigger: state.muted)
    .sensoryFeedback(.success, trigger: landings.count) { old, new in new > old }
    .accessibilityElement(children: .contain).accessibilityLabel("Call with \(name)")
  }

  // MARK: The bar

  private func row(_ state: LiveCallEngine.State, size: LiveCallEngine.Size, name: String, color: Color) -> some View {
    HStack(spacing: 0) {
      party(state, size: size, name: name, color: color)
      if away { Spacer().frame(width: 14) } else { Spacer(minLength: 8) }
      controls(state, size: size)
    }
    .padding(.leading, 11).padding(.trailing, 6).padding(.vertical, 6)
    .frame(minHeight: Self.rowHeight)
  }

  /// Who the call is with, over what the call is doing. Touching it opens the captions; away from the call's chat it
  /// leads back there, and while a result is being announced, to the result.
  private func party(_ state: LiveCallEngine.State, size: LiveCallEngine.Size, name: String, color: Color) -> some View {
    let line = line(state)
    let live = state.status == "live"
    return Button {
      if case .landed = line, let landed {
        jump(landed)
      } else if away {
        if let channel = engine.bot?.dmChannelId { Task { await store?.open(channel) } }
      } else if live {
        engine.size = size == .bar ? .open : .bar
      }
    } label: {
      // Away it's as wide as what it says, up to a point; past that an error wraps onto its second line.
      LiveCallCap(width: away ? 190 : nil) {
        HStack(spacing: 10) {
          LiveCallFace(engine: engine, color: color)
          VStack(alignment: .leading, spacing: 1) {
            Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(NativePalette.text).lineLimit(1)
            status(state, line: line, color: color)
          }
        }
      }
      .frame(maxWidth: away ? nil : .infinity, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(LiveCallPress(scale: 0.97))
    .disabled(!(away || live))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Call with \(name)")
    .accessibilityValue(spoken(state, line: line))
    .accessibilityHint(away ? "Opens the chat" : "")
    .accessibilityIdentifier("live-status")
  }

  private func spoken(_ state: LiveCallEngine.State, line: Line) -> String {
    switch line {
    case .timer:
      let seconds = max(0, Int(Date().timeIntervalSince1970 - (state.startedAt ?? 0) / 1000))
      return Duration.seconds(seconds).formatted(.units(allowed: [.minutes, .seconds], width: .wide))
    case .muted: return "Muted"
    case .landed(let title): return "\(title) is in the chat"
    case .text: return state.status == "error" ? state.error ?? "The call ended." : { if case .text(let text) = line { text } else { "" } }()
    }
  }

  /// The second line: the caller's microphone as a small level, then the timer, or whatever replaces it in words.
  private func status(_ state: LiveCallEngine.State, line: Line, color: Color) -> some View {
    HStack(spacing: 6) {
      if line == .timer || line == .muted {
        LiveCallMeter(engine: engine, muted: state.muted)
          .transition(.opacity.combined(with: .scale(scale: 0.5)))
      }
      ZStack(alignment: .leading) {
        switch line {
        case .timer:
          let start = Date(timeIntervalSince1970: (state.startedAt ?? 0) / 1000)
          TimelineView(.periodic(from: start, by: 1)) { context in
            let seconds = max(0, Int(context.date.timeIntervalSince(start) + 0.05))
            Text(clock(Double(seconds))).monospacedDigit().contentTransition(.numericText(value: Double(seconds)))
              .animation(still ? nil : .snappy(duration: 0.32), value: seconds)
          }.transition(.blurReplace)
        case .muted:
          Text("Muted").transition(.blurReplace)
        case .landed(let title):
          HStack(spacing: 4) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(color)
              .symbolEffect(.bounce, options: .nonRepeating, value: bounces)
            Text(title)
          }.transition(.blurReplace)
        case .text(let text):
          Text(text).id(text).transition(.blurReplace)
        }
      }
    }
    .font(.footnote).foregroundStyle(Color.liveQuiet).lineLimit(state.status == "error" ? 2 : 1)
    .animation(still ? .liveStill : .liveSettle, value: line)
  }

  @ViewBuilder private func controls(_ state: LiveCallEngine.State, size: LiveCallEngine.Size) -> some View {
    if state.status == "error" {
      // A call that can't start for want of the microphone is fixed in Settings, not by trying again.
      let settings = (state.error ?? "").contains("Settings")
      HStack(spacing: 8) {
        Button(settings ? "Settings" : "Try again") {
          if settings, let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
          } else {
            engine.retry()
          }
        }
        .font(.subheadline.weight(.medium)).foregroundStyle(NativePalette.text).fixedSize()
        .padding(.horizontal, 16).frame(height: 44).background(Capsule().fill(NativePalette.text.opacity(0.1)))
        // A control of fixed size, like the round ones beside it: larger type gets the large content viewer.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge).accessibilityShowsLargeContentViewer()
        .buttonStyle(LiveCallPress()).accessibilityIdentifier("live-retry")
        LiveCallRound(label: "Dismiss", symbol: "xmark") { engine.dismissError() }
          .accessibilityIdentifier("live-dismiss")
      }
      .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .trailing)))
    } else {
      let live = state.status == "live"
      HStack(spacing: 8) {
        LiveCallRound(
          label: "Mute", value: state.muted ? "On" : "Off", symbol: state.muted ? "mic.slash.fill" : "mic.fill",
          on: state.muted
        ) { engine.setMuted(!state.muted) }
          .disabled(!live).accessibilityIdentifier("live-mute")
        if !away {
          LiveCallRound(
            label: "Captions", value: size == .bar ? "Off" : "On", symbol: "captions.bubble", on: size != .bar
          ) { engine.size = size == .bar ? .open : .bar }
            .disabled(!live).accessibilityIdentifier("live-captions")
            .transition(.opacity.combined(with: .scale(scale: 0.5)))
        }
        Button { engine.end() } label: {
          Image(systemName: "phone.down.fill").font(.system(size: 17, weight: .medium)).foregroundStyle(.white)
            .frame(width: 44, height: 44).background(Circle().fill(Color.liveEnd)).contentShape(Circle())
        }
        .buttonStyle(LiveCallPress()).accessibilityLabel("End call").accessibilityIdentifier("live-end")
        .accessibilityShowsLargeContentViewer { Label("End call", systemImage: "phone.down.fill") }
      }
      // Once the call is over the controls step back and "Call ended" has the bar to itself.
      .disabled(!state.active).opacity(state.active ? 1 : 0).scaleEffect(state.active ? 1 : 0.9, anchor: .trailing)
      .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .trailing)))
    }
  }

  // MARK: Open and settings

  /// What the glass grows upward to show: the captions over the work the call handed off, or the call's settings.
  private func upper(_ state: LiveCallEngine.State, size: LiveCallEngine.Size, name: String, color: Color) -> some View {
    VStack(spacing: 0) {
      strip(size)
      ZStack(alignment: .bottom) {
        if size == .settings {
          LiveCallOptions(engine: engine)
            .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
        } else {
          VStack(spacing: 0) {
            LiveCallCaptions(
              lines: state.transcript.map { LiveCaption(caller: $0.who == "caller", text: $0.text) }, botName: name
            ).accessibilityIdentifier("live-transcript")
            // Only while there is any: what the call handed to the agent, newest last.
            ForEach(state.work.suffix(3)) { work in
              LiveCallWorkRow(work: work, color: color) { jump(work) }
                .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
            }
          }
          .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
        }
      }
    }
  }

  /// The top of the open glass: the grabber, with where the sound goes and the call's settings either side of it.
  private func strip(_ size: LiveCallEngine.Size) -> some View {
    ZStack {
      Button { engine.size = .bar } label: {
        Capsule().fill(NativePalette.text.opacity(pull == 0 ? 0.2 : 0.4)).frame(width: 36, height: 5)
          .frame(width: 96, height: 30, alignment: .top).padding(.top, 8).contentShape(Rectangle())
      }
      .buttonStyle(LiveCallPress(scale: 0.9))
      .accessibilityLabel(size == .settings ? "Hide settings" : "Hide captions").accessibilityIdentifier("live-handle")
      HStack(spacing: 0) {
        LiveCallRoute().frame(width: 44, height: 44).scaleEffect(0.74).accessibilityIdentifier("live-route")
        Spacer(minLength: 0)
        Button { engine.size = size == .settings ? .open : .settings } label: {
          Image(systemName: "slider.horizontal.3").font(.system(size: 15, weight: .medium))
            .foregroundStyle(size == .settings ? NativePalette.text : Color.liveQuiet)
            .frame(width: 30, height: 30)
            .background(Circle().fill(NativePalette.text.opacity(size == .settings ? 0.12 : 0)))
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(LiveCallPress()).accessibilityLabel("Voice settings")
        .accessibilityAddTraits(size == .settings ? .isSelected : []).accessibilityIdentifier("live-settings")
        .accessibilityShowsLargeContentViewer { Label("Voice settings", systemImage: "slider.horizontal.3") }
      }
      .padding(.horizontal, 5)
    }
    .frame(height: 44)
  }

  /// A result opens where it was posted, and the glass folds out of its way.
  private func jump(_ work: LiveCallEngine.Work) {
    guard let channel = engine.bot?.dmChannelId, let message = work.messageId else { return }
    landed = nil
    engine.size = .bar
    Task { await store?.open(channel, messageID: message) }
  }
}

/// A springy press, for everything on the bar that's pressed.
private struct LiveCallPress: ButtonStyle {
  var scale: CGFloat = 0.9
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.scaleEffect(configuration.isPressed ? scale : 1)
      .animation(configuration.isPressed ? .easeOut(duration: 0.09) : .livePop, value: configuration.isPressed)
  }
}

/// One of the bar's round glass buttons. A toggle that is on fills, as in the Phone app.
private struct LiveCallRound: View {
  let label: String
  var value: String? = nil
  let symbol: String
  var on = false
  let action: () -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 17, weight: .medium))
        .contentTransition(.symbolEffect(.replace))
        .foregroundStyle(on ? (scheme == .dark ? Color.black : Color.white) : NativePalette.text)
        .frame(width: 44, height: 44)
        .background(Circle().fill(NativePalette.text.opacity(on ? 1 : scheme == .dark ? 0.13 : 0.07)))
        .opacity(enabled ? 1 : 0.4)
        .contentShape(Circle())
        .animation(.easeOut(duration: 0.2), value: on)
        .animation(.easeOut(duration: 0.2), value: enabled)
    }
    .buttonStyle(LiveCallPress())
    .accessibilityLabel(label).accessibilityValue(value ?? "").accessibilityAddTraits(on ? .isSelected : [])
    .accessibilityShowsLargeContentViewer { Label(label, systemImage: symbol) }
  }
}

/// Where the call's sound goes (speaker, AirPods, a car): the system's own route button, one tap as in a phone call.
private struct LiveCallRoute: UIViewRepresentable {
  func makeUIView(context: Context) -> AVRoutePickerView {
    let view = AVRoutePickerView()
    view.prioritizesVideoDevices = false
    view.backgroundColor = .clear
    view.tintColor = UIColor.label.withAlphaComponent(0.6)
    view.activeTintColor = .label
    return view
  }
  func updateUIView(_ view: AVRoutePickerView, context: Context) {}
}

/// A call that fails gets one short shake, like a wrong passcode.
private struct LiveCallShake: GeometryEffect {
  var animatableData: Double
  func effectValue(size: CGSize) -> ProjectionTransform {
    let turn = animatableData - animatableData.rounded(.down)
    return ProjectionTransform(CGAffineTransform(translationX: 5 * sin(turn * .pi * 4) * (1 - turn), y: 0))
  }
}

/// The call's sound, eased, for whatever moves with the voice. One per engine; whoever draws a frame steps it to that
/// frame's time.
@MainActor final class LiveCallSound {
  /// How loud each side is (0…1, eased).
  private(set) var voice = 0.0
  private(set) var mic = 0.0
  /// The call is up (0…1, eased).
  private(set) var live = 0.0
  /// The Bot is the one talking (0…1, eased), for its face.
  private(set) var glow = 0.0
  /// The caller's microphone is open (0…1, eased): up and not muted.
  private(set) var open = 0.0
  private var last: Date?

  /// RMS level → 0…1, so quiet speech still shows and loud speech doesn't clip flat.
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
    voice = toward(voice, up ? loudness(levels.voice) : 0)
    mic = toward(mic, up && !muted ? loudness(levels.mic) : 0)
    live += ((up ? 1 : 0) - live) * (1 - exp(-dt / 0.17))
    open += ((up && !muted ? 1 : 0) - open) * (1 - exp(-dt / 0.09))
    let speaking = up && voice >= mic ? Self.ramp(voice, 0.08, 0.5) : 0
    glow += (speaking - glow) * (1 - exp(-dt / 0.12))
    if glow < 0.004 { glow = 0 }
  }

  func reset() {
    voice = 0
    mic = 0
    glow = 0
  }
}

/// The Bot on the bar. It is the call's voice: its face swells a little with each word it says, and waits, dimmed,
/// until the call is up.
private struct LiveCallFace: View {
  let engine: LiveCallEngine
  let color: Color
  @Environment(\.accessibilityReduceMotion) private var still
  var body: some View {
    TimelineView(.animation) { context in
      let sound = engine.heard(at: context.date)
      let waiting = engine.state.status == "connecting" || engine.state.status == "reconnecting"
      RobotAvatar(color: color, size: 34).scaleEffect(still ? 1 : 1 + sound.glow * 0.09)
        .opacity(waiting ? 0.45 : 1).animation(.easeOut(duration: 0.3), value: waiting)
    }.accessibilityHidden(true)
  }
}

/// The caller's microphone, small: three bars that rise while they're heard, rest low in silence, and lie flat while
/// muted.
private struct LiveCallMeter: View {
  let engine: LiveCallEngine
  let muted: Bool
  /// It grows with the type of the line it sits on.
  @ScaledMetric(relativeTo: .footnote) private var scale: CGFloat = 1
  private static let weights: [Double] = [0.62, 1, 0.78]
  /// Each bar wanders a little on its own, so the three never move as one block.
  private static func height(_ index: Int, level: Double, open: Double, time: Double, in full: CGFloat) -> CGFloat {
    let phase: Double = time * (9 + Double(index) * 2.3) + Double(index) * 1.7
    let wander: Double = 0.78 + 0.22 * sin(phase)
    let reach: Double = min(1, level * 1.25 * weights[index] * wander)
    let rest: Double = Double(full) * (0.21 + 0.25 * weights[index] * open)
    return CGFloat(rest) + (full - CGFloat(rest)) * CGFloat(reach)
  }
  var body: some View {
    TimelineView(.animation) { context in
      let sound = engine.heard(at: context.date)
      let level = sound.mic
      let open = sound.open
      let time = context.date.timeIntervalSinceReferenceDate
      Canvas { canvas, size in
        let wide = size.width * 2.5 / 11.5
        for index in 0..<Self.weights.count {
          let tall = Self.height(index, level: level, open: open, time: time, in: size.height)
          let frame = CGRect(x: CGFloat(index) * (size.width - wide) / 2, y: (size.height - tall) / 2, width: wide, height: tall)
          canvas.fill(Path(roundedRect: frame, cornerRadius: wide / 2), with: .color(Color.liveQuiet))
        }
      }
    }
    .frame(width: 11.5 * scale, height: 12 * scale).opacity(muted ? 0.6 : 1).accessibilityHidden(true)
  }
}

/// A line of a call, as its captions show it.
struct LiveCaption: Hashable {
  let caller: Bool
  let text: String
}

/// Words laid out the way text wraps, so each can arrive on its own.
private struct LiveWordFlow: Layout {
  var space: CGFloat = 4.1
  var leading: CGFloat = 2
  /// A word's size: its own, unless it is longer than a whole line (an address read out), which wraps within one.
  private func size(_ subview: LayoutSubview, in width: CGFloat) -> CGSize {
    let size = subview.sizeThatFits(.unspecified)
    guard size.width > width, width.isFinite, width > 0 else { return size }
    return subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
  }
  private func rows(_ width: CGFloat, _ subviews: Subviews) -> [(range: Range<Int>, width: CGFloat, height: CGFloat)] {
    var rows: [(range: Range<Int>, width: CGFloat, height: CGFloat)] = []
    var start = 0
    var used: CGFloat = 0
    var tall: CGFloat = 0
    for (index, subview) in subviews.enumerated() {
      let size = size(subview, in: width)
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
      var x = bounds.minX
      for index in row.range {
        let size = size(subviews[index], in: bounds.width + 1)
        subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
        x += size.width + space
      }
      y += row.height + leading
    }
  }
}

/// How something on the glass arrives and leaves: through a little blur.
private struct LiveCallHaze: ViewModifier {
  let on: Bool
  func body(content: Content) -> some View { content.blur(radius: on ? 5 : 0).opacity(on ? 0 : 1) }
}

/// What's being said, as plain text: the Bot's words in the text color, the caller's quieter, the newest line at the
/// bottom, each word coming in as it's heard. It grows with the call up to a few lines, then older lines fade out
/// under the top edge.
struct LiveCallCaptions: View {
  let lines: [LiveCaption]
  let botName: String
  @Environment(\.accessibilityReduceMotion) private var still
  @ScaledMetric(relativeTo: .subheadline) private var space: CGFloat = 4.1
  @ScaledMetric(relativeTo: .subheadline) private var maxHeight: CGFloat = 132
  @State private var height: CGFloat = 0
  /// Lines still short enough ago to be changing are laid out word by word.
  private static let flowing = 3
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 7) {
        if lines.isEmpty { Text("Listening…").foregroundStyle(Color.liveQuiet) }
        ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
          Group {
            if index >= lines.count - Self.flowing {
              let words = line.text.split(separator: " ")
              LiveWordFlow(space: space) {
                ForEach(Array(words.enumerated()), id: \.offset) { _, word in
                  Text(word).transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
                }
              }
              .animation(.easeOut(duration: 0.28), value: words.count)
            } else {
              Text(line.text).lineSpacing(2)
            }
          }
          .foregroundStyle(line.caller ? Color.liveQuiet : NativePalette.text)
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel((line.caller ? "You" : botName) + ": " + line.text)
          .transition(.opacity)
        }
      }
      .font(.subheadline)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 16).padding(.top, 2).padding(.bottom, 10)
      .animation(still ? .liveStill : .liveSettle, value: lines.count)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tall in
        // Its first size is where it starts, not a change to animate.
        var change = Transaction(animation: height == 0 || still ? nil : .liveSettle)
        change.disablesAnimations = height == 0
        withTransaction(change) { height = tall }
      }
    }
    .defaultScrollAnchor(.bottom)
    .scrollBounceBehavior(.basedOnSize)
    .scrollIndicators(.hidden)
    .frame(height: min(max(height, 30), maxHeight))
    // Older lines fade out under the top edge once there's more than fits.
    .mask(
      LinearGradient(
        stops: [
          .init(color: .black.opacity(height > maxHeight ? 0 : 1), location: 0),
          .init(color: .black, location: 0.3), .init(color: .black, location: 1),
        ], startPoint: .top, endPoint: .bottom)
    )
  }
}

/// Something the call handed to the agent: a spinner while the agent has it, a check once its result is in the chat,
/// and from then a way to that result.
private struct LiveCallWorkRow: View {
  let work: LiveCallEngine.Work
  let color: Color
  let open: () -> Void
  var body: some View {
    let landed = work.landedAt != nil
    Button(action: open) {
      HStack(spacing: 9) {
        ZStack {
          ProgressView().controlSize(.small).opacity(landed ? 0 : 1).scaleEffect(landed ? 0.4 : 1)
          Image(systemName: "checkmark.circle.fill").font(.system(size: 17)).foregroundStyle(color)
            .symbolEffect(.bounce, options: .nonRepeating, value: landed)
            .opacity(landed ? 1 : 0).scaleEffect(landed ? 1 : 0.4)
        }
        .frame(width: 20, height: 20).animation(.livePop, value: landed)
        // Quiet while the agent has it; in the text color once there is something to open.
        Text(work.title).font(.footnote).foregroundStyle(landed ? NativePalette.text : Color.liveQuiet).lineLimit(2)
          .multilineTextAlignment(.leading)
          .animation(.easeOut(duration: 0.25), value: landed)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 14).frame(minHeight: 40).contentShape(Rectangle())
    }
    .buttonStyle(LiveCallPress(scale: 0.98)).disabled(!landed)
    .accessibilityElement(children: .ignore).accessibilityLabel(work.title)
    .accessibilityValue(landed ? "In the chat" : "Working").accessibilityHint(landed ? "Shows the result" : "")
    .accessibilityIdentifier("live-work-" + work.id)
  }
}

/// Voice, pace and language for calls on this device, on the glass, as the system's own controls. A voice or pace
/// picked during a call applies right away.
struct LiveCallOptions: View {
  let engine: LiveCallEngine
  @AppStorage private var voice: String
  @AppStorage(LiveCallEngine.speedKey) private var speed = 1.0
  @AppStorage(LiveCallEngine.languageKey) private var language = ""
  @Environment(\.dynamicTypeSize) private var type
  @Environment(\.accessibilityReduceMotion) private var still
  /// The language picked isn't the one this call is in.
  @State private var noted = false
  private let provider: String

  init(engine: LiveCallEngine) {
    self.engine = engine
    provider = engine.state.provider ?? "openai"
    _voice = AppStorage(wrappedValue: "", LiveCallEngine.voiceKey + provider)
  }

  private func name(_ code: String) -> String { Locale.current.localizedString(forLanguageCode: code) ?? code }
  var body: some View {
    let voices = engine.options.voices[provider] ?? []
    VStack(spacing: 0) {
      row("Voice") {
        let chosen = voice.isEmpty ? voices.first ?? "" : voice
        Menu {
          Picker("Voice", selection: Binding { chosen } set: { engine.setVoice($0, for: provider) }) {
            ForEach(voices, id: \.self) { name in Text(name.prefix(1).uppercased() + name.dropFirst()).tag(name) }
          }
        } label: { value(chosen.prefix(1).uppercased() + chosen.dropFirst()) }
          .accessibilityLabel("Voice").accessibilityIdentifier("live-voice")
      }
      row("Speed") {
        Picker("Speed", selection: Binding { speed > 0 ? speed : 1 } set: { engine.setSpeed($0) }) {
          ForEach(engine.options.speeds, id: \.self) { option in Text(option.label).tag(option.value) }
        }
        .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 256).accessibilityIdentifier("live-speed")
      }
      row("Language") {
        Menu {
          Picker("Language", selection: Binding { language } set: { engine.setLanguage($0.isEmpty ? nil : $0) }) {
            Text("Automatic").tag("")
            ForEach(engine.options.languages, id: \.self) { code in Text(name(code)).tag(code) }
          }
        } label: { value(language.isEmpty ? "Automatic" : name(language)) }
          .accessibilityLabel("Language").accessibilityIdentifier("live-language")
      }
      // Said only once it's true: a call keeps the language it began in.
      if noted {
        Text("Your next call starts in this language.")
          .font(.caption).foregroundStyle(Color.liveQuiet)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 2).padding(.bottom, 10)
          .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
      }
    }
    .padding(.horizontal, 16).padding(.bottom, 4)
    .onAppear { noted = language != engine.spoken }
    // The glass grows for the note, so the change is animated from here up.
    .onChange(of: language) {
      withAnimation(still ? .liveStill : .liveSettle) { noted = language != engine.spoken }
    }
  }

  private func row<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    let label = Text(title).font(.subheadline).foregroundStyle(NativePalette.text)
    let control = content()
    return Group {
      if type.isAccessibilitySize {
        // Large type: the control goes under its label.
        VStack(alignment: .leading, spacing: 0) {
          label.padding(.top, 8)
          control.frame(maxWidth: .infinity, alignment: .trailing)
        }
      } else {
        HStack(spacing: 12) {
          label
          Spacer(minLength: 8)
          control
        }.frame(minHeight: 44)
      }
    }
  }

  /// A menu's current choice, as a pop-up button shows it.
  private func value<S: StringProtocol>(_ text: S) -> some View {
    HStack(spacing: 5) {
      Text(text).font(.subheadline).contentTransition(.opacity).animation(.easeOut(duration: 0.2), value: String(text))
      Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
    }
    .foregroundStyle(Color.liveQuiet).frame(minHeight: 44).contentShape(Rectangle())
    .accessibilityValue(String(text))
  }
}

/// Calls a Bot. During the call with it, brings the call's captions up.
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
      // On a call with this Bot the button is the call's mark, at the top of its chat: green, and moving while it's live.
      Image(systemName: "waveform").font(.system(size: 18, weight: here ? .semibold : .regular))
        .symbolEffect(.bounce, value: taps)
        .symbolEffect(.variableColor.iterative, options: .repeating, isActive: here && engine.state.status == "live" && !engine.state.muted)
        .foregroundStyle(here ? Color.liveOn : NativePalette.text).frame(width: 44, height: 44)
        .animation(.easeOut(duration: 0.25), value: here)
    }.buttonStyle(LiveCallPress()).accessibilityLabel(here ? "On a call with \(bot.name)" : "Call \(bot.name)")
      .sensoryFeedback(.impact(weight: .light), trigger: taps)
      .accessibilityIdentifier("live-call")
  }
}

/// Which conversation the call is in, said in green on its row in the list: a small moving mark and how long it's been.
struct LiveCallMark: View {
  let channelId: String
  @Environment(\.accessibilityReduceMotion) private var still
  var body: some View {
    let engine = LiveCallEngine.shared
    let state = engine.state
    if state.active, engine.bot?.dmChannelId == channelId {
      HStack(spacing: 4) {
        Image(systemName: "waveform").font(.system(size: 12, weight: .semibold))
          .symbolEffect(.variableColor.iterative, options: .repeating, isActive: state.status == "live" && !state.muted)
        if state.status == "live", let startedAt = state.startedAt {
          let start = Date(timeIntervalSince1970: startedAt / 1000)
          TimelineView(.periodic(from: start, by: 1)) { context in
            let seconds = max(0, Int(context.date.timeIntervalSince(start) + 0.05))
            Text(clock(Double(seconds))).monospacedDigit().contentTransition(.numericText(value: Double(seconds)))
              .animation(still ? nil : .snappy(duration: 0.32), value: seconds)
          }
        }
      }
      .font(.system(size: 13, weight: .medium)).foregroundStyle(Color.liveOn).fixedSize()
      .accessibilityElement(children: .ignore).accessibilityLabel("On a call")
      .accessibilityIdentifier("live-call-mark")
    }
  }
}

/// A finished call in the chat: one quiet line saying what it was about and how long it ran. Touching it shows what
/// was said.
struct LiveCallRecordRow: View {
  let lines: [LiveCallLine]
  var length: String? = nil
  @State private var open = false
  var body: some View {
    VStack(spacing: 4) {
      Button { withAnimation(.liveSettle) { open.toggle() } } label: {
        HStack(spacing: 5) {
          Image(systemName: "waveform").font(.system(size: 11, weight: .medium))
          Text(LiveCallLine.title(lines, maxChars: 40) ?? "Voice chat").lineLimit(1)
          if let length { Text("· " + length).monospacedDigit().fixedSize() }
        }
        .font(.caption).foregroundStyle(NativePalette.muted)
        .padding(.horizontal, 12).frame(minHeight: 28).contentShape(Rectangle())
      }
      .buttonStyle(LiveCallPress(scale: 0.97)).accessibilityHint(open ? "Hides what was said" : "Shows what was said")
      if open {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
            let caller = line.who == "Caller"
            Text(line.text)
              .foregroundStyle(caller ? Color.liveQuiet : NativePalette.text)
              .frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityLabel((caller ? "You" : line.who.isEmpty ? "Bot" : line.who) + ": " + line.text)
          }
        }
        .font(.footnote).padding(.horizontal, 28).padding(.bottom, 8)
        .transition(.modifier(active: LiveCallHaze(on: true), identity: LiveCallHaze(on: false)))
      }
    }.frame(maxWidth: .infinity)
      .sensoryFeedback(.selection, trigger: open)
  }
}
