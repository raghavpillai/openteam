import SwiftUI
import WebKit

/// Complex document content uses iOS WebKit with bundled, offline renderers.
/// Ordinary chat, code and every app control stay native SwiftUI.
struct RichMarkdownView: View {
  let source: String
  var forceDark = false
  var messageTextColor: String? = nil
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric(relativeTo: .body) private var fontSize = 17.0
  @State private var height: CGFloat = 40
  var body: some View {
    if DocumentHeightCache.shared.recentlyFailed(source) {
      // Native inline Markdown keeps emphasis, code and links readable.
      Text(MessageTextCache.inline(source)).font(.body).textSelection(.enabled)
    } else {
      let dark = forceDark || scheme == .dark
      // Read the measured height and cache revision in body, so a measurement,
      // including one made offscreen before WebKit renders here, resizes the row.
      let measured = height
      let _ = DocumentHeightCache.shared.revision
      DocumentFrame { width in
        width.flatMap { DocumentHeightCache.shared.height(source: source, width: $0, dark: dark, font: fontSize) }
          ?? measured
      } content: {
        MarkdownDocument(
          source: source, forceDark: forceDark, dark: dark, messageTextColor: messageTextColor,
          fontSize: fontSize, height: $height
        )
        .id(Self.usesDiagrams(source))
      }.clipped().accessibilityIdentifier("rich-markdown")
    }
  }
  private static let documentPattern = try! NSRegularExpression(pattern:
    #"(?m)^(#{1,6}\s|\s*[-*+]\s|\s*\d+\.\s|>\s|\|.*\||```mermaid|\$\$|---\s*$)|\\\(|\\\[|\$[^\s$][^\n$]*\$"#)
  static func required(_ source: String) -> Bool {
    documentPattern.firstMatch(in: source, range: NSRange(location: 0, length: source.utf16.count)) != nil
  }
  /// Measures a transcript row's document before the row is displayed.
  static func prefetcher(_ row: MessagePresentation.Row) -> (() -> Void)? {
    let (source, isUser): (String, Bool) = switch row.content {
    case .confirmed(let entry): (entry.message.displayContent, entry.message.isUser)
    case .pending(let send): (send.input.content, true)
    }
    guard !source.isEmpty else { return nil }
    return { DocumentMeasurer.shared.prefetch(source, forceDark: isUser) }
  }
  private static let diagramPattern = try! NSRegularExpression(pattern: #"(?m)^\s*```mermaid\b"#)
  static func usesDiagrams(_ source: String) -> Bool {
    diagramPattern.firstMatch(in: source, range: NSRange(location: 0, length: source.utf16.count)) != nil
  }
}

/// A fixed-height frame whose height is resolved at the proposed width. A
/// recycled or revisited document takes its measured height in the row's first
/// layout pass, rather than a placeholder corrected after WebKit renders again.
private struct DocumentFrame<Content: View>: View {
  let height: (CGFloat?) -> CGFloat
  @ViewBuilder let content: Content
  var body: some View { Resolver(height: height) { content } }
  private struct Resolver: Layout {
    let height: (CGFloat?) -> CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
      let value = height(proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil })
      let width = subviews.first?.sizeThatFits(ProposedViewSize(width: proposal.width, height: value)).width
      return CGSize(width: width ?? proposal.width ?? 0, height: value)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
      subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
  }
}

/// Measurements survive cell recycling, and relaunches: a chat revisited after
/// the app restarts opens at its documents' final heights instead of waiting
/// for WebKit to render each one again. Keep a bounded cache of hashes and
/// dimensions; no message text or entered form values are retained here.
@MainActor @Observable private final class DocumentHeightCache {
  static let shared = DocumentHeightCache()
  private struct Key: Hashable, Codable, Sendable { let source: UInt64; let width: Int; let dark: Bool; let font: Int }
  private struct Saved: Codable, Sendable { let renderer: String; let keys: [Key]; let heights: [Double] }
  private static let limit = 1024
  private(set) var revision = 0
  @ObservationIgnored private var values: [Key: CGFloat] = [:]
  @ObservationIgnored private var order: [Key] = []
  @ObservationIgnored private var saveScheduled = false
  /// Advances when the cache is cleared, so a restore begun earlier is dropped.
  @ObservationIgnored private var generation = 0
  /// Observed, so a row that fell back to native text renders again once its
  /// failure clears.
  private var failures: [Int: Date] = [:]
  init() {
    // A failure may have been transient: WebKit is suspended or ended while
    // the app is in the background. Give every document another attempt.
    NotificationCenter.default.addObserver(
      forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
    ) { _ in MainActor.assumeIsolated { DocumentHeightCache.shared.retryFailed() } }
    NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { _ in MainActor.assumeIsolated { DocumentHeightCache.shared.persist() } }
    restore()
  }
  func retryFailed() { if !failures.isEmpty { failures = [:] } }
  func recentlyFailed(_ source: String) -> Bool {
    (failures[source.hashValue] ?? .distantPast) > Date()
  }
  func failed(_ source: String) {
    failures = failures.filter { $0.value > Date() }
    if failures.count >= 256 { failures.removeAll() }
    // Cell recycling must not restart a failed renderer indefinitely while the
    // opening layout is settling. A later visit can attempt WebKit again.
    failures[source.hashValue] = Date().addingTimeInterval(30)
  }
  func height(source: String, width: CGFloat, dark: Bool, font: CGFloat) -> CGFloat? {
    values[key(source: source, width: width, dark: dark, font: font)]
  }
  private func key(source: String, width: CGFloat, dark: Bool, font: CGFloat) -> Key {
    Key(source: Self.digest(source), width: Int((width * 2).rounded()), dark: dark, font: Int((font * 2).rounded()))
  }
  /// FNV-1a: unlike `hashValue`, the same text hashes the same in every launch.
  private static func digest(_ source: String) -> UInt64 {
    var hash: UInt64 = 0xcbf29ce484222325
    for byte in source.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
    return hash
  }
  func clear() {
    values = [:]; order = []; failures = [:]
    generation += 1
    // After any write already queued, so an earlier account's heights are not written back.
    if let url = Self.file { Self.disk.async { try? FileManager.default.removeItem(at: url) } }
  }
  func save(_ value: CGFloat, source: String, width: CGFloat, dark: Bool, font: CGFloat) {
    let key = key(source: source, width: width, dark: dark, font: font)
    guard values[key] != value else { return }
    revision += 1
    values[key] = value
    order.removeAll { $0 == key }
    order.append(key)
    if order.count > Self.limit { values.removeValue(forKey: order.removeFirst()) }
    schedulePersist()
  }

