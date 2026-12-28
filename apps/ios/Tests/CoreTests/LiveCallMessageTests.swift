import XCTest

@testable import OpenTeamCore

/// Live calls leave two kinds of messages in a chat: requests handed off during the call (with a note for the agent)
/// and the call's notes. The app shows them as the desktop does (packages/live/src/messages.ts and session.ts).
final class LiveCallMessageTests: XCTestCase {
  private func message(_ content: String, sender: String = "user") -> Message {
    Message(id: "m", sequence: "1", channelId: "chat", sender: sender, content: content, metadata: .null,
      createdAt: "2026-12-20T19:35:46.895Z")
  }

  func testAHandedOffRequestShowsWithoutTheNoteForTheAgent() {
    let request = message(
      "Make a packing list for Chicago\n\n(From the live call. The request above is the caller's own words, from speech-to-text.)")
    XCTAssertEqual(request.displayContent, "Make a packing list for Chicago")
    XCTAssertEqual(request.previewText, "Make a packing list for Chicago")
    let older = message("Post fig 9\n\n(The caller's own words, from speech-to-text, so a name may be misheard.)")
    XCTAssertEqual(older.displayContent, "Post fig 9")
    // Only the caller's own messages carry it; a Bot quoting it keeps its words.
    let quoted = message("Post fig 9\n\n(From the live call.)", sender: "agent")
    XCTAssertEqual(quoted.displayContent, quoted.content)
  }

  func testACallsNotesReadAsTheCall() {
    let notes = message(
      "Notes from a live call, for the record. Otherwise just reply \"Noted.\"\n\nCaller: Hey, can you put together a packing list for Chicago next week, and send it here\nJuniper: I'll put it in the chat.")
    XCTAssertEqual(
      notes.liveCallLines,
      [
        LiveCallLine(who: "Caller", text: "Hey, can you put together a packing list for Chicago next week, and send it here"),
        LiveCallLine(who: "Juniper", text: "I'll put it in the chat."),
      ])
    XCTAssertEqual(notes.previewText, "Call")
    XCTAssertNil(notes.liveCallLength)
    let timed = message("Notes from a live call (4:58), for the record. Send no reply.\n\nCaller: Post the list here")
    XCTAssertEqual(timed.liveCallLength, "4:58")
    XCTAssertEqual(timed.liveCallLines, [LiveCallLine(who: "Caller", text: "Post the list here")])
    XCTAssertEqual(message("Notes from a live call (1:02:07), for the record.\n\nCaller: Hi").liveCallLength, "1:02:07")
    XCTAssertNil(message("Notes from a live call (soon), for the record.").liveCallLength)
    XCTAssertEqual(
      LiveCallLine.title(notes.liveCallLines!), "Can you put together a packing list for Chicago next week…")
    XCTAssertEqual(
      LiveCallLine.title([LiveCallLine(who: "Caller", text: "Hi — could you make a grocery list for six")]),
      "Could you make a grocery list for six")
    XCTAssertNil(message("Notes from a live call", sender: "agent").liveCallLines)
    XCTAssertNil(message("Hello").liveCallLines)
  }
}
