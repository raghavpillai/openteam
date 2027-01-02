import Foundation

/// Only open-ended metadata uses JSON. Stable transport fields remain typed and validated.
public enum JSON: Codable, Sendable, Equatable, Hashable {
  case object([String: JSON])
  case array([JSON])
  case string(String)
  case number(Double)
  case bool(Bool)
  case null
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let v = try? c.decode(Bool.self) {
      self = .bool(v)
    } else if let v = try? c.decode(String.self) {
      self = .string(v)
    } else if let v = try? c.decode(Double.self) {
      self = .number(v)
    } else if let v = try? c.decode([JSON].self) {
      self = .array(v)
    } else {
      self = .object(try c.decode([String: JSON].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .object(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .bool(let v): try c.encode(v)
    case .null: try c.encodeNil()
    }
  }
  public subscript(_ key: String) -> JSON {
    get {
      if case .object(let o) = self { return o[key] ?? .null }
      return .null
    }
    set {
      var o = object
      o[key] = newValue
      self = .object(o)
    }
  }
  public var object: [String: JSON] {
    if case .object(let v) = self { return v }
    return [:]
  }
  public var array: [JSON] {
    if case .array(let v) = self { return v }
    return []
  }
  public var string: String {
    if case .string(let v) = self { return v }
    return ""
  }
  public var bool: Bool {
    if case .bool(let v) = self { return v }
    return false
  }
  public var int: Int {
    if case .number(let v) = self { return Int(v) }
    return 0
  }
  public func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
  }
  public static func encode<T: Encodable>(_ value: T) throws -> JSON {
    try JSONDecoder().decode(JSON.self, from: JSONEncoder().encode(value))
  }
}

public struct Bot: Codable, Identifiable, Sendable, Hashable {
  public var id: String
  public var name: String
  public var title: String
  public var description: String
  public var icon: String
  public var color: String
  public var hasAvatar: Bool
  public var notificationsEnabled: Bool
  public var hiddenFromSidebar: Bool
  /// Email and Slack drafts send without a review card.
  public var draftingDisabled: Bool?
  /// Addresses this Bot may email without a review card.
  public var draftAllowedRecipients: [String]?
  public var status: String
  public var conversationId: String
  public var dmChannelId: String
  public var updatedAt: String?
}
public struct Channel: Codable, Identifiable, Sendable, Hashable {
  public struct Member: Codable, Sendable, Hashable {
    public var botId: String
    public var ordinal: Int
  }
  public var id: String
  public var kind: String
  public var name: String
  public var description: String
  public var hasAvatar: Bool
  public var directKey: String?
  public var hiddenFromSidebar: Bool?
  public var members: [Member]
  public var unreadCount: Int?
  public var notificationState: JSON?
  public var updatedAt: String
  public var isGroup: Bool { kind == "group" }
  /// A group chat with one bot is named after that bot by default, so without a label its
  /// row reads exactly like the bot's own chat.
  public var showsGroupLabel: Bool { isGroup && members.count == 1 }
}
public struct Asset: Codable, Sendable, Hashable, Identifiable {
  public var assetId: String
  public var fileName: String
  public var mimeType: String
  public var byteSize: Int
  public var kind: String
  public var width: Int?
  public var height: Int?
  public var alt: String?
  public var id: String { assetId }
}
/// One line of a live call's notes: who said it ("Caller" or the Bot's name) and what.
public struct LiveCallLine: Sendable, Hashable {
  public let who: String
  public let text: String
  public init(who: String, text: String) {
    self.who = who
    self.text = text
  }
  /// The call's title: the caller's first real sentence (as the desktop titles its call records).
  public static func title(_ lines: [LiveCallLine], maxChars: Int = 60) -> String? {
    let filler = #"^(?:(?:hi|hey|hello|okay|ok|so|um+|uh+|yeah|alright|right)\b[\s,.!?\-—–]*)+"#
    for line in lines where line.who == "Caller" {
      let text = line.text.replacingOccurrences(of: filler, with: "", options: [.regularExpression, .caseInsensitive])
        .split(whereSeparator: \.isWhitespace).joined(separator: " ")
      guard text.split(separator: " ").count >= 3 else { continue }
      let title = text.prefix(1).uppercased() + text.dropFirst()
      let trimmed = { (text: String) -> String in
        var text = text
        while let last = text.last, ".,;:".contains(last) { text.removeLast() }
        return text
      }
      guard title.count > maxChars else { return trimmed(title) }
      let cut = String(title.prefix(maxChars + 1))
      let space = cut.range(of: " ", options: .backwards).map { cut.distance(from: cut.startIndex, to: $0.lowerBound) }
      return trimmed(String(cut.prefix(space.map { $0 > 20 ? $0 : maxChars } ?? maxChars))) + "…"
    }
    return nil
  }
}
public struct Message: Codable, Identifiable, Sendable, Hashable {
  public var id: String
  public var clientId: String?
  public var sequence: String
  public var channelId: String
  public var sender: String
  public var senderBotId: String?
  public var sourceRunId: String?
  public var content: String
  public var metadata: JSON
  public var createdAt: String
  public var isUser: Bool { sender == "user" && senderBotId == nil }
  /// A reply cut off by a restart; the content is the notice to show.
  public var isInterruptedNotice: Bool {
    sender == "system" && metadata["event"]["type"].string == "turn-interrupted"
  }
  public var replyTo: String? {
    let s = metadata["replyTo"].string
    return s.isEmpty ? nil : s
  }
  public var attachments: [Asset] {
    var seen = Set<String>()
    return (metadata["attachments"].array + [metadata["attachment"]]).compactMap { value in
      guard let asset = try? value.decode(Asset.self),
        seen.insert(asset.assetId + ":" + asset.fileName).inserted else { return nil }
      return asset
    }
  }
  public var displayContent: String {
    let assets = attachments
    if assets.count == 1, content == assets[0].fileName,
      metadata["type"].string == "attachment" || metadata["attachment"] != .null
    { return "" }
    // A request handed off from a live call carries a note for the agent; the chat shows the request.
    if isUser, let note = Self.liveCallNoteMarkers.compactMap({ content.range(of: $0) }).min(by: {
      $0.lowerBound < $1.lowerBound
    }) { return String(content[..<note.lowerBound]) }
    return content
  }
  private static let liveCallNoteMarkers = [
    "\n\n(From the live call", "\n\n(The caller's own words, from speech-to-text",
  ]
  /// A live call's notes (what was said, posted for the agent when a call ends), as the call's lines; nil otherwise.
  public var liveCallLines: [LiveCallLine]? {
    guard isUser, content.hasPrefix("Notes from a live call") else { return nil }
    guard let body = content.range(of: "\n\n") else { return [] }
    return content[body.upperBound...].split(separator: "\n").compactMap { line in
      let text = String(line)
      guard !text.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
      guard let colon = text.range(of: ": ") else { return LiveCallLine(who: "", text: text) }
      return LiveCallLine(who: String(text[..<colon.lowerBound]), text: String(text[colon.upperBound...]))
    }
  }
  /// How long the call in these notes ran ("4:58"), when they say.
  public var liveCallLength: String? {
    let prefix = "Notes from a live call ("
    guard isUser, content.hasPrefix(prefix), let close = content.dropFirst(prefix.count).firstIndex(of: ")")
    else { return nil }
    let length = String(content[content.index(content.startIndex, offsetBy: prefix.count)..<close])
    return length.range(of: #"^\d+(:\d{2}){1,2}$"#, options: .regularExpression) == nil ? nil : length
  }
  public var date: Date? {
    MessageTimestampParser.shared.date(createdAt)
  }
}

/// History is projected again when a message arrives. Reuse both the parsers and
/// recent timestamp results instead of constructing thousands of formatters on
/// the UI thread. A fixed-size ring bounds storage; the lock also protects the
/// Foundation formatters when background decoding and UI projection overlap.
private final class MessageTimestampParser: @unchecked Sendable {
  static let shared = MessageTimestampParser()
  private struct Result { let date: Date? }
  private let lock = NSLock()
  private let standard = ISO8601DateFormatter()
  private let fractional = ISO8601DateFormatter.fractional
  private let internet = Date.ISO8601FormatStyle()
  private let milliseconds = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
  private var results: [String: Result] = [:]
  private var keys: [String] = []
  private var eviction = 0
  func date(_ value: String) -> Date? {
    lock.lock()
    defer { lock.unlock() }
    if let result = results[value] { return result.date }
    // The server emits UTC ISO timestamps. Foundation's value-style parser
    // avoids ICU formatter work on the first load too. Keep the existing parser
    // for other representations, including older higher-precision timestamps.
    let fast: Date?
    switch value.utf8.count {
    case 24 where value.hasSuffix("Z"): fast = try? milliseconds.parse(value)
    case 20 where value.hasSuffix("Z"): fast = try? internet.parse(value)
    default: fast = nil
    }
    let date = fast ?? standard.date(from: value) ?? fractional.date(from: value)
    if keys.count == 2_048 {
      results.removeValue(forKey: keys[eviction])
      keys[eviction] = value
      eviction = (eviction + 1) % keys.count
    } else { keys.append(value) }
    results[value] = Result(date: date)
    return date
  }
}
extension ISO8601DateFormatter {
  static var fractional: ISO8601DateFormatter {
    let f = ISO8601DateFormatter()
    f.formatOptions.insert(.withFractionalSeconds)
    return f
  }
}
public struct Run: Codable, Identifiable, Sendable {
  public var id: String
  public var botId: String
  public var channelId: String?
  public var status: String
  public var isActive: Bool { ["queued", "running"].contains(status) }
}
public struct Bootstrap: Codable, Sendable {
  public var cursor: String
  public var bots: [Bot]
  public var channels: [Channel]
  public var latestMessages: [Message]
  public var activeRuns: [Run]
  // Older disk snapshots predate background task activity.
  public var subagents: [SubagentActivity]?
  public var runtime: JSON
  /// Product limits and features the server supports (packages/contracts/src/capabilities.ts).
  /// Optional: older servers and disk snapshots have none.
  public var capabilities: JSON?
  /// The server transcribes a voice note sent with its message (`SendInput.voiceNote`).
  /// Older servers ignore that field, so the app transcribes first and sends text to them.
  public var voiceNoteMessages: Bool { capabilities?["voiceNoteMessages"].bool == true }
  /// Whether the server takes attachments in resumable pieces (`/api/v0/asset-uploads`).
  public var resumableUploads: Bool { capabilities?["resumableUploads"].bool == true }
}
public struct History: Codable, Sendable {
  public var channelId: String
  public var messages: [Message]
  public var threadContext: [Message]
  public var threadContextTruncated: Bool?
  public var beforeSequence: String?
  public var hasMore: Bool
  public var revision: String
}
public struct MessageContext: Decodable, Sendable {
  public var channelId: String
  public var targetMessageId: String
  public var messages: [Message]
  public var threadContext: [Message]
  public var threadContextTruncated: Bool?
  public var beforeSequence: String?
  public var afterSequence: String?
  public var hasMoreBefore: Bool
  public var hasMoreAfter: Bool
  public var revision: String
}
/// One step of a run, as the server reports it for the open conversation.
public struct RunItem: Codable, Identifiable, Sendable, Equatable {
  public var id: String
  public var runId: String
  public var kind: String
  public var status: String
  public var title: String?
  public var content: JSON
  public var createdAt: String
  public var updatedAt: String
}

public struct ChannelState: Decodable, Sendable {
  public var channelId: String
  public var revision: String
  public var runs: [Run]
  public var runItems: [RunItem]?
  public var subagents: [SubagentActivity]?
}
public struct SubagentActivity: Codable, Identifiable, Sendable {
  public var id: String
  public var parentBotId: String
  public var parentChannelId: String
  public var status: String
  public var isActive: Bool { ["provisioning", "queued", "running"].contains(status) }
}
public struct ProductEvent: Decodable, Sendable {
  public var sequence: String
  public var topic: String
  public var entityId: String?
  public var payload: JSON
}
public struct EventBatch: Decodable, Sendable { public var events: [ProductEvent] }
public struct SearchResult: Decodable, Identifiable, Sendable {
  public var id: String
  public var kind: String
  public var title: String
  public var subtitle: String
  public var channelId: String?
  public var messageId: String?
  public var botId: String?
  public var url: String?
}
public struct SearchResponse: Decodable, Sendable { public var results: [SearchResult] }
public struct RoutineIMessageMachine: Codable, Sendable {
  public var machineId: String
  public var label: String
  public var supportsIncomingIMessages: Bool
}

public struct Routine: Codable, Identifiable, Sendable {
  public var id: String
  public var folder: String?
  public var name: String
  public var prompt: String
  public var schedule: String
  public var scheduleKind: String
  public var timezone: String
  public var enabled: Bool
  public var revision: Int
  public var nextRunAt: String?
  public var latestExecution: JSON?
  public var schedules: [String]?
  public var trigger: JSON?
  public var iMessageMachines: [RoutineIMessageMachine]?
  public var triggerPresentation: JSON?
  public var scheduleIsEditable: Bool {
    scheduleKind != "event" && (schedules?.count ?? 0) <= 1 && trigger?["type"].string != "group"
  }
}
/// A location fix sent with a message while Share location is on in Settings.
public struct DeviceLocation: Codable, Sendable, Equatable {
  public var latitude: Double
  public var longitude: Double
  public var accuracyMeters: Double?
  /// When the device took the fix, ISO 8601.
  public var capturedAt: String
  /// phone or computer.
  public var device: String
  public init(
    latitude: Double, longitude: Double, accuracyMeters: Double?, capturedAt: Date,
    device: String = "phone"
  ) {
    self.latitude = latitude
    self.longitude = longitude
    self.accuracyMeters = accuracyMeters
    self.capturedAt = ISO8601DateFormatter().string(from: capturedAt)
    self.device = device
  }
}
public struct SendInput: Codable, Sendable, Equatable {
  public var content: String
  public var clientId: String
  public var attachments: [Asset]
  public var replyToMessageId: String?
  public var isFork: Bool?
  public var timeZone: String
  /// Added when the message is sent, never stored in the outbox.
  public var location: DeviceLocation?
  /// The uploaded recording of a voice note. The server transcribes it and appends the
  /// transcript to `content`; the audio itself is not kept on the message.
  public var voiceNote: Asset?
  public init(
    content: String, clientId: String = UUID().uuidString, attachments: [Asset] = [],
    replyToMessageId: String? = nil, isFork: Bool? = nil, voiceNote: Asset? = nil
  ) {
    self.content = content
    self.clientId = clientId
    self.attachments = attachments
    self.replyToMessageId = replyToMessageId
    self.isFork = isFork
    self.timeZone = TimeZone.current.identifier
    self.voiceNote = voiceNote
  }
}
public struct DeliveryStatus: Decodable, Sendable {
  public var status: String
  public var message: Message?
  public var messageText: String?
}
public struct MessageResponse: Decodable, Sendable { public var message: Message }

public enum MessageMerge {
  /// Server sequences are decimal strings, potentially larger than a machine integer.
  public static func less(_ lhs: String, _ rhs: String) -> Bool {
    let l = String(lhs.drop(while: { $0 == "0" }))
    let r = String(rhs.drop(while: { $0 == "0" }))
    return l.count == r.count ? l < r : l.count < r.count
  }
  public static func merge(_ existing: [Message], _ incoming: [Message]) -> [Message] {
    var byID = Dictionary(existing.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
    for message in incoming {
      if let nonce = message.clientId {
        byID = byID.filter { $0.value.clientId != nonce || $0.key == message.id }
      }
      var next = message
      if let previous = byID[message.id], previous.metadata["type"].string == "widget",
        previous.metadata["respondedValue"] != .null || previous.metadata["widgetDismissed"].bool {
        // A question ID settles once. Later page loads may be stale; retain only
        // its receipt, leaving incoming reactions and other metadata current.
        for key in ["respondedValue", "respondedLabel", "widgetDismissed", "widgetDismissalReason",
          "widgetDismissClientId", "widgetResponseClientId"] {
          next.metadata[key] = previous.metadata[key]
        }
      }
      byID[message.id] = next
    }
    return byID.values.sorted {
      $0.sequence == $1.sequence ? $0.id < $1.id : less($0.sequence, $1.sequence)
    }
  }
}