  // Stored with the app build and system version: either can change how a
  // document lays out, and a stale height would move its row when it renders.
  private static let disk = DispatchQueue(label: "DocumentHeightCache", qos: .utility)
  private static let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
    .appendingPathComponent("DocumentHeights.plist")
  private static var renderer: String {
    let info = Bundle.main.infoDictionary
    let build = [info?["CFBundleShortVersionString"], info?["CFBundleVersion"]].compactMap { $0 as? String }
    return (build + [UIDevice.current.systemVersion]).joined(separator: "-")
  }
  /// Reads the saved heights off the main thread. Measurements made before
  /// they arrive are newer, so they are kept.
  private func restore() {
    guard let url = Self.file else { return }
    let renderer = Self.renderer, generation = generation
    Self.disk.async {
      guard let data = try? Data(contentsOf: url),
        let saved = try? PropertyListDecoder().decode(Saved.self, from: data),
        saved.renderer == renderer, saved.keys.count == saved.heights.count else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated { DocumentHeightCache.shared.merge(saved, generation: generation) }
      }
    }
  }
  private func merge(_ saved: Saved, generation: Int) {
    guard generation == self.generation else { return }
    let restored = zip(saved.keys, saved.heights).suffix(Self.limit).filter { values[$0.0] == nil }
    guard !restored.isEmpty else { return }
    for (key, height) in restored { values[key] = CGFloat(height) }
    order = restored.map(\.0) + order
    while order.count > Self.limit { values.removeValue(forKey: order.removeFirst()) }
    revision += 1
  }
  /// Coalesces a chat's worth of measurements into one write.
  private func schedulePersist() {
    guard !saveScheduled else { return }
    saveScheduled = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.persist() }
  }
  func persist() {
    saveScheduled = false
    guard let url = Self.file else { return }
    let saved = Saved(renderer: Self.renderer, keys: order, heights: order.map { Double(values[$0] ?? 0) })
    Self.disk.async {
      guard let data = try? PropertyListEncoder().encode(saved) else { return }
      try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
  }
}

