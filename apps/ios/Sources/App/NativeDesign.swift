import SwiftUI

/// Shared app colors. Solid surfaces come from the supplied Grok Bot captures;
/// native materials and semantic status colors still adapt to system accessibility.
enum NativePalette {
  static func color(_ light: String, _ dark: String) -> Color {
    Color(
      uiColor: UIColor { traits in
        let value = UInt64((traits.userInterfaceStyle == .dark ? dark : light), radix: 16) ?? 0
        return UIColor(
          red: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255,
          blue: CGFloat(value & 255) / 255, alpha: 1)
      })
  }
  static let background = color("FCFCFC", "141414")
  static let surface = color("F2F2F2", "202020")
  static let text = color("000000", "FFFFFF")
  static let onPrimary = color("FFFFFF", "000000")
  static let muted = color("8E8E8E", "8E8E93")
  static let faint = color("BFBFBF", "666666")
  // Chat labels are translucent in the reference, so their color follows the
  // glass beneath them rather than staying the same grey on every surface.
  static let chatMuted = chatLabel(alpha: 0.6, light: "8E8E8E")
  static let chatFaint = chatLabel(alpha: 0.3, light: "BFBFBF")
  // The input caret stays blue even with the app's monochrome chrome accent.
  // Dark value sampled across idle typing frames in the supplied recording.
  static let chatInsertion = color("016CEC", "395FF1")
  private static func chatLabel(alpha: CGFloat, light: String) -> Color {
    Color(
      uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
          ? UIColor(red: 235 / 255, green: 235 / 255, blue: 245 / 255, alpha: alpha)
          : UIColor(color(light, light))
      })
  }
  static let assistant = surface
  static let user = Color(uiColor: UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(white: 245 / 255, alpha: 0.18) : UIColor(white: 28 / 255, alpha: 1)
  })
  static let userText = color("FFFFFF", "F5F5F5")
  static let separator = color("E4E4E4", "343434")
  /// The conversation list's column beside a chat, and its open conversation's card.
  static let sidebar = color("F5F5F6", "181819")
  static let sidebarSelection = color("FFFFFF", "343336")
  static let code = color("E5E5E5", "2C2C2C")
  static let selection = code
  // Reference action fill: RGB 1/108/236. iOS 26's default blue is brighter.
  static let link = color("016CEC", "016CEC")
  static let toggle = Color(uiColor: .systemGreen)
  static let receiptCheck = color("347D5B", "559978")
  static let inboxUnread = color("0E6DD2", "0E6DD2")
  static let widgetDanger = color("C83A3A", "F48182")
  static let destructive = Color(uiColor: .systemRed)
  static let warning = Color(uiColor: .systemOrange)

  /// Send the same resolved colors to the offline document renderer. A WebView
  /// cannot inherit SwiftUI's foreground style, including a light user bubble.
  static func documentColors(dark: Bool) -> [String: String] {
    let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
    func css(_ color: Color) -> String {
      var r: CGFloat = 0
      var g: CGFloat = 0
      var b: CGFloat = 0
      var a: CGFloat = 0
      UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
      return String(
        format: "#%02X%02X%02X", Int((r * 255).rounded()),
        Int((g * 255).rounded()), Int((b * 255).rounded()))
    }
    return [
      "text": css(text), "muted": css(muted), "separator": css(separator),
      "code": css(code), "link": css(link),
      "list-marker": dark ? "rgba(235,235,245,0.3)" : "rgba(60,60,67,0.34)",
    ]
  }
}

/// Use one palette for custom sheets and native grouped settings, rather than
/// silently reverting to UIKit's different grouped backgrounds on deeper pages.
struct NativeForm<Content: View>: View {
  var rowInsets: EdgeInsets? = nil
  @ViewBuilder var content: Content
  var body: some View {
    Form {
      NativeGroupedSections { content }
        .listRowInsets(rowInsets)
        .modifier(SettingsFormMargins())
    }.modifier(NativeGroupedStyle()).scrollContentBackground(.hidden).nativeCanvas()
  }
}

struct NativeList<Content: View>: View {
  @ViewBuilder var content: Content
  var body: some View {
    List {
      NativeGroupedSections { content }
    }.modifier(NativeGroupedStyle()).scrollContentBackground(.hidden).nativeCanvas()
  }
}

