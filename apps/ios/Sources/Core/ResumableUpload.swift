import CryptoKit
import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// A staged file to upload. Its ID names the upload on the server, so a later attempt, another
/// launch of the app or a background transfer all continue the same one.
public struct UploadSource: Sendable, Equatable {
  public var id: String
  public var url: URL
  public var fileName: String
  public var mimeType: String
  public var byteSize: Int
  public var voiceNote: Bool
  public init(file: StagedFile, url: URL, voiceNote: Bool = false) {
    id = file.id
    self.url = url
    fileName = file.fileName
    mimeType = file.mimeType
    byteSize = file.byteSize
    self.voiceNote = voiceNote
  }
}

/// The server's answer to one upload request. Same contract as
/// packages/contracts/src/media-input.ts (`ASSET_UPLOAD_ID`).
public enum UploadReply: Sendable, Equatable {
  /// The server holds the file's first `offset` bytes.
  case partial(offset: Int)
  case complete(Asset)
}

/// How much of a file one request carries. A request's bytes count only once the server
/// answers, and a request cut off part-way may have to be sent again, so a slow link gets small
/// requests and a fast one large requests: each aims to take a few seconds.
public enum UploadChunkSize {
  public static let minimum = 16 * 1024
  public static let initial = 64 * 1024
  public static let maximum = 4 * 1024 * 1024
  /// How long one request should take.
  public static let targetSeconds = 4.0

  public static func clamped(_ bytes: Double) -> Int {
    guard bytes.isFinite else { return maximum }
    let rounded = (Int(max(0, min(bytes, Double(maximum)))) / minimum) * minimum
    return max(minimum, min(maximum, rounded))
  }
  /// The size to try first, from the speed the last upload measured.
  public static func first(bytesPerSecond: Double?) -> Int {
    guard let bytesPerSecond, bytesPerSecond > 0 else { return initial }
    return clamped(bytesPerSecond * targetSeconds)
  }
  /// The size after a request of `sent` bytes took `seconds`. Grows at most fourfold at a time.
  public static func next(current: Int, sent: Int, seconds: TimeInterval) -> Int {
    guard sent > 0 else { return current }
    let rate = Double(sent) / max(seconds, 0.05)
    return clamped(min(rate * targetSeconds, Double(current) * 4))
  }
  public static func afterFailure(_ current: Int) -> Int { max(minimum, clamped(Double(current) / 2)) }
  /// A remainder barely larger than a chunk goes in one request rather than leave a sliver.
  public static func take(chunk: Int, remaining: Int) -> Int {
    remaining <= chunk + chunk / 4 ? remaining : chunk
  }
}

/// How long to wait before trying a failed upload again: 1, 2, 4, 8, 15, then every 30 s.
public enum UploadRetry {
  public static let delays: [Duration] = [
    .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(30),
  ]
  public static func delay(afterFailures failures: Int) -> Duration {
    delays[max(0, min(failures - 1, delays.count - 1))]
  }
  /// How often the server may say it has the whole file and cannot store it before the upload
  /// gives up and shows that: about half a minute of asking.
  public static let storeFailureLimit = 6
  /// Whether trying again can help. A refusal of the file itself cannot be retried.
  public static func isTransient(_ error: Error) -> Bool {
    if error is CancellationError { return false }
    if let error = error as? APIError {
      // A conflict is about the upload's place and passes; a damaged store does not.
      return error.status == 0 || error.status == 408
        || error.status == 409 && error.code != "asset_corrupt"
        || error.status == 422 && error.code == "upload_corrupt"
        // The request was cut off on its way; the server kept what arrived.
        || error.code == "upload_interrupted"
        || error.status == 429 || error.status >= 500
    }
    if let error = error as? URLError { return error.code != .cancelled }
    return false
  }
}

/// The upload speed the last request measured, shared by every upload so a later file starts at
/// a size that suits the link. Forgotten when the network changes.
public final class UploadLinkSpeed: @unchecked Sendable {
  public static let shared = UploadLinkSpeed()
  private let lock = NSLock()
  private var rate: Double?
  public init() {}
  public var bytesPerSecond: Double? { lock.withLock { rate } }
  public func record(bytes: Int, seconds: TimeInterval) {
    guard bytes > 0 else { return }
    let measured = Double(bytes) / max(seconds, 0.05)
    lock.withLock { rate = rate.map { $0 * 0.5 + measured * 0.5 } ?? measured }
  }
  /// A failed request means the link is slower than it looked.
  public func slowDown() { lock.withLock { rate = rate.map { $0 / 2 } } }
  public func reset() { lock.withLock { rate = nil } }
}

