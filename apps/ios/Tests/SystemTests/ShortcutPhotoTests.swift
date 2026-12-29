import AppIntents
import ImageIO
import UniformTypeIdentifiers
import XCTest

@testable import OpenTeamNative

/// Photos sent through a Shortcut shrink like the composer's: HEIC and large photos become a
/// 2048 px JPEG, transparency stays PNG, and anything else keeps its exact bytes.
@MainActor
final class ShortcutPhotoTests: SystemIntentFixture {
  private func image(
    width: Int, height: Int, type: UTType, alpha: Bool = false, noise: Bool = true,
    orientation: Int? = nil
  ) throws -> Data {
    let context = try XCTUnwrap(CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: alpha ? CGImageAlphaInfo.premultipliedLast.rawValue : CGImageAlphaInfo.noneSkipLast.rawValue))
    if alpha { context.clear(CGRect(x: 0, y: 0, width: width, height: height)) }
    context.setFillColor(red: 0.2, green: 0.5, blue: 0.8, alpha: alpha ? 0.5 : 1)
    context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
    if noise, let pixels = context.data?.assumingMemoryBound(to: UInt32.self) {
      // Photo-like detail, so the encoder can't shrink the original to almost nothing.
      var seed: UInt32 = 12345
      for index in stride(from: 0, to: width * height, by: 3) {
        seed = seed &* 1_103_515_245 &+ 12345
        pixels[index] = alpha ? (seed | 0x8000_0000) & 0x80FF_FFFF : seed | 0xFF00_0000
      }
    }
    let cgImage = try XCTUnwrap(context.makeImage())
    let data = NSMutableData()
    let destination = try XCTUnwrap(
      CGImageDestinationCreateWithData(data as CFMutableData, type.identifier as CFString, 1, nil),
      "This simulator can't encode \(type.identifier)")
    var properties: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.95]
    if let orientation { properties[kCGImagePropertyOrientation] = orientation }
    CGImageDestinationAddImage(destination, cgImage, properties as CFDictionary)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return data as Data
  }

  private func send(_ files: [IntentFile]) async throws -> [JSON] {
    let client = try await SystemIntentClient.connect()
    let bot = try XCTUnwrap(client.bootstrap.bots.first)
    var intent = SendBotTaskIntent()
    intent.bot = TeamBotEntity(bot, scope: scope)
    intent.instructions = "Look at these"
    intent.attachments = files
    _ = try await intent.perform()
    let messages = try await fixtureState()["messages"].array
    let message = try XCTUnwrap(messages.last)
    XCTAssertEqual(message["content"].string, "Look at these")
    return message["metadata"]["attachments"].array
  }

  private func stored(_ attachment: JSON) async throws -> Data {
    try await API(server: server).raw("/api/v0/assets/" + attachment["assetId"].string).0
  }

  private func pixelSize(_ data: Data) throws -> (Int, Int) {
    let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
    let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
    return (
      try XCTUnwrap(properties[kCGImagePropertyPixelWidth] as? Int),
      try XCTUnwrap(properties[kCGImagePropertyPixelHeight] as? Int)
    )
  }

  func testAHEICPhotoFromFilesBecomesA2048PixelJPEG() async throws {
    let heic = try image(width: 4032, height: 3024, type: .heic)
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("IMG_0001.HEIC")
    try heic.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let attachments = try await send([IntentFile(fileURL: url, filename: "IMG_0001.HEIC", type: .heic)])
    let sent = try XCTUnwrap(attachments.first)
    XCTAssertEqual(sent["fileName"].string, "IMG_0001.jpg")
    XCTAssertEqual(sent["mimeType"].string, "image/jpeg")
    let bytes = try await stored(sent)
    XCTAssertEqual(bytes.prefix(3), Data([0xFF, 0xD8, 0xFF]))
    let (width, height) = try pixelSize(bytes)
    XCTAssertEqual(width, 2048)
    XCTAssertEqual(height, 1536)
  }

  func testALargeJPEGShrinksAndAPortraitPhotoKeepsItsOrientation() async throws {
    // Stored landscape with EXIF "rotate 90°": it must arrive upright, as a portrait.
    let jpeg = try image(width: 4000, height: 3000, type: .jpeg, orientation: 6)
    XCTAssertGreaterThan(jpeg.count, PhotoUpload.passthroughBytes)
    let attachments = try await send([IntentFile(data: jpeg, filename: "portrait.jpeg", type: .jpeg)])
    let sent = try XCTUnwrap(attachments.first)
    XCTAssertEqual(sent["fileName"].string, "portrait.jpg")
    let bytes = try await stored(sent)
    XCTAssertLessThan(bytes.count, jpeg.count)
    let (width, height) = try pixelSize(bytes)
    XCTAssertEqual(width, 1536)
    XCTAssertEqual(height, 2048)
  }

  func testATransparentPNGStaysPNG() async throws {
    let png = try image(width: 3000, height: 3000, type: .png, alpha: true)
    let attachments = try await send([IntentFile(data: png, filename: "sticker.png", type: .png)])
    let sent = try XCTUnwrap(attachments.first)
    XCTAssertEqual(sent["fileName"].string, "sticker.png")
    XCTAssertEqual(sent["mimeType"].string, "image/png")
    let bytes = try await stored(sent)
    let (width, height) = try pixelSize(bytes)
    XCTAssertEqual(width, 2048)
    XCTAssertEqual(height, 2048)
    let source = try XCTUnwrap(CGImageSourceCreateWithData(bytes as CFData, nil))
    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
    XCTAssertEqual(properties?[kCGImagePropertyHasAlpha] as? Bool, true)
  }

  func testSmallWebImagesGIFsAndUnreadableFilesKeepTheirExactBytes() async throws {
    let small = try image(width: 400, height: 300, type: .jpeg, noise: false)
    let gif = try image(width: 3000, height: 2000, type: .gif, noise: false)
    let corrupt = Data("not really a photo".utf8) + Data(repeating: 0xFF, count: 4096)
    let attachments = try await send([
      IntentFile(data: small, filename: "small.jpg", type: .jpeg),
      IntentFile(data: gif, filename: "loop.gif", type: .gif),
      IntentFile(data: corrupt, filename: "broken.jpg", type: .jpeg),
    ])
    XCTAssertEqual(attachments.map { $0["fileName"].string }, ["small.jpg", "loop.gif", "broken.jpg"])
    let smallBytes = try await stored(attachments[0])
    let gifBytes = try await stored(attachments[1])
    let corruptBytes = try await stored(attachments[2])
    XCTAssertEqual(smallBytes, small)
    XCTAssertEqual(gifBytes, gif)
    XCTAssertEqual(corruptBytes, corrupt)
  }

  func testAnImageWithoutATypeIsRecognisedByItsName() async throws {
    let heic = try image(width: 3000, height: 3000, type: .heic)
    let attachments = try await send([IntentFile(data: heic, filename: "scan.heic", type: nil)])
    let sent = try XCTUnwrap(attachments.first)
    XCTAssertEqual(sent["fileName"].string, "scan.jpg")
    XCTAssertEqual(sent["mimeType"].string, "image/jpeg")
  }

  func testAFailedPhotoUploadSendsNothing() async throws {
    let heic = try image(width: 3000, height: 2000, type: .heic)
    try await control(.object(["failures": .object([
      "POST /api/v0/assets": .object(["status": .number(503), "count": .number(1)])
    ])]))
    let client = try await SystemIntentClient.connect()
    let bot = try XCTUnwrap(client.bootstrap.bots.first)
    var intent = SendBotTaskIntent()
    intent.bot = TeamBotEntity(bot, scope: scope)
    intent.instructions = "Never sent without its photo"
    intent.attachments = [IntentFile(data: heic, filename: "IMG_2.HEIC", type: .heic)]
    do {
      _ = try await intent.perform()
      XCTFail("Reported success without the photo")
    } catch {}
    try await assertNoSubmission()
  }
}