private struct MarkdownDocument: UIViewRepresentable {
  let source: String
  let forceDark: Bool
  let dark: Bool
  let messageTextColor: String?
  let fontSize: CGFloat
  @Binding var height: CGFloat
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  private func knownHeight() -> (CGFloat) -> CGFloat? {
    { [source, dark, fontSize] width in
      DocumentHeightCache.shared.height(source: source, width: width, dark: dark, font: fontSize)
    }
  }
  func makeUIView(context: Context) -> ReusableDocumentView {
    let diagrams = RichMarkdownView.usesDiagrams(source)
    let view = DocumentPool.shared.take(diagrams: diagrams)
    view.alpha = 0
    view.measuredSize = nil
    view.knownHeight = knownHeight()
    view.participatesInHistoryLayout = true
    view.lease = context.coordinator.lease
    view.onLayoutReady = { [weak coordinator = context.coordinator] in coordinator?.settled() }
    view.onWindow = { [weak coordinator = context.coordinator] in coordinator?.resume() }
    context.coordinator.view = view
    context.coordinator.armTimeout()
    view.configuration.userContentController.add(context.coordinator, name: "height")
    view.configuration.userContentController.add(context.coordinator, name: "link")
    view.navigationDelegate = context.coordinator
    context.coordinator.ready = view.rendererReady
    ChatOpenTrace.mark("document", view.rendererReady ? "pooled" : "cold")
    if !view.rendererReady {
      if let html = DocumentPool.shared.html(diagrams: diagrams) {
        view.loadHTMLString(html, baseURL: nil)
      } else { DispatchQueue.main.async { DocumentHeightCache.shared.failed(source) } }
    }
    return view
  }
  func updateUIView(_ view: ReusableDocumentView, context: Context) {
    context.coordinator.parent = self
    view.knownHeight = knownHeight()
    context.coordinator.render(view)
  }
  static func dismantleUIView(_ view: ReusableDocumentView, coordinator: Coordinator) {
    coordinator.timeout?.cancel()
    coordinator.view = nil
    DocumentMeasurer.shared.endVisibleRender(coordinator.lease)
    view.participatesInHistoryLayout = false
    view.knownHeight = nil
    view.onLayoutReady = nil
    view.onWindow = nil
    view.navigationDelegate = nil
    view.configuration.userContentController.removeScriptMessageHandler(forName: "height")
    view.configuration.userContentController.removeScriptMessageHandler(forName: "link")
    if LinkPress.shared.current != nil { LinkPress.shared.touchEnded() }
    if view.rendererReady {
      view.evaluateJavaScript("++renderVersion; activeLease=''; document.getElementById('message').replaceChildren()")
      DocumentPool.shared.recycle(view)
    } else { view.stopLoading() }
  }
  @MainActor final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    var parent: MarkdownDocument
    let lease = UUID().uuidString
    var ready = false
    var key = ""
    var renderToken = ""
    var timeout: DispatchWorkItem?
    weak var view: ReusableDocumentView?
    /// The render was interrupted by the app leaving the foreground, or ran
    /// outside a window, and restarts when the document can be shown again.
    var stalled = false
    var reloads = 0
    init(_ parent: MarkdownDocument) {
      self.parent = parent
      super.init()
      NotificationCenter.default.addObserver(
        self, selector: #selector(suspend), name: UIApplication.didEnterBackgroundNotification, object: nil)
      NotificationCenter.default.addObserver(
        self, selector: #selector(resume), name: UIApplication.willEnterForegroundNotification, object: nil)
    }
    func armTimeout() {
      timeout?.cancel()
      let work = DispatchWorkItem { [weak self] in self?.expire() }
      timeout = work
      // A failed/hung WebKit process must not leave the chat behind a spinner.
      // Native text is the fallback and participates in normal sizing.
      DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: work)
    }
    func settled() {
      timeout?.cancel()
      stalled = false
      reloads = 0
    }
    /// iOS suspends WebKit in the background, and a document outside a window
    /// is never laid out, so neither can finish within the timeout. Wait for
    /// the app or the window to return instead of falling back.
    private func expire() {
      guard UIApplication.shared.applicationState != .background, let view, view.window != nil else {
        stall()
        return
      }
      // A cell UITableView replaced stays hidden in the table for reuse. Its
      // document is never displayed or laid out at its measured size, so it
      // cannot settle; failing it marked the source failed for every copy and
      // turned the visible document back into source text. Keep waiting, and
      // let other documents measure meanwhile.
      if sequence(first: view as UIView, next: { $0.superview }).contains(where: \.isHidden) {
        DocumentMeasurer.shared.endVisibleRender(lease)
        armTimeout()
        return
      }
      fail()
    }
    private func stall() {
      timeout?.cancel()
      stalled = true
      DocumentMeasurer.shared.endVisibleRender(lease)
    }
    @objc private func suspend() {
      if let timeout, !timeout.isCancelled { stall() }
    }
    /// Called as the app enters the foreground, while its state still reads as
    /// background, or when the view joins a window.
    @objc func resume() {
      guard stalled, let view, view.window != nil else { return }
      stalled = false
      key = ""
      if ready { render(view) } else { armTimeout() }
    }
    /// iOS ends WebKit content processes under memory pressure, often while the
    /// app is in the background. Reload the renderer rather than falling back.
    private func recover(_ webView: WKWebView) {
      // A dismantled document's view may already serve another row.
      guard let view = webView as? ReusableDocumentView, view === self.view else { return }
      guard reloads < 2, let html = DocumentPool.shared.html(diagrams: view.diagrams) else { fail(); return }
      reloads += 1
      ready = false
      key = ""
      view.rendererReady = false
      view.measuredSize = nil
      view.alpha = 0
      DocumentMeasurer.shared.endVisibleRender(lease)
      armTimeout()
      view.loadHTMLString(html, baseURL: nil)
    }
    func fail() {
      timeout?.cancel()
      DocumentMeasurer.shared.endVisibleRender(lease)
      stalled = false
      DocumentHeightCache.shared.failed(parent.source)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      ready = true
      (webView as? ReusableDocumentView)?.rendererReady = true
      render(webView)
    }
    func render(_ view: WKWebView) {
      let next = "\(parent.dark)-\(parent.fontSize)-\(parent.messageTextColor ?? "")-" + parent.source
      guard ready, next != key else { return }
      key = next
      renderToken = UUID().uuidString
      let token = renderToken
      if let document = view as? ReusableDocumentView {
        document.measuredSize = nil
        document.alpha = 0
      }
      armTimeout()
      DocumentMeasurer.shared.beginVisibleRender(lease)
      let delay = 0
      var colors = NativePalette.documentColors(dark: parent.dark)
      if let text = parent.messageTextColor {
        colors["text"] = text
        colors["link"] = text
      }
      view.callAsyncJavaScript(
        "await window.renderMessage(source,dark,fontSize,colors,lease,delay); return true;",
        arguments: [
          "source": parent.source, "dark": parent.dark, "fontSize": parent.fontSize,
          "colors": colors, "lease": token, "delay": delay,
        ],
        in: nil, in: .page
      ) { [weak self, weak view] result in
        guard let self, let view, self.renderToken == token,
          (view as? ReusableDocumentView)?.lease == self.lease else { return }
        if case .failure = result { self.recover(view) }
      }
    }
    func userContentController(
      _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {
      if message.name == "link" {
        documentLink(message)
        return
      }
      if let value = message.body as? [String: Any], value["lease"] as? String == renderToken,
        value["ready"] as? Bool == true,
        let height = value["height"] as? Double, let width = value["width"] as? Double,
        let nativeWidth = message.webView?.bounds.width,
        DocumentHeightMeasurement.isValid(
          height: height, width: width, viewportWidth: Double(nativeWidth)) {
        let measuredHeight = max(1, CGFloat(height))
        DocumentMeasurer.shared.endVisibleRender(lease)
        if abs(parent.height - measuredHeight) > 0.5 { parent.height = measuredHeight }
        if let view = message.webView as? ReusableDocumentView {
          DocumentHeightCache.shared.save(measuredHeight, source: parent.source, width: CGFloat(width),
            dark: parent.dark, font: parent.fontSize)
          DocumentMeasurer.shared.noteLayout(forceDark: parent.forceDark, width: CGFloat(width),
            dark: parent.dark, font: parent.fontSize)
          view.measuredSize = CGSize(width: width, height: measuredHeight)
          view.setNeedsLayout()
        }
      } else if let value = message.body as? [String: Any], value["lease"] as? String == renderToken,
        value["ready"] as? Bool == true, let view = message.webView {
        remeasure(view, token: renderToken)
      }
    }
    /// A recycled renderer can measure at a stale zero-width viewport. The
    /// viewport settles before the next frame, so the document returns to the
    /// size ResizeObserver last delivered and never reports again. Ask again
    /// until the measurement matches, or the render is no longer pending.
    private func remeasure(_ webView: WKWebView, token: String) {
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(100)) { [weak self, weak webView] in
        guard let self, let webView, webView === self.view, self.renderToken == token,
          let timeout = self.timeout, !timeout.isCancelled else { return }
        webView.evaluateJavaScript("lastWidth=-1;reportHeight()")
      }
    }
    func webView(
      _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
      if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url {
        InAppBrowser.open(url)
        decisionHandler(.cancel)
      } else {
        decisionHandler(navigationAction.request.url?.scheme == "about" ? .allow : .cancel)
      }
    }
    /// The document reports its pressed link (for long-press link actions) and
    /// asks for site icons; its page cannot load network images itself.
    private func documentLink(_ message: WKScriptMessage) {
      guard let value = message.body as? [String: Any] else { return }
      if value.keys.contains("pressed") {
        LinkPress.shared.setDocumentLink((value["pressed"] as? String).flatMap(URL.init(string:)))
      }
      if let hosts = value["favicons"] as? [String] {
        weak var webView = message.webView
        Task { @MainActor in
          for host in Set(hosts.prefix(20)) {
            // Null tells the page the site has no icon, so it swaps its skeleton for a globe.
            let dataURL: Any = await FaviconStore.shared.dataURL(host) ?? NSNull()
            guard let arguments = try? JSONSerialization.data(withJSONObject: [host, dataURL]),
              let json = String(data: arguments, encoding: .utf8) else { continue }
            _ = try? await webView?.evaluateJavaScript("setFavicon(..." + json + ")")
          }
        }
      }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      (webView as? ReusableDocumentView)?.rendererReady = false
      recover(webView)
    }
  }
}

