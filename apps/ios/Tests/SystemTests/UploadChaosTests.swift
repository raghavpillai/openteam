import XCTest

@testable import OpenTeamNative

/// Messages with files sent through a connection that keeps failing in every way the fixture
/// proxy knows (dropped and stalled bodies, refusals, lost, replaced, garbled and cut-short
/// replies, requests delivered twice), while the person keeps attaching, removing, sending and
/// leaving the app. Whatever happens on the way, each message must arrive exactly once with
/// exactly its files, byte for byte, and without anyone tapping Retry on a message with files.
///
/// `TEST_RUNNER_UPLOAD_CHAOS_SEEDS=11,12,13` runs other seeds.
@MainActor
final class UploadChaosTests: UploadProxyFixture {
  private struct Dice {
    var state: UInt64
    init(_ seed: UInt64) { state = seed &* 0x9E37_79B9_7F4A_7C15 | 1 }
    mutating func roll(_ limit: Int) -> Int {
      state ^= state << 13
      state ^= state >> 7
      state ^= state << 17
      return Int(state % UInt64(max(1, limit)))
    }
    mutating func chance(_ percent: Int) -> Bool { roll(100) < percent }
  }
  private struct Sent {
    var text: String
    var files: [(name: String, content: Data)]
  }

  private func faults() async throws -> [String: Int] {
    var tally: [String: Int] = [:]
    for (kind, count) in try await proxyHealth()["faults"].object { tally[kind] = count.int }
    return tally
  }

  /// For a run that did not finish: what the server holds of each waiting file (asked directly,
  /// not through the proxy) and the last requests it saw.
  private func whereItStands(_ store: AppStore) async -> String {
    var lines = ["sending now: \(store.activeSendID ?? "nothing")"]
    let session = URLSession(configuration: .ephemeral)
    for pending in store.state.outbox {
      for file in pending.stagedFiles ?? [] {
        var request = URLRequest(url: URL(string: server + "/api/v0/asset-uploads/" + file.id)!)
        request.timeoutInterval = 5
        let reply = (try? await session.data(for: request)).map { String(decoding: $0.0, as: UTF8.self) }
        lines.append(
          "\(pending.input.content): \(file.fileName), \(file.byteSize) B, \(file.id): "
            + "badge \(String(describing: store.uploadStates[file.id])), "
            + "\(store.uploadIsWithSystem(file) ? "with the system" : "in the app"), "
            + "server \(reply ?? "gave no answer in 5 s")")
      }
    }
    let recent = ((try? await requests()) ?? []).suffix(24).map {
      "\($0["method"].string) \($0["path"].string.suffix(48)) \($0["query"].string)"
    }
    return (lines + ["last requests the server saw:"] + recent).joined(separator: "\n")
  }

  /// One run: a handful of messages, most with files, on a link where `rate` of the requests fail.
  private func run(seed: UInt64, rate: Double, leavingTheApp: Bool) async throws {
    var dice = Dice(seed)
    try await proxyControl([
      "bytesPerSecond": .number(Double(768 * 1024)),
      "chaos": .object([
        "seed": .number(Double(seed)), "rate": .number(rate), "messages": .bool(true),
        "stallMs": .number(1_500),
      ]),
    ])
    let store = try await store(through: proxy)
    store.backgroundUploadsEnabled = leavingTheApp
    // Short waits, so a run takes a minute instead of ten.
    store.uploadStallTimeout = .seconds(4)
    store.sendStallTimeout = .seconds(4)
    store.automaticRetryDelay = { _ in .milliseconds(700) }
    let channel = try XCTUnwrap(store.channels.first)

    var sent: [Sent] = []
    var staged = 0
    var tappedForFiles: [String] = []
    var sends: [Task<Void, Never>] = []
    for index in 0..<6 {
      let text = "chaos \(seed) message \(index)"
      var files: [(name: String, content: Data)] = []
      // Every third message is text only.
      let count = index % 3 == 2 ? 0 : 1 + dice.roll(3)
      for position in 0..<count {
        let size = [900, 17_000, 70_000, 150_000, 310_000, 520_000][dice.roll(6)] + dice.roll(999)
        let content = bytes(size, seed: seed &* 1_000 &+ UInt64(index * 10 + position))
        let name = "chaos-\(seed)-\(index)-\(position).bin"
        try store.stage(content, name: name, mime: "application/octet-stream", channel: channel.id)
        staged += 1
        files.append((name, content))
        if dice.chance(40) { try await Task.sleep(for: .milliseconds(100 + dice.roll(600))) }
      }
      // Sometimes a file is removed again while it uploads.
      if files.count > 1, dice.chance(35) {
        let victim = dice.roll(files.count)
        let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first { $0.fileName == files[victim].name })
        store.removeStagedFile(file, channel: channel.id)
        files.remove(at: victim)
      }
      write(text, store, channel)
      sent.append(Sent(text: text, files: files))
      sends.append(Task { await store.enqueue(channel) })
      // The draft is taken at once; the next message is written while this one is on its way.
      try await wait(10, "message \(index) to leave the composer") { store.draft(channel.id).text.isEmpty }
      if leavingTheApp, dice.chance(45) {
        // The app leaves the screen: whatever is uploading goes to the system.
        store.enterBackground()
      }
      if dice.chance(30) {
        // The server is unreachable for a moment.
        try await control(.object(["offline": .bool(true)]))
        try await Task.sleep(for: .milliseconds(400 + dice.roll(900)))
        try await control(.object(["offline": .bool(false)]))
      }
      try await Task.sleep(for: .milliseconds(dice.roll(1_200)))
    }