/// Wakes uploads that are waiting to try again, when the connection returns.
public final class UploadRetryGate: @unchecked Sendable {
  private enum Wait {
    case suspended(CheckedContinuation<Void, Never>)
    /// Woken before it suspended: its timer or a cancellation came first.
    case woken
  }
  private let lock = NSLock()
  private var waits: [UUID: Wait] = [:]
  public init() {}
  /// How many waits are remembered. None once every wait has returned.
  var remembered: Int { lock.withLock { waits.count } }
  /// Returns after `duration`, or sooner when `open()` is called. Throws when cancelled.
  public func wait(for duration: Duration) async throws {
    let id = UUID()
    let timer = Task { [weak self] in
      guard (try? await Task.sleep(for: duration)) != nil else { return }
      self?.wake(id)
    }
    await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        let early = lock.withLock { () -> Bool in
          if waits[id] != nil { return true }
          waits[id] = .suspended(continuation)
          return false
        }
        if early { continuation.resume() }
      }
    } onCancel: {
      wake(id)
    }
    // The timer is over before the entry goes, so it cannot put one back for good afterwards.
    timer.cancel()
    await timer.value
    lock.withLock { _ = waits.removeValue(forKey: id) }
    try Task.checkCancellation()
  }
  public func open() {
    let suspended = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
      var found: [CheckedContinuation<Void, Never>] = []
      for (id, wait) in waits {
        if case .suspended(let continuation) = wait {
          found.append(continuation)
          waits[id] = .woken
        }
      }
      return found
    }
    for continuation in suspended { continuation.resume() }
  }
  private func wake(_ id: UUID) {
    let continuation = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      defer { waits[id] = .woken }
      if case .suspended(let continuation) = waits[id] { return continuation }
      return nil
    }
    continuation?.resume()
  }
}

/// What one file's upload has reached. It outlives each attempt, so the next one continues
/// rather than starts over. Written from the upload's task and URLSession's queue.
public final class UploadProgress: @unchecked Sendable {
  public enum Phase: Sendable, Equatable {
    case waiting, uploading
    /// The last request failed; another follows. `failures` counts them since the last progress.
    case retrying(failures: Int)
  }
  private let lock = NSLock()
  private var held: Int64 = 0
  private var flying: Int64 = 0
  private var current: Phase = .waiting
  private var digest: String?
  private var tried = false
  private var whole = false
  private var chunk: Int?
  /// The most the upload has ever sent: what the server holds plus the request in flight. It
  /// never goes back, so sending the same bytes again is not progress.
  public let counter: UploadByteCounter
  public init(counter: UploadByteCounter = UploadByteCounter()) { self.counter = counter }

  /// Bytes the server has confirmed.
  public var acknowledged: Int64 { lock.withLock { held } }
  public var phase: Phase { lock.withLock { current } }
  public func set(_ phase: Phase) { lock.withLock { current = phase } }
  /// The server holds the first `offset` bytes. It can be less than before: the server may have
  /// dropped the upload, and then the bar starts again too.
  public func acknowledge(_ offset: Int64) {
    let total = lock.withLock { () -> Int64? in
      let back = offset < held
      held = max(0, offset)
      flying = 0
      return back ? nil : held
    }
    if let total { counter.record(total) } else {
      counter.reset()
      counter.record(max(0, offset))
    }
  }
  /// Bytes of the request in flight that have left for the network.
  public func inFlight(_ bytes: Int64) {
    let total = lock.withLock { () -> Int64 in
      flying = max(0, bytes)
      return held + flying
    }
    counter.record(total)
  }
  /// An earlier attempt may have left bytes with the server; the next one asks before sending.
  public var attempted: Bool {
    get { lock.withLock { tried } }
    set { lock.withLock { tried = newValue } }
  }
  /// The server has no resumable uploads after all; the file goes in one request.
  public var wholeFile: Bool {
    get { lock.withLock { whole } }
    set { lock.withLock { whole = newValue } }
  }
  var chunkSize: Int? {
    get { lock.withLock { chunk } }
    set { lock.withLock { chunk = newValue } }
  }
  public var sha256: String? {
    get { lock.withLock { digest } }
    set { lock.withLock { digest = newValue } }
  }
}

