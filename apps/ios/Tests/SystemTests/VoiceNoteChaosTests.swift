import AVFoundation
import CryptoKit
import XCTest

@testable import OpenTeamNative

/// Voice notes on a bad connection: lost acknowledgements, connections that drop while the server
/// transcribes, flaky and rejected uploads, a relaunch with a queued note, and a throttled link.
/// Each ends with exactly one message carrying the transcript, or a saved note the user can retry.
@MainActor
final class VoiceNoteChaosTests: SystemIntentFixture {
  private let transcript = "Native voice QA transcription"

  private func recording(bytes: Int = 4096) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
    try Data((0..<bytes).map { UInt8($0 % 251) }).write(to: url)
    return url
  }

  /// A real AAC recording written the way the recorder writes one.
  private func spokenRecording(seconds: Double) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
    let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    do {
      let file = try AVAudioFile(
        forWriting: url,
        settings: [
          AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 24_000, AVNumberOfChannelsKey: 1,
          AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ])
      var written = 0
      let total = Int(seconds * 24_000)
      while written < total {
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2_400)!
        buffer.frameLength = 2_400
        for i in 0..<2_400 {
          buffer.floatChannelData![0][i] = Float(0.2 * sin(Double(written + i) * 2 * .pi * 330 / 24_000))
        }
        try file.write(from: buffer)
        written += 2_400
      }
    }
    return url
  }

  private func decodedFrames(_ data: Data) throws -> [Float] {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".m4a")
    try data.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let file = try AVAudioFile(forReading: url)
    let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: buffer)
    return Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
  }

  private func settle(
    _ condition: () -> Bool, within limit: Duration = .seconds(10), _ message: String = "Did not settle",
    file: StaticString = #filePath, line: UInt = #line
  ) async throws {
    let deadline = ContinuousClock.now + limit
    while !condition() {
      guard ContinuousClock.now < deadline else { return XCTFail(message, file: file, line: line) }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  private func messagePath(_ store: AppStore, _ channel: Channel) throws -> String {
    "/api/v0/conversations/\(try XCTUnwrap(store.bot(for: channel)).conversationId)/messages"
  }

  private func posts(to path: String) async throws -> Int {
    try await requests().filter { $0["method"].string == "POST" && $0["path"].string == path }.count
  }

  private func voiceUploads() async throws -> [JSON] {
    try await fixtureState()["contentReceipts"].array.filter {
      $0["path"].string == "/api/v0/assets" && $0["voiceNote"].bool
    }
  }

  private func messages(clientId: String) async throws -> [JSON] {
    try await fixtureState()["messages"].array.filter { $0["clientId"].string == clientId }
  }

  func testALostAcknowledgementStillDeliversExactlyOnce() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["dropNextSend": .bool(true)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.count, 1)
    XCTAssertEqual(sent.first?["content"].string, transcript)
    XCTAssertEqual(store.messages(channel.id).filter { $0.content == transcript }.count, 1)
    let voiceCount = try await voiceUploads().count
    XCTAssertEqual(voiceCount, 1)
  }

  /// The connection drops while the server is still transcribing. The app must keep asking
  /// rather than show "Delivery unconfirmed" after the ordinary stall window, and must not
  /// submit the note a second time.
  func testAConnectionLostWhileTranscribingWaitsForTheTranscript() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    try await control(.object([
      "voiceNoteTranscriptionMs": .number(6000), "dropVoiceNoteSubmission": .bool(true),
    ]))
    let started = ContinuousClock.now
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    var gaveUp = false
    let deadline = ContinuousClock.now + .seconds(20)
    while !store.state.outbox.isEmpty, ContinuousClock.now < deadline {
      if let pending = store.state.outbox.first,
        pending.failure != nil || (pending.deliveryUnconfirmed == true && store.activeSendID != pending.id)
      {
        gaveUp = true
      }
      try await Task.sleep(for: .milliseconds(50))
    }
    XCTAssertFalse(gaveUp, "showed a failure while the server was still transcribing")
    XCTAssertTrue(store.state.outbox.isEmpty)
    XCTAssertGreaterThan(started.duration(to: .now), .seconds(5))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.count, 1)
    XCTAssertEqual(sent.first?["content"].string, transcript)
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 1, "a note still transcribing is not submitted again")
    let pendingLookups = try await requests().filter {
      $0["path"].string == "/api/v0/channels/\(channel.id)/message-deliveries/\(id)"
    }.count
    XCTAssertGreaterThan(pendingLookups, 1)
  }

  func testFlakyUploadsRetryUntilTheRecordingIsStored() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(503), "count": .number(3)])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(20))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.count, 1)
    XCTAssertEqual(uploads.first?["fileName"].string, "voice-note.m4a")
    XCTAssertEqual(uploads.first?["mimeType"].string, "audio/mp4")
  }

  func testARejectedRecordingShowsWhyAndRetrySendsIt() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.preuploadsEnabled = false
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object([
        "status": .number(413), "count": .number(1), "message": .string("This voice note is too long to send."),
      ])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle { store.state.outbox.first?.failure != nil }
    let failed = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(failed.failure, "This voice note is too long to send.")
    let file = try XCTUnwrap(failed.stagedFiles?.first)
    let stored = try XCTUnwrap(store.stagedFileURL(file))
    XCTAssertTrue(FileManager.default.fileExists(atPath: stored.path), "the recording is kept for Retry")
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 0)
    await store.retry(failed.id)
    try await settle { store.state.outbox.isEmpty }
    let sent = try await messages(clientId: failed.id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    XCTAssertFalse(FileManager.default.fileExists(atPath: stored.path), "a sent note's copy is removed")
  }

  func testServerErrorsOnSubmitRetryWithoutADuplicate() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST " + (try messagePath(store, channel)): .object(["status": .number(500), "count": .number(2)])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let voiceCount = try await voiceUploads().count
    XCTAssertEqual(voiceCount, 1, "retries reuse the uploaded recording")
  }

  func testAQueuedVoiceNoteSurvivesARelaunchAndSendsOnce() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    var draft = store.draft(channel.id)
    draft.text = "Before the relaunch"
    store.saveDraft(draft, channel: channel.id)
    try await control(.object(["offline": .bool(true)]))
    let source = try recording(bytes: 50_000)
    try store.sendVoiceNote(fileAt: source, duration: 4, channel: channel)
    try? FileManager.default.removeItem(at: source)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle({ store.activeSendID == nil && store.state.outbox.first?.failure != nil }, within: .seconds(15))
    store.flushPersistence()
    // Quit: a new process starts from what was saved on disk. The parked first store does
    // nothing more on its own.
    try await control(.object(["offline": .bool(false)]))
    let restored = AppStore()
    defer { restored.beginReauthentication() }
    await restored.start()
    let queued = try XCTUnwrap(restored.state.outbox.first)
    XCTAssertEqual(queued.id, id)
    XCTAssertEqual(queued.voiceNote?.duration, 4)
    XCTAssertEqual(queued.input.content, "Before the relaunch")
    let file = try XCTUnwrap(queued.stagedFiles?.first)
    XCTAssertEqual(file.byteSize, 50_000)
    await restored.retry(id)
    try await settle({ restored.state.outbox.isEmpty }, within: .seconds(15))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, ["Before the relaunch " + transcript])
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.map { $0["byteSize"].int }, [50_000])
  }

  /// The app is killed while the server transcribes. After a relaunch, Retry finds the note
  /// still on its way and waits for it instead of submitting it again.
  func testQuittingWhileTheServerTranscribesNeverSubmitsTwice() async throws {
    let store = try await connectedStore()
    let channel = try XCTUnwrap(store.channels.first)
    let path = try messagePath(store, channel)
    try await control(.object(["voiceNoteTranscriptionMs": .number(5000)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    let deadline = ContinuousClock.now + .seconds(8)
    while try await posts(to: path) == 0 {
      guard ContinuousClock.now < deadline else { return XCTFail("The note was never submitted") }
      try await Task.sleep(for: .milliseconds(50))
    }
    // The disk image a killed process leaves mid-submission.
    let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("OpenTeam")
    let saved = try DiskStore(directory: root, scope: scope).load()
    let pending = try XCTUnwrap(saved.outbox.first)
    XCTAssertEqual(pending.deliveryUnconfirmed, true)
    XCTAssertNotNil(pending.input.voiceNote, "the recording was uploaded before submitting")
    store.beginReauthentication()
    try SecureSession.save(session)
    try DiskStore(directory: root, scope: scope).save(saved)
    let restored = AppStore()
    defer { restored.beginReauthentication() }
    await restored.start()
    XCTAssertEqual(restored.state.outbox.map(\.id), [id])
    await restored.retry(id)
    try await settle({ restored.state.outbox.isEmpty }, within: .seconds(15))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let submissions = try await posts(to: path)
    XCTAssertEqual(submissions, 1)
  }

  func testAVoiceNoteAndTheTextAfterItArriveInOrder() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["voiceNoteTranscriptionMs": .number(2000)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    var draft = store.draft(channel.id)
    draft.text = "Sent right after the note"
    store.saveDraft(draft, channel: channel.id)
    await store.enqueue(channel)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    let contents = try await fixtureState()["messages"].array.suffix(2).map { $0["content"].string }
    XCTAssertEqual(contents, [transcript, "Sent right after the note"])
  }

  func testOfflineFlappingDuringASendEndsWithOneMessage() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .seconds(2)
    store.sendOverallTimeout = .seconds(4)
    let flapping = Task { [self] in
      for index in 0..<16 {
        try? await control(.object(["offline": .bool(index % 2 == 0)]))
        try? await Task.sleep(for: .milliseconds(250))
      }
      try? await control(.object(["offline": .bool(false)]))
    }
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    await flapping.value
    try await settle({ store.activeSendID == nil }, within: .seconds(15))
    if store.state.outbox.contains(where: { $0.id == id }) { await store.retry(id) }
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let voiceCount = try await voiceUploads().count
    XCTAssertLessThanOrEqual(voiceCount, 2, "an upload is only repeated after it failed")
  }

  func testSigningOutWhileTranscribingDoesNotSubmitAgain() async throws {
    let store = try await connectedStore()
    let channel = try XCTUnwrap(store.channels.first)
    let path = try messagePath(store, channel)
    try await control(.object(["voiceNoteTranscriptionMs": .number(3000)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle({ store.activeSendID != nil }, within: .seconds(5))
    let deadline = ContinuousClock.now + .seconds(5)
    while try await posts(to: path) == 0, ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(50))
    }
    store.beginReauthentication()
    XCTAssertNil(store.activeSendID)
    try await Task.sleep(for: .seconds(4))
    let submissions = try await posts(to: path)
    XCTAssertEqual(submissions, 1)
  }

  func testDiscardingWhileTheRecordingUploadsPostsNothing() async throws {
    let proxy = "http://127.0.0.1:20086"
    let store = try await connectedStore(server: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    try store.sendVoiceNote(fileAt: try recording(bytes: 6 * 1024 * 1024), duration: 300, channel: channel)
    let pending = try XCTUnwrap(store.state.outbox.first)
    let stored = try XCTUnwrap(store.stagedFileURL(try XCTUnwrap(pending.stagedFiles?.first)))
    try await Task.sleep(for: .seconds(1))
    store.discard(pending.id)
    XCTAssertTrue(store.state.outbox.isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: stored.path))
    try await Task.sleep(for: .seconds(7))
    let messagePosts = try await requests().filter {
      $0["method"].string == "POST" && $0["path"].string.hasSuffix("/messages")
    }.count
    XCTAssertEqual(messagePosts, 0)
    let delivered = try await messages(clientId: pending.id)
    XCTAssertTrue(delivered.isEmpty)
    await store.signOut()
  }

  func testALongRecordingOverAThrottledLinkOutlastsTheStallWindow() async throws {
    let proxy = "http://127.0.0.1:20086"
    let store = try await connectedStore(server: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    // The proxy reads 1 MB/s, so this takes longer than the 10 s stall window.
    let started = ContinuousClock.now
    try store.sendVoiceNote(fileAt: try recording(bytes: 14 * 1024 * 1024), duration: 300, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(40))
    XCTAssertGreaterThan(started.duration(to: .now), .seconds(10))
    XCTAssertNil(store.state.outbox.first?.failure)
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.map { $0["byteSize"].int }, [14 * 1024 * 1024])
    await store.signOut()
  }

  /// The recorder's padding is dropped on the way out, and the server gets audio that decodes
  /// to the same samples.
  func testARealRecordingIsCompactedAndStillDecodesTheSame() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    let url = try spokenRecording(seconds: 3)
    let original = try Data(contentsOf: url)
    try store.sendVoiceNote(fileAt: url, duration: 3, channel: channel)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15))
    let uploads = try await voiceUploads()
    let size = try XCTUnwrap(uploads.first?["byteSize"].int)
    XCTAssertLessThan(size, original.count - 10_000, "the padding was not removed")
    let expected = RecordedAudioFile.compacted(original)
    XCTAssertEqual(size, expected.count)
    let assetId = SHA256.hash(data: expected).map { String(format: "%02x", $0) }.joined()
    let (stored, _) = try await API(server: server).raw("/api/v0/assets/" + assetId)
    XCTAssertEqual(stored, expected)
    let originalFrames = try decodedFrames(original)
    XCTAssertGreaterThan(originalFrames.count, 60_000)
    XCTAssertEqual(try decodedFrames(stored), originalFrames)
  }

  // MARK: Broken replies, lost files and a crowded outbox

  /// Something between the phone and the server answers the upload with a page of its own.
  /// The upload is made again by itself; the note needs no Retry and arrives once.
  func testAGarbledUploadReplyAtSendIsTriedAgainWithoutAFailure() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.preuploadsEnabled = false
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object([
        "status": .number(200), "count": .number(1), "body": .string("<html>Bad gateway</html>"),
      ])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    var failed = false
    let deadline = ContinuousClock.now + .seconds(15)
    while !store.state.outbox.isEmpty, ContinuousClock.now < deadline {
      if store.state.outbox.first?.failure != nil { failed = true }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTAssertFalse(failed)
    XCTAssertTrue(store.state.outbox.isEmpty)
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.count, 1)
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 1)
  }

  /// An upload begun at once that fails in any way is simply made again when the note sends.
  func testAGarbledEarlyUploadIsMadeAgainWithoutAFailure() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object([
        "status": .number(200), "count": .number(1), "body": .string("<html>Bad gateway</html>"),
      ])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    var failed = false
    let deadline = ContinuousClock.now + .seconds(10)
    while !store.state.outbox.isEmpty, ContinuousClock.now < deadline {
      if store.state.outbox.first?.failure != nil { failed = true }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTAssertFalse(failed)
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let uploadAttempts = try await requests().filter {
      $0["method"].string == "POST" && $0["path"].string.hasPrefix("/api/v0/asset-uploads/")
    }.count
    XCTAssertEqual(uploadAttempts, 2)
  }

  /// The upload's connection hangs. The note stops waiting on the stall rule and keeps the
  /// recording, but the upload is left running; when it lands the note goes out by itself,
  /// once, from that same upload.
  func testAHungUploadIsWaitedOutAndTheNoteSendsItself() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .milliseconds(1500)
    store.uploadStallTimeout = .milliseconds(1500)
    store.sendOverallTimeout = .seconds(3)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["delayMs": .number(8000), "count": .number(1)])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle({ store.state.outbox.first?.failure != nil }, within: .seconds(10))
    let waiting = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(waiting.retriesAutomatically, true)
    XCTAssertNotEqual(waiting.deliveryUnconfirmed, true, "nothing was submitted")
    let recording = try XCTUnwrap(store.stagedFileURL(try XCTUnwrap(waiting.stagedFiles?.first)))
    XCTAssertTrue(FileManager.default.fileExists(atPath: recording.path))
    // Nobody taps Retry.
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(20))
    try await Task.sleep(for: .milliseconds(500))
    let sent = try await messages(clientId: waiting.id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.count, 1, "The upload that hung is the one that is used")
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 1)
  }

  /// The saved recording disappears from the phone (storage cleared, a restore from backup).
  /// The note fails with a reason and nothing is submitted; Discard clears it.
  func testAMissingRecordingFailsWithoutSubmittingAndCanBeDiscarded() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    try await control(.object(["offline": .bool(true)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle({ store.activeSendID == nil && store.state.outbox.first?.failure != nil }, within: .seconds(10))
    let queued = try XCTUnwrap(store.state.outbox.first)
    let stored = try XCTUnwrap(store.stagedFileURL(try XCTUnwrap(queued.stagedFiles?.first)))
    try FileManager.default.removeItem(at: stored)
    try await control(.object(["offline": .bool(false)]))
    await store.retry(queued.id)
    try await settle({ store.activeSendID == nil && store.state.outbox.first?.failure != nil }, within: .seconds(10))
    let failure = try XCTUnwrap(store.state.outbox.first?.failure)
    XCTAssertEqual(failure, "This recording is no longer on this iPhone. Discard it and record it again.")
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 0)
    store.discard(queued.id)
    XCTAssertTrue(store.state.outbox.isEmpty)
  }

  /// Five notes recorded offline go out in the order they were recorded, each exactly once,
  /// when every Retry is tapped at the same moment.
  func testFiveNotesRecordedOfflineArriveOnceInOrder() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.sendStallTimeout = .milliseconds(500)
    store.sendOverallTimeout = .seconds(1)
    try await control(.object(["offline": .bool(true)]))
    for index in 1...5 {
      var draft = store.draft(channel.id)
      draft.text = "Note \(index)"
      store.saveDraft(draft, channel: channel.id)
      try store.sendVoiceNote(fileAt: try recording(bytes: 4096 + index), duration: 2, channel: channel)
    }
    let ids = store.state.outbox.map(\.id)
    XCTAssertEqual(ids.count, 5)
    try await settle(
      { store.activeSendID == nil && store.state.outbox.allSatisfy { $0.failure != nil } }, within: .seconds(20))
    try await control(.object(["offline": .bool(false)]))
    await withTaskGroup(of: Void.self) { group in
      for id in ids { group.addTask { await store.retry(id) } }
    }
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(20))
    let delivered = try await fixtureState()["messages"].array.filter { ids.contains($0["clientId"].string) }
    XCTAssertEqual(delivered.map { $0["clientId"].string }, ids)
    XCTAssertEqual(delivered.map { $0["content"].string }, (1...5).map { "Note \($0) " + transcript })
    // Two uploads run at a time, so they can finish in either order; the messages cannot.
    let uploads = try await voiceUploads()
    XCTAssertEqual(uploads.map { $0["byteSize"].int }.sorted(), (1...5).map { 4096 + $0 })
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 5)
  }

  func testRetryTappedRepeatedlySendsOnce() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.preuploadsEnabled = false
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(413), "count": .number(1), "message": .string("Too large")])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle { store.state.outbox.first?.failure != nil }
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    await withTaskGroup(of: Void.self) { group in
      for _ in 0..<6 { group.addTask { await store.retry(id) } }
    }
    try await settle { store.state.outbox.isEmpty }
    try await Task.sleep(for: .seconds(1))
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.count, 1)
    let submissions = try await posts(to: try messagePath(store, channel))
    XCTAssertEqual(submissions, 1)
    let voiceCount = try await voiceUploads().count
    XCTAssertEqual(voiceCount, 1)
  }

  /// The session expires while the recording uploads. Signing in again sends the saved note.
  func testASessionExpiringMidSendKeepsTheNoteForAfterSignIn() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    store.preuploadsEnabled = false
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(401), "count": .number(1), "message": .string("Session expired")])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await settle { store.phase == .signedOut }
    XCTAssertEqual(store.authError, "Your session expired. Sign in again. Your drafts are saved on this iPhone.")
    // As in the running app, whose sync loop sends what is queued once signed in.
    store.launchComplete = true
    store.server = server
    await store.connect(username: "", password: "")
    XCTAssertEqual(store.phase, .ready)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15), "the saved note was not sent after signing in")
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
  }

  /// The conversation is deleted on another device while a note waits offline. Before the app
  /// hears of it the server refuses the note; afterwards the app explains. Either way the note
  /// stays saved, can't be moved into a draft, and Discard removes its recording.
  func testANoteForADeletedConversationStaysSavedUntilDiscarded() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    let other = try XCTUnwrap(store.channels.first { $0.id != channel.id })
    let bot = try XCTUnwrap(store.bot(for: channel))
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    try await control(.object(["offline": .bool(true)]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    try await settle({ store.activeSendID == nil && store.state.outbox.first?.failure != nil }, within: .seconds(10))
    let queued = try XCTUnwrap(store.state.outbox.first)
    let stored = try XCTUnwrap(store.stagedFileURL(try XCTUnwrap(queued.stagedFiles?.first)))
    try await control(.object(["offline": .bool(false)]))
    _ = try await API(server: server).request("/api/v0/bots/\(bot.id)", method: "DELETE")

    // The app has not heard yet: the server refuses the note.
    await store.retry(queued.id)
    try await settle { store.activeSendID == nil && store.state.outbox.first?.failure != nil }
    XCTAssertEqual(store.state.outbox.first?.failure, "Unknown conversation")
    XCTAssertTrue(FileManager.default.fileExists(atPath: stored.path), "the recording is kept")

    // The app hears of it on its next sync.
    await store.refresh(flushPending: false)
    XCTAssertNil(store.channel(channel.id), "the deletion never reached the app")
    await store.retry(queued.id)
    try await settle { store.activeSendID == nil && store.state.outbox.first?.failure != nil }
    XCTAssertEqual(
      store.state.outbox.first?.failure,
      "This conversation is no longer available. Your unsent message remains saved on this iPhone.")
    XCTAssertFalse(store.recoverPending(queued.id, to: other.id))
    XCTAssertEqual(store.error, "A voice note can't be moved to another conversation. Discard it and record it again there.")
    XCTAssertTrue(FileManager.default.fileExists(atPath: stored.path))
    store.discard(queued.id)
    XCTAssertTrue(store.state.outbox.isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: stored.path))
    let submissions = try await requests().filter {
      $0["method"].string == "POST" && $0["path"].string.hasSuffix("/messages")
    }.count
    XCTAssertEqual(submissions, 1, "only the refused one")
  }

  func testSwitchingAwayMidUploadStillDelivers() async throws {
    let proxy = "http://127.0.0.1:20086"
    let store = try await connectedStore(server: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    try store.sendVoiceNote(fileAt: try recording(bytes: 5 * 1024 * 1024), duration: 200, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    try await Task.sleep(for: .seconds(1))
    store.setForeground(false)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(30))
    store.setForeground(true)
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    await store.signOut()
  }

  /// The recording uploads, then every submission fails until the note is left unconfirmed.
  /// A day later the server has pruned the unused upload; Retry sends the copy kept on the phone.
  func testARecordingTheServerPrunedIsSentAgainFromThePhone() async throws {
    let store = try await connectedStore()
    defer { store.beginReauthentication() }
    let channel = try XCTUnwrap(store.channels.first)
    let path = try messagePath(store, channel)
    store.sendStallTimeout = .seconds(1)
    store.sendOverallTimeout = .seconds(2)
    try await control(.object(["failures": .object([
      "POST " + path: .object(["status": .number(503), "count": .number(1000)])
    ])]))
    try store.sendVoiceNote(fileAt: try recording(), duration: 2, channel: channel)
    let id = try XCTUnwrap(store.state.outbox.first?.id)
    let stored = try XCTUnwrap(store.stagedFileURL(try XCTUnwrap(store.state.outbox.first?.stagedFiles?.first)))
    try await settle(
      { store.activeSendID == nil && store.state.outbox.first?.input.voiceNote != nil }, within: .seconds(15))
    try await control(.object(["failures": .object([:]), "forgetUploads": .bool(true)]))
    await store.retry(id)
    try await settle({ store.state.outbox.isEmpty }, within: .seconds(15), "the pruned note was never sent")
    let sent = try await messages(clientId: id)
    XCTAssertEqual(sent.map { $0["content"].string }, [transcript])
    let voiceCount = try await voiceUploads().count
    XCTAssertEqual(voiceCount, 2)
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: stored.path), "the kept recording is removed once the message is accepted")
  }
}
