import UIKit
import XCTest

@MainActor
final class NativeSmokeTests: XCTestCase {
  let fixture = QAFixture(
    base: ProcessInfo.processInfo.environment["NATIVE_SMOKE_SERVER"] ?? "http://127.0.0.1:19997")
  func launch(opening channel: String? = nil, appearance: String = "light") async throws -> XCUIApplication {
    continueAfterFailure = false
    try await fixture.post("/__qa/reset")
    let app = XCUIApplication()
    app.launchArguments = [
      "--ui-testing", "--server", fixture.base, "--appearance", appearance,
    ]
    if let channel { app.launchArguments += ["--open-channel", channel] }
    app.launch()
    if channel == nil {
      XCTAssertTrue(app.buttons["channel-channel-research"].waitForExistence(timeout: 15))
    } else {
      XCTAssertTrue(input(app).waitForExistence(timeout: 15))
    }
    return app
  }
  func capture(_ name: String, _ app: XCUIApplication) {
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = name
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }
  func input(_ app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: "message-input").firstMatch
  }
  func testAcknowledgementDoesNotSnapConsecutiveSendsToBottom() async throws {
    continueAfterFailure = false
    try await fixture.post("/__qa/reset")
    let app = XCUIApplication()
    app.launchArguments = ["--ui-testing", "--server", fixture.base,
      "--open-channel", "channel-research", "--trace-scroll-frames", "--ui-testing-scroll-geometry"]
    app.launch()
    let field = input(app)
    XCTAssertTrue(field.waitForExistence(timeout: 15))
    field.tap()
    let history = app.tables["chat-history"]
    func geometry() throws -> [String: Any] {
      let value = try XCTUnwrap(history.value as? String)
      return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any])
    }
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
    let screen = app.frame
    let send = app.buttons["send-button"]
    for text in ["First message", "Second message"] {
      field.typeText(text)
      // XCTest can briefly report both the keyboard and composer below their
      // final positions after typing. Require both to be on screen together.
      func readyToTap() -> Bool {
        guard keyboard.exists, send.exists else { return false }
        let keys = keyboard.frame
        return keys.midY < screen.maxY && send.frame.maxY <= keys.minY + 1 && send.isHittable
      }
      let readyBy = ContinuousClock.now + .seconds(8)
      while !readyToTap() && ContinuousClock.now < readyBy {
        try await Task.sleep(for: .milliseconds(100))
      }
      XCTAssertTrue(readyToTap())
      XCTAssertEqual(field.value as? String, text)
      let before = try geometry()
      let start = try XCTUnwrap(before["offset"] as? Double)
      send.tap()
      XCTAssertTrue(send.waitForNonExistence(timeout: 8))
      // The composer clears before the list finishes following the new row.
      var after = try geometry()
      let deadline = ContinuousClock.now + .seconds(5)
      while after["moving"] as? Bool == true && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(50))
        after = try geometry()
      }
      if text == "First message" { continue }
      let end = try XCTUnwrap(after["offset"] as? Double)
      XCTAssertGreaterThan(end - start, 20)
      let previous = try XCTUnwrap((before["motion"] as? [[String: Any]])?.last?["t"] as? Double)
      let frames = try XCTUnwrap(after["motion"] as? [[String: Any]])
      let offsets = frames.filter { ($0["t"] as? Double ?? 0) > previous }.compactMap { $0["off"] as? Double }
      // Allow different refresh rates. A single jump followed by a stationary
      // display link has no intermediate positions in the middle of the move.
      let middle = offsets.filter { $0 > start + 4 && $0 < end - 4 }
      XCTAssertGreaterThanOrEqual(middle.count, 3, "Offsets: \(offsets)")
    }
  }

  func testPDFPinchZoomsInAndOut() async throws {
    continueAfterFailure = false
    try await fixture.post("/__qa/scene", ["scene": "bot-reply"])
    let bounds = CGRect(x: 0, y: 0, width: 612, height: 792)
    let pdf = UIGraphicsPDFRenderer(bounds: bounds).pdfData { renderer in
      renderer.beginPage()
      UIColor.red.setFill()
      renderer.cgContext.fill(CGRect(x: 252, y: 0, width: 108, height: bounds.height))
    }
    var upload = URLRequest(url: URL(string: fixture.base + "/api/v0/assets")!)
    upload.httpMethod = "POST"
    upload.setValue("application/pdf", forHTTPHeaderField: "Content-Type")
    upload.setValue("Pinch.pdf", forHTTPHeaderField: "X-File-Name")
    let (data, _) = try await URLSession.shared.upload(for: upload, from: pdf)
    let asset = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let id = try XCTUnwrap(asset["assetId"] as? String)
    try await fixture.post("/__qa/update-message", ["id": "content-fixture",
      "metadata": ["attachments": [asset]]])

    let app = XCUIApplication()
    app.launchArguments = ["--ui-testing", "--server", fixture.base, "--open-channel", "channel-research"]
    let attachment = app.buttons["attachment-" + id]
    app.launch()
    XCTAssertTrue(attachment.waitForExistence(timeout: 15))
    attachment.tap()
    let preview = app.descendants(matching: .any).matching(identifier: "file-preview-pdf").firstMatch
    XCTAssertTrue(preview.waitForExistence(timeout: 12))
    waitForArrival(preview)

    // Measure the stripe on the rendered page so the assertions cover what the reader sees.
    func stripeWidth() throws -> Int {
      let image = try XCTUnwrap(app.screenshot().image.cgImage)
      var pixels = [UInt8](repeating: 0, count: 120 * 4)
      return try pixels.withUnsafeMutableBytes { buffer in
        let context = try XCTUnwrap(CGContext(data: buffer.baseAddress, width: 120, height: 1,
          bitsPerComponent: 8, bytesPerRow: 120 * 4, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let scanline = try XCTUnwrap(image.cropping(to: CGRect(x: 0, y: image.height / 2,
          width: image.width, height: 1)))
        context.draw(scanline, in: CGRect(x: 0, y: 0, width: 120, height: 1))
        return stride(from: 0, to: buffer.count, by: 4).filter {
          buffer[$0] > 200 && buffer[$0 + 1] < 70 && buffer[$0 + 2] < 70
        }.count
      }
    }
    let fitted = try stripeWidth()
    XCTAssertGreaterThan(fitted, 0)
    preview.pinch(withScale: 2, velocity: 1)
    let enlarged = try stripeWidth()
    XCTAssertGreaterThan(enlarged, fitted)
    preview.pinch(withScale: 0.5, velocity: -1)
    XCTAssertLessThan(try stripeWidth(), enlarged)
  }

  func testChatKeyboardSendAndLostAcknowledgment() async throws {
    let app = try await launch()
    capture("native-home-light", app)
    app.buttons["channel-channel-research"].tap()
    XCTAssertTrue(input(app).waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["conversation-details"].exists)
    capture("native-chat-light", app)
    input(app).tap()
    input(app).typeText("Native keyboard parity")
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    XCTAssertLessThanOrEqual(input(app).frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
    capture("native-keyboard-short", app)
    input(app).typeText(
      "\nSecond line\nThird line\nFourth line\nFifth line\nSixth line\nSeventh line")
    XCTAssertLessThanOrEqual(
      app.buttons["send-button"].frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
    capture("native-keyboard-multiline", app)
    try await fixture.post("/__qa/control", ["dropNextSend": true])
    app.buttons["send-button"].tap()
    let empty = NSPredicate(format: "value == %@ OR value == %@", "", "Ask Research")
    let emptied = expectation(for: empty, evaluatedWith: input(app))
    await fulfillment(of: [emptied], timeout: 10)
    let messages = try await fixture.state()["messages"] as? [[String: Any]] ?? []
    XCTAssertEqual(
      messages.filter { ($0["content"] as? String)?.hasPrefix("Native keyboard parity") == true }
        .count, 1)
    capture("native-message-accepted", app)
  }
  func testRoutineAuthoringDraftsEditableChatText() async throws {
    let app = try await launch(opening: "channel-research")
    let details = app.buttons["conversation-details"]
    waitForArrival(details)
    details.tap()
    XCTAssertTrue(app.buttons["profile-back"].waitForExistence(timeout: 10))
    let create = app.buttons["routine-create-in-chat"]
    for _ in 0..<4 where !create.isHittable { app.swipeUp() }
    waitForArrival(create)
    capture("native-routines-profile", app)
    create.tap()

    let question = "What's a routine and how do I set one up?"
    let draftOpened = expectation(
      for: NSPredicate(format: "value == %@", question), evaluatedWith: input(app))
    await fulfillment(of: [draftOpened], timeout: 10)
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["send-button"].isEnabled)
    let keyboardIntroduction = app.buttons["Continue"].firstMatch
    if keyboardIntroduction.exists, keyboardIntroduction.isHittable { keyboardIntroduction.tap() }
    let keyboardDeadline = ContinuousClock.now + .seconds(8)
    while ContinuousClock.now < keyboardDeadline {
      if keyboard.exists && input(app).frame.maxY <= keyboard.frame.minY + 1 { break }
      try await Task.sleep(for: .milliseconds(150))
    }
    capture("native-routine-create-draft", app)
    XCTAssertTrue(keyboard.exists)
    XCTAssertLessThanOrEqual(input(app).frame.maxY, keyboard.frame.minY + 1)

    waitForArrival(details)
    details.tap()
    XCTAssertTrue(app.buttons["profile-back"].waitForExistence(timeout: 10))
    let webhook = app.buttons["routine-open-routine-webhook-fixture"]
    for _ in 0..<4 where !webhook.isHittable { app.swipeUp() }
    waitForArrival(webhook)
    webhook.tap()
    let copyWebhook = app.buttons["routine-copy-webhook-url"]
    for _ in 0..<4 where !copyWebhook.isHittable { app.swipeUp() }
    waitForArrival(copyWebhook)
    XCTAssertTrue(app.staticTexts["Waiting for first delivery"].exists)
    copyWebhook.tap()
    let copiedWebhook = expectation(
      for: NSPredicate(format: "label == %@", "Webhook URL copied"), evaluatedWith: copyWebhook)
    await fulfillment(of: [copiedWebhook], timeout: 5)
    capture("native-routine-webhook", app)
    app.buttons["routine-detail-done"].tap()
    let savedRoutine = app.buttons["routine-open-routine-fixture"]
    for _ in 0..<4 where !savedRoutine.isHittable { app.swipeUp() }
    waitForArrival(savedRoutine)
    savedRoutine.tap()
    let edit = app.buttons["routine-edit-in-chat"]
    waitForArrival(edit)
    capture("native-routine-details", app)
    edit.tap()

    let editedDraft = expectation(for: NSPredicate(
      format: "value CONTAINS %@ AND value CONTAINS %@", question, "Vendor replies"
    ), evaluatedWith: input(app))
    await fulfillment(of: [editedDraft], timeout: 10)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    let requests = try await fixture.state()["requests"] as? [[String: Any]] ?? []
    XCTAssertFalse(requests.contains { request in
      let method = request["method"] as? String
      let path = request["path"] as? String ?? ""
      return (method == "PATCH" || method == "POST") && (path.contains("/routines") || path.hasSuffix("/messages"))
    })
  }

  func testIMessageRoutineListAndDetails() async throws {
    try await verifyIMessageRoutineListAndDetails(appearance: "light")
  }

  func testIMessageRoutineListAndDetailsInDarkMode() async throws {
    try await verifyIMessageRoutineListAndDetails(appearance: "dark")
  }

  private func verifyIMessageRoutineListAndDetails(appearance: String) async throws {
    let app = try await launch(opening: "channel-research", appearance: appearance)
    let details = app.buttons["conversation-details"]
    waitForArrival(details)
    details.tap()
    let profileRow = app.buttons["routine-open-routine-imessage-fixture"]
    for _ in 0..<5 where !profileRow.isHittable { app.swipeUp() }
    waitForArrival(profileRow)
    XCTAssertTrue(profileRow.label.contains("Incoming iMessage"))
    XCTAssertFalse(profileRow.label.contains("chat444"))
    capture("imessage-profile", app)
    let all = app.descendants(matching: .any).matching(identifier: "routine-see-all").firstMatch
    for _ in 0..<3 where !all.isHittable { app.swipeDown() }
    waitForArrival(all)
    all.tap()
    let listRow = app.buttons["routine-open-routine-imessage-fixture"]
    waitForArrival(listRow)
    capture("imessage-list", app)
    listRow.tap()
    XCTAssertTrue(app.staticTexts["Incoming iMessage"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Kitchen Mac")).firstMatch.exists)
    XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "dinner plans")).firstMatch.exists)
    capture("imessage-details", app)
  }

  func testWebhookDeliveryExplainsRejectionAndRecovers() async throws {
    let app = try await launch(opening: "channel-research")
    let details = app.buttons["conversation-details"]
    waitForArrival(details)
    details.tap()
    XCTAssertTrue(app.buttons["profile-back"].waitForExistence(timeout: 10))
    let webhook = app.buttons["routine-open-routine-webhook-fixture"]
    for _ in 0..<4 where !webhook.isHittable { app.swipeUp() }
    waitForArrival(webhook)
    webhook.tap()
    let copy = app.buttons["routine-copy-webhook-url"]
    waitForArrival(copy)
    XCTAssertTrue(app.staticTexts["Waiting for first delivery"].exists)
    XCTAssertTrue(app.staticTexts["Send a POST from your sending app to verify delivery."].exists)

    let path = "GET /api/v0/routines/routine-webhook-fixture/webhook"
    func respond(_ delivery: [String: Any], history: [[String: Any]]) async throws {
      try await fixture.post("/__qa/control", ["failures": [
        path: ["status": 200, "count": 20, "body": [
          "url": "https://hooks.example.test/api/v0/automation-hooks/fixture-private-url",
          "mode": "url", "signingKey": NSNull(), "lastDelivery": delivery, "recentDeliveries": history,
          "filterDescriptions": ["\"status\" equals \"failed\""],
        ]],
      ]])
    }
    let rejected: [String: Any] = [
      "id": "receipt-rejected", "status": "failed", "failure": "invalid_json",
      "runStatus": NSNull(), "at": "2026-12-09T13:00:03Z"]
    try await respond(rejected, history: [rejected])
    XCTAssertTrue(app.staticTexts["Last delivery · Invalid JSON"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Run only when"].exists)
    XCTAssertTrue(app.staticTexts["\"status\" equals \"failed\""].exists)
    XCTAssertTrue(app.staticTexts["Send a valid JSON body or leave it empty."].exists)
    capture("native-webhook-delivery-rejected", app)

    let recovered: [String: Any] = [
      "id": "receipt-recovered", "status": "queued", "runStatus": "completed", "at": "2026-12-09T13:00:04Z"]
    try await respond(recovered, history: [recovered, rejected])
    XCTAssertTrue(app.staticTexts["Last delivery · Completed"].waitForExistence(timeout: 10))
    let history = app.staticTexts["Delivery history"].firstMatch
    for _ in 0..<4 where !history.isHittable { app.swipeUp() }
    waitForArrival(history)
    history.tap()
    XCTAssertTrue(app.staticTexts["Invalid JSON"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Send a valid JSON body or leave it empty."].exists)
  }

  /// MapKit builds a pin's view outside the message row while the map grows to full
  /// screen; a pin with a photo once crashed there for want of the app's store.
  func testFullScreenMapWithPlacePhotosStaysOpen() async throws {
    continueAfterFailure = false
    try await fixture.post("/__qa/scene", ["scene": "bot-reply"])
    let places: [[String: Any]] = [("qa-photo-a", 40.7420, -74.0103), ("qa-photo-b", 40.7480, -74.0048), ("qa-photo-c", 40.7538, -74.0022)]
      .map { ["id": $0.0, "name": "Photo stop " + $0.0.suffix(1).uppercased(), "latitude": $0.1, "longitude": $0.2,
              "imageUrl": "https://example.invalid/" + $0.0 + ".jpg"] }
    let presentation: [String: Any] = ["version": 1, "places": places,
      "blocks": [["type": "place_map", "placeIds": places.map { $0["id"]! }]]]
    try await fixture.post("/__qa/update-message", ["id": "content-fixture", "content": "", "metadata": ["type": "presentation", "presentation": presentation]])
    let app = XCUIApplication()
    app.launchArguments = ["--ui-testing", "--server", fixture.base, "--open-channel", "channel-research"]
    app.launch()
    let expand = app.buttons["expand-place-map"]
    XCTAssertTrue(expand.waitForExistence(timeout: 15))
    for _ in 0..<3 {
      expand.tap()
      XCTAssertTrue(app.buttons["close-place-map"].waitForExistence(timeout: 8), "The map opens full screen")
      XCTAssertEqual(app.state, .runningForeground)
      // The chat's own map is still underneath, so the pin exists twice: tap the one on top.
      let pin = app.buttons.matching(identifier: "place-pin-qa-photo-b").allElementsBoundByIndex.first { $0.isHittable }
      XCTAssertNotNil(pin, "The full-screen map shows the pin")
      pin?.tap()
      XCTAssertTrue(app.buttons["close-place-details"].waitForExistence(timeout: 5))
      app.buttons["close-place-details"].tap()
      app.buttons["close-place-map"].tap()
      XCTAssertTrue(expand.waitForExistence(timeout: 8))
    }
    XCTAssertEqual(app.state, .runningForeground)
    app.terminate()
  }
  /// Photos show the server's downscaled preview, or their original when the server has none.
  func testPhotoShowsItsPreviewOrFallsBackToItsOriginal() async throws {
    continueAfterFailure = false
    for previewFails in [false, true] {
      try await fixture.post("/__qa/scene", ["scene": "photo"])
      if previewFails {
        try await fixture.post("/__qa/control", ["failures": [
          "GET /api/v0/assets/photo-fixture/preview": ["status": 404, "count": 20],
        ]])
      }
      let app = XCUIApplication()
      app.launchArguments = ["--ui-testing", "--server", fixture.base, "--open-channel", "channel-research"]
      app.launch()
      let photo = app.buttons["attachment-photo-fixture"]
      XCTAssertTrue(photo.waitForExistence(timeout: 15))
      let loaded = expectation(for: NSPredicate(format: "value == %@", "Loaded"), evaluatedWith: photo)
      await fulfillment(of: [loaded], timeout: 20)
      let requests = try await fixture.state()["requests"] as? [[String: Any]] ?? []
      let paths = requests.compactMap { $0["path"] as? String }
      XCTAssertTrue(paths.contains("/api/v0/assets/photo-fixture/preview"))
      XCTAssertEqual(paths.contains("/api/v0/assets/photo-fixture"), previewFails,
        previewFails ? "A failed preview falls back to the original" : "A preview avoids the original")
      app.terminate()
    }
  }

  func testVisiblePhotoRetriesTransientPreviewWithoutDownloadingOriginal() async throws {
    continueAfterFailure = false
    let original = "/api/v0/assets/photo-fixture"
    let preview = original + "/preview"
    try await fixture.post("/__qa/scene", ["scene": "photo"])
    try await fixture.post("/__qa/control", ["failures": [
      "GET \(preview)": ["status": 503, "count": 1],
      "GET \(original)": ["status": 503, "count": 1],
    ]])
    let app = XCUIApplication()
    app.launchArguments = ["--ui-testing", "--server", fixture.base, "--open-channel", "channel-research"]
    app.launch()
    defer { app.terminate() }
    let photo = app.buttons["attachment-photo-fixture"]
    XCTAssertTrue(photo.waitForExistence(timeout: 15))
    let loaded = expectation(for: NSPredicate(format: "value == %@", "Loaded"), evaluatedWith: photo)
    await fulfillment(of: [loaded], timeout: 10, enforceOrder: false)
    let requests = try await fixture.state()["requests"] as? [[String: Any]] ?? []
    let paths = requests.compactMap { $0["path"] as? String }.filter { $0 == preview || $0 == original }
    XCTAssertEqual(paths, [preview, preview])
  }
}
