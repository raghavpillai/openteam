import XCTest

@testable import OpenTeamNative

/// The fixture server reached through `send-upload-proxy.cjs`, which slows uploads, drops their
/// connections and, with `chaos`, meets a share of all upload requests with a random fault.
@MainActor
class UploadProxyFixture: SystemIntentFixture {
  let proxy = "http://127.0.0.1:20086"
  var proxySession: SessionRecord {
    SessionRecord(server: proxy, token: nil, userID: "auth-disabled", userName: "Fixture", mode: "disabled")
  }
  var proxyScope: String { SystemEntityID.scope(server: proxy, userID: "auth-disabled") }
  var root: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("OpenTeam")
  }
  var stores: [AppStore] = []

  override func setUp() async throws {
    try await super.setUp()
    try await proxyControl(["reset": .bool(true)])
    try DiskStore(directory: root, scope: proxyScope).clear()
    // Each test starts with no idea how fast the link is, so the first request is a small one.
    UploadLinkSpeed.shared.reset()
  }
  override func tearDown() async throws {
    for store in stores { store.beginReauthentication() }
    stores = []
    UserDefaults.standard.removeObject(forKey: LocalDataReset.pendingKey)
    try await proxyControl(["reset": .bool(true)])
    try? DiskStore(directory: root, scope: proxyScope).clear()
    try await super.tearDown()
  }

  func proxyControl(_ body: [String: JSON]) async throws {
    _ = try await API(server: proxy).request("/__qa/proxy-control", method: "POST", body: .object(body))
  }
  func proxyHealth() async throws -> JSON {
    try await API(server: proxy).request("/__qa/proxy-health")
  }
  func store(through endpoint: String? = nil) async throws -> AppStore {
    let store = try await connectedStore(server: endpoint)
    stores.append(store)
    return store
  }
  /// Bytes that do not compress or repeat, so a wrong offset shows as different content.
  func bytes(_ count: Int, seed: UInt64 = 7) -> Data {
    var state = seed &* 0x9E37_79B9_7F4A_7C15 | 1
    var data = Data(capacity: count)
    while data.count < count {
      state ^= state << 13
      state ^= state >> 7
      state ^= state << 17
      withUnsafeBytes(of: state) { data.append(contentsOf: $0.prefix(min(8, count - data.count))) }
    }
    return data
  }
  func wait(
    _ seconds: Double, _ what: String, file: StaticString = #filePath, line: UInt = #line,
    until done: () async throws -> Bool
  ) async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
    while ContinuousClock.now < deadline {
      if try await done() { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    XCTFail("Timed out waiting for: " + what, file: file, line: line)
  }
  func receipts() async throws -> [JSON] {
    try await fixtureState()["contentReceipts"].array.filter { $0["path"].string == "/api/v0/assets" }
  }
  func uploadPosts() async throws -> [JSON] {
    try await requests().filter {
      $0["method"].string == "POST"
        && ($0["path"].string == "/api/v0/assets" || $0["path"].string.hasPrefix("/api/v0/asset-uploads/"))
    }
  }
  func messagePosts() async throws -> [JSON] {
    try await requests().filter {
      $0["method"].string == "POST" && $0["path"].string.hasSuffix("/messages")
    }
  }
  func storedBytes(_ asset: Asset) async throws -> Data {
    try await API(server: server).raw("/api/v0/assets/" + asset.assetId).0
  }
  func offset(of query: String) -> Int {
    URLComponents(string: "http://x/" + query)?.queryItems?.first { $0.name == "offset" }?.value
      .flatMap(Int.init) ?? -1
  }
  func sentAttachments(_ store: AppStore, _ channel: Channel, _ text: String) -> [Asset] {
    store.messages(channel.id).last(where: { $0.content == text })?.attachments ?? []
  }
  func write(_ text: String, _ store: AppStore, _ channel: Channel) {
    var draft = store.draft(channel.id)
    draft.text = text
    store.saveDraft(draft, channel: channel.id)
  }
  func messagePath(_ store: AppStore, _ channel: Channel) throws -> String {
    "/api/v0/conversations/\(try XCTUnwrap(store.bot(for: channel)).conversationId)/messages"
  }
}
