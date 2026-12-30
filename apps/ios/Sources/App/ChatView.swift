import ImageIO
import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
import UIKit

struct ChatView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.chatLeadingControl) private var leadingControl
  @Environment(\.sideChrome) private var sideChrome
  @Environment(\.leadingChatTitle) private var leadingChatTitle
  @Environment(\.conversationListVisible) private var conversationListVisible
  @Environment(\.topBarTrailingInset) private var topBarTrailingInset
  let channel: Channel
  private var usesNativeInboxChrome: Bool { leadingControl == nil && sideChrome == nil }
  /// Tells this view of the chat from another that replaces it, as when iPhone Duo unfolds.
  @State private var presence = UUID()
  @State private var details = false
  @State private var replyFocusRequest = UUID()
  @State private var focusRoutineDraftOnReturn = false
  @State private var timelineCache = ChatTimelineCache()
  @State private var modals = MessageModalPresenter()
  @State private var timestamps = MessageTimestampReveal()
  @State private var bottomVisible = true
  @State private var followsLatest = true
  @State private var dismissFocusRequest: UUID?
  /// The newest message sequence on screen when the list stopped following.
  @State private var seenThroughSequence: String?
  @State private var scrollRequest: HistoryScrollRequest?
  @State private var exchange: BotExchangePeer?
  @State private var thread: Message?
  @State private var branchesReplies = true
  @State private var threadFocus: String?
  @State private var unreadBoundary: String?
  @State private var didCaptureBoundary = false
  @State private var openingReadSequence: String?
  @State private var didResolveBoundary = false
  @State private var didPositionHistory = false
  @State private var historyAvailable = false
  @State private var savedTranscriptAtOpen = false
  /// Decided as the chat opens: without a saved transcript it shows skeleton bubbles while the
  /// first page loads; a saved one keeps the brief spinner while its rows settle.
  @State private var transcriptMissingAtOpen: Bool?
  @State private var awaitingNewerPage = false
  // SwiftUI reuses this view when a link or notification replaces the open chat.
  @State private var initialHistoryChannel: String?
  private var requestedInitialHistory: Bool { initialHistoryChannel == channel.id }
  private var positioningNotification: Bool { store.notificationNeedsPositioning(channel.id) }
  private var hasLater: Bool { store.historyWindows[channel.id]?.hasLater == true }
  private var showsLoadError: Bool {
    store.historyLoadFailures.contains(channel.id) && !store.hasCachedHistory(channel.id)
      && pendingMessages.isEmpty
  }
  /// A chat nobody has written in yet, once its history has said so. A new bot that is already
  /// writing its greeting has the working robot instead.
  private var showsIntroduction: Bool {
    didPositionHistory && !showsLoadError && store.histories[channel.id] != nil
      && store.visibleMessages(channel.id).isEmpty && pendingMessages.isEmpty
      && store.activeRuns(channel.id).isEmpty && store.landing == nil
  }
  private var showsLatestButton: Bool {
    didPositionHistory && (hasLater || (!bottomVisible && !followsLatest))
  }
  private var readTarget: NotificationReadMarker? {
    guard scenePhase == .active, didPositionHistory, bottomVisible, followsLatest, !hasLater,
      store.activeChannel == channel.id, store.navigation.last == channel.id,
      thread == nil, exchange == nil, !positioningNotification, !store.transcriptBehind(channel.id),
      store.focusedMessage == nil else { return nil }
    return NotificationReadMarker(json: .object([
      "channelId": .string(channel.id),
      "lastReadSequence": .string(store.messages(channel.id).last(where: {
        !$0.metadata["branched"].bool
      })?.sequence ?? "0"),
      "lastReadNotificationSequence": .string(
        NotificationReads.sequence(
          store.channel(channel.id)?.notificationState?["notificationCursor"].string ?? "") ?? "0"),
    ]))
  }
  var body: some View {
    let timeline = timelineCache.project(store.visibleMessages(channel.id), includeBranched: true)
    let rows = timelineCache.present(timeline, pending: pendingMessages, animateNew: didPositionHistory,
      isArrival: { store.arrivedLive($0) })
    ZStack {
      if showsLoadError {
        ChatLoadErrorView {
          Task { await store.loadHistory(channel.id) }
        }
      } else if historyAvailable {
        NativeMessageList(
          items: nativeRows(rows, timeline: timeline),
          initialTarget: store.focusedMessage ?? "bottom",
          // A saved transcript shows as soon as its rows stop resizing; a first
          // page that just arrived still settles before it is shown.
          initialLayout: savedTranscriptAtOpen ? .nextLayout : .settled,
          request: scrollRequest,
          earlierPage: store.histories[channel.id]?.hasMore == true
            ? store.histories[channel.id]?.beforeSequence : nil,
          laterPage: hasLater ? store.historyWindows[channel.id]?.lastSequence : nil,
          onLoadEarlier: { Task { await store.loadHistory(channel.id, older: true) } },
          onLoadLater: { Task { await store.loadLater(channel.id) } },
          onPositioned: {
            ChatOpenTrace.mark("positioned", channel.id)
            didPositionHistory = true
            if let id = store.focusedMessage { focus(id) }
          },
          onScroll: { bottom, following in
            bottomVisible = bottom
            followsLatest = following
            if following && bottom {
              seenThroughSequence = nil
            } else if seenThroughSequence == nil {
              // Adjacent history pages are already-known messages, not arrivals.
              seenThroughSequence = store.latestMessage(channel.id)?.sequence
            }
          },
          onDismissKeyboard: { dismissFocusRequest = UUID() }
        )
        .opacity(didPositionHistory ? 1 : 0)
        .allowsHitTesting(didPositionHistory)
        .accessibilityHidden(!didPositionHistory)
        .overlay(alignment: .bottomTrailing) { latestButton }
        if showsIntroduction { ChatIntroduction(channel: channel).transition(.opacity) }
      }
      if !didPositionHistory && !showsLoadError && !positioningNotification {
        if transcriptMissingAtOpen == true {
          ChatSkeletonBubbles().accessibilityIdentifier("chat-skeleton")
        } else if transcriptMissingAtOpen == false {
          LoadingOrb(label: "Loading messages")
            .accessibilityIdentifier("chat-loading").frame(maxWidth: .infinity, maxHeight: .infinity)
            .offset(y: -20)
        }
      }
    }
    .animation(.easeOut(duration: 0.2), value: showsIntroduction)
    .onAppear {
      if transcriptMissingAtOpen == nil { transcriptMissingAtOpen = !store.hasCachedHistory(channel.id) }
    }
    .modifier(SystemConversationContext(channel: channel))
    .task(id: readTarget) {
      guard let target = readTarget else { return }
      var retryDelay = 1
      while !Task.isCancelled {
        if await store.markRead(target.channelId, through: target.lastReadSequence,
          throughNotificationSequence: target.lastReadNotificationSequence) { return }
        do { try await Task.sleep(for: .seconds(retryDelay)) } catch { return }
        retryDelay = min(retryDelay * 2, 8)
      }
    }
    .task(id: awaitingNewerPage) {
      guard awaitingNewerPage else { return }
      // A slow network still shows the saved transcript.
      try? await Task.sleep(for: .milliseconds(700))
      if !Task.isCancelled { historyAvailable = true }
    }
    .onChange(of: store.busy.contains("history-" + channel.id)) { _, busy in
      if requestedInitialHistory && !busy {
        resolveOpeningBoundary()
        historyAvailable = true
      }
    }
    .onChange(of: historyAvailable) { _, _ in
      ChatOpenTrace.mark("list-shown", channel.id + " last=" + (store.messages(channel.id).last?.id ?? ""))
    }
    .onChange(of: store.focusedMessage) { _, id in
      if let id { focusIfVisible(id) }
    }
    .onAppear {
      if let id = store.focusedMessage { focusIfVisible(id) }
    }
    .onChange(of: store.online) { _, online in
      if online && showsLoadError { Task { await store.loadHistory(channel.id) } }
    }
    .onChange(of: pendingMessages.map(\.id)) { old, new in
      if let last = new.last, !old.contains(last) { Task { await jumpToLatest() } }
    }
    .task(id: "\(channel.id):\(positioningNotification)") {
      store.enterChannel(channel.id, owner: presence)
      if !didCaptureBoundary {
        // Freeze the entry cursor before viewing marks the channel read. The
        // bootstrap preview is not the full page and cannot locate its boundary.
        openingReadSequence = channel.notificationState?["lastReadSequence"].string
        didCaptureBoundary = true
      }
      ChatOpenTrace.mark("chat-open", channel.id + " saved=\(store.hasCachedHistory(channel.id))"
        + " behind=\(store.transcriptBehind(channel.id)) catchingUp=\(store.catchingUp)"
        + " busy=\(store.busy.contains("history-" + channel.id))")
      // A reused list is already positioned and won't report it again.
      if let id = store.focusedMessage { focusIfVisible(id) }
      if store.hasCachedHistory(channel.id) {
        savedTranscriptAtOpen = true
        resolveOpeningBoundary()
        // A transcript known to lack the newest reply waits briefly for its page,
        // to open with the reply in place. One that is only unverified (the app
        // is still catching up after the background) shows at once: most have
        // nothing new, and a reply its page does bring is placed without an entrance.
        if store.focusedMessage == nil, !positioningNotification, !historyAvailable,
          store.transcriptBehind(channel.id) {
          awaitingNewerPage = true
        } else {
          historyAvailable = true
        }
      }
      guard !positioningNotification, !requestedInitialHistory else { return }
      // open(_:messageID:) already fetched an authoritative context page.
      // Showing that result must not wait for an unrelated latest-page request.
      if store.focusedMessage == nil { await store.loadHistory(channel.id, firstViewport: true) }
      guard !Task.isCancelled else { return }
      initialHistoryChannel = channel.id
      resolveOpeningBoundary()
      if !store.busy.contains("history-" + channel.id) { historyAvailable = true }
      if store.focusedRoutine != nil { details = true }
    }
    .background(ComposerFocusLifecycle {
      if focusRoutineDraftOnReturn {
        focusRoutineDraftOnReturn = false
        replyFocusRequest = UUID()
      }
    }.frame(width: 0, height: 0))
    .onDisappear {
      store.flushPersistence()
      // Both destinations continue reading this channel. Clearing it on an
      // exchange push stops history reconciliation and loses non-preview replies.
      if thread == nil && exchange == nil { store.leaveChannel(channel.id, owner: presence) }
    }
    .nativeCanvas()
    // A call's bar stands on the composer; the messages make room for it.
    .safeAreaInset(edge: .bottom, spacing: 0) { LiveCallAnchor(botId: store.bot(for: channel)?.id) }
    .chatFloatingBars(top: {
      VStack(spacing: 0) {
        if !usesNativeInboxChrome {
          if sideChrome?.holdsAllControls == true { titleBar } else { header }
        }
        MessageRefreshStatus(channelID: channel.id).padding(.horizontal, 20)
      }
    }, bottom: {
      if !showsLoadError {
        ComposerView(channel: channel, focusRequest: replyFocusRequest,
          dismissFocusRequest: dismissFocusRequest).disabled(!didPositionHistory)
      }
    })
    .padding(.trailing, sideChrome?.contentInset ?? 0)
    // The reserved control column sits outside the chat’s inner canvas.
    .nativeCanvas()
    .modifier(SideChromeBar(top: EmptyView?.none, side: sideControls))
    .toolbar(.hidden, for: .navigationBar).background(NativeBackGesture().frame(width: 0, height: 0))
    .nativeInboxNavigationChrome(enabled: usesNativeInboxChrome, backIdentifier: "chat-back")
    .toolbar {
      if usesNativeInboxChrome {
        ToolbarItem(id: InboxChrome.title, placement: .principal) { titleButton }.inboxHorizontalTitle()
        if let bot = store.bot(for: channel) {
          ToolbarItem(id: "live-call", placement: .topBarTrailing) { LiveCallButton(bot: bot) }
        }
        ToolbarItem(id: InboxChrome.secondaryAction, placement: .topBarTrailing) { moreMenu }
      }
    }
    .navigationDestination(isPresented: $details) {
      ConversationDetails(channelID: channel.id, onRoutinePrompt: draftRoutinePrompt)
    }
    .navigationDestination(item: $exchange) { peer in BotExchangeView(channel: channel, peer: peer) }
    .messageModalHost(modals)
    .navigationDestination(item: $thread) { message in
      ThreadView(root: message, channel: channel, initialFocus: threadFocus, branchesReplies: branchesReplies,
        onRoutinePrompt: draftRoutinePrompt)
        .onDisappear { threadFocus = nil }
    }
  }
  private func resolveOpeningBoundary() {
    guard !didResolveBoundary, store.histories[channel.id] != nil else { return }
    if let read = openingReadSequence, !read.isEmpty {
      unreadBoundary = store.messages(channel.id).first {
        !$0.isUser && MessageMerge.less(read, $0.sequence)
      }?.id
    }
    didResolveBoundary = true
  }
  private func nativeRows(_ rows: [MessagePresentation.Row], timeline: MessageTimeline) -> [NativeHistoryItem] {
    var result: [NativeHistoryItem] = []
    let busy = store.busy.contains("history-" + channel.id)
    if store.histories[channel.id]?.hasMore == true {
      result.append(NativeHistoryItem(id: "earlier", scrollID: "earlier", version: busy.hashValue) {
        AnyView(Button("Load earlier messages") {
          Task { await store.loadHistory(channel.id, older: true) }
        }.font(.footnote).frame(maxWidth: .infinity).padding(14).disabled(busy))
      })
    }
    for row in rows {
      var hash = Hasher()
      var animatesResize = false
      hash.combine(row.timestamp)
      hash.combine(row.groupsWithPrevious)
      hash.combine(unreadBoundary == row.scrollID)
      switch row.content {
      case .confirmed(let entry):
        animatesResize = ["widget", "user-form"].contains(entry.message.metadata["type"].string)
        hash.combine(entry.message)
        hash.combine(entry.showsReplyContext)
      case .pending(let pending):
        hash.combine(pending.failure)
        hash.combine(pending.deliveryUnconfirmed)
        hash.combine(store.activeSendID == pending.id)
        hash.combine(store.checkingSendID == pending.id)
        hash.combine(store.sendIndicatorID == pending.id)
        hash.combine(pending.composedOfflineAt)
        hash.combine(store.connectionUnavailable)
        hash.combine(pending.input.content)
        hash.combine(pending.input.attachments)
        hash.combine(pending.stagedFiles?.count)
        hash.combine(pending.voiceNote)
        hash.combine(store.online)
      }
      // Delivery captions grow and collapse with the same native row animation
      // as answered cards; ordinary accepted messages retain no caption lane.
      animatesResize = animatesResize || row.isUser
      result.append(NativeHistoryItem(id: row.id, scrollID: row.scrollID, version: hash.finalize(),
        anchorToBottom: row.timestamp != nil, animatesResize: animatesResize,
        outgoingArrival: row.isUser && row.animatesArrival,
        prefetch: RichMarkdownView.prefetcher(row)) {
        let arrives = timelineCache.consumeArrival(row)
        if arrives { ChatOpenTrace.mark("arrival", row.scrollID) }
        return AnyView(MessageArrival(animate: arrives, isUser: row.isUser) {
          MessageDeliveryRow(row: row) { timelineRow(row) }
        }.padding(.horizontal, 16)
          .padding(.top, row.id == rows.first?.id ? 14 : row.groupsWithPrevious ? 8 : 12)
          .environment(store).environment(modals).environment(\.messageTimestamps, timestamps))
      })
    }
    if hasLater {
      let busy = store.busy.contains("later-" + channel.id)
      result.append(NativeHistoryItem(id: "later", scrollID: "later", version: busy.hashValue) {
        AnyView(Button("Load later messages") { Task { await store.loadLater(channel.id) } }
          .font(.footnote).frame(maxWidth: .infinity).padding(14).disabled(busy))
      })
    }
    result.append(NativeHistoryItem(id: "bottom", scrollID: "bottom", version: hasLater.hashValue) {
      AnyView(ChatActivityFooter(channel: channel, showsActivity: !hasLater).environment(store).environment(modals).environment(\.messageTimestamps, timestamps))
    })
    return result
  }
  private func timelineRow(_ row: MessagePresentation.Row) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      if let date = row.timestamp {
        Text(timestamp(date)).font(.system(size: 13)).foregroundStyle(NativePalette.chatFaint)
          .frame(maxWidth: .infinity).padding(.top, 14).padding(.bottom, 2)
      }
      switch row.content {
      case .confirmed(let entry):
        let message = entry.message
        if unreadBoundary == message.id {
          HStack(spacing: 10) {
            NativePalette.link.opacity(0.55).frame(height: 0.5)
            Text("NEW").font(.system(size: 10, weight: .semibold)).tracking(1).foregroundStyle(NativePalette.link)
            NativePalette.link.opacity(0.55).frame(height: 0.5)
          }.padding(.vertical, 6).accessibilityLabel("New messages")
            .accessibilityIdentifier("unread-boundary-" + message.id)
        }
        if message.metadata["event"]["type"].string == "name-changed" {
          Label("Renamed to " + message.metadata["event"]["to"].string, systemImage: "pencil")
            .font(.system(size: 12)).foregroundStyle(NativePalette.muted).frame(maxWidth: .infinity)
        } else if let lines = message.liveCallLines {
          LiveCallRecordRow(lines: lines, length: message.liveCallLength)
            .accessibilityIdentifier("live-call-record-" + message.id)
        } else if message.isInterruptedNotice {
          Text(message.content).font(.system(size: 12)).foregroundStyle(NativePalette.muted)
            .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.horizontal, 24)
            .accessibilityIdentifier("interrupted-notice-" + message.id)
        } else {
          MessageRow(message: message, channel: channel, onReply: { reply(message) },
            onThread: { branchesReplies = true; thread = message },
            onExchange: { exchange = $0 }, onRoutine: { store.focusedRoutine = $0; details = true },
            showsReplyContext: entry.showsReplyContext,
            onReplyContext: { openReplyContext($0, branches: message.metadata["branched"].bool) })
        }
      case .pending(let pending):
        PendingMessageView(pending: pending,
          onReplyContext: { openReplyContext($0, branches: pending.input.isFork == true) })
      }
    }
  }
  /// Replies that arrived below the reader since the list stopped following.
  private var unseenCount: Int {
    guard let seen = seenThroughSequence, !followsLatest || !bottomVisible else { return 0 }
    return store.messages(channel.id).reduce(0) { count, message in
      !message.isUser && MessageMerge.less(seen, message.sequence) ? count + 1 : count
    }
  }
  private var latestButton: some View {
    ZStack {
      if showsLatestButton {
        let unseen = unseenCount
        Button {
          NativeHaptics.play(.selection, source: "chat.latest-button")
          Task { await jumpToLatest() }
        } label: {
          Image(systemName: "chevron.down").font(.system(size: 16, weight: .medium))
            .frame(width: 36, height: 36).nativeChatGlass()
            .overlay(alignment: .topTrailing) {
              if unseen > 0 {
                Text(unseen > 99 ? "99+" : "\(unseen)").font(.system(size: 11, weight: .semibold))
                  .monospacedDigit().foregroundStyle(.white).padding(.horizontal, 5)
                  .frame(minWidth: 18, minHeight: 18).background(Capsule().fill(NativePalette.link))
                  .offset(x: 6, y: -6).accessibilityHidden(true)
              }
            }
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel("Latest messages")
          .accessibilityValue(unseen > 0 ? "\(unseen) new" : "")
          .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 8)).combined(with: .scale(scale: 0.9)))
      }
    }.frame(width: 44, height: 44).padding(.trailing, 26).padding(.bottom, 8)
      .allowsHitTesting(showsLatestButton)
      .animation(.easeInOut(duration: reduceMotion ? 0.15 : 0.22), value: showsLatestButton)
  }
  private var pendingMessages: [PendingSend] {
    store.state.outbox.filter { $0.channelId == channel.id }
  }
  private func openReplyContext(_ id: String, branches: Bool) {
    Task {
      if !store.messages(channel.id).contains(where: { $0.id == id }) {
        guard await store.loadContext(channel.id, messageID: id, preservingTimeline: true) else { return }
      }
      if let original = store.messages(channel.id).first(where: { $0.id == id }) {
        branchesReplies = branches
        thread = original
      }
    }
  }
  /// Sending and the Latest button glide to the newest message. Loading latest
  /// replaces a server history page; the list does not animate through the old
  /// page's offsets but starts the glide a screen above the end of the new one.
  private func jumpToLatest() async {
    if hasLater, !(await store.loadLatest(channel.id)) { return }
    // A drag can cancel the request. Only onScroll knows if the list resumed following.
    scrollRequest = HistoryScrollRequest(id: "bottom")
  }
  private func focusIfVisible(_ id: String) {
    guard didPositionHistory, store.navigation.last == channel.id, thread == nil else { return }
    focus(id)
  }
  private func focus(_ id: String) {
    guard store.navigation.last == channel.id else { return }
    let fromNotification = store.focusedNotification == id
    if fromNotification { initialHistoryChannel = channel.id }
    store.focusedNotification = nil
    followsLatest = false
    let message = store.messages(channel.id).first(where: { $0.id == id })
    if let message, var peer = BotExchangePeer(message.metadata) {
      peer.focusedMessageID = id
      exchange = peer
    } else if let message, message.metadata["branched"].bool {
      if let root = ThreadProjection.root(for: message, in: store.messages(channel.id)) {
        threadFocus = id
        branchesReplies = true
        thread = root
      } else { store.error = "The start of this thread is unavailable. Load earlier messages and try again." }
    } else if fromNotification, !hasLater,
      id == store.visibleMessages(channel.id).last(where: { !$0.metadata["branched"].bool })?.id {
      followsLatest = true
      scrollRequest = HistoryScrollRequest(id: "bottom", animated: false)
    } else { scrollRequest = HistoryScrollRequest(id: id, animated: false) }
    store.focusedMessage = nil
  }
  @ViewBuilder private var leadingButton: some View {
    if leadingControl?.external == true {
      Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
    } else if let leadingControl {
      ChatChromeButton(title: leadingControl.title, symbol: "sidebar.left", symbolSize: 17,
        symbolWeight: .regular, regularInLightMode: true) { leadingControl.action() }
        .accessibilityIdentifier("chat-sidebar")
    } else {
      ChatChromeButton(title: "Back", symbol: "chevron.left", symbolSize: 18, symbolWeight: .regular,
        regularInLightMode: true) { dismiss() }
        .accessibilityIdentifier(
          "chat-back")
    }
  }
  /// Beside a side region the conversation's name stays a horizontal title, as
  /// text does in system bars, and its buttons move to the region.
  private var titleBar: some View {
    HStack {
      Spacer(minLength: 0)
      titleButton
      Spacer(minLength: 0)
    }.padding(.horizontal, 14).modifier(TopBarClearance(SideChrome.topBarPadding)).padding(.bottom, 6)
      .foregroundStyle(NativePalette.text)
  }
  private var sideControls: some View {
    VStack(spacing: 12) {
      if leadingControl?.external == true {
        Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
      } else if sideChrome?.holdsAllControls == true || leadingControl != nil {
        leadingButton
      }
      if !usesNativeInboxChrome { moreMenu.frame(width: 44, height: 44).nativeChatGlass() }
      Spacer(minLength: 12)
    }.foregroundStyle(NativePalette.text)
  }
  private var moreMenu: some View {
    Menu {
      Button("Conversation details", systemImage: "info.circle") { details = true }
      if let bot = store.bot(for: channel), let api = store.api {
        Button("Call", systemImage: "waveform") { LiveCallEngine.shared.start(bot, api: api) }
      }
      if let bot = store.computerBot(for: channel) {
        Button("Computer", systemImage: "display") { store.computerScreen = .init(bot: bot) }
      }
    } label: { Image(systemName: "ellipsis").font(.system(size: 20, weight: .regular)) }
      .accessibilityLabel("More").accessibilityIdentifier("chat-more")
  }
  @ViewBuilder private var computerButton: some View {
    if let bot = store.computerBot(for: channel) {
      ChatChromeButton(title: "Computer", symbol: "display", symbolSize: 16) {
        // Freeze the target for this presentation even if another bot replies.
        store.computerScreen = .init(bot: bot)
      }.accessibilityValue(bot.name)
    }
  }
  private var titleButton: some View {
    Button {
      details = true
    } label: {
      HStack(spacing: 9) {
        // A still portrait: the live robot is the one in the conversation.
        ChannelAvatar(channel: channel, size: 27, groupStyle: .inline, isPortrait: true)
        Text(store.channel(channel.id)?.name ?? channel.name).font(.body.weight(.medium))
          .lineLimit(1)
      }.padding(.leading, 10).padding(.trailing, 14).padding(.vertical, 8)
        .frame(minHeight: 44).nativeChatGlass()
    }.buttonStyle(.plain).accessibilityIdentifier("conversation-details")
  }
  /// Beside the list on an upright iPhone Duo the status cluster takes a third of this bar.
  /// Call is in More there too, so the name gets its room; on a call the button is back as
  /// the call's mark.
  private func callsFromMenu(_ bot: Bot) -> Bool {
    let call = LiveCallEngine.shared.state
    return topBarTrailingInset > 0 && conversationListVisible && !(call.active && call.botId == bot.id)
  }
  @ViewBuilder var header: some View {
    if leadingChatTitle {
      HStack(spacing: 8) {
        if !conversationListVisible {
          leadingButton.frame(width: 44, height: 44)
        }
        titleButton.frame(maxWidth: .infinity)
        HStack(spacing: 0) {
          if let bot = store.bot(for: channel), !callsFromMenu(bot) { LiveCallButton(bot: bot) }
          moreMenu.frame(width: 44, height: 44)
        }.nativeChatGlass()
      }.padding(.horizontal, 14).padding(.trailing, topBarTrailingInset)
        .modifier(TopBarClearance(SideChrome.topBarPadding)).padding(.bottom, 6)
        .foregroundStyle(NativePalette.text)
    } else {
      HStack(spacing: 8) {
        if sideChrome == nil {
          leadingButton
        } else {
          Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
        }
        // A call button on the right gets an empty twin on the left, so the title stays centered.
        if store.bot(for: channel) != nil, sideChrome == nil {
          Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
        }
        titleButton.frame(maxWidth: .infinity)
        // Equal side slots keep the pill on the screen's center, including groups
        // without a Computer action. Long names truncate within the middle slot.
        // Beside a side region, Computer sits in it, below the status bar.
        if let bot = store.bot(for: channel), sideChrome == nil { LiveCallButton(bot: bot) }
        Group {
          if sideChrome == nil {
            moreMenu
          } else {
            Color.clear.accessibilityHidden(true)
          }
        }.frame(width: 44, height: 44)
      }.padding(.horizontal, 18).modifier(TopBarClearance(SideChrome.topBarPadding)).padding(.bottom, 6)
        .foregroundStyle(NativePalette.text)
    }
  }
  func timestamp(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.dateFormat = "h:mm a"
    let day =
      Calendar.current.isDateInToday(date)
      ? "Today"
      : Calendar.current.isDateInYesterday(date)
        ? "Yesterday" : date.formatted(.dateTime.month(.abbreviated).day())
    return day + " " + formatter.string(from: date)
  }
  private func draftRoutinePrompt(_ prompt: String) {
    var draft = store.draft(channel.id)
    draft.text = [draft.text, prompt].filter { !$0.isEmpty }.joined(separator: "\n")
    store.saveDraft(draft, channel: channel.id)
    focusRoutineDraftOnReturn = true
    details = false
    thread = nil
  }

  func reply(_ message: Message) {
    var draft = store.draft(channel.id)
    draft.replyTo = message.id
    draft.isFork = false
    store.saveDraft(draft, channel: channel.id)
    replyFocusRequest = UUID()
  }
}