@MainActor enum MessageDocuments {
  /// Load idle renderers before the first document scrolls into view. A cold
  /// renderer page takes long enough that its row is mid-screen when it sizes.
  static func prewarm() {
    _ = DocumentHeightCache.shared  // Starts reading the heights saved last launch.
    DocumentPool.shared.prewarm()
    DocumentMeasurer.shared.prewarm()
  }
  /// A document built now gets a loaded renderer, and WebKit isn't loading
  /// another. The history builds rows ahead of the screen only then, so those
  /// don't take the renderers the screen's own documents need next.
  static var renderersIdle: Bool { DocumentPool.shared.idle }
  static func clear() {
    MessageTextCache.clear()
    AttachmentPreviewCache.clear()
    VideoPoster.clear()
    DocumentMeasurer.shared.clear()
    DocumentHeightCache.shared.clear()
    DocumentPool.shared.clear()
  }
}

@MainActor private final class ReusableDocumentView: WKWebView, HistoryLayoutReadiness {
  var rendererReady = false
  var lease = ""
  var measuredSize: CGSize?
  /// The height this document measured at a width before, here or offscreen.
  var knownHeight: ((CGFloat) -> CGFloat?)?
  var participatesInHistoryLayout = false
  var onLayoutReady: (() -> Void)?
  var onWindow: (() -> Void)?
  /// The document has rendered and is displayed at its measured size.
  private var rendered: Bool {
    guard let measuredSize else { return false }
    return abs(bounds.width - measuredSize.width) <= 1 && abs(bounds.height - measuredSize.height) <= 1
  }
  /// The row has its final height: the document rendered at this size, or was
  /// measured at this width before. Its pixels can follow without moving a row,
  /// so a transcript does not stay hidden while WebKit paints it again.
  var historyLayoutReady: Bool {
    guard participatesInHistoryLayout, !rendered else { return true }
    guard bounds.width > 0, let height = knownHeight?(bounds.width) else { return false }
    return abs(bounds.height - height) <= 1
  }
  var historyContentPainted: Bool { !participatesInHistoryLayout || rendered }
  let diagrams: Bool
  let poolEpoch: UUID
  init(diagrams: Bool, epoch: UUID, dataStore: WKWebsiteDataStore) {
    self.diagrams = diagrams
    poolEpoch = epoch
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = dataStore
    super.init(frame: .zero, configuration: configuration)
    isOpaque = false
    backgroundColor = .clear
    scrollView.backgroundColor = .clear
    scrollView.isScrollEnabled = false
    // The message card owns long-press: it opens the message actions. WebKit's
    // link menu would stack on top of them, and its Open Link would leave the app.
    allowsLinkPreview = false
    clipsToBounds = true
    isInspectable = false
  }
  required init?(coder: NSCoder) { fatalError("Not used") }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { onWindow?() }
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    let ready = !participatesInHistoryLayout || rendered
    let wasReady = alpha == 1
    alpha = ready ? 1 : 0
    if ready && !wasReady {
      if participatesInHistoryLayout { ChatOpenTrace.mark("document-shown") }
      onLayoutReady?()
      // The hosting cell must commit the measured height before the list opens.
      var ancestor = superview
      while let view = ancestor {
        if let table = view as? UITableView {
          table.setNeedsLayout()
          if (table as? HistoryRevealState)?.historyRevealed == true {
            // Painted after its transcript was shown: arrive softly, not in one frame.
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.15
            layer.add(fade, forKey: "document-reveal")
          }
          break
        }
        ancestor = view.superview
      }
    }
  }
}

