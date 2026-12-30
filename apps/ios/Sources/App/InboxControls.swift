import SwiftUI

/// Sidebar dimensions measured from the supplied 3× reference captures.
enum SidebarMetrics {
  static let width: CGFloat = 280
  static let leading: CGFloat = 20
  static let trailing: CGFloat = 13
  static let accountSize: CGFloat = 32
  static let accountGap: CGFloat = 10
  static let accountFont: CGFloat = 18
  static let pluginSize: CGFloat = 16
  static let pluginOverlap: CGFloat = 4
  static let pluginPadding: CGFloat = 13
  static let capsuleHeight: CGFloat = 38
  static let rowHeight: CGFloat = 86
  static let rowLeading: CGFloat = 20
  static let rowTrailing: CGFloat = 20
  static let avatarSize: CGFloat = 46
  /// Shared robot vectors include empty space around their silhouette. Keep
  /// the 46-point layout slot while matching its visible artwork to that slot.
  static let avatarArtworkScale: CGFloat = 4 / 3
  static let avatarGap: CGFloat = 16
  static let selectionInset: CGFloat = 12
  static let selectionVerticalInset: CGFloat = 3
  static let selectionRadius: CGFloat = 12
  /// The inner display has no top toolbar in landscape. Keep the first
  /// selection card inside the physical display's rounded corner.
  static let landscapeTopClearance: CGFloat = 16
  static let pressedScale: CGFloat = 0.965
  static let searchGlyph: CGFloat = 18
  static let addGlyph: CGFloat = 16
  static let toolbarTrailing: CGFloat = 19
  static let toolbarTop: CGFloat = 2
  static let footerBottom: CGFloat = 18
  static let unreadBottom: CGFloat = 40
  /// How far up from the footer's base rows are fully gone: the footer's own top, or the top of
  /// the unread chip floating above it. Then the distance they take to go.
  static let footerClear: CGFloat = 50
  static let unreadClear: CGFloat = 97
  static let footerFade: CGFloat = 64
}

/// The same unread affordance is used on the full inbox and the persistent sidebar.
struct UnreadPill: View {
  let count: Int
  var isSidebar = false
  var action: () -> Void
  var body: some View {
    Button(action: action) {
      HStack(spacing: 7) {
        if isSidebar {
          Text("\(count) unread").font(.system(size: 15))
        } else {
          Text("\(count) unread").monospacedDigit()
        }
        Image(systemName: "chevron.down").font(.system(size: isSidebar ? 14 : 13, weight: isSidebar ? .medium : .semibold))
      }.font(.system(size: 16)).foregroundStyle(.white)
        .padding(.horizontal, isSidebar ? 12 : 14).frame(height: isSidebar ? SidebarMetrics.capsuleHeight : 36)
        .modifier(UnreadGlass()).frame(minHeight: 44)
    }.buttonStyle(.plain).accessibilityLabel("\(count) unread " + (count == 1 ? "conversation" : "conversations"))
      .accessibilityHint("Scroll to the next unread conversation")
  }
}

struct MarketplaceShortcut: View {
  @Environment(AppStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var compact = false
  var revision = 0
  var expandedWidth: CGFloat?
  var onExpansionChange: (Bool) -> Void = { _ in }
  var action: () -> Void
  @State private var hovered = false
  private var installed: [SidebarPlugin] { store.state.sidebarPlugins ?? [] }
  private var installationDescription: String {
    guard store.state.sidebarPlugins != nil else { return "Checking installed apps" }
    let count = "\(installed.count) " + (installed.count == 1 ? "app" : "apps")
    return store.sidebarPluginsVerified ? count + " installed" : count + " saved; checking for updates"
  }
  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        if compact && hovered {
          Text("Connect apps").font(.system(size: 15)).lineLimit(1)
            .transition(.opacity.combined(with: .scale(scale: 0.94)))
        }
        if compact {
          PluginMarkStack(plugins: installed.prefix(3).map(\.artwork), showsAdd: !hovered)
        } else {
          MarketplaceMark().frame(width: 23, height: 23)
        }
      }.padding(.horizontal, compact ? SidebarMetrics.pluginPadding : 0)
        .frame(minWidth: 44, minHeight: compact ? SidebarMetrics.capsuleHeight : 44)
        .frame(width: compact && hovered ? expandedWidth : nil)
        .modifier(MarketplaceGlass(compact: compact))
        .frame(height: 44).contentShape(Rectangle())
    }.buttonStyle(.plain)
      .onHover { inside in
        guard compact, expandedWidth != nil else { return }
        withAnimation(reduceMotion ? nil : .spring(response: 0.48, dampingFraction: 0.82)) {
          hovered = inside
          onExpansionChange(inside)
        }
      }
      .accessibilityElement(children: .ignore).accessibilityAddTraits(.isButton).accessibilityLabel(
        "Marketplace"
      )
      .accessibilityIdentifier("marketplace-button")
      .accessibilityValue(
        compact ? installationDescription : ""
      )
      .task(id: revision) {
        guard compact else { return }
        await store.refreshSidebarPlugins()
      }
  }
}

