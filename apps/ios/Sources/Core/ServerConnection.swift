/// What the inbox shows in place of the account: an OpenTeam server has one account, so the
/// name never changed, while the connection to the server does. Desktop shows the same states.
public enum ServerConnection: String, Sendable {
  /// Launch, before the first load from the server has finished.
  case connecting
  case connected
  /// An outage was confirmed; the app keeps retrying.
  case reconnecting

  public static let serverLabel = "Your server"

  public init(online: Bool, unavailable: Bool) {
    if unavailable { self = .reconnecting } else if online { self = .connected } else { self = .connecting }
  }

  public var label: String {
    switch self {
    case .connecting: "Connecting…"
    case .connected: "Connected"
    case .reconnecting: "Reconnecting…"
    }
  }

  /// "Your server, Connected", for VoiceOver.
  public var accessibilityDescription: String { Self.serverLabel + ", " + label }
}
