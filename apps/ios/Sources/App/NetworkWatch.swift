import Foundation
import Network

/// Tells the app when the phone joins a network or moves to another one, so uploads and
/// messages that were waiting go at once instead of at their next timed try.
@MainActor
final class NetworkWatch {
  static let shared = NetworkWatch()
  private let monitor = NWPathMonitor()
  private var last: String?
  private var started = false

  func start(_ changed: @escaping @MainActor (_ reachable: Bool) -> Void) {
    guard !started else { return }
    started = true
    monitor.pathUpdateHandler = { path in
      let reachable = path.status == .satisfied
      let interfaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.joined(separator: ",")
      let key = "\(reachable)|\(interfaces)"
      Task { @MainActor in
        defer { self.last = key }
        // The first report is the network the app launched on, not a change.
        guard let last = self.last, last != key else { return }
        changed(reachable)
      }
    }
    monitor.start(queue: .global(qos: .utility))
  }
}
