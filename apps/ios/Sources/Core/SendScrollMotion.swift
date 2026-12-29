import Foundation

/// A send moves the conversation once. If the activity row grows during the
/// move, ease just the added height in parallel so the bubble keeps its speed.
struct SendScrollMotion {
  // Match desktop: a 300 ms smoothstep, with a separate track for footer growth.
  private static let duration = 0.30
  private var elapsed = 0.0
  private var origin: CGFloat
  private var destination: CGFloat
  private var addition: (height: CGFloat, start: Double)?

  init(from origin: CGFloat, to destination: CGFloat) {
    self.origin = origin
    self.destination = destination
  }

  /// Return nil for reversals, large resizes or repeated changes. The list
  /// continues those with its spring from the last position and velocity.
  mutating func step(dt: Double, target: CGFloat, shift: CGFloat)
    -> (offset: CGFloat, velocity: CGFloat, settled: Bool)?
  {
    origin += shift
    destination += shift
    let change = target - destination - (addition?.height ?? 0)
    if abs(change) > 0.5 {
      if elapsed <= 1.0 / 60 {
        destination = target
      } else {
        guard addition == nil, destination > origin, change > 0, change <= 80 else { return nil }
        addition = (change, elapsed)
      }
    }
    elapsed += dt
    let base = Self.sample(distance: destination - origin, time: elapsed, duration: Self.duration)
    var offset = origin + base.offset
    var velocity = base.velocity
    var settled = base.settled
    if let addition {
      let extra = Self.sample(distance: addition.height, time: elapsed - addition.start,
        duration: max(0.16, Self.duration - addition.start))
      offset += extra.offset
      velocity += extra.velocity
      settled = settled && extra.settled
    }
    return (settled ? target : offset, velocity, settled)
  }

  private static func sample(distance: CGFloat, time: Double, duration: Double)
    -> (offset: CGFloat, velocity: CGFloat, settled: Bool)
  {
    let t = min(1, time / duration)
    return (distance * t * t * (3 - 2 * t), distance * 6 * t * (1 - t) / duration, t >= 1)
  }
}
