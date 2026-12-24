import CryptoKit
import XCTest

@testable import OpenTeamCore

/// What the fake server does with one request, instead of handling it.
private enum Fault {
  /// Fails before the server sees anything.
  case unreachable(URLError.Code)
  /// Keeps this many of the request's new bytes, then the connection drops.
  case cutOff(keeping: Int)
  /// Handles the request, then loses the reply.
  case lostReply
  case status(Int, code: String? = nil)
}

private struct Seen: Equatable {
  var method: String
  var offset: Int?
  var bytes: Int
}

/// An in-memory server that follows the resumable upload contract
/// (packages/contracts/src/media-input.ts), with faults to order.
private final class FakeUploadServer: @unchecked Sendable {
  private let lock = NSLock()
  private var held: [String: Data] = [:]
  private var finished: [String: Data] = [:]
  private var faults: [(String) -> Fault?] = []
  private var log: [Seen] = []
  private var digests: [String: String] = [:]
  var resumable = true
  var corruptOnce = false
  var corruptAlways = false

  var seen: [Seen] { lock.withLock { log } }
  func stored(_ id: String) -> Data? { lock.withLock { finished[id] } }
  func holding(_ id: String) -> Int { lock.withLock { held[id]?.count ?? 0 } }
  func digest(_ id: String) -> String? { lock.withLock { digests[id] } }
  func preload(_ id: String, _ data: Data) { lock.withLock { held[id] = data } }
  /// The next requests matching `method` meet these faults, one each.
  func fail(_ method: String = "POST", _ list: Fault...) {
    lock.withLock {
      for fault in list {
        var used = false
        faults.append { candidate in
          guard !used, candidate == method else { return nil }
          used = true
          return fault
        }
      }
    }
  }
  /// Every request meets `fault` while `condition` holds.
  func failWhile(_ condition: @escaping @Sendable () -> Bool, _ fault: Fault) {
    lock.withLock { faults.append { _ in condition() ? fault : nil } }
  }

  func handle(_ request: URLRequest, body: Data) throws -> (Int, Data) {
    lock.lock()
    defer { lock.unlock() }
    let url = request.url!
    let method = request.httpMethod ?? "GET"
    let query = Dictionary(
      uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [])
        .map { ($0.name, $0.value ?? "") })
    log.append(Seen(method: method, offset: query["offset"].flatMap(Int.init), bytes: body.count))
    var fault: Fault?
    for candidate in faults {
      if let hit = candidate(method) {
        fault = hit
        break
      }
    }
    if case .unreachable(let code) = fault { throw URLError(code) }
    if case .status(let status, let code) = fault {
      return (status, json(["error": ["code": code ?? "fixture", "message": "Fixture failure"]]))
    }
    if url.path.hasSuffix("/api/v0/assets") {
      guard method == "POST" else { return (404, json(["error": ["code": "not_found"]])) }
      if case .cutOff = fault { throw URLError(.networkConnectionLost) }
      finished["whole"] = body
      if case .lostReply = fault { throw URLError(.networkConnectionLost) }
      return (201, asset(body))
    }
    guard resumable, url.path.contains("/api/v0/asset-uploads/") else {
      return (404, json(["error": ["code": "not_found", "message": "Route not found"]]))
    }
    let id = url.lastPathComponent
    if method == "DELETE" {
      held[id] = nil
      finished[id] = nil
      return (204, Data())
    }
    if method == "GET" {
      if case .cutOff = fault { throw URLError(.networkConnectionLost) }
      if let done = finished[id] { return (201, complete(done)) }
      return (200, json(["offset": held[id]?.count ?? 0]))
    }
    let offset = Int(query["offset"] ?? "") ?? -1
    let length = Int(query["length"] ?? "") ?? -1
    if let sha = query["sha256"] { digests[id] = sha }
    if let done = finished[id] {
      if case .lostReply = fault { throw URLError(.networkConnectionLost) }
      return (201, complete(done))
    }
    var have = held[id] ?? Data()
    guard offset >= 0, length > 0, offset <= length else { return (400, json(["error": ["code": "invalid_upload"]])) }
    if offset > have.count {
      return (409, json(["error": ["code": "upload_offset_mismatch"], "offset": have.count]))
    }
    var fresh = body.dropFirst(have.count - offset)
    if case .cutOff(let keeping) = fault { fresh = fresh.prefix(keeping) }
    have.append(contentsOf: fresh)
    held[id] = have
    if case .cutOff = fault { throw URLError(.networkConnectionLost) }
    if have.count < length {
      if case .lostReply = fault { throw URLError(.networkConnectionLost) }
      return (200, json(["offset": have.count]))
    }
    if corruptOnce || corruptAlways {
      corruptOnce = false
      held[id] = nil
      return (422, json(["error": ["code": "upload_corrupt", "message": "Upload it again."]]))
    }
    held[id] = nil
    finished[id] = have
    if case .lostReply = fault { throw URLError(.networkConnectionLost) }
    return (201, complete(have))
  }
  private func json(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }
  private func assetFields(_ data: Data) -> [String: Any] {
    [
      "assetId": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
      "fileName": "photo.jpg", "mimeType": "image/jpeg", "byteSize": data.count, "kind": "image",
    ]
  }
  private func asset(_ data: Data) -> Data { json(assetFields(data)) }
  private func complete(_ data: Data) -> Data { json(["offset": data.count, "asset": assetFields(data)]) }
}

