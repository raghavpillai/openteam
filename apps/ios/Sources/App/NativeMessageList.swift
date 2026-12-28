import SwiftUI
import UIKit

/// Asynchronous document views participate in the first-paint barrier. Media
/// with a reserved frame need not finish downloading before history is shown.
@MainActor protocol HistoryLayoutReadiness {
  var historyLayoutReady: Bool { get }
  /// The content has painted (a WebKit document has rendered), not only taken
  /// its final height. The list builds rows ahead of the screen only as fast
  /// as these paint.
  var historyContentPainted: Bool { get }
}
extension HistoryLayoutReadiness {
  var historyContentPainted: Bool { true }
}

/// Whether the transcript is on screen yet. Content that finishes afterwards (a
/// document painting at its reserved size) fades in instead of appearing in a frame.
@MainActor protocol HistoryRevealState {
  var historyRevealed: Bool { get }
}

/// Views are constructed only for reusable visible cells, never for the entire
/// transcript. Stable delivery IDs keep a pending send's cell when it is accepted.
struct NativeHistoryItem {
  let id: String
  let scrollID: String
  let version: Int
  var anchorToBottom = false
  var animatesResize = false
  var outgoingArrival = false
  /// Prepares asynchronously sized content (WebKit documents) before the row
  /// scrolls into view, so it is displayed at its final height.
  var prefetch: (() -> Void)?
  let content: () -> AnyView
}

struct HistoryScrollRequest: Equatable {
  let id: String
  var animated = true
  let token = UUID()
}

struct NativeMessageList: UIViewControllerRepresentable {
  enum InitialLayout { case settled, nextLayout }
  let items: [NativeHistoryItem]
  var initialTarget = "bottom"
  var initialLayout = InitialLayout.settled
  var request: HistoryScrollRequest?
  var earlierPage: String?
  var laterPage: String?
  var onLoadEarlier: () -> Void = {}
  var onLoadLater: () -> Void = {}
  var onPositioned: () -> Void = {}
  var onScroll: (_ atBottom: Bool, _ following: Bool) -> Void = { _, _ in }
  var onDismissKeyboard: () -> Void = {}

  func makeUIViewController(context: Context) -> HistoryListController {
    MessageDocuments.prewarm()
    let controller = HistoryListController()
    controller.initialTarget = initialTarget
    controller.initialLayout = initialLayout
    controller.onPositioned = onPositioned
    controller.onScroll = onScroll
    controller.onDismissKeyboard = onDismissKeyboard
    return controller
  }
  func updateUIViewController(_ controller: HistoryListController, context: Context) {
    controller.onPositioned = onPositioned
    controller.onScroll = onScroll
    controller.onDismissKeyboard = onDismissKeyboard
    controller.earlierPage = earlierPage
    controller.laterPage = laterPage
    controller.onLoadEarlier = onLoadEarlier
    controller.onLoadLater = onLoadLater
    controller.update(items, request: request)
  }
}

@MainActor final class HistoryListController: UIViewController, UITableViewDelegate, UIGestureRecognizerDelegate {
  private let table = HistoryTable(frame: .zero, style: .plain)
  private var source: UITableViewDiffableDataSource<Int, String>!
  private var items: [String: NativeHistoryItem] = [:]
  private var orderedIDs: [String] = []
  private var displayedIDs: [String] = []
  private var bottomAnchoredIDs = Set<String>()
  private var windowStart = 0
  private let windowSize = 80
  var earlierPage: String?
  var laterPage: String?
  var onLoadEarlier: () -> Void = {}
  var onLoadLater: () -> Void = {}
  private var pageTrigger = HistoryPageTrigger()
  private var highlightTarget: String?
  private weak var highlightedCell: UITableViewCell?
  private weak var highlightedMessage: MessageJumpFlashView?
  private var lastHighlightedMessageID: String?
  private var presentationFinished = false
  private var measuredHeights: [String: CGFloat] = [:]
  private var lastRequest: UUID?
  private var pendingRequest: HistoryScrollRequest?
  private var positioning = false
  private var positioned = false
  private var following = true
  private var updating = false
  private var needsApply = false
  private var pendingChanges = Set<String>()
  private var pendingArrival = false
  private var pendingResize = false
  private var scrollingToTarget = false
  private var dragDirection: CGFloat = 0
  /// Whether the list followed the latest message when the current drag began.
  private var followingAtDragStart = false
  /// Height of a keyboard this drag dismissed (keyboardDismissMode is onDrag).
  private var keyboardDismissedByDrag: CGFloat?
  private var keyboardTransition: (deadline: CFTimeInterval, options: UIView.AnimationOptions, travel: CGFloat)?
  /// The part of the table below the viewport, beneath the composer and the
  /// keyboard, inset from the scrollable range.
  private var overhangInset: CGFloat = 0
  /// How far the table reaches past the top of the viewport and the bottom
  /// of the window, inset from its scrollable range, so rows near the screen
  /// are built and painted before they scroll into view. GrokBot's transcript
  /// keeps 6 rows or 1000 points mounted past each edge, whichever comes
  /// first. Grows after the list is shown, while it is idle; a jump starts it
  /// again at zero.
  private var overscan: CGFloat = 0
  private var overscanGrowth: DispatchWorkItem?
  private var overscanAllowed = true
  private enum Overscan {
    static let rows = 6
    static let limit: CGFloat = 1000
    /// About a row at a time, so growing never builds a screen in one frame.
    static let step: CGFloat = 125
    static let interval = 0.05
  }
  /// A transcript moved in one step under a gesture: where it started.
  private var gestureShift: CGFloat?
  private var gestureFollows = 0
  /// A viewport change that moved the transcript in the same step: where it
  /// started, whether the change's own animation carries the movement, and
  /// how far the viewport's height changed.
  private var viewportShift: (from: CGFloat, animated: Bool, change: CGFloat)?
  private var lastUnanimatedResize: CFTimeInterval = 0
  /// Animations moving the transcript with a viewport change, stopped where
  /// they are displayed when a drag takes over.
  private var resizeFollowKeys: [String] = []
  private var readingAnchor: Anchor?
  private var relocationSnapshot: UIView?
  private var relocationReveal: DispatchWorkItem?
  private var reported: (Bool, Bool)?
  private var lastBounds = CGSize.zero
  private var lastContent = CGSize.zero
  private var lastFooterHeight: CGFloat?
  private var layoutRows: [String: CGRect] = [:]
  private var layoutStart: (offset: CGFloat, rows: [String: CGRect])?
  private var prefetchedVersions: [String: Int] = [:]
  private var prefetchedRange: ClosedRange<Int>?
  private var followingResize = false
  private var resizePinnedOffset: CGPoint?
  private var footerDisplayLink: CADisplayLink?
  private var footerStartTime: CFTimeInterval = 0
  private var footerStartOffset: CGFloat = 0
  private var footerTargetOffset: CGFloat = 0
  private var footerDuration: CFTimeInterval = 0.28
  private var footerCollapsing = false
  /// False until the follow's display link first fires. Before that commit the
  /// presentation layer reports the final model offset, not the start.
  private var footerTicked = false
  private var glideLink: CADisplayLink?
  private var glideTarget: () -> CGFloat? = { nil }
  private var glideVelocity: CGFloat = 0
  private var glideOffset: CGFloat = 0
  /// The table's (pixel-rounded) offset after the glide's last write.
  private var glideApplied: CGFloat = 0
  private var glideTime: CFTimeInterval = 0
  private var outgoingArrival = false
  private var sendMotion: SendScrollMotion?
  #if DEBUG
  private var glideStartTime: CFTimeInterval = 0
  private let recordsMotion = ProcessInfo.processInfo.arguments.contains("--trace-chat-layout")
  private var motionSamples: [[Double]] = []
  private var motionRecords: [[String: Any]] = []
  private let tracesFrames = ProcessInfo.processInfo.arguments.contains("--trace-scroll-frames")
  private var frameTraceLink: CADisplayLink?
  private var frameTrace: [[String: Any]] = []
  private var lastFrameSignature = ""
  private var lastOpenSignature = ""
  private var frameTraceWrite: DispatchWorkItem?
  private struct CommittedRow { let id: String; let frame: CGRect; weak var cell: UITableViewCell?; let hidden: Int }
  private var committedRows: [CommittedRow] = []
  private var committedOffset: CGFloat = 0
  private var commitObserver: CFRunLoopObserver?
  private let traceID = ChatOpenTrace.nextList()
  #endif
  private var settle: DispatchWorkItem?
  private var initialLayoutGeneration = 0
  private var feedback = ScrollEdgeFeedback()
  var initialTarget = "bottom"
  var initialLayout = NativeMessageList.InitialLayout.settled
  var onPositioned: () -> Void = {}
  var onScroll: (Bool, Bool) -> Void = { _, _ in }
  var onDismissKeyboard: () -> Void = {}