extension UploadSource {
  /// SHA-256 of the file, read a megabyte at a time.
  public func sha256() throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      try Task.checkCancellation()
      guard let block = try handle.read(upToCount: 1024 * 1024), !block.isEmpty else { break }
      hasher.update(data: block)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }
  public func read(offset: Int, count: Int) throws -> Data {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(offset))
    let data = try handle.read(upToCount: count) ?? Data()
    guard data.count == count else { throw CocoaError(.fileReadCorruptFile) }
    return data
  }
  /// Copies the file from `offset` on to `target`, as the body of a transfer the system runs
  /// while the app is suspended. Returns the file to upload: the staged file itself at offset 0.
  public func remainder(from offset: Int, at target: URL) throws -> URL {
    guard offset > 0 else { return url }
    let source = try FileHandle(forReadingFrom: url)
    defer { try? source.close() }
    try source.seek(toOffset: UInt64(offset))
    try? FileManager.default.removeItem(at: target)
    #if os(iOS)
      // Readable while the phone is locked, like the staged file: the system uploads it then.
      FileManager.default.createFile(
        atPath: target.path, contents: nil,
        attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    #else
      FileManager.default.createFile(atPath: target.path, contents: nil)
    #endif
    let destination = try FileHandle(forWritingTo: target)
    defer { try? destination.close() }
    while let block = try source.read(upToCount: 1024 * 1024), !block.isEmpty {
      try destination.write(contentsOf: block)
    }
    return target
  }
}

extension API {
  /// How long an upload request may send nothing before it is given up and tried again.
  public static let uploadIdleTimeout: TimeInterval = 30

  private func uploadPath(_ id: String) -> String { "/api/v0/asset-uploads/" + Self.segment(id) }
  static func uploadFileName(_ name: String) -> String {
    name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "File"
  }

  /// The request that sends `source` from `offset` on. Its body is the caller's to supply.
  public func uploadRequest(_ source: UploadSource, offset: Int, sha256: String?) -> URLRequest {
    var query = ["offset": String(offset), "length": String(source.byteSize)]
    if let sha256 { query["sha256"] = sha256 }
    var request = URLRequest(url: url(uploadPath(source.id), query: query))
    request.httpMethod = "POST"
    request.timeoutInterval = Self.uploadIdleTimeout
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(source.mimeType, forHTTPHeaderField: "Content-Type")
    request.setValue(Self.uploadFileName(source.fileName), forHTTPHeaderField: "x-file-name")
    if source.voiceNote { request.setValue("1", forHTTPHeaderField: VoiceNoteUpload.header) }
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    return request
  }
  /// The request that sends all of `source` to a server without resumable uploads.
  public func wholeUploadRequest(_ source: UploadSource) -> URLRequest {
    var request = URLRequest(url: url("/api/v0/assets"))
    request.httpMethod = "POST"
    request.timeoutInterval = Self.uploadIdleTimeout
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(source.mimeType, forHTTPHeaderField: "Content-Type")
    request.setValue(Self.uploadFileName(source.fileName), forHTTPHeaderField: "x-file-name")
    if source.voiceNote { request.setValue("1", forHTTPHeaderField: VoiceNoteUpload.header) }
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    return request
  }

