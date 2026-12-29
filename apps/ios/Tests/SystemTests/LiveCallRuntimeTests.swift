import XCTest

@testable import OpenTeamNative

/// The Live call engine as the app runs it: the bundled `LiveCall.js` in JavaScriptCore, reached only through
/// `LiveCallRuntime`. (What the engine does with a call is covered where it's written, in `packages/live`.)
@MainActor
final class LiveCallRuntimeTests: XCTestCase {
  /// What the engine posts, gathered until `done` or the time is up.
  private func messages(
    from runtime: LiveCallRuntime, seconds: Double = 5, until done: @escaping ([[String: Any]]) -> Bool
  ) async -> [[String: Any]] {
    var got: [[String: Any]] = []
    runtime.received = { got.append($0) }
    let deadline = Date().addingTimeInterval(seconds)
    while !done(got), Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    return got
  }

  private func types(_ messages: [[String: Any]]) -> [String] { messages.compactMap { $0["type"] as? String } }

  func testTheBundledEngineLoadsAndSaysWhatItOffers() async throws {
    let runtime = try XCTUnwrap(LiveCallRuntime(), "LiveCall.js is in the app and loads")
    let got = await messages(from: runtime) { self.types($0).contains("ready") }
    let ready = try XCTUnwrap(got.first { $0["type"] as? String == "ready" })
    let options = try XCTUnwrap(ready["options"] as? [String: Any])
    let voices = try XCTUnwrap(options["voices"] as? [String: [String]])
    XCTAssertFalse(voices["openai"]?.isEmpty ?? true)
    XCTAssertFalse((options["speeds"] as? [Any])?.isEmpty ?? true)
    XCTAssertFalse((options["languages"] as? [Any])?.isEmpty ?? true)
  }

  func testACallStartsThroughNativeAndEndsWhenToldTo() async throws {
    let runtime = try XCTUnwrap(LiveCallRuntime())
    runtime.call("preferences", [["voice": [String: String](), "speed": 1, "language": NSNull()] as [String: Any]])
    runtime.call("start", [
      ["id": "bot-1", "name": "Juniper", "dmChannelId": "dm-1", "conversationId": "conversation-1"], [String: String](),
    ])
    let got = await messages(from: runtime) { $0.filter { $0["type"] as? String == "request" }.count >= 3 }
    let state = try XCTUnwrap(got.first { $0["type"] as? String == "state" }?["state"] as? [String: Any])
    XCTAssertEqual(state["status"] as? String, "connecting")
    XCTAssertEqual(state["botName"] as? String, "Juniper")
    // The microphone is native's: the engine only says whether it's open.
    let microphone = try XCTUnwrap(got.first { $0["op"] as? String == "microphone" })
    XCTAssertEqual(microphone["enabled"] as? Bool, true)
    // Everything it wants from the server it asks native for, and only a call's own endpoints.
    let requests = got.filter { $0["type"] as? String == "request" }
    XCTAssertEqual(requests.count, 3)
    for request in requests {
      let path = try XCTUnwrap((request["path"] as? String).flatMap { URLComponents(string: $0)?.path })
      XCTAssertTrue(LiveCallEngine.allowed(method: request["method"] as? String ?? "", path: path), path)
    }
    runtime.call("end", [])
    let after = await messages(from: runtime) { messages in
      messages.contains { ($0["state"] as? [String: Any])?["status"] as? String == "idle" }
    }
    XCTAssertTrue(after.contains { ($0["state"] as? [String: Any])?["status"] as? String == "idle" })
  }

  func testTheEngineKeepsTimeThroughNative() async throws {
    // A stand-in engine: all it has is what native gives it, a way to post and a clock.
    let source = """
      globalThis.__openteamFire = (id) => __openteamPost(JSON.stringify({ type: "fired", id }));
      globalThis.openteamLive = { wait: (id, ms) => __openteamTimer(id, ms) };
      """
    let runtime = try XCTUnwrap(LiveCallRuntime(source: source))
    let began = Date()
    runtime.call("wait", [7, 150])
    let got = await messages(from: runtime) { self.types($0).contains("fired") }
    XCTAssertEqual(got.first { $0["type"] as? String == "fired" }?["id"] as? Int, 7)
    XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(began), 0.14)
  }

  func testAnEngineThatDoesNotLoadIsNoEngine() {
    XCTAssertNil(LiveCallRuntime(source: "this is not JavaScript"))
    XCTAssertNil(LiveCallRuntime(source: "globalThis.somethingElse = {}"))
  }

  func testOnlyACallsOwnEndpointsAreReachedWithTheOwnersToken() {
    for (method, path) in [
      ("GET", "/api/v0/server-settings/live"), ("GET", "/api/v0/bots"),
      ("POST", "/api/v0/bots/11111111-1111-4111-8111-111111111111/live-session"),
      ("POST", "/api/v0/conversations/c_1/messages"), ("GET", "/api/v0/channels/d-1/history"),
      ("GET", "/api/v0/channels/d-1/client-state"), ("GET", "/api/v0/search"),
      ("GET", "/api/v0/channel-messages/m1/context"),
    ] {
      XCTAssertTrue(LiveCallEngine.allowed(method: method, path: path), "\(method) \(path)")
    }
    for (method, path) in [
      ("DELETE", "/api/v0/bots"), ("POST", "/api/v0/bots"), ("GET", "/api/v0/bots/b1"),
      ("PUT", "/api/v0/server-settings/live"), ("GET", "/api/v0/server-settings"),
      ("POST", "/api/v0/bots/b1/../../server-settings/live-session"), ("GET", "/api/v0/channels/d-1/history/extra"),
      ("POST", "/api/v0/conversations/c 1/messages"), ("GET", "/api/v0/owner"), ("GET", "/api/v0/search/../bots"),
    ] {
      XCTAssertFalse(LiveCallEngine.allowed(method: method, path: path), "\(method) \(path)")
    }
  }
}