private final class UploadProtocol: URLProtocol, @unchecked Sendable {
  nonisolated(unsafe) static var server = FakeUploadServer()
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    var body = request.httpBody ?? Data()
    if let stream = request.httpBodyStream {
      stream.open()
      var buffer = [UInt8](repeating: 0, count: 64 * 1024)
      while true {
        let read = stream.read(&buffer, maxLength: buffer.count)
        if read <= 0 { break }
        body.append(buffer, count: read)
      }
      stream.close()
    }
    do {
      let (status, data) = try Self.server.handle(request, body: body)
      client?.urlProtocol(
        self,
        didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!,
        cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: data)
      client?.urlProtocolDidFinishLoading(self)
    } catch { client?.urlProtocol(self, didFailWithError: error) }
  }
  override func stopLoading() {}
}

private final class Dice: @unchecked Sendable {
  private let lock = NSLock()
  private var state: UInt32
  init(seed: UInt32) { state = seed }
  func roll(_ limit: UInt32) -> UInt32 {
    lock.withLock {
      state = state &* 1_103_515_245 &+ 12_345
      return (state >> 16) % limit
    }
  }
}

private final class Recorder<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [Value] = []
  func add(_ value: Value) { lock.withLock { items.append(value) } }
  var values: [Value] { lock.withLock { items } }
}

final class ResumableUploadTests: XCTestCase, @unchecked Sendable {
  private var directory: URL!
  private var server: FakeUploadServer { UploadProtocol.server }

  override func setUp() {
    UploadProtocol.server = FakeUploadServer()
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("uploads-" + UUID().uuidString)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }
  override func tearDown() { try? FileManager.default.removeItem(at: directory) }

