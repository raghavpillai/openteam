import SwiftUI

/// The skeleton pulse desktop uses: full strength, half, and back, every two seconds.
struct SkeletonPulse: ViewModifier {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dimmed = false
  func body(content: Content) -> some View {
    content
      .opacity(dimmed ? 0.5 : 1)
      .onAppear {
        guard !reduceMotion else { return }
        withAnimation(.easeInOut(duration: 1).repeatForever(autoreverses: true)) { dimmed = true }
      }
  }
}

extension View {
  func skeletonPulse() -> some View { modifier(SkeletonPulse()) }
}

/// A chat opened for the first time on this iPhone, while its history loads: bubbles where an
/// exchange sits, above the composer, instead of a spinner on an empty transcript.
struct ChatSkeletonBubbles: View {
  // Measured from the transcript: 17 pt from the edges, 22 pt lines plus 17 pt of padding,
  // 13 pt between bubbles, bot bubbles up to 324 pt wide.
  private let bubbles: [(user: Bool, width: CGFloat, lines: Int)] = [
    (false, 324, 3), (true, 250, 2), (false, 300, 2), (true, 190, 1), (false, 324, 3), (true, 230, 1),
  ]
  var body: some View {
    GeometryReader { proxy in
      VStack(spacing: 13) {
        Spacer(minLength: 0)
        ForEach(bubbles.indices, id: \.self) { index in
          let bubble = bubbles[index]
          HStack {
            if bubble.user { Spacer(minLength: 0) }
            RoundedRectangle(cornerRadius: 20, style: .continuous)
              .fill(NativePalette.surface)
              .frame(width: min(bubble.width, proxy.size.width - 34),
                height: 17 + 22 * CGFloat(bubble.lines))
            if !bubble.user { Spacer(minLength: 0) }
          }
        }
      }
      .padding(.horizontal, 17).padding(.bottom, 14)
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .bottom)
    }
    .skeletonPulse()
    .allowsHitTesting(false)
    .accessibilityElement()
    .accessibilityLabel("Loading messages")
  }
}

/// What the plugin catalog listed the last time it loaded on this iPhone, so the next opening
/// draws the same sections and rows (redacted) while the catalog loads.
struct PluginCatalogShape: Codable {
  struct Group: Codable {
    var name: String
    var rows: [Row]
  }
  struct Row: Codable {
    var name: String
    var description: String
    var action: String
  }
  var groups: [Group]
  var installed: Int

  private static func key(_ server: String) -> String { "plugin-catalog-shape:" + server }
  static func read(server: String) -> PluginCatalogShape? {
    guard let data = UserDefaults.standard.data(forKey: key(server)) else { return nil }
    return try? JSONDecoder().decode(PluginCatalogShape.self, from: data)
  }
  func save(server: String) {
    if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.key(server)) }
  }
  /// Before the catalog has loaded once: the featured section's usual rows.
  static let placeholder = PluginCatalogShape(
    groups: [Group(name: "Featured", rows: (0..<8).map { index in
      Row(name: ["Email", "GitHub", "Gmail", "Google Calendar", "Google Drive", "Google Maps", "Granola", "Linear"][index],
        description: "Search, read, and manage what this plugin connects, from your bots.", action: "Add")
    })],
    installed: 0)
}