  override func loadView() {
    let viewport = HistoryViewport()
    viewport.didResize = { [weak self] in self?.viewportResized() }
    view = viewport
    view.backgroundColor = .clear
    view.addSubview(table)
    table.backgroundColor = .clear
    table.clipsToBounds = false
    table.separatorStyle = .none
    table.allowsSelection = false
    table.rowHeight = UITableView.automaticDimension
    table.estimatedRowHeight = 90
    table.sectionHeaderTopPadding = 0
    table.contentInsetAdjustmentBehavior = .automatic
    // Browsing history should leave the composer in either scroll direction,
    // rather than requiring a downward drag that reaches the keyboard.
    table.keyboardDismissMode = .onDrag
    table.selfSizingInvalidation = .enabledIncludingConstraints
    table.isPrefetchingEnabled = false
    table.delegate = self
    let outsideTap = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard(_:)))
    outsideTap.cancelsTouchesInView = false
    outsideTap.delegate = self
    table.addGestureRecognizer(outsideTap)
    table.accessibilityIdentifier = "chat-history"
    NotificationCenter.default.addObserver(
      self, selector: #selector(keyboardWillHide(_:)),
      name: UIResponder.keyboardWillHideNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(keyboardWillChangeFrame(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(memoryWarning),
      name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(contentSizeCategoryChanged),
      name: UIContentSizeCategory.didChangeNotification, object: nil)
    table.register(UITableViewCell.self, forCellReuseIdentifier: "message")
    table.willLayout = { [weak self] in self?.captureLayoutStart() }
    table.didLayout = { [weak self] in self?.didLayout() }
    source = UITableViewDiffableDataSource<Int, String>(tableView: table) { [weak self] table, path, id in
      guard let self, let item = self.items[id] else { return nil }
      let cell = table.dequeueReusableCell(withIdentifier: "message", for: path)
      ChatOpenTrace.mark("cell", "\(path.row) " + item.scrollID)
      if self.highlightedCell === cell { self.clearHighlight() }
      cell.backgroundView = nil
      cell.accessibilityIdentifier = nil
      cell.backgroundColor = .clear
      cell.selectionStyle = .none
      cell.contentConfiguration = UIHostingConfiguration {
        if item.animatesResize {
          VStack(spacing: 0) {
            item.content().id(id)
            Spacer(minLength: 0)
          }
        } else { item.content().id(id) }
      }.margins(.all, 0).minSize(width: 0, height: 0)
      return cell
    }
    #if DEBUG
    if tracesFrames {
      let link = CADisplayLink(target: self, selector: #selector(traceFrame(_:)))
      link.add(to: .main, forMode: .common)
      frameTraceLink = link
      // Runs after Core Animation's commit observer: the geometry committed for
      // display, rather than model values changed by events earlier this turn.
      let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) {
        [weak self] _, _ in MainActor.assumeIsolated { self?.captureCommittedGeometry() }
      }
      CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
      commitObserver = observer
    }
    if ProcessInfo.processInfo.arguments.contains("--ui-testing-scroll-geometry") {
      table.scrollGeometry = { [weak self] in
        guard let self else { return nil }
        let viewport = self.view.safeAreaLayoutGuide.layoutFrame
        let rows: [[String: Any]] = self.table.visibleCells.compactMap { cell in
          guard let path = self.table.indexPath(for: cell),
            let id = self.source.itemIdentifier(for: path), let item = self.items[id] else { return nil }
          let frame = cell.convert(cell.bounds, to: self.view)
          guard frame.intersects(viewport) else { return nil }
          return ["id": item.scrollID, "y": frame.minY, "height": frame.height]
        }.sorted { ($0["y"] as? CGFloat ?? 0) < ($1["y"] as? CGFloat ?? 0) }
        // Offsets from the viewport's top edge, unchanged by the overscan.
        var value: [String: Any] = ["rows": rows, "mounted": self.displayedIDs.count,
          "offset": self.table.contentOffset.y + self.overscan, "following": self.following,
          "viewportTop": viewport.minY, "viewportBottom": viewport.maxY,
          "lastHighlightedMessage": self.lastHighlightedMessageID ?? "",
          "moving": self.table.isDragging || self.table.isDecelerating || self.positioning || self.updating || self.scrollingToTarget]
        if self.tracesFrames { value["motion"] = Array(self.frameTrace.suffix(240)) }
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return String(data: data, encoding: .utf8)
      }
    }
    #endif
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // A short flash would otherwise be spent behind the incoming push. Wait
    // for the navigation transition as well as the table's positioning barrier.
    if let transition = transitionCoordinator,
      transition.animate(alongsideTransition: nil, completion: { [weak self] _ in
        guard let self, self.view.window != nil else { return }
        self.presentationFinished = true
        self.showTargetHighlight()
        self.scheduleOverscanGrowth()
      }) { return }
    presentationFinished = true
    showTargetHighlight()
    scheduleOverscanGrowth()
  }
  func update(_ values: [NativeHistoryItem], request: HistoryScrollRequest?) {
    loadViewIfNeeded()
    let ids = values.map(\.id)
    let old = items
    let changed = Set(values.filter { old[$0.id]?.version != $0.version }.map(\.id))
    let oldVisible = displayedIDs
    let visibleAnchorID = positioned && !following ? captureAnchor()?.id : nil
    items = Dictionary(uniqueKeysWithValues: values.map { ($0.id, $0) })
    if let request, request.token != lastRequest {
      lastRequest = request.token
      var resolved = request
      // A distant destination replaces the bounded history window. Animating
      // from its old numeric offset would briefly display unrelated messages
      // from the replacement window before reaching the requested row.
      // The latest message is the exception: its glide starts a screen above
      // it in the replacement window, after the old pixels fade out.
      let target = request.id == "bottom"
        ? values.last(where: { $0.id != "bottom" && $0.id != "later" })
        : values.first(where: { $0.scrollID == request.id })
      if positioned, request.id != "bottom", let target,
        !displayedIDs.contains(target.id) {
        resolved.animated = false
      }
      pendingRequest = resolved
    }
    let previousIDs = orderedIDs
    if positioned, values.contains(where: { $0.outgoingArrival && old[$0.id] == nil }) {
      outgoingArrival = true
    }
    // Any drag stops following, including one that ends a few points above
    // the end. A reader resting there still watches the latest message, so an
    // arrival resumes following instead of landing hidden behind the composer.
    if positioned, pendingRequest == nil, !following, !table.isDragging, !table.isDecelerating,
      !scrollingToTarget, items["later"] == nil,
      windowStart + displayedIDs.count == previousIDs.count,
      let latest = Self.latestMessageID(ids), old[latest] == nil,
      bottomOffset.y - table.contentOffset.y <= Self.arrivalFollowDistance
    {
      following = true
      readingAnchor = nil
    }
    orderedIDs = ids
    if !changed.isEmpty || previousIDs != ids { prefetchedRange = nil }
    if !positioned {
      centerWindow(on: initialTarget)
    } else if let request = pendingRequest {
      centerWindow(on: request.id)
    } else if following {
      windowStart = max(0, ids.count - windowSize)
    } else if let first = oldVisible.first, let index = ids.firstIndex(of: first) {
      windowStart = min(index, max(0, ids.count - windowSize))
    } else { windowStart = min(windowStart, max(0, ids.count - windowSize)) }
    // A pagination control can remain at index zero while a large page is
    // prepended. Keep the actual visible message inside the native window.
    if pendingRequest == nil, !following, let visibleAnchorID,
      let index = ids.firstIndex(of: visibleAnchorID),
      !(windowStart..<windowStart + windowSize).contains(index) {
      windowStart = min(max(0, index - windowSize / 2), max(0, ids.count - windowSize))
    }
    let next = windowIDs
    guard oldVisible != next || !changed.isDisjoint(with: next) else {
      applyPendingRequest()
      return
    }
    let addedAtEnd = positioned && following && previousIDs != ids
      && previousIDs.last == ids.last
    let resize = positioned && values.contains { changed.contains($0.id) && $0.animatesResize }
    applyWindow(changed: changed, animateArrival: addedAtEnd, animateResize: resize)
  }
  /// Arrivals within this distance of the end are followed. Matches the
  /// desktop transcript's near-bottom band.
  private static let arrivalFollowDistance: CGFloat = 72
  private static func latestMessageID(_ ids: [String]) -> String? {
    ids.last { $0 != "bottom" && $0 != "later" && $0 != "earlier" }
  }
  @objc private func keyboardWillHide(_ notification: Notification) {
    guard table.isDragging || table.isTracking else { return }
    // The begin frame can be empty (a hardware keyboard, or iOS reporting
    // .zero); either frame may describe the keyboard that is leaving.
    let info = notification.userInfo
    let heights = [UIResponder.keyboardFrameEndUserInfoKey, UIResponder.keyboardFrameBeginUserInfoKey]
      .compactMap { (info?[$0] as? CGRect)?.height }
    keyboardDismissedByDrag = heights.max() ?? 0
  }
  @objc private func keyboardWillChangeFrame(_ notification: Notification) {
    guard view.window != nil else { return }
    let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
    let curve = notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt ?? 7
    // Either frame can be empty (a hardware keyboard, or iOS reporting .zero);
    // the first keyboard of a session then travels its own height.
    let begin = notification.userInfo?[UIResponder.keyboardFrameBeginUserInfoKey] as? CGRect ?? .zero
    let end = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero
    keyboardTransition = (CACurrentMediaTime() + (duration > 0 ? duration : 0.25),
      UIView.AnimationOptions(rawValue: curve << 16).union([.beginFromCurrentState, .allowUserInteraction]),
      begin.isEmpty ? end.height : end.isEmpty ? begin.height : abs(end.minY - begin.minY))
  }
  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    // A new width reflows every row the table has built. Build the screen's.
    if overscan > 0, table.bounds.width > 0, abs(table.bounds.width - view.bounds.width) > 0.5 { resetOverscan() }
    layoutTable()
    if let shift = viewportShift {
      viewportShift = nil
      // The follow starts from the old offset; that is not a scroll to read.
      positioning = true
      follow(shift)
      positioning = false
    }
    if let start = gestureShift {
      gestureShift = nil
      if let resize = viewportAnimation(), !UIAccessibility.isReduceMotionEnabled {
        followUnderGesture(by: start - table.contentOffset.y, matching: resize)
      }
    }
  }
  /// The table reaches the window's bottom, beneath the composer and the
  /// keyboard, and insets that part from its scrollable range. Rows there stay
  /// laid out and painted while the keyboard covers them. A keyboard leaving,
  /// even under a drag, uncovers them; resizing the table instead built them in
  /// the middle of the gesture, which stalled it and showed blank documents.
  private func layoutTable() {
    let bounds = view.bounds
    let windowBottom = view.window.map { view.convert($0.bounds, from: $0).maxY } ?? bounds.maxY
    let bottom = max(bounds.maxY, windowBottom) + overscan
    let frame = CGRect(x: bounds.minX, y: bounds.minY - overscan, width: bounds.width,
      height: bottom - bounds.minY + overscan)
    if table.frame != frame { UIView.performWithoutAnimation { table.frame = frame } }
    updateOverhang(bottom - bounds.maxY)
  }
  /// The top inset that rests a short transcript on the composer, without the
  /// overscan above the viewport.
  private var restingPadding: CGFloat { table.contentInset.top - overscan }
  private func setRestingPadding(_ value: CGFloat) { table.contentInset.top = value + overscan }
  /// Changes the overscan without moving anything on screen: the table's top
  /// edge and its offset move together. Returns how far offsets moved.
  @discardableResult private func setOverscan(_ value: CGFloat) -> CGFloat {
    let change = value - overscan
    guard abs(change) > 0.01 else { return 0 }
    let wasPositioning = positioning
    let size = table.bounds.size
    positioning = true
    // The new frame first moves the offset by UIKit's own amount, corrected
    // below. A Core Animation commit from another thread landing in between
    // shows the rows displaced for a frame (about one in 150 steps in the
    // simulator). The transaction lock would keep the step whole, and must
    // not be held here: the new frame tells the rows' SwiftUI views, which
    // wait for SwiftUI's own lock, and SwiftUI's render thread takes the two
    // in the other order. With something animating (a call's bar does all
    // call long) each waited on the other and the app stopped for good.
    UIView.performWithoutAnimation {
      let offset = table.contentOffset.y
      let padding = restingPadding
      overscan = value
      table.contentInset.top = padding + value
      table.verticalScrollIndicatorInsets.top = value
      layoutTable()
      table.contentOffset = CGPoint(x: table.contentOffset.x, y: offset - change)
    }
    positioning = wasPositioning
    // Not a viewport resize: nothing on screen moved.
    if lastBounds == size { lastBounds = table.bounds.size }
    // Anchors are kept relative to the table's top edge, which moved.
    if let anchor = readingAnchor {
      readingAnchor = Anchor(id: anchor.id, offset: anchor.offset + change, bottom: anchor.bottom)
    }
    return change
  }
  /// Grows the overscan a step at a time while nothing moves the transcript,
  /// so the rows it adds are built between gestures rather than during one.
  /// Stops once both sides hold enough rows; the next layout checks again.
  private func scheduleOverscanGrowth() {
    guard overscanGrowth == nil, overscanAllowed, overscan < Overscan.limit else { return }
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.overscanGrowth = nil
      guard self.view.window != nil, self.positioned, self.presentationFinished else { return }
      if self.transcriptIdle {
        guard !self.overscanFilled else { return }
        if self.builtRowsPainted && MessageDocuments.renderersIdle {
          self.setOverscan(min(Overscan.limit, self.overscan + Overscan.step))
        }
      }
      self.scheduleOverscanGrowth()
    }
    overscanGrowth = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Overscan.interval, execute: work)
  }
  /// Each side holds `Overscan.rows` rows past the shown region, or reaches
  /// the end of the table's rows.
  private var overscanFilled: Bool {
    let paths = table.indexPathsForVisibleRows ?? []
    guard let first = paths.lazy.map(\.row).min(), let last = paths.lazy.map(\.row).max() else { return true }
    let region = shownRegion
    var above = 0
    var below = 0
    for path in paths {
      let frame = table.rectForRow(at: path)
      if frame.maxY <= region.minY { above += 1 } else if frame.minY >= region.maxY { below += 1 }
    }
    return (above >= Overscan.rows || first == 0)
      && (below >= Overscan.rows || last >= table.numberOfRows(inSection: 0) - 1)
  }
  /// Every built row has painted, the screen's and the margins'. Each WebKit
  /// document renders in a process of its own; growing past ones still
  /// rendering (all of a margin's rows right after a jump) built several at
  /// once, which stalled the main thread for seconds in the simulator and kept
  /// the screen's own documents blank meanwhile. Growth also waits for an
  /// idle, loaded renderer (`MessageDocuments.renderersIdle`).
  private var builtRowsPainted: Bool {
    func painted(_ view: UIView) -> Bool {
      if let content = view as? HistoryLayoutReadiness, !content.historyContentPainted { return false }
      return view.subviews.allSatisfy(painted)
    }
    return table.visibleCells.allSatisfy(painted)
  }
  /// Nothing is moving the transcript or about to: no gesture, glide, follow,
  /// keyboard, snapshot or relocation.
  private var transcriptIdle: Bool {
    !updating && !positioning && !scrollingToTarget && !table.isTracking && !table.isDragging
      && !table.isDecelerating && glideLink == nil && footerDisplayLink == nil && relocationSnapshot == nil
      && pendingRequest == nil && resizeFollowKeys.isEmpty && !followingResize && viewportAnimation() == nil
      && (keyboardTransition?.deadline ?? 0) < CACurrentMediaTime()
      && table.layer.animationKeys()?.isEmpty != false
  }
  /// Builds only the screen's rows for a jump or a replaced window, which
  /// UIKit builds in one pass, then grows the overscan again.
  @discardableResult private func resetOverscan() -> CGFloat {
    let change = setOverscan(0)
    scheduleOverscanGrowth()
    return change
  }
  /// A new text size reflows and re-renders every row the table has built, as
  /// a new width does. Build the screen's first.
  @objc private func contentSizeCategoryChanged() {
    // A snapshot being applied restores an anchor taken before the margin moved.
    if overscan > 0, !updating { resetOverscan() }
  }
  @objc private func memoryWarning() {
    overscanAllowed = false
    overscanGrowth?.cancel()
    overscanGrowth = nil
    setOverscan(0)
  }
  /// The table's region without the overscan: the viewport, and beneath the
  /// composer and the keyboard.
  private var shownRegion: CGRect { table.bounds.insetBy(dx: 0, dy: overscan) }
  /// Rows in `shownRegion`, without those built ahead in the overscan.
  private var shownPaths: [IndexPath] {
    let paths = table.indexPathsForVisibleRows ?? []
    guard overscan > 0 else { return paths }
    let region = shownRegion
    return paths.filter { table.rectForRow(at: $0).intersects(region) }
  }
  private func updateOverhang(_ value: CGFloat) {
    let value = max(0, value)
    guard abs(table.contentInset.bottom - value) > 0.01 || abs(overhangInset - value) > 0.01 else { return }
    overhangInset = value
    table.contentInset.bottom = value
    table.verticalScrollIndicatorInsets.bottom = value
  }
  /// The viewport changed under a drag or a fling: usually the keyboard,
  /// leaving as the drag began (keyboardDismissMode is onDrag). The finger
  /// keeps the transcript where it is, with the rows the keyboard uncovers
  /// already in place. Only a transcript the taller viewport leaves past its
  /// end moves, by as much, so the end stays on the composer as it does at
  /// rest, rather than parting from it until the finger lifts.
  private func resizeUnderGesture(overhang: CGFloat) {
    let from = table.contentOffset.y
    let shrink = overhangInset - max(0, overhang)
    positioning = true
    UIView.performWithoutAnimation {
      updateOverhang(overhang)
      // Back to the new end; a rubber band already past the old end keeps
      // its stretch and moves by the whole change.
      let move = min(shrink, from - bottomOffset.y)
      let target = move > 0.5 ? from - move : from
      if abs(table.contentOffset.y - target) > 0.5 { table.contentOffset = CGPoint(x: 0, y: target) }
    }
    positioning = false
    if abs(table.contentOffset.y - from) > 0.5 { gestureShift = gestureShift ?? from }
  }
  /// The viewport changed height (the keyboard, a draft growing a line, the
  /// voice bar), inside whatever animation resized it. The table keeps its
  /// size. Its bottom inset and, in the same step, its offset change, so what
  /// sits just above the composer stays just above it, following the latest
  /// message or reading history alike.
  private func viewportResized() {
    let height = view.bounds.height
    let overhang = table.bounds.height - overscan - height
    guard positioned, table.bounds.height > 0, !updating, !positioning, !scrollingToTarget,
      !table.isTracking, !table.isDragging, !table.isDecelerating, glideLink == nil,
      footerDisplayLink == nil, relocationSnapshot == nil
    else {
      if positioned, !updating, table.isTracking || table.isDragging || table.isDecelerating {
        resizeUnderGesture(overhang: overhang)
      } else {
        // A glide or the activity row's follow re-reads the end every frame.
        updateOverhang(overhang)
      }
      return
    }
    // A list opened at a message has no reading position until it is dragged.
    // Hold the one it is resized at, as a resting reader's is.
    if !following, readingAnchor == nil { readingAnchor = captureAnchor() }
    let current = table.bounds.height - overscan - overhangInset
    let from = table.contentOffset.y
    let inset = table.adjustedContentInset
    let safeArea = table.safeAreaInsets.top + table.safeAreaInsets.bottom
    // Measured from the viewport's top edge, above which the overscan lies.
    let target = ViewportResize(offset: from + overscan, height: current, contentHeight: table.contentSize.height,
      topInset: inset.top - table.contentInset.top, bottomInset: inset.bottom - overhangInset,
      safeArea: safeArea, following: following).offset(atHeight: height) - overscan
    let extraTop = max(0, height - safeArea - table.contentSize.height)
    positioning = true
    // A short transcript rests on the composer by its top inset. Make room for
    // a taller viewport first: UIKit would return an offset above the old
    // inset inside the resize's animation, cancelling the movement.
    UIView.performWithoutAnimation {
      if extraTop > restingPadding + 0.5 { setRestingPadding(extraTop) }
      if abs(table.contentOffset.y - from) > 0.5 { table.contentOffset = CGPoint(x: 0, y: from) }
    }
    let keys = Set(table.layer.animationKeys() ?? [])
    // Inside the resize's animation, if it has one, this moves with it.
    table.contentOffset = CGPoint(x: 0, y: target)
    let added = (table.layer.animationKeys() ?? []).filter { !keys.contains($0) }
    // The offset is already within both insets, so neither change moves it.
    UIView.performWithoutAnimation {
      updateOverhang(overhang)
      if extraTop < restingPadding - 0.5 { setRestingPadding(extraTop) }
    }
    positioning = false
    // The reading position moved with the viewport. Restoring the old one
    // would put the transcript back under the composer.
    if let anchor = readingAnchor {
      readingAnchor = Anchor(id: anchor.id, offset: anchor.offset - (target - from), bottom: anchor.bottom)
    }
    let animated = added.contains {
      (table.layer.animation(forKey: $0) as? CAPropertyAnimation)?.keyPath?.hasPrefix("bounds") == true
    }
    if animated { resizeFollowKeys = added }
    viewportShift = (from, animated, height - current)
  }
  /// Animates a transcript that moved in one step with its viewport, when the
  /// viewport's own animation did not carry it.
  private func follow(_ shift: (from: CGFloat, animated: Bool, change: CGFloat)) {
    guard !shift.animated else { return }
    if abs(table.contentOffset.y - shift.from) > 0.5, let resize = viewportAnimation(),
      !UIAccessibility.isReduceMotionEnabled {
      // The resize was animated after its bounds were set (iOS 27).
      followViewport(from: shift.from, to: table.contentOffset.y, matching: resize)
    } else {
      followResize(from: shift.from, change: shift.change)
    }
  }
  /// The animation resizing the viewport, if any.
  private func viewportAnimation() -> CAAnimation? {
    for key in view.layer.animationKeys() ?? [] {
      guard let animation = view.layer.animation(forKey: key) as? CAPropertyAnimation,
        let path = animation.keyPath, path.hasPrefix("bounds") || path.hasPrefix("position") else { continue }
      return animation
    }
    return nil
  }
  /// A viewport that changed whole, without an animation of its own: the voice
  /// bar, a draft growing a line, a keyboard that announced itself first. One
  /// delivered a frame at a time has already moved the transcript with it.
  private func followResize(from start: CGFloat, change: CGFloat) {
    let now = CACurrentMediaTime()
    let transition = keyboardTransition.flatMap { $0.deadline > now ? $0 : nil }
    let follow = ViewportResize.follow(change: change, sinceLastChange: now - lastUnanimatedResize,
      keyboardTravel: transition?.travel)
    lastUnanimatedResize = now
    let target = table.contentOffset
    guard follow != .none, abs(target.y - start) > 0.5, !UIAccessibility.isReduceMotionEnabled else {
      // A follow begun on the first step would trail every step after it.
      if follow == .none { stopResizeFollow() }
      return
    }
    stopResizeFollow()
    let keys = Set(table.layer.animationKeys() ?? [])
    table.setContentOffset(CGPoint(x: 0, y: start), animated: false)
    CATransaction.begin()
    CATransaction.setDisableActions(false)
    if follow == .keyboard, let transition {
      // Move with the keyboard's UIKit curve, so the transcript doesn't reach
      // its final position ahead of the bar.
      UIView.animate(withDuration: transition.deadline - now, delay: 0,
        options: transition.options) { self.table.contentOffset = target }
    } else {
      // On the bar's own spring. Keyboard-sized changes are not restored to the
      // old offset: in a much taller viewport that would briefly scroll the
      // transcript out of view.
      UIView.animate(withDuration: 0.35, delay: 0, usingSpringWithDamping: 0.84,
        initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
        self.table.contentOffset = target
      }
    }
    CATransaction.commit()
    resizeFollowKeys = (table.layer.animationKeys() ?? []).filter { !keys.contains($0) }
  }
  private func stopResizeFollow() {
    for key in resizeFollowKeys { table.layer.removeAnimation(forKey: key) }
    resizeFollowKeys = []
  }
  /// Stops the transcript's movement with a viewport change where it is
  /// displayed, so a drag or a glide continues from what is on screen rather
  /// than from the destination the animation would reach.
  private func stopViewportMotion() {
    let keys = resizeFollowKeys.filter { table.layer.animation(forKey: $0) != nil }
    resizeFollowKeys = []
    guard !keys.isEmpty else { return }
    let presented = table.layer.presentation()?.bounds.origin.y ?? table.contentOffset.y
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for key in keys { table.layer.removeAnimation(forKey: key) }
    positioning = true
    table.contentOffset = CGPoint(x: 0, y: presented)
    positioning = false
    CATransaction.commit()
  }
  private var windowIDs: [String] {
    Array(orderedIDs.dropFirst(windowStart).prefix(windowSize))
  }
  private func centerWindow(on target: String) {
    if target == "bottom" { windowStart = max(0, orderedIDs.count - windowSize) }
    else if let index = orderedIDs.firstIndex(where: { items[$0]?.scrollID == target }) {
      windowStart = min(max(0, index - windowSize / 2), max(0, orderedIDs.count - windowSize))
    }
  }
  private func applyWindow(changed: Set<String> = [], animateArrival: Bool = false, animateResize: Bool = false) {
    pendingChanges.formUnion(changed)
    pendingArrival = pendingArrival || animateArrival
    pendingResize = pendingResize || animateResize
    guard !updating else { needsApply = true; return }
    // A snapshot applied mid-follow (a delivery acknowledgement while the robot
    // appears) must continue from the current position, not snap to the bottom.
    let interruptedFollow = footerDisplayLink != nil
    stopFooterFollow()
    let next = windowIDs
    let oldIDs = Set(displayedIDs)
    let changes = pendingChanges
    pendingChanges.removeAll()
    var anchor = positioned ? captureAnchor(forContentUpdate: true, excluding: changes) : nil
    if positioned, next != displayedIDs, !following, anchor.map({ next.contains($0.id) }) != false {
      // A replaced window is laid out at its old offset, then restored to the
      // reading position: two screens of rows built at once. Build them
      // without the overscan, as main did, and grow it again once idle.
      let change = resetOverscan()
      anchor = anchor.map { Anchor(id: $0.id, offset: $0.offset + change, bottom: $0.bottom) }
    }
    if positioned, next != displayedIDs, let anchor, !next.contains(anchor.id) {
      // Diffable snapshots expose the new page at the old numeric offset until
      // their completion runs. Keep the old pixels over that intermediate
      // layout; reveal only after the requested destination has settled.
      relocationReveal?.cancel()
      if relocationSnapshot == nil, let snapshot = table.snapshotView(afterScreenUpdates: false) {
        snapshot.frame = table.frame
        snapshot.backgroundColor = UIColor(NativePalette.background)
        snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        snapshot.isUserInteractionEnabled = false
        snapshot.accessibilityElementsHidden = true
        view.addSubview(snapshot)
        relocationSnapshot = snapshot
        // The table intentionally draws beyond its viewport beneath glass.
        // Hide that overflow too while the captured viewport is displayed.
        table.layer.isHidden = true
      }
      // Build the destination's screen, not its margins too, while it is hidden.
      resetOverscan()
    }
    // A history-window replacement removes rows before/after the viewport.
    // Preserve its anchor even during a drag or fling; leaving the old offset
    // in the new window can cascade through every boundary in one gesture.
    let preservesScrollingAnchor = next != displayedIDs && !following
      && anchor.map { next.contains($0.id) } == true
    let arrival = pendingArrival
    // A fast acknowledgement reconfigures the just-inserted user cell. The
    // resize animation pins the table at its final bottom, so never let it
    // take over a live glide. The glide already follows changes in height.
    let resize = pendingResize && glideLink == nil && next == displayedIDs
      && !UIAccessibility.isReduceMotionEnabled && !table.isDragging && !table.isDecelerating
    pendingArrival = false
    pendingResize = false
    displayedIDs = next
    bottomAnchoredIDs = Set(next.filter { items[$0]?.anchorToBottom == true })
    measuredHeights = measuredHeights.filter { items[$0.key] != nil }
    var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
    snapshot.appendSections([0])
    snapshot.appendItems(next)
    snapshot.reconfigureItems(next.filter { changes.contains($0) && oldIDs.contains($0) })
    updating = true
    let previousHeight = table.contentSize.height
    let previousFooterHeight = lastFooterHeight
    followingResize = resize && following
    resizePinnedOffset = followingResize ? table.contentOffset : nil
    let completed: () -> Void = { [weak self] in
      guard let self else { return }
      self.table.layoutIfNeeded()
      var deferredFooterChange: CGFloat = 0
      self.resizePinnedOffset = nil
      if self.followingResize && self.following {
        if let previousFooterHeight,
          let path = self.source.indexPath(for: "bottom"),
          let height = self.table.cellForRow(at: path)?.bounds.height {
          deferredFooterChange = height - previousFooterHeight
          self.lastFooterHeight = height
        }
        UIView.performWithoutAnimation {
          self.setRestingPadding(max(0, self.restingRoom - self.table.contentSize.height))
          // A working footer can start while the card is still shrinking.
          // Finish at the card's current visual bottom, then follow the footer
          // instead of snapping immediately to the combined final geometry.
          self.table.contentOffset = CGPoint(x: 0, y: self.bottomOffset.y - deferredFooterChange)
          self.table.layer.removeAnimation(forKey: "widget-bottom-follow")
        }
        self.followingResize = false
      }
      self.updating = false
      self.followingResize = false
      self.table.layer.removeAnimation(forKey: "widget-bottom-follow")
      if let anchor, (!resize || !self.following),
        preservesScrollingAnchor || (!self.table.isDragging && !self.table.isDecelerating) {
        self.readingAnchor = self.following ? nil : anchor
        self.restore(anchor)
      }
      // A delivery acknowledgement, document resize or history response may
      // arrive while UIKit is applying the previous snapshot. Never drop it.
      if self.needsApply {
        self.needsApply = false
        self.applyWindow()
        return
      }
      if self.positioned && self.following {
        let destination = self.bottomOffset
        let oldOffset = self.table.contentOffset
        if abs(deferredFooterChange) > 0.5 && !UIAccessibility.isReduceMotionEnabled {
          self.lastBounds = self.table.bounds.size
          self.lastContent = self.table.contentSize
          self.startFooterFollow(duration: deferredFooterChange > 0
            ? ChatActivityTiming.expansion : ChatActivityTiming.collapse, from: oldOffset.y)
        } else if self.glideLink != nil {
          if self.outgoingArrival { self.glideToBottom() }
          // Already gliding to the latest message (a send, or an earlier
          // arrival). It re-reads the bottom every frame; restarting or
          // snapping here would break the motion.
        } else if !UIAccessibility.isReduceMotionEnabled, destination.y - oldOffset.y > 0.5,
          arrival || interruptedFollow || !changes.isEmpty {
          // Retarget as the bottom moves. A new document or photo can finish
          // sizing during this scroll; a fixed destination stopped short of it,
          // leaving the latest message beneath the composer.
          self.glideToBottom()
        } else { self.table.setContentOffset(destination, animated: false) }
      }
      self.applyPendingRequest()
      self.didLayout()
      self.revealRelocation()
    }
    if resize {
      // Reconfigure and resize the hosting cell inside the same UIKit animation
      // that follows its bottom edge. The old nonanimated snapshot caused a
      // height jump, followed one frame later by a content-offset jump.
      table.animatesLayout = true
      defer { table.animatesLayout = false }
      UIView.animate(withDuration: 0.24, delay: 0, options: [.beginFromCurrentState, .curveEaseOut]) {
        self.source.apply(snapshot, animatingDifferences: true, completion: completed)
        self.table.layoutIfNeeded()
        if self.followingResize {
          let movement = CABasicAnimation(keyPath: "transform.translation.y")
          movement.fromValue = 0
          movement.toValue = previousHeight - self.table.contentSize.height
          movement.duration = 0.24
          movement.timingFunction = CAMediaTimingFunction(name: .easeOut)
          movement.fillMode = .forwards
          movement.isRemovedOnCompletion = false
          self.table.layer.add(movement, forKey: "widget-bottom-follow")
        }
      }
    } else {
      source.apply(snapshot, animatingDifferences: false) {
        if preservesScrollingAnchor {
          // UIKit finishes adjusting its old estimated offset after invoking
          // the snapshot completion. Restore after that correction, while
          // keeping scroll callbacks blocked from advancing another window.
          DispatchQueue.main.async(execute: completed)
        } else { completed() }
      }
      // The completion runs after this frame is displayed. Restore the reading
      // anchor before then too, or a reconfigured row (new reactions, a card
      // answer) shows the rows around it displaced for a frame.
      if let anchor, preservesScrollingAnchor || (!table.isDragging && !table.isDecelerating) {
        table.layoutIfNeeded()
        restore(anchor)
      }
    }
  }
  /// Keep UIKit's layout and accessibility working set bounded as well as its
  /// onscreen cells. Crossing either boundary shifts a contiguous overlapping
  /// window and retains the visible message's pixel position.
  private func advanceWindowIfNeeded() {
    guard positioned, !updating, !positioning, !scrollingToTarget, !following,
      !table.isDragging, !table.isDecelerating else { return }
    let paths = shownPaths
    guard !paths.isEmpty else { return }
    let previous = windowStart
    // Only advance in the user's direction. A short-message viewport can span
    // both overlap thresholds after a shift; reacting to both would oscillate
    // between windows and prevent the user reaching older messages.
    if dragDirection > 0, (paths.lazy.map(\.row).min() ?? 0) < 16, windowStart > 0 {
      windowStart = max(0, windowStart - windowSize / 2)
    } else if dragDirection < 0, (paths.lazy.map(\.row).max() ?? 0) > displayedIDs.count - 17,
      windowStart + displayedIDs.count < orderedIDs.count {
      windowStart = min(max(0, orderedIDs.count - windowSize), windowStart + windowSize / 2)
    }
    if previous != windowStart { applyWindow() }
  }

  private var bottomOffset: CGPoint {
    CGPoint(x: 0, y: max(-table.adjustedContentInset.top,
      table.contentSize.height - table.bounds.height + table.adjustedContentInset.bottom))
  }
  private var atBottom: Bool {
    // The bottom of search context is not the live end of the conversation.
    items["later"] == nil && windowStart + displayedIDs.count == orderedIDs.count
      && bottomOffset.y - table.contentOffset.y <= 2
  }

  /// The height between the safe insets above the composer, in which a short
  /// transcript rests on the composer.
  private var restingRoom: CGFloat {
    table.bounds.height - overscan - overhangInset - table.safeAreaInsets.top - table.safeAreaInsets.bottom
  }

  private func didLayout() {
    let start = layoutStart
    layoutStart = nil
    guard !updating, !positioning, table.bounds.height > 0, !orderedIDs.isEmpty else {
      layoutRows = [:]
      return
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer {
      recordLayoutRows()
      CATransaction.commit()
    }
    if let start, positioned, !following, !scrollingToTarget { preserveVisibleRows(from: start) }
    absorbMeasurementAbove()
    prefetchNearbyRows(shownPaths)
    // Rows moved: the margins may hold fewer than they should.
    scheduleOverscanGrowth()
    let previousBottom = max(-table.adjustedContentInset.top,
      lastContent.height - lastBounds.height + table.adjustedContentInset.bottom)
    let footerHeight = source.indexPath(for: "bottom")
      .flatMap { table.cellForRow(at: $0)?.bounds.height }
    let footerResized = footerHeight.flatMap { height in
      lastFooterHeight.map { abs(height - $0) > 0.5 }
    } ?? false
    let footerGrowing = (footerHeight ?? 0) > (lastFooterHeight ?? 0)
    lastFooterHeight = footerHeight
    // The table changes size only with the window or a rotation. The keyboard
    // and the composer change its bottom inset, in `viewportResized`.
    let viewportResized = table.bounds.size != lastBounds
    let resized = table.bounds.size != lastBounds || table.contentSize != lastContent
    let previousContentHeight = lastContent.height
    let contentGrew = table.contentSize.height > lastContent.height + 0.5
    let extraTop = max(0, restingRoom - table.contentSize.height)
    if abs(restingPadding - extraTop) > 0.5 {
      setRestingPadding(extraTop)
    }
    lastBounds = table.bounds.size
    lastContent = table.contentSize
    if !positioned {
      positioning = true
      scroll(to: initialTarget, animated: false)
      positioning = false
      // Main history waits for its first self-sizing rows. Cached reply pages
      // can join the native push as soon as their layout stops changing.
      // Later document resizes retain the same bottom/reading anchor.
      settle?.cancel()
      initialLayoutGeneration += 1
      let generation = initialLayoutGeneration
      let work = DispatchWorkItem { [weak self] in
        guard let self, !self.positioned, !self.updating else { return }
        self.table.layoutIfNeeded()
        guard self.initialLayoutGeneration == generation else { return }
        guard self.visibleDocumentsReady else {
          // WebKit can be quiet for much longer than a layout debounce while
          // parsing diagrams or starting its process. Silence is not readiness.
          self.didLayout()
          return
        }
        self.positioned = true
        self.table.historyRevealed = true
        self.following = self.initialTarget == "bottom"
        self.onPositioned()
        self.highlightTarget = self.initialTarget == "bottom" ? nil : self.initialTarget
        self.showTargetHighlight()
        self.reportScroll()
        self.scheduleOverscanGrowth()
      }
      settle = work
      if initialLayout == .nextLayout && visibleDocumentsReady {
        DispatchQueue.main.async(execute: work)
      } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
      }
    } else if resized && following && glideLink != nil && !table.isDragging && !viewportResized
      && table.contentSize.height < previousContentHeight - 0.5 && glideOffset > bottomOffset.y + 0.5
      && !UIAccessibility.isReduceMotionEnabled {
      // The robot collapsed (or a row shrank) beneath a glide to the latest
      // message, ending the content above the glide's position. UIKit clamps
      // the model offset to the shorter content in this pass; continue from
      // the glide's last displayed offset with the footer's collapse timing,
      // so the robot leaves without a jump or leftover gap.
      let from = glideOffset
      stopGlide()
      positioning = true
      startFooterFollow(duration: ChatActivityTiming.collapse, from: from)
      positioning = false
    } else if resized && following && !table.isDragging && !scrollingToTarget {
      positioning = true
      if viewportResized {
        table.setContentOffset(bottomOffset, animated: false)
      } else if footerResized && !UIAccessibility.isReduceMotionEnabled {
        // Hosting cells report the footer's final intrinsic height. Follow that
        // change with the same timing as the robot instead of jumping 64 points.
        startFooterFollow(
          duration: footerGrowing ? ChatActivityTiming.expansion : ChatActivityTiming.collapse,
          from: previousBottom)
      } else if contentGrew && !UIAccessibility.isReduceMotionEnabled {
        // A row near the end finished sizing (a document or photo). Follow it as
        // an arrival does, instead of moving the whole transcript in one frame.
        glideToBottom()
      } else {
        table.setContentOffset(bottomOffset, animated: false)
      }
      positioning = false
    } else if !following && !table.isDragging && !table.isDecelerating,
      !scrollingToTarget, let readingAnchor {
      // Self-sizing hosting/document cells can finish after the snapshot's
      // completion, including offset-only corrections with unchanged size.
      restore(readingAnchor)
    }
    if positioned { reportScroll() }
  }

  private func prefetchNearbyRows(_ paths: [IndexPath]) {
    guard let first = paths.lazy.map(\.row).min(), let last = paths.lazy.map(\.row).max(),
      !orderedIDs.isEmpty else { return }
    let lower = max(0, windowStart + first - 12)
    let upper = min(orderedIDs.count - 1, windowStart + last + 12)
    guard lower <= upper, prefetchedRange != lower...upper else { return }
    // During a swipe only the entering edge needs work. An item or ordering
    // change clears the range in update(), so changed versions are revisited.
    let previous = prefetchedRange
    prefetchedRange = lower...upper
    let visible = (windowStart + first)...(windowStart + last)
    // Farthest first: the most recent requests are measured first.
    let indices = (lower...upper).filter { previous?.contains($0) != true }.sorted {
      max(visible.lowerBound - $0, $0 - visible.upperBound) > max(visible.lowerBound - $1, $1 - visible.upperBound)
    }
    for index in indices {
      let id = orderedIDs[index]
      guard let item = items[id], let prefetch = item.prefetch,
        prefetchedVersions[id] != item.version else { continue }
      prefetchedVersions[id] = item.version
      prefetch()
    }
  }
  /// Rows' content frames after a layout pass. Scrolling changes only the offset;
  /// the next pass compares these to find rows UIKit resized or moved.
  private func recordLayoutRows() {
    var rows: [String: CGRect] = [:]
    for path in table.indexPathsForVisibleRows ?? [] {
      guard let id = source.itemIdentifier(for: path) else { continue }
      let frame = table.rectForRow(at: path)
      rows[id] = frame
      measuredHeights[id] = frame.height
    }
    layoutRows = rows
  }
  /// Rows on screen before UIKit's layout pass, in the table's current geometry.
  /// Corrections UIKit makes between passes are already reflected here.
  private func captureLayoutStart() {
    layoutStart = nil
    absorbMeasurementAbove()
    guard positioned, !updating, !positioning, !following, !scrollingToTarget, !layoutRows.isEmpty else { return }
    var rows: [String: CGRect] = [:]
    for id in layoutRows.keys {
      if let path = source.indexPath(for: id) { rows[id] = table.rectForRow(at: path) }
    }
    layoutStart = (table.contentOffset.y, rows)
  }
  /// While the list follows the latest message, rows above the screen keep their
  /// estimated heights until something builds them; assistive technologies and UI
  /// tests that read the whole transcript build every row. Their real heights
  /// move everything on screen without changing any of it. Absorb that at once:
  /// the latest message stays where it is, instead of leaving the screen and
  /// being glided back to through everything measured above it.
  private func absorbMeasurementAbove() {
    // The first row that reaches the screen: rows built ahead above it, in the
    // overscan, are above the screen too.
    let region = shownRegion
    guard positioned, following, !updating, !positioning, footerDisplayLink == nil,
      !table.isDragging, !table.isDecelerating,
      let top = layoutRows.filter({ $0.value.maxY > region.minY }).min(by: { $0.value.minY < $1.value.minY }),
      let path = source.indexPath(for: top.key) else { return }
    let shift = table.rectForRow(at: path).minY - top.value.minY
    guard abs(shift) > 0.5 else { return }
    var y = table.contentOffset.y + shift
    // UIKit already moves the offset for a row that changes height within the
    // table's top inset (built ahead in the overscan), along with its content
    // size; adding the shift again would move everything on screen by as
    // much. At rest on the latest message, stay on it. Before UIKit's layout
    // pass applies the new heights, the content size hasn't changed and the
    // shift alone keeps the latest message in place.
    if glideLink == nil, abs(table.contentSize.height - lastContent.height) > 0.5 {
      if abs(bottomOffset.y - table.contentOffset.y) <= abs(shift) + 0.5 { y = bottomOffset.y }
      y = min(y, bottomOffset.y)
    }
    // What remains is a change on screen or below it, followed as before.
    lastContent.height += shift
    positioning = true
    if abs(table.contentOffset.y - y) > 0.01 { table.contentOffset = CGPoint(x: table.contentOffset.x, y: y) }
    positioning = false
    for id in Array(layoutRows.keys) {
      if let path = source.indexPath(for: id) { layoutRows[id] = table.rectForRow(at: path) }
    }
  }
  /// UIKit's layout pass applies hosting-cell size changes (WebKit documents,
  /// cards, media) by growing the row downward, and sometimes corrects an
  /// entering row's estimated height the same way, moving every row after it.
  /// Keep the unchanged row nearest the viewport's center in place instead: rows
  /// above it extend upward and rows below it downward, so the content being
  /// read does not jump during or after a scroll.
  private func preserveVisibleRows(from start: (offset: CGFloat, rows: [String: CGRect])) {
    let inset = table.adjustedContentInset
    let top = start.offset + inset.top
    let bottom = start.offset + table.bounds.height - inset.bottom
    let center = (top + bottom) / 2
    var anchor: (before: CGRect, after: CGRect, distance: CGFloat)?
    for (id, before) in start.rows where before.maxY > top && before.minY < bottom {
      guard let path = source.indexPath(for: id) else { continue }
      let after = table.rectForRow(at: path)
      guard abs(after.height - before.height) <= 0.5 else { continue }
      let distance = max(0, before.minY - center, center - before.maxY)
      if anchor.map({ distance < $0.distance }) ?? true { anchor = (before, after, distance) }
    }
    guard let anchor else { return }
    let shift = (anchor.after.minY - anchor.before.minY) - (table.contentOffset.y - start.offset)
    guard abs(shift) > 0.5 else { return }
    var y = table.contentOffset.y + shift
    let minimum = -inset.top
    let maximum = max(minimum, table.contentSize.height - table.bounds.height + inset.bottom)
    // Leave an active rubber-band overscroll alone; otherwise stay in bounds.
    if (minimum...maximum).contains(table.contentOffset.y) { y = min(max(y, minimum), maximum) }
    positioning = true
    // Assigning the offset keeps UIKit's drag/deceleration running, as it does
    // for its own estimated-height corrections.
    table.contentOffset = CGPoint(x: table.contentOffset.x, y: y)
    positioning = false
    if readingAnchor != nil { readingAnchor = captureAnchor() }
  }

  private var visibleDocumentsReady: Bool {
    func ready(_ view: UIView) -> Bool {
      if let document = view as? HistoryLayoutReadiness, !document.historyLayoutReady { return false }
      return view.subviews.allSatisfy(ready)
    }
    let region = shownRegion
    return table.visibleCells.filter { $0.frame.intersects(region) }.allSatisfy(ready)
  }

  private func applyPendingRequest() {
    guard positioned, let request = pendingRequest else { return }
    guard let item = items.values.first(where: { $0.scrollID == request.id }),
      source.indexPath(for: item.id) != nil, !updating else { return }
    pendingRequest = nil
    // The send snapshot can finish after the reader has started dragging.
    // Starting a glide here would cancel on its first frame but leave following
    // enabled, so a later delivery update would pull the reader back down.
    if request.id == "bottom", table.isDragging {
      outgoingArrival = false
      return
    }
    following = request.id == "bottom"
    highlightTarget = request.id == "bottom" ? nil : request.id
    if highlightTarget == nil { clearHighlight() }
    scroll(to: request.id, animated: request.animated && !UIAccessibility.isReduceMotionEnabled)
    if !scrollingToTarget { showTargetHighlight() }
    revealRelocation()
    reportScroll()
  }
  private func revealRelocation() {
    guard let snapshot = relocationSnapshot else { return }
    relocationReveal?.cancel()
    if glideLink != nil, !updating, pendingRequest == nil {
      // The destination is already gliding into place a screen from its end.
      // Fade the old window's pixels out over that motion instead of holding
      // them until it stops, which made a distant send a single-frame swap.
      relocationSnapshot = nil
      relocationReveal = nil
      table.layer.isHidden = false
      UIView.animate(withDuration: 0.2, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
        snapshot.alpha = 0
      } completion: { _ in snapshot.removeFromSuperview() }
      return
    }
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      if self.updating || self.positioning || self.pendingRequest != nil || self.scrollingToTarget {
        self.revealRelocation()
        return
      }
      self.table.layoutIfNeeded()
      self.didLayout()
      self.relocationSnapshot?.removeFromSuperview()
      self.relocationSnapshot = nil
      self.table.layer.isHidden = false
      self.relocationReveal = nil
    }
    relocationReveal = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
  }
  private func scroll(to id: String, animated: Bool) {
    guard let item = items.values.first(where: { $0.scrollID == id }),
      let path = source.indexPath(for: item.id) else { return }
    readingAnchor = nil
    if animated {
      // UIKit's animated scrollToRow used a fixed ease-in-out to an estimated
      // row offset and reported its end only if it actually moved. Its stale
      // scrollingToTarget then blocked following the robot after a send.
      if id == "bottom" { glideToBottom() } else { glide(to: middleOffset(of: item.id)) }
      return
    }
    stopGlide()
    stopFooterFollow()
    // The destination's rows are built at once; build the screen's, not its margins too.
    resetOverscan()
    scrollingToTarget = true
    table.scrollToRow(at: path, at: id == "bottom" ? .bottom : .middle, animated: false)
    table.layoutIfNeeded()
    if id == "bottom" { table.setContentOffset(bottomOffset, animated: false) }
    scrollingToTarget = false
    if !following { readingAnchor = captureAnchor() }
  }
  private var visibleHeight: CGFloat {
    max(1, table.bounds.height - table.adjustedContentInset.top - table.adjustedContentInset.bottom)
  }
  /// The offset that centers a row, as scrollToRow(at:at: .middle) does,
  /// re-read each frame so a row that finishes sizing is still centered.
  private func middleOffset(of id: String) -> () -> CGFloat? {
    { [weak self] in
      guard let self, let path = self.source.indexPath(for: id) else { return nil }
      let y = self.table.rectForRow(at: path).midY - self.table.adjustedContentInset.top - self.visibleHeight / 2
      return min(max(y, -self.table.adjustedContentInset.top), self.bottomOffset.y)
    }
  }
  private func glideToBottom() {
    let sending = outgoingArrival
    outgoingArrival = false
    glide(to: { [weak self] in self?.bottomOffset.y }, sending: sending)
  }
  private enum Glide {
    /// Critically damped (no overshoot), like iMessage's scroll to the latest
    /// message: about 90% of the way in 0.23 s, settled within ~0.45-0.65 s.
    static let omega: CGFloat = 2 * .pi / 0.45
    /// Leave at once rather than easing in from rest, without a launch so
    /// fast it reads as a jump: a fraction of the spring's natural speed.
    static let launch: CGFloat = 0.35
    /// Longer distances start this many viewports from the destination.
    static let reach: CGFloat = 1.2
  }
  /// Moves the real content offset each frame with a critically damped spring
  /// toward a target re-read every frame, so rows that finish sizing (a photo,
  /// a document, the robot appearing) during the motion are followed instead
  /// of stopped short of. Unlike animating the layer, UITableView mounts the
  /// rows passed on the way. A running glide keeps its position and velocity
  /// and only adopts a new target nearby; a distant one starts over. A drag
  /// cancels it immediately.
  private func glide(to target: @escaping () -> CGFloat?, sending: Bool = false) {
    glideTarget = target
    if glideLink != nil {
      if sending, let destination = target() {
        // A new send starts at the restored anchor, including any correction
        // made by the last snapshot.
        glideApplied = table.contentOffset.y
        glideOffset = glideApplied
        sendMotion = SendScrollMotion(from: glideApplied, to: destination)
        return
      }
      // A distant new destination (the latest message, requested during a
      // glide to the top) starts a screen from it, as from rest, rather than
      // racing there from this glide's speed through every row in between.
      guard !sending, let destination = target(),
        abs(destination - table.contentOffset.y) > visibleHeight * Glide.reach else { return }
      stopGlide()
      glideTarget = target
    }
    // Continue from what is on screen, including a robot follow or a keyboard
    // movement in flight.
    stopViewportMotion()
    stopFooterFollow()
    guard var destination = target() else { return }
    var start = table.contentOffset.y
    // A multiline draft may still cover most of the history on the first
    // layout. Allow for the space the composer will release before treating
    // an ordinary send as a distant jump.
    let sendHeight = sending ? (table.window?.bounds.height ?? 0) / 2 : 0
    let reach = max(visibleHeight, sendHeight) * Glide.reach
    if abs(destination - start) > reach {
      // A distant destination: start a screen away from it instead of racing
      // through (or rendering) everything in between. Telegram and Messages
      // do the same. The old pixels fade out over the start of the motion.
      crossfadeContent()
      // Build the screen it starts from, not its margins too, at the jump.
      if overscan > 0 {
        let change = overscan
        resetOverscan()
        start += change
        destination = target() ?? destination + change
      }
      start = destination - (destination > start ? reach : -reach)
      positioning = true
      table.contentOffset = CGPoint(x: table.contentOffset.x, y: start)
      positioning = false
      destination = target() ?? destination
    }
    sendMotion = sending ? SendScrollMotion(from: start, to: destination) : nil
    glideOffset = start
    glideApplied = table.contentOffset.y
    glideVelocity = Glide.launch * Glide.omega * (destination - start)
    glideTime = CACurrentMediaTime()
    scrollingToTarget = true
    readingAnchor = nil
    #if DEBUG
    if recordsMotion { glideStartTime = glideTime; motionSamples = [[0, Double(start), Double(destination)]] }
    #endif
    let link = CADisplayLink(target: self, selector: #selector(stepGlide(_:)))
    let rate = Float(view.window?.screen.maximumFramesPerSecond ?? 60)
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: rate, preferred: rate)
    glideLink = link
    link.add(to: .main, forMode: .common)
  }
  @objc private func stepGlide(_ link: CADisplayLink) {
    guard !table.isDragging, let target = glideTarget() else { stopGlide(); return }
    // Snapshot completion restores the captured anchor. Advancing between
    // capture and restoration would play that movement backwards on completion.
    if updating && following {
      glideTime = link.targetTimestamp
      return
    }
    // Advance at most one 60 Hz frame per displayed frame. After a stall (the
    // first frame often follows mounting a new history window) the curve
    // resumes where it was instead of covering the stall's distance at once.
    let dt = CGFloat(min(max(link.targetTimestamp - glideTime, 0), 1.0 / 60))
    glideTime = link.targetTimestamp
    // Integrate an unrounded position: UIKit rounds the offset to pixels, and
    // re-reading it stalled the spring's sub-pixel tail short of the bottom.
    // Adopt only deliberate shifts, such as anchor restoration for a row
    // reconfigured mid-glide (a delivery acknowledgement).
    let shift = table.contentOffset.y - glideApplied
    if abs(shift) > 0.01 { glideOffset += shift }
    var next: CGFloat
    let settled: Bool
    if let sample = sendMotion?.step(dt: dt, target: target, shift: shift) {
      next = sample.offset
      glideVelocity = sample.velocity
      settled = sample.settled
    } else {
      sendMotion = nil
      let error = glideOffset - target
      let omega = Glide.omega
      let decay = exp(-omega * dt)
      let pull = glideVelocity + omega * error
      next = target + (error + pull * dt) * decay
      glideVelocity = (glideVelocity - omega * pull * dt) * decay
      settled = abs(next - target) < 0.3 && abs(glideVelocity) < 15
    }
    if settled { next = target }
    positioning = true
    table.contentOffset = CGPoint(x: table.contentOffset.x, y: next)
    positioning = false
    glideOffset = next
    glideApplied = table.contentOffset.y
    #if DEBUG
    if recordsMotion { motionSamples.append([link.targetTimestamp - glideStartTime, Double(next), Double(target)]) }
    #endif
    if settled {
      stopGlide(settled: true)
      if !following { readingAnchor = captureAnchor() }
      showTargetHighlight()
    }
    reportScroll()
  }
  private func stopGlide(settled: Bool = false) {
    guard let link = glideLink else { return }
    link.invalidate()
    glideLink = nil
    glideVelocity = 0
    sendMotion = nil
    glideTarget = { nil }
    scrollingToTarget = false
    #if DEBUG
    recordMotion(kind: "glide", duration: motionSamples.last?.first ?? 0, completed: settled)
    #endif
  }
  /// Cross-fades a long programmatic move that cannot be shown as motion.
  private func crossfadeContent() {
    guard relocationSnapshot == nil, table.window != nil,
      let snapshot = table.snapshotView(afterScreenUpdates: false) else { return }
    snapshot.frame = table.frame
    snapshot.backgroundColor = UIColor(NativePalette.background)
    snapshot.isUserInteractionEnabled = false
    snapshot.accessibilityElementsHidden = true
    view.addSubview(snapshot)
    UIView.animate(withDuration: 0.2, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
      snapshot.alpha = 0
    } completion: { _ in snapshot.removeFromSuperview() }
  }
  private struct Anchor { let id: String; let offset: CGFloat; let bottom: Bool }
  private func captureAnchor(forContentUpdate: Bool = false, excluding changed: Set<String> = []) -> Anchor? {
    // Pagination controls move when a page is inserted. Anchor an actual message
    // underneath them, otherwise loading earlier history jumps to the new page.
    let messages = (table.indexPathsForVisibleRows ?? []).sorted().compactMap { path -> (String, CGRect)? in
      guard let id = source.itemIdentifier(for: path), !["earlier", "later", "bottom"].contains(id) else { return nil }
      return (id, table.rectForRow(at: path))
    }
    // Keep the unchanged message nearest the viewport's center in place, as a
    // layout pass does. A row above it that gains reactions, a card answer or a
    // longer document then extends upward instead of pushing what is being read.
    let inset = table.adjustedContentInset
    let center = table.contentOffset.y + (inset.top + table.bounds.height - inset.bottom) / 2
    let distance = { (rect: CGRect) in max(0, rect.minY - center, center - rect.maxY) }
    guard let (id, rect) = messages.filter({ !changed.contains($0.0) }).min(by: { distance($0.1) < distance($1.1) })
      ?? messages.first else { return nil }
    let bottom = forContentUpdate && bottomAnchoredIDs.contains(id) && items[id]?.anchorToBottom == false
    return Anchor(id: id, offset: (bottom ? rect.maxY : rect.minY) - table.contentOffset.y, bottom: bottom)
  }
  private func restore(_ anchor: Anchor) {
    guard let path = source.indexPath(for: anchor.id) else { return }
    positioning = true
    defer { positioning = false }
    // A keyboard resize can move the saved reading position outside the new
    // viewport. Mounting that row and restoring its now-offscreen offset would
    // immediately unmount it and request the same layout again indefinitely.
    let estimated = table.rectForRow(at: path)
    let expectedTop = anchor.bottom ? anchor.offset - estimated.height : anchor.offset
    let visibleTop = table.adjustedContentInset.top
    let visibleBottom = table.bounds.height - table.adjustedContentInset.bottom
    if readingAnchor != nil,
      expectedTop >= visibleBottom || expectedTop + estimated.height <= visibleTop {
      readingAnchor = captureAnchor()
      return
    }
    // Resolve estimated heights around the anchor, then restore its pixel offset.
    if table.indexPathsForVisibleRows?.contains(path) != true {
      table.scrollToRow(at: path, at: .top, animated: false)
      table.layoutIfNeeded()
    }
    let rect = table.rectForRow(at: path)
    // Keyboard dismissal enlarges the viewport. An anchor captured in the
    // smaller viewport can now lie past the scrollable end; repeatedly writing
    // that offset fights UIKit's clamping and schedules another layout forever.
    let desired = (anchor.bottom ? rect.maxY : rect.minY) - anchor.offset
    let y = min(bottomOffset.y, max(-table.adjustedContentInset.top, desired))
    if abs(table.contentOffset.y - y) > 0.5 {
      table.setContentOffset(CGPoint(x: 0, y: y), animated: false)
    }
    if abs(desired - y) > 0.5, readingAnchor != nil {
      readingAnchor = captureAnchor()
    }
  }
  func tableView(_ tableView: UITableView, estimatedHeightForRowAt indexPath: IndexPath) -> CGFloat {
    guard let id = source.itemIdentifier(for: indexPath) else { return 90 }
    return measuredHeights[id] ?? 90
  }
  func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
    if let id = source.itemIdentifier(for: indexPath) { measuredHeights[id] = cell.bounds.height }
  }
  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    // The finger takes over at once, wherever a glide or follow has reached,
    // including the transcript's movement with a keyboard still settling.
    stopViewportMotion()
    stopGlide()
    stopFooterFollow()
    resizePinnedOffset = nil
    table.layer.removeAnimation(forKey: "widget-bottom-follow")
    // onDrag dismissal can post keyboardWillHide before this callback, so the
    // dismissal flag is consumed when the scroll ends rather than reset here.
    highlightTarget = nil
    if pendingRequest?.id == "bottom" { pendingRequest = nil }
    outgoingArrival = false
    followingAtDragStart = following
    following = false
    scrollingToTarget = false
    readingAnchor = nil
    dragDirection = table.panGestureRecognizer.velocity(in: table).y
    feedback.begin()
    _ = feedback.observe(remaining: Double(bottomOffset.y - table.contentOffset.y), scrollable: true)
    reportScroll()
    // Last: the keyboard can resize the viewport before this returns, and the
    // transcript's movement with it must not be stopped as a follow in flight.
    onDismissKeyboard()
  }
  /// A status-bar tap. UIKit's own scroll to the top sets the offset every
  /// frame toward a destination fixed at its start, undoing anything else that
  /// moves the offset meanwhile (the margins growing, an anchor kept for a row
  /// that changed height), and left the list following the latest message.
  /// Glide there as to any other row, reading from the top as a drag there
  /// would be.
  func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
    let top = -table.adjustedContentInset.top
    // A short transcript rests on the composer, its top and end together.
    guard positioned, !updating, bottomOffset.y - top > 1 else { return false }
    highlightTarget = nil
    if pendingRequest?.id == "bottom" { pendingRequest = nil }
    outgoingArrival = false
    following = false
    readingAnchor = nil
    // A new motion, not a retarget: a glide still settling on the latest
    // message would race from there through every row on the way up, rather
    // than starting a screen from the top as a distant destination does.
    stopGlide()
    if UIAccessibility.isReduceMotionEnabled {
      stopFooterFollow()
      resetOverscan()
      scrollingToTarget = true
      table.setContentOffset(CGPoint(x: table.contentOffset.x, y: -table.adjustedContentInset.top), animated: false)
      scrollingToTarget = false
      readingAnchor = captureAnchor()
    } else {
      glide(to: { [weak self] in self.map { -$0.table.adjustedContentInset.top } })
    }
    reportScroll()
    return false
  }
  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if !positioning, let pinned = resizePinnedOffset,
      abs(table.contentOffset.y - pinned.y) > 0.5 {
      // UITableView may clamp its offset on the final self-sizing frame before
      // its snapshot completion runs. Keep that model correction from flashing
      // underneath the presentation-layer bottom-follow animation.
      positioning = true
      table.setContentOffset(pinned, animated: false)
      positioning = false
      return
    }
    guard positioned, !updating, !positioning else { return }
    // Self-sizing can correct only the offset, without changing contentSize.
    // While idle, such a correction must retain the last reading anchor too.
    if !following, !table.isDragging, !table.isDecelerating,
      !scrollingToTarget, let readingAnchor {
      restore(readingAnchor)
    }
    if table.isDragging {
      let velocity = table.panGestureRecognizer.velocity(in: table).y
      if abs(velocity) > 1 { dragDirection = velocity }
    }
    if feedback.observe(remaining: Double(max(0, bottomOffset.y - table.contentOffset.y)),
      scrollable: windowStart + displayedIDs.count == orderedIDs.count
        && table.contentSize.height > table.bounds.height - overscan - overhangInset) {
      NativeHaptics.play(.selection, source: "chat.latest-scroll")
    }
    advanceWindowIfNeeded()
    loadAdjacentPageIfNeeded()
    reportScroll()
  }
  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { endScroll() }
  }
  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { endScroll() }
  func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
    // Programmatic motion runs on this controller's display links; their own
    // completion clears scrollingToTarget. Any other UIKit animation must not
    // leave it set, which would stop the list following the latest message.
    guard scrollingToTarget, glideLink == nil, footerDisplayLink == nil else { return }
    scrollingToTarget = false
    // UIKit can deliver this callback while an anchor restoration cancels an
    // earlier scroll, or during a snapshot whose completion restores/reports
    // the saved anchor. Do not replace that anchor with intermediate geometry.
    guard !positioning, !updating else { return }
    if !following { readingAnchor = captureAnchor() }
    else if bottomOffset.y - table.contentOffset.y > 2 && !UIAccessibility.isReduceMotionEnabled {
      glideToBottom()
    } else if bottomOffset.y - table.contentOffset.y > 2 { table.setContentOffset(bottomOffset, animated: false) }
    reportScroll()
  }
  private func endScroll() {
    // Programmatic anchor restoration can end UIKit's deceleration. Its
    // intermediate geometry must not replace the anchor being restored.
    guard !updating, !positioning else { return }
    // Swiping the transcript to put the keyboard away is not a request to read
    // older messages. Without this, the shorter keyboard inset left the latest
    // messages behind the composer and later replies stopped sliding in.
    let dismissal = keyboardDismissedByDrag
    keyboardDismissedByDrag = nil
    // A row requested while a fling coasts ends the coast from inside its own
    // scroll (scrollToRow stops UIKit's deceleration) before the offset moves,
    // or glides from wherever the coast stops. That motion owns the position:
    // the coast ending near the latest message is not the reader resting there.
    if scrollingToTarget {
      feedback.end()
      dragDirection = 0
      return
    }
    if atBottom { following = true }
    // A dismissal swipe moves the transcript about a keyboard's height; a
    // longer drag back through history is reading and keeps its position.
    if !following, followingAtDragStart, let dismissal,
      bottomOffset.y - table.contentOffset.y
        <= max(Self.arrivalFollowDistance, dismissal, visibleHeight / 2)
    {
      following = true
      readingAnchor = nil
      if UIAccessibility.isReduceMotionEnabled {
        table.setContentOffset(bottomOffset, animated: false)
      } else {
        glideToBottom()
      }
    }
    readingAnchor = following ? nil : captureAnchor()
    feedback.end()
    // Shift the overlapping window once the gesture has settled. Replacing
    // rows during a fling lets UIKit apply offset corrections in its old
    // coordinate space, even after restoring the new window's anchor.
    advanceWindowIfNeeded()
    loadAdjacentPageIfNeeded()
    dragDirection = 0
    reportScroll()
  }
  private func loadAdjacentPageIfNeeded() {
    guard positioned, !updating, !positioning, !scrollingToTarget,
      earlierPage != nil || laterPage != nil, case let paths = shownPaths,
      let first = paths.lazy.map(\.row).min(), let last = paths.lazy.map(\.row).max() else { return }
    let direction = pageTrigger.update(firstVisible: windowStart + first,
      lastVisible: windowStart + last, count: orderedIDs.count,
      direction: Double(dragDirection), earlier: earlierPage, later: laterPage)
    guard let direction else { return }
    // Scroll callbacks can run inside a UIKit/SwiftUI layout pass.
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      switch direction {
      case .earlier: self.onLoadEarlier()
      case .later: self.onLoadLater()
      }
    }
  }
  private func clearHighlight() {
    highlightedMessage?.stop()
    highlightedMessage = nil
    highlightedCell = nil
  }
  /// Flash only the message content, after positioning. Its overlay never
  /// participates in row sizing and becomes transparent again in 650 ms.
  private func showTargetHighlight() {
    func surface(in view: UIView, target: String) -> MessageJumpFlashView? {
      if let flash = view as? MessageJumpFlashView, flash.messageID == target { return flash }
      for child in view.subviews {
        if let flash = surface(in: child, target: target) { return flash }
      }
      return nil
    }
    guard presentationFinished, let target = highlightTarget,
      let item = items.values.first(where: { $0.scrollID == target }),
      let path = source.indexPath(for: item.id), let cell = table.cellForRow(at: path),
      let flash = surface(in: cell.contentView, target: target) else { return }
    highlightTarget = nil
    clearHighlight()
    highlightedCell = cell
    highlightedMessage = flash
    lastHighlightedMessageID = target
    flash.flash()
  }
  private func reportScroll() {
    guard positioned else { return }
    let value = (atBottom, following)
    guard reported?.0 != value.0 || reported?.1 != value.1 else { return }
    reported = value
    DispatchQueue.main.async { [weak self] in self?.onScroll(value.0, value.1) }
  }
  /// Moves the scroll layer's presentation with the timing of an animation already
  /// running on the table (a keyboard resize), while the model holds the final offset.
  private func followViewport(from start: CGFloat, to target: CGFloat, matching resize: CAAnimation) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    table.setContentOffset(CGPoint(x: 0, y: target), animated: false)
    let movement = Self.movement(matching: resize)
    movement.fromValue = start
    movement.toValue = target
    table.layer.add(movement, forKey: "viewport-follow")
    if !resizeFollowKeys.contains("viewport-follow") { resizeFollowKeys.append("viewport-follow") }
    CATransaction.commit()
  }
  /// Shows a transcript moved in one step under a gesture travelling with its
  /// viewport instead. Additive, so the finger's own movement, applied to the
  /// model offset, shows at once on top of it.
  private func followUnderGesture(by distance: CGFloat, matching resize: CAAnimation) {
    guard abs(distance) > 0.5 else { return }
    let movement = Self.movement(matching: resize)
    movement.isAdditive = true
    movement.fromValue = distance
    movement.toValue = 0
    gestureFollows += 1
    let key = "gesture-follow-\(gestureFollows)"
    table.layer.add(movement, forKey: key)
    resizeFollowKeys.append(key)
  }
  /// A movement of the transcript on a viewport animation's timing.
  private static func movement(matching resize: CAAnimation) -> CABasicAnimation {
    let movement: CABasicAnimation
    if let spring = resize as? CASpringAnimation {
      let follow = CASpringAnimation(keyPath: "bounds.origin.y")
      follow.mass = spring.mass
      follow.stiffness = spring.stiffness
      follow.damping = spring.damping
      follow.initialVelocity = spring.initialVelocity
      movement = follow
    } else {
      movement = CABasicAnimation(keyPath: "bounds.origin.y")
    }
    movement.duration = resize.duration
    movement.beginTime = resize.beginTime
    movement.speed = resize.speed
    movement.timeOffset = resize.timeOffset
    movement.timingFunction = resize.timingFunction
    movement.fillMode = .backwards
    return movement
  }
  private func startFooterFollow(duration: CFTimeInterval, from offset: CGFloat) {
    stopGlide()
    stopFooterFollow()
    footerTicked = false
    footerStartTime = CACurrentMediaTime()
    footerStartOffset = offset
    footerDuration = duration
    footerCollapsing = bottomOffset.y < offset
    animateFooterOffset(from: offset, to: bottomOffset.y, duration: duration)
    #if DEBUG
    if recordsMotion { motionSamples = [[0, Double(offset), Double(bottomOffset.y)]] }
    #endif
    scrollingToTarget = true
    let link = CADisplayLink(target: self, selector: #selector(followFooter(_:)))
    let rate = Float(view.window?.screen.maximumFramesPerSecond ?? 60)
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: rate, preferred: rate)
    footerDisplayLink = link
    link.add(to: .main, forMode: .common)
  }
  private func animateFooterOffset(from start: CGFloat, to target: CGFloat, duration: CFTimeInterval) {
    footerTargetOffset = target
    // Animate the scroll layer's presentation, while its model already has the
    // final offset. Repeated model-offset writes let UIKit expose an intermediate
    // clamp frame when a self-sizing footer appears or disappears.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    positioning = true
    table.setContentOffset(CGPoint(x: 0, y: target), animated: false)
    positioning = false
    let movement = CABasicAnimation(keyPath: "bounds.origin.y")
    movement.fromValue = start
    movement.toValue = target
    movement.duration = max(0.001, duration)
    movement.timingFunction = footerCollapsing
      ? CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.3, 1)
      : CAMediaTimingFunction(name: .easeInEaseOut)
    table.layer.add(movement, forKey: "activity-bottom-follow")
    CATransaction.commit()
  }
  @objc private func followFooter(_ link: CADisplayLink) {
    guard following, !table.isDragging else { stopFooterFollow(); return }
    footerTicked = true
    let elapsed = max(0, link.timestamp - footerStartTime)
    let progress = min(1, elapsed / footerDuration)
    let presented = table.layer.presentation()?.bounds.origin.y ?? table.contentOffset.y
    if abs(bottomOffset.y - footerTargetOffset) > 0.5 {
      animateFooterOffset(from: presented, to: bottomOffset.y, duration: footerDuration - elapsed)
    }
    #if DEBUG
    if recordsMotion { motionSamples.append([elapsed, Double(presented), Double(bottomOffset.y)]) }
    #endif
    if progress >= 1 { stopFooterFollow(); reportScroll() }
  }
  private func stopFooterFollow() {
    guard footerDisplayLink != nil else { return }
    // Stopped in the turn it started (a send's scroll request right after the
    // arrival): nothing has been displayed yet, so it is still at its start.
    // Reading the uncommitted presentation snapped to the destination instead.
    let presented = footerTicked
      ? table.layer.presentation()?.bounds.origin ?? table.contentOffset
      : CGPoint(x: table.contentOffset.x, y: footerStartOffset)
    footerDisplayLink?.invalidate()
    footerDisplayLink = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    table.layer.removeAnimation(forKey: "activity-bottom-follow")
    positioning = true
    table.setContentOffset(presented, animated: false)
    positioning = false
    CATransaction.commit()
    scrollingToTarget = false
    #if DEBUG
    recordMotion(kind: "follow", duration: footerDuration,
      completed: (motionSamples.last?.first ?? 0) >= footerDuration)
    #endif
  }
  #if DEBUG
  private func recordMotion(kind: String, duration: CFTimeInterval, completed: Bool) {
    guard recordsMotion, !motionSamples.isEmpty else { return }
    // Optional QA evidence: numeric geometry only, buffered until movement
    // ends. This distinguishes recorder gaps from missed display-link ticks.
    motionRecords.append(["kind": kind, "duration": duration, "samples": motionSamples,
      "completed": completed])
    if let data = try? JSONSerialization.data(withJSONObject: motionRecords) {
      try? data.write(to: FileManager.default.temporaryDirectory
        .appendingPathComponent("chat-motion-diagnostics.json"), options: .atomic)
    }
    motionSamples = []
  }
  #endif
  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    presentationFinished = false
    clearHighlight()
    followingResize = false
    resizePinnedOffset = nil
    table.layer.removeAnimation(forKey: "widget-bottom-follow")
    stopGlide()
    stopFooterFollow()
  }
  @objc private func dismissKeyboard(_ gesture: UITapGestureRecognizer) {
    defer { keyboardDismissedByDrag = nil }
    guard view.safeAreaLayoutGuide.layoutFrame.contains(gesture.location(in: view)) else { return }
    onDismissKeyboard()
    view.window?.endEditing(true)
  }
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    guard view.safeAreaLayoutGuide.layoutFrame.contains(touch.location(in: view)) else { return false }
    if KeyboardPreservingControlView.contains(touch) { return false }
    var candidate = touch.view
    while let view = candidate, view !== table {
      if view is UIControl || view is UITextView || view is UITextField { return false }
      candidate = view.superview
    }
    return true
  }
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
}