@MainActor final class ChatTimelineCache {
  private var source: [Message] = []
  private var includesBranched = false
  private var value = MessageTimeline([])
  private var presentation = MessagePresentation()
  private var animatedIDs: Set<String> = []
  private var arrivalTimes: [String: CFTimeInterval] = [:]
  /// An arrival animates in the moment it arrives. A reply whose row was built
  /// later (it landed below a reader who was back in history) is simply there.
  func consumeArrival(_ row: MessagePresentation.Row) -> Bool {
    guard row.animatesArrival, animatedIDs.insert(row.id).inserted else { return false }
    return CACurrentMediaTime() - (arrivalTimes[row.id] ?? 0) < 1
  }
  var arrivalRevision: Int { presentation.arrivalRevision }
  func present(_ timeline: MessageTimeline, pending: [PendingSend], animateNew: Bool,
    isArrival: (Message) -> Bool = { _ in true }) -> [MessagePresentation.Row]
  {
    let rows = presentation.project(timeline, pending: pending, animateNew: animateNew, isArrival: isArrival)
    let arriving = rows.filter(\.animatesArrival).map(\.id)
    if !arriving.isEmpty || !arrivalTimes.isEmpty {
      let now = CACurrentMediaTime()
      arrivalTimes = Dictionary(uniqueKeysWithValues: arriving.map { ($0, arrivalTimes[$0] ?? now) })
    }
    return rows
  }
  func project(_ messages: [Message], includeBranched: Bool = false) -> MessageTimeline {
    if source != messages || includesBranched != includeBranched {
      source = messages
      includesBranched = includeBranched
      value = MessageTimeline(messages, includeBranched: includeBranched)
    }
    return value
  }
}

