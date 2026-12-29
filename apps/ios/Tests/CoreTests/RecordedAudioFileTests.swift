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
    let moovSize: UInt64 = 5 * 8 + 24  // Five container headers and the co64 atom.
    let unpaddedOffset = UInt64(ftyp.count) + moovSize + 8
    let padded = Data(file(offset: unpaddedOffset + UInt64(pad.count), padded: true))
    XCTAssertEqual(
      RecordedAudioFile.compacted(padded), Data(file(offset: unpaddedOffset, padded: false)))
    let intoPadding = Data(file(offset: unpaddedOffset - 4, padded: true))
    XCTAssertEqual(RecordedAudioFile.compacted(intoPadding), intoPadding)
  }

  /// A recording damaged on disk or cut short by a crash: every truncation and hundreds of
  /// random byte flips. The trimmer never crashes, and only ever makes a file smaller.
  func testDamagedRecordingsNeverBreakTheTrimmer() throws {
    let original = try Data(contentsOf: record(seconds: 3))
    let bytes = [UInt8](original)
    var cuts = 0
    for length in stride(from: 0, to: bytes.count, by: 37) {
      let cut = Data(bytes[0..<length])
      let result = RecordedAudioFile.compacted(cut)
      XCTAssertLessThanOrEqual(result.count, cut.count)
      if result != cut { cuts += 1 }
    }
    XCTAssertLessThan(cuts, 3, "a cut-short recording is left as it is")
    var seed: UInt64 = 0x9E37_79B9_7F4A_7C15
    func next() -> Int {
      seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return Int(seed >> 33)
    }
    for _ in 0..<600 {
      var damaged = bytes
      for _ in 0..<(1 + next() % 4) {
        // Mostly the atom headers and sample tables, where a bad value could mislead the parser.
        let at = next() % min(bytes.count, 4_096)
        damaged[at] = UInt8(truncatingIfNeeded: next())
      }
      let input = Data(damaged)
      XCTAssertLessThanOrEqual(RecordedAudioFile.compacted(input).count, input.count)
    }
  }

  /// Hand-made atoms with sizes and counts chosen to overflow or overrun.
  func testHostileAtomSizesAreRefused() {
    func atom(_ type: String, _ body: [UInt8]) -> [UInt8] {
      withUnsafeBytes(of: UInt32(8 + body.count).bigEndian, Array.init) + Array(type.utf8) + body
    }
    let ftyp = atom("ftyp", Array("M4A \0\0\0\0".utf8))
    let pad = atom("free", [UInt8](repeating: 0, count: 64))
    let mdat = atom("mdat", [1, 2, 3, 4])
    func file(_ stbl: [UInt8]) -> Data {
      Data(ftyp + atom("moov", atom("trak", atom("mdia", atom("minf", atom("stbl", stbl))))) + pad + mdat)
    }
    let moovType: [UInt8] = Array("moov".utf8)
    let large: [UInt8] = [0, 0, 0, 1]
    let tail: [UInt8] = pad + mdat
    var hostile: [Data] = []
    // An stco claiming four billion entries.
    hostile.append(file(atom("stco", [0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 1])))
    // A 64-bit atom size of Int.max and of UInt64.max.
    let intMax: [UInt8] = [0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]
    hostile.append(Data(ftyp + large + moovType + intMax + tail))
    hostile.append(Data(ftyp + large + moovType + [UInt8](repeating: 0xFF, count: 8) + tail))
    // Atom sizes below their own header.
    let tiny: [UInt8] = [0, 0, 0, 4]
    hostile.append(Data(ftyp + tiny + moovType + tail))
    let nine: [UInt8] = [0, 0, 0, 0, 0, 0, 0, 9]
    hostile.append(Data(ftyp + large + moovType + nine + tail))
    // An stco too short for its own header.
    hostile.append(file(atom("stco", [0, 0])))
    // Two moov atoms.
    hostile.append(Data(ftyp + atom("moov", []) + atom("moov", []) + tail))
    for (index, data) in hostile.enumerated() {
      XCTAssertEqual(RecordedAudioFile.compacted(data), data, "case \(index)")
    }
  }
}