/// Installed plugins overlap like a facepile: each mark cuts a gap out of the one beneath
/// it, so the stack reads cleanly on any background without outlines or shadows.
struct PluginMarkStack: View {
  let plugins: [JSON]
  var showsAdd = true
  var size = SidebarMetrics.pluginSize
  var overlap = SidebarMetrics.pluginOverlap
  var gap: CGFloat = 1.25
  private var count: Int { plugins.count + (showsAdd ? 1 : 0) }
  var body: some View {
    HStack(spacing: -overlap) {
      ForEach(0..<count, id: \.self) { index in
        Group {
          if index < plugins.count {
            PluginCatalogMark(plugin: plugins[index], fallback: nil, size: size, allowsRemoteArtwork: false)
          } else {
            PluginAddTile(size: size)
          }
        }.mask { if index < count - 1 { cutout } else { Rectangle() } }
      }
    }.accessibilityHidden(true)
  }
  private var cutout: some View {
    ZStack(alignment: .topLeading) {
      Rectangle()
      RoundedRectangle(cornerRadius: size * 0.25 + gap, style: .continuous)
        .frame(width: size + gap * 2, height: size + gap * 2)
        .offset(x: size - overlap - gap, y: -gap)
        .blendMode(.destinationOut)
    }.frame(width: size, height: size, alignment: .topLeading).compositingGroup()
  }
}

/// An empty slot rather than another app tile, so the stack ends in an action.
struct PluginAddTile: View {
  @Environment(\.colorScheme) private var colorScheme
  let size: CGFloat
  var body: some View {
    let dark = colorScheme == .dark
    Image(systemName: "plus").font(.system(size: size * 0.6, weight: .medium))
      .foregroundStyle(dark ? Color.white.opacity(0.62) : Color.black.opacity(0.45))
      .frame(width: size, height: size)
      .background(
        dark ? Color.white.opacity(0.08) : Color.black.opacity(0.04),
        in: RoundedRectangle(cornerRadius: size * 0.25, style: .continuous))
      .overlay(PluginTileRim(size: size))
  }
}

/// The inbox shows the server in place of the account (an OpenTeam server has one account), with
/// a dot for its connection. The expanded sidebar draws it without an outer glass button.
struct ServerMark: View {
  var connection: ServerConnection
  var size: CGFloat = SidebarMetrics.accountSize
  /// The expanded sidebar's disc sits on material; the toolbar and rail discs use a flat tint.
  var material = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dimmed = false
  private var dotColor: Color {
    switch connection {
    case .connected: NativePalette.color("22C55E", "4ADE80")
    case .reconnecting: NativePalette.color("F59E0B", "FBBF24")
    case .connecting: NativePalette.color("A3A3A3", "737373")
    }
  }
  var body: some View {
    let dot = (size * 0.3).rounded()
    Image(systemName: "server.rack")
      .font(.system(size: size * 0.42, weight: .regular))
      .foregroundStyle(NativePalette.muted)
      .frame(width: size, height: size)
      .background {
        if material {
          Circle().fill(NativePalette.color("E5E5E8", "2D2C31").opacity(0.75))
            .background(.ultraThinMaterial, in: Circle())
        } else {
          Circle().fill(NativePalette.muted.opacity(0.13))
        }
      }
      .overlay(alignment: .bottomTrailing) {
        Circle().fill(dotColor).frame(width: dot, height: dot)
          .opacity(dimmed ? 0.45 : 1)
          .padding(1.5).background(Circle().fill(NativePalette.background))
          .offset(x: 2, y: 2)
          .accessibilityIdentifier("server-connection-dot")
      }
      .animation(.easeOut(duration: 0.24), value: connection)
      .task(id: connection) {
        dimmed = false
        // Reconnecting breathes like the desktop dot; other states hold still.
        guard connection == .reconnecting, !reduceMotion else { return }
        while !Task.isCancelled {
          withAnimation(.easeInOut(duration: 0.8)) { dimmed.toggle() }
          try? await Task.sleep(for: .milliseconds(800))
        }
      }
      .accessibilityHidden(true)
  }
}

/// Keep the sidebar's shallow capsule independent of the 44-point Duo rail controls.
private struct MarketplaceGlass: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  var compact: Bool
  @ViewBuilder func body(content: Content) -> some View {
    if compact {
      // A fixed neutral fill and rim keep this small capsule consistent across
      // iOS versions; system glass adds a much brighter outline on iOS 27.
      content
        .background {
          Capsule().fill(
            LinearGradient(
              colors: scheme == .dark
                ? [Color(hex: "3B3B3B"), Color(hex: "303030")]
                : [.white, Color(hex: "F7F7F7")],
              startPoint: .top, endPoint: .bottom))
        }
        .overlay {
          if scheme == .light {
            Capsule().strokeBorder(.black.opacity(0.14), lineWidth: 0.5).allowsHitTesting(false)
          } else {
            Capsule().strokeBorder(
              LinearGradient(colors: [.white.opacity(0.20), .white.opacity(0.08), .white.opacity(0.10)],
                startPoint: .top, endPoint: .bottom), lineWidth: 0.6).allowsHitTesting(false)
          }
        }
        .shadow(color: .black.opacity(scheme == .light ? 0.035 : 0.12), radius: 8, y: 3)
    } else { content.nativeInboxGlass() }
  }
}