/// Who the chat is with, in place of a blank page, until its first message.
private struct ChatIntroduction: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dynamicTypeSize) private var typeSize
  let channel: Channel
  private var detail: String {
    let bot = store.bot(for: channel)
    let text = (bot?.description ?? channel.description).trimmingCharacters(in: .whitespacesAndNewlines)
    if !text.isEmpty { return text }
    return channel.isGroup ? "Send a message to start the group." : "Send a message to get started."
  }
  var body: some View {
    // The keyboard can leave little room; the words matter more than the picture.
    ViewThatFits(in: .vertical) {
      introduction(portrait: true)
      introduction(portrait: false)
      Color.clear.frame(height: 0)
    }
    .padding(.horizontal, 32).padding(.vertical, 12)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    // Taps and drags still reach the transcript, which puts the keyboard away.
    .allowsHitTesting(false)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("chat-introduction")
  }
  private func introduction(portrait: Bool) -> some View {
    VStack(spacing: 6) {
      if portrait {
        ChannelAvatar(channel: channel, size: 88, animatesWhenInactive: true)
          .padding(.bottom, 10).accessibilityHidden(true)
      }
      Text(store.channel(channel.id)?.name ?? channel.name).font(.title3.weight(.semibold))
        .foregroundStyle(NativePalette.text).lineLimit(2)
      Text(detail).font(.subheadline).foregroundStyle(NativePalette.muted)
        .lineLimit(typeSize.isAccessibilitySize ? 3 : 4)
    }
    .multilineTextAlignment(.center).frame(maxWidth: 320)
    .fixedSize(horizontal: false, vertical: true)
  }
}