/// Settings keep the reference's compact, outlined cards on both Duo displays.
/// Rebuilding only the section backgrounds preserves native list interactions.
enum SettingsStyle {
  static let background = NativePalette.color("F2F2F7", "1C1C1C")
  static let surface = NativePalette.color("FFFFFF", "272629")
  static let border = NativePalette.color("E4E4E8", "333235")
  static let separator = NativePalette.color("E4E4E8", "333235")
}

private struct NativeGroupedSections<Content: View>: View {
  @Environment(\.settingsStyle) private var settingsStyle
  @ViewBuilder var content: Content
  var body: some View {
    if settingsStyle {
      ForEach(sections: content) { section in
        Section {
          ForEach(subviews: section.content) { row in
            // A separator starts and ends with its row's content, so a short row needs the full width.
            row.frame(maxWidth: .infinity, alignment: .leading).listRowBackground(SettingsRowBackground(
              first: row.id == section.content.first?.id,
              last: row.id == section.content.last?.id))
              .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
              .alignmentGuide(.listRowSeparatorTrailing) { $0[.trailing] + 18 }
          }
        } header: {
          section.header.font(.system(size: 13)).textCase(nil)
            .foregroundStyle(NativePalette.faint)
        } footer: {
          section.footer.foregroundStyle(NativePalette.muted)
        }
      }.listRowSeparatorTint(SettingsStyle.separator).listSectionSeparator(.hidden)
    } else {
      content.listRowBackground(NativePalette.surface)
        .listRowSeparatorTint(NativePalette.separator)
    }
  }
}

private struct NativeGroupedStyle: ViewModifier {
  @Environment(\.settingsStyle) private var settingsStyle
  func body(content: Content) -> some View {
    if settingsStyle {
      content.listStyle(.grouped).modifier(SettingsSideInsets()).listSectionSpacing(28)
        .environment(\.defaultMinListRowHeight, 51)
        .softTopScrollEdge()
    } else { content }
  }
}

/// A form keeps its own section margins whatever its list style, which would set its cards
/// further in than the list pages' beside it.
private struct SettingsFormMargins: ViewModifier {
  @Environment(\.settingsStyle) private var settingsStyle
  func body(content: Content) -> some View {
    if settingsStyle, #available(iOS 26, *) {
      content.listSectionMargins(.horizontal, 0)
    } else { content }
  }
}

/// Cards keep 16 points from a screen edge. Beside a vertical bar, as on iPhone Duo's outer
/// display, they run up to the bar, and the list itself ends there so a row lifted for
/// reordering never slides underneath it.
private struct SettingsSideInsets: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 27.1, *) {
      content.modifier(SettingsBarAwareInsets())
    } else {
      content.safeAreaPadding(.horizontal, 16)
    }
  }
}

@available(iOS 27.1, *)
private struct SettingsBarAwareInsets: ViewModifier {
  @Environment(\.toolbarVerticalEdge) private var edge
  func body(content: Content) -> some View {
    content
      .safeAreaPadding(.leading, edge == .leading ? 0 : 16)
      .safeAreaPadding(.trailing, edge == .trailing ? 0 : 16)
      // Any padding on an edge keeps a list from extending into that edge's safe area.
      .padding(.leading, edge == .leading ? 1 : 0)
      .padding(.trailing, edge == .trailing ? 1 : 0)
  }
}

