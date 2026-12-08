import CoreFoundation
import Foundation

struct CachedChatView: Sendable {
  let tag: String
  let data: Data

  static func decode(_ data: Data, basedOn base: Self?) throws -> Self? {
    guard let envelope = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let metadata = envelope["_openteamView"] as? [String: Any],
      let tag = metadata["tag"] as? String, tag.utf8.count == 43,
      var value = envelope["value"] as? [String: Any] else { return nil }
    if let baseTag = metadata["base"] {
      guard let base, baseTag as? String == base.tag, let fields = metadata["arrays"] as? [String],
        let previous = try JSONSerialization.jsonObject(with: base.data) as? [String: Any]
      else { return nil }
      for field in fields {
        guard let old = previous[field] as? [[String: Any]], let encoded = value[field] else { return nil }
        if encoded is NSNull {
          value[field] = old
        } else {
          guard let items = encoded as? [Any] else { return nil }
          var rows: [[String: Any]] = []
          rows.reserveCapacity(items.count)
          for item in items {
            if let row = item as? [String: Any] {
              rows.append(row)
            } else {
              guard let number = item as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                let index = item as? Int, old.indices.contains(index) else { return nil }
              rows.append(old[index])
            }
          }
          value[field] = rows
        }
      }
    }
    return Self(tag: tag, data: try JSONSerialization.data(withJSONObject: value))
  }
}

/// Each API instance owns its authenticated cache. A request retains its exact
/// base across suspension, even if an overlapping request replaces the entry.
actor ChatViewCache {
  private let maxBytes = 4 * 1024 * 1024
  private var views: [String: CachedChatView] = [:]
  private var order: [String] = []
  private var bytes = 0

  func get(_ path: String) -> CachedChatView? {
    guard let view = views[path] else { return nil }
    order.removeAll { $0 == path }
    order.append(path)
    return view
  }

  func save(_ view: CachedChatView, path: String) {
    if let previous = views.removeValue(forKey: path) { bytes -= previous.data.count }
    order.removeAll { $0 == path }
    guard view.data.count <= maxBytes else { return }
    views[path] = view
    order.append(path)
    bytes += view.data.count
    while order.count > 24 || bytes > maxBytes {
      if let evicted = views.removeValue(forKey: order.removeFirst()) { bytes -= evicted.data.count }
    }
  }
}