private struct ChatLoadErrorView: View {
  let retry: () -> Void

  var body: some View {
    VStack {
      Spacer()
      VStack(spacing: 16) {
        Image(systemName: "exclamationmark.triangle")
          .font(.system(size: 21, weight: .regular))
        Text("Something went wrong")
          .font(.system(size: 18, weight: .semibold))
          .multilineTextAlignment(.center)
      }
      .foregroundStyle(NativePalette.text).padding(.horizontal, 24)
      Spacer()
      Button("Try Again", action: retry)
        .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
        .tint(NativePalette.text).foregroundStyle(NativePalette.background)
        .controlSize(.large).accessibilityIdentifier("chat-load-error")
        .padding(.bottom, 40)
    }
    .offset(y: -1.5)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .ignoresSafeArea()
  }
}

/// Keep this wrapper's identity across queued -> confirmed content. Only the new
/// bubble animates; loading history and updates to an existing bubble do not.
private struct MessageArrivesLiveKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
  /// True inside a row that is arriving live, so its content can stage its own entrance.
  var messageArrivesLive: Bool {
    get { self[MessageArrivesLiveKey.self] }
    set { self[MessageArrivesLiveKey.self] = newValue }
  }
}

struct MessageArrival<Content: View>: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var visible: Bool
  let isUser: Bool
  let arrivesLive: Bool
  let content: Content
  init(animate: Bool, isUser: Bool, @ViewBuilder content: () -> Content) {
    _visible = State(initialValue: !animate)
    self.isUser = isUser
    arrivesLive = animate
    self.content = content()
  }
  var body: some View {
    content
      .environment(\.messageArrivesLive, arrivesLive)
      .opacity(visible ? 1 : 0)
      .animation(.easeOut(duration: reduceMotion ? 0.12 : isUser ? 0.20 : 0.132), value: visible)
      .offset(y: visible || reduceMotion || isUser ? 0 : 12)
      .scaleEffect(visible || reduceMotion || isUser ? 1 : 0.94, anchor: .bottomLeading)
      .animation(
        reduceMotion
          ? nil
          : .timingCurve(0.23, 1, 0.32, 1, duration: 0.24), value: visible
      )
      .onAppear { visible = true }
      // The arrival owns its fade; SwiftUI's implicit insertion fade otherwise
      // compounds it and keeps the bubble invisible until the scroll settles.
      .transition(.identity)
  }
}

/// Uses the same generated palette as desktop, independently of the app accent.
struct OutgoingMessageColors {
  var background = NativePalette.user
  let foreground = NativePalette.userText
  init(botColor: String?, enabled: Bool) {
    guard enabled, let colors = MessageBubblePalette.colors(for: botColor) else { return }
    background = NativePalette.color(colors.light, colors.dark)
  }
}