private struct SettingsRowBackground: View {
  let first: Bool
  let last: Bool
  private let radius: CGFloat = 20
  var body: some View {
    UnevenRoundedRectangle(
      topLeadingRadius: first ? radius : 0, bottomLeadingRadius: last ? radius : 0,
      bottomTrailingRadius: last ? radius : 0, topTrailingRadius: first ? radius : 0
    ).fill(SettingsStyle.surface).overlay {
      // Draw only the outside of each section. List owns the inset separators.
      GeometryReader { geometry in
        Path { path in
          let left: CGFloat = 0.5
          let right = geometry.size.width - 0.5
          let top: CGFloat = 0.5
          let bottom = geometry.size.height - 0.5
          path.move(to: CGPoint(x: left, y: last ? bottom - radius : geometry.size.height))
          path.addLine(to: CGPoint(x: left, y: first ? top + radius : 0))
          if first {
            path.addArc(center: CGPoint(x: left + radius, y: top + radius), radius: radius,
              startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
            path.addLine(to: CGPoint(x: right - radius, y: top))
            path.addArc(center: CGPoint(x: right - radius, y: top + radius), radius: radius,
              startAngle: .degrees(270), endAngle: .degrees(0), clockwise: false)
          } else { path.move(to: CGPoint(x: right, y: 0)) }
          path.addLine(to: CGPoint(x: right, y: last ? bottom - radius : geometry.size.height))
          if last {
            path.addArc(center: CGPoint(x: right - radius, y: bottom - radius), radius: radius,
              startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
            path.addLine(to: CGPoint(x: left + radius, y: bottom))
            path.addArc(center: CGPoint(x: left + radius, y: bottom - radius), radius: radius,
              startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
          }
        }.stroke(SettingsStyle.border, lineWidth: 1)
      }
    }
  }
}

struct NativeGlass: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  var radius: CGFloat = 22
  var darkTint: Double = 0.11
  func body(content: Content) -> some View {
    // Regular glass diffuses the scrolling backdrop. Match the measured dark
    // resting fill over #141414, but let iOS draw its adaptive rim;
    // an extra white outline makes dark controls look flat and too bright.
    if #available(iOS 26, *) {
      content.glassEffect(
        (scheme == .dark
          ? Glass.regular.tint(.white.opacity(darkTint))
          : Glass.regular.tint(.black.opacity(0.025))).interactive(),
        in: RoundedRectangle(cornerRadius: radius)
      ).overlay {
        if scheme == .light {
          RoundedRectangle(cornerRadius: radius)
            .strokeBorder(.black.opacity(0.12), lineWidth: 0.5)
            .allowsHitTesting(false)
        }
      }
    } else {
      content.background(.regularMaterial, in: RoundedRectangle(cornerRadius: radius))
        .shadow(color: .black.opacity(0.08), radius: 10, y: 4)
    }
  }
}

/// A neutral tint keeps clear glass from whitening bright messages behind it.
/// Calibrated against both empty-canvas and scrolling-content reference frames;
/// tint alpha is not the opacity of the material itself.
/// The light tint preserves black-label contrast without the regular material's
/// opaque frosting as a dark user bubble passes behind the header.
struct NativeChatGlass: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  var radius: CGFloat = 22
  var regularInLightMode = false
  func body(content: Content) -> some View {
    if scheme == .light && regularInLightMode {
      content.modifier(NativeGlass(radius: radius))
    } else if #available(iOS 26, *) {
      content.glassEffect(
        (scheme == .dark
          ? Glass.clear.tint(Color(white: 55 / 255).opacity(0.5))
          : Glass.clear.tint(Color(white: 239 / 255).opacity(0.25))).interactive(),
        in: RoundedRectangle(cornerRadius: radius)
      ).overlay {
        if scheme == .light {
          RoundedRectangle(cornerRadius: radius)
            .strokeBorder(.black.opacity(0.12), lineWidth: 0.5).allowsHitTesting(false)
        }
      }.shadow(color: scheme == .light ? .black.opacity(0.06) : .clear, radius: 12, y: 3)
    } else {
      content.modifier(NativeGlass(radius: radius))
    }
  }
}

/// The original chat and conversation list fade the canvas behind their floating
/// controls. Keeping this separate from the glass avoids changing material
/// opacity as content scrolls.
private struct ChromeFade: View {
  @Environment(\.colorScheme) private var scheme
  @Environment(\.canvasColor) private var inheritedCanvas
  var edge: VerticalEdge
  var canvasOverride: Color? = nil
  private var canvas: Color { canvasOverride ?? inheritedCanvas }
  var body: some View {
    LinearGradient(
      stops: [
        .init(color: canvas, location: 0),
        .init(
          color: canvas.opacity(edge == .top ? 0.85 : 0.9),
          location: edge == .top ? 0.20 : 0.18),
        .init(
          color: canvas.opacity(
            edge == .top ? 0.48 : 0.35),
          location: edge == .top ? 0.55 : 0.65),
        // Both themes fade before the floating header, independently of its glass.
        .init(
          color: canvas.opacity(edge == .top ? 0.04 : 0),
          location: edge == .top ? 0.85 : 1),
        .init(color: canvas.opacity(0), location: 1),
      ],
      startPoint: edge == .top ? .top : .bottom,
      endPoint: edge == .top ? .bottom : .top
    ).background {
      // GrokBot also blurs history progressively beneath its header. UIKit's
      // scroll-edge pocket switches light-mode header glass to its dark
      // appearance over dark bubbles, and system materials tint the empty
      // canvas; a masked untinted blur leaves both unchanged.
      if edge == .top {
        BackdropBlur(style: scheme == .dark ? .dark : .light).mask {
          LinearGradient(
            stops: [
              .init(color: .black, location: 0),
              .init(color: .clear, location: 0.8),
            ],
            startPoint: .top, endPoint: .bottom)
        }
      }
    }.allowsHitTesting(false).accessibilityHidden(true)
  }
}

