import SwiftUI

struct InboxUnreadOverlay: View {
  /// How far the lower chip stands from the bottom, and how tall it is.
  static let bottom: CGFloat = 12
  static let sideBottom: CGFloat = 29
  static let chipHeight: CGFloat = 38
  let position: InboxUnreadPosition
  var usesSideToolbar = false
  /// The height of the buttons above the list, which the upper chip hangs beneath.
  var header: CGFloat = 0
  /// The list's own color, which rows fade into behind the upper chip.
  var canvas: Color = NativePalette.background
  let jump: (String) -> Void

  var body: some View {
    VStack(spacing: 0) {
      if let target = position.nearestAbove {
        InboxUnreadChip(count: position.above.count, above: true) { jump(target) }
      }
      Spacer(minLength: 0)
      if let target = position.nearestBelow {
        InboxUnreadChip(count: position.below.count, above: false) { jump(target) }
      }
    }
    .padding(.top, header > 0 ? header - 4 : 12)
    .padding(.bottom, usesSideToolbar ? Self.sideBottom : Self.bottom)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(alignment: .top) {
      if position.nearestAbove != nil {
        LinearGradient(stops: [
          // Solid behind the chip, then clear over the next row.
          .init(color: canvas.opacity(header > 0 ? 0 : 1), location: 0),
          .init(color: canvas, location: 0.16),
          .init(color: canvas, location: 0.62),
          .init(color: canvas.opacity(0), location: 1),
        ], startPoint: .top, endPoint: .bottom)
        .frame(height: 78).padding(.top, max(0, header - 14))
        .allowsHitTesting(false).transition(.opacity)
      }
    }
  }
}

/// "3 unread", pointing at the nearest unread chat out of view. With a bottom bar it sits in it,
/// between the buttons; elsewhere it floats over the list.
struct InboxUnreadChip: View {
  let count: Int
  let above: Bool
  let jump: () -> Void
  var body: some View {
    Button(action: jump) {
      HStack(spacing: 8) {
        Text("\(count) unread").monospacedDigit()
        Image(systemName: above ? "chevron.up" : "chevron.down")
          .font(.system(size: 13, weight: .semibold))
      }
      .font(.system(size: 15, weight: .medium))
      .foregroundStyle(.white).lineLimit(1).fixedSize()
      .padding(.horizontal, 16)
      .frame(height: InboxUnreadOverlay.chipHeight)
      .background(NativePalette.color("106ED3", "106ED3"), in: Capsule())
      .overlay {
        Capsule().strokeBorder(
          LinearGradient(colors: [Color(hex: "27A6FF"), Color(hex: "177FE8"), Color(hex: "1D89F9")],
            startPoint: .top, endPoint: .bottom), lineWidth: 0.7)
          .shadow(color: Color(hex: "008EFF").opacity(0.45), radius: 1)
      }
      // Shadow the opaque capsule as one layer, keeping its blue uniform
      // around the text instead of applying a shadow to each label separately.
      .compositingGroup()
      .shadow(color: .black.opacity(0.16), radius: 4, y: 2)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(count) unread \(above ? "above" : "below")")
    .accessibilityHint("Scroll to the nearest unread conversation")
    .accessibilityIdentifier(above ? "inbox-unread-above" : "inbox-unread-below")
  }
}