private struct MarketplaceMark: View {
  var body: some View {
    GeometryReader { geometry in
      let side = geometry.size.width * 0.38
      let gap = geometry.size.width * 0.14
      VStack(spacing: gap) {
        HStack(spacing: gap) { tile(side); tile(side) }
        HStack(spacing: gap) {
          tile(side)
          Image(systemName: "plus").font(.system(size: side + 2, weight: .semibold))
            .frame(width: side, height: side)
        }
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }.accessibilityHidden(true)
  }
  private func tile(_ side: CGFloat) -> some View {
    RoundedRectangle(cornerRadius: 1.5).strokeBorder(lineWidth: 1.8).frame(width: side, height: side)
  }
}

private struct UnreadGlass: ViewModifier {
  private let tint = Color(red: 0, green: 122 / 255, blue: 1)
  func body(content: Content) -> some View {
    if #available(iOS 26, *) {
      // Keep the blue overlay independent of the system's tint strength, which
      // differs between iOS 26 and 27. The live backdrop still refracts through it.
      content.background(tint.opacity(0.86), in: Capsule())
        .glassEffect(.clear.interactive(), in: Capsule())
        .overlay {
          Capsule().strokeBorder(.white.opacity(0.24), lineWidth: 0.5).allowsHitTesting(false)
        }
    } else {
      content.background(tint.opacity(0.78), in: Capsule())
        .background(.regularMaterial, in: Capsule())
    }
  }
}

/// The footer blurs the live list through a transparent material. Its mask affects
/// the backdrop, leaving the rows available for the glass controls to refract.
struct SidebarFooterFade: View {
  static let canvas = NativePalette.color("F7F7F7", "1C1C1C")
  var body: some View {
    SidebarBackdropBlur()
      .overlay {
        // Settle into the sidebar's exact canvas color. The material alone
        // lifts dark footers to gray, unlike the supplied reference.
        LinearGradient(stops: [
          .init(color: .clear, location: 0),
          .init(color: Self.canvas.opacity(0.75), location: 0.42),
          .init(color: Self.canvas, location: 0.82),
          .init(color: Self.canvas, location: 1),
        ], startPoint: .top, endPoint: .bottom)
      }
      .mask {
        LinearGradient(stops: [
          .init(color: .clear, location: 0),
          .init(color: .black.opacity(0.12), location: 0.22),
          .init(color: .black.opacity(0.65), location: 0.58),
          .init(color: .black, location: 1),
        ], startPoint: .top, endPoint: .bottom)
      }
      .allowsHitTesting(false).accessibilityHidden(true)
  }
}

private struct SidebarBackdropBlur: UIViewRepresentable {
  func makeUIView(context: Context) -> UIVisualEffectView {
    let view = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterial))
    view.isUserInteractionEnabled = false
    return view
  }
  func updateUIView(_ view: UIVisualEffectView, context: Context) {}
}

/// Clear glass preserves the reference's dark charcoal fill and the native rim.
/// Regular glass on Duo brightens these controls beyond the supplied captures.
private struct InboxControlGlass: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  @Environment(\.sideChrome) private var sideChrome
  func body(content: Content) -> some View {
    if sideChrome != nil {
      content.modifier(RailControlGlass())
    } else if #available(iOS 26, *), scheme == .dark {
      content.glassEffect(.clear.tint(Color(white: 0.22).opacity(0.65)).interactive(), in: Capsule())
    } else {
      content.nativeGlass()
    }
  }
}

extension View {
  func nativeInboxGlass() -> some View { modifier(InboxControlGlass()) }
}

struct InboxChromeButton: View {
  var title: String
  var symbol: String
  var pointSize: CGFloat = 21
  var action: () -> Void
  var body: some View {
    Button(action: action) {
      icon
        .foregroundStyle(NativePalette.text).frame(width: 44, height: 44)
        .nativeInboxGlass().contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(title)
  }
  @ViewBuilder private var icon: some View {
    if symbol == "sidebar.left" {
      ZStack(alignment: .leading) {
        RoundedRectangle(cornerRadius: 1.5).strokeBorder(lineWidth: 1.8)
        Rectangle().frame(width: 6)
      }.frame(width: 19, height: 15)
        .clipShape(RoundedRectangle(cornerRadius: 1.5))
    } else {
      Image(systemName: symbol).font(.system(size: pointSize))
    }
  }
}