struct MessageRow: View {
  @Environment(MessageModalPresenter.self) private var modals
  @Environment(\.colorScheme) private var colorScheme
  @AppStorage("useBotMessageColors") private var useBotMessageColors = false
  @Environment(AppStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let message: Message
  let channel: Channel
  var onReply: () -> Void
  var onThread: () -> Void
  var onExchange: (BotExchangePeer) -> Void = { _ in }
  var onRoutine: (String) -> Void = { _ in }
  var viewOnly = false
  var speakerOverride: Bot?
  var showsReplyContext = true
  var onReplyContext: ((String) -> Void)?
  @State private var drag: CGFloat = 0
  @State private var swipeFeedback = ReplySwipeFeedback()
  @State private var swipingTimestamps: Bool?
  @State private var localTimestamps = MessageTimestampReveal()
  @Environment(\.messageTimestamps) private var sharedTimestamps
  private var timestamps: MessageTimestampReveal { sharedTimestamps ?? localTimestamps }
  private var speaker: Bot? {
    guard viewOnly || channel.isGroup, !message.isUser else { return nil }
    return speakerOverride ?? store.bots.first { $0.id == message.senderBotId }
  }
  private var outgoingColors: OutgoingMessageColors {
    OutgoingMessageColors(botColor: store.bot(for: channel)?.color,
      enabled: useBotMessageColors && store.bot(for: channel)?.hasAvatar != true)
  }
  var body: some View {
    Group {
      if !viewOnly, let peer = BotExchangePeer(message.metadata) {
        Button { onExchange(peer) } label: {
          HStack(spacing: 6) {
            Text(peer.incoming ? "Message from" : "Messaged")
            if let bot = store.bots.first(where: { $0.id == peer.id }) {
              MessageBotMark(bot: bot, size: 16)
            }
            Text(peer.name)
          }.font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .frame(maxWidth: .infinity).padding(.vertical, 4)
        }.buttonStyle(.plain).accessibilityLabel("Open exchange with " + peer.name)
          .accessibilityIdentifier("exchange-" + message.id)
      } else if !viewOnly, let routine = RoutineMessageEvent(message.metadata) {
        Button { onRoutine(routine.id) } label: {
          Label(routine.label, systemImage: "clock.arrow.circlepath")
            .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .frame(maxWidth: .infinity).padding(.vertical, 4)
        }.buttonStyle(.plain).disabled(!routine.canOpen)
          .accessibilityIdentifier("routine-event-" + message.id)
      } else {
        bubble
      }
    }.modifier(SystemMessageContext(message: message, channel: channel))
  }
  private var bubbleContent: some View {
    HStack(alignment: .bottom, spacing: 0) {
      if message.isUser { Spacer(minLength: 44) }
      if let speaker {
        Button { if !viewOnly { Task { await store.open(speaker.dmChannelId) } } } label: {
          MessageBotMark(bot: speaker, size: 22)
        }.buttonStyle(.plain).padding(.trailing, 5).padding(.bottom, 5)
          .accessibilityLabel("Open " + speaker.name + "’s chat")
          .allowsHitTesting(!viewOnly)
      }
      VStack(alignment: message.isUser ? .trailing : .leading, spacing: 5) {
        Group {
          if let speaker {
            Button { if !viewOnly { Task { await store.open(speaker.dmChannelId) } } } label: {
              Text(speaker.name).font(.system(size: 12))
                .foregroundStyle(NativePalette.chatMuted).padding(.leading, 12)
                // Match the reference's label baseline without moving the bubble below it.
                .offset(y: 1.5)
            }.buttonStyle(.plain).allowsHitTesting(!viewOnly)
              .accessibilityIdentifier("speaker-" + message.id)
          }
          if showsReplyContext, let reply = message.replyTo {
            MessageReplyQuote(replyID: reply, channelID: channel.id, ownerID: message.id,
              onOpen: onReplyContext.map { action in { action(reply) } })
          }
          if !message.displayContent.isEmpty, !message.cardRepeatsContent,
            !(message.metadata["type"].string == "presentation" && PresentationPayload.parse(message.metadata["presentation"]) != nil) {
            Group {
              if RichMarkdownView.required(message.displayContent) {
                RichMarkdownView(source: message.displayContent, forceDark: message.isUser,
                  messageTextColor: message.isUser ? (colorScheme == .dark ? "#f5f5f5" : "#ffffff") : nil)
                  .frame(
                  maxWidth: .infinity)
              } else {
                BubbleText {
                  MarkdownText(source: message.displayContent,
                    textColor: message.isUser ? outgoingColors.foreground : NativePalette.text, ownMessage: message.isUser)
                    .font(.body).lineSpacing(1.5)
                }
              }
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .foregroundStyle(message.isUser ? outgoingColors.foreground : NativePalette.text)
            .background(
              message.isUser
                ? outgoingColors.background
                : NativePalette.assistant,
              in: RoundedRectangle(cornerRadius: 24))
          }
          ForEach(message.attachments, id: \.self) {
            AttachmentView(asset: $0, channelID: channel.id, messageID: message.id)
          }
        }.highPriorityGesture(
          LongPressGesture(minimumDuration: 0.45).onEnded { _ in openActions() }
        )
        .gesture(replyGesture)
        // Native form controls own their taps, drags and text-selection holds.
        // A system context menu supplies message actions on the card itself.
        RichMessageCard(message: message, edits: store.cardEdits[message.id]).allowsHitTesting(!viewOnly).contextMenu {
          if !viewOnly {
          Button("Reply", systemImage: "arrow.uturn.backward") {
            NativeHaptics.play(.light, source: "message.reply-action")
            onReply()
          }
          Button("Start a thread", systemImage: "bubble.left.and.bubble.right", action: onThread)
          Button("Copy", systemImage: "square.on.square") {
            UIPasteboard.general.string = message.displayContent
            NativeHaptics.play(.light, source: "message.copy")
          }
          Button("Mark as unread", systemImage: "bubble.left") { Task { await markUnread() } }
          }
        } preview: {
          RichMessageCard(message: message, edits: store.cardEdits[message.id]).environment(store).environment(modals)
            .allowsHitTesting(false)
            .onAppear { NativeHaptics.play(.medium, source: "message.long-press") }
        }
        let reactions = MessageReaction.project(
          store.reactionMutations.project(message.metadata, messageID: message.id))
        if !reactions.isEmpty {
          HStack(spacing: 5) {
            ForEach(reactions) { reaction in
              Button { if !viewOnly { react(reaction.emoji) } } label: {
                HStack(spacing: 4) {
                  Text(reaction.emoji)
                  Text(String(reaction.count)).monospacedDigit()
                }.font(.caption).padding(.horizontal, 8).padding(.vertical, 5)
                  .background(reaction.isOwn ? NativePalette.link.opacity(0.15) : NativePalette.surface, in: Capsule())
                  .overlay(Capsule().stroke(reaction.isOwn ? NativePalette.link.opacity(0.6) : .clear, lineWidth: 1))
              }.buttonStyle(.plain).allowsHitTesting(!viewOnly)
                .accessibilityLabel("\(reaction.emoji), \(reaction.count) reactions")
                .accessibilityValue(reaction.isOwn ? "Selected" : "Not selected")
                .accessibilityIdentifier("reaction-" + message.id + "-" + reaction.emoji)
            }
          }
        }
      }.contentShape(Rectangle())
        .overlay {
          MessageJumpFlash(messageID: message.id, isUser: message.isUser)
            .allowsHitTesting(false)
        }
        .accessibilityAction(named: "Message actions") { openActions() }
        .accessibilityAction(named: "Reply") {
          NativeHaptics.play(.light, source: "message.reply-action")
          onReply()
        }
      if !message.isUser { Spacer(minLength: 44) }
    }
  }
  private var bubble: some View {
    bubbleContent.offset(x: timestamps.offset < 0 ? timestamps.offset : drag)
      .background(alignment: .leading) {
        Image(systemName: "arrow.uturn.backward").font(.system(size: 15, weight: .medium))
          .foregroundStyle(NativePalette.chatMuted).frame(width: 30, height: 30)
          .background(NativePalette.surface, in: Circle()).padding(.leading, 4)
          .scaleEffect(0.65 + min(1, drag / 52) * 0.35)
          .opacity(min(1, drag / 30)).accessibilityHidden(true)
      }
      .overlay(alignment: .trailing) {
        if let date = message.date {
          Text(date.formatted(date: .omitted, time: .shortened))
            .font(.system(size: 11)).monospacedDigit().foregroundStyle(NativePalette.chatMuted)
            .lineLimit(1).minimumScaleFactor(0.8)
            .frame(width: 76).offset(x: 80 + timestamps.offset)
            .opacity(min(1, -timestamps.offset / 60)).accessibilityHidden(timestamps.offset == 0)
            .accessibilityIdentifier("message-time-" + message.id)
            .allowsHitTesting(false)
        }
      }
      .clipped()
      .accessibilityElement(children: .contain).accessibilityIdentifier("message-" + message.id)
  }
  private func openActions() {
    guard modals.sheet == nil, !viewOnly else { return }
    if let url = LinkPress.shared.current {
      NativeHaptics.play(.medium, source: "link.long-press")
      modals.sheet = .init(content: AnyView(LinkActionsView(
        url: url,
        onOpen: { modals.dismissSheet { InAppBrowser.open(url) } },
        onCopy: {
          UIPasteboard.general.url = url
          NativeHaptics.play(.light, source: "message.copy")
          modals.dismissSheet()
        },
        onShare: { modals.dismissSheet { InAppBrowser.share(url) } }
      )))
      return
    }
    NativeHaptics.play(.medium, source: "message.long-press")
    modals.sheet = .init(content: AnyView(MessageActionsView(
      onReply: {
        NativeHaptics.play(.light, source: "message.reply-action")
        modals.dismissSheet(then: onReply)
      },
      onThread: { modals.dismissSheet(then: onThread) },
      onUnread: {
        Task { await markUnread() }
        modals.dismissSheet()
      },
      onCopy: {
        UIPasteboard.general.string = message.displayContent
        NativeHaptics.play(.light, source: "message.copy")
        modals.dismissSheet()
      },
      onReaction: { emoji in
        react(emoji)
        modals.dismissSheet()
      }
    ).presentationDetents([.height(340)]).presentationDragIndicator(.visible)
      .presentationCornerRadius(34).presentationBackground(NativePalette.background)))
  }
  private var replyGesture: MessageReplyGesture {
    MessageReplyGesture(allowsLeftward: true) { translation in
      guard !viewOnly else { return }
      if swipingTimestamps == nil { swipingTimestamps = translation.width < 0 }
      if swipingTimestamps == true {
        timestamps.offset = -min(88, max(0, -translation.width) * 0.8)
        return
      }
      let distance = max(0, translation.width)
      drag = min(78, min(distance, 52) + max(0, distance - 52) * 0.28)
      if swipeFeedback.move(Double(distance)) {
        NativeHaptics.play(.light, source: "message.reply-swipe")
      }
    } onEnded: { translation, velocity, cancelled in
      guard !viewOnly else { return }
      if !cancelled, swipingTimestamps != true {
        let result = swipeFeedback.release(Double(translation.width), velocity: Double(velocity))
        if result.open {
          if result.signal { NativeHaptics.play(.light, source: "message.reply-swipe") }
          onReply()
        }
      } else {
        swipeFeedback.reset()
      }
      withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.82)) {
        drag = 0
        timestamps.offset = 0
      }
      swipingTimestamps = nil
    }
  }
  func react(_ emoji: String) {
    NativeHaptics.play(.selection, source: "message.reaction")
    store.react(emoji, to: message)
  }
  func markUnread() async {
    await store.markUnread(channel.id)
  }
}

