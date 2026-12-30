import XCTest

@testable import OpenTeamCore

final class PinnedStripLayoutTests: XCTestCase {
  func testAWideListKeepsFullSizePins() {
    for count in 1...8 {
      let strip = PinnedStripLayout(count: count, width: 420)
      XCTAssertEqual(strip.item, 100)
      XCTAssertFalse(strip.isCompact)
    }
    XCTAssertFalse(PinnedStripLayout(count: 2, width: 270).isCompact)
  }

  func testThreePinsFitASidebar() {
    for width in [250.0, 280, 300, 339] {
      let strip = PinnedStripLayout(count: 3, width: width)
      XCTAssertTrue(strip.isCompact)
      XCTAssertLessThanOrEqual(3 * strip.item + 2 * strip.spacing, width)
      XCTAssertLessThan(strip.avatar, strip.item)
    }
  }

  func testMorePinsLeaveTheNextOnePeeking() {
    for width in [240.0, 290, 349, 389, 396] {
      let strip = PinnedStripLayout(count: 6, width: width)
      let fourth = 3 * (strip.item + strip.spacing)
      XCTAssertGreaterThan(width - fourth, strip.item * 0.2)
      XCTAssertLessThan(width - fourth, strip.item * 0.7)
    }
  }
}