#if DEBUG
/// Optional QA evidence for scroll smoothness (`--trace-scroll-frames`): each
/// display frame's on-screen row positions and heights, the finger location and
/// controller state, written to `tmp/scroll-frames.json` once scrolling is idle.
/// Numeric geometry and message IDs only, never content. See
/// `scripts/scroll-frame-report.py`.
extension HistoryListController {
  fileprivate func captureCommittedGeometry() {
    guard table.window != nil else { return }
    func hidden(_ view: UIView) -> Int {
      (view is HistoryLayoutReadiness && view.alpha < 1 ? 1 : 0) + view.subviews.reduce(0) { $0 + hidden($1) }
    }
    committedOffset = table.contentOffset.y
    // Read cells without table APIs that can make UIKit update rows outside its
    // own layout pass, which would change the behavior being measured.
    committedRows = table.subviews.compactMap { $0 as? UITableViewCell }.filter { !$0.isHidden }.compactMap { cell in
      guard let path = table.indexPath(for: cell), let id = source.itemIdentifier(for: path) else { return nil }
      return CommittedRow(id: items[id]?.scrollID ?? id, frame: cell.frame, cell: cell, hidden: hidden(cell))
    }
  }
  /// The opacity and scale the row's most visible content is displayed with. A
  /// row-wide entrance multiplies every leaf; decorative transparent layers
  /// (an idle highlight overlay) never are the most visible leaf.
  private static func entranceEffect(_ layer: CALayer, budget: inout Int) -> (opacity: Double, scale: Double) {
    budget -= 1
    let shown = layer.animationKeys()?.isEmpty == false ? layer.presentation() ?? layer : layer
    let transform = shown.affineTransform()
    let own = (Double(shown.isHidden ? 0 : shown.opacity), Double(hypot(transform.a, transform.b)))
    var best: (opacity: Double, scale: Double)?
    for child in layer.sublayers ?? [] where budget > 0 {
      let value = entranceEffect(child, budget: &budget)
      if best.map({ value.opacity > $0.opacity || (value.opacity == $0.opacity && value.scale > $0.scale) }) ?? true {
        best = value
      }
    }
    return (own.0 * (best?.opacity ?? 1), own.1 * (best?.scale ?? 1))
  }
  @objc fileprivate func traceFrame(_ link: CADisplayLink) {
    guard table.window != nil else { return }
    // Committed geometry, or the presentation of animations committed with it.
    let presented = table.layer.animationKeys()?.isEmpty == false
      ? table.layer.presentation()?.bounds.origin.y ?? committedOffset : committedOffset
    // The table deliberately paints beyond its model bounds under the floating
    // bars. During a keyboard animation those bounds already have their final
    // height; retain rows still painted in the window's presentation instead.
    let viewportHeight = view.window.map { view.convert($0.bounds, from: $0).maxY } ?? view.bounds.height
    var rows: [[Any]] = []
    var hiddenDocuments = 0
    for row in committedRows {
      let frame = row.cell?.layer.animationKeys()?.isEmpty == false
        ? row.cell?.layer.presentation()?.frame ?? row.frame : row.frame
      let y = frame.minY - presented + table.frame.minY
      guard y + frame.height > 0, y < viewportHeight else { continue }
      rows.append([row.id, (Double(y) * 100).rounded() / 100, (Double(frame.height) * 100).rounded() / 100])
      hiddenDocuments += row.hidden
    }
    rows.sort { ($0[1] as? Double ?? 0) < ($1[1] as? Double ?? 0) }
    let pan = table.panGestureRecognizer
    let finger: Double? = [.began, .changed].contains(pan.state) ? Double(pan.location(in: view).y) : nil
    var flags = ""
    if table.isTracking { flags += "t" }
    if table.isDragging { flags += "d" }
    if table.isDecelerating { flags += "D" }
    if updating { flags += "u" }
    if positioning { flags += "p" }
    if scrollingToTarget { flags += "s" }
    if glideLink != nil { flags += "g" }
    if following { flags += "f" }
    if relocationSnapshot != nil { flags += "r" }
    if table.layer.isHidden { flags += "h" }
    if committedRows.contains(where: { $0.cell?.layer.animationKeys()?.isEmpty == false }) { flags += "a" }
    // Whether the list is displayed at all (ChatView hides it until positioned,
    // a push slides it in) and which rows are mid-entrance: layer values only.
    var alpha = 1.0
    var ancestor: CALayer? = table.layer
    while let layer = ancestor {
      alpha *= Double((layer.animationKeys()?.isEmpty == false ? layer.presentation() : nil)?.opacity ?? layer.opacity)
      ancestor = layer.superlayer
    }
    alpha = (alpha * 100).rounded() / 100
    let origin = (table.layer.presentation() ?? table.layer).convert(CGPoint.zero, to: nil)
    var effects: [String: [Double]] = [:]
    for row in committedRows {
      guard let cell = row.cell, rows.contains(where: { $0[0] as? String == row.id }) else { continue }
      var budget = 300
      let effect = Self.entranceEffect(cell.contentView.layer, budget: &budget)
      if effect.opacity < 0.995 || effect.scale < 0.995 {
        effects[row.id] = [(effect.opacity * 100).rounded() / 100, (effect.scale * 1000).rounded() / 1000]
      }
    }
    let signature = "\(presented)|\(rows.map { "\($0[0])\($0[1])\($0[2])" })|\(hiddenDocuments)|\(flags)|\(finger ?? -1)"
    // The scroll trace keeps recording geometry changes only; the chat-open
    // trace also records a frame when only visibility or an entrance changed.
    let openSignature = signature + "|\(alpha)|\(origin.x.rounded())|\(effects)"
    let moved = signature != lastFrameSignature
    guard moved || openSignature != lastOpenSignature else { return }
    lastFrameSignature = signature
    lastOpenSignature = openSignature
    // Offsets and insets from the viewport's top edge, unchanged by the overscan.
    var frame: [String: Any] = ["t": link.timestamp, "off": Double(presented + overscan),
      "model": Double(table.contentOffset.y + overscan),
      "content": Double(table.contentSize.height), "insetTop": Double(restingPadding),
      "flags": flags, "rows": rows, "hiddenDocs": hiddenDocuments, "window": windowStart, "mounted": displayedIDs.count,
      "alpha": alpha, "x": Double(origin.x.rounded()), "list": traceID]
    if !effects.isEmpty { frame["fx"] = effects }
    if let finger { frame["finger"] = finger }
    let animations = (table.layer.animationKeys() ?? []).map { key in
      "table:\(key):\((table.layer.animation(forKey: key) as? CAPropertyAnimation)?.keyPath ?? "")"
    } + committedRows.compactMap(\.cell).flatMap { cell in
      (cell.layer.animationKeys() ?? []).map { "cell:\($0)" }
    }
    if !animations.isEmpty { frame["animations"] = Array(Set(animations)).sorted() }
    ChatOpenTrace.frame(frame)
    guard moved else { return }
    frameTrace.append(frame)
    if frameTrace.count > 20_000 { frameTrace.removeFirst(5_000) }
    // Write only once scrolling is idle, serializing off the main thread, so the
    // trace does not cause the frame drops it is measuring.
    frameTraceWrite?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.frameTraceWrite = nil
      let value: [String: Any] = ["frames": self.frameTrace,
        "viewportTop": Double(self.view.safeAreaLayoutGuide.layoutFrame.minY),
        "viewportBottom": Double(self.view.safeAreaLayoutGuide.layoutFrame.maxY)]
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("scroll-frames.json")
      DispatchQueue.global(qos: .utility).async {
        if let data = try? JSONSerialization.data(withJSONObject: value) { try? data.write(to: url, options: .atomic) }
      }
    }
    frameTraceWrite = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: work)
  }
}
#endif