/// Use a full proposed line width for wrapped text, while keeping short bubbles intrinsic.
/// SwiftUI otherwise trims a multiline Text's frame to its longest rendered line.
struct BubbleText<Content: View>: View {
  @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22
  @ViewBuilder var content: Content
  var body: some View {
    BubbleTextLayout(lineHeight: lineHeight) { content }
  }
}

// Layout is not an installed View: resolve Dynamic Type in BubbleText before
// passing in the line box, so both pending and delivered messages scale alike.
struct BubbleTextLayout: Layout {
  let lineHeight: CGFloat
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let text = subviews.first else { return .zero }
    let natural = text.sizeThatFits(.unspecified)
    let width = min(proposal.width ?? natural.width, natural.width)
    let wrapped = text.sizeThatFits(ProposedViewSize(width: width, height: nil))
    // Text's natural first line is shorter than the reference's 22-point line box.
    // Reserve complete line boxes for wrapped bubbles as well as single lines.
    // Scaled font metrics can be slightly taller than a scaled reference line
    // box. Rounding up would turn one accessible line into two empty line boxes.
    let snappedHeight = max(1, (wrapped.height / lineHeight).rounded()) * lineHeight
    return CGSize(width: width, height: max(wrapped.height, snappedHeight))
  }
  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    guard let text = subviews.first else { return }
    let wrapped = text.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
    text.place(
      at: CGPoint(x: bounds.minX, y: bounds.minY + (bounds.height - wrapped.height) / 2),
      proposal: ProposedViewSize(width: bounds.width, height: wrapped.height))
  }
}

struct MessageActionsView: View {
  @State private var customReaction = false
  @State private var reaction = ""
  var onReply: () -> Void
  var onThread: () -> Void
  var onUnread: () -> Void
  var onCopy: () -> Void
  var onReaction: (String) -> Void
  var body: some View {
    VStack(spacing: 12) {
      LazyVGrid(
        columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 6), spacing: 14
      ) {
        ForEach(["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👀", "🙏", "😢", "💯"], id: \.self) { emoji in
          Button(emoji) { onReaction(emoji) }.font(.system(size: 22)).frame(width: 44, height: 44)
            .background(NativePalette.surface, in: Circle()).buttonStyle(.plain)
        }
        Button {
          customReaction = true
        } label: {
          Image(systemName: "face.smiling").font(.system(size: 20)).overlay(
            alignment: .bottomTrailing
          ) {
            Image(systemName: "plus").font(.system(size: 8, weight: .semibold)).padding(1)
              .background(NativePalette.surface, in: Circle()).offset(x: 3, y: 3)
          }.foregroundStyle(NativePalette.muted).frame(width: 44, height: 44).background(
            NativePalette.surface, in: Circle())
        }.buttonStyle(.plain).accessibilityLabel("Other reaction")
      }.padding(.top, 30).padding(.bottom, 4).padding(.horizontal, 8)
      VStack(spacing: 0) {
        action("Reply", "arrow.uturn.backward", onReply)
        NativePalette.separator.frame(height: 0.5).padding(.leading, 50)
        action("Start a thread", "bubble.left.and.bubble.right", onThread)
        NativePalette.separator.frame(height: 0.5).padding(.leading, 50)
        action("Mark as unread", "bubble.left", onUnread)
      }.background(NativePalette.surface, in: RoundedRectangle(cornerRadius: 16))
      action("Copy", "square.on.square", onCopy).background(
        NativePalette.surface, in: RoundedRectangle(cornerRadius: 16))
    }.padding(.horizontal, 16).frame(maxHeight: .infinity, alignment: .top).foregroundStyle(
      NativePalette.text
    )
    .alert("React to message", isPresented: $customReaction) {
      TextField("Emoji", text: $reaction)
      Button("React") { if let emoji = reaction.first { onReaction(String(emoji)) } }
      Button("Cancel", role: .cancel) {}
    }
  }
  func action(_ title: String, _ symbol: String, _ perform: @escaping () -> Void) -> some View {
    Button(action: perform) {
      HStack(spacing: 14) {
        Image(systemName: symbol).font(.system(size: 19)).frame(width: 22)
        Text(title).font(.body)
        Spacer()
      }.padding(.horizontal, 18).frame(height: 48).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
}
struct MarkdownText: View {
  let source: String
  var textColor: Color = NativePalette.text
  /// Links keep the bubble's text color in every message; the site icon before
  /// each link and a faint underline mark it, as in the reference design.
  var ownMessage = false
  func inline(_ block: String) -> AttributedString {
    Self.underliningLinks(MessageTextCache.inline(block), color: textColor)
  }
  static func underliningLinks(_ text: AttributedString, color: Color) -> AttributedString {
    var text = text
    for range in text.runs.filter({ $0.link != nil }).map(\.range) {
      text[range].underlineStyle = Text.LineStyle(pattern: .solid, color: color.opacity(0.35))
    }
    return text
  }
  var body: some View {
    Group {
      if RichMarkdownView.required(source) {
        RichMarkdownView(source: source)
      } else if IdentifierMessageText.requiresNativeWrapping(source) {
        IdentifierMessageText(source: source, color: textColor)
      } else if source.contains("```") {
        blocks.tint(textColor)
      } else {
        // The common single-block case needs no split, ForEach or code layout.
        LinkedText(text: inline(source)).tint(textColor)
      }
    }.environment(\.openURL, InAppBrowser.action)
  }
  private var blocks: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(source.components(separatedBy: "```").enumerated()), id: \.offset) {
        i, block in
        if i % 2 == 1 {
          let code = block.components(separatedBy: "\n").dropFirst().joined(separator: "\n")
          ScrollView(.horizontal) {
            Text(code).font(.system(.footnote, design: .monospaced)).padding(12)
          }.background(NativePalette.code, in: RoundedRectangle(cornerRadius: 8))
        } else {
          LinkedText(text: inline(block))
        }
      }
    }
  }
}

/// Inline Markdown with a site icon before each link. Long-pressing a link opens
/// link actions: the text reports where its links are drawn and shades the pressed one.
struct LinkedText: View {
  let text: AttributedString
  @State private var region = LinkRegion()
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 17
  private var links: [URL] {
    var seen: [URL] = []
    for run in text.runs { if let url = run.link, seen.last != url { seen.append(url) } }
    return seen
  }
  var body: some View {
    let links = links
    if links.isEmpty {
      Text(text).font(.body).fixedSize(horizontal: false, vertical: true)
    } else {
      let pressed = LinkPress.shared.current.flatMap { links.contains($0) ? $0 : nil }
      composed
        .font(.body).fixedSize(horizontal: false, vertical: true)
        .textRenderer(LinkGeometryRenderer(region: region, pressed: pressed,
          highlight: NativePalette.muted.opacity(0.28)))
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { region.update(frame: $0) }
        .onAppear {
          LinkPress.shared.register(region)
          LinkPress.shared.installTracker()
        }
        .onDisappear { region.update(frame: .null) }
    }
  }
  private var composed: Text {
    var result = Text(verbatim: "")
    var previous: URL?
    for run in text.runs {
      let piece = Text(AttributedString(text[run.range]))
      guard let url = run.link else {
        result = result + piece
        previous = nil
        continue
      }
      let tag = LinkRunTag(url: url)
      if url != previous {
        let icon = FaviconStore.inlineImage(FaviconStore.shared.state(for: url), size: iconSize,
          fallback: UIColor(NativePalette.muted))
        result = result + Text(Image(uiImage: icon)).baselineOffset(-iconSize * 0.16).customAttribute(tag)
          + Text(verbatim: "\u{2009}").customAttribute(tag)
      }
      result = result + piece.customAttribute(tag)
      previous = url
    }
    return result
  }
}