  /// Reads the server's answer to an upload request, from this app or a background transfer.
  /// A request that started past the server's offset is answered with where to continue.
  public static func uploadReply(status: Int, data: Data) throws -> UploadReply {
    let json = (try? JSONDecoder().decode(JSON.self, from: data)) ?? .null
    if (200..<300).contains(status) || status == 409 && json["error"]["code"].string == "upload_offset_mismatch" {
      if let asset = try? json["asset"].decode(Asset.self) { return .complete(asset) }
      if case .number(let offset) = json["offset"], offset >= 0 { return .partial(offset: Int(offset)) }
      // A server without resumable uploads answers its one-request upload with the asset itself.
      if let asset = try? JSONDecoder().decode(Asset.self, from: data) { return .complete(asset) }
      throw APIError("The server returned an invalid response.")
    }
    let code = json["error"]["code"].string
    let message = [json["error"]["message"].string, json["message"].string].first {
      !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    throw APIError(
      message ?? UserFacingError.fallback(status: status, signingIn: false),
      status: status, code: code.isEmpty ? nil : code)
  }

  /// Where an upload stands. It ends a request still writing that upload, so the offset is final.
  /// When every byte has arrived this finishes the file, so a voice note says what it is here too.
  public func uploadStatus(_ id: String, voiceNote: Bool = false) async throws -> UploadReply {
    var request = URLRequest(url: url(uploadPath(id)))
    request.timeoutInterval = Self.uploadIdleTimeout
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if voiceNote { request.setValue("1", forHTTPHeaderField: VoiceNoteUpload.header) }
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let (data, response) = try await transfer(request, body: nil, sent: nil)
    return try Self.uploadReply(status: response.statusCode, data: data)
  }
  /// Sends `body`, the file's bytes from `offset` on.
  public func upload(
    _ source: UploadSource, offset: Int, body: Data, sha256: String?,
    sent: (@Sendable (Int64) -> Void)? = nil
  ) async throws -> UploadReply {
    let (data, response) = try await transfer(
      uploadRequest(source, offset: offset, sha256: sha256), body: body, sent: sent)
    return try Self.uploadReply(status: response.statusCode, data: data)
  }
  /// Sends the whole file in one request, to a server without resumable uploads.
  public func uploadWhole(
    _ source: UploadSource, body: Data, sent: (@Sendable (Int64) -> Void)? = nil
  ) async throws -> Asset {
    let (data, response) = try await transfer(wholeUploadRequest(source), body: body, sent: sent)
    guard case .complete(let asset) = try Self.uploadReply(status: response.statusCode, data: data)
    else { throw APIError("The server returned an invalid response.") }
    return asset
  }
  /// Drops an upload the user no longer wants. Best effort: the server drops it after a day anyway.
  public func discardUpload(_ id: String) async {
    var request = URLRequest(url: url(uploadPath(id)))
    request.httpMethod = "DELETE"
    request.timeoutInterval = 10
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    _ = try? await transfer(request, body: nil, sent: nil)
  }
}

public enum UploadEvent: Sendable {
  /// A request failed and another follows after `delay`.
  case retrying(Error, delay: Duration)
  case progressed
}

/// Uploads one file until the server has all of it. It keeps trying through dropped
/// connections, timeouts and server errors, continuing from what the server already holds, and
/// stops only for an error trying again cannot fix, or when cancelled.
public struct ResumableUploader: Sendable {
  let api: API
  /// Whether the server takes resumable uploads; asked before each attempt.
  let resumable: @Sendable () async -> Bool
  /// Returns once an attempt is worth making: at once when connected.
  let online: @Sendable () async throws -> Void
  let gate: UploadRetryGate
  let speed: UploadLinkSpeed
  let delay: @Sendable (Int) -> Duration

  public init(
    api: API, gate: UploadRetryGate = UploadRetryGate(), speed: UploadLinkSpeed = .shared,
    delay: @escaping @Sendable (Int) -> Duration = UploadRetry.delay(afterFailures:),
    resumable: @escaping @Sendable () async -> Bool = { true },
    online: @escaping @Sendable () async throws -> Void = {}
  ) {
    self.api = api
    self.gate = gate
    self.speed = speed
    self.delay = delay
    self.resumable = resumable
    self.online = online
  }