/// Blurs and fades the full-width inbox beneath its floating bottom bar. The blur
/// is complete before the bar, so names never show sharp behind its buttons, and
/// the canvas color settles over it toward the edge of the screen.
struct InboxBottomFade: View {
  /// Where the blur is complete, down from the top of the fade.
  static let settled: CGFloat = 0.46
  @Environment(\.colorScheme) private var scheme
  private let canvas = NativePalette.background
  var body: some View {
    BackdropBlur(style: scheme == .dark ? .dark : .light)
      .overlay {
        LinearGradient(
          stops: [
            .init(color: canvas.opacity(0), location: 0),
            // Strong early, or a bright robot blurs into a colored cloud wider than itself.
            .init(color: canvas.opacity(0.72), location: 0.28),
            .init(color: canvas.opacity(0.93), location: Self.settled),
            .init(color: canvas, location: 0.62),
          ], startPoint: .top, endPoint: .bottom)
      }
      .mask {
        LinearGradient(
          stops: [
            .init(color: .clear, location: 0),
            .init(color: .black.opacity(0.4), location: 0.18),
            .init(color: .black.opacity(0.9), location: 0.36),
            .init(color: .black, location: Self.settled),
          ], startPoint: .top, endPoint: .bottom)
      }
      .allowsHitTesting(false).accessibilityHidden(true)
  }
}

private struct BackdropBlur: UIViewRepresentable {
  var style: UIBlurEffect.Style
  func makeUIView(context: Context) -> UIVisualEffectView {
    let view = UIVisualEffectView(effect: UIBlurEffect(style: style))
    view.isUserInteractionEnabled = false
    return view
  }
  func updateUIView(_ view: UIVisualEffectView, context: Context) {
    view.effect = UIBlurEffect(style: style)
  }
}

/// Duo's side status area leaves the top safe area available for the header.
/// A native top bar instead follows UIKit's lower toolbar guide there.
private struct FloatingTopBar<Bar: View>: ViewModifier {
  @Environment(\.usesTopToolbarGuide) private var usesToolbarGuide
  var bar: Bar
  func body(content: Content) -> some View {
    if #available(iOS 26, *), usesToolbarGuide {
      content.safeAreaBar(edge: .top, spacing: 0) { bar }
    } else {
      content.safeAreaInset(edge: .top, spacing: 0) { bar }
    }
  }
}

/// GrokBot's conversation list uses the chat's fade beneath its header. The
/// system soft scroll edge hides rows much sooner, so it is disabled here.
private struct FadingTopBar<Bar: View>: ViewModifier {
  var bar: Bar
  var canvas: Color? = nil
  var showsFade = true
  @State private var barHeight: CGFloat = 0
  func body(content: Content) -> some View {
    if #available(iOS 26, *) {
      GeometryReader { viewport in
        content
          .overlay(alignment: .top) {
            // Match the chat's fade, measured from the top of the screen.
            ChromeFade(edge: .top, canvasOverride: canvas).opacity(showsFade ? 1 : 0)
              .animation(.easeOut(duration: 0.18), value: showsFade)
              .frame(height: viewport.safeAreaInsets.top + 104)
              .offset(y: -viewport.safeAreaInsets.top - barHeight)
          }
          .modifier(FloatingTopBar(bar:
            bar.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }))
          .scrollEdgeEffectHidden(true, for: .top)
      }
    } else {
      content.safeAreaInset(edge: .top, spacing: 0) { bar }
    }
  }
}

// The share extension compiles this file; app-only pieces use UIApplication.shared or
// the app's gestures, which it cannot.
#if !SHARE_EXTENSION
extension EnvironmentValues {
  @Entry var composerBottomSafeArea: CGFloat = 0
}

