import XCTest

/// A voice note sent from the real app while its connection and the app itself are interrupted.
/// The app reaches parity-server.ts through send-upload-proxy.cjs (20086 → 20084), which slows
/// the upload and drops it; the tests kill the app, or leave it, part-way.
///   SWIFT_PARITY_PORT=20084 bun apps/ios/scripts/parity-server.ts
///   node apps/ios/scripts/send-upload-proxy.cjs
///   NATIVE_SMOKE_SERVER=http://127.0.0.1:20084
@MainActor
final class UploadChaosUITests: VoiceNoteUITestCase {
  let proxy = QAFixture(
    base: ProcessInfo.processInfo.environment["NATIVE_SMOKE_UPLOAD_PROXY"] ?? "http://127.0.0.1:20086")

  /// Starts the app behind the proxy, with the proxy back to a clean link first and after.
  func launchBehindProxy(session: UUID? = nil) async throws -> XCUIApplication {
    let proxied = try? await proxyHealth()["upstreamPort"] as? Int
    try XCTSkipUnless(
      proxied.map { fixture.base.hasSuffix(":\($0)") } == true,
      "Needs send-upload-proxy.cjs in front of the fixture server named by NATIVE_SMOKE_SERVER")
    try await proxy.post("/__qa/proxy-control", ["reset": true])
    let proxy = proxy
    addTeardownBlock { try? await proxy.post("/__qa/proxy-control", ["reset": true]) }
    return try await launch(through: proxy.base, session: session)
  }

  func proxyHealth() async throws -> [String: Any] {
    let (data, _) = try await URLSession.shared.data(from: URL(string: proxy.base + "/__qa/proxy-health")!)
    return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
  /// The requests for the voice note's upload, as "METHOD offset".
  func uploadRequests() async throws -> [String] {
    let log = try await fixture.state()["requests"] as? [[String: Any]] ?? []
    return log.compactMap { entry in
      guard let path = entry["path"] as? String, path.hasPrefix("/api/v0/asset-uploads/"),
        let method = entry["method"] as? String
      else { return nil }
      let query = entry["query"] as? String ?? ""
      let offset = URLComponents(string: "http://x/" + query)?.queryItems?.first { $0.name == "offset" }?.value
      return method + (offset.map { " " + $0 } ?? "")
    }
  }
  func delivered() async throws -> Int {
    try await messages().filter { ($0["content"] as? String) == transcript }.count
  }
  func stored() async throws -> Int {
    (try await fixture.state()["contentReceipts"] as? [[String: Any]] ?? []).count
  }
  var retryButton: NSPredicate { NSPredicate(format: "identifier BEGINSWITH 'retry-send-'") }

  func testAVoiceNoteWhoseUploadDropsTwiceAndWhoseReplyIsLostArrivesOnceWithoutATap() async throws {
    let app = try await launchBehindProxy()
    // The upload crawls and its connection drops twice, each time after the proxy passed one
    // 16 KiB piece on; then the server takes the message and the reply never arrives.
    try await proxy.post("/__qa/proxy-control", ["bytesPerSecond": 8 * 1024, "cutAfterBytes": 17_000, "cutCount": 2])
    try await fixture.post("/__qa/control", ["dropNextSend": true])
    // Twelve seconds is about 55 KB: enough for two drops with a piece kept each time.
    recordAndSend(app, seconds: 12)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    capture("uploading-on-a-bad-link", app)
    XCTAssertTrue(app.staticTexts[transcript].waitForExistence(timeout: 240))
    XCTAssertTrue(element(app, "pending-voice-note").waitForNonExistence(timeout: 10))
    capture("delivered", app)
    let count = try await delivered()
    XCTAssertEqual(count, 1)
    let cuts = try await proxyHealth()["cuts"] as? Int
    XCTAssertEqual(cuts, 2, "Both drops happened")
    let requests = try await uploadRequests()
    XCTAssertTrue(
      requests.contains { $0.hasPrefix("POST ") && $0 != "POST 0" },
      "The upload continued from what the server held: \(requests)")
    let files = try await stored()
    XCTAssertEqual(files, 1)
  }

  func testAVoiceNoteStillArrivesWhenTheAppIsKilledMidUpload() async throws {
    // The same saved data on both launches, as on a phone. Without a name each test launch
    // starts from an empty folder.
    let app = try await launchBehindProxy(session: UUID())
    try await proxy.post("/__qa/proxy-control", ["bytesPerSecond": 2 * 1024])
    recordAndSend(app, seconds: 6)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    let started = try await waitFor({ (try await self.proxyHealth()["uploadBytes"] as? Int ?? 0) >= 4_096 }, timeout: 60)
    XCTAssertTrue(started, "The upload never got under way")
    capture("before-kill", app)
    app.terminate()
    let early = try await delivered()
    XCTAssertEqual(early, 0, "The message went out before the app was killed")
    let before = try await uploadRequests().count

    // Opened again later, on a better connection. Nobody taps anything.
    try await proxy.post("/__qa/proxy-control", ["bytesPerSecond": 512 * 1024])
    app.launch()
    XCTAssertTrue(app.staticTexts[transcript].waitForExistence(timeout: 180))
    capture("delivered-after-relaunch", app)
    XCTAssertFalse(app.buttons.matching(retryButton).firstMatch.exists)
    let count = try await delivered()
    XCTAssertEqual(count, 1)
    let after = Array(try await uploadRequests().dropFirst(before))
    XCTAssertTrue(
      after.contains { $0.hasPrefix("POST ") && $0 != "POST 0" } || !after.contains { $0.hasPrefix("POST") },
      "The new launch continued the upload instead of starting it over: \(after)")
    let files = try await stored()
    XCTAssertEqual(files, 1)
  }

  func testAVoiceNoteKeepsUploadingAfterTheAppLeavesTheScreen() async throws {
    let app = try await launchBehindProxy()
    try await proxy.post("/__qa/proxy-control", ["bytesPerSecond": 2 * 1024])
    recordAndSend(app, seconds: 6)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    let started = try await waitFor({ (try await self.proxyHealth()["uploadBytes"] as? Int ?? 0) >= 2_048 }, timeout: 60)
    XCTAssertTrue(started, "The upload never got under way")
    let before = try await uploadRequests().count
    XCUIDevice.shared.press(.home)
    let left = app.wait(for: .runningBackground, timeout: 15) || app.state == .runningBackgroundSuspended
    XCTAssertTrue(left, "The app stayed on the screen")
    try await proxy.post("/__qa/proxy-control", ["bytesPerSecond": 24 * 1024])
    // The file reaches the server while the app is off the screen.
    let arrived = try await waitFor({ try await self.stored() == 1 }, timeout: 120)
    XCTAssertTrue(arrived, "The upload did not finish while the app was away")
    let handed = Array(try await uploadRequests().dropFirst(before))
    // Whether the message itself also went out before the app came back depends on how long
    // iOS lets the app run; the record says which happened.
    let sentWhileAway = try await waitFor({ try await self.delivered() == 1 }, timeout: 20)
    let note = XCTAttachment(string: "requests after leaving: \(handed); message sent while away: \(sentWhileAway)")
    note.name = "while-away"
    note.lifetime = .keepAlways
    add(note)
    app.activate()
    XCTAssertTrue(app.staticTexts[transcript].waitForExistence(timeout: 120))
    capture("delivered-after-returning", app)
    XCTAssertFalse(app.buttons.matching(retryButton).firstMatch.exists)
    let count = try await delivered()
    XCTAssertEqual(count, 1)
    let files = try await stored()
    XCTAssertEqual(files, 1)
  }
}
