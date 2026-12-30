import XCTest

@testable import OpenTeamCore

final class MessagePreviewTests: XCTestCase {
  private struct Previews: Decodable {
    struct Text: Decodable {
      let content: String
      let preview: String
    }
    struct File: Decodable {
      let fileName: String
      let mimeType: String
    }
    struct Attachments: Decodable {
      let files: [File]
      let preview: String
    }
    let messages: [Text]
    let attachments: [Attachments]
  }

  /// Fixture written from packages/contracts by scripts/export-message-previews.ts.
  private func fixture() throws -> Previews {
    let url = Bundle.module.url(
      forResource: "message-previews", withExtension: "json", subdirectory: "Fixtures")!
    return try JSONDecoder().decode(Previews.self, from: Data(contentsOf: url))
  }

  private func asset(_ fileName: String, _ mimeType: String) -> Asset {
    Asset(
      assetId: String(repeating: "a", count: 64), fileName: fileName, mimeType: mimeType,
      byteSize: 42, kind: "file")
  }

  func testTextPreviewsMatchTheSharedContract() throws {
    for example in try fixture().messages {
      // Compare code units: String equality would accept a canonically equivalent result.
      XCTAssertEqual(
        Array(MessagePreview.text(example.content).utf16), Array(example.preview.utf16),
        example.content.debugDescription)
    }
  }

  func testAttachmentPreviewsMatchTheSharedContract() throws {
    for example in try fixture().attachments {
      XCTAssertEqual(
        Array(MessagePreview.attachments(example.files.map { asset($0.fileName, $0.mimeType) }).utf16),
        Array(example.preview.utf16))
    }
  }

  func testLatestMessagePreviewDescribesAttachmentsOnlyWithoutText() throws {
    var message = try Fixture.message()
    let image: JSON = .object([
      "assetId": .string(String(repeating: "a", count: 64)), "fileName": .string("chart.png"),
      "mimeType": .string("image/png"), "kind": .string("image"), "byteSize": .number(42),
    ])
    message.metadata = .object(["attachment": image, "type": .string("attachment")])
    message.content = "chart.png"
    XCTAssertEqual(message.previewText, "Sent 1 image")
    message.metadata = .object(["attachments": .array([image]), "type": .string("text")])
    message.content = ""
    XCTAssertEqual(message.previewText, "Sent 1 image")
    message.content = "Here is the **chart** you asked for."
    XCTAssertEqual(message.previewText, "Here is the chart you asked for.")
    XCTAssertFalse(message.isAttachmentOnly)
    message.content = "chart.png"
    message.metadata = .object(["attachment": image, "type": .string("attachment")])
    XCTAssertTrue(message.isAttachmentOnly)
  }

  func testCardsHideOnlyTextTheyRepeat() throws {
    var message = try Fixture.message()
    func repeats(_ content: String, _ metadata: String) throws -> Bool {
      message.content = content
      message.metadata = try JSONDecoder().decode(JSON.self, from: Data(metadata.utf8))
      return message.cardRepeatsContent
    }
    XCTAssertTrue(try repeats("Pick one ", #"{"type":"widget","widget":{"prompt":"Pick one"}}"#))
    XCTAssertFalse(try repeats("Two came back.", #"{"type":"widget","widget":{"prompt":"Pick one"}}"#))
    XCTAssertTrue(try repeats("Sign in", #"{"type":"computer-handoff","computerHandoff":{"reason":"Sign in"}}"#))
    XCTAssertFalse(try repeats("Your turn.", #"{"type":"computer-handoff","computerHandoff":{"reason":"Sign in"}}"#))
    XCTAssertTrue(try repeats("Secret requested: API key", #"{"type":"secret-request","secretRequest":{"label":"API key"}}"#))
    XCTAssertTrue(try repeats("Draft", #"{"type":"external-draft"}"#))
    XCTAssertTrue(try repeats("Shared bot template", #"{"type":"bot-template"}"#))
    let template = #"{"type":"bot-template","template":{"version":2,"recipe":{"profile":{"name":"Research"}}}}"#
    XCTAssertTrue(try repeats("Shared Research · version 2", template))
    XCTAssertFalse(try repeats("Shared Research · version 1", template))
    XCTAssertFalse(try repeats("Here is mine", #"{"type":"bot-template"}"#))
    XCTAssertFalse(try repeats("Hello", #"{"type":"text"}"#))
    XCTAssertFalse(try repeats("", #"{"type":"widget","widget":{"prompt":""}}"#))
  }

  func testRoutineChangesHaveAPreview() throws {
    var message = try Fixture.message()
    message.content = ""
    message.metadata = try JSONDecoder().decode(JSON.self, from: Data(
      #"{"type":"event","event":{"type":"automation-changed","action":"created","automationId":"a","automationName":"Morning brief"}}"#.utf8))
    XCTAssertEqual(message.previewText, "New routine “Morning brief”")
  }
}