private struct ChatFloatingBars<Top: View, Bottom: View>: ViewModifier {
  var top: Top
  var bottom: Bottom
  @State private var topBarHeight: CGFloat = 0
  func body(content: Content) -> some View {
    // Let iOS move the inset with the keyboard, including prediction-bar and
    // hardware/floating-keyboard changes. The composer keeps one stable layout.
    GeometryReader { viewport in
      let bottomSafeArea = viewport.safeAreaInsets.bottom
      if #available(iOS 26, *) {
        content
          .overlay(alignment: .top) {
            ChromeFade(edge: .top)
              .frame(height: viewport.safeAreaInsets.top + 104)
              // Duo adds clearance above its controls. Include the complete
              // header so the fade still reaches the top of the viewport.
              .offset(y: -viewport.safeAreaInsets.top - topBarHeight)
          }
          .modifier(FloatingTopBar(bar:
            top.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { topBarHeight = $0 }))
          // The composer needs a stable native inset while becoming first
          // responder. The iOS 26 scroll-pocket bar can relinquish its editor
          // during the first keyboard transition.
          .safeAreaInset(edge: .bottom, spacing: 0) {
            bottom.environment(\.composerBottomSafeArea, bottomSafeArea)
              .background(alignment: .bottom) { ComposerUnderlay(bottomSafeArea: bottomSafeArea) }
          }
          .scrollEdgeEffectHidden()
      } else {
        content.safeAreaInset(edge: .top, spacing: 0) { top }
          .safeAreaInset(edge: .bottom, spacing: 0) {
            bottom.environment(\.composerBottomSafeArea, bottomSafeArea)
              .background(alignment: .bottom) { ComposerUnderlay(bottomSafeArea: bottomSafeArea) }
          }
      }
    }
  }
}

/// The transcript continues beneath the composer and the keyboard, so rows
/// already laid out there are uncovered rather than built when the keyboard
/// leaves. Fade it before it passes under the composer, and hide it below.
private struct ComposerUnderlay: View {
  var bottomSafeArea: CGFloat
  var body: some View {
    // Sizing this to the short bar leaves bright scrolling glyphs behind the
    // glass; the reference fade begins above the bar.
    GeometryReader { composer in
      ChromeFade(edge: .bottom)
        .frame(width: composer.size.width, height: max(100, composer.size.height + 56))
        .background(alignment: .bottom) {
          // Continue the opaque endpoint through the keyboard and the
          // home-indicator area so content cannot reappear below the gradient.
          NativePalette.background
            .frame(height: bottomSafeArea)
            .offset(y: bottomSafeArea)
        }
        .frame(width: composer.size.width, height: composer.size.height, alignment: .bottom)
        .offset(y: min(24, bottomSafeArea))
    }.allowsHitTesting(false)
  }
}
#endif
extension View {
  func nativeChatGlass(radius: CGFloat = 22, regularInLightMode: Bool = false) -> some View {
    modifier(NativeChatGlass(radius: radius, regularInLightMode: regularInLightMode))
  }
  #if !SHARE_EXTENSION
  func chatFloatingBars<Top: View, Bottom: View>(
    @ViewBuilder top: () -> Top, @ViewBuilder bottom: () -> Bottom
  ) -> some View {
    modifier(ChatFloatingBars(top: top(), bottom: bottom()))
  }
  #endif
  func fadingTopBar<Bar: View>(canvas: Color? = nil, showsFade: Bool = true,
    @ViewBuilder _ bar: () -> Bar) -> some View {
    modifier(FadingTopBar(bar: bar(), canvas: canvas, showsFade: showsFade))
  }
  #if !SHARE_EXTENSION
  func dismissKeyboardOnTap() -> some View {
    simultaneousGesture(
      TapGesture().onEnded {
        UIApplication.shared.sendAction(
          #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
      })
  }
  #endif
  /// Extend only the page color under the keyboard's transparent rounded corners.
  /// Content continues to avoid the keyboard, keeping fields and controls reachable.
  func nativeCanvas() -> some View {
    modifier(NativeCanvas())
  }

  func nativeGlass(radius: CGFloat = 22, darkTint: Double = 0.11) -> some View {
    modifier(NativeGlass(radius: radius, darkTint: darkTint))
  }
  @ViewBuilder
  func floatingBar<Content: View>(
    edge: VerticalEdge, @ViewBuilder content: () -> Content
  ) -> some View {
    if #available(iOS 26, *) {
      // Register custom controls with the system scroll edge. This supplies the
      // native soft fade without a full-width painted background or gradient.
      safeAreaBar(edge: edge, spacing: 0, content: content)
        .scrollEdgeEffectStyle(.soft, for: edge == .top ? .top : .bottom)
    } else {
      safeAreaInset(edge: edge, spacing: 0, content: content)
    }
  }
  /// The system's soft fade under a top bar, for lists whose rows scroll beneath bar buttons.
  @ViewBuilder func softTopScrollEdge() -> some View {
    if #available(iOS 26, *) {
      scrollEdgeEffectStyle(.soft, for: .top)
    } else {
      self
    }
  }
  @ViewBuilder func topScrollEdgeHidden(_ hidden: Bool) -> some View {
    if #available(iOS 26, *) {
      scrollEdgeEffectHidden(hidden, for: .top)
    } else {
      self
    }
  }
  /// Grouped cards' side margins. Section margins stay inside the safe area, so
  /// cards end before a side bar like iPhone Duo's; scroll content margins don't.
  @ViewBuilder func listCardMargins(_ length: CGFloat) -> some View {
    if #available(iOS 26, *) {
      listSectionMargins(.horizontal, length)
    } else {
      contentMargins(.horizontal, length, for: .scrollContent)
    }
  }
  func referenceSheet() -> some View {
    presentationDetents([.fraction(0.95), .large]).presentationDragIndicator(.hidden)
      .presentationCornerRadius(34).presentationBackground(NativePalette.background)
  }
}

