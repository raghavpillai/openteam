import ActivityKit
import UIKit

/// Keeps the system's view of a call (the Dynamic Island and the Lock Screen, drawn by the CallActivity extension) in
/// step with the engine, so the call stays in sight and in reach after the caller leaves the app or locks the phone.
@MainActor final class LiveCallActivity {
  typealias Content = LiveCallActivityAttributes.ContentState

  /// `Activity` isn't `Sendable` in every SDK this builds with; its methods are safe to call from anywhere.
  private struct Held: @unchecked Sendable {
    let activity: Activity<LiveCallActivityAttributes>
  }

  private var held: Held?
  /// A finished call's activity while it still says so on the Lock Screen.
  private var lingering: Held?
  /// What the activity shows now; nil once its call is over.
  private var shown: Content?
  /// This call has no activity (Live Activities are off for the app, or the system declined): don't ask again
  /// each time the call changes.
  private var declined = false
  /// Updates and the ending go to the system one at a time, in the order they were made.
  private var last: Task<Void, Never>?
  /// Work already seen as landed, and the result being announced.
  private var landings: Set<String> = []
  private var landedTitle: String?
  private var announcement: Task<Void, Never>?
  private var pulse: Task<Void, Never>?
  private var closing: NSObjectProtocol?

  /// How long the app vouches for what it last said. It says it again every minute, so an activity outliving the app
  /// (closed or killed mid-call) soon reads as a finished call instead of counting on.
  private static let vouch: TimeInterval = 150

  init() {
    // Left on screen by a run that ended mid-call.
    for stray in Activity<LiveCallActivityAttributes>.activities {
      let stray = Held(activity: stray)
      Task { await stray.activity.end(nil, dismissalPolicy: .immediate) }
    }
    closing = NotificationCenter.default.addObserver(
      forName: UIApplication.willTerminateNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.close() }
    }
  }

  /// The call changed.
  func sync(_ state: LiveCallEngine.State, was previous: LiveCallEngine.State, bot: Bot?, held: Bool = false) {
    if !state.active { declined = false }
    if state.active {
      let done = Set(state.work.filter { $0.landedAt != nil }.map(\.id))
      if previous.active, let work = state.work.last(where: { $0.landedAt != nil && !landings.contains($0.id) }) {
        announce(work.title)
      }
      landings = done
      show(content(state, bot: bot, held: held))
    } else if previous.active, var final = shown {
      // Like a phone call: it says the call is over, then leaves. One that never connected just leaves.
      let dropped = state.status == "error"
      final.phase = dropped ? .dropped : .ended
      final.length = dropped ? nil : previous.startedAt.map {
        LiveCallEngine.clockLength(Date().timeIntervalSince1970 - $0 / 1000)
      }
      final.landedTitle = nil
      finish(final, linger: previous.startedAt == nil ? 0 : dropped ? 120 : 4)
    } else if state.status == "idle" {
      // A dropped call's notice was dismissed in the app.
      finish(nil, linger: 0)
    }
  }

  private func content(_ state: LiveCallEngine.State, bot: Bot?, held: Bool) -> Content {
    // After a transfer the call is with another Bot than the one it started with.
    let bot = bot?.id == state.botId ? bot : nil
    let out = state.work.filter { $0.landedAt == nil }
    return Content(
      phase: state.status == "live" ? .live : state.status == "reconnecting" ? .reconnecting : .connecting,
      botName: state.botName ?? bot?.name ?? "Bot",
      icon: bot?.icon ?? "",
      color: bot?.color ?? "",
      link: bot.flatMap { Self.link(to: $0.dmChannelId) },
      startedAt: state.startedAt.map { Date(timeIntervalSince1970: $0 / 1000) },
      muted: state.muted,
      held: held,
      working: out.count,
      workTitle: out.last?.title,
      landedTitle: landedTitle)
  }

  /// The chat's link in this build's own scheme.
  private static func link(to channel: String) -> URL? {
    let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]]
    guard let scheme = (types?.first?["CFBundleURLSchemes"] as? [String])?.first else { return nil }
    return URL(string: "\(scheme)://chat/\(channel)")
  }

  /// A result reached the chat: the activity says which for a few seconds (longer than the bar does, since it is
  /// read at a glance from further away).
  private func announce(_ title: String) {
    landedTitle = title
    announcement?.cancel()
    announcement = Task {
      try? await Task.sleep(for: .seconds(8))
      guard !Task.isCancelled else { return }
      landedTitle = nil
      if var content = shown {
        content.landedTitle = nil
        show(content)
      }
    }
  }

  private func show(_ content: Content) {
    if shown == nil {
      guard !declined else { return }
      // A call that just finished may still be saying so.
      finish(nil, linger: 0)
      // Only possible with the app in front, which is where calls start.
      guard ActivityAuthorizationInfo().areActivitiesEnabled,
        let activity = try? Activity.request(attributes: LiveCallActivityAttributes(), content: Self.vouched(content))
      else {
        declined = true
        return
      }
      held = Held(activity: activity)
      shown = content
      pulse = Task {
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(60))
          if !Task.isCancelled, let shown { push(shown) }
        }
      }
    } else if content != shown {
      shown = content
      push(content)
    }
  }

  private static func vouched(_ content: Content) -> ActivityContent<Content> {
    ActivityContent(state: content, staleDate: Date().addingTimeInterval(vouch))
  }

  private func push(_ content: Content) {
    guard let held else { return }
    let prior = last
    last = Task {
      await prior?.value
      await held.activity.update(Self.vouched(content))
    }
  }

  /// Ends the activity, showing `final` (or what it showed) for `linger` seconds on the Lock Screen first.
  private func finish(_ final: Content?, linger: TimeInterval) {
    if let lingering {
      // The last call's notice has been seen to, or another call is starting.
      self.lingering = nil
      let prior = last
      last = Task {
        await prior?.value
        await lingering.activity.end(nil, dismissalPolicy: .immediate)
      }
    }
    guard let held else { return }
    self.held = nil
    if linger > 0 { lingering = held }
    shown = nil
    landings = []
    landedTitle = nil
    announcement?.cancel()
    pulse?.cancel()
    let prior = last
    last = Task {
      await prior?.value
      await held.activity.end(
        final.map { ActivityContent(state: $0, staleDate: nil) },
        dismissalPolicy: linger > 0 ? .after(Date().addingTimeInterval(linger)) : .immediate)
    }
  }

  /// The app is closing, and its call with it: take the activity down before the process goes.
  private func close() {
    guard let held = held ?? lingering else { return }
    self.held = nil
    lingering = nil
    let done = DispatchSemaphore(value: 0)
    Task.detached {
      await held.activity.end(nil, dismissalPolicy: .immediate)
      done.signal()
    }
    _ = done.wait(timeout: .now() + 1)
  }
}
