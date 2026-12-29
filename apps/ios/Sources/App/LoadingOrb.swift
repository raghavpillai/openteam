import SwiftUI
import ThinkingOrbsKit

/// The app's indeterminate progress indicator: a thinking orb in place of a spinner.
///
/// Loading defaults to `composing`; transcription uses `listening`. `size` is the point size
/// (regular 20, small 16, mini 12); the orb draws the nearest tuned preset at that size.
/// Pin `theme` to the opposite scheme on inverted surfaces such as a filled primary button.
/// Bot activity keeps its own indicators (the robot, the activity footer).
struct LoadingOrb: View {
  var size: CGFloat = 20
  var theme: OrbTheme = .auto
  var label: String?
  var state: OrbState = .composing

  var body: some View {
    // One element that carries the caller's label and identifier, like ProgressView did.
    ZStack {
      ThinkingOrb(state: state, size: size > 40 ? .px64 : .px20, theme: theme, displaySize: Double(size))
    }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(label ?? "Loading")
      .accessibilityAddTraits(.updatesFrequently)
  }
}

/// A loading orb on a filled primary button, which is black in light mode and white in dark mode.
struct PrimaryLoadingOrb: View {
  @Environment(\.colorScheme) private var colorScheme
  var size: CGFloat = 16
  var label: String?

  var body: some View {
    LoadingOrb(size: size, theme: colorScheme == .dark ? .light : .dark, label: label)
  }
}

/// `ProgressView("Loading…")` with an orb beside its label.
struct LoadingOrbLabel: View {
  let title: String

  var body: some View {
    HStack(spacing: 10) {
      LoadingOrb(size: 20).accessibilityHidden(true)
      Text(title).foregroundStyle(NativePalette.muted)
    }
    .frame(maxWidth: .infinity)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
  }
}

/// A button label that shows its own work: the orb slides in beside a progress title, and
/// the label resizes with the same motion, so the control stays live instead of handing
/// progress to a separate row. Pair with `FormStatus(progress: false)` and lock its button
/// with `busyLocked(_:)`, not `disabled(_:)`: a working control is not an unavailable one.
struct ProgressButtonLabel: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let title: String
  let busyTitle: String
  let busy: Bool
  var orbSize: CGFloat = 20
  /// Grows the orb with Dynamic Type so it stays in proportion to the label.
  @ScaledMetric(relativeTo: .body) private var textScale: CGFloat = 1

  var body: some View {
    HStack(spacing: 10) {
      if busy {
        LoadingOrb(size: orbSize * textScale)
          .accessibilityHidden(true)
          .transition(reduceMotion ? .opacity : .scale(scale: 0.5).combined(with: .opacity))
      }
      Text(busy ? busyTitle : title)
        .contentTransition(.opacity)
    }
    .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: busy)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(busy ? busyTitle : title)
    .accessibilityAddTraits(busy ? .updatesFrequently : [])
  }
}

extension View {
  /// Blocks a control while its own work runs, without the disabled dimming that would grey
  /// out its in-place progress. Callers still guard re-entry (as `FormOperation.run` does).
  func busyLocked(_ busy: Bool) -> some View {
    allowsHitTesting(!busy).accessibilityRespondsToUserInteraction(!busy)
  }
}
