#if os(macOS)
  import CryptoKit
  import XCTest

  @testable import OpenTeamCore

  /// The uploader over real connections: URLSession, through the fixture proxy that meets a share
  /// of all requests with a random fault, to the server's own upload routes running as their own
  /// process (apps/server/test/fixtures/asset-upload-server.ts). ResumableUploadTests covers the
  /// uploader's rules against a stand-in; this checks the two real halves agree when the
  /// connection between them misbehaves, and when the server dies and comes back.
  ///
  /// Needs `bun` and `node`; skipped where they are missing.
  /// `UPLOAD_CHAOS_SEEDS=21,22,23 swift test --filter UploadLiveChaosTests` runs other seeds.
  final class UploadLiveChaosTests: XCTestCase, @unchecked Sendable {
    private final class Counts: @unchecked Sendable {
      private let lock = NSLock()
      private var list: [Int64] = []
      func add(_ value: Int64) { lock.withLock { list.append(value) } }
      var values: [Int64] { lock.withLock { list } }
    }
    private var root: URL!
    private var files: URL!
    private var server: Process?
    private var proxy: Process?
    private var serverPort = 0
    private var proxyPort = 0

    private static let repository = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()

    override func setUp() async throws {
      root = FileManager.default.temporaryDirectory.appendingPathComponent("upload-live-" + UUID().uuidString)
      files = root.appendingPathComponent("files")
      try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
      serverPort = try Self.freePort()
      proxyPort = try Self.freePort()
      try startServer()
      proxy = try launch(
        "node", [Self.repository.appendingPathComponent("apps/ios/scripts/send-upload-proxy.cjs").path],
        ["SWIFT_UPLOAD_PROXY_PORT": String(proxyPort), "SWIFT_PARITY_PORT": String(serverPort),
          "SWIFT_UPLOAD_BYTES_PER_SECOND": String(4 * 1024 * 1024)])
      try await waitUntilUp("http://127.0.0.1:\(proxyPort)/__qa/proxy-health")
      try await waitUntilUp("http://127.0.0.1:\(serverPort)/__qa/faults")
    }

    override func tearDown() {
      for process in [server, proxy] where process?.isRunning == true {
        process?.terminate()
        process?.waitUntilExit()
      }
      try? FileManager.default.removeItem(at: root)
    }

    // MARK: Processes

    private static func freePort() throws -> Int {
      let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
      defer { close(socket) }
      var address = sockaddr_in()
      address.sin_family = sa_family_t(AF_INET)
      address.sin_addr.s_addr = inet_addr("127.0.0.1")
      address.sin_port = 0
      let bound = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
      }
      guard bound == 0 else { throw XCTSkip("No free port") }
      var length = socklen_t(MemoryLayout<sockaddr_in>.size)
      _ = withUnsafeMutablePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(socket, $0, &length) }
      }
      return Int(UInt16(bigEndian: address.sin_port))
    }

    private func launch(_ tool: String, _ arguments: [String], _ environment: [String: String]) throws -> Process {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      process.arguments = [tool] + arguments
      process.environment = ProcessInfo.processInfo.environment.merging(environment) { _, new in new }
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      do { try process.run() } catch { throw XCTSkip("\(tool) is not available: \(error)") }
      return process
    }

    private func startServer() throws {
      server = try launch(
        "bun", [Self.repository.appendingPathComponent("apps/server/test/fixtures/asset-upload-server.ts").path],
        ["ASSET_UPLOAD_ROOT": root.appendingPathComponent("server").path, "PORT": String(serverPort)])
    }

    private func waitUntilUp(_ address: String) async throws {
      let url = try XCTUnwrap(URL(string: address))
      for _ in 0..<200 {
        if let (_, response) = try? await URLSession.shared.data(from: url),
          (response as? HTTPURLResponse)?.statusCode ?? 500 < 500
        {
          return
        }
        if server?.isRunning == false || proxy?.isRunning == false {
          throw XCTSkip("bun or node could not start the upload fixtures")
        }
        try await Task.sleep(for: .milliseconds(100))
      }
      throw XCTSkip("The upload fixtures did not start")
    }

    // MARK: Helpers

    private var direct: String { "http://127.0.0.1:\(serverPort)" }
    private var through: String { "http://127.0.0.1:\(proxyPort)" }

    private func control(_ body: JSON) async throws {
      _ = try await API(server: through).request("/__qa/proxy-control", method: "POST", body: body)
    }
    private func bytes(_ count: Int, seed: UInt32) -> Data {
      var state = seed | 1
      return Data((0..<count).map { _ in
        state = state &* 1_103_515_245 &+ 12_345
        return UInt8(truncatingIfNeeded: state >> 16)
      })
    }
    private func source(_ data: Data, name: String) throws -> UploadSource {
      let file = StagedFile(id: UUID().uuidString, fileName: name, mimeType: "application/octet-stream", byteSize: data.count)
      let url = files.appendingPathComponent(file.id)
      try data.write(to: url)
      return UploadSource(file: file, url: url)
    }
    private func sha(_ data: Data) -> String {
      SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
    private func uploader() throws -> ResumableUploader {
      // Short waits between tries; everything else is as the app runs it.
      ResumableUploader(
        api: try API(server: through), speed: UploadLinkSpeed(),
        delay: { failures in .milliseconds(20 * min(failures, 10)) })
    }
    private func stored(_ assetID: String) async throws -> Data {
      try await API(server: direct).raw("/__qa/content/" + assetID).0
    }
    private func serverFaults() async throws -> [JSON] {
      try await API(server: direct).request("/__qa/faults").array
    }

    /// Uploads every file at once and checks each arrived whole. Returns how the uploads went.
    private func uploadAll(_ contents: [Data], label: String) async throws {
      let sources = try contents.enumerated().map { try source($1, name: "live-\($0).bin") }
      let uploader = try uploader()
      let results = try await withThrowingTaskGroup(of: (Int, Asset, [Int64]).self) { group in
        for (index, file) in sources.enumerated() {
          group.addTask {
            let progress = UploadProgress()
            let seen = Counts()
            progress.counter.observe { seen.add($0) }
            let asset = try await uploader.upload(file, progress: progress)
            return (index, asset, seen.values)
          }
        }
        var all: [(Int, Asset, [Int64])] = []
        for try await result in group { all.append(result) }
        return all
      }
      XCTAssertEqual(results.count, contents.count, label)
      for (index, asset, seen) in results {
        let content = contents[index]
        XCTAssertEqual(asset.assetId, sha(content), "\(label): file \(index)")
        XCTAssertEqual(asset.byteSize, content.count, "\(label): file \(index)")
        let saved = try await stored(asset.assetId)
        XCTAssertEqual(saved, content, "\(label): file \(index) differs on the server")
        XCTAssertLessThanOrEqual(seen.max() ?? 0, Int64(content.count), "\(label): progress past the end")
        // Asking again finds it finished, not a second copy to send.
        let again = try await API(server: direct).uploadStatus(sources[index].id)
        XCTAssertEqual(again, .complete(asset), "\(label): file \(index)")
      }
    }

    private var seeds: [UInt32] {
      ProcessInfo.processInfo.environment["UPLOAD_CHAOS_SEEDS"]?
        .split(separator: ",").compactMap { UInt32($0) } ?? [1, 2, 3]
    }

    // MARK: Tests

    func testFilesArriveWholeThroughALinkThatFailsFourRequestsInTen() async throws {
      for seed in seeds {
        try await control(.object([
          "chaos": .object(["seed": .number(Double(seed)), "rate": .number(0.4), "stallMs": .number(800)])
        ]))
        // From one byte to several chunks, with sizes on and beside the chunk boundaries.
        let sizes = [1, 65_535, 65_536, 65_537, 300_000 + Int(seed), 1_200_000, 2_600_000 + Int(seed) * 7]
        let contents = sizes.enumerated().map { bytes($1, seed: seed &* 100 &+ UInt32($0)) }
        try await uploadAll(contents, label: "seed \(seed)")
        let health = try await API(server: through).request("/__qa/proxy-health")
        let met = health["faults"].object.mapValues(\.int)
        XCTAssertGreaterThanOrEqual(met.values.reduce(0, +), 3, "seed \(seed): too few faults to mean anything: \(met)")
        let faults = try await serverFaults()
        XCTAssertEqual(faults.count, 0, "seed \(seed): the server answered 5xx: \(faults)")
        try await control(.object(["reset": .bool(true)]))
      }
    }

    func testUploadsContinueWhenTheServerDiesAndComesBack() async throws {
      // Slow enough that the uploads are under way when the server goes.
      try await control(.object(["bytesPerSecond": .number(Double(700 * 1024))]))
      let contents = [bytes(1_500_000, seed: 51), bytes(900_000, seed: 52), bytes(2_000_000, seed: 53)]
      let killer = Task {
        for pause in [900, 1_300, 700] {
          try await Task.sleep(for: .milliseconds(pause))
          // Killed outright, as by a crash or the machine losing power; back a moment later.
          kill(self.server?.processIdentifier ?? 0, SIGKILL)
          self.server?.waitUntilExit()
          try await Task.sleep(for: .milliseconds(400))
          try self.startServer()
        }
        try await self.waitUntilUp("http://127.0.0.1:\(self.serverPort)/__qa/faults")
      }
      try await uploadAll(contents, label: "server restarts")
      try await killer.value
      let requests = try await API(server: through).request("/__qa/proxy-health")["uploadBytes"].int
      // The point of resuming: far less went up than three restarts of every file would cost.
      let total = contents.reduce(0) { $0 + $1.count }
      XCTAssertLessThan(requests, total * 2, "The files were sent over again after each restart")
    }

    /// A dead link that never closes is the common way a phone's connection fails. Nothing
    /// tells the app; only its own 30-second limit on a silent request does.
    func testARequestOnALinkThatGoesSilentIsGivenUpAndTheUploadContinues() async throws {
      try await control(.object(["silentUploads": .number(1), "silentMs": .number(120_000)]))
      let content = bytes(900_000, seed: 71)
      let file = try source(content, name: "silent.bin")
      let progress = UploadProgress()
      let started = ContinuousClock.now
      let asset = try await uploader().upload(file, progress: progress)
      let took = started.duration(to: .now)
      XCTAssertEqual(asset.assetId, sha(content))
      let saved = try await stored(asset.assetId)
      XCTAssertEqual(saved, content)
      XCTAssertGreaterThan(took, .seconds(API.uploadIdleTimeout - 5), "The silent request was not waited on")
      XCTAssertLessThan(took, .seconds(API.uploadIdleTimeout + 40), "The silent request was not given up")
    }

    func testACancelledUploadContinuesLaterFromWhatTheServerKept() async throws {
      try await control(.object([
        "bytesPerSecond": .number(Double(400 * 1024)),
        "chaos": .object(["seed": .number(9), "rate": .number(0.25), "stallMs": .number(600)]),
      ]))
      let content = bytes(1_800_000, seed: 61)
      let file = try source(content, name: "later.bin")
      let progress = UploadProgress()
      let uploader = try uploader()
      let first = Task { try await uploader.upload(file, progress: progress) }
      try await Task.sleep(for: .milliseconds(1_500))
      first.cancel()
      _ = try? await first.value
      // The app was closed; a later launch knows only the file and its ID.
      let held: Int
      switch try await API(server: direct).uploadStatus(file.id) {
      case .partial(let offset): held = offset
      case .complete: held = content.count
      }
      XCTAssertGreaterThan(held, 0, "Nothing reached the server before the cancel")
      let before = try await API(server: through).request("/__qa/proxy-health")["uploadBytes"].int
      let later = UploadProgress()
      later.attempted = true
      let asset = try await uploader.upload(file, progress: later)
      XCTAssertEqual(asset.assetId, sha(content))
      let saved = try await stored(asset.assetId)
      XCTAssertEqual(saved, content)
      let after = try await API(server: through).request("/__qa/proxy-health")["uploadBytes"].int
      XCTAssertLessThan(after - before, content.count - held / 2, "The second run sent the file from the start")
    }
  }
#endif