    // The connection stays bad until everything is through. The only help: a text message
    // that failed, or whose delivery is unconfirmed, is tapped, as a person would. (In the app
    // an unconfirmed one also clears when the message arrives over the event stream, which
    // these tests do not run.)
    let deadline = ContinuousClock.now.advanced(by: .seconds(240))
    var tapped: [String: ContinuousClock.Instant] = [:]
    while !store.state.outbox.isEmpty, ContinuousClock.now < deadline {
      for pending in store.state.outbox
      where pending.retriesAutomatically != true && store.activeSendID != pending.id
        && (pending.failure != nil || pending.deliveryUnconfirmed == true)
      {
        if let last = tapped[pending.id], last.duration(to: .now) < .seconds(3) { continue }
        tapped[pending.id] = .now
        if !(pending.stagedFiles ?? []).isEmpty || !pending.input.attachments.isEmpty {
          tappedForFiles.append("\(pending.input.content): \(pending.failure ?? "unconfirmed")")
        }
        await store.retry(pending.id)
      }
      try await Task.sleep(for: .milliseconds(250))
    }
    let met = try await faults()
    let stuck = store.state.outbox.isEmpty ? "" : await whereItStands(store)
    try await proxyControl(["chaos": .null])
    for task in sends { await task.value }
    let label = "seed \(seed), faults \(met.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", "))"
    XCTAssertTrue(
      store.state.outbox.isEmpty,
      "\(label): still waiting: \(store.state.outbox.map { "\($0.input.content) [\($0.failure ?? "no failure")] auto=\($0.retriesAutomatically == true) unconfirmed=\($0.deliveryUnconfirmed == true)" })\n\(stuck)")
    XCTAssertEqual(tappedForFiles, [], "\(label): a message with files needed a tap")
    XCTAssertGreaterThanOrEqual(met.values.reduce(0, +), 3, "\(label): the run met too few faults to mean anything")

    // On the server: each message once, with its files in order and their bytes intact.
    let state = try await fixtureState()
    for message in sent {
      let arrived = state["messages"].array.filter { $0["content"].string == message.text }
      XCTAssertEqual(arrived.count, 1, "\(label): \(message.text) arrived \(arrived.count) times")
      let attachments = arrived.first?["metadata"]["attachments"].array ?? []
      XCTAssertEqual(attachments.map { $0["fileName"].string }, message.files.map(\.name), "\(label): \(message.text)")
      for (attachment, file) in zip(attachments, message.files) {
        let saved = try await API(server: server).raw("/api/v0/assets/" + attachment["assetId"].string).0
        XCTAssertEqual(saved, file.content, "\(label): \(file.name) differs on the server")
      }
    }
    // In the app: the same, and in the order they were written.
    let shown = store.messages(channel.id).filter { $0.content.hasPrefix("chaos \(seed) ") }
    XCTAssertEqual(Set(shown.map(\.content)), Set(sent.map(\.text)), label)
    XCTAssertEqual(shown.count, sent.count, "\(label): a message shows twice")
    // Nothing is stored that was never attached, and nothing is left behind on the phone.
    let stored = try await receipts()
    XCTAssertLessThanOrEqual(stored.count, staged, label)
    XCTAssertGreaterThanOrEqual(stored.count, sent.reduce(0) { $0 + $1.files.count }, label)
    let directory = try DiskStore(directory: root, scope: proxyScope).attachmentDirectory
    let leftovers = ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [])
      .map(\.lastPathComponent)
    XCTAssertEqual(leftovers, [], "\(label): files left in the attachment folder")
    XCTAssertTrue(store.uploadStates.isEmpty, "\(label): upload badges left: \(store.uploadStates)")
  }

  private var seeds: [UInt64] {
    ProcessInfo.processInfo.environment["UPLOAD_CHAOS_SEEDS"]?
      .split(separator: ",").compactMap { UInt64($0) } ?? []
  }

  func testMessagesWithFilesSurviveALinkThatFailsAThirdOfItsRequests() async throws {
    try await run(seed: 1, rate: 0.33, leavingTheApp: false)
  }

  func testMessagesWithFilesSurviveALinkThatFailsHalfOfItsRequests() async throws {
    try await run(seed: 2, rate: 0.5, leavingTheApp: false)
  }

  func testMessagesWithFilesSurviveABadLinkWhileTheAppKeepsLeavingTheScreen() async throws {
    try await run(seed: 3, rate: 0.33, leavingTheApp: true)
  }

  /// More seeds, when asked for: each one a fresh account on a fresh server.
  func testOtherSeeds() async throws {
    try XCTSkipIf(seeds.isEmpty, "Set TEST_RUNNER_UPLOAD_CHAOS_SEEDS to run more seeds")
    for seed in seeds {
      try await run(seed: seed, rate: seed % 2 == 0 ? 0.5 : 0.33, leavingTheApp: seed % 3 == 0)
      try await tearDown()
      try await setUp()
    }
  }
}