/// Recycle a small number of offline documents. Sharing one ephemeral data store
/// prevents each row from spawning an isolated WebKit session and recompiling the
/// full math/diagram runtime every time it scrolls back into view.
@MainActor private final class DocumentPool {
  static let shared = DocumentPool()
  private var views: [ReusableDocumentView] = []
  private var warming: ReusableDocumentView?
  private let warmer = Warmer()
  private var dataStore = WKWebsiteDataStore.nonPersistent()
  private var epoch = UUID()
  private var sources: [Bool: String] = [:]
  /// Text renderers kept loaded and idle. Opening a chat builds a document for
  /// each table or list on screen, and UIKit prepares a row it then discards; a
  /// renderer that must first load its page shows its document seconds late.
  private static let idleTextRenderers = 3
  func take(diagrams: Bool) -> ReusableDocumentView {
    if let index = views.firstIndex(where: { $0.diagrams == diagrams && $0.rendererReady }) {
      let view = views.remove(at: index)
      prewarm()
      return view
    }
    return make(diagrams: diagrams)
  }
  func make(diagrams: Bool) -> ReusableDocumentView {
    ReusableDocumentView(diagrams: diagrams, epoch: epoch, dataStore: dataStore)
  }
  func html(diagrams: Bool) -> String? {
    if let cached = sources[diagrams] { return cached }
    guard let url = Bundle.main.url(forResource: diagrams ? "MessageRenderer" : "TextDocumentRenderer", withExtension: "html"),
      let source = try? String(contentsOf: url, encoding: .utf8) else { return nil }
    sources[diagrams] = source
    return source
  }
  func prewarm() {
    guard warming == nil else { return }
    // Text documents (tables, lists) are the common case; warm a diagram
    // renderer after it, one page load at a time, so neither waits for WebKit
    // to start when a chat with one first opens.
    let diagrams: Bool
    if views.filter({ !$0.diagrams }).count < Self.idleTextRenderers {
      diagrams = false
    } else if !views.contains(where: \.diagrams) {
      diagrams = true
    } else { return }
    guard let html = html(diagrams: diagrams) else { return }
    let view = make(diagrams: diagrams)
    view.navigationDelegate = warmer
    warming = view
    view.loadHTMLString(html, baseURL: nil)
  }
  private final class Warmer: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      MainActor.assumeIsolated {
        guard let view = webView as? ReusableDocumentView, DocumentPool.shared.warming === view else { return }
        DocumentPool.shared.warming = nil
        view.rendererReady = true
        DocumentPool.shared.recycle(view)
        DocumentPool.shared.prewarm()
      }
    }
    func webView(
      _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
      decisionHandler(navigationAction.request.url?.scheme == "about" ? .allow : .cancel)
    }
    /// An idle renderer's content process can end too. Drop it rather than hand
    /// a blank page to the next document.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      MainActor.assumeIsolated {
        guard let view = webView as? ReusableDocumentView else { return }
        view.rendererReady = false
        view.navigationDelegate = nil
        if DocumentPool.shared.warming === view { DocumentPool.shared.warming = nil }
        DocumentPool.shared.views.removeAll { $0 === view }
      }
    }
  }
  func recycle(_ view: ReusableDocumentView) {
    guard view.poolEpoch == epoch, view.rendererReady, views.count <= Self.idleTextRenderers else { return }
    view.navigationDelegate = warmer
    views.append(view)
  }
  /// No renderer page is loading, and a text renderer is loaded and idle.
  var idle: Bool { warming == nil && views.contains { !$0.diagrams && $0.rendererReady } }
  func clear() {
    epoch = UUID()
    views = []
    warming = nil
    dataStore = .nonPersistent()
  }
}