@MainActor enum MessageTextCache {
  private static var values: [String: AttributedString] = [:]
  private static var order: [String] = []
  static func clear() { values = [:]; order = [] }
  static func inline(_ source: String) -> AttributedString {
    if let value = values[source] { return value }
    var value = (try? AttributedString(markdown: source,
      options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
    for run in value.runs where run.inlinePresentationIntent?.contains(.code) == true {
      value[run.range].font = .system(size: 13, design: .monospaced)
    }
    values[source] = value
    order.append(source)
    if order.count > 256 { values.removeValue(forKey: order.removeFirst()) }
    return value
  }
}

struct MessageReplyQuote: View {
  @Environment(AppStore.self) private var store
  let replyID: String
  let channelID: String
  let ownerID: String
  var onOpen: (() -> Void)?
  var body: some View {
    let original = store.messages(channelID).first(where: { $0.id == replyID })
      Button {
        if let onOpen { onOpen(); return }
        Task {
          if !store.messages(channelID).contains(where: { $0.id == replyID })
            || (!store.visibleMessages(channelID).contains(where: { $0.id == replyID })
              && original?.metadata["branched"].bool != true) {
            guard await store.loadContext(channelID, messageID: replyID) else { return }
          }
          store.focusedMessage = replyID
        }
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "arrow.turn.up.right").font(.system(size: 10))
          Text(original.map { $0.content.isEmpty ? "Attachment" : $0.content }
            ?? "View original message").font(.system(size: 12)).lineLimit(1)
        }.padding(.horizontal, 10).padding(.vertical, 5)
          .foregroundStyle(NativePalette.chatMuted)
          .background(NativePalette.surface.opacity(0.5), in: Capsule())
          .overlay(Capsule().strokeBorder(NativePalette.separator, lineWidth: 0.5))
          .frame(maxWidth: 328, alignment: .trailing)
      }.buttonStyle(.plain).accessibilityIdentifier("reply-quote-" + ownerID)
        .accessibilityLabel("Reply to: " + (original?.displayContent ?? "View original message"))
  }
}

struct PendingMessageView: View {
  @Environment(\.colorScheme) private var colorScheme
  @AppStorage("useBotMessageColors") private var useBotMessageColors = false
  @Environment(AppStore.self) private var store
  let pending: PendingSend
  var showsReplyContext = true
  var onReplyContext: ((String) -> Void)?
  private var outgoingColors: OutgoingMessageColors {
    let bot = store.channels.first { $0.id == pending.channelId }.flatMap { store.bot(for: $0) }
    return OutgoingMessageColors(botColor: bot?.color, enabled: useBotMessageColors && bot?.hasAvatar != true)
  }
  var body: some View {
    HStack(alignment: .bottom, spacing: 0) {
      Spacer(minLength: 44)
      VStack(alignment: .trailing, spacing: 5) {
        Group {
          if showsReplyContext, let reply = pending.input.replyToMessageId {
            MessageReplyQuote(
              replyID: reply, channelID: pending.channelId, ownerID: pending.id,
              onOpen: onReplyContext.map { action in { action(reply) } })
          }
          if !pending.input.content.isEmpty {
            Group {
              if RichMarkdownView.required(pending.input.content) {
                RichMarkdownView(source: pending.input.content, forceDark: true,
                  messageTextColor: colorScheme == .dark ? "#f5f5f5" : "#ffffff").frame(
                  maxWidth: .infinity)
              } else {
                BubbleText {
                  MarkdownText(source: pending.input.content, textColor: outgoingColors.foreground, ownMessage: true)
                    .font(.body).lineSpacing(1.5)
                }
              }
            }.padding(.horizontal, 14).padding(
              .vertical, 9
            ).foregroundStyle(outgoingColors.foreground).background(
              outgoingColors.background,
              in: RoundedRectangle(cornerRadius: 24))
          }
          if let note = pending.voiceNote {
            PendingVoiceNotePill(duration: note.duration, colors: outgoingColors)
          }
          if !pending.attachmentFiles.isEmpty || !pending.input.attachments.isEmpty {
            PendingAttachments(pending: pending)
          }
        }.contextMenu { Button("Discard", role: .destructive) { store.discard(pending.id) } }

      }
    }.id(pending.id)

  }
}

/// A voice note still being sent. Its transcript replaces it once the server accepts it.
struct PendingVoiceNotePill: View {
  let duration: TimeInterval
  var colors = OutgoingMessageColors(botColor: nil, enabled: false)
  var body: some View {
    HStack(spacing: 6) {
      Image(systemName: "mic.fill").font(.system(size: 13, weight: .semibold))
      Text("Voice note").font(.body)
      Text(VoiceMemoText.duration(duration)).font(.body.monospacedDigit()).opacity(0.75)
    }
    .padding(.horizontal, 14).padding(.vertical, 9)
    .foregroundStyle(colors.foreground)
    .background(colors.background, in: RoundedRectangle(cornerRadius: 24))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Voice note, " + VoiceMemoText.duration(duration))
    .accessibilityIdentifier("pending-voice-note")
  }
}

