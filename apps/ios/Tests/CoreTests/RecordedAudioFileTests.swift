import AVFoundation
import XCTest

@testable import OpenTeamCore

final class RecordedAudioFileTests: XCTestCase {
  private var directory: URL!

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: directory)
  }

  /// Writes AAC the way the app's recorder does: streamed, with the same settings.
  private func record(seconds: Double) throws -> URL {
    let url = directory.appendingPathComponent(UUID().uuidString + ".m4a")
    let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    var file: AVAudioFile? = try AVAudioFile(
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
        let t = Double(written + i) / 24_000
        buffer.floatChannelData![0][i] = Float(0.3 * sin(t * 2 * .pi * (220 + 200 * sin(t))))
      }
      try file!.write(from: buffer)
      written += 2_400
    }
    file = nil
    return url
  }

  private func samples(_ data: Data) throws -> [Float] {
    let url = directory.appendingPathComponent(UUID().uuidString + ".m4a")
    try data.write(to: url)
    let file = try AVAudioFile(forReading: url)
    let buffer = AVAudioPCMBuffer(
      pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: buffer)
    return Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
  }

  private func topLevel(_ data: Data) -> [String] {
    var types: [String] = []
    var at = 0
    let b = [UInt8](data)
    while at + 8 <= b.count {
      let size = b[at..<(at + 4)].reduce(0) { $0 << 8 | Int($1) }
      types.append(String(decoding: b[(at + 4)..<(at + 8)], as: UTF8.self))
      guard size >= 8 else { break }
      at += size
    }
    return types
  }

  func testRemovesRecorderPaddingWithoutChangingTheAudio() throws {
    for seconds in [1.0, 12.0, 90.0] {
      let original = try Data(contentsOf: record(seconds: seconds))
      let compact = RecordedAudioFile.compacted(original)
      XCTAssertTrue(topLevel(original).contains("free"), "the writer is expected to pad")
      XCTAssertFalse(topLevel(compact).contains("free"))
      XCTAssertGreaterThan(original.count - compact.count, 10_000, "\(seconds) s")
      XCTAssertEqual(try samples(compact), try samples(original), "\(seconds) s")
    }
  }

  func testLeavesOtherDataAlone() throws {
    let compact = RecordedAudioFile.compacted(try Data(contentsOf: record(seconds: 2)))
    XCTAssertEqual(RecordedAudioFile.compacted(compact), compact, "nothing left to remove")
    let garbage = Data("not an mp4 file at all".utf8)
    XCTAssertEqual(RecordedAudioFile.compacted(garbage), garbage)
    XCTAssertEqual(RecordedAudioFile.compacted(Data()), Data())
    var truncated = try Data(contentsOf: record(seconds: 2))
    truncated.removeLast(100)
    XCTAssertEqual(RecordedAudioFile.compacted(truncated), truncated)
  }

  /// 64-bit chunk offsets and padding on both sides of the media data.
  func testMovesLargeOffsetsPastEachRemovedAtom() {
    func atom(_ type: String, _ body: [UInt8]) -> [UInt8] {
      let size = UInt32(8 + body.count)
      return withUnsafeBytes(of: size.bigEndian, Array.init) + Array(type.utf8) + body
    }
    func be64(_ v: UInt64) -> [UInt8] { withUnsafeBytes(of: v.bigEndian, Array.init) }
    let ftyp = atom("ftyp", Array("M4A \0\0\0\0".utf8))
    let pad = atom("free", [UInt8](repeating: 0, count: 100))
    let payload: [UInt8] = [1, 2, 3, 4]
    func file(offset: UInt64, padded: Bool) -> [UInt8] {
      let co64 = atom("co64", [0, 0, 0, 0, 0, 0, 0, 1] + be64(offset))
      let moov = atom(
        "moov", atom("trak", atom("mdia", atom("minf", atom("stbl", co64)))))
      return ftyp + moov + (padded ? pad : []) + atom("mdat", payload) + (padded ? pad : [])
    }
    let moovSize = UInt64(8 * 5 + 8 + 8 + 8)
    let unpaddedOffset = UInt64(ftyp.count) + moovSize + 8
    let padded = Data(file(offset: unpaddedOffset + UInt64(pad.count), padded: true))
    XCTAssertEqual(
      RecordedAudioFile.compacted(padded), Data(file(offset: unpaddedOffset, padded: false)))
    let intoPadding = Data(file(offset: unpaddedOffset - 4, padded: true))
    XCTAssertEqual(RecordedAudioFile.compacted(intoPadding), intoPadding)
  }
}
