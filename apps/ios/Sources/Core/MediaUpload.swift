import Foundation

/// How long one send attempt may take. A fixed cap can never move a large file over a slow
/// link, so the cap grows with the bytes still to upload: 1 s per 64 KiB, which assumes
/// at least ~0.5 Mbps. The stall rule still ends an attempt that stops moving.
/// Same rule as `attachmentUploadBudgetMs` in packages/contracts/src/media-input.ts.
public enum AttachmentUploadBudget {
  public static let bytesPerSecond = 64 * 1024

  public static func overall(base: Duration, uploadBytes: Int) -> Duration {
    let bytes = max(0, uploadBytes)
    return base + .seconds((bytes + bytesPerSecond - 1) / bytesPerSecond)
  }
}

/// An upload that finished while its message was still a draft. The server deletes assets
/// no message references after a day, so an older result is uploaded again at send.
public enum PreuploadReuse {
  public static let maximumAge: TimeInterval = 12 * 60 * 60

  public static func isFresh(finishedAt: Date, now: Date = Date()) -> Bool {
    let age = now.timeIntervalSince(finishedAt)
    return age >= 0 && age < maximumAge
  }
}

/// Bytes a request body has sent, written from URLSession's delegate queue and read on the
/// main actor. A retried upload starts over at zero.
public final class UploadByteCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var sent: Int64 = 0
  private var observer: (@Sendable (Int64) -> Void)?

  public init() {}

  public var bytes: Int64 { lock.withLock { sent } }

  public func record(_ bytes: Int64) {
    let notify = lock.withLock { () -> (@Sendable (Int64) -> Void)? in
      sent = max(sent, bytes)
      return observer
    }
    notify?(bytes)
  }

  public func reset() {
    lock.withLock { sent = 0 }
  }

  /// A send awaiting an upload it did not start hears its bytes, to keep its stall timer fed.
  public func observe(_ handler: (@Sendable (Int64) -> Void)?) {
    lock.withLock { observer = handler }
  }
}

/// The files one message is sending, sized when its send began. Files that finish uploading
/// leave the message's staged list, so their size is kept here for the progress total.
public struct UploadProgressPlan: Sendable, Equatable {
  public private(set) var sizes: [String: Int64]

  public init(files: [StagedFile]) {
    sizes = Dictionary(files.map { ($0.id, Int64(max(0, $0.byteSize))) }, uniquingKeysWith: { a, _ in a })
  }

  /// Nil when the message uploads nothing, so the indicator stays indeterminate.
  public func fraction(sent: [String: Int64], finished: Set<String>) -> Double? {
    let total = sizes.values.reduce(0, +)
    guard total > 0 else { return nil }
    let done = sizes.reduce(Int64(0)) { sum, entry in
      sum + (finished.contains(entry.key) ? entry.value : min(entry.value, max(0, sent[entry.key] ?? 0)))
    }
    return min(1, max(0, Double(done) / Double(total)))
  }
}

/// "Sent while offline · Dec 21, 3:42 PM" under a message composed during an outage.
public enum OfflineSendCaption {
  public static func text(
    composedAt date: Date, locale: Locale = .current, timeZone: TimeZone = .current
  ) -> String {
    // Day and time are formatted apart: one combined template reads "Dec 21 at 3:42 PM"
    // on newer systems, and desktop shows "Dec 21, 3:42 PM".
    let (day, time) = formatters(locale: locale, timeZone: timeZone)
    return "Sent while offline · " + day.string(from: date) + ", " + time.string(from: date)
  }

  /// Building a formatter from a template is far slower than formatting, and each offline row
  /// formats on every update. Formatters are only read once made, which is thread-safe.
  nonisolated(unsafe) private static var cache: [String: (DateFormatter, DateFormatter)] = [:]
  private static let lock = NSLock()
  /// A changed region or 24-hour setting starts over.
  nonisolated(unsafe) private static let localeChanges = NotificationCenter.default.addObserver(
    forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil
  ) { _ in lock.withLock { cache.removeAll() } }

  private static func formatters(locale: Locale, timeZone: TimeZone)
    -> (DateFormatter, DateFormatter)
  {
    _ = localeChanges
    let key = locale.identifier + "|" + timeZone.identifier
    return lock.withLock {
      if let cached = cache[key] { return cached }
      let made = (formatter("MMMd", locale, timeZone), formatter("jmm", locale, timeZone))
      if cache.count >= 8 { cache.removeAll() }
      cache[key] = made
      return made
    }
  }

  private static func formatter(_ template: String, _ locale: Locale, _ timeZone: TimeZone)
    -> DateFormatter
  {
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.timeZone = timeZone
    formatter.setLocalizedDateFormatFromTemplate(template)
    return formatter
  }
}

/// When the in-chat sending indicator may appear: a send that finishes quickly shows nothing.
public enum SendIndicatorTiming {
  public static let revealDelay: TimeInterval = 2

  public static func revealAt(sendStartedAt: Date) -> Date {
    sendStartedAt.addingTimeInterval(revealDelay)
  }
}

/// Why a send attempt stopped waiting: the server still reports it pending, or its time ran out.
public enum SendPollingError: Error { case awaitingDelivery, deadlineReached }

