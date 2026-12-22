import XCTest

@testable import OpenTeamCore

final class VoiceNoteTests: XCTestCase {
  private let audio = Asset(
    assetId: String(repeating: "a", count: 64), fileName: "voice-note.m4a", mimeType: "audio/mp4",
    byteSize: 48_000, kind: "audio")
  private let photo = Asset(
    assetId: String(repeating: "b", count: 64), fileName: "photo.jpg", mimeType: "image/jpeg",
    byteSize: 1_000, kind: "image")

  private func object(_ input: SendInput) throws -> [String: Any] {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(input)) as! [String: Any]
  }

  func testSendInputOmitsAMissingVoiceNote() throws {
    let plain = try object(SendInput(content: "Hi", clientId: "nonce-1234"))
    XCTAssertNil(plain["voiceNote"], "an older server must see the same body as before")
    let spoken = try object(SendInput(content: "", clientId: "nonce-1234", voiceNote: audio))
    let note = try XCTUnwrap(spoken["voiceNote"] as? [String: Any])
    XCTAssertEqual(note["assetId"] as? String, audio.assetId)
    XCTAssertEqual(note["mimeType"] as? String, "audio/mp4")
    XCTAssertEqual(note["kind"] as? String, "audio")
    XCTAssertEqual((spoken["attachments"] as? [Any])?.count, 0)
  }

  func testOutboxEntriesSavedBeforeVoiceNotesStillDecode() throws {
    // A PendingSend written by the previous release: no voiceNote on it or its input.
    let older = """
      {"channelId":"chat","createdAt":0,"input":{"content":"Hi","clientId":"nonce-1234",
      "attachments":[],"timeZone":"UTC"},"stagedFiles":[]}
      """
    let send = try JSONDecoder().decode(PendingSend.self, from: Data(older.utf8))
    XCTAssertNil(send.voiceNote)
    XCTAssertNil(send.input.voiceNote)
    XCTAssertEqual(send.attachmentFiles, [])
  }

  func testVoiceNoteSurvivesSaving() throws {
    let recording = StagedFile(
      id: UUID().uuidString, fileName: VoiceNoteUpload.fileName, mimeType: VoiceNoteUpload.mimeType,
      byteSize: 48_000)
    var send = PendingSend(
      channelId: "chat", input: SendInput(content: "Also", clientId: "nonce-1234"),
      stagedFiles: [recording])
    send.voiceNote = PendingVoiceNote(fileID: recording.id, duration: 12.4)
    let saved = try JSONDecoder().decode(PendingSend.self, from: JSONEncoder().encode(send))
    XCTAssertEqual(saved.voiceNote, send.voiceNote)
    XCTAssertEqual(saved.stagedFiles, [recording])
    XCTAssertEqual(PendingVoiceNote(fileID: "x", duration: -3).duration, 0)
  }

  func testTheRecordingUploadsAsTheVoiceNoteAndOtherFilesAsAttachments() {
    let picture = StagedFile(id: "photo", fileName: "photo.jpg", mimeType: "image/jpeg", byteSize: 1_000)
    let recording = StagedFile(
      id: "voice", fileName: VoiceNoteUpload.fileName, mimeType: VoiceNoteUpload.mimeType,
      byteSize: 48_000)
    var send = PendingSend(
      channelId: "chat", input: SendInput(content: "", clientId: "nonce-1234"),
      stagedFiles: [picture, recording])
    send.voiceNote = PendingVoiceNote(fileID: recording.id, duration: 4)
    XCTAssertEqual(send.attachmentFiles, [picture], "the recording is not shown as an attachment")
    XCTAssertTrue(send.isVoiceRecording(recording))
    XCTAssertFalse(send.isVoiceRecording(picture))

    send.commitUpload(photo, of: picture)
    XCTAssertEqual(send.input.attachments, [photo])
    XCTAssertEqual(send.uploadedFileIDs?[photo.assetId + ":" + photo.fileName], "photo")
    XCTAssertEqual(send.stagedFiles, [recording])

    send.commitUpload(audio, of: recording)
    XCTAssertEqual(send.input.voiceNote, audio)
    XCTAssertEqual(send.input.attachments, [photo], "the recording never becomes an attachment")
    XCTAssertEqual(send.stagedFiles, [])
    XCTAssertEqual(send.attachmentFiles, [])
    // The pending row keeps its voice pill until the message is accepted.
    XCTAssertNotNil(send.voiceNote)
    // The recording stays on the device until then, in case the server loses its copy.
    XCTAssertEqual(send.voiceNote?.uploadedRecording, recording)
    XCTAssertEqual(send.localFiles, [recording])
  }

  func testAPrunedRecordingIsPutBackToUploadAgain() throws {
    let recording = StagedFile(
      id: "voice", fileName: VoiceNoteUpload.fileName, mimeType: VoiceNoteUpload.mimeType,
      byteSize: 48_000)
    var send = PendingSend(
      channelId: "chat", input: SendInput(content: "Hi", clientId: "nonce-1234"), stagedFiles: [recording])
    send.voiceNote = PendingVoiceNote(fileID: recording.id, duration: 4)
    XCTAssertFalse(send.restageVoiceRecording(), "nothing to put back before it uploads")
    send.commitUpload(audio, of: recording)
    let saved = try JSONDecoder().decode(PendingSend.self, from: JSONEncoder().encode(send))
    XCTAssertEqual(saved.voiceNote?.uploadedRecording, recording)

    XCTAssertTrue(send.restageVoiceRecording())
    XCTAssertNil(send.input.voiceNote)
    XCTAssertEqual(send.stagedFiles, [recording])
    XCTAssertTrue(send.isVoiceRecording(recording), "it uploads as the voice note again")
    XCTAssertEqual(send.localFiles, [recording])
    XCTAssertFalse(send.restageVoiceRecording())

    // A cache written before recordings were kept has nothing to put back.
    var legacy = send
    legacy.commitUpload(audio, of: recording)
    legacy.voiceNote?.uploadedRecording = nil
    XCTAssertFalse(legacy.restageVoiceRecording())
    XCTAssertEqual(legacy.localFiles, [])
  }

  func testOnlyTheRecordingAsksTheServerToStartTranscribing() {
    XCTAssertEqual(VoiceNoteUpload.headers(fileName: "voice-note.m4a", voice: true), [
      "x-file-name": "voice-note.m4a", "x-openteam-voice-note": "1",
    ])
    XCTAssertEqual(VoiceNoteUpload.headers(fileName: "photo.jpg", voice: false), ["x-file-name": "photo.jpg"])
    // packages/contracts/src/transcription.ts: VOICE_NOTE_SUBMIT_TIMEOUT_MS = 120 s + 30 s.
    XCTAssertEqual(VoiceNoteUpload.submitTimeout, .seconds(150))
  }

  func testCapabilityGatesVoiceNoteMessages() throws {
    func bootstrap(_ capabilities: String?) throws -> Bootstrap {
      let extra = capabilities.map { ",\"capabilities\":\($0)" } ?? ""
      let json = """
        {"cursor":"1","bots":[],"channels":[],"latestMessages":[],"activeRuns":[],"runtime":{}\(extra)}
        """
      return try JSONDecoder().decode(Bootstrap.self, from: Data(json.utf8))
    }
    XCTAssertFalse(try bootstrap(nil).voiceNoteMessages, "older servers and cached snapshots")
    XCTAssertFalse(try bootstrap(#"{"uploads":{"maxAttachmentsPerMessage":20}}"#).voiceNoteMessages)
    XCTAssertFalse(try bootstrap(#"{"voiceNoteMessages":false}"#).voiceNoteMessages)
    XCTAssertTrue(try bootstrap(#"{"voiceNoteMessages":true}"#).voiceNoteMessages)
  }

  // MARK: Waiting for the server to transcribe

  func testStallRuleStillEndsAnIdleSend() async throws {
    let budget = SendProgressBudget(stall: .milliseconds(80), overall: .seconds(10))
    XCTAssertNoThrow(try budget.check())
    try await Task.sleep(for: .milliseconds(120))
    XCTAssertThrowsError(try budget.check())
  }

  func testAVoiceNoteMayWaitPastTheStallWindowAndTheOverallCap() async throws {
    let budget = SendProgressBudget(stall: .milliseconds(80), overall: .milliseconds(150))
    budget.allowWait(.milliseconds(400))
    try await Task.sleep(for: .milliseconds(250))
    XCTAssertNoThrow(try budget.check(), "the server is still transcribing")
    XCTAssertGreaterThan(try budget.overallRemaining(), 0.05)
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertThrowsError(try budget.check(), "the wait has its own end")
  }

  func testAfterTheWaitTheStallRuleRestartsAndRetriesStayWithinTheExtendedCap() async throws {
    let budget = SendProgressBudget(stall: .milliseconds(80), overall: .milliseconds(100))
    budget.allowWait(.milliseconds(300))
    try await Task.sleep(for: .milliseconds(150))
    // The request failed: the retry gets a fresh stall window to check delivery and resubmit.
    budget.endWait()
    XCTAssertNoThrow(try budget.check())
    // A second wait cannot move the cap again.
    budget.allowWait(.seconds(5))
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertThrowsError(try budget.check(), "retries stay within the first extension")
  }

  func testEndingWithoutAWaitDoesNotResurrectAStalledSend() async throws {
    let budget = SendProgressBudget(stall: .milliseconds(50), overall: .seconds(10))
    try await Task.sleep(for: .milliseconds(80))
    budget.endWait()
    XCTAssertThrowsError(try budget.check())
  }
}
