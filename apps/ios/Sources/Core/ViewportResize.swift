import Foundation

/// Where the transcript rests when the height of its viewport changes: the
/// keyboard opening or closing, a draft growing a line, the voice bar.
///
/// The content at the viewport's bottom edge stays at that edge, whether the
/// list follows the latest message or the reader has scrolled back through
/// history. What sits just above the composer then stays just above it.
struct ViewportResize {
  /// The current content offset.
  var offset: CGFloat
  var height: CGFloat
  var contentHeight: CGFloat
  /// The top inset without the padding that rests a short transcript on the composer.
  var topInset: CGFloat
  var bottomInset: CGFloat
  /// The safe area inside the viewport, top and bottom together.
  var safeArea: CGFloat
  var following: Bool

  /// How a viewport change that arrived without an animation is followed.
  enum Follow: Equatable { case none, keyboard, spring }

  /// The content offset at `newHeight`.
  func offset(atHeight newHeight: CGFloat) -> CGFloat {
    // A transcript shorter than its viewport is padded down onto the composer.
    let padding = max(0, newHeight - safeArea - contentHeight)
    let top = -(topInset + padding)
    let bottom = max(top, contentHeight - newHeight + bottomInset)
    if following { return bottom }
    return min(max(offset + height - newHeight, top), bottom)
  }

  /// A viewport delivered one frame at a time already moves the transcript
  /// with each step, and animating a step would leave it behind. Only a
  /// change that arrived whole needs its movement supplied.
  static func follow(change: CGFloat, sinceLastChange: Double, keyboardTravel: CGFloat?) -> Follow {
    guard sinceLastChange >= steppingInterval else { return .none }
    if let keyboardTravel {
      // The first step of a stepped keyboard is a fraction of its travel.
      return abs(change) >= max(1, keyboardTravel) / 2 ? .keyboard : .none
    }
    return abs(change) <= springLimit ? .spring : .none
  }
  /// Steps of one transition are a display frame apart.
  static let steppingInterval = 0.1
  /// The voice bar and a growing draft; a larger change is not theirs.
  static let springLimit: CGFloat = 120
}