/// The page color behind a screen and its edge fades; a card sets its own.
private struct NativeCanvas: ViewModifier {
  @Environment(\.canvasColor) private var canvas
  func body(content: Content) -> some View { content.background { canvas.ignoresSafeArea() } }
}
extension EnvironmentValues {
  @Entry var canvasColor: Color = NativePalette.background
  @Entry var settingsStyle = false
  /// Extra space above top bars when the status bar sits beside them, as on
  /// iPhone Duo, so their controls line up with the clock like system bars do.
  @Entry var topBarClearance: CGFloat = 0
  @Entry var usesTopToolbarGuide = true
}

struct ChromeButton: View {
  var title: String
  var symbol: String
  var darkTint: Double = 0.11
  var action: () -> Void
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: symbol == "xmark" ? 18 : 21, weight: .regular))
        .frame(width: 44, height: 44).foregroundStyle(NativePalette.text).nativeGlass(
          darkTint: darkTint
        )
        .contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(title)
  }
}

struct ChatChromeButton: View {
  @Environment(\.nativeRailControl) private var nativeRailControl
  var title: String
  var symbol: String
  var symbolSize: CGFloat = 16
  var symbolWeight: Font.Weight = .semibold
  var regularInLightMode = false
  var action: () -> Void
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: symbolSize, weight: symbolWeight))
        .frame(width: 44, height: 44).foregroundStyle(NativePalette.text)
        .modifier(ChatButtonGlass(isRail: nativeRailControl, regularInLightMode: regularInLightMode))
        .contentShape(Circle())
    }.buttonStyle(.plain).accessibilityLabel(title)
  }
}
extension EnvironmentValues {
  @Entry var nativeRailControl = false
}

/// The rail's complete rim is drawn inside the circular hit target. Native
/// glass can cast its shadow outside it without cutting a notch in the edge.
struct RailControlGlass: ViewModifier {
  @Environment(\.colorScheme) private var scheme
  func body(content: Content) -> some View {
    if #available(iOS 26, *) {
      content.glassEffect(
        (scheme == .dark
          ? Glass.clear.tint(Color(white: 0.22).opacity(0.65))
          : Glass.regular.tint(.black.opacity(0.025))).interactive(), in: Circle()
      ).overlay {
        Circle().strokeBorder(scheme == .dark ? .white.opacity(0.1) : .black.opacity(0.12), lineWidth: 0.5)
          .allowsHitTesting(false)
      }
    } else {
      content.background(.regularMaterial, in: Circle())
        .overlay(Circle().strokeBorder(NativePalette.separator, lineWidth: 0.5))
    }
  }
}