/// Visible sending progress and delivery controls add only their own space. UIKit animates
/// the hosting row's resize and follows its bottom edge along with this content.
struct MessageDeliveryRow<Content: View>: View {
  @Environment(AppStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let row: MessagePresentation.Row
  @ViewBuilder var content: Content
  private var status: PendingSend? {
    guard case .pending(let pending) = row.content,
      pending.failure != nil
        || (pending.deliveryUnconfirmed == true && store.activeSendID != pending.id)
    else { return nil }
    return pending
  }
  /// The store reveals the indicator two seconds into a send, so a quick send shows nothing
  /// and a rebuilt row does not restart the wait.
  private var isSending: Bool {
    guard case .pending(let pending) = row.content else { return false }
    return store.sendIndicatorID == pending.id && store.activeSendID == pending.id
      && !store.connectionUnavailable
  }
  private var offlineCaption: String? {
    guard case .pending(let pending) = row.content, let composed = pending.composedOfflineAt
    else { return nil }
    return OfflineSendCaption.text(composedAt: composed)
  }
  var body: some View {
    // Each is read once per update: the caption formats a date.
    let status = self.status
    let isSending = status == nil && self.isSending
    let offlineCaption = status == nil ? self.offlineCaption : nil
    VStack(alignment: .trailing, spacing: 0) {
      content
      if let status {
        PendingSendStatus(pending: status, showsSending: false)
          .padding(.top, 2)
          .transition(.opacity)
      } else if isSending || offlineCaption != nil {
        HStack(spacing: 6) {
          if let offlineCaption {
            Text(offlineCaption).font(.caption).foregroundStyle(NativePalette.muted)
              .accessibilityIdentifier("sent-while-offline")
          }
          if isSending { SendingProgressBar(fraction: store.activeSendProgress) }
        }.padding(.top, 2).padding(.trailing, isSending ? 6 : 0).transition(.opacity)
      }
    }
    .animation(reduceMotion ? nil : .timingCurve(0.22, 1, 0.36, 1, duration: 0.24),
      value: status != nil ? 3 : isSending ? 2 : offlineCaption != nil ? 1 : 0)
  }
}

struct ThreadView: View {
  let root: Message
  let channel: Channel
  var initialFocus: String?
  var branchesReplies = true
  let onRoutinePrompt: (String) -> Void
  @State private var child: Message?
  @State private var childBranches = true
  var body: some View {
    ThreadPage(
      root: root, channel: channel, initialFocus: initialFocus, branchesReplies: branchesReplies,
      onRoutinePrompt: onRoutinePrompt
    ) {
      message, branches in
      childBranches = branches; child = message
    }.navigationDestination(item: $child) { message in
      ThreadView(root: message, channel: channel, branchesReplies: childBranches, onRoutinePrompt: onRoutinePrompt)
    }
  }
}

struct ThreadPage: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.sideChrome) private var sideChrome
  let root: Message
  let channel: Channel
  var initialFocus: String?
  var branchesReplies = true
  let onRoutinePrompt: (String) -> Void
  let onThread: (Message, Bool) -> Void
  @State private var timelineCache = ChatTimelineCache()
  @State private var modals = MessageModalPresenter()
  @State private var timestamps = MessageTimestampReveal()
  @State private var scrollRequest: HistoryScrollRequest?
  @State private var exchange: BotExchangePeer?
  @State private var details = false
  @State private var ready = false
  @State private var visible = false
  @State private var showsLoading = false
  @State private var focusRequest = UUID()
  @State private var dismissFocusRequest: UUID?
  private var draftKey: String { channel.id + (branchesReplies ? ":thread:" : ":reply:") + root.id }
  private var messages: [Message] {
    ThreadProjection.messages(root: root, in: store.messages(channel.id), includeInlineReplies: !branchesReplies)
  }
  private var backButton: some View {
    ChatChromeButton(title: "Back", symbol: "chevron.left", symbolSize: 18, symbolWeight: .regular,
      regularInLightMode: true) {
      UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
      dismiss()
    }.accessibilityIdentifier("thread-back").foregroundStyle(NativePalette.text)
  }
  private var sideControls: some View {
    VStack {
      backButton
      Spacer(minLength: 12)
    }
  }
  var body: some View {
    ZStack {
      NativeMessageList(items: rows, initialTarget: initialFocus ?? "bottom", initialLayout: .nextLayout,
        request: scrollRequest,
        onPositioned: { ready = true },
        onDismissKeyboard: { dismissFocusRequest = UUID() })
        .opacity(ready ? 1 : 0).allowsHitTesting(ready).accessibilityHidden(!ready)
      if !ready && showsLoading {
        LoadingOrb(label: "Loading thread").accessibilityIdentifier("thread-loading").offset(y: -20)
      }
    }.accessibilityIdentifier("reply-page-" + root.id)
      // Cached reply rows need one layout settle. Avoid flashing a spinner in
      // the middle of the native push; retain it for an actual loading delay.
      .task {
        try? await Task.sleep(for: .milliseconds(200))
        if !Task.isCancelled { showsLoading = true }
      }
      .messageModalHost(modals).nativeCanvas().toolbar(.hidden, for: .navigationBar)
      .safeAreaInset(edge: .bottom, spacing: 0) { LiveCallAnchor() }
      .chatFloatingBars(top: {
        VStack(spacing: 0) {
          HStack {
            if sideChrome == nil { backButton }
            Spacer()
          }.padding(.horizontal, 18).modifier(TopBarClearance(SideChrome.topBarPadding)).padding(.bottom, 6)
          MessageRefreshStatus(channelID: channel.id).padding(.horizontal, 20)
        }
      }, bottom: {
        ComposerView(channel: channel, draftKey: draftKey,
          threadRootID: branchesReplies ? root.id : nil,
          replyRootID: branchesReplies ? nil : root.id, focusOnAppear: true, focusRequest: focusRequest,
          dismissFocusRequest: dismissFocusRequest)
          .disabled(!ready)
      })
      .padding(.trailing, sideChrome?.contentInset ?? 0)
      .modifier(SideChromeBar(top: EmptyView?.none, side: sideControls))
      .preference(key: ContextualSideControlsKey.self, value: sideChrome != nil)
      .navigationDestination(item: $exchange) { BotExchangeView(channel: channel, peer: $0) }
      .navigationDestination(isPresented: $details) {
        ConversationDetails(channelID: channel.id, onRoutinePrompt: onRoutinePrompt)
      }
      .background(NativeBackGesture().frame(width: 0, height: 0))
      .onAppear {
        visible = true
        store.activeChannel = channel.id
        var draft = store.draft(draftKey)
        draft.replyTo = root.id
        draft.isFork = branchesReplies
        store.saveDraft(draft, channel: draftKey)
      }
      .onDisappear {
        visible = false
        store.flushPersistence()
      }
      // As in the main chat, sending a reply glides to it from any position.
      .onChange(of: pending.map(\.id)) { old, new in
        if let last = new.last, !old.contains(last) { scrollRequest = HistoryScrollRequest(id: "bottom") }
      }
      .onChange(of: store.focusedMessage) { _, id in
        if let id { focus(id) }
      }
      .onAppear {
        if let id = store.focusedMessage { focus(id) }
      }
  }
  private func focus(_ id: String) {
    guard visible, store.navigation.last == channel.id else { return }
    let fromNotification = store.focusedNotification == id
    if messages.contains(where: { $0.id == id }) {
      scrollRequest = HistoryScrollRequest(id: id, animated: !fromNotification)
    } else if fromNotification {
      // Preserve the target until its parent can route it.
      dismiss()
      return
    } else if let message = store.messages(channel.id).first(where: { $0.id == id }),
      let target = ThreadProjection.root(for: message, in: store.messages(channel.id)) {
      onThread(target, true)
    }
    if fromNotification { store.focusedNotification = nil }
    store.focusedMessage = nil
  }
  private var pending: [PendingSend] {
    store.state.outbox.filter { $0.channelId == channel.id && $0.draftKey == draftKey }
  }
  private var rows: [NativeHistoryItem] {
    let projected = timelineCache.project(messages, includeBranched: true)
    let presented = timelineCache.present(projected, pending: pending, animateNew: ready)
    var result: [NativeHistoryItem] = []
    if store.histories[channel.id]?.hasMore == true {
      let busy = store.busy.contains("history-" + channel.id)
      result.append(NativeHistoryItem(id: "earlier", scrollID: "earlier", version: busy.hashValue) {
        AnyView(Button("Load earlier replies") { Task { await store.loadHistory(channel.id, older: true) } }
          .font(.footnote).frame(maxWidth: .infinity).padding(14).disabled(busy))
      })
    }
    if store.histories[channel.id]?.threadContextTruncated == true {
      result.append(NativeHistoryItem(id: "truncated", scrollID: "truncated", version: 0) {
        AnyView(Text("Some earlier replies are not loaded yet.").font(.footnote)
          .foregroundStyle(NativePalette.muted).padding())
      })
    }
    for row in presented {
      var hash = Hasher(); hash.combine(row.timestamp)
      var animatesResize = false
      switch row.content {
      case .confirmed(let entry):
        hash.combine(entry.message)
        animatesResize = ["widget", "user-form"].contains(entry.message.metadata["type"].string)
      case .pending(let send):
        hash.combine(send.input.content); hash.combine(send.failure)
        hash.combine(send.voiceNote)
        hash.combine(send.deliveryUnconfirmed)
        hash.combine(store.activeSendID == send.id)
        hash.combine(store.checkingSendID == send.id)
        hash.combine(store.sendIndicatorID == send.id)
        hash.combine(send.composedOfflineAt)
        hash.combine(store.connectionUnavailable)
      }
      animatesResize = animatesResize || row.isUser
      result.append(NativeHistoryItem(id: row.id, scrollID: row.scrollID, version: hash.finalize(),
        anchorToBottom: row.timestamp != nil, animatesResize: animatesResize,
        outgoingArrival: row.isUser && row.animatesArrival,
        prefetch: RichMarkdownView.prefetcher(row)) {
        let arrives = timelineCache.consumeArrival(row)
        return AnyView(MessageArrival(animate: arrives, isUser: row.isUser) {
          MessageDeliveryRow(row: row) {
            VStack(alignment: .leading, spacing: 12) {
              if let date = row.timestamp {
                Text(chatTimestamp(date)).font(.system(size: 13)).foregroundStyle(NativePalette.chatFaint)
                  .frame(maxWidth: .infinity).padding(.top, 14).padding(.bottom, 2)
              }
              switch row.content {
              case .confirmed(let entry):
                let message = entry.message
                MessageRow(message: message, channel: channel,
                  onReply: { if message.id == root.id { focusRequest = UUID() } else { onThread(message, branchesReplies) } },
                  onThread: { if message.id == root.id { focusRequest = UUID() } else { onThread(message, true) } },
                  onExchange: { exchange = $0 }, onRoutine: { store.focusedRoutine = $0; details = true },
                  showsReplyContext: false)
              case .pending(let pending): PendingMessageView(pending: pending, showsReplyContext: false)
              }
            }
          }
        }.padding(.horizontal, 16).padding(.top, row.groupsWithPrevious ? 8 : 12)
          .environment(store).environment(modals).environment(\.messageTimestamps, timestamps))
      })
    }
    result.append(NativeHistoryItem(id: "bottom", scrollID: "bottom", version: 0) {
      AnyView(ChatActivityFooter(channel: channel).environment(store).environment(modals).environment(\.messageTimestamps, timestamps))
    })
    return result
  }
}

func chatTimestamp(_ date: Date) -> String {
  let formatter = DateFormatter(); formatter.dateFormat = "h:mm a"
  let day = Calendar.current.isDateInToday(date) ? "Today"
    : Calendar.current.isDateInYesterday(date) ? "Yesterday" : date.formatted(.dateTime.month(.abbreviated).day())
  return day + " " + formatter.string(from: date)
}
