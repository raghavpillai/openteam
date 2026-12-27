import Foundation
import ImageIO
import XCTest

@testable import OpenTeamCore

/// Reads the package-owned icons in packages/plugins, the same files the app bundles.
final class PluginArtworkTests: XCTestCase {
  private func artwork(_ key: String) throws -> PluginArtwork {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../../packages/plugins/\(key)/assets/icon.png").standardized
    let source = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil), key)
    return PluginArtwork(try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil), key))
  }

  func testAppIconArtworkFillsTheMark() throws {
    for key in ["x", "t3-code", "whatsapp", "granola", "email", "ramp"] {
      XCTAssertEqual(try artwork(key).style, .tile, key)
    }
  }

  func testColouredGlyphsSitOnTheTile() throws {
    for key in [
      "slack", "gmail", "google-drive", "google-calendar", "google-maps", "openstreetmap",
      "signal", "plaid", "home-assistant",
    ] {
      XCTAssertEqual(try artwork(key).style, .glyph, key)
    }
  }

  func testBlackGlyphsInvertInDarkMode() throws {
    for key in ["github", "notion", "linear", "1password"] {
      XCTAssertEqual(try artwork(key).style, .monochromeGlyph, key)
    }
  }

  func testBoundsFollowTheVisibleArtwork() throws {
    // The Maps pin is 98 × 140 px, centred on a 192 px canvas.
    let pin = try artwork("google-maps").bounds
    XCTAssertEqual(pin.width, 98 / 192, accuracy: 0.03)
    XCTAssertEqual(pin.height, 140 / 192, accuracy: 0.03)
    XCTAssertEqual(pin.midX, 0.5, accuracy: 0.02)
    XCTAssertEqual(pin.midY, 0.5, accuracy: 0.02)
  }

  func testGlyphsGetEqualVisualWeight() throws {
    let sizes = try ["github", "slack", "gmail", "google-maps", "notion", "signal", "google-drive"]
      .map { try artwork($0).glyphSize }
    for size in sizes {
      XCTAssertLessThanOrEqual(max(size.width, size.height), 0.74 + 1e-9)
      XCTAssertEqual((size.width * size.height).squareRoot(), 0.62, accuracy: 0.1)
    }
    // A tall pin stays tall instead of fitting a square.
    let pin = try artwork("google-maps").glyphSize
    XCTAssertGreaterThan(pin.height, pin.width * 1.25)
  }

  func testBlankArtworkIsAGlyph() {
    XCTAssertEqual(PluginArtwork.classify(coverage: 0, dark: 0, colourful: 0), .glyph)
  }
}
