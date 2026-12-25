import XCTest

/// Records voice notes through the real composer, with the app's synthetic simulator microphone,
/// against parity-server.ts on 19997.
@MainActor
class VoiceNoteUITestCase: XCTestCase {
  let fixture = QAFixture(
    base: ProcessInfo.processInfo.environment["NATIVE_SMOKE_SERVER"] ?? "http://127.0.0.1:19997")
  let transcript = "Native voice QA transcription"

  /// `through`: the address the app uses for the server, when that is a proxy in front of it.
  /// `session`: keeps the app's saved data under this name, so a second launch finds it again.
  func launch(through server: String? = nil, session: UUID? = nil) async throws -> XCUIApplication {
    continueAfterFailure = false
    try await fixture.post("/__qa/reset")
    let app = XCUIApplication()
    app.launchArguments = [
      "--ui-testing", "--qa-synthetic-voice", "--server", server ?? fixture.base, "--appearance", "light",
      "--open-channel", "channel-research",
    ]
    if let session { app.launchArguments += ["--qa-session", session.uuidString] }
    app.launch()
    XCTAssertTrue(input(app).waitForExistence(timeout: 15))
    return app
  }
  func input(_ app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: "message-input").firstMatch
  }
  func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: id).firstMatch
  }
  func capture(_ name: String, _ app: XCUIApplication) {
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = name
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }
  func messages() async throws -> [[String: Any]] {
    try await fixture.state()["messages"] as? [[String: Any]] ?? []
  }
  func waitFor(_ condition: () async throws -> Bool, timeout: TimeInterval = 20) async throws -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if try await condition() { return true }
      try await Task.sleep(for: .milliseconds(200))
    }
    return false
  }
  /// Starts a hands-free take, lets it run, and sends it.
  func recordAndSend(_ app: XCUIApplication, seconds: TimeInterval = 2) {
    let record = element(app, "voice-record-button")
    XCTAssertTrue(record.waitForExistence(timeout: 5))
    record.tap()
    let stop = element(app, "voice-stop-button")
    if !stop.waitForExistence(timeout: 3) {
      // A plain tap didn't lock: hold and slide up to lock instead.
      let start = record.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.5))
      start.press(forDuration: 0.6, thenDragTo: start.withOffset(.init(dx: 0, dy: -160)))
    }
    XCTAssertTrue(element(app, "voice-memo-bar").waitForExistence(timeout: 5))
    Thread.sleep(forTimeInterval: seconds)
    capture("recording", app)
    let send = element(app, "voice-send-button")
    XCTAssertTrue(send.waitForExistence(timeout: 5))
    send.tap()
  }
}

@MainActor
final class VoiceNoteUITests: VoiceNoteUITestCase {
  func testAVoiceNoteSendsAsOneMessage() async throws {
    let app = try await launch()
    try await fixture.post("/__qa/control", ["voiceNoteTranscriptionMs": 4000])
    recordAndSend(app)
    // The composer is free at once and the note waits in the chat while it transcribes.
    let empty = NSPredicate(format: "value == %@ OR value == %@", "", "Ask Research")
    await fulfillment(of: [expectation(for: empty, evaluatedWith: input(app))], timeout: 5)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    capture("pending-voice-note", app)
    let expected = transcript
    XCTAssertTrue(app.staticTexts[expected].waitForExistence(timeout: 20))
    XCTAssertTrue(element(app, "pending-voice-note").waitForNonExistence(timeout: 5))
    capture("voice-note-delivered", app)
    let sent = try await messages().filter { ($0["content"] as? String) == expected }
    XCTAssertEqual(sent.count, 1)
    let receipts = try await fixture.state()["contentReceipts"] as? [[String: Any]] ?? []
    let voice = receipts.filter { ($0["voiceNote"] as? Bool) == true }
    XCTAssertEqual(voice.count, 1)
    // The synthetic microphone writes real AAC through the same writer, padding removed.
    XCTAssertLessThan(voice.first?["byteSize"] as? Int ?? .max, 40_000)
  }

  /// Nobody taps Retry: the note is sent again by itself once the server answers.
  func testAVoiceNoteRecordedOfflineShowsNotDeliveredAndSendsWhenTheConnectionReturns() async throws {
    let app = try await launch()
    try await fixture.post("/__qa/control", ["offline": true])
    recordAndSend(app)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    let retry = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'retry-send-'")).firstMatch
    XCTAssertTrue(retry.waitForExistence(timeout: 150))
    capture("voice-note-not-delivered", app)
    let status = app.staticTexts.matching(NSPredicate(format: "identifier BEGINSWITH 'send-status-'")).firstMatch
    XCTAssertEqual(status.label, "Not delivered · will retry")
    try await fixture.post("/__qa/control", ["offline": false])
    XCTAssertTrue(app.staticTexts[transcript].waitForExistence(timeout: 90))
    XCTAssertTrue(retry.waitForNonExistence(timeout: 5))
    capture("voice-note-retried", app)
    let sent = try await messages().filter { ($0["content"] as? String) == transcript }
    XCTAssertEqual(sent.count, 1)
  }

  func testAConnectionLostWhileTranscribingShowsNoFailure() async throws {
    let app = try await launch()
    try await fixture.post("/__qa/control", ["voiceNoteTranscriptionMs": 15000, "dropVoiceNoteSubmission": true])
    recordAndSend(app)
    XCTAssertTrue(element(app, "pending-voice-note").waitForExistence(timeout: 5))
    let failure = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'retry-send-'")).firstMatch
    let delivered = app.staticTexts[transcript]
    let deadline = Date().addingTimeInterval(30)
    while !delivered.exists, Date() < deadline {
      XCTAssertFalse(failure.exists, "showed Retry while the server was still transcribing")
      try await Task.sleep(for: .milliseconds(500))
    }
    XCTAssertTrue(delivered.exists)
    capture("voice-note-after-dropped-connection", app)
    let sent = try await messages().filter { ($0["content"] as? String) == transcript }
    XCTAssertEqual(sent.count, 1)
  }
}
