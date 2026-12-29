import XCTest
@testable import OpenTeamCore

final class SendScrollMotionTests: XCTestCase {
  func testSendMatchesDesktopAt60And120Hz() throws {
    for fps in [60, 120] {
      var motion = SendScrollMotion(from: 100, to: 148)
      for frame in 1...Int(Double(fps) * 0.3) {
        let sample = try XCTUnwrap(motion.step(dt: 1 / Double(fps), target: 148, shift: 0))
        let t = Double(frame) / (Double(fps) * 0.3)
        XCTAssertEqual(sample.offset, 100 + 48 * t * t * (3 - 2 * t), accuracy: 0.001)
        if t == 1 { XCTAssertTrue(sample.settled) }
      }
    }
  }

  func testActivityGrowthKeepsTheOriginalMovementAndFinishesWithoutOvershoot() throws {
    for fps in [60, 120] {
      for delay in [0.05, 0.23, 0.28] {
        var motion = SendScrollMotion(from: 320, to: 416)
        let dt = 1.0 / Double(fps)
        var last: CGFloat = 320
        var finished = false
        for frame in 0..<fps / 2 {
          let target: CGFloat = Double(frame) * dt >= delay ? 456 : 416
          let sample = try XCTUnwrap(motion.step(dt: dt, target: target, shift: 0))
          XCTAssertGreaterThanOrEqual(sample.offset, last)
          XCTAssertLessThanOrEqual(sample.offset, target)
          XCTAssertLessThan(sample.offset - last, 12)
          last = sample.offset
          if sample.settled {
            XCTAssertEqual(last, 456)
            XCTAssertEqual(sample.velocity, 0, accuracy: 0.001)
            finished = true
            break
          }
        }
        XCTAssertTrue(finished)
      }
    }
  }

  func testAHeightCorrectionAboveTheViewportMovesBothEndpoints() throws {
    var motion = SendScrollMotion(from: 10, to: 58)
    let first = try XCTUnwrap(motion.step(dt: 0.075, target: 58, shift: 0))
    XCTAssertEqual(first.offset, 17.5, accuracy: 0.01)
    let middle = try XCTUnwrap(motion.step(dt: 0.075, target: 158, shift: 100))
    XCTAssertEqual(middle.offset, 134, accuracy: 0.01)
    let end = try XCTUnwrap(motion.step(dt: 0.15, target: 158, shift: 0))
    XCTAssertTrue(end.settled)
    XCTAssertEqual(end.offset, 158)
  }

  func testChangingMediaOrReversingHandsBackToTheSpring() throws {
    var motion = SendScrollMotion(from: 0, to: 96)
    _ = try XCTUnwrap(motion.step(dt: 0.10, target: 96, shift: 0))
    var shrinking = motion
    XCTAssertNil(shrinking.step(dt: 0.01, target: 35, shift: 0))
    var large = motion
    XCTAssertNil(large.step(dt: 0.01, target: 300, shift: 0))
    _ = try XCTUnwrap(motion.step(dt: 0.01, target: 136, shift: 0))
    XCTAssertNil(motion.step(dt: 0.01, target: 156, shift: 0))
  }
}