/// One send attempt's time limits. Shared with URLSession's delegate queue. Only increasing
/// bytes per staged file refresh the stall deadline, so retrying the same upload prefix cannot
/// keep it alive.
public final class SendProgressBudget: @unchecked Sendable {
  private let lock = NSLock()
  private let clock = ContinuousClock()
  private let stall: Duration
  private var overallDeadline: ContinuousClock.Instant
  private var lastProgress: ContinuousClock.Instant
  /// A request allowed to make no progress until then (a voice note being transcribed).
  private var waitUntil: ContinuousClock.Instant?
  private var extended = false
  private var uploaded: [String: Int64] = [:]
  public init(stall: Duration, overall: Duration) {
    self.stall = stall
    self.lastProgress = clock.now
    self.overallDeadline = clock.now.advanced(by: overall)
  }
  public var remaining: Duration {
    lock.withLock {
      var end = lastProgress.advanced(by: stall)
      if let waitUntil, waitUntil > end { end = waitUntil }
      return clock.now.duration(to: min(overallDeadline, end))
    }
  }
  public func check() throws {
    guard remaining > .zero else { throw SendPollingError.deadlineReached }
  }
  public func overallRemaining() throws -> TimeInterval {
    try check()
    let parts = lock.withLock { clock.now.duration(to: overallDeadline) }.components
    return max(0.001, Double(parts.seconds) + Double(parts.attoseconds) / 1e18)
  }
  public func progress() {
    lock.withLock {
      // A late callback cannot resurrect an already stalled attempt.
      if clock.now < lastProgress.advanced(by: stall) { lastProgress = clock.now }
    }
  }
  public func uploadProgress(file: String, bytes: Int64) {
    lock.withLock {
      guard bytes > (uploaded[file] ?? 0) else { return }
      uploaded[file] = bytes
      if clock.now < lastProgress.advanced(by: stall) { lastProgress = clock.now }
    }
  }
  /// The next request may legitimately send nothing back for up to `duration`: the server
  /// transcribes a voice note before it accepts the message. The first such wait may also move
  /// the overall cap out to its end; later ones stay within that cap, so retries stay bounded.
  public func allowWait(_ duration: Duration) {
    lock.withLock {
      let until = clock.now.advanced(by: duration)
      if !extended {
        extended = true
        if until > overallDeadline { overallDeadline = until }
      }
      waitUntil = min(until, overallDeadline)
    }
  }
  /// The waiting request finished: the stall rule applies again, starting now.
  public func endWait() {
    lock.withLock {
      guard waitUntil != nil else { return }
      waitUntil = nil
      lastProgress = clock.now
    }
  }
}

/// Removes the empty space Apple's audio writer reserves in a recorded `.m4a`.
/// A recorder doesn't know the length up front, so it leaves ~23–31 KB of `free` padding
/// after the header to rewrite it in place. On a short voice note that padding is a third of
/// the upload. The audio data is unchanged; only the chunk offsets move with it.
/// Anything unexpected returns the input as it is.
public enum RecordedAudioFile {
  public static func compacted(_ data: Data) -> Data {
    let bytes = [UInt8](data)
    guard let top = atoms(bytes, 0, bytes.count),
      top.filter({ $0.type == "moov" }).count == 1, top.contains(where: { $0.type == "mdat" }),
      !top.contains(where: { $0.type == "moof" })
    else { return data }
    let removed = top.filter { $0.type == "free" || $0.type == "skip" }
    guard !removed.isEmpty else { return data }
    // Each offset moves back by the padding before it; an offset into padding is malformed.
    func moved(_ offset: UInt64) -> UInt64? {
      var shift: UInt64 = 0
      for atom in removed {
        if offset >= UInt64(atom.end) {
          shift += UInt64(atom.end - atom.start)
        } else if offset >= UInt64(atom.start) {
          return nil
        }
      }
      return offset - shift
    }
    var out = bytes
    let moov = top.first { $0.type == "moov" }!
    guard patchOffsets(&out, moov, moved) else { return data }
    var result = Data(capacity: bytes.count)
    for atom in top where atom.type != "free" && atom.type != "skip" {
      result.append(contentsOf: out[atom.start..<atom.end])
    }
    return result
  }

  private struct Atom {
    let type: String
    let start: Int
    let body: Int
    let end: Int
  }

  private static func atoms(_ b: [UInt8], _ from: Int, _ to: Int) -> [Atom]? {
    var list: [Atom] = []
    var at = from
    while at < to {
      guard to - at >= 8 else { return nil }
      var size = Int(read(b, at, 4))
      var body = at + 8
      if size == 1 {
        guard to - at >= 16 else { return nil }
        let large = read(b, at + 8, 8)
        guard large <= UInt64(Int.max) else { return nil }
        size = Int(large)
        body = at + 16
      } else if size == 0 {
        size = to - at
      }
      guard size >= body - at, size <= to - at else { return nil }
      let type = String(decoding: b[(at + 4)..<(at + 8)], as: UTF8.self)
      list.append(Atom(type: type, start: at, body: body, end: at + size))
      at += size
    }
    return list
  }

  /// Rewrites every `stco`/`co64` entry under `moov`. False if any table is malformed.
  private static func patchOffsets(
    _ b: inout [UInt8], _ parent: Atom, _ moved: (UInt64) -> UInt64?
  ) -> Bool {
    guard let children = atoms(b, parent.body, parent.end) else { return false }
    for child in children {
      switch child.type {
      case "trak", "mdia", "minf", "stbl":
        guard patchOffsets(&b, child, moved) else { return false }
      case "stco", "co64":
        let width = child.type == "stco" ? 4 : 8
        guard child.end - child.body >= 8 else { return false }
        let count = Int(read(b, child.body + 4, 4))
        guard count <= (child.end - child.body - 8) / width else { return false }
        for i in 0..<count {
          let at = child.body + 8 + i * width
          guard let next = moved(read(b, at, width)) else { return false }
          for k in 0..<width { b[at + k] = UInt8(truncatingIfNeeded: next >> (8 * (width - 1 - k))) }
        }
      default:
        continue
      }
    }
    return true
  }

  private static func read(_ b: [UInt8], _ at: Int, _ width: Int) -> UInt64 {
    (0..<width).reduce(UInt64(0)) { $0 << 8 | UInt64(b[at + $1]) }
  }
}