private struct ChatButtonGlass: ViewModifier {
  var isRail: Bool
  var regularInLightMode: Bool
  func body(content: Content) -> some View {
    if isRail { content.modifier(RailControlGlass()) }
    else { content.nativeChatGlass(regularInLightMode: regularInLightMode) }
  }
}
struct SheetHeading: View {
  var title = ""
  var close: () -> Void
  var body: some View {
    HStack(spacing: 14) {
      ChromeButton(title: "Close", symbol: "xmark", action: close).accessibilityIdentifier(
        "sheet-close")
      if !title.isEmpty {
        Text(title).font(.body.weight(.medium)).accessibilityAddTraits(.isHeader)
      }
      Spacer()
    }.padding(.horizontal, 16).padding(.vertical, 16)
  }
}
struct PrimaryActionStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.font(.body.weight(.medium))
      .foregroundStyle(enabled ? NativePalette.onPrimary : NativePalette.text)
      .frame(maxWidth: .infinity).padding(.vertical, 12)
      .background(enabled ? NativePalette.text : NativePalette.code, in: Capsule())
      .opacity(configuration.isPressed ? 0.75 : enabled ? 1 : 0.5)
  }
}

/// Restores UIKit's interactive navigation transition when our compact chrome replaces the bar.
#if !SHARE_EXTENSION
struct NativeBackGesture: UIViewControllerRepresentable {
  var shouldBegin: () -> Bool = { true }
  final class Controller: UIViewController, UIGestureRecognizerDelegate {
    var shouldBegin: () -> Bool = { true }
    @MainActor private final class SavedGesture {
      weak var gesture: UIGestureRecognizer?
      weak var delegate: (any UIGestureRecognizerDelegate)?
      let enabled: Bool
      init(_ gesture: UIGestureRecognizer) {
        self.gesture = gesture
        delegate = gesture.delegate
        enabled = gesture.isEnabled
      }
    }
    private var saved: [SavedGesture] = []
    override func viewDidAppear(_ animated: Bool) {
      super.viewDidAppear(animated)
      guard let navigationController else { return }
      for gesture in NavigationBackPriority.gestures(in: navigationController)
      where gesture.delegate !== self {
        saved.append(SavedGesture(gesture))
        gesture.delegate = self
        gesture.isEnabled = true
      }
    }
    override func viewDidDisappear(_ animated: Bool) {
      super.viewDidDisappear(animated)
      restore()
    }
    func restore() {
      for state in saved {
        guard let gesture = state.gesture, gesture.delegate === self else { continue }
        gesture.delegate = state.delegate
        gesture.isEnabled = state.enabled
      }
      saved.removeAll()
    }
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      guard let navigationController, navigationController.viewControllers.count > 1,
        navigationController.transitionCoordinator == nil
      else { return false }
      guard shouldBegin() else { return false }
      // Resign the outgoing page's editor before UIKit begins the interactive
      // pop. Keeping its keyboard attached across nested SwiftUI destinations
      // can leave the returning page with a stale zero keyboard inset.
      navigationController.view.endEditing(true)
      return true
    }
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch)
      -> Bool
    {
      guard let navigationController, navigationController.viewControllers.count > 1 else {
        return false
      }
      // iOS 26 supplies a native content-pop recognizer. Limit it to our edge strip
      // so the transition stays interactive and interior message swipes still reply.
      return NavigationBackPriority.contains(touch, in: navigationController)
    }
    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      guard let navigationController else { return false }
      return gestureRecognizer !== navigationController.interactivePopGestureRecognizer
        && otherGestureRecognizer === navigationController.interactivePopGestureRecognizer
    }
    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      // Give navigation priority over message pans, long presses and attachment
      // taps. Keep the native edge/content recognizers' own ordering acyclic.
      guard let navigationController else { return false }
      return !NavigationBackPriority.gestures(in: navigationController).contains {
        $0 === otherGestureRecognizer
      }
    }
  }
  func makeUIViewController(context: Context) -> Controller { Controller() }
  func updateUIViewController(_ controller: Controller, context: Context) {
    controller.shouldBegin = shouldBegin
  }
  static func dismantleUIViewController(_ controller: Controller, coordinator: ()) {
    controller.restore()
  }
}
#endif
