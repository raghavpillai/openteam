import XCTest

@testable import OpenTeamNative

/// Voice notes sent with their message: the recording uploads like any queued attachment and
/// the server (parity-server.ts) appends its transcript, "Native voice QA transcription".
@MainActor
final class VoiceNoteSendTests: SystemIntentFixture {
  private let transcript = "Native voice QA transcription"

  /// A stand-in recording; the fixture never decodes it.
  private func recording(_ name: String = UUID().uuidString) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(name + ".m4a")
    try Data((0..<4096).map { UInt8($0 % 251) }).write(to: url)
    return url
  }

  private func settle(
    _ condition: () -> Bool, within limit: Duration = .seconds(10),
    file: StaticString = #filePath, line: UInt = #line
  ) async throws {
    let deadline = ContinuousClock.now + limit
    while !condition() {
      guard ContinuousClock.now < deadline else { return XCTFail("Did not settle", file: file, line: line) }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  func testVoiceNoteSendsTheDraftAndRecordingAsOneMessage() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    XCTAssertTrue(store.voiceNoteMessages)
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(Data("photo".utf8), name: "photo.txt", mime: "text/plain", channel: channel.id)
    var draft = store.draft(channel.id)
    draft.text = "Also"
    store.saveDraft(draft, channel: channel.id)
    let url = try recording()
    try store.sendVoiceNote(fileAt: url, duration: 3.2, channel: channel)
    // The composer is free at once: the draft moved into the outbox with the recording.
    XCTAssertTrue(store.draft(channel.id).text.isEmpty)
    XCTAssertTrue(store.draft(channel.id).stagedFiles?.isEmpty ?? true)
    let queued = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(queued.voiceNote?.duration, 3.2)
    XCTAssertEqual(queued.attachmentFiles.count, 1)
    try? FileManager.default.removeItem(at: url)  // The outbox keeps its own copy.

    try await settle { store.state.outbox.isEmpty }
    let sent = try XCTUnwrap(store.messages(channel.id).last)
    XCTAssertEqual(sent.content, "Also " + transcript)
    XCTAssertEqual(sent.attachments.count, 1, "the recording is not attached")
    let state = try await fixtureState()
    let receipts = state["contentReceipts"].array.filter { $0["path"].string == "/api/v0/assets" }
    XCTAssertEqual(receipts.count, 2)
    XCTAssertEqual(receipts.filter { $0["voiceNote"].bool }.map { $0["fileName"].string }, ["voice-note.m4a"])
    let posts = state["requests"].array.filter { $0["method"].string == "POST" }
    XCTAssertFalse(posts.contains { $0["path"].string == "/api/v0/transcriptions" })
    XCTAssertEqual(posts.filter { $0["path"].string.hasSuffix("/messages") }.count, 1)
  }

  func testATranscriptionSlowerThanTheStallWindowStillSends() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    store.sendStallTimeout = .seconds(2)
    let channel = try XCTUnwrap(store.channels.first)
    let bot = try XCTUnwrap(store.bot(for: channel))
    try await control(.object(["failures": .object([
      "POST /api/v0/conversations/\(bot.conversationId)/messages":
        .object(["delayMs": .number(4000), "count": .number(1)])
    ])]))
    let started = ContinuousClock.now
    try store.sendVoiceNote(fileAt: try recording(), duration: 1, channel: channel)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    XCTAssertGreaterThan(started.duration(to: .now), .seconds(4))
    XCTAssertEqual(store.messages(channel.id).last?.content, transcript)
    let posts = try await requests().filter {
      $0["method"].string == "POST" && $0["path"].string.hasSuffix("/messages")
    }
    XCTAssertEqual(posts.count, 1, "waiting for the transcript is not a stall")
  }

  func testNoSpeechIsShownOnTheMessageAndRetryDoesNotDuplicateIt() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    let bot = try XCTUnwrap(store.bot(for: channel))
    try await control(.object(["failures": .object([
      "POST /api/v0/conversations/\(bot.conversationId)/messages": .object([
        "status": .number(422), "count": .number(1),
        "message": .string("No speech was detected. Try recording again."),
      ])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 1, channel: channel)
    try await settle { store.state.outbox.first?.failure != nil }
    let failed = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(failed.failure, "No speech was detected. Try recording again.")
    XCTAssertNotNil(failed.input.voiceNote, "the recording stays uploaded for Retry")
    await store.retry(failed.id)
    try await settle { store.state.outbox.isEmpty }
    let state = try await fixtureState()
    XCTAssertEqual(state["messages"].array.filter { $0["clientId"].string == failed.id }.count, 1)
    XCTAssertEqual(
      state["contentReceipts"].array.filter { $0["voiceNote"].bool }.count, 1,
      "Retry reuses the uploaded recording")
  }

  func testAVoiceNoteRecordedOfflineWaitsAndSendsWhenBackOnline() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    try await control(.object(["offline": .bool(true)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle({ store.activeSendID == nil && store.state.outbox.first?.failure != nil }, within: .seconds(15))
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertNotNil(parked.voiceNote)
    try await control(.object(["offline": .bool(false)]))
    await store.retry(parked.id)
    try await settle { store.state.outbox.isEmpty }
    XCTAssertEqual(store.messages(channel.id).last?.content, transcript)
  }

  func testDiscardingAQueuedVoiceNoteRemovesItsRecording() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["offline": .bool(true)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let pending = try XCTUnwrap(store.state.outbox.first)
    let file = try XCTUnwrap(pending.stagedFiles?.first)
    let stored = try XCTUnwrap(store.stagedFileURL(file))
    XCTAssertTrue(FileManager.default.fileExists(atPath: stored.path))
    store.discard(pending.id)
    XCTAssertTrue(store.state.outbox.isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: stored.path))
  }

  func testAnOlderServerGetsTheTranscriptFromTheApp() async throws {
    try await control(.object(["legacyVoiceNotes": .bool(true)]))
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    XCTAssertFalse(store.voiceNoteMessages, "the composer falls back to transcribing first")
  }
}