/// Measures text documents near the viewport before their rows are displayed,
/// using one offscreen renderer. A row then lays out at its rendered height
/// instead of a placeholder that WebKit corrects while the row is on screen.
/// Width, colors and type size follow the latest on-screen document; until one
/// renders, requests wait. Sources stay in memory only and are cleared with the
/// account's data.
@MainActor final class DocumentMeasurer: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
  static let shared = DocumentMeasurer()
  private struct Layout: Equatable { let width: CGFloat; let dark: Bool; let font: CGFloat }
  private struct Job: Equatable { let source: String; let layout: Layout }
  private var layouts: [Bool: Layout] = [:]
  private var waiting: [(source: String, forceDark: Bool)] = []
  private var queue: [Job] = []
  private var view: ReusableDocumentView?
  private var active: (job: Job, lease: String, timeout: DispatchWorkItem)?
  /// On-screen documents share WebKit's content process. Measure only while
  /// none of them is rendering, so prefetching never delays what is visible.
  private var visibleRenders = Set<String>()

  func beginVisibleRender(_ lease: String) { visibleRenders.insert(lease) }
  func endVisibleRender(_ lease: String) {
    if visibleRenders.remove(lease) != nil { pump() }
  }
  func noteLayout(forceDark: Bool, width: CGFloat, dark: Bool, font: CGFloat) {
    let layout = Layout(width: width, dark: dark, font: font)
    guard layouts[forceDark] != layout else { return }
    layouts[forceDark] = layout
    let pending = waiting
    waiting = []
    for request in pending { prefetch(request.source, forceDark: request.forceDark) }
  }
  func prefetch(_ source: String, forceDark: Bool) {
    // Diagrams are left to on-screen rendering: an offscreen diagram renderer
    // competes with the visible one for WebKit and can measure a different size.
    guard RichMarkdownView.required(source), !RichMarkdownView.usesDiagrams(source),
      !DocumentHeightCache.shared.recentlyFailed(source) else { return }
    guard let layout = layouts[forceDark] else {
      if !waiting.contains(where: { $0.source == source && $0.forceDark == forceDark }) {
        waiting.append((source, forceDark))
        if waiting.count > 32 { waiting.removeFirst() }
      }
      return
    }
    let job = Job(source: source, layout: layout)
    guard !measured(job), active?.job != job, !queue.contains(job) else { return }
    queue.append(job)
    // Rows scroll past quickly; measure the most recently requested ones first.
    if queue.count > 24 { queue.removeFirst() }
    pump()
  }
  func prewarm() { _ = renderer() }
  func clear() {
    active?.timeout.cancel()
    if let view { retire(view) }
    active = nil; queue = []; waiting = []; layouts = [:]; visibleRenders = []
  }
  private func measured(_ job: Job) -> Bool {
    DocumentHeightCache.shared.height(source: job.source, width: job.layout.width,
      dark: job.layout.dark, font: job.layout.font) != nil
  }
  private func renderer() -> ReusableDocumentView? {
    if let view { return view }
    guard let html = DocumentPool.shared.html(diagrams: false),
      let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
        .flatMap(\.windows).first(where: \.isKeyWindow) else { return nil }
    let view = DocumentPool.shared.make(diagrams: false)
    view.isUserInteractionEnabled = false
    view.accessibilityElementsHidden = true
    // In a window, so WebKit lays out at this width, but outside every screen.
    view.frame = CGRect(x: -4000, y: 0, width: 320, height: 200)
    window.addSubview(view)
    view.configuration.userContentController.add(self, name: "height")
    view.navigationDelegate = self
    view.loadHTMLString(html, baseURL: nil)
    self.view = view
    return view
  }
  private func retire(_ view: ReusableDocumentView) {
    view.navigationDelegate = nil
    view.configuration.userContentController.removeScriptMessageHandler(forName: "height")
    view.removeFromSuperview()
    if self.view === view { self.view = nil }
  }
  private func pump() {
    guard active == nil, visibleRenders.isEmpty, !queue.isEmpty, let view = renderer(), view.rendererReady
    else { return }
    while let job = queue.popLast() {
      guard !measured(job) else { continue }
      view.frame.size.width = job.layout.width
      let lease = UUID().uuidString
      let timeout = DispatchWorkItem { [weak self] in self?.finish(lease) }
      active = (job, lease, timeout)
      DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: timeout)
      view.callAsyncJavaScript(
        "await window.renderMessage(source,dark,fontSize,colors,lease,0); return true;",
        arguments: [
          "source": job.source, "dark": job.layout.dark, "fontSize": job.layout.font,
          "colors": NativePalette.documentColors(dark: job.layout.dark), "lease": lease,
        ], in: nil, in: .page
      ) { [weak self] result in
        if case .failure = result { self?.finish(lease) }
      }
      return
    }
  }
  private func finish(_ lease: String) {
    guard let run = active, run.lease == lease else { return }
    run.timeout.cancel()
    active = nil
    pump()
  }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let view = message.webView, view === self.view, let run = active,
      let value = message.body as? [String: Any], value["lease"] as? String == run.lease,
      value["ready"] as? Bool == true,
      let height = value["height"] as? Double, let width = value["width"] as? Double else { return }
    if DocumentHeightMeasurement.isValid(height: height, width: width, viewportWidth: Double(view.bounds.width)),
      abs(CGFloat(width) - run.job.layout.width) <= 1 {
      DocumentHeightCache.shared.save(max(1, CGFloat(height)), source: run.job.source, width: run.job.layout.width,
        dark: run.job.layout.dark, font: run.job.layout.font)
    }
    finish(run.lease)
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard webView === view else { return }
    view?.rendererReady = true
    pump()
  }
  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    decisionHandler(navigationAction.request.url?.scheme == "about" ? .allow : .cancel)
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard let view = webView as? ReusableDocumentView, view === self.view else { return }
    // Start a fresh renderer on the next request.
    retire(view)
    active?.timeout.cancel()
    active = nil
  }
}
