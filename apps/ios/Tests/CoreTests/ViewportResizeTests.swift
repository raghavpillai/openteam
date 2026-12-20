import XCTest
@testable import OpenTeamCore

final class ViewportResizeTests: XCTestCase {
  // A 674pt viewport that a 302pt keyboard shortens to 372pt, under 91pt of
  // status bar and header, with 4000pt of transcript.
  private func viewport(offset: CGFloat, height: CGFloat = 674, content: CGFloat = 4000,
    following: Bool) -> ViewportResize {
    ViewportResize(offset: offset, height: height, contentHeight: content, topInset: 91,
      bottomInset: 0, safeArea: 91, following: following)
  }
  private func bottomEdge(_ viewport: ViewportResize, atHeight height: CGFloat) -> CGFloat {
    viewport.offset(atHeight: height) + height
  }

  func testFollowingRestsOnTheLatestMessageAtEveryHeight() {
    let list = viewport(offset: 3326, following: true)
    for height in stride(from: CGFloat(674), through: 372, by: -20) {
      XCTAssertEqual(bottomEdge(list, atHeight: height), 4000)
    }
  }

  func testReadingKeepsTheSameContentAboveTheComposerAsFollowingDoes() {
    // The row at the viewport's bottom edge stays there, wherever the reader is.
    for offset in [CGFloat(600), 1800, 3100] {
      let list = viewport(offset: offset, following: false)
      for height in stride(from: CGFloat(674), through: 372, by: -20) {
        XCTAssertEqual(bottomEdge(list, atHeight: height), offset + 674)
      }
    }
  }

  func testClosingTheKeyboardReturnsToWhereItOpened() {
    for following in [true, false] {
      for start in [CGFloat(600), 3100, 3326] {
        var list = viewport(offset: following ? 3326 : start, following: following)
        let opened = list.offset
        // Delivered a frame at a time, then closed in one step.
        for height in Array(stride(from: CGFloat(654), to: 372, by: -20)) + [372] {
          list.offset = list.offset(atHeight: height)
          list.height = height
        }
        XCTAssertEqual(list.offset, opened + 302)
        XCTAssertEqual(list.offset(atHeight: 674), opened)
      }
    }
  }

  func testReadingNearTheTopStopsAtTheFirstMessage() {
    // Closing the keyboard near the top would pull the transcript below its
    // first message; it stops there instead.
    let list = viewport(offset: 60, height: 372, following: false)
    XCTAssertEqual(list.offset(atHeight: 674), -91)
  }

  func testReadingNeverPassesTheLatestMessage() {
    // The content shrank while the keyboard was open.
    let list = viewport(offset: 3500, height: 674, content: 3600, following: false)
    XCTAssertEqual(list.offset(atHeight: 372), 3600 - 372)
  }

  func testShortTranscriptRestsOnTheComposerAtEveryHeight() {
    for following in [true, false] {
      // 200pt of transcript: the padding above it fills the rest.
      let open = viewport(offset: -(91 + 383), content: 200, following: following)
      XCTAssertEqual(open.offset(atHeight: 372), -(91 + 81))
      XCTAssertEqual(bottomEdge(open, atHeight: 372), 200)
      let closed = viewport(offset: -(91 + 81), height: 372, content: 200, following: following)
      XCTAssertEqual(closed.offset(atHeight: 674), -(91 + 383))
    }
  }

  func testTranscriptThatFitsOnlyWithoutTheKeyboardScrollsToItsEnd() {
    // 500pt fits the open viewport with 83pt to spare, but not the short one.
    let list = viewport(offset: -(91 + 83), content: 500, following: true)
    XCTAssertEqual(list.offset(atHeight: 372), 128)
    let back = viewport(offset: 128, height: 372, content: 500, following: true)
    XCTAssertEqual(back.offset(atHeight: 674), -(91 + 83))
  }

  func testBottomInsetLiftsTheRestingPosition() {
    let list = ViewportResize(offset: 3360, height: 674, contentHeight: 4000, topInset: 91,
      bottomInset: 34, safeArea: 125, following: true)
    XCTAssertEqual(list.offset(atHeight: 372), 4000 - 372 + 34)
  }

  func testAKeyboardDeliveredAFrameAtATimeIsNotFollowedAgain() {
    // Each step already moved the transcript with it.
    XCTAssertEqual(ViewportResize.follow(change: -22, sinceLastChange: 0.016, keyboardTravel: 302), .none)
    XCTAssertEqual(ViewportResize.follow(change: -22, sinceLastChange: 0.016, keyboardTravel: nil), .none)
    // Its first step is a fraction of the keyboard's travel.
    XCTAssertEqual(ViewportResize.follow(change: -4, sinceLastChange: 5, keyboardTravel: 302), .none)
    XCTAssertEqual(ViewportResize.follow(change: -32, sinceLastChange: 5, keyboardTravel: 302), .none)
  }

  func testAKeyboardDeliveredWholeIsFollowedOnItsCurve() {
    XCTAssertEqual(ViewportResize.follow(change: -302, sinceLastChange: 5, keyboardTravel: 302), .keyboard)
    XCTAssertEqual(ViewportResize.follow(change: 302, sinceLastChange: 5, keyboardTravel: 302), .keyboard)
    // The safe area can take part of the travel.
    XCTAssertEqual(ViewportResize.follow(change: -268, sinceLastChange: 5, keyboardTravel: 302), .keyboard)
    // A keyboard that reported no travel moves by whatever the viewport did.
    XCTAssertEqual(ViewportResize.follow(change: -302, sinceLastChange: 5, keyboardTravel: 0), .keyboard)
  }

  func testComposerGrowthIsFollowedOnItsSpring() {
    XCTAssertEqual(ViewportResize.follow(change: -22, sinceLastChange: 5, keyboardTravel: nil), .spring)
    XCTAssertEqual(ViewportResize.follow(change: 120, sinceLastChange: 5, keyboardTravel: nil), .spring)
    // Keyboard-sized, with no keyboard announced: moved in one step.
    XCTAssertEqual(ViewportResize.follow(change: -302, sinceLastChange: 5, keyboardTravel: nil), .none)
  }
}