/// Optional QA evidence for opening a chat (`--trace-scroll-frames`): navigation,
/// history and positioning events beside the frames of every list shown, written
/// to `tmp/chat-open-trace.json` once idle. Times, IDs and geometry, never content.
@MainActor enum ChatOpenTrace {
  #if DEBUG
  static let enabled = ProcessInfo.processInfo.arguments.contains("--trace-scroll-frames")
  private static var events: [[Any]] = []
  private static var frames: [[String: Any]] = []
  private static var lists = 0
  private static var write: DispatchWorkItem?
  static func nextList() -> Int { lists += 1; return lists }
  static func frame(_ value: [String: Any]) {
    frames.append(value)
    if frames.count > 20_000 { frames.removeFirst(5_000) }
    save()
  }
  private static func save() {
    write?.cancel()
    let work = DispatchWorkItem {
      write = nil
      let value: [String: Any] = ["events": events, "frames": frames]
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("chat-open-trace.json")
      DispatchQueue.global(qos: .utility).async {
        if let data = try? JSONSerialization.data(withJSONObject: value) { try? data.write(to: url, options: .atomic) }
      }
    }
    write = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: work)
  }
  #endif
  static func mark(_ name: String, _ detail: @autoclosure () -> String = "") {
    #if DEBUG
    guard enabled else { return }
    events.append([CACurrentMediaTime(), name, detail()])
    if events.count > 5_000 { events.removeFirst(1_000) }
    save()
    #endif
  }
}

