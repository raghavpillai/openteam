import XCTest

@testable import OpenTeamCore

/// The rules a send follows while its files upload, and what a message shows meanwhile.
final class UploadSendRulesTests: XCTestCase {
  private func sleep(_ milliseconds: Int) async throws {
    try await Task.sleep(for: .milliseconds(milliseconds))
  }

  func testUploadMayRunPastTheOverallCapWhileItMoves() async throws {
    // Wide margins: these run on machines under heavy load.
    let budget = SendProgressBudget(stall: .milliseconds(400), overall: .milliseconds(300))
    budget.beginUpload(stall: .seconds(3))
    // Longer than the overall cap and the request stall, but a new byte arrives in time.
    for step in 1...6 {
      try await sleep(120)
      budget.uploadProgress(file: "a", bytes: Int64(step))
      XCTAssertGreaterThan(budget.remaining, .zero, "step \(step)")
    }
    budget.endUpload(finished: true)
    // The requests after the upload get the time the upload did not use, and a fresh stall.
    XCTAssertGreaterThan(budget.remaining, .zero)
    XCTAssertLessThanOrEqual(budget.remaining, .milliseconds(400))
    XCTAssertNoThrow(try budget.check())
    try await sleep(500)
    XCTAssertLessThanOrEqual(budget.remaining, .zero, "The request stall applies again")
  }

  func testUploadThatStopsMovingEndsTheAttempt() async throws {
    let budget = SendProgressBudget(stall: .seconds(5), overall: .seconds(60))
    budget.beginUpload(stall: .milliseconds(1_500))
    budget.uploadProgress(file: "a", bytes: 10)
    try await sleep(100)
    XCTAssertGreaterThan(budget.remaining, .zero)
    // The same bytes again are not progress.
    budget.uploadProgress(file: "a", bytes: 10)
    budget.uploadProgress(file: "a", bytes: 4)
    XCTAssertLessThanOrEqual(budget.remaining, .milliseconds(1_400))
    try await sleep(1_500)
    XCTAssertLessThanOrEqual(budget.remaining, .zero)
    // A byte that arrives after the stall cannot revive the attempt.
    budget.uploadProgress(file: "a", bytes: 99)
    XCTAssertLessThanOrEqual(budget.remaining, .zero)
    budget.endUpload(finished: false)
    XCTAssertThrowsError(try budget.check(), "A stalled attempt stays stalled under the request rule")
  }

  func testAFinishedUploadAlwaysLeavesTimeToSend() async throws {
    let budget = SendProgressBudget(stall: .seconds(5), overall: .seconds(60))
    budget.beginUpload(stall: .milliseconds(100))
    try await sleep(160)
    XCTAssertLessThanOrEqual(budget.remaining, .zero)
    // The file arrived as the wait ran out: the message is sent rather than failed.
    budget.endUpload(finished: true)
    XCTAssertGreaterThan(budget.remaining, .seconds(3))
  }

  func testUploadPhaseDoesNotStartOnAnAttemptThatIsOver() async throws {
    let budget = SendProgressBudget(stall: .milliseconds(60), overall: .seconds(60))
    try await sleep(100)
    budget.beginUpload(stall: .seconds(90))
    XCTAssertLessThanOrEqual(budget.remaining, .zero)
    budget.endUpload(finished: false)
    XCTAssertLessThanOrEqual(budget.remaining, .zero)
  }

  func testEndingAnUploadThatFailedForAnotherReasonKeepsTheAttemptAlive() {
    let budget = SendProgressBudget(stall: .seconds(5), overall: .seconds(60))
    budget.beginUpload(stall: .seconds(90))
    budget.endUpload(finished: false)
    XCTAssertGreaterThan(budget.remaining, .seconds(4))
    XCTAssertLessThanOrEqual(budget.remaining, .seconds(5))
    // Ending twice changes nothing.
    budget.endUpload(finished: false)
    XCTAssertGreaterThan(budget.remaining, .seconds(4))
  }

  func testAttachmentStateFollowsTheUpload() {
    typealias State = AttachmentUploadState
    XCTAssertEqual(State.from(phase: .waiting, sent: 0, total: 100, offline: false), .waiting)
    XCTAssertEqual(State.from(phase: .uploading, sent: 0, total: 100, offline: true), .waiting)
    XCTAssertEqual(State.from(phase: .uploading, sent: 0, total: 100, offline: false), .uploading(0))
    XCTAssertEqual(State.from(phase: .uploading, sent: 42, total: 100, offline: false), .uploading(0.42))
    // Whole percents, rounded down, so the thumbnail redraws at most a hundred times.
    XCTAssertEqual(State.from(phase: .uploading, sent: 1_239, total: 10_000, offline: false), .uploading(0.12))
    // Every byte has left, but only the server's answer makes it done.
    XCTAssertEqual(State.from(phase: .uploading, sent: 100, total: 100, offline: false), .uploading(0.99))
    XCTAssertEqual(State.from(phase: .uploading, sent: 500, total: 100, offline: false), .uploading(0.99))
    XCTAssertEqual(
      State.from(phase: .retrying(failures: 3), sent: 30, total: 100, offline: true), .retrying(0.3))
    XCTAssertEqual(State.from(phase: .uploading, sent: 5, total: 0, offline: false), .uploading(0))
    XCTAssertEqual(State.done.fraction, 1)
    XCTAssertEqual(State.failed("Too large").fraction, 0)
    XCTAssertEqual(State.uploading(0.42).accessibilityValue, "Uploading, 42 percent")
    XCTAssertEqual(
      State.retrying(0.3).accessibilityValue, "Upload interrupted at 30 percent. Trying again.")
    XCTAssertEqual(State.failed("Too large").accessibilityValue, "Couldn't upload. Too large")
    XCTAssertEqual(State.waiting.accessibilityValue, "Waiting to upload")
  }

