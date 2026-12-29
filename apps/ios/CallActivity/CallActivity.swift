import ActivityKit
import AppIntents
import Foundation

/// A call with a Bot as the system shows it once the app is out of sight: in the Dynamic Island and on the Lock
/// Screen. Compiled into the app, which starts and updates it, and into the widget extension, which draws it.
struct LiveCallActivityAttributes: ActivityAttributes {
  /// Everything is state: a call can move to another Bot, which changes who it is with.
  struct ContentState: Codable, Hashable, Sendable {
    enum Phase: String, Codable, Sendable {
      case connecting, live, reconnecting, ended, dropped
    }
    var phase: Phase
    var botName: String
    /// The Bot's robot and colour (a hex string), as the app draws it.
    var icon: String
    var color: String
    /// The call's chat.
    var link: URL?
    /// When the call connected: the clock counts from here.
    var startedAt: Date?
    var muted = false
    /// The phone has the call on hold (the caller took another call).
    var held = false
    /// What the Bot's agent is on, if anything: how many requests, and the newest one.
    var working = 0
    var workTitle: String?
    /// A result that has just reached the chat.
    var landedTitle: String?
    /// How long a finished call ran ("0:48").
    var length: String?

    var over: Bool { phase == .ended || phase == .dropped }
  }
}

/// What the buttons on the call do. The app sets these; in the widget extension they stay empty, since the system
/// runs a Live Activity's intents in the app.
@MainActor enum LiveCallControls {
  static var toggleMute: (() -> Void)?
  static var end: (() -> Void)?
}

struct LiveCallMuteIntent: LiveActivityIntent {
  static let title: LocalizedStringResource = "Mute or unmute the call"
  static let isDiscoverable = false
  @MainActor func perform() async throws -> some IntentResult {
    LiveCallControls.toggleMute?()
    return .result()
  }
}

struct LiveCallEndIntent: LiveActivityIntent {
  static let title: LocalizedStringResource = "End the call"
  static let isDiscoverable = false
  @MainActor func perform() async throws -> some IntentResult {
    LiveCallControls.end?()
    return .result()
  }
}