  private func api(token: String? = nil) throws -> API {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [UploadProtocol.self]
    return try API(server: "https://fixture.invalid/team", token: token, session: URLSession(configuration: config))
  }
  /// Bytes that depend on their position, so a misplaced chunk changes the file.
  private func bytes(_ count: Int, seed: UInt32 = 7) -> Data {
    var state = seed
    return Data((0..<count).map { _ in
      state = state &* 1_103_515_245 &+ 12_345
      return UInt8(truncatingIfNeeded: state >> 16)
    })
  }
  private func source(_ data: Data, voiceNote: Bool = false, name: String = "photo.jpg") throws -> UploadSource {
    let file = StagedFile(id: UUID().uuidString, fileName: name, mimeType: "image/jpeg", byteSize: data.count)
    let url = directory.appendingPathComponent(file.id)
    try data.write(to: url)
    return UploadSource(file: file, url: url, voiceNote: voiceNote)
  }
  private func uploader(
    delays: Recorder<Int> = Recorder(), gate: UploadRetryGate = UploadRetryGate(),
    speed: UploadLinkSpeed = UploadLinkSpeed(), resumable: Bool = true,
    online: @escaping @Sendable () async throws -> Void = {}
  ) throws -> ResumableUploader {
    ResumableUploader(
      api: try api(), gate: gate, speed: speed,
      delay: { failures in
        delays.add(failures)
        return .milliseconds(1)
      },
      resumable: { resumable }, online: online)
  }
  private func sha(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  func testASmallFileGoesInOneRequestWithItsDigest() async throws {
    let data = bytes(40_000)
    let file = try source(data)
    let progress = UploadProgress()
    let asset = try await uploader().upload(file, progress: progress)
    XCTAssertEqual(asset.assetId, sha(data))
    XCTAssertEqual(server.stored(file.id.lowercased()) ?? server.stored(file.id), data)
    XCTAssertEqual(server.seen, [Seen(method: "POST", offset: 0, bytes: 40_000)])
    XCTAssertEqual(server.digest(file.id), sha(data))
    XCTAssertEqual(progress.acknowledged, 40_000)
    XCTAssertEqual(progress.counter.bytes, 40_000)
  }

  func testALargeFileGoesInGrowingChunksInOrder() async throws {
    let data = bytes(3_000_000)
    let file = try source(data)
    _ = try await uploader().upload(file, progress: UploadProgress())
    XCTAssertEqual(server.stored(file.id), data)
    let posts = server.seen
    XCTAssertGreaterThan(posts.count, 2)
    XCTAssertEqual(posts.first, Seen(method: "POST", offset: 0, bytes: UploadChunkSize.initial))
    var offset = 0
    for (index, post) in posts.enumerated() {
      XCTAssertEqual(post.offset, offset, "Chunks arrive in order with no gap")
      offset += post.bytes
      if index > 0 {
        XCTAssertLessThanOrEqual(post.bytes, max(posts[index - 1].bytes * 4, UploadChunkSize.minimum) + posts[index - 1].bytes)
      }
      XCTAssertLessThanOrEqual(post.bytes, UploadChunkSize.maximum + UploadChunkSize.maximum / 4)
    }
    XCTAssertEqual(offset, data.count)
  }

  func testALaterUploadStartsAtTheSizeTheLinkAllowed() async throws {
    let speed = UploadLinkSpeed()
    speed.record(bytes: 2_000_000, seconds: 1)
    let data = bytes(900_000)
    let file = try source(data)
    _ = try await uploader(speed: speed).upload(file, progress: UploadProgress())
    XCTAssertEqual(server.seen, [Seen(method: "POST", offset: 0, bytes: 900_000)], "A fast link sends a photo in one request")
  }

  func testADroppedRequestContinuesFromWhatTheServerKept() async throws {
    let data = bytes(500_000)
    let file = try source(data)
    server.fail("POST", .cutOff(keeping: 20_000))
    let delays = Recorder<Int>()
    let progress = UploadProgress()
    let asset = try await uploader(delays: delays).upload(file, progress: progress)
    XCTAssertEqual(asset.assetId, sha(data))
    XCTAssertEqual(server.stored(file.id), data)
    let seen = server.seen
    XCTAssertEqual(seen[0], Seen(method: "POST", offset: 0, bytes: UploadChunkSize.initial))
    XCTAssertEqual(seen[1], Seen(method: "GET", offset: nil, bytes: 0), "After a failure the client asks where the upload stands")
    XCTAssertEqual(seen[2].offset, 20_000, "It continues from the server's offset, not from zero")
    XCTAssertEqual(seen[2].bytes, UploadChunkSize.initial / 2, "and with a smaller request")
    XCTAssertEqual(delays.values, [1])
    XCTAssertEqual(seen.filter { $0.method == "POST" }.reduce(0) { $0 + $1.bytes }, 500_000 + UploadChunkSize.initial - 20_000 + 0)
  }

  func testALostReplyToTheLastRequestIsNotSentAgain() async throws {
    let data = bytes(30_000)
    let file = try source(data)
    server.fail("POST", .lostReply)
    let asset = try await uploader().upload(file, progress: UploadProgress())
    XCTAssertEqual(asset.assetId, sha(data))
    XCTAssertEqual(server.seen.map(\.method), ["POST", "GET"], "The status already has the asset")
  }

  func testALostReplyMidFileResumesAfterTheKeptBytes() async throws {
    let data = bytes(400_000)
    let file = try source(data)
    server.fail("POST", .lostReply)
    _ = try await uploader().upload(file, progress: UploadProgress())
    let seen = server.seen
    XCTAssertEqual(seen[1].method, "GET")
    XCTAssertEqual(seen[2].offset, UploadChunkSize.initial)
    XCTAssertEqual(server.stored(file.id), data)
  }

  func testARequestPastTheServersOffsetContinuesWhereTheServerSays() async throws {
    let data = bytes(200_000)
    let file = try source(data)
    // The client believes the server holds 100,000 bytes; the server dropped the upload.
    let progress = UploadProgress()
    progress.acknowledge(100_000)
    _ = try await uploader().upload(file, progress: progress)
    let seen = server.seen
    XCTAssertEqual(seen[0].offset, 100_000)
    XCTAssertEqual(seen[1].offset, 0, "The refusal carries the offset to continue from")
    XCTAssertEqual(server.stored(file.id), data)
  }

  func testAnUploadTheServerAlreadyHoldsPartOfSkipsThatPart() async throws {
    let data = bytes(300_000)
    let file = try source(data)
    server.preload(file.id, data.prefix(250_000))
    // A new launch of the app: nothing is known locally, but the upload was attempted before.
    let progress = UploadProgress()
    progress.attempted = true
    _ = try await uploader().upload(file, progress: progress)
    XCTAssertEqual(server.seen, [Seen(method: "GET", offset: nil, bytes: 0), Seen(method: "POST", offset: 250_000, bytes: 50_000)])
    XCTAssertEqual(server.stored(file.id), data)
  }

  func testADamagedUploadStartsOverOnce() async throws {
    let data = bytes(50_000)
    let file = try source(data)
    server.corruptOnce = true
    let progress = UploadProgress()
    let asset = try await uploader().upload(file, progress: progress)
    XCTAssertEqual(asset.assetId, sha(data))
    // The whole file went, was refused, and goes again from the start in smaller requests.
    XCTAssertEqual(server.seen.filter { $0.method == "POST" }.map(\.offset), [0, 0, 32_768])
    XCTAssertEqual(progress.counter.bytes, 50_000)
  }

  func testAnUploadThatKeepsArrivingDamagedStopsInsteadOfSendingTheFileForever() async throws {
    let data = bytes(40_000)
    let file = try source(data)
    server.corruptAlways = true
    do {
      _ = try await uploader().upload(file, progress: UploadProgress())
      XCTFail("A file the server never accepts cannot upload")
    } catch let error as APIError {
      XCTAssertEqual(error.code, "upload_corrupt")
      XCTAssertEqual(error.status, 422)
    }
    // Sent whole three times, then no more.
    let sent = server.seen.filter { $0.method == "POST" }.reduce(0) { $0 + $1.bytes }
    XCTAssertEqual(sent, 3 * data.count)
    XCTAssertNil(server.stored(file.id))
  }

  func testAFileTheServerHoldsAndCannotStoreIsGivenUpAfterAFewTries() async throws {
    let file = try source(bytes(8_000))
    // Every byte arrives; storing the file fails each time (a full disk).
    server.failWhile({ true }, .status(500, code: "upload_store_failed"))
    do {
      _ = try await uploader().upload(file, progress: UploadProgress())
      XCTFail("A file the server cannot store cannot upload")
    } catch let error as APIError {
      XCTAssertEqual(error.code, "upload_store_failed")
      XCTAssertEqual(error.message, "Fixture failure", "The server's own reason is what is shown")
    }
    XCTAssertEqual(server.seen.count, UploadRetry.storeFailureLimit)
  }

  func testTheStoreRefusingAFileIsFinalAtOnce() async throws {
    let file = try source(bytes(8_000))
    server.failWhile({ true }, .status(409, code: "asset_corrupt"))
    do {
      _ = try await uploader().upload(file, progress: UploadProgress())
      XCTFail("A file the store refuses cannot upload")
    } catch let error as APIError {
      XCTAssertEqual(error.code, "asset_corrupt")
    }
    XCTAssertEqual(server.seen.count, 1)
  }

  func testServerErrorsAndRateLimitsAreRetriedWithGrowingWaits() async throws {
    let data = bytes(10_000)
    let file = try source(data)
    server.fail("POST", .status(503), .status(429), .unreachable(.timedOut), .status(500), .unreachable(.notConnectedToInternet))
    let delays = Recorder<Int>()
    let events = Recorder<String>()
    _ = try await uploader(delays: delays).upload(file, progress: UploadProgress()) { event in
      if case .retrying(let error, _) = event { events.add(String(describing: type(of: error))) }
    }
    XCTAssertEqual(delays.values, [1, 2, 3, 4, 5], "Each failure without progress waits longer")
    XCTAssertEqual(events.values.count, 5)
    XCTAssertEqual(server.stored(file.id), data)
  }

  func testProgressBetweenFailuresStartsTheWaitsOver() async throws {
    let data = bytes(600_000)
    let file = try source(data)
    server.fail("POST", .cutOff(keeping: 10_000), .cutOff(keeping: 10_000), .cutOff(keeping: 0), .cutOff(keeping: 0), .cutOff(keeping: 5_000))
    let delays = Recorder<Int>()
    _ = try await uploader(delays: delays).upload(file, progress: UploadProgress())
    // What a cut-off request left with the server is learned from the next status, so the
    // first three failures each follow progress; the two that kept nothing wait longer.
    XCTAssertEqual(delays.values, [1, 1, 1, 2, 3])
    XCTAssertEqual(server.stored(file.id), data)
  }

  func testARefusedFileIsNotRetried() async throws {
    for (status, code) in [(413, "asset_too_large"), (400, "invalid_upload"), (401, "unauthorized"), (403, "forbidden")] {
      UploadProtocol.server = FakeUploadServer()
      let file = try source(bytes(5_000))
      server.fail("POST", .status(status, code: code))
      let delays = Recorder<Int>()
      do {
        _ = try await uploader(delays: delays).upload(file, progress: UploadProgress())
        XCTFail("A \(status) must end the upload")
      } catch let error as APIError {
        XCTAssertEqual(error.status, status)
        XCTAssertEqual(error.code, code)
      }
      XCTAssertEqual(server.seen.count, 1)
      XCTAssertTrue(delays.values.isEmpty)
    }
  }

  func testAServerWithoutResumableUploadsGetsTheWholeFile() async throws {
    let data = bytes(70_000)
    let file = try source(data)
    let asset = try await uploader(resumable: false).upload(file, progress: UploadProgress())
    XCTAssertEqual(asset.assetId, sha(data))
    XCTAssertEqual(server.seen, [Seen(method: "POST", offset: nil, bytes: 70_000)])
    XCTAssertEqual(server.stored("whole"), data)
  }

  func testAMissingRouteFallsBackToTheWholeFile() async throws {
    let data = bytes(70_000)
    let file = try source(data)
    server.resumable = false
    let delays = Recorder<Int>()
    let progress = UploadProgress()
    _ = try await uploader(delays: delays).upload(file, progress: progress)
    XCTAssertEqual(server.seen.map(\.bytes), [70_000, 70_000])
    XCTAssertTrue(delays.values.isEmpty, "Falling back is not a failure to wait out")
    XCTAssertEqual(server.stored("whole"), data)
    XCTAssertEqual(progress.counter.bytes, 70_000)
  }

  func testAnAddressWithNeitherUploadRouteIsGivenUpNotAskedForEver() async throws {
    let file = try source(bytes(8_000))
    // Whatever answers here is not the server: a tunnel's own "not found" page, say.
    server.failWhile({ true }, .status(404, code: "not_found"))
    do {
      _ = try await uploader().upload(file, progress: UploadProgress())
      XCTFail("Nothing took the file")
    } catch let error as APIError {
      XCTAssertEqual(error.status, 404)
    }
    // Once in pieces, once whole, and no more.
    XCTAssertEqual(server.seen.count, 2)
  }

  func testAWholeFileUploadThatFailsStartsItsCountAgain() async throws {
    let data = bytes(20_000)
    let file = try source(data)
    server.fail("POST", .cutOff(keeping: 0))
    let progress = UploadProgress()
    _ = try await uploader(resumable: false).upload(file, progress: progress)
    XCTAssertEqual(server.seen.count, 2)
    XCTAssertEqual(progress.counter.bytes, 20_000)
  }

  func testAFileThatLeftTheDeviceEndsWithAMessageToAttachItAgain() async throws {
    let file = try source(bytes(1_000))
    try FileManager.default.removeItem(at: file.url)
    do {
      _ = try await uploader().upload(file, progress: UploadProgress())
      XCTFail("A missing file cannot upload")
    } catch let error as APIError {
      XCTAssertTrue(error.message.contains("no longer on this iPhone"))
    }
    var note = try source(bytes(1_000), voiceNote: true)
    note.url = directory.appendingPathComponent("gone")
    do {
      _ = try await uploader().upload(note, progress: UploadProgress())
      XCTFail("A missing recording cannot upload")
    } catch let error as APIError {
      XCTAssertTrue(error.message.contains("recording"))
    }
  }

  func testCancellingStopsAtOnceAndTheNextAttemptContinues() async throws {
    let data = bytes(400_000)
    let file = try source(data)
    let outage = Recorder<Bool>()
    // The link is down after the first chunk until the test says otherwise.
    let progress = UploadProgress()
    server.failWhile({ outage.values.isEmpty && progress.acknowledged > 0 }, .unreachable(.networkConnectionLost))
    let first = Task { try await uploader().upload(file, progress: progress) }
    while progress.phase == .waiting || progress.phase == .uploading { try await Task.sleep(for: .milliseconds(5)) }
    XCTAssertEqual(progress.acknowledged, Int64(UploadChunkSize.initial))
    first.cancel()
    do {
      _ = try await first.value
      XCTFail("A cancelled upload must not finish")
    } catch is CancellationError {}
    outage.add(true)
    let before = server.seen.count
    let asset = try await uploader().upload(file, progress: progress)
    XCTAssertEqual(asset.assetId, sha(data))
    // (A request of the cancelled attempt may still be logged after `before`; it is a GET too.)
    let later = Array(server.seen.dropFirst(before))
    XCTAssertEqual(later.first?.method, "GET", "A later attempt asks the server before sending")
    XCTAssertEqual(later.first { $0.method == "POST" }?.offset, UploadChunkSize.initial)
  }

  func testTheConnectionReturningEndsAWaitEarly() async throws {
    let file = try source(bytes(8_000))
    server.fail("POST", .unreachable(.notConnectedToInternet))
    let gate = UploadRetryGate()
    let uploader = ResumableUploader(api: try api(), gate: gate, speed: UploadLinkSpeed(), delay: { _ in .seconds(60) })
    let progress = UploadProgress()
    let started = ContinuousClock.now
    let task = Task { try await uploader.upload(file, progress: progress) }
    while progress.phase != .retrying(failures: 1) { try await Task.sleep(for: .milliseconds(5)) }
    try await Task.sleep(for: .milliseconds(50))
    gate.open()
    _ = try await task.value
    XCTAssertLessThan(started.duration(to: .now), .seconds(10))
  }

  func testNothingIsSentWhileOffline() async throws {
    let file = try source(bytes(8_000))
    let gate = UploadRetryGate()
    let offline = Recorder<Bool>()
    let task = Task {
      try await self.uploader(online: {
        while offline.values.isEmpty { try await gate.wait(for: .seconds(30)) }
      }).upload(file, progress: UploadProgress())
    }
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertTrue(server.seen.isEmpty)
    offline.add(false)
    gate.open()
    _ = try await task.value
    XCTAssertEqual(server.seen.count, 1)
  }

  func testAWaitingGateEndsWhenItsTaskIsCancelled() async throws {
    let gate = UploadRetryGate()
    let task = Task { try await gate.wait(for: .seconds(60)) }
    try await Task.sleep(for: .milliseconds(50))
    task.cancel()
    do {
      try await task.value
      XCTFail("A cancelled wait throws")
    } catch is CancellationError {}
    // A wait runs its full time when nothing opens the gate.
    let started = ContinuousClock.now
    try await gate.wait(for: .milliseconds(120))
    XCTAssertGreaterThanOrEqual(started.duration(to: .now), .milliseconds(100))
  }

  func testAWaitThatEndsEarlyLeavesNothingBehind() async throws {
    let gate = UploadRetryGate()
    // Opened, cancelled or run out: however a wait ends, the gate forgets it.
    for round in 0..<60 {
      let task = Task { try await gate.wait(for: round % 3 == 2 ? .milliseconds(5) : .seconds(60)) }
      if round % 2 == 0 { try await Task.sleep(for: .milliseconds(2)) }
      if round % 3 == 0 { gate.open() }
      if round % 3 == 1 { task.cancel() }
      if round % 3 == 0, round % 2 == 1 {
        // Opened before the wait had begun: nothing to wake yet, so it is ended by hand.
        try await Task.sleep(for: .milliseconds(20))
        gate.open()
      }
      _ = try? await task.value
    }
    XCTAssertEqual(gate.remembered, 0)
  }

  func testAVoiceNoteIsMarkedOnEveryRequest() async throws {
    let api = try api(token: "fixture-session")
    let file = try source(bytes(100), voiceNote: true, name: "voice note é.m4a")
    let request = api.uploadRequest(file, offset: 40, sha256: "abc")
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path, "/team/api/v0/asset-uploads/" + file.id)
    XCTAssertEqual(request.url?.query, "length=100&offset=40&sha256=abc")
    XCTAssertEqual(request.value(forHTTPHeaderField: VoiceNoteUpload.header), "1")
    XCTAssertEqual(request.value(forHTTPHeaderField: "x-file-name"), "voice%20note%20%C3%A9%2Em4a")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-session")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "image/jpeg")
    let whole = api.wholeUploadRequest(file)
    XCTAssertEqual(whole.url?.path, "/team/api/v0/assets")
    XCTAssertEqual(whole.value(forHTTPHeaderField: VoiceNoteUpload.header), "1")
    XCTAssertNil(api.uploadRequest(try source(bytes(1)), offset: 0, sha256: nil).value(forHTTPHeaderField: VoiceNoteUpload.header))
  }

