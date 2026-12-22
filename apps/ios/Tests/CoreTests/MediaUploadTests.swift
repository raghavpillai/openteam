import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest

@testable import OpenTeamCore

final class MediaUploadTests: XCTestCase {
  func testSendBudgetGrowsOneSecondPer64KiB() {
    XCTAssertEqual(AttachmentUploadBudget.overall(base: .seconds(120), uploadBytes: 0), .seconds(120))
    XCTAssertEqual(AttachmentUploadBudget.overall(base: .seconds(120), uploadBytes: 1), .seconds(121))
    XCTAssertEqual(AttachmentUploadBudget.overall(base: .seconds(120), uploadBytes: 64 * 1024), .seconds(121))
    XCTAssertEqual(
      AttachmentUploadBudget.overall(base: .seconds(120), uploadBytes: 64 * 1024 + 1), .seconds(122))
    // A 25 MB photo gets 400 s on top of the base; tests may shorten the base.
    XCTAssertEqual(
      AttachmentUploadBudget.overall(base: .seconds(120), uploadBytes: 25 * 1024 * 1024), .seconds(520))
    XCTAssertEqual(AttachmentUploadBudget.overall(base: .milliseconds(300), uploadBytes: -5), .milliseconds(300))
  }

  func testPreuploadsExpireBeforeTheServerPrunesThem() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    XCTAssertTrue(PreuploadReuse.isFresh(finishedAt: now, now: now))
    XCTAssertTrue(PreuploadReuse.isFresh(finishedAt: now.addingTimeInterval(-11 * 3600), now: now))
    XCTAssertFalse(PreuploadReuse.isFresh(finishedAt: now.addingTimeInterval(-12 * 3600), now: now))
    // A clock that moved backwards cannot vouch for the asset.
    XCTAssertFalse(PreuploadReuse.isFresh(finishedAt: now.addingTimeInterval(60), now: now))
  }

  func testProgressCountsFinishedFilesAndCapsPartialOnes() {
    let files = [
      StagedFile(id: "a", fileName: "a.jpg", mimeType: "image/jpeg", byteSize: 300),
      StagedFile(id: "b", fileName: "b.jpg", mimeType: "image/jpeg", byteSize: 100),
    ]
    let plan = UploadProgressPlan(files: files)
    XCTAssertEqual(plan.fraction(sent: [:], finished: []), 0)
    XCTAssertEqual(plan.fraction(sent: ["a": 150], finished: []), 150.0 / 400)
    XCTAssertEqual(plan.fraction(sent: ["a": 9_999], finished: []), 300.0 / 400)
    XCTAssertEqual(plan.fraction(sent: ["b": 50], finished: ["a"]), 350.0 / 400)
    XCTAssertEqual(plan.fraction(sent: [:], finished: ["a", "b"]), 1)
    XCTAssertNil(UploadProgressPlan(files: []).fraction(sent: [:], finished: []))
  }

  func testByteCounterOnlyMovesForwardUntilReset() {
    let counter = UploadByteCounter()
    counter.record(10)
    counter.record(4)
    XCTAssertEqual(counter.bytes, 10)
    counter.reset()
    XCTAssertEqual(counter.bytes, 0)
    let heard = UploadByteCounter()
    counter.observe { heard.record($0) }
    counter.record(42)
    XCTAssertEqual(heard.bytes, 42)
    counter.observe(nil)
    counter.record(50)
    XCTAssertEqual(heard.bytes, 42)
  }

  func testOfflineCaptionNamesTheComposeTime() {
    let date = ISO8601DateFormatter().date(from: "2026-12-21T15:42:00Z")!
    let text = OfflineSendCaption.text(
      composedAt: date, locale: Locale(identifier: "en_US"), timeZone: TimeZone(identifier: "UTC")!)
    // ICU puts a narrow no-break space before "PM".
    XCTAssertEqual(text.replacingOccurrences(of: "\u{202F}", with: " "), "Sent while offline · Dec 21, 3:42 PM")
  }

  func testOfflineComposeTimeSurvivesSavingAndOlderCachesDecode() throws {
    var send = PendingSend(channelId: "chat", input: SendInput(content: "Hi", clientId: "nonce"))
    let older = try JSONDecoder().decode(PendingSend.self, from: JSONEncoder().encode(send))
    XCTAssertNil(older.composedOfflineAt)
    send.composedOfflineAt = Date(timeIntervalSince1970: 1_800_000_000)
    let saved = try JSONDecoder().decode(PendingSend.self, from: JSONEncoder().encode(send))
    XCTAssertEqual(saved.composedOfflineAt, send.composedOfflineAt)
  }

  func testSendIndicatorWaitsTwoSeconds() {
    let start = Date(timeIntervalSince1970: 100)
    XCTAssertEqual(SendIndicatorTiming.revealAt(sendStartedAt: start), Date(timeIntervalSince1970: 102))
  }

  // MARK: Photos

  func testHEICBecomesJPEG() throws {
    let heic = try encode(image(width: 1200, height: 900), as: .heic)
    let prepared = PhotoUpload.prepare(heic, type: .heic)
    XCTAssertEqual(prepared.mimeType, "image/jpeg")
    XCTAssertEqual(prepared.fileExtension, "jpg")
    XCTAssertEqual(try size(prepared.data), CGSize(width: 1200, height: 900))
    XCTAssertEqual(try typeOf(prepared.data), .jpeg)
  }

  func testRenamedForItsEncoding() throws {
    let prepared = PhotoUpload.prepare(try encode(image(width: 1200, height: 900), as: .heic), type: .heic)
    XCTAssertEqual(PhotoUpload.fileName("IMG_0001.HEIC", for: prepared), "IMG_0001.jpg")
    XCTAssertEqual(PhotoUpload.fileName("Trip.v2.heic", for: prepared), "Trip.v2.jpg")
    XCTAssertEqual(PhotoUpload.fileName("", for: prepared), "Photo.jpg")
  }

  func testLargePhotoShrinksToTheLongEdgeLimit() throws {
    let jpeg = try encode(image(width: 4000, height: 3000, noise: true), as: .jpeg, quality: 1)
    XCTAssertGreaterThan(jpeg.count, PhotoUpload.passthroughBytes)
    let prepared = PhotoUpload.prepare(jpeg, type: .jpeg)
    XCTAssertEqual(prepared.mimeType, "image/jpeg")
    XCTAssertEqual(try size(prepared.data), CGSize(width: 2048, height: 1536))
    XCTAssertLessThan(prepared.data.count, jpeg.count)
  }

  func testSmallWebReadyPhotoIsSentAsIs() throws {
    let jpeg = try encode(image(width: 800, height: 600), as: .jpeg)
    let prepared = PhotoUpload.prepare(jpeg, type: .jpeg)
    XCTAssertEqual(prepared.data, jpeg)
    XCTAssertEqual(prepared.mimeType, "image/jpeg")
  }

  func testTransparentImageStaysPNG() throws {
    let png = try encode(image(width: 3000, height: 1000, transparent: true), as: .png)
    let prepared = PhotoUpload.prepare(png, type: .png)
    XCTAssertEqual(prepared.mimeType, "image/png")
    XCTAssertEqual(prepared.fileExtension, "png")
    XCTAssertEqual(try size(prepared.data), CGSize(width: 2048, height: 683))
  }

  func testGIFIsLeftAlone() throws {
    let gif = try encode(image(width: 3000, height: 3000), as: .gif)
    let prepared = PhotoUpload.prepare(gif, type: .gif)
    XCTAssertEqual(prepared.data, gif)
    XCTAssertEqual(prepared.mimeType, "image/gif")
  }

  func testOrientationIsAppliedAndMetadataKept() throws {
    let gps: [CFString: Any] = [
      kCGImagePropertyGPSLatitude: 37.33, kCGImagePropertyGPSLatitudeRef: "N",
      kCGImagePropertyGPSLongitude: 122.03, kCGImagePropertyGPSLongitudeRef: "W",
    ]
    let exif: [CFString: Any] = [kCGImagePropertyExifDateTimeOriginal: "2026:12:21 15:42:00"]
    // Stored landscape, displayed portrait (EXIF orientation 6 rotates 90° clockwise).
    let heic = try encode(
      image(width: 1600, height: 1200), as: .heic,
      properties: [
        kCGImagePropertyOrientation: 6, kCGImagePropertyGPSDictionary: gps,
        kCGImagePropertyExifDictionary: exif,
      ])
    let prepared = PhotoUpload.prepare(heic, type: .heic)
    XCTAssertEqual(try size(prepared.data), CGSize(width: 1200, height: 1600))
    let properties = try XCTUnwrap(
      CGImageSourceCopyPropertiesAtIndex(
        try XCTUnwrap(CGImageSourceCreateWithData(prepared.data as CFData, nil)), 0, nil)
        as? [CFString: Any])
    XCTAssertEqual((properties[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1, 1)
    let savedGPS = try XCTUnwrap(properties[kCGImagePropertyGPSDictionary] as? [CFString: Any])
    XCTAssertEqual((savedGPS[kCGImagePropertyGPSLatitude] as? NSNumber)?.doubleValue ?? 0, 37.33, accuracy: 0.01)
    let savedExif = try XCTUnwrap(properties[kCGImagePropertyExifDictionary] as? [CFString: Any])
    XCTAssertEqual(savedExif[kCGImagePropertyExifDateTimeOriginal] as? String, "2026:12:21 15:42:00")
  }

  func testUndecodableBytesPassThrough() {
    let bytes = Data("not an image".utf8)
    let prepared = PhotoUpload.prepare(bytes, type: .jpeg)
    XCTAssertEqual(prepared.data, bytes)
    XCTAssertEqual(prepared.mimeType, "image/jpeg")
  }

  func testAPanoramaKeepsItsShape() throws {
    let jpeg = try encode(image(width: 12_000, height: 600, noise: true), as: .jpeg, quality: 1)
    let prepared = PhotoUpload.prepare(jpeg, type: .jpeg)
    let shrunk = try size(prepared.data)
    XCTAssertEqual(shrunk.width, 2048)
    XCTAssertEqual(shrunk.height, 102, accuracy: 1)
  }

  func testATinyHEICIsConvertedButNotEnlarged() throws {
    let prepared = PhotoUpload.prepare(try encode(image(width: 40, height: 30), as: .heic), type: .heic)
    XCTAssertEqual(prepared.mimeType, "image/jpeg")
    XCTAssertEqual(try size(prepared.data), CGSize(width: 40, height: 30))
  }

  /// A small file that decodes to 144 megapixels shrinks like any other photo.
  func testAnImageThatDecodesEnormousStillShrinks() throws {
    let png = try encode(image(width: 12_000, height: 12_000), as: .png)
    XCTAssertLessThan(png.count, 4 * 1024 * 1024)
    let prepared = PhotoUpload.prepare(png, type: .png)
    XCTAssertEqual(try size(prepared.data), CGSize(width: 2048, height: 2048))
    XCTAssertLessThan(prepared.data.count, png.count)
  }

  /// Photos cut short or corrupted: never a crash, and either the exact original bytes or an
  /// image that decodes.
  func testDamagedPhotosAreSentAsTheyAreOrRepaired() throws {
    for type in [UTType.heic, .jpeg, .png] {
      // Wider than the limit, so every readable variant is decoded and re-encoded.
      let original = [UInt8](try encode(image(width: 2600, height: 1900), as: type))
      var seed: UInt64 = 42
      func next() -> Int {
        seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return Int(seed >> 33)
      }
      var cases = [Data]()
      for fraction in [0.02, 0.1, 0.5, 0.9, 0.99] {
        cases.append(Data(original[0..<Int(Double(original.count) * fraction)]))
      }
      for _ in 0..<12 {
        var damaged = original
        for _ in 0..<8 { damaged[next() % min(original.count, 8_192)] = UInt8(truncatingIfNeeded: next()) }
        cases.append(Data(damaged))
      }
      for input in cases {
        let prepared = PhotoUpload.prepare(input, type: type)
        if prepared.data != input {
          XCTAssertNotNil(try? size(prepared.data), "\(type) re-encoded into something unreadable")
        }
      }
    }
  }

  func testRenamingKeepsUnusualNames() throws {
    let prepared = PhotoUpload.prepare(try encode(image(width: 1200, height: 900), as: .heic), type: .heic)
    XCTAssertEqual(PhotoUpload.fileName("Café 😀 menu.HEIC", for: prepared), "Café 😀 menu.jpg")
    XCTAssertEqual(PhotoUpload.fileName("archive.tar.heic", for: prepared), "archive.tar.jpg")
    XCTAssertEqual(PhotoUpload.fileName("no-extension", for: prepared), "no-extension.jpg")
    XCTAssertTrue(PhotoUpload.fileName(".heic", for: prepared).hasSuffix(".jpg"))
  }

  // MARK: Fixtures

  private func image(width: Int, height: Int, transparent: Bool = false, noise: Bool = false) -> CGImage {
    let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    if !transparent {
      context.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1))
      context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    }
    context.setFillColor(CGColor(red: 0.9, green: 0.3, blue: 0.1, alpha: transparent ? 0.5 : 1))
    context.fill(CGRect(x: width / 4, y: height / 4, width: width / 2, height: height / 2))
    if noise, let pixels = context.data?.assumingMemoryBound(to: UInt32.self) {
      // Incompressible content, so a full-quality JPEG is camera-sized.
      var seed: UInt32 = 0x1234_5678
      for index in 0..<(context.bytesPerRow / 4 * height) {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        pixels[index] = seed | 0xFF00_0000
      }
    }
    return context.makeImage()!
  }

  private func encode(
    _ image: CGImage, as type: UTType, quality: Double = 0.9, properties: [CFString: Any] = [:]
  ) throws -> Data {
    let data = NSMutableData()
    let destination = try XCTUnwrap(
      CGImageDestinationCreateWithData(data as CFMutableData, type.identifier as CFString, 1, nil))
    var options = properties
    options[kCGImageDestinationLossyCompressionQuality] = quality
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return data as Data
  }

  private func size(_ data: Data) throws -> CGSize {
    let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
    let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
    return CGSize(width: image.width, height: image.height)
  }

  private func typeOf(_ data: Data) throws -> UTType? {
    let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
    return (CGImageSourceGetType(source) as String?).flatMap(UTType.init)
  }
}
