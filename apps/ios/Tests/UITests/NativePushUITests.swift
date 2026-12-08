import XCTest

/// Optional suite: real UNUserNotificationCenter + simctl push, inert loopback server.
@MainActor final class NativePushUITests: XCTestCase {
  let base = ProcessInfo.processInfo.environment["NATIVE_PUSH_SERVER"] ?? "http://127.0.0.1:20016"
  /// The app's API traffic can go through `scripts/native-push-link.cjs` (a throttled link).
  let linkedServer = ProcessInfo.processInfo.environment["NATIVE_PUSH_APP_SERVER"]
  override func tearDown() async throws {
    if (testRun?.failureCount ?? 0) > 0, let state = try? await request("/__push/state"),
      let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) {
      let evidence = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
      evidence.name = "native-push-failure-state"
      evidence.lifetime = .keepAlways
      add(evidence)
      let actions = (state["observations"] as? [[String: Any]] ?? []).filter {
        $0["stage"] as? String != "snapshot"
      }
      print("NOTIFICATION_FAILURE_ACTIONS \(actions)")
    }
  }
  func request(_ path: String, _ body: [String: Any]? = nil, endpoint: String? = nil) async throws -> [String: Any] {
    var request = URLRequest(url: URL(string: (endpoint ?? base) + path)!)
    request.timeoutInterval = 10
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await URLSession.shared.data(for: request)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let value = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    return value
  }
  func launch(coldSession: Bool = false) async throws -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.terminate()
    _ = try await request("/__push/reset", [:])
    app.launchArguments = [
      "--ui-testing", "--server", linkedServer ?? base, "--appearance", "dark", "--qa-native-push",
      "--qa-push-reset", "--qa-push-token", String(repeating: "ab", count: 32),
    ]
    if coldSession { app.launchArguments.append("--qa-push-cold-launch") }
    app.launch()
    let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
    if allow.waitForExistence(timeout: 3) { allow.tap() }
    XCTAssertTrue(app.buttons["settings-button"].waitForExistence(timeout: 12))
    return app
  }
  func waitRegistered() async throws -> [String: Any] {
    for _ in 0..<40 {
      let value = try await request("/__push/state")
      if let registration = value["registration"] as? [String: Any] { return registration }
      try await Task.sleep(for: .milliseconds(250))
    }
    XCTFail("Native token was not registered")
    return [:]
  }
  private func background(_ app: XCUIApplication) throws {
    XCUIDevice.shared.press(.home)
    guard app.wait(for: .runningBackground, timeout: 4) || app.state == .runningBackgroundSuspended else {
      throw XCTSkip("This simulator keeps OpenTeam active after Home. Background lifecycle coverage requires a runtime that actually backgrounds the app.")
    }
  }
  private func openNotification(_ notification: XCUIElement, in app: XCUIApplication) {
    let body = notification.label
    // A collapsed Notification Center group expands on its first tap. Confirm
    // activation before asserting routing, resolving the alert again after
    // each group expansion instead of retaining a stale accessibility element.
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    for _ in 0..<3 {
      let alert = springboard.staticTexts[body]
      XCTAssertTrue(alert.waitForExistence(timeout: 5), springboard.debugDescription)
      alert.tap()
      if app.wait(for: .runningForeground, timeout: 4) { return }
      // Some Notification Center versions hint a swipe instead of opening on
      // tap. Exercise the notification's real Open action, never app.activate(),
      // so routing and cold-launch assertions still depend on the OS response.
      let current = springboard.staticTexts[body]
      if current.exists {
        current.swipeRight()
        if app.wait(for: .runningForeground, timeout: 2) { return }
        let open = springboard.buttons["Open"].firstMatch
        if open.waitForExistence(timeout: 2), open.isHittable {
          open.tap()
          if app.wait(for: .runningForeground, timeout: 4) { return }
        }
      }
      print("Notification Center is still visible; resolving its selected alert again")
    }
    XCTFail("Selecting the notification did not activate OpenTeam. " + springboard.debugDescription)
  }
  func observe(expected: Set<String>, badge: Int) async throws {
    for _ in 0..<50 {
      let state = try await request("/__push/state")
      if let observation = (state["observations"] as? [[String: Any]])?.last,
        Set(observation["delivered"] as? [String] ?? []) == expected,
        observation["badge"] as? Int == badge
      {
        return
      }
      try await Task.sleep(for: .milliseconds(300))
    }
    let state = try await request("/__push/state")
    let evidence = try JSONSerialization.data(
      withJSONObject: state, options: [.prettyPrinted, .sortedKeys])
    let attachment = XCTAttachment(data: evidence, uniformTypeIdentifier: "public.json")
    attachment.name = "push-delivered"
    attachment.lifetime = .keepAlways
    add(attachment)
    XCTFail(
      "Real notification center did not reach \(expected), badge \(badge). "
        + "Last observation \(String(describing: (state["observations"] as? [[String: Any]])?.last))"
    )
  }
  func testOpeningBotClearsItsNotificationsAndPreservesOtherChats() async throws {
    let (app, channel, sequence) = try await notifiedBot()
    app.buttons["channel-" + channel].tap()
    XCTAssertTrue(app.buttons["conversation-details"].waitForExistence(timeout: 10))
    try await observe(expected: ["other-chat"], badge: 1)
    let receipts = try await request("/__push/state")["receipts"] as? [[String: Any]] ?? []
    XCTAssertTrue(receipts.contains {
      $0["path"] as? String == "/api/v0/channels/" + channel + "/read"
        && $0["throughSequence"] as? String == sequence
        && $0["throughNotificationSequence"] as? String == "123"
    })
  }
  private func notifiedBot() async throws -> (XCUIApplication, String, String) {
    let app = try await launch()
    _ = try await waitRegistered()
    let bootstrap = try await request("/api/v0/client-bootstrap")
    let channels = try XCTUnwrap(bootstrap["channels"] as? [[String: Any]])
    let bot = try XCTUnwrap(channels.first { $0["kind"] as? String == "bot_dm" })
    let channel = try XCTUnwrap(bot["id"] as? String)
    let other = try XCTUnwrap(channels.first { $0["id"] as? String != channel }?["id"] as? String)
    let messages = try XCTUnwrap(bootstrap["latestMessages"] as? [[String: Any]])
    let message = try XCTUnwrap(messages.last { $0["channelId"] as? String == channel })
    let sequence = try XCTUnwrap(message["sequence"] as? String)
    let otherSequence = try XCTUnwrap(messages.last { $0["channelId"] as? String == other }?["sequence"] as? String)
    XCUIDevice.shared.press(.home)
    for (id, kind, target, messageSequence, activity) in [
      ("bot-message", "message", channel, sequence, "100"),
      ("bot-reaction", "reaction", channel, sequence, "102"),
      ("other-chat", "message", other, otherSequence, "200"),
    ] {
      _ = try await request("/__push/deliver", [
        "qaID": id, "kind": kind, "channelId": target,
        "messageSequence": messageSequence, "notificationSequence": activity,
      ])
    }
    app.activate()
    try await observe(expected: ["bot-message", "bot-reaction", "other-chat"], badge: 3)
    let conversation = app.buttons["channel-" + channel]
    XCTAssertTrue(conversation.waitForExistence(timeout: 10))
    return (app, channel, sequence)
  }
  func testNotificationTapColdLaunchesTheCorrectConversation() async throws {
    let app = try await launch(coldSession: true)
    _ = try await waitRegistered()
    let bootstrap = try await request("/api/v0/client-bootstrap")
    let channels = try XCTUnwrap(bootstrap["channels"] as? [[String: Any]])
    let channel = try XCTUnwrap(channels.first?["id"] as? String)
    try background(app)
    let created = try await request("/api/v0/channels/" + channel + "/messages", [
      "clientId": UUID().uuidString, "content": "Cold-launched notification reply",
    ])
    let message = try XCTUnwrap(created["message"] as? [String: Any])
    _ = try await request(
      "/__push/deliver",
      [
        "qaID": "Tap to open this conversation", "kind": "message", "channelId": channel,
        "messageSequence": try XCTUnwrap(message["sequence"] as? String), "notificationSequence": "100",
        "messageId": try XCTUnwrap(message["id"] as? String),
      ])
    app.terminate()
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.01)).press(
      forDuration: 0.1,
      thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.8)))
    let notification = springboard.staticTexts["Tap to open this conversation"]
    XCTAssertTrue(notification.waitForExistence(timeout: 8))
    let before = XCTAttachment(screenshot: springboard.screenshot())
    before.name = "native-notification-before-tap"
    before.lifetime = .keepAlways
    add(before)
    let selected = Date()
    openNotification(notification, in: app)
    XCTAssertTrue(app.buttons["conversation-details"].waitForExistence(timeout: 12))
    let target = app.tables["chat-history"].staticTexts["Cold-launched notification reply"]
    XCTAssertTrue(target.waitForExistence(timeout: 12))
    XCTAssertTrue(target.isHittable)
    print("NOTIFICATION_MESSAGE_VISIBLE cold-launch \(Date().timeIntervalSince(selected))")
    // Chat chrome appears before the transcript finishes positioning and marks itself read.
    var marked = false
    for _ in 0..<40 where !marked {
      let receipts = try await request("/__push/state")["receipts"] as? [[String: Any]] ?? []
      marked = receipts.contains {
        $0["path"] as? String == "/api/v0/channels/" + channel + "/read"
          && $0["throughNotificationSequence"] as? String == "123"
      }
      if !marked { try await Task.sleep(for: .milliseconds(100)) }
    }
    XCTAssertTrue(marked, "Opening the chat must acknowledge its notifications")
    let after = XCTAttachment(screenshot: app.screenshot())
    after.name = "native-notification-opened-chat"
    after.lifetime = .keepAlways
    add(after)
  }
  private func selectNotification(_ body: String, in app: XCUIApplication) -> Date {
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.01)).press(
      forDuration: 0.1,
      thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.8)))
    let notification = springboard.staticTexts[body]
    XCTAssertTrue(notification.waitForExistence(timeout: 8))
    let selected = Date()
    openNotification(notification, in: app)
    return selected
  }

  private func prepareUncachedNotification(in app: XCUIApplication) async throws -> (id: String, otherChannel: String, title: String) {
    _ = try await waitRegistered()
    let bootstrap = try await request("/api/v0/client-bootstrap")
    let channels = try XCTUnwrap(bootstrap["channels"] as? [[String: Any]])
    let destination = try XCTUnwrap(channels[0]["id"] as? String)
    let title = try XCTUnwrap(channels[0]["name"] as? String)
    let other = try XCTUnwrap(channels[1]["id"] as? String)
    app.buttons["channel-" + other].tap()
    XCTAssertTrue(app.tables["chat-history"].waitForExistence(timeout: 8))
    try background(app)
    let sent = try await request("/api/v0/channels/" + destination + "/messages", [
      "clientId": UUID().uuidString, "content": "Reply addressed by the notification",
    ])
    let message = try XCTUnwrap(sent["message"] as? [String: Any])
    let id = try XCTUnwrap(message["id"] as? String)
    _ = try await request("/__qa/control", ["failures": [
      "GET /api/v0/channel-messages/" + id + "/context": ["delayMs": 16000, "count": 1],
    ]])
    _ = try await request("/__push/deliver", [
      "qaID": "Open this reply while the network is slow", "kind": "message", "channelId": destination,
      "messageId": id, "messageSequence": try XCTUnwrap(message["sequence"] as? String),
      "notificationSequence": "500",
    ])
    _ = selectNotification("Open this reply while the network is slow", in: app)
    return (id, other, title)
  }

  private func waitForLink(_ endpoint: String, id: String, state: String) async throws {
    for _ in 0..<40 {
      let link = try await request("/__link/state", endpoint: endpoint)
      let requests = link["requests"] as? [[String: Any]] ?? []
      if requests.contains(where: {
        ($0["path"] as? String)?.contains("/channel-messages/" + id + "/context") == true
          && $0["state"] as? String == state
      }) { return }
      try await Task.sleep(for: .milliseconds(100))
    }
    XCTFail("The notification context request never reached \(state)")
  }

  func testChangingChatsCancelsTheSlowNotificationDownload() async throws {
    guard let link = linkedServer else { throw XCTSkip("Run with the native push link to observe cancellation") }
    let app = try await launch()
    let target = try await prepareUncachedNotification(in: app)
    let details = app.buttons["conversation-details"]
    XCTAssertTrue(details.waitForExistence(timeout: 3))
    XCTAssertTrue(details.label.contains(target.title), "The destination should be visible while the reply is loading")
    try await waitForLink(link, id: target.id, state: "started")
    app.chatBackButton.tap()
    app.buttons["channel-" + target.otherChannel].tap()
    try await waitForLink(link, id: target.id, state: "cancelled")
    XCTAssertFalse(app.tables["chat-history"].staticTexts["Reply addressed by the notification"].exists)
    XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "notification-opening").firstMatch.exists)
  }

  func testNotificationRetriesAfterSocketDisconnect() async throws {
    guard let link = linkedServer else { throw XCTSkip("Run with the native push link for socket faults") }
    let app = try await launch()
    let target = try await prepareUncachedNotification(in: app)
    try await waitForLink(link, id: target.id, state: "started")
    _ = try await request("/__link/control", ["offline": true], endpoint: link)
    let retry = app.alerts.buttons["Retry"]
    let offeredRetry = retry.waitForExistence(timeout: 12)
    _ = try await request("/__link/control", ["offline": false], endpoint: link)
    XCTAssertTrue(offeredRetry)
    try await waitForLink(link, id: target.id, state: "cancelled")
    retry.tap()
    let reply = app.tables["chat-history"].staticTexts["Reply addressed by the notification"]
    XCTAssertTrue(reply.waitForExistence(timeout: 10))
    XCTAssertTrue(reply.isHittable)
  }
}