  func testRepliesAreReadFromAnyTransfer() throws {
    let asset = #"{"assetId":"a","fileName":"f.jpg","mimeType":"image/jpeg","byteSize":3,"kind":"image"}"#
    XCTAssertEqual(try API.uploadReply(status: 200, data: Data(#"{"offset":12}"#.utf8)), .partial(offset: 12))
    guard case .complete(let done) = try API.uploadReply(status: 201, data: Data(#"{"offset":3,"asset":\#(asset)}"#.utf8))
    else { return XCTFail("A finished upload carries its asset") }
    XCTAssertEqual(done.assetId, "a")
    XCTAssertEqual(
      try API.uploadReply(status: 409, data: Data(#"{"error":{"code":"upload_offset_mismatch"},"offset":7}"#.utf8)),
      .partial(offset: 7))
    guard case .complete = try API.uploadReply(status: 201, data: Data(asset.utf8))
    else { return XCTFail("A one-request upload answers with the asset itself") }
    for (status, body, code) in [
      (409, #"{"error":{"code":"upload_superseded","message":"Taken over"}}"#, "upload_superseded"),
      (422, #"{"error":{"code":"upload_corrupt","message":"Again"}}"#, "upload_corrupt"),
      (413, #"{"error":{"code":"asset_too_large","message":"Too large"}}"#, "asset_too_large"),
    ] {
      XCTAssertThrowsError(try API.uploadReply(status: status, data: Data(body.utf8))) { error in
        XCTAssertEqual((error as? APIError)?.status, status)
        XCTAssertEqual((error as? APIError)?.code, code)
      }
    }
    XCTAssertThrowsError(try API.uploadReply(status: 200, data: Data("<html>".utf8)))
    XCTAssertThrowsError(try API.uploadReply(status: 502, data: Data()))
  }

  func testChunkSizesFollowTheLink() {
    XCTAssertEqual(UploadChunkSize.first(bytesPerSecond: nil), UploadChunkSize.initial)
    XCTAssertEqual(UploadChunkSize.first(bytesPerSecond: 1_000), UploadChunkSize.minimum, "1 KB/s still gets the smallest chunk")
    XCTAssertEqual(UploadChunkSize.first(bytesPerSecond: 50_000_000), UploadChunkSize.maximum)
    // 64 KiB in 8 s is 8 KiB/s: aim for four seconds' worth.
    XCTAssertEqual(UploadChunkSize.next(current: 65_536, sent: 65_536, seconds: 8), 32_768)
    // A fast answer grows fourfold at most.
    XCTAssertEqual(UploadChunkSize.next(current: 65_536, sent: 65_536, seconds: 0.01), 262_144)
    XCTAssertEqual(UploadChunkSize.next(current: UploadChunkSize.maximum, sent: UploadChunkSize.maximum, seconds: 0.1), UploadChunkSize.maximum)
    XCTAssertEqual(UploadChunkSize.next(current: 65_536, sent: 0, seconds: 1), 65_536)
    XCTAssertEqual(UploadChunkSize.afterFailure(65_536), 32_768)
    XCTAssertEqual(UploadChunkSize.afterFailure(UploadChunkSize.minimum), UploadChunkSize.minimum)
    XCTAssertEqual(UploadChunkSize.take(chunk: 65_536, remaining: 70_000), 70_000, "No sliver is left for a last request")
    XCTAssertEqual(UploadChunkSize.take(chunk: 65_536, remaining: 200_000), 65_536)
    XCTAssertEqual(UploadChunkSize.clamped(.infinity), UploadChunkSize.maximum)
    XCTAssertEqual(UploadChunkSize.clamped(-5), UploadChunkSize.minimum)
  }

  func testRetryRules() {
    XCTAssertEqual((1...8).map { UploadRetry.delay(afterFailures: $0) },
      [1, 2, 4, 8, 15, 30, 30, 30].map { Duration.seconds($0) })
    XCTAssertEqual(UploadRetry.delay(afterFailures: 0), .seconds(1))
    for status in [0, 408, 409, 429, 500, 502, 503] {
      XCTAssertTrue(UploadRetry.isTransient(APIError("x", status: status)), "\(status)")
    }
    for status in [400, 401, 403, 404, 413, 415, 422] {
      XCTAssertFalse(UploadRetry.isTransient(APIError("x", status: status)), "\(status)")
    }
    XCTAssertTrue(UploadRetry.isTransient(APIError("x", status: 422, code: "upload_corrupt")))
    XCTAssertFalse(UploadRetry.isTransient(APIError("x", status: 409, code: "asset_corrupt")))
    // The connection closed while the server was reading: the pieces it kept are continued.
    XCTAssertTrue(UploadRetry.isTransient(APIError("x", status: 400, code: "upload_interrupted")))
    XCTAssertTrue(UploadRetry.isTransient(URLError(.timedOut)))
    XCTAssertTrue(UploadRetry.isTransient(URLError(.networkConnectionLost)))
    XCTAssertFalse(UploadRetry.isTransient(URLError(.cancelled)))
    XCTAssertFalse(UploadRetry.isTransient(CancellationError()))
  }

  func testProgressNeverGoesBackUnlessTheServerLostTheUpload() {
    let progress = UploadProgress()
    let seen = Recorder<Int64>()
    progress.counter.observe { seen.add($0) }
    progress.inFlight(500)
    progress.acknowledge(400)
    XCTAssertEqual(progress.counter.bytes, 500, "A request cut short does not take back what was shown")
    progress.inFlight(50)
    XCTAssertEqual(progress.counter.bytes, 500)
    progress.inFlight(300)
    XCTAssertEqual(progress.counter.bytes, 700)
    progress.acknowledge(0)
    XCTAssertEqual(progress.counter.bytes, 0, "The server dropped the upload: the count starts again")
    XCTAssertEqual(progress.acknowledged, 0)
  }

  func testTheRestOfAFileIsCopiedForABackgroundTransfer() throws {
    let data = bytes(2_500_000)
    let file = try source(data)
    let target = directory.appendingPathComponent("rest")
    XCTAssertEqual(try file.remainder(from: 0, at: target), file.url, "From the start, the staged file is the body")
    let rest = try file.remainder(from: 1_234_567, at: target)
    XCTAssertEqual(rest, target)
    XCTAssertEqual(try Data(contentsOf: rest), data.dropFirst(1_234_567))
    XCTAssertEqual(try file.sha256(), sha(data))
    XCTAssertEqual(try file.read(offset: 100, count: 50), data.subdata(in: 100..<150))
    XCTAssertThrowsError(try file.read(offset: 2_499_990, count: 50))
  }

  func testSurvivesALinkThatFailsAThirdOfItsRequests() async throws {
    for seed in [UInt32(1), 2, 3, 4, 5] {
      UploadProtocol.server = FakeUploadServer()
      let data = bytes(700_000 + Int(seed) * 13_337, seed: seed)
      let file = try source(data)
      let dice = Dice(seed: seed &* 2_654_435_761)
      let roll: @Sendable (UInt32) -> UInt32 = { dice.roll($0) }
      let server = self.server
      // A third of all requests fail in one of four ways; the rest go through.
      server.failWhile({ roll(3) == 0 }, .unreachable(.timedOut))
      server.failWhile({ roll(12) == 0 }, .lostReply)
      server.failWhile({ roll(12) == 0 }, .cutOff(keeping: 3_000))
      server.failWhile({ roll(20) == 0 }, .status(503))
      let progress = UploadProgress()
      let highest = Recorder<Int64>()
      progress.counter.observe { highest.add($0) }
      let asset = try await uploader().upload(file, progress: progress)
      XCTAssertEqual(asset.assetId, sha(data), "seed \(seed)")
      XCTAssertEqual(server.stored(file.id), data, "seed \(seed)")
      XCTAssertEqual(highest.values, highest.values.sorted(), "seed \(seed): reported progress only grows")
      XCTAssertLessThanOrEqual(highest.values.max() ?? 0, Int64(data.count))
    }
  }
}