  public func upload(
    _ source: UploadSource, progress: UploadProgress,
    events: @escaping @Sendable (UploadEvent) -> Void = { _ in }
  ) async throws -> Asset {
    var failures = 0
    var damaged = 0
    var unstored = 0
    // An earlier attempt may have left bytes with the server that it never heard about.
    var askFirst = progress.attempted
    progress.attempted = true
    while true {
      try Task.checkCancellation()
      try await online()
      try Task.checkCancellation()
      let before = progress.acknowledged
      do {
        progress.set(failures == 0 ? .uploading : .retrying(failures: failures))
        if progress.wholeFile {
          return try await whole(source, progress: progress)
        }
        if !(await resumable()) {
          return try await whole(source, progress: progress)
        }
        return try await chunks(source, progress: progress, askFirst: askFirst, events: events)
      } catch {
        if Task.isCancelled { throw CancellationError() }
        if !progress.wholeFile, let refused = error as? APIError, [404, 405].contains(refused.status),
          refused.code == nil || refused.code == "not_found"
        {
          // The route isn't there (an older server behind the same address).
          progress.wholeFile = true
          continue
        }
        if error is CocoaError {
          throw APIError(
            source.voiceNote
              ? "This recording is no longer on this iPhone. Discard it and record it again."
              : "This attachment is no longer on this iPhone. Discard the message and attach it again.")
        }
        guard UploadRetry.isTransient(error) else { throw error }
        if let refused = error as? APIError, refused.code == "upload_corrupt" {
          // The file arrived damaged and goes again from the start. Three times is not bad
          // luck on the way: sending it over and over would only use up the connection.
          damaged += 1
          if damaged > 2 { throw error }
          progress.acknowledge(0)
          // Its digest is taken again, in case the bytes on this device are what changed.
          progress.sha256 = nil
        }
        if let refused = error as? APIError, refused.code == "upload_store_failed" {
          // The server has every byte and cannot keep the file. Asking for ever would never
          // show that to anyone.
          unstored += 1
          if unstored >= UploadRetry.storeFailureLimit { throw error }
        }
        // Progress since the last failure means the link works: start the waits over.
        failures = progress.acknowledged > before ? 1 : failures + 1
        askFirst = true
        speed.slowDown()
        progress.chunkSize = UploadChunkSize.afterFailure(progress.chunkSize ?? UploadChunkSize.initial)
        progress.set(.retrying(failures: failures))
        let pause = delay(failures)
        events(.retrying(error, delay: pause))
        try await gate.wait(for: pause)
      }
    }
  }

  private func chunks(
    _ source: UploadSource, progress: UploadProgress, askFirst: Bool,
    events: @escaping @Sendable (UploadEvent) -> Void
  ) async throws -> Asset {
    if askFirst {
      switch try await api.uploadStatus(source.id, voiceNote: source.voiceNote) {
      case .complete(let asset):
        progress.acknowledge(Int64(source.byteSize))
        return asset
      case .partial(let offset):
        progress.acknowledge(Int64(min(offset, source.byteSize)))
        events(.progressed)
      }
    }
    if progress.sha256 == nil { progress.sha256 = try source.sha256() }
    var size = progress.chunkSize ?? UploadChunkSize.first(bytesPerSecond: speed.bytesPerSecond)
    while true {
      try Task.checkCancellation()
      let offset = Int(progress.acknowledged)
      let count = UploadChunkSize.take(chunk: size, remaining: source.byteSize - offset)
      let body = count > 0 ? try source.read(offset: offset, count: count) : Data()
      let started = ContinuousClock.now
      let reply = try await api.upload(
        source, offset: offset, body: body, sha256: progress.sha256,
        sent: { progress.inFlight(min($0, Int64(count))) })
      switch reply {
      case .complete(let asset):
        progress.acknowledge(Int64(source.byteSize))
        return asset
      case .partial(let next):
        let elapsed = started.duration(to: .now)
        let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
        if next > offset {
          // Only a request the server took in full says how fast the link is.
          if next == offset + count {
            speed.record(bytes: count, seconds: seconds)
            size = UploadChunkSize.next(current: size, sent: count, seconds: seconds)
            progress.chunkSize = size
          }
        } else if next == offset, count > 0 {
          throw APIError("The server did not accept the upload.", status: 0)
        }
        progress.acknowledge(Int64(min(next, source.byteSize)))
        progress.set(.uploading)
        events(.progressed)
      }
    }
  }

  private func whole(_ source: UploadSource, progress: UploadProgress) async throws -> Asset {
    // One request carries the whole file, so each attempt starts the count again.
    progress.acknowledge(0)
    progress.counter.reset()
    let body = try Data(contentsOf: source.url, options: .mappedIfSafe)
    let asset = try await api.uploadWhole(source, body: body, sent: { progress.inFlight($0) })
    progress.acknowledge(Int64(source.byteSize))
    return asset
  }
}