  private func pending(text: String = "Hi", files: Int = 0, attachments: Int = 0, voice: Bool = false)
    -> PendingSend
  {
    let staged = (0..<files).map {
      StagedFile(id: "f\($0)", fileName: "a.jpg", mimeType: "image/jpeg", byteSize: 100)
    }
    let assets = (0..<attachments).map {
      Asset(assetId: "a\($0)", fileName: "a.jpg", mimeType: "image/jpeg", byteSize: 100, kind: "image")
    }
    var send = PendingSend(
      channelId: "c", input: SendInput(content: text, attachments: assets), stagedFiles: staged)
    if voice { send.voiceNote = PendingVoiceNote(fileID: "v", duration: 3) }
    return send
  }

  func testOnlyMessagesWithFilesAreSentAgainByThemselves() {
    let now = Date()
    XCTAssertFalse(AutomaticSendRetry.applies(to: pending(), now: now), "Text waits for a tap")
    XCTAssertTrue(AutomaticSendRetry.applies(to: pending(files: 1), now: now))
    XCTAssertTrue(
      AutomaticSendRetry.applies(to: pending(attachments: 1), now: now),
      "Files that already uploaded still make it a message with files")
    XCTAssertTrue(AutomaticSendRetry.applies(to: pending(voice: true), now: now))
    // After a day nobody expects it to go out by itself.
    XCTAssertTrue(AutomaticSendRetry.applies(to: pending(files: 1), now: now.addingTimeInterval(23 * 3600)))
    XCTAssertFalse(AutomaticSendRetry.applies(to: pending(files: 1), now: now.addingTimeInterval(25 * 3600)))
    // A clock set back far enough cannot keep a message retrying for ever.
    XCTAssertFalse(AutomaticSendRetry.applies(to: pending(files: 1), now: now.addingTimeInterval(-3600)))
  }

  func testAutomaticRetryWaitsGrowAndThenHold() {
    XCTAssertEqual(AutomaticSendRetry.delay(afterFailures: 0), .seconds(5))
    XCTAssertEqual(AutomaticSendRetry.delay(afterFailures: 1), .seconds(5))
    XCTAssertEqual(AutomaticSendRetry.delay(afterFailures: 2), .seconds(15))
    XCTAssertEqual(AutomaticSendRetry.delay(afterFailures: 6), .seconds(300))
    XCTAssertEqual(AutomaticSendRetry.delay(afterFailures: 600), .seconds(300))
    var last = Duration.zero
    for failures in 1...8 {
      let next = AutomaticSendRetry.delay(afterFailures: failures)
      XCTAssertGreaterThanOrEqual(next, last)
      last = next
    }
  }

  func testPendingLabelSaysWhatHappensNext() {
    var send = pending(files: 1)
    XCTAssertEqual(PendingSendLabel.text(send, unconfirmed: false, uploadFraction: nil), "Sending…")
    send.failure = "The request timed out."
    XCTAssertEqual(PendingSendLabel.text(send, unconfirmed: false, uploadFraction: nil), "Not delivered")
    send.retriesAutomatically = true
    XCTAssertEqual(
      PendingSendLabel.text(send, unconfirmed: false, uploadFraction: nil), "Not delivered · will retry")
    XCTAssertEqual(
      PendingSendLabel.text(send, unconfirmed: false, uploadFraction: 0.429),
      "Uploading 42% · sends when done")
    XCTAssertEqual(
      PendingSendLabel.text(send, unconfirmed: false, uploadFraction: 7), "Uploading 100% · sends when done")
    XCTAssertEqual(
      PendingSendLabel.text(send, unconfirmed: true, uploadFraction: 0.4), "Delivery unconfirmed")
    var note = pending(voice: true)
    note.failure = "No speech was found."
    XCTAssertEqual(
      PendingSendLabel.text(note, unconfirmed: false, uploadFraction: nil),
      "Not delivered: No speech was found.")
  }

  func testAutomaticRetrySurvivesSavingAndOlderCachesDecode() throws {
    var send = pending(files: 1)
    send.failure = "The request timed out."
    send.retriesAutomatically = true
    let saved = try JSONEncoder().encode(send)
    XCTAssertEqual(try JSONDecoder().decode(PendingSend.self, from: saved).retriesAutomatically, true)
    // A cache written before the field existed.
    var object = try XCTUnwrap(JSONSerialization.jsonObject(with: saved) as? [String: Any])
    object["retriesAutomatically"] = nil
    let older = try JSONDecoder().decode(
      PendingSend.self, from: JSONSerialization.data(withJSONObject: object))
    XCTAssertNil(older.retriesAutomatically)
    XCTAssertEqual(older.failure, "The request timed out.")
    XCTAssertTrue(older.carriesFiles)
  }

  func testCapabilityIsReadFromBootstrap() throws {
    func bootstrap(_ capabilities: String) throws -> Bool {
      let json = try JSONDecoder().decode(JSON.self, from: Data(capabilities.utf8))
      return json["resumableUploads"].bool
    }
    XCTAssertTrue(try bootstrap(#"{"resumableUploads":true}"#))
    XCTAssertFalse(try bootstrap(#"{"resumableUploads":false}"#))
    XCTAssertFalse(try bootstrap(#"{"uploads":{}}"#))
  }
}
