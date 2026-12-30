import Foundation

public enum InboxActivity: Equatable, Sendable {
  case idle
  case working
  case needsAnswer
}

/// How pinned chats share the top of the list. Where three don't fit at full size, as in a
/// sidebar, they shrink to fit; more than three leave the next one showing at the edge, so it
/// is clear the strip scrolls.
public struct PinnedStripLayout: Equatable, Sendable {
  public let item: Double
  public let spacing: Double
  public let avatar: Double
  /// Names wrap under the smaller pictures.
  public let isCompact: Bool

  public init(count: Int, width: Double) {
    let full = (item: 100.0, spacing: 20.0)
    let count = max(1, count)
    let whole = Double(count) * (full.item + full.spacing) - full.spacing
    let peeking = 3.3 * full.item + 3 * full.spacing
    if whole <= width || (count > 3 && width >= peeking) {
      item = full.item
      spacing = full.spacing
      avatar = 80
      isCompact = false
      return
    }
    spacing = 12
    let gaps = Double(min(count, 4) - 1) * spacing
    let shown = count > 3 ? 3.35 : Double(count)
    item = min(full.item, max(56, ((width - gaps) / shown).rounded(.down)))
    avatar = min(80, item - 12)
    isCompact = true
  }
}

public enum InboxPresentation {
  /// Runs and current history must already be scoped to the row's bot or channel,
  /// including background work. Latest supplies previews independently of pending cards
  /// in history and overrides a history copy of the same message.
  public static func activity(
    latest: Message?, runs: [Run], messages: [Message] = []
  ) -> InboxActivity {
    if let latest, needsAnswer(latest) { return .needsAnswer }
    if messages.contains(where: { $0.id != latest?.id && needsAnswer($0) }) {
      return .needsAnswer
    }
    return runs.contains(where: \.isActive) ? .working : .idle
  }

  public static func preview(_ message: Message) -> String {
    message.previewText
  }

  public static func previewSymbol(_ message: Message) -> String? {
    if message.metadata["type"].string == "widget" { return nil }
    return message.isAttachmentOnly ? "paperclip" : nil
  }

  public static func dateLabel(
    _ date: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current
  ) -> String {
    let days = calendar.dateComponents(
      [.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)
    ).day ?? Int.max
    if days == 1 { return "Yesterday" }
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.calendar = calendar
    formatter.timeZone = calendar.timeZone
    switch days {
    case 0: formatter.dateFormat = "h:mm a"
    case 2..<7: formatter.dateFormat = "EEEE"
    default: formatter.dateFormat = "MMM d"
    }
    return formatter.string(from: date)
  }

  private static func needsAnswer(_ message: Message) -> Bool {
    guard message.sender == "agent", !message.metadata["branched"].bool else { return false }
    let metadata = message.metadata
    let state = metadata["cardState"].string
    guard state.isEmpty || state == "pending" else { return false }
    switch metadata["type"].string {
    case "widget":
      // Ordinary questions use their card, composer hint, and unread state.
      // Persistent attention badges belong to requests that still need an action.
      return false
    case "secret-request":
      return !metadata["secretProvided"].bool
    case "user-form", "external-draft", "imessage-send":
      return true
    case "computer-handoff":
      return ["", "requested", "active", "started"].contains(metadata["computerHandoffState"].string)
    default:
      return false
    }
  }
}
