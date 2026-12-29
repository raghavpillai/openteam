import XCTest

@testable import OpenTeamCore

final class ServerConnectionTests: XCTestCase {
  func testConfirmedOutageWinsOverAStaleOnlineFlag() {
    XCTAssertEqual(ServerConnection(online: true, unavailable: true), .reconnecting)
    XCTAssertEqual(ServerConnection(online: false, unavailable: true), .reconnecting)
  }

  func testOnlineIsConnectedAndLaunchIsConnecting() {
    XCTAssertEqual(ServerConnection(online: true, unavailable: false), .connected)
    XCTAssertEqual(ServerConnection(online: false, unavailable: false), .connecting)
  }

  func testLabelsMatchDesktop() {
    XCTAssertEqual(ServerConnection.connected.accessibilityDescription, "Your server, Connected")
    XCTAssertEqual(ServerConnection.reconnecting.label, "Reconnecting…")
    XCTAssertEqual(ServerConnection.connecting.label, "Connecting…")
  }
}