/// History paints beneath the floating glass bars, but those pixels must never
/// receive touches belonging to the composer or header outside this viewport.
@MainActor private final class HistoryViewport: UIView {
  /// Reports a new height, from inside whatever animation set it (the
  /// keyboard's, the composer's), so the transcript can move in the same step.
  var didResize: (() -> Void)?
  private var reported = CGSize.zero
  // SwiftUI may set the frame or the bounds; either can carry the change.
  override var bounds: CGRect {
    get { super.bounds }
    set { super.bounds = newValue; reportResize() }
  }
  override var frame: CGRect {
    get { super.frame }
    set { super.frame = newValue; reportResize() }
  }
  private func reportResize() {
    let size = super.bounds.size
    let previous = reported
    reported = size
    // A new width reflows every row (rotation); that keeps the reading anchor.
    guard previous.height > 0, abs(size.height - previous.height) > 0.01,
      abs(size.width - previous.width) <= 0.01 else { return }
    didResize?()
  }
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard safeAreaLayoutGuide.layoutFrame.contains(point) else { return nil }
    return super.hitTest(point, with: event)
  }
}

@MainActor private final class HistoryTable: UITableView, HistoryRevealState {
  var willLayout: (() -> Void)?
  var didLayout: (() -> Void)?
  var historyRevealed = false
  /// Self-sizing hosting cells otherwise animate each size change from inside
  /// this layout pass, sliding every following row mid-scroll. The controller
  /// keeps visible content in place instead; it opts in for deliberate resizes.
  var animatesLayout = false
  #if DEBUG
  var scrollGeometry: (() -> String?)?
  override var accessibilityValue: String? {
    get { scrollGeometry?() ?? super.accessibilityValue }
    set { super.accessibilityValue = newValue }
  }
  #endif
  override func layoutSubviews() {
    willLayout?()
    if animatesLayout { super.layoutSubviews() } else { UIView.performWithoutAnimation { super.layoutSubviews() } }
    didLayout?()
  }
}

/// SwiftUI buttons are hosted views rather than UIControls. Mark their real hit
/// area so the history's outside-tap recognizer leaves the composer focused.
struct KeyboardPreservingControl: UIViewRepresentable {
  func makeUIView(context: Context) -> KeyboardPreservingControlView { KeyboardPreservingControlView() }
  func updateUIView(_ view: KeyboardPreservingControlView, context: Context) {}
}
@MainActor final class KeyboardPreservingControlView: UIView {
  private static let regions = NSHashTable<KeyboardPreservingControlView>.weakObjects()
  init() {
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    Self.regions.add(self)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
  static func contains(_ touch: UITouch) -> Bool {
    regions.allObjects.contains { region in
      guard let window = region.window, window === touch.window,
        !region.isHidden, region.alpha > 0.01 else { return false }
      return region.bounds.contains(touch.location(in: region))
    }
  }
}
