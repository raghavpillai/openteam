import XCTest

@testable import OpenTeamNative

/// Attachments on a bad connection, against the fixture server (which runs the server's own
/// upload sessions) and `send-upload-proxy.cjs`, which slows uploads and drops their connections.
@MainActor
final class UploadResilienceTests: UploadProxyFixture {
  // MARK: Uploading at attach time

  func testAttachUploadTriesAgainUntilTheServerTakesIt() async throws {
    let store = try await store()
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(503), "count": .number(2)])
    ])]))
    let content = bytes(40_000)
    try store.stage(content, name: "retry.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    var sawRetrying = false
    try await wait(20, "the upload to finish after two refusals") {
      if case .retrying = store.uploadState(file) { sawRetrying = true }
      return store.uploadState(file) == .done
    }
    XCTAssertTrue(sawRetrying, "The composer shows that the upload is being tried again")
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 1)
    let posts = try await uploadPosts()
    XCTAssertGreaterThanOrEqual(posts.count, 3, "Two refused requests, then the ones that worked")
    write("after retry", store, channel)
    await store.enqueue(channel)
    XCTAssertTrue(store.state.outbox.isEmpty)
    let after = try await uploadPosts()
    XCTAssertEqual(after.count, posts.count, "Send uses the upload that already finished")
    let asset = try XCTUnwrap(sentAttachments(store, channel, "after retry").first)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content)
  }

  func testAttachUploadWaitsOutAnOutage() async throws {
    let store = try await store()
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["offline": .bool(true)]))
    try store.stage(bytes(30_000), name: "outage.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await Task.sleep(for: .seconds(4))
    let none = try await receipts()
    XCTAssertTrue(none.isEmpty)
    guard case .retrying = store.uploadState(file) else {
      return XCTFail("Expected the upload to be trying again, got \(String(describing: store.uploadState(file)))")
    }
    try await control(.object(["offline": .bool(false)]))
    // Its own timer would get there too; a returning connection makes it immediate.
    let returned = ContinuousClock.now
    store.networkChanged(reachable: true)
    try await wait(5, "the upload to finish once the server is back") { store.uploadState(file) == .done }
    XCTAssertLessThan(returned.duration(to: .now), .seconds(3))
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 1)
  }

  func testAnUploadTheServerRefusesIsShownAsFailed() async throws {
    let store = try await store()
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object([
        "status": .number(413), "count": .number(1),
        "body": .object(["error": .object(["code": .string("asset_too_large"), "message": .string("Too large")])]),
      ])
    ])]))
    try store.stage(bytes(2_000), name: "refused.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(5, "the refusal to show") {
      if case .failed = store.uploadState(file) { return true }
      return false
    }
    try await Task.sleep(for: .seconds(2))
    let posts = try await uploadPosts()
    XCTAssertEqual(posts.count, 1, "A refusal is not tried again by itself")
    // Sending tries once more, in case the reason has gone.
    write("second chance", store, channel)
    await store.enqueue(channel)
    XCTAssertTrue(store.state.outbox.isEmpty)
    XCTAssertEqual(sentAttachments(store, channel, "second chance").count, 1)
  }

  func testRemovingAFileDropsWhatTheServerHoldsOfIt() async throws {
    try await proxyControl(["bytesPerSecond": .number(Double(64 * 1024))])
    let store = try await store(through: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(600_000), name: "removed.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    let path = "/api/v0/asset-uploads/" + file.id
    // The server has taken one request and the next is on its way.
    try await wait(15, "part of the file to upload") {
      try await requests().filter { $0["method"].string == "POST" && $0["path"].string == path }.count >= 2
    }
    store.removeStagedFile(file, channel: channel.id)
    XCTAssertNil(store.uploadState(file))
    try await wait(5, "the server copy to be dropped") {
      try await requests().contains { $0["method"].string == "DELETE" && $0["path"].string == path }
    }
    try await Task.sleep(for: .seconds(1))
    let status = try await API(server: server).request(path)
    let log = try await requests().filter { $0["path"].string == path }
      .map { $0["method"].string + $0["query"].string }
    XCTAssertEqual(status["offset"].int, 0, "Requests: \(log)")
    let stored = try await receipts()
    XCTAssertTrue(stored.isEmpty)
  }

  // MARK: Continuing where it stopped

  func testUploadContinuesFromWhereTheConnectionDropped() async throws {
    let size = 1_500_000
    try await proxyControl([
      "bytesPerSecond": .number(Double(512 * 1024)), "cutAfterBytes": .number(200_000), "cutCount": .number(3),
    ])
    let store = try await store(through: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    let content = bytes(size, seed: 11)
    try store.stage(content, name: "dropped.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(60, "the upload to finish across three dropped connections") {
      store.uploadState(file) == .done
    }
    let health = try await proxyHealth()
    XCTAssertEqual(health["cuts"].int, 3)
    XCTAssertGreaterThanOrEqual(health["uploadBytes"].int, size)
    XCTAssertLessThan(
      health["uploadBytes"].int, size + size / 4,
      "Bytes that arrived before each drop are kept, not sent again")
    let log = try await requests()
    let path = "/api/v0/asset-uploads/" + file.id
    XCTAssertGreaterThanOrEqual(
      log.filter { $0["method"].string == "GET" && $0["path"].string == path }.count, 3,
      "After each drop the app asks the server how much it has")
    let offsets = log.filter { $0["method"].string == "POST" && $0["path"].string == path }
      .map { offset(of: $0["query"].string) }
    XCTAssertEqual(offsets.first, 0)
    XCTAssertEqual(offsets, offsets.sorted(), "Each request starts at or after the one before")
    XCTAssertGreaterThan(offsets.max() ?? 0, 400_000)
    write("after drops", store, channel)
    await store.enqueue(channel)
    XCTAssertTrue(store.state.outbox.isEmpty)
    let asset = try XCTUnwrap(sentAttachments(store, channel, "after drops").first)
    XCTAssertEqual(asset.byteSize, size)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content, "The file arrives whole and in order")
  }

  func testRelaunchContinuesAnUploadInsteadOfStartingOver() async throws {
    let size = 1_000_000
    try await proxyControl(["bytesPerSecond": .number(Double(128 * 1024))])
    let first = try await store(through: proxy)
    let channel = try XCTUnwrap(first.channels.first)
    let content = bytes(size, seed: 23)
    try first.stage(content, name: "relaunch.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(first.draft(channel.id).stagedFiles?.first)
    try await wait(20, "a third of the file to upload") { (first.uploadState(file)?.fraction ?? 0) >= 0.33 }
    // What a terminated app leaves: its saved state and the staged file.
    first.flushPersistence()
    let disk = try DiskStore(directory: root, scope: proxyScope)
    let saved = try disk.load()
    let kept = try Data(contentsOf: disk.fileURL(file))
    first.beginReauthentication()
    UserDefaults.standard.removeObject(forKey: LocalDataReset.pendingKey)
    try SecureSession.save(proxySession)
    let again = try DiskStore(directory: root, scope: proxyScope)
    try again.save(saved)
    try FileManager.default.createDirectory(at: again.attachmentDirectory, withIntermediateDirectories: true)
    try kept.write(to: again.fileURL(file))
    try await proxyControl(["bytesPerSecond": .number(Double(1024 * 1024))])
    let path = "/api/v0/asset-uploads/" + file.id
    let held = try await API(server: server).request(path)["offset"].int
    XCTAssertGreaterThan(held, size / 4, "The server kept what the first launch sent")
    let before = try await requests().count

    let restored = AppStore()
    stores.append(restored)
    restored.launchComplete = true
    await restored.start()
    XCTAssertEqual(restored.phase, .ready)
    XCTAssertEqual(restored.draft(channel.id).stagedFiles?.map(\.id), [file.id])
    try await wait(20, "the relaunched app to finish the upload") { restored.uploadState(file) == .done }
    let log = Array(try await requests().dropFirst(before))
    XCTAssertTrue(
      log.contains { $0["method"].string == "GET" && $0["path"].string == path },
      "The relaunched app asks how much the server has")
    let offsets = log.filter { $0["method"].string == "POST" && $0["path"].string == path }
      .map { offset(of: $0["query"].string) }
    XCTAssertFalse(offsets.isEmpty)
    XCTAssertGreaterThanOrEqual(offsets.min() ?? 0, held, "Nothing the server holds is sent again")
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 1)
    write("after relaunch", restored, channel)
    let relaunchedChannel = try XCTUnwrap(restored.channels.first { $0.id == channel.id })
    await restored.enqueue(relaunchedChannel)
    XCTAssertTrue(restored.state.outbox.isEmpty)
    let asset = try XCTUnwrap(sentAttachments(restored, relaunchedChannel, "after relaunch").first)
    let bytes = try await storedBytes(asset)
    XCTAssertEqual(bytes, content)
  }

  func testAServerWithoutResumableUploadsStillGetsTheFile() async throws {
    try await control(.object(["legacyUploads": .bool(true)]))
    let store = try await store()
    XCTAssertEqual(store.state.bootstrap?.resumableUploads, false)
    let channel = try XCTUnwrap(store.channels.first)
    let content = bytes(120_000, seed: 5)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(503), "count": .number(1)])
    ])]))
    try store.stage(content, name: "legacy.bin", mime: "application/octet-stream", channel: channel.id)
    write("legacy server", store, channel)
    await store.enqueue(channel)
    XCTAssertTrue(store.state.outbox.isEmpty)
    let log = try await requests()
    XCTAssertFalse(log.contains { $0["path"].string.hasPrefix("/api/v0/asset-uploads/") })
    XCTAssertEqual(
      log.filter { $0["method"].string == "POST" && $0["path"].string == "/api/v0/assets" }.count, 2,
      "One refused request, then the whole file again")
    let asset = try XCTUnwrap(sentAttachments(store, channel, "legacy server").first)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content)
  }

  // MARK: Sending while files upload

  func testSendOutlastsALongUploadThatKeepsMoving() async throws {
    // 600 KB at 48 KB/s takes over twelve seconds: longer than the request stall and far
    // longer than any single silence the old rule allowed between progress reports.
    try await proxyControl(["bytesPerSecond": .number(Double(48 * 1024))])
    let store = try await store(through: proxy)
    store.preuploadsEnabled = false
    store.sendStallTimeout = .seconds(3)
    store.sendOverallTimeout = .seconds(5)
    let channel = try XCTUnwrap(store.channels.first)
    let content = bytes(600_000, seed: 3)
    try store.stage(content, name: "slow.bin", mime: "application/octet-stream", channel: channel.id)
    write("slow link", store, channel)
    let started = ContinuousClock.now
    await store.enqueue(channel)
    XCTAssertGreaterThan(started.duration(to: .now), .seconds(10))
    XCTAssertTrue(store.state.outbox.isEmpty, "A slow upload that keeps moving is not a failure")
    let asset = try XCTUnwrap(sentAttachments(store, channel, "slow link").first)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content)
    let posts = try await messagePosts()
    XCTAssertEqual(posts.count, 1)
  }

  func testSendStepsAsideForAStalledUploadAndGoesOutWhenItFinishes() async throws {
    let store = try await store()
    store.uploadStallTimeout = .seconds(2)
    let channel = try XCTUnwrap(store.channels.first)
    // The server sits on the upload for six seconds: bytes left, nothing came back.
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["delayMs": .number(6000), "count": .number(1)])
    ])]))
    try store.stage(bytes(20_000), name: "stalled.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    write("stalled upload", store, channel)
    let started = ContinuousClock.now
    await store.enqueue(channel)
    XCTAssertLessThan(started.duration(to: .now), .seconds(5), "The send gives way after two silent seconds")
    let waiting = try XCTUnwrap(store.state.outbox.first)
    XCTAssertNotNil(waiting.failure)
    XCTAssertEqual(waiting.retriesAutomatically, true)
    XCTAssertNotNil(store.uploadState(file), "The upload itself was not cancelled")
    XCTAssertNotEqual(store.uploadState(file), .done)
    let fraction = store.uploadFraction(waiting)
    XCTAssertNotNil(fraction)
    XCTAssertTrue(
      PendingSendLabel.text(waiting, unconfirmed: false, uploadFraction: fraction)
        .hasSuffix("sends when done"))
    let posts = try await messagePosts()
    XCTAssertTrue(posts.isEmpty)
    try await wait(15, "the message to go out when its upload finishes") { store.state.outbox.isEmpty }
    XCTAssertEqual(sentAttachments(store, channel, "stalled upload").count, 1)
    let uploads = try await uploadPosts()
    XCTAssertEqual(uploads.count, 1, "The stalled request was left to finish, not started again")
    let sent = try await messagePosts()
    XCTAssertEqual(sent.count, 1)
  }

  func testSeveralFilesOnASlowLinkAllArriveInOneMessage() async throws {
    try await proxyControl(["bytesPerSecond": .number(Double(256 * 1024)), "cutAfterBytes": .number(90_000), "cutCount": .number(2)])
    let store = try await store(through: proxy)
    let channel = try XCTUnwrap(store.channels.first)
    var contents: [String: Data] = [:]
    for index in 0..<5 {
      let content = bytes(150_000 + index * 10_000, seed: UInt64(40 + index))
      contents["many-\(index).bin"] = content
      try store.stage(content, name: "many-\(index).bin", mime: "application/octet-stream", channel: channel.id)
    }
    write("five files", store, channel)
    // Sent at once: two uploads are running, three are queued, and two connections will drop.
    await store.enqueue(channel)
    try await wait(60, "all five files to arrive") { store.state.outbox.isEmpty }
    let attachments = sentAttachments(store, channel, "five files")
    XCTAssertEqual(attachments.map(\.fileName), (0..<5).map { "many-\($0).bin" }, "In the order attached")
    for asset in attachments {
      let saved = try await storedBytes(asset)
      XCTAssertEqual(saved, contents[asset.fileName], asset.fileName)
    }
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 5)
    let posts = try await messagePosts()
    XCTAssertEqual(posts.count, 1)
  }

  // MARK: Sending again without being asked

  func testAMessageWithAFileIsSentAgainByItself() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    store.automaticRetryDelay = { _ in .milliseconds(400) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(8_000), name: "again.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(5, "the file to upload") { store.uploadState(file) == .done }
    try await control(.object(["failures": .object([
      "POST " + (try messagePath(store, channel)): .object(["status": .number(503), "count": .number(5)])
    ])]))
    write("sent again", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first, "Five refusals outlast the first attempt")
    XCTAssertEqual(parked.retriesAutomatically, true)
    try await wait(20, "the message to be delivered with no tap") { store.state.outbox.isEmpty }
    let state = try await fixtureState()
    XCTAssertEqual(state["messages"].array.filter { $0["clientId"].string == parked.id }.count, 1)
    XCTAssertEqual(sentAttachments(store, channel, "sent again").count, 1)
    let uploads = try await uploadPosts()
    XCTAssertEqual(uploads.count, 1, "The file is not uploaded again")
  }

  /// Two messages wait to be sent again: one on the timer, one on its upload. The upload
  /// finishing sends its own message and leaves the timer to the other one.
  func testAFinishedUploadLeavesTheTimerToTheOtherWaitingMessage() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    store.uploadStallTimeout = .seconds(1)
    store.automaticRetryDelay = { _ in .seconds(6) }
    let channel = try XCTUnwrap(store.channels.first)
    // The first message's file is uploaded; the message itself is refused until it gives up.
    try store.stage(bytes(8_000), name: "timer.bin", mime: "application/octet-stream", channel: channel.id)
    let first = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(5, "the first file to upload") { store.uploadState(first) == .done }
    try await control(.object(["failures": .object([
      "POST " + (try messagePath(store, channel)): .object(["status": .number(503), "count": .number(20)])
    ])]))
    write("on the timer", store, channel)
    await store.enqueue(channel)
    XCTAssertEqual(store.state.outbox.map(\.retriesAutomatically), [true])
    // Messages pass again. The second one's upload sits at the server for three seconds, so
    // its send gives way and waits for the upload, not for the timer.
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["delayMs": .number(3000), "count": .number(1)])
    ])]))
    try store.stage(bytes(20_000, seed: 9), name: "upload.bin", mime: "application/octet-stream", channel: channel.id)
    write("on its upload", store, channel)
    await store.enqueue(channel)
    XCTAssertEqual(store.state.outbox.map(\.retriesAutomatically), [true, true])
    try await wait(10, "the second message to go out when its upload finishes") {
      store.state.outbox.map(\.input.content) == ["on the timer"]
    }
    try await wait(15, "the first message to go out by itself, on the timer") { store.state.outbox.isEmpty }
    let state = try await fixtureState()
    for text in ["on the timer", "on its upload"] {
      XCTAssertEqual(state["messages"].array.filter { $0["content"].string == text }.count, 1, text)
      XCTAssertEqual(sentAttachments(store, channel, text).count, 1, text)
    }
  }

  func testAMessageWithAFileWhoseReplyIsAWebPageIsSentAgainByItself() async throws {
    // The server takes the message; what comes back is a proxy's error page.
    try await proxyControl(["garbleMessagePosts": .number(1)])
    let store = try await store(through: proxy)
    store.automaticRetryDelay = { _ in .milliseconds(300) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(9_000), name: "page.bin", mime: "application/octet-stream", channel: channel.id)
    write("reply was a web page", store, channel)
    await store.enqueue(channel)
    try await wait(20, "the message to be confirmed without a tap") { store.state.outbox.isEmpty }
    let delivered = try await fixtureState()["messages"].array.filter { $0["content"].string == "reply was a web page" }
    XCTAssertEqual(delivered.count, 1)
    XCTAssertEqual(delivered.first?["metadata"]["attachments"].array.count, 1)
    let posts = try await messagePosts()
    XCTAssertEqual(posts.count, 1, "It asked whether the message arrived instead of posting it again")
  }

  func testAMessageWithAFileThatMetAHotspotSignInPageIsSentAgainByItself() async throws {
    // The message never reaches the server: the network answers with its sign-in page.
    try await proxyControl(["hotspotMessagePosts": .number(2)])
    let store = try await store(through: proxy)
    store.automaticRetryDelay = { _ in .milliseconds(300) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(9_000), name: "hotspot.bin", mime: "application/octet-stream", channel: channel.id)
    write("behind a sign-in page", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(parked.retriesAutomatically, true)
    try await wait(20, "the message to go out once the page is gone") { store.state.outbox.isEmpty }
    let delivered = try await fixtureState()["messages"].array.filter { $0["content"].string == "behind a sign-in page" }
    XCTAssertEqual(delivered.count, 1)
    let posts = try await messagePosts()
    XCTAssertEqual(posts.count, 1, "Only the third post reached the server")
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 1, "The file was not uploaded again")
  }

  func testATextMessageWhoseReplyIsAWebPageStillWaitsForATap() async throws {
    try await proxyControl(["hotspotMessagePosts": .number(1)])
    let store = try await store(through: proxy)
    store.automaticRetryDelay = { _ in .milliseconds(300) }
    let channel = try XCTUnwrap(store.channels.first)
    write("text behind a sign-in page", store, channel)
    await store.enqueue(channel)
    try await Task.sleep(for: .seconds(2))
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertNotEqual(parked.retriesAutomatically, true)
    let none = try await messagePosts()
    XCTAssertEqual(none.count, 0)
    await store.retry(parked.id)
    XCTAssertTrue(store.state.outbox.isEmpty)
  }

  func testATextMessageStillWaitsForATap() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    store.automaticRetryDelay = { _ in .milliseconds(200) }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["failures": .object([
      "POST " + (try messagePath(store, channel)): .object(["status": .number(503), "count": .number(50)])
    ])]))
    write("only text", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertNil(parked.retriesAutomatically)
    let tried = try await messagePosts().count
    try await Task.sleep(for: .seconds(2))
    store.networkChanged(reachable: true)
    try await Task.sleep(for: .seconds(1))
    let later = try await messagePosts().count
    XCTAssertEqual(later, tried, "Nothing is sent again until Retry is tapped")
    XCTAssertEqual(store.state.outbox.map(\.id), [parked.id])
  }

  func testARefusedMessageWithAFileIsNotSentAgain() async throws {
    let store = try await store()
    store.automaticRetryDelay = { _ in .milliseconds(200) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(4_000), name: "refused.bin", mime: "application/octet-stream", channel: channel.id)
    try await control(.object(["failures": .object([
      "POST " + (try messagePath(store, channel)): .object(["status": .number(422), "count": .number(1)])
    ])]))
    write("refused", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertNotNil(parked.failure)
    XCTAssertNil(parked.retriesAutomatically, "Trying again cannot fix a refusal")
    try await Task.sleep(for: .seconds(2))
    let posts = try await messagePosts()
    XCTAssertEqual(posts.count, 1)
    XCTAssertEqual(store.state.outbox.map(\.id), [parked.id])
    await store.retry(parked.id)
    XCTAssertTrue(store.state.outbox.isEmpty, "Retry still works")
  }

  /// During an outage nothing is uploading, so the message says it will be tried again
  /// instead of showing an upload that is not moving.
  func testAMessageWaitingOutAnOutageSaysItWillRetry() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    store.automaticRetryDelay = { _ in .seconds(600) }
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["offline": .bool(true)]))
    try store.stage(bytes(6_000), name: "outage-label.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    write("outage label", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(parked.retriesAutomatically, true)
    try await wait(10, "the upload to be waiting for its next try") {
      if case .retrying = store.uploadState(file) { return true }
      return store.uploadState(file) == .waiting
    }
    XCTAssertEqual(
      PendingSendLabel.text(parked, unconfirmed: false, uploadFraction: store.uploadFraction(parked)),
      "Not delivered · will retry")
    try await control(.object(["offline": .bool(false)]))
    store.networkChanged(reachable: true)
    try await wait(15, "the message to go out once the server is back") { store.state.outbox.isEmpty }
    XCTAssertEqual(sentAttachments(store, channel, "outage label").count, 1)
  }

  func testAReturningConnectionSendsWaitingMessagesAtOnce() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    // Far longer than the test: only the connection's return can send it.
    store.automaticRetryDelay = { _ in .seconds(600) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(6_000), name: "offline.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(5, "the file to upload") { store.uploadState(file) == .done }
    try await control(.object(["offline": .bool(true)]))
    write("back online", store, channel)
    await store.enqueue(channel)
    let parked = try XCTUnwrap(store.state.outbox.first)
    XCTAssertEqual(parked.retriesAutomatically, true)
    try await Task.sleep(for: .seconds(1))
    XCTAssertEqual(store.state.outbox.count, 1)
    try await control(.object(["offline": .bool(false)]))
    store.networkChanged(reachable: true)
    try await wait(8, "the message to go out when the connection returns") { store.state.outbox.isEmpty }
    XCTAssertEqual(sentAttachments(store, channel, "back online").count, 1)
  }

  func testTheConnectionBannersRetrySendsWaitingMessages() async throws {
    let store = try await store()
    store.sendStallTimeout = .seconds(1)
    store.automaticRetryDelay = { _ in .seconds(600) }
    let channel = try XCTUnwrap(store.channels.first)
    try store.stage(bytes(6_000), name: "banner.bin", mime: "application/octet-stream", channel: channel.id)
    try await control(.object(["offline": .bool(true)]))
    write("banner retry", store, channel)
    await store.enqueue(channel)
    XCTAssertEqual(store.state.outbox.first?.retriesAutomatically, true)
    try await control(.object(["offline": .bool(false)]))
    // What the sync loop records during an outage; the banner's Retry then finds the server.
    store.online = false
    store.retryConnection()
    try await wait(15, "the message to go out after the connection check") { store.state.outbox.isEmpty }
    XCTAssertEqual(sentAttachments(store, channel, "banner retry").count, 1)
  }

  func testAutomaticRetrySurvivesARelaunch() async throws {
    let first = try await store()
    first.sendStallTimeout = .seconds(1)
    first.automaticRetryDelay = { _ in .seconds(600) }
    let channel = try XCTUnwrap(first.channels.first)
    try first.stage(bytes(9_000), name: "kept.bin", mime: "application/octet-stream", channel: channel.id)
    try await control(.object(["offline": .bool(true)]))
    write("after restart", first, channel)
    await first.enqueue(channel)
    let parked = try XCTUnwrap(first.state.outbox.first)
    XCTAssertEqual(parked.retriesAutomatically, true)
    first.flushPersistence()
    let disk = try DiskStore(directory: root, scope: scope)
    let saved = try disk.load()
    let staged = try XCTUnwrap(parked.stagedFiles?.first)
    let kept = try Data(contentsOf: disk.fileURL(staged))
    first.beginReauthentication()
    UserDefaults.standard.removeObject(forKey: LocalDataReset.pendingKey)
    try SecureSession.save(session)
    let again = try DiskStore(directory: root, scope: scope)
    try again.save(saved)
    try FileManager.default.createDirectory(at: again.attachmentDirectory, withIntermediateDirectories: true)
    try kept.write(to: again.fileURL(staged))
    try await control(.object(["offline": .bool(false)]))

    let restored = AppStore()
    stores.append(restored)
    restored.launchComplete = true
    await restored.start()
    XCTAssertEqual(restored.state.outbox.map(\.id), [parked.id])
    try await wait(20, "the saved message to go out after the relaunch") { restored.state.outbox.isEmpty }
    let state = try await fixtureState()
    let delivered = state["messages"].array.filter { $0["clientId"].string == parked.id }
    XCTAssertEqual(delivered.count, 1)
    XCTAssertEqual(delivered.first?["metadata"]["attachments"].array.count, 1)
  }

  // MARK: Uploading while the app is away

  func testLeavingTheAppHandsTheUploadToTheSystem() async throws {
    let size = 1_200_000
    try await proxyControl(["bytesPerSecond": .number(Double(160 * 1024))])
    let store = try await store(through: proxy)
    store.backgroundUploadsEnabled = true
    let channel = try XCTUnwrap(store.channels.first)
    let content = bytes(size, seed: 31)
    try store.stage(content, name: "away.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(20, "a fifth of the file to upload") { (store.uploadState(file)?.fraction ?? 0) >= 0.2 }
    write("sent then left", store, channel)
    let sending = Task { await store.enqueue(channel) }
    try await Task.sleep(for: .milliseconds(300))
    let before = try await requests().count
    store.enterBackground()
    XCTAssertTrue(store.uploadIsWithSystem(file))
    await sending.value
    XCTAssertTrue(store.state.outbox.isEmpty, "The message goes out when the system finishes the file")
    let path = "/api/v0/asset-uploads/" + file.id
    let log = Array(try await requests().dropFirst(before))
    let offsets = log.filter { $0["method"].string == "POST" && $0["path"].string == path }
      .map { offset(of: $0["query"].string) }
    XCTAssertEqual(offsets.count, 1, "The system sends the rest as one request")
    XCTAssertGreaterThan(offsets.first ?? 0, 0, "It starts from what the server already had")
    let asset = try XCTUnwrap(sentAttachments(store, channel, "sent then left").first)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content)
    let leftovers = try FileManager.default.contentsOfDirectory(
      at: DiskStore(directory: root, scope: proxyScope).attachmentDirectory, includingPropertiesForKeys: nil
    ).filter { $0.pathExtension == "rest" }
    XCTAssertTrue(leftovers.isEmpty, "The copied remainder is removed when the task ends")
  }

  func testAnUploadTheSystemCouldNotFinishIsContinuedInTheApp() async throws {
    let size = 900_000
    try await proxyControl(["bytesPerSecond": .number(Double(256 * 1024))])
    let store = try await store(through: proxy)
    store.backgroundUploadsEnabled = true
    let channel = try XCTUnwrap(store.channels.first)
    let content = bytes(size, seed: 37)
    try store.stage(content, name: "handback.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await wait(20, "the upload to start") { (store.uploadState(file)?.fraction ?? 0) >= 0.1 }
    // The server refuses the system's request once; the app takes the file back and finishes it.
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(503), "count": .number(1)])
    ])]))
    store.enterBackground()
    XCTAssertTrue(store.uploadIsWithSystem(file))
    try await wait(40, "the upload to finish") { store.uploadState(file) == .done }
    XCTAssertFalse(store.uploadIsWithSystem(file))
    write("handed back", store, channel)
    await store.enqueue(channel)
    XCTAssertTrue(store.state.outbox.isEmpty)
    let asset = try XCTUnwrap(sentAttachments(store, channel, "handed back").first)
    let saved = try await storedBytes(asset)
    XCTAssertEqual(saved, content)
  }

  func testAFileAttachedDuringAnOutageStillUploadsAfterLeaving() async throws {
    let store = try await store()
    store.backgroundUploadsEnabled = true
    let channel = try XCTUnwrap(store.channels.first)
    try await control(.object(["offline": .bool(true)]))
    let content = bytes(70_000, seed: 41)
    try store.stage(content, name: "offline-away.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(store.draft(channel.id).stagedFiles?.first)
    try await Task.sleep(for: .seconds(2))
    store.enterBackground()
    XCTAssertTrue(store.uploadIsWithSystem(file))
    try await Task.sleep(for: .seconds(1))
    try await control(.object(["offline": .bool(false)]))
    try await wait(60, "the upload to finish after the server returns") { store.uploadState(file) == .done }
    let stored = try await receipts()
    XCTAssertEqual(stored.count, 1)
  }

  /// iOS launches the app with no window when uploads it ran have finished. The message whose
  /// file that was goes out then, not whenever the app is next opened.
  func testAFinishedUploadSendsItsMessageWhenTheAppIsLaunchedWithNoWindow() async throws {
    let first = try await store(through: proxy)
    first.sendStallTimeout = .seconds(1)
    first.uploadStallTimeout = .seconds(1)
    let channel = try XCTUnwrap(first.channels.first)
    // A message whose file never reached the server before the app was closed.
    try await control(.object(["offline": .bool(true)]))
    let content = bytes(60_000, seed: 43)
    try first.stage(content, name: "windowless.bin", mime: "application/octet-stream", channel: channel.id)
    let file = try XCTUnwrap(first.draft(channel.id).stagedFiles?.first)
    write("sent with no window", first, channel)
    await first.enqueue(channel)
    let parked = try XCTUnwrap(first.state.outbox.first)
    XCTAssertEqual(parked.retriesAutomatically, true)
    // What a terminated app leaves: its saved state and the staged file.
    first.flushPersistence()
    let disk = try DiskStore(directory: root, scope: proxyScope)
    let saved = try disk.load()
    let kept = try Data(contentsOf: disk.fileURL(file))
    first.beginReauthentication()
    UserDefaults.standard.removeObject(forKey: LocalDataReset.pendingKey)
    try SecureSession.save(proxySession)
    let again = try DiskStore(directory: root, scope: proxyScope)
    try again.save(saved)
    try FileManager.default.createDirectory(at: again.attachmentDirectory, withIntermediateDirectories: true)
    try kept.write(to: again.fileURL(file))
    BackgroundUploads.shared.detach()
    defer { BackgroundUploads.shared.wake = nil }

    // The system carries on with the upload while no app is running, and finishes it.
    try await control(.object(["offline": .bool(false)]))
    let source = UploadSource(file: file, url: try again.fileURL(file))
    BackgroundUploads.shared.start(
      try API(server: proxy).uploadRequest(source, offset: 0, sha256: nil), body: source.url,
      ticket: BackgroundUploads.Ticket(
        fileID: file.id, scope: proxyScope, offset: 0, attempt: UUID().uuidString))
    try await wait(30, "the system to finish the upload") { try await self.receipts().count == 1 }
    try await Task.sleep(for: .milliseconds(300))
    let posted = try await messagePosts()
    XCTAssertTrue(posted.isEmpty, "Nobody is there to send the message yet")

    // iOS launches the app for it. No window comes, so nothing calls start().
    let restored = AppStore()
    stores.append(restored)
    restored.backgroundUploadsEnabled = true
    // Only the finished upload may send the message here, not a timer.
    restored.automaticRetryDelay = { _ in .seconds(600) }
    BackgroundUploads.shared.wake = { restored.restoreForFinishedUploads() }
    var handlerCalls = 0
    BackgroundUploads.shared.handleEvents(identifier: BackgroundUploads.identifier) { handlerCalls += 1 }
    XCTAssertEqual(restored.phase, .ready, "The saved account is restored with no window")
    try await wait(30, "the message to go out with no window") { restored.state.outbox.isEmpty }
    BackgroundUploads.shared.urlSessionDidFinishEvents(forBackgroundURLSession: .shared)
    try await wait(10, "iOS to be told the app is done") { handlerCalls == 1 }
    var state = try await fixtureState()
    var arrived = state["messages"].array.filter { $0["clientId"].string == parked.id }
    XCTAssertEqual(arrived.count, 1)
    let attachment = try XCTUnwrap(arrived.first?["metadata"]["attachments"].array.first)
    let stored = try await API(server: server).raw("/api/v0/assets/" + attachment["assetId"].string).0
    XCTAssertEqual(stored, content)
    let uploads = try await receipts()
    XCTAssertEqual(uploads.count, 1, "The file the system uploaded is not uploaded again")

    // The app is opened later: the account restored above is the one that carries on.
    restored.launchComplete = true
    await restored.start()
    XCTAssertEqual(restored.phase, .ready)
    XCTAssertTrue(restored.state.outbox.isEmpty)
    XCTAssertEqual(restored.messages(channel.id).filter { $0.content == "sent with no window" }.count, 1)
    state = try await fixtureState()
    arrived = state["messages"].array.filter { $0["clientId"].string == parked.id }
    XCTAssertEqual(arrived.count, 1, "Opening the app does not send it again")
  }
}
