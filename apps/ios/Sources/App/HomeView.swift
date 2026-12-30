import SwiftUI

struct HomeView: View {
  @Environment(AppStore.self) private var store
  @Environment(MobileUpdates.self) private var mobileUpdates
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.displayScale) private var displayScale
  @Environment(\.scenePhase) private var scenePhase
  /// Rows are zoom sources for the first bot's chat after onboarding.
  @Namespace private var zoom
  /// The chat that opens with the zoom transition; kept until it's closed again.
  @State private var zoomChannel: String?
  /// Settings, optionally opened at a page such as Model from the banner.
  private struct SettingsSheet: Identifiable {
    let id = UUID()
    var route: SettingsRoute?
  }
  @State private var settings: SettingsSheet?
  @State private var marketplace = false
  @State private var marketplaceRevision = 0
  @State private var marketplaceHovered = false
  @State private var accountHovered = false
  @State private var lastUnread: String?
  @State private var splitAvailable = false
  private var referenceSidebar: Bool { UIDevice.current.userInterfaceIdiom == .pad || barRegions.hasHinge }
  private var expandedReferenceSidebar: Bool { referenceSidebar && splitAvailable && !listHidden }
  private var unreadChannels: [Channel] { visible.filter { store.isUnread($0) } }
  private enum CreationKind: String, Identifiable {
    case bot, group
    var id: Self { self }
  }
  @State private var creation: CreationKind?
  @State private var search = false
  @State private var pendingRoutine: String?
  @State private var pendingOpen: (channel: String, message: String?)?
  @State private var contentWidth: CGFloat = 390
  @State private var toolbarOnSide = false
  @State private var renamingSection: String?
  @State private var sectionName = ""
  @State private var deletingSection: JSON?
  @State private var deletingBot: Bot?
  @State private var listHidden = false
  @State private var portraitLayout = false
  @State private var barRegions = BarRegions.none
  @State private var contextualSideControls = false
  /// The conversation list's width beside a chat, as last dragged; 0 until then.
  @AppStorage("sidebarWidth") private var draggedSidebarWidth: Double = 0
  @State private var dragStartWidth: CGFloat?
  /// How much of the hidden list an edge swipe has pulled over the chat.
  @State private var reveal = ListReveal()
  private var listAnimation: Animation? { reduceMotion ? nil : .smooth(duration: 0.3) }
  @Environment(\.horizontalSizeClass) private var sizeClass
  @State private var swipedChannel: String?
  @State private var viewportRows: [String: UUID] = [:]
  @State private var pinnedStripVisible = false
  @State private var listHeaderHeight: CGFloat = 0
  /// The room the bottom bar takes from the list, at one width.
  private struct BottomBarRoom: Equatable { var width: CGFloat = 0, inset: CGFloat = 0 }
  @State private var bottomBarRoom = BottomBarRoom()
  @State private var listScrolled = false
  /// What the bars' chips show, kept apart from the list's own pass so a scrolled row doesn't
  /// lay the bars out again.
  @State private var barUnread = InboxUnreadPosition(orderedIDs: [], visibleIDs: [], unreadIDs: [])
  /// An unread chat the bars' chips asked the list to scroll to.
  @State private var unreadJump: UnreadJump?
  private struct UnreadJump: Equatable {
    let id = UUID()
    let channel: String
  }
  private var pinnedChannels: [Channel] {
    store.pins.compactMap { id in visible.first { $0.id == id } }
  }
  private var renderedChannels: [Channel] {
    pinnedChannels + sections.flatMap { section in
      section["collapsed"].bool ? [] : sortedRows(in: section["id"].string)
    } + ((!sections.isEmpty && store.sidebar["unassignedCollapsed"].bool)
      ? [] : sortedRows(in: ""))
  }
  private var unreadPosition: InboxUnreadPosition {
    InboxUnreadPosition(orderedIDs: renderedChannels.map(\.id),
      visibleIDs: Set(viewportRows.keys).subtracting(store.pins)
        .union(pinnedStripVisible ? pinnedChannels.map(\.id) : []),
      unreadIDs: Set(visible.filter { store.isUnread($0) }.map(\.id)))
  }
  private var visible: [Channel] { store.channels.filter { $0.kind != "agent_dm" } }
  private var sections: [JSON] { store.sidebar["sections"].array }
  var body: some View {
    GeometryReader { geometry in
      // System background snapshots can temporarily report another size class.
      // Keep the active navigation tree, including its presented media, intact.
      let proposedSplit = sizeClass == .regular || (barRegions.hasHinge && geometry.size.width >= 650)
      let split = scenePhase == .active ? proposedSplit : splitAvailable
      // Measured with its insets: an upright iPhone Duo is still upright with a keyboard up,
      // which would otherwise count as a rotation and rebuild the chat being typed in.
      let screen = CGSize(
        width: geometry.size.width + geometry.safeAreaInsets.leading + geometry.safeAreaInsets.trailing,
        height: geometry.size.height + geometry.safeAreaInsets.top + geometry.safeAreaInsets.bottom)
      let portrait = scenePhase == .active
        ? split && screen.height > screen.width : portraitLayout
      let systemChrome = SideChrome(
        regions: barRegions, insets: geometry.safeAreaInsets, holdsAllControls: sizeClass == .compact)
      // In rotations without a right-hand system region, reserve a column so
      // these controls stay on the right without covering the conversation.
      let reservesRightColumn = !portrait && barRegions.hasHinge
        && (split || barRegions.sideEdge != nil) && systemChrome?.edge != .trailing
      let chrome: SideChrome? = portrait ? nil : reservesRightColumn
        ? SideChrome(rightColumnHoldingAllControls: sizeClass == .compact) : systemChrome
      let rightColumnWidth = reservesRightColumn ? SideChrome.rightColumnWidth : 0
      let hasSideInset = abs(geometry.safeAreaInsets.trailing - geometry.safeAreaInsets.leading)
        > BarRegions.barExtent
      Group {
        if split {
          splitLayout(width: geometry.size.width - rightColumnWidth, fold: HomeLayout.fold(in: geometry))
        } else { stackLayout(hasSideInset: hasSideInset) }
      }
      .onChange(of: split, initial: true) { _, value in
        splitAvailable = value
        reveal.clear()
      }
      // A hidden list comes back once no chat is left to fill the screen.
      .onChange(of: store.navigation.isEmpty) { _, empty in
        if empty, listHidden { withAnimation(listAnimation) { listHidden = false } }
      }
      .overlay(alignment: .topLeading) {
        if splitAvailable, listHidden, portrait || !barRegions.hasHinge, store.navigation.isEmpty {
          inboxHeader(isSidebar: false)
        }
      }
      .modifier(SideChromeBar(top: EmptyView?.none, side: sideActions))
      .onPreferenceChange(ContextualSideControlsKey.self) { contextualSideControls = $0 }
      .environment(\.sideChrome, split ? chrome : nil)
      // Use the space beside Duo's status cluster instead of its full top band.
      .environment(\.topBarClearance, split && barRegions.hasHinge
        ? max(0, barRegions.top - SideChrome.topBarPadding)
        : SideChrome.topBarClearance(barRegions, insets: geometry.safeAreaInsets))
      .environment(\.usesTopToolbarGuide, split && !barRegions.hasHinge)
      .environment(\.leadingChatTitle, portrait)
      .environment(\.topBarTrailingInset, portrait && barRegions.hasHinge
        ? max(systemChrome?.width ?? 0, SideChrome.topStatusWidth) : 0)
      .onChange(of: portrait, initial: true) { _, value in portraitLayout = value }
    }
    .ignoresSafeArea(.container, edges: splitAvailable && barRegions.hasHinge
      ? (portraitLayout ? [.top, .trailing] : [.top]) : [])
    .background { NativePalette.sidebar.ignoresSafeArea() }
    .overlay {
      // Beside the list, in the bar's free middle, where a title would cover the first row.
      if !splitAvailable, store.syncingState, store.navigation.isEmpty,
        let sideEdge = barRegions.sideEdge
      {
        Color.clear.overlay(alignment: sideEdge == .leading ? .leading : .trailing) {
          ProgressView().controlSize(.regular).tint(NativePalette.muted)
            .frame(width: BarRegions.barExtent, height: BarRegions.barExtent)
            .padding(.horizontal, max(0, barRegions.sideCenter - BarRegions.barExtent / 2))
            .accessibilityLabel("Syncing state").accessibilityIdentifier("syncing-state")
        }.ignoresSafeArea().allowsHitTesting(false)
      }
    }
    .overlay {
      if store.openingNotification != nil {
        LoadingOrb(label: "Opening message")
          .accessibilityIdentifier("notification-opening").allowsHitTesting(false)
      }
    }
    .readingBarRegions { barRegions = $0 }
    .onChange(of: store.navigation) { _, path in
      // Once the zoomed chat has closed (and zoomed back into its row), later
      // opens push as usual.
      guard path.isEmpty, zoomChannel != nil, store.landing == nil else { return }
      Task {
        try? await Task.sleep(for: .seconds(1))
        if store.navigation.isEmpty, store.landing == nil { zoomChannel = nil }
      }
    }
    .sheet(isPresented: $marketplace, onDismiss: { marketplaceRevision += 1 }) {
      NavigationStack { PluginListView() }.referenceSheet()
    }
    .sheet(item: $settings) { sheet in
      SettingsView(initialRoute: sheet.route).referenceSheet()
        .presentationDetents([.large])
        .presentationBackground(SettingsStyle.background)
    }
    .alert(
      "Rename section",
      isPresented: Binding(
        get: { renamingSection != nil }, set: { if !$0 { renamingSection = nil } }
      )
    ) {
      TextField("Section name", text: $sectionName)
      Button("Cancel", role: .cancel) { renamingSection = nil }
      Button("Save") {
        guard let id = renamingSection else { return }
        let name = sectionName.trimmingCharacters(in: .whitespacesAndNewlines)
        Task { await renameSection(id, name: name) }
      }.disabled(
        sectionName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          || sectionName.count > 120)
    }
    .confirmationDialog(
      "Delete section?",
      isPresented: Binding(
        get: { deletingSection != nil }, set: { if !$0 { deletingSection = nil } }
      ), titleVisibility: .visible
    ) {
      Button("Delete section", role: .destructive) {
        guard let section = deletingSection else { return }
        Task { await deleteSection(section["id"].string) }
      }
    } message: {
      Text("Its conversations will stay in your list.")
    }
    .alert(
      "Delete \(deletingBot?.name ?? "bot")?",
      isPresented: Binding(
        get: { deletingBot != nil }, set: { if !$0 { deletingBot = nil } }
      ), presenting: deletingBot
    ) { bot in
      Button("Delete bot", role: .destructive) {
        Task {
          if await store.mutate("/api/v0/bots/\(API.segment(bot.id))", method: "DELETE") != nil,
            let index = store.navigation.firstIndex(of: bot.dmChannelId)
          {
            store.navigation.removeSubrange(index...)
          }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("This removes the bot and its chat history. This cannot be undone.")
    }
    .sheet(item: $creation, onDismiss: openSelectedConversation) { kind in
      CreateConversationView(group: kind == .group) { id in
        pendingOpen = (id, nil)
        creation = nil
      }.referenceSheet()
        // Group search focuses immediately. Start at the keyboard's final
        // sheet detent so its first member tap cannot land on a moving row.
        .presentationDetents(kind == .group ? [.large] : [.fraction(0.95), .large])
    }
    .sheet(isPresented: $search, onDismiss: openSelectedConversation) {
      SearchView { id, message, routine in
        pendingRoutine = routine
        pendingOpen = (id, message)
        search = false
      }.referenceSheet()
    }
    // Above the layouts too: unfolding to see the computer better must not close it.
    .fullScreenCover(item: Bindable(store).computerScreen) { screen in
      ComputerView(bot: screen.bot, handoffID: screen.handoffID)
    }
    // Above the layouts rather than on a page: opening the chat covers the root
    // page, and a fold changes layout; either would cancel the task and restart it
    // (and open the chat again).
    .task(id: store.landing) { await land() }
    .onChange(of: store.botVoiceLaunch.presentation) { _, _ in
      pendingOpen = nil
      pendingRoutine = nil
      settings = nil
      creation = nil
      search = false
      store.computerScreen = nil
    }
    // The computer belongs to the chat it was opened from.
    .onChange(of: store.navigation.last) { _, _ in store.computerScreen = nil }
  }
  /// Compact width (a folded iPhone Duo or any iPhone in portrait) pushes chats
  /// over the list.
  private func stackLayout(hasSideInset: Bool) -> some View {
    @Bindable var store = store
    return NavigationStack(path: $store.navigation) {
      conversationList(hasSideInset: hasSideInset)
        .inboxNavigationChrome(showsBottomBar: true)
        .toolbar { inboxToolbar(hasSideInset: hasSideInset) }
        .navigationDestination(for: String.self) { id in
          if id == zoomChannel {
            conversation(id).navigationTransition(.zoom(sourceID: id, in: zoom))
          } else {
            conversation(id)
          }
        }
    }
  }
  /// Regular width (iPhone Duo's inner display, iPad, Max iPhones in landscape)
  /// keeps the conversation list beside the open chat, as Settings does there.
  /// The chat's leading button hides the list for a full-width chat.
  private func splitLayout(width: CGFloat, fold: CGRect?) -> some View {
    let selected = store.navigation.last.flatMap { store.channel($0) }
    let showsList = !listHidden
    let range = HomeLayout.sidebarRange(for: width)
    // Partly folded, the columns meet at the fold, as Notes' do, so neither
    // spans it; each keeps its content clear of the fold's band.
    let foldInset = (fold?.width ?? 0) / 2
    let draggedWidth: CGFloat = draggedSidebarWidth > 0
      ? min(range.upperBound, max(range.lowerBound, CGFloat(draggedSidebarWidth)))
      : (referenceSidebar ? SidebarMetrics.width : HomeLayout.sidebarWidth(for: width))
    let listWidth: CGFloat = fold?.midX ?? draggedWidth
    return HStack(spacing: 0) {
      if showsList {
        listColumn(width: listWidth, foldInset: foldInset)
          .transition(.move(edge: .leading).combined(with: .opacity))
      }
      if let selected {
        NavigationStack {
          ChatView(channel: selected)
            .ignoresSafeArea(.container, edges: barRegions.hasHinge ? .top : [])
            .environment(\.botVoicePresentation, store.botVoiceLaunch.presentation)
            .id(store.botVoiceLaunch.presentation)
        }
          // A different chat starts with its own pushed details and threads.
          .id(selected.id)
          .environment(
            \.chatLeadingControl,
            ChatLeadingControl(title: listHidden ? "Show conversations" : "Hide conversations", external: barRegions.hasHinge && !portraitLayout) {
              withAnimation(listAnimation) { listHidden.toggle() }
            })
          .safeAreaPadding(.leading, showsList ? foldInset : 0)
          .environment(\.chatColumnLeading, showsList ? listWidth : 0)
          .environment(\.conversationListVisible, showsList)
          .frame(maxWidth: .infinity)
      } else {
        IdleConversationView()
      }
    }
    // Above both columns, so neither scroll view takes the drag.
    .animation(.smooth(duration: 0.3), value: fold)
    .overlay(alignment: .leading) {
      if showsList {
        // Partly folded, the columns stay at the fold: the handle only hides the list.
        let resizes = fold == nil
        SidebarResizeHandle(
          width: listWidth, range: range, dragging: dragStartWidth != nil,
          onDrag: { translation in
            let start = dragStartWidth ?? listWidth
            dragStartWidth = start
            if resizes { draggedSidebarWidth = min(range.upperBound, max(range.lowerBound, start + translation)) }
          },
          onEnd: { translation in
            // Dragging well past the narrowest width hides the list beside a
            // chat; it comes back at the width it had before.
            let start = dragStartWidth ?? listWidth
            if selected != nil, resizes ? start + translation < range.lowerBound - 80 : translation < -80 {
              if resizes { draggedSidebarWidth = start }
              withAnimation(listAnimation) { listHidden = true }
            }
            dragStartWidth = nil
          },
          onSet: { if resizes { draggedSidebarWidth = $0 } })
          .accessibilityHidden(!resizes)
          .offset(x: listWidth - SidebarResizeHandle.hitWidth / 2)
      }
    }
    // An edge swipe pulls the hidden list over the chat; let go far enough and
    // the chat makes room for it.
    .overlay(alignment: .leading) {
      ListRevealOverlay(reveal: reveal, listWidth: listWidth, dims: listHidden) {
        listColumn(width: listWidth, foldInset: foldInset)
          .environment(\.tracksListViewport, false)
          .nativeCanvas()
      }
    }
    .background {
      if listHidden {
        LeadingEdgeSwipe(
          onChange: { reveal.drag(to: min(listWidth, max(0, $0))) },
          onEnd: { translation, velocity in
            // The direction of the release wins over how far the list came.
            let shows = translation > 0
              && (velocity > 500 || (translation > listWidth * 0.4 && velocity > -500))
            let drag = reveal.drags
            withAnimation(listAnimation) {
              reveal.width = shows ? listWidth : 0
              if shows { listHidden = false }
            } completion: {
              // A drag that began during the settle keeps its list.
              if reveal.drags == drag { reveal.width = nil }
            }
          })
      }
    }
    // Lists slide over the page color, not the window, as they collapse.
    .nativeCanvas()
    .environment(\.opensConversationsInPlace, true)
  }
  /// A gray column, edge to edge, beside the chat; the open chat is a card on it.
  private func listColumn(width: CGFloat, foldInset: CGFloat) -> some View {
    conversationList(isSidebar: referenceSidebar)
      .environment(\.canvasColor, referenceSidebar ? SidebarFooterFade.canvas : NativePalette.background)
      // The list never reaches the side region beside a chat.
      .environment(\.sideChrome, nil)
      .safeAreaPadding(.trailing, foldInset)
      .frame(width: width)
      .overlay(alignment: .trailing) {
        NativePalette.separator.frame(width: 1 / displayScale)
          .ignoresSafeArea(.container, edges: .vertical)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
  }
  private func conversationList(isSidebar: Bool = false, hasSideInset: Bool = false) -> some View {
    GeometryReader { geometry in
      let clearance = isSidebar ? SidebarMetrics.footerBottom : 0
      let unread = unreadPosition
      // On its own page the list has bars, which carry the unread chips clear of the rows.
      // Elsewhere the lower chip floats, and the fade rises behind it.
      let chipsInBars = !splitAvailable && !toolbarOnSide && !hasSideInset
      let hasHeader = splitAvailable && (portraitLayout || !barRegions.hasHinge)
      let lowerChipFloats = !chipsInBars && unread.nearestBelow != nil
      // Rows are gone by the top of the footer, or of the chip above it.
      let footerClear = clearance + (lowerChipFloats ? SidebarMetrics.unreadClear : SidebarMetrics.footerClear)
      let footerFade = footerClear + SidebarMetrics.footerFade
      let list = geometry.frame(in: .global)
      // Mid-rotation the list can be shorter than its header for a moment.
      let readableTop = list.minY + (hasHeader ? listHeaderHeight - 10 : 0)
      let readable = readableTop...max(
        readableTop, list.maxY - (isSidebar ? clearance + SidebarMetrics.footerClear : 0))
      let leading = isSidebar ? SidebarMetrics.rowLeading : 22
      let trailing = isSidebar ? SidebarMetrics.rowTrailing : (toolbarOnSide ? 10 : 22)
      // An open chat takes the bottom bar away. The list runs under the bar and keeps the room
      // itself, whether or not the bar is there: if its end moved, a list scrolled to it would
      // come back scrolled up, the last row under the bar.
      let room = BottomBarRoom(width: geometry.size.width, inset: geometry.safeAreaInsets.bottom)
      let barRoom = bottomBarRoom.width == room.width ? max(bottomBarRoom.inset, room.inset) : room.inset
      // Room kept for controls on the right where iOS has no bar there.
      let rightColumn = !isSidebar && sizeClass == .compact && barRegions.hasHinge
        && barRegions.sideEdge != nil && barRegions.sideEdge != .trailing ? SideChrome.rightColumnWidth : 0
      ScrollViewReader { proxy in
        ZStack(alignment: .bottom) {
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
              if let banner = ModelStatusBanner(inference: store.runtime.inference) {
                ModelStatusBannerView(banner: banner) {
                  settings = SettingsSheet(route: .model)
                }.padding(.top, 4).padding(.bottom, 8)
              }
              if !store.pins.isEmpty {
                Color.clear.frame(height: 1).id("inbox-pinned-start").accessibilityHidden(true)
                let strip = PinnedStripLayout(count: pinnedChannels.count,
                  width: geometry.size.width - leading - trailing - rightColumn)
                ScrollView(.horizontal) {
                  HStack(alignment: .top, spacing: strip.spacing) {
                    ForEach(pinnedChannels) { channel in
                      ConversationLink(id: channel.id, highlightsSelection: false) {
                        VStack(spacing: 7) {
                          ChannelAvatar(
                            channel: channel, size: strip.avatar, animatesWhenInactive: true,
                            showsInboxActivity: true,
                            badgeRing: isSidebar ? SidebarFooterFade.canvas : NativePalette.background)
                          Text(channel.name).font(strip.isCompact ? .caption : .subheadline)
                            .foregroundStyle(NativePalette.muted)
                            .lineLimit(2).multilineTextAlignment(.center)
                            // The columns are fixed, so past this a name is all ellipsis.
                            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                        }.frame(width: strip.item).contentShape(Rectangle())
                      }.accessibilityIdentifier("pinned-" + channel.id)
                        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 22))
                        .contextMenu {
                          conversationActions(channel)
                        } preview: {
                          conversationPreview(channel)
                        }
                    }
                  }.padding(.vertical, 15)
                }.scrollIndicators(.hidden)
                  // Pins slide out at the list's edges, not at the rows' margins.
                  .contentMargins(.leading, leading, for: .scrollContent)
                  .contentMargins(.trailing, trailing, for: .scrollContent)
                  .padding(.leading, -leading).padding(.trailing, -trailing)
                  .onScrollVisibilityChange(threshold: 0.001) { pinnedStripVisible = $0 }
              }
              ForEach(sections, id: \.self) { section in
                sectionView(
                  id: section["id"].string, name: section["name"].string,
                  collapsed: section["collapsed"].bool, isSidebar: isSidebar)
              }
              sectionView(
                id: "", name: "Unassigned",
                collapsed: !sections.isEmpty && store.sidebar["unassignedCollapsed"].bool,
                showsHeading: !sections.isEmpty, isSidebar: isSidebar)
              if visible.isEmpty && store.bots.isEmpty && store.state.bootstrap != nil {
                // Desktop's empty state: a server without bots has nothing to chat with yet.
                VStack(alignment: .leading, spacing: 12) {
                  Text("Bots do the work in OpenTeam. Create one to get started.")
                    .font(.subheadline).foregroundStyle(NativePalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                  Button("Create a bot") { if !store.syncingState { creation = .bot } }
                    .buttonStyle(ModelCapsuleButtonStyle(primary: true))
                    .disabled(store.syncingState)
                    .accessibilityIdentifier("empty-create-bot")
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("empty-conversations")
              } else if visible.isEmpty {
                Text("No conversations yet")
                  .font(.subheadline).foregroundStyle(NativePalette.muted)
                  .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                  .accessibilityIdentifier("empty-conversations")
              }
            }
            // Clear of the display's top edge, which the enlarged robot would otherwise meet.
            .padding(.top, !isSidebar && toolbarOnSide ? 16 : 0)
            .padding(.leading, leading).padding(.trailing, trailing)
            .padding(.top, isSidebar && barRegions.hasHinge && !portraitLayout
              ? SidebarMetrics.landscapeTopClearance : 0)
            .padding(.bottom, isSidebar ? 94 : 30 + barRoom)
          }.ignoresSafeArea(.container, edges: isSidebar ? [] : .bottom)
            .background(isSidebar ? SidebarFooterFade.canvas : NativePalette.background)
            .scrollIndicators(.hidden)
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.listReadableArea, readable)
            .accessibilityIdentifier("inbox-scroll")
            .onScrollPhaseChange { _, phase in
              if phase == .interacting { swipedChannel = nil }
            }
            .onChange(of: store.navigation) { _, _ in swipedChannel = nil }
            .onGeometryChange(for: Bool.self) {
              $0.safeAreaInsets.trailing > $0.safeAreaInsets.leading + 44
            } action: { toolbarOnSide = $0 }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { contentWidth = $0 }
            .padding(.trailing, rightColumn)
            .onScrollGeometryChange(for: Bool.self) {
              $0.contentOffset.y + $0.contentInsets.top > 4
            } action: { _, value in listScrolled = value }
            // At rest nothing is under the bar, and the fade would only wash out the first row.
            .fadingTopBar(canvas: isSidebar ? SidebarFooterFade.canvas : NativePalette.background,
              showsFade: listScrolled && (portraitLayout || !barRegions.hasHinge)) {
              if hasHeader {
                inboxHeader(isSidebar: isSidebar)
                  .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { listHeaderHeight = $0 }
              }
            }
            .mask {
              if isSidebar {
                VStack(spacing: 0) {
                  Color.black
                  LinearGradient(stops: [
                    .init(color: .black, location: 0),
                    .init(color: .black.opacity(0.62), location: 0.4 * SidebarMetrics.footerFade / footerFade),
                    .init(color: .black.opacity(0.16), location: 0.78 * SidebarMetrics.footerFade / footerFade),
                    .init(color: .clear, location: SidebarMetrics.footerFade / footerFade),
                    .init(color: .clear, location: 1),
                  ], startPoint: .top, endPoint: .bottom).frame(height: footerFade)
                }
              } else {
                // Rows keep scrolling beneath the bottom bar, where the fade
                // below hides them, rather than being cut off above it.
                Color.black.ignoresSafeArea(.container, edges: .vertical)
              }
            }

          if isSidebar {
            SidebarFooterFade().frame(height: footerFade).ignoresSafeArea(edges: .bottom)
            accountFooter.padding(.bottom, clearance)
          } else {
            InboxBottomFade()
              .frame(height: bottomFadeHeight(
                safeArea: geometry.safeAreaInsets.bottom, chip: lowerChipFloats))
              // Reach the display's edges, past a landscape phone's side insets.
              .padding(.leading, -geometry.safeAreaInsets.leading)
              .padding(.trailing, -geometry.safeAreaInsets.trailing)
              .offset(y: geometry.safeAreaInsets.bottom)
          }
        }
        .onChange(of: unread, initial: true) { _, value in barUnread = value }
        .onChange(of: room, initial: true) { _, room in
          // More than any bar takes is a keyboard on its way out.
          guard !isSidebar, room.inset < 130 else { return }
          if room.width != bottomBarRoom.width || room.inset > bottomBarRoom.inset { bottomBarRoom = room }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: lowerChipFloats)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: unread.nearestAbove == nil)
        .overlay {
          if !chipsInBars {
            InboxUnreadOverlay(position: unread, usesSideToolbar: !isSidebar && toolbarOnSide,
              header: hasHeader ? listHeaderHeight : 0,
              canvas: isSidebar ? SidebarFooterFade.canvas : NativePalette.background) { id in
              unreadJump = UnreadJump(channel: id)
            }
            .padding(.bottom, isSidebar ? SidebarMetrics.unreadBottom + clearance : 0)
          }
        }
        .onChange(of: unreadJump) { _, jump in
          guard let id = jump?.channel else { return }
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) {
            proxy.scrollTo(store.pins.contains(id) ? "inbox-pinned-start" : id,
              anchor: store.pins.contains(id) ? .top : .center)
          }
        }
        .background {
          (isSidebar ? SidebarFooterFade.canvas : NativePalette.background).ignoresSafeArea()
        }
        .toolbar(.hidden, for: .navigationBar)
      }
    }.ignoresSafeArea(.container, edges: isSidebar ? .bottom : [])
  }
  /// The fade under the bottom bar. Behind a floating chip it is complete by the chip's top.
  private func bottomFadeHeight(safeArea: CGFloat, chip: Bool) -> CGFloat {
    guard chip else { return safeArea + 40 }
    let chipTop = (toolbarOnSide ? InboxUnreadOverlay.sideBottom : InboxUnreadOverlay.bottom)
      + InboxUnreadOverlay.chipHeight + 3
    return (safeArea + chipTop) / (1 - InboxBottomFade.settled)
  }
  @ViewBuilder private func conversation(_ id: String) -> some View {
    if let channel = store.channel(id) {
      ChatView(channel: channel)
        .environment(\.botVoicePresentation, store.botVoiceLaunch.presentation)
        .id(store.botVoiceLaunch.presentation)
    } else {
      ContentUnavailableView("Conversation unavailable", systemImage: "bubble.left")
    }
  }
  /// After onboarding (W8): the new bot's row springs into the list, Home holds a
  /// beat, then the chat zooms out of the row and the greeting arrives there. The
  /// notification question waits until the greeting has settled.
  private func land() async {
    guard let id = store.landing else { return }
    if !reduceMotion { zoomChannel = id }
    // The row lands at about 0.9 s and its glow fades by 1.5 s; the chat opens a beat
    // after that, once the row is still.
    try? await Task.sleep(for: .milliseconds(reduceMotion ? 900 : 1650))
    guard !Task.isCancelled, store.landing == id else { return }
    if store.navigation.isEmpty, store.channel(id) != nil { store.navigation = [id] }
    let opened = ContinuousClock.now
    while !Task.isCancelled, ContinuousClock.now - opened < .seconds(25) {
      if let latest = store.latestMessage(id), !latest.isUser { break }
      try? await Task.sleep(for: .milliseconds(250))
    }
    guard !Task.isCancelled else { return }
    try? await Task.sleep(for: .milliseconds(1400))
    guard !Task.isCancelled else { return }
    store.finishLanding()
  }
  private var accountFooter: some View {
    GeometryReader { geometry in
      ZStack(alignment: .trailing) {
        HStack(spacing: 0) {
          Button {
            settings = SettingsSheet()
          } label: {
            HStack(spacing: SidebarMetrics.accountGap) {
              ServerMark(connection: store.serverConnection, material: true)
              VStack(alignment: .leading, spacing: 1) {
                Text(ServerConnection.serverLabel)
                  .font(
                    portraitLayout ? .body.weight(.medium) : .system(size: SidebarMetrics.accountFont)
                  )
                  .foregroundStyle(accountHovered ? NativePalette.chatMuted : NativePalette.text)
                  .accessibilityIdentifier("sidebar-server-name")
                Text(store.serverConnection.label)
                  .font(.footnote)
                  .foregroundStyle(NativePalette.muted)
                  .accessibilityIdentifier("sidebar-server-status")
              }
              .lineLimit(1)
              .opacity(marketplaceHovered ? 0 : 1)
              .blur(radius: marketplaceHovered && !reduceMotion ? 2 : 0)
            }.frame(height: 44).contentShape(Rectangle())
          }.buttonStyle(.plain)
            .accessibilityLabel("Settings, " + store.serverConnection.accessibilityDescription)
            .accessibilityIdentifier("settings-button")
            .onHover { inside in
              withAnimation(reduceMotion ? nil : .smooth(duration: 0.3)) { accountHovered = inside }
            }
          Spacer(minLength: 0)
        }.padding(.trailing, 90)
        MarketplaceShortcut(
          compact: true, revision: marketplaceRevision,
          expandedWidth: geometry.size.width - SidebarMetrics.accountSize
            - SidebarMetrics.accountGap,
          onExpansionChange: { marketplaceHovered = $0 }
        ) { marketplace = true }
        .fixedSize()
      }
    }.frame(height: 44).padding(.leading, SidebarMetrics.leading).padding(
      .trailing, SidebarMetrics.trailing)
  }
  private func revealUnread(_ id: String) async {
    let sectionID = store.sidebar["sectionByChannel"][id].string
    if let section = sections.first(where: { $0["id"].string == sectionID }) {
      if section["collapsed"].bool { await toggleSection(sectionID) }
    } else if store.sidebar["unassignedCollapsed"].bool {
      await toggleSection("")
    }
  }
  func openSelectedConversation() {
    guard let target = pendingOpen else { return }
    pendingOpen = nil
    let routine = pendingRoutine
    pendingRoutine = nil
    Task {
      store.focusedRoutine = routine
      await store.open(target.channel, messageID: target.message)
    }
  }
  private var sidebarToggle: some View {
    InboxChromeButton(title: listHidden ? "Show sidebar" : "Hide sidebar", symbol: "sidebar.left") {
      withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.22)) { listHidden.toggle() }
    }.accessibilityIdentifier("sidebar-toggle")
  }
  private var accountControl: some View {
    Button { settings = SettingsSheet() } label: {
      ServerMark(connection: store.serverConnection, size: 32)
        .frame(width: 44, height: 44).nativeInboxGlass()
    }.buttonStyle(.plain)
      .accessibilityLabel("Settings, " + store.serverConnection.accessibilityDescription)
      .accessibilityIdentifier("settings-button")
  }
  private var searchControl: some View {
    InboxChromeButton(title: "Search", symbol: "magnifyingglass") { search = true }
      .accessibilityIdentifier("search-button")
  }
  private func inboxHeader(isSidebar: Bool) -> some View {
    HStack(spacing: isSidebar ? 8 : 4) {
      if splitAvailable { sidebarToggle }
      if !isSidebar { accountControl }
      if store.syncingState {
        // Beside a narrow sidebar's buttons only the orb fits.
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            LoadingOrb(size: 16)
            Text("Syncing state").font(.body.weight(.semibold)).lineLimit(1).fixedSize()
          }
          LoadingOrb(size: 16)
        }.padding(.leading, isSidebar ? 6 : 12).accessibilityElement(children: .ignore)
          .accessibilityLabel("Syncing state").accessibilityIdentifier("syncing-state")
      }
      Spacer()
      MobileUpdateBadge()
      InboxChromeButton(title: "Search", symbol: "magnifyingglass",
        pointSize: isSidebar ? SidebarMetrics.searchGlyph : 21) { search = true }
        .accessibilityIdentifier("search-button")
      creationMenu(pointSize: isSidebar ? SidebarMetrics.addGlyph : 20)
        .frame(width: 44, height: 44).nativeInboxGlass()
    }.foregroundStyle(NativePalette.text).padding(.leading, 18)
      .padding(.trailing, isSidebar ? SidebarMetrics.toolbarTrailing : 18)
      .modifier(TopBarClearance(isSidebar ? SidebarMetrics.toolbarTop : SideChrome.topBarPadding))
      .padding(.bottom, 10)
  }
  /// Shared by the list and chat so Duo's sidebar toggle stays on the right.
  @ViewBuilder private var sideActions: some View {
    if splitAvailable && !contextualSideControls {
      VStack(spacing: 12) {
        if splitAvailable { sidebarToggle }
        Spacer(minLength: 12)
        creationMenu().frame(width: 44, height: 44).nativeInboxGlass()
        searchControl
        if !expandedReferenceSidebar, store.navigation.isEmpty {
          MarketplaceShortcut { marketplace = true }
          accountControl
        }
      }
      .foregroundStyle(NativePalette.text)
    }
  }
  private func creationMenu(pointSize: CGFloat = 20) -> some View {
    NativeActionMenu(symbol: "plus", pointSize: pointSize, title: "New conversation",
      identifier: "new-button", panelIdentifier: "creation-menu-panel",
      hapticSource: "home.create", systemMenu: true, actions: [
        .init(title: "New Bot", action: { if !store.syncingState { creation = .bot } }),
        .init(title: "New Group Chat", action: { if !store.syncingState { creation = .group } }),
      ]).disabled(store.syncingState)
  }

  @ToolbarContentBuilder private func inboxToolbar(hasSideInset: Bool) -> some ToolbarContent {
    if toolbarOnSide {
      creationToolbarItem
      if #available(iOS 26.0, *) { ToolbarSpacer(.fixed, placement: .topBarTrailing) }
      searchToolbarItem
    } else {
      searchToolbarItem
      if #available(iOS 26.0, *) { ToolbarSpacer(.fixed, placement: .topBarTrailing) }
      creationToolbarItem
    }
    // Duo can briefly report a horizontal toolbar while its vertical bar is arriving.
    if store.syncingState, !hasSideInset, !toolbarOnSide, !barRegions.hasHinge {
      ToolbarItem(id: InboxChrome.title, placement: .principal) {
        HStack(spacing: 8) {
          ProgressView().controlSize(.regular).tint(NativePalette.muted)
            .scaleEffect(0.8)
            .frame(width: 16, height: 16).accessibilityHidden(true)
          Text("Syncing state").font(.body.weight(.semibold)).lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("syncing-state")
      }.inboxHorizontalTitle()
    } else if !hasSideInset, !toolbarOnSide, let target = barUnread.nearestAbove {
      unreadToolbarItem(id: "inbox.unread-above", placement: .principal,
        count: barUnread.above.count, above: true, target: target)
    }
    if mobileUpdates.availableRelease != nil {
      ToolbarItem(id: "inbox.update", placement: .topBarTrailing) { MobileUpdateBadge() }
    }
    if toolbarOnSide {
      pluginsToolbarItem
      if #available(iOS 26.0, *) { ToolbarSpacer(.fixed, placement: .bottomBar) }
      profileToolbarItem
    } else {
      profileToolbarItem
      ToolbarItem(id: "inbox.bottom-space", placement: .bottomBar) { Spacer() }
      if !hasSideInset, let target = barUnread.nearestBelow {
        unreadToolbarItem(id: "inbox.unread-below", placement: .bottomBar,
          count: barUnread.below.count, above: false, target: target)
        ToolbarItem(id: "inbox.bottom-space-trailing", placement: .bottomBar) { Spacer() }
      }
      pluginsToolbarItem
    }
  }
  /// The chip draws its own capsule, so the bar must not put glass behind it.
  @ToolbarContentBuilder private func unreadToolbarItem(
    id: String, placement: ToolbarItemPlacement, count: Int, above: Bool, target: String
  ) -> some ToolbarContent {
    if #available(iOS 26.0, *) {
      ToolbarItem(id: id, placement: placement) {
        InboxUnreadChip(count: count, above: above) { unreadJump = UnreadJump(channel: target) }
      }.sharedBackgroundVisibility(.hidden)
    } else {
      ToolbarItem(id: id, placement: placement) {
        InboxUnreadChip(count: count, above: above) { unreadJump = UnreadJump(channel: target) }
      }
    }
  }
  private var searchToolbarItem: some ToolbarContent {
    ToolbarItem(id: InboxChrome.secondaryAction, placement: .topBarTrailing) {
      Button { search = true } label: {
        Image(uiImage: InboxChrome.searchImage).foregroundStyle(NativePalette.text)
      }.accessibilityLabel("Search").accessibilityIdentifier("search-button")
    }
  }
  private var creationToolbarItem: some ToolbarContent {
    ToolbarItem(id: InboxChrome.primaryAction, placement: .topBarTrailing) {
      Menu {
        Button("New Bot") { creation = .bot }
        Button("New Group Chat") { creation = .group }
      } label: {
        Label("New conversation", systemImage: "plus").labelStyle(.iconOnly)
          .font(.system(size: 20, weight: .regular))
          .symbolRenderingMode(.monochrome).foregroundStyle(NativePalette.text)
      }.disabled(store.syncingState).accessibilityIdentifier("new-button")
    }
  }
  private var profileToolbarItem: some ToolbarContent {
    ToolbarItem(id: "inbox.profile", placement: .bottomBar) {
      Button { settings = SettingsSheet() } label: {
        ServerMark(connection: store.serverConnection, size: 36)
      }.accessibilityLabel("Settings, " + store.serverConnection.accessibilityDescription)
        .accessibilityIdentifier("settings-button")
    }.inboxVerticalAction()
  }
  private var pluginsToolbarItem: some ToolbarContent {
    ToolbarItem(id: "inbox.plugins", placement: .bottomBar) {
      Button { marketplace = true } label: {
        Image(uiImage: InboxChrome.pluginsImage).foregroundStyle(NativePalette.text)
      }.accessibilityLabel("Plugins").accessibilityIdentifier("plugins-button")
    }.inboxVerticalAction()
  }

  func sectionView(id: String, name: String, collapsed: Bool, showsHeading: Bool = true, isSidebar: Bool = false)
    -> some View
  {
    let sorted = sortedRows(in: id)
    return VStack(alignment: .leading, spacing: 0) {
      if showsHeading {
        Button {
          Task { await toggleSection(id) }
        } label: {
          HStack(spacing: 7) {
            Text(collapsed ? "\(name) \(sorted.count)" : name).font(.system(size: 14))
            Image(systemName: collapsed ? "chevron.right" : "chevron.down").font(
              .system(size: 11, weight: .medium)
            ).foregroundStyle(NativePalette.faint)
          }.foregroundStyle(NativePalette.faint).padding(.top, 22).frame(height: 46)
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(name + " section")
          .accessibilityIdentifier("section-" + (id.isEmpty ? "unassigned" : id))
          .contextMenu {
            Button(
              collapsed ? "Expand" : "Collapse",
              systemImage: collapsed ? "chevron.down" : "chevron.up"
            ) {
              Task { await toggleSection(id) }
            }
            if !id.isEmpty {
              Button("Rename", systemImage: "pencil") {
                sectionName = name
                renamingSection = id
              }
              Button("Delete section", systemImage: "trash", role: .destructive) {
                deletingSection = sections.first { $0["id"].string == id }
              }
            }
          }
      }
      if !collapsed {
        if sorted.isEmpty, !id.isEmpty {
          Text("No chats").font(.system(size: 15)).foregroundStyle(NativePalette.faint)
            .frame(height: 28, alignment: .topLeading).padding(.top, 14)
        }
        ForEach(sorted) { channel in
          ConversationSwipeRow(
            id: channel.id, openRow: $swipedChannel, unread: store.isUnread(channel),
            pinned: store.pins.contains(channel.id),
            toggleUnread: { Task { await toggleUnread(channel) } },
            pin: { Task { await store.togglePin(channel.id) } }
          ) {
            ConversationLink(id: channel.id, isSidebar: isSidebar) {
              ChannelRow(channel: channel, isSidebar: isSidebar).modifier(ZoomSource(id: channel.id, namespace: zoom))
            }
              .accessibilityIdentifier("channel-" + channel.id)
              .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 22))
              .contextMenu {
                conversationActions(channel)
              } preview: {
                conversationPreview(channel)
              }
          }
          .id(channel.id)
          .modifier(ListViewportTracking(id: channel.id, visible: $viewportRows))
          .modifier(
            LandingArrival(
              active: channel.id == store.landing,
              tint: Color(hex: store.bot(for: channel)?.color ?? "08C875")))
        }
      }
    }
  }
  /// Unpinned chats in a section (or Unassigned, for an empty ID) in list order.
  private func sortedRows(in id: String) -> [Channel] {
    let validIDs = Set(sections.map { $0["id"].string })
    let rows = visible.filter {
      let assigned = store.sidebar["sectionByChannel"][$0.id].string
      return !store.pins.contains($0.id)
        && (id.isEmpty ? !validIDs.contains(assigned) : assigned == id)
    }
    let order = store.sidebar["channelOrderByGroup"][id.isEmpty ? "unassigned" : id].array.map(
      \.string)
    return rows.sorted { a, b in
      if let ai = order.firstIndex(of: a.id) { return ai < (order.firstIndex(of: b.id) ?? Int.max) }
      if order.contains(b.id) { return false }
      return a.updatedAt > b.updatedAt
    }
  }
  @ViewBuilder private func conversationActions(_ channel: Channel) -> some View {
    Button("Mark unread", systemImage: "bubble.left") {
      Task { await markUnread(channel.id) }
    }
    Button(store.pins.contains(channel.id) ? "Unpin" : "Pin", systemImage: "pin") {
      Task { await store.togglePin(channel.id) }
    }.accessibilityIdentifier("conversation-context-pin")
    Menu("Move to", systemImage: "folder") {
      Button("Unassigned") { Task { await move(channel.id, to: "") } }
      ForEach(sections, id: \.self) { section in
        Button(section["name"].string) {
          Task { await move(channel.id, to: section["id"].string) }
        }
      }
    }
    if let bot = store.bot(for: channel) {
      Button("Delete bot", systemImage: "trash", role: .destructive) {
        deletingBot = bot
      }
    }
  }
  private func conversationPreview(_ channel: Channel) -> some View {
    ConversationPreview(channel: channel, width: min(300, max(100, contentWidth - 40)))
      .environment(store)
  }
  func saveSidebar(_ next: JSON) async {
    if let value = await store.mutate("/api/v0/settings/sidebar", method: "PATCH", body: next) {
      store.sidebar = value
    }
  }
  func renameSection(_ id: String, name: String) async {
    guard !name.isEmpty, name.count <= 120 else { return }
    var next = store.sidebar
    var values = next["sections"].array
    guard let index = values.firstIndex(where: { $0["id"].string == id }) else { return }
    values[index]["name"] = .string(name)
    next["sections"] = .array(values)
    await saveSidebar(next)
  }
  func deleteSection(_ id: String) async {
    var next = store.sidebar
    next["sections"] = .array(next["sections"].array.filter { $0["id"].string != id })
    next["sectionByChannel"] = .object(
      next["sectionByChannel"].object.filter { $0.value.string != id })
    next["channelOrderByGroup"] = .object(
      next["channelOrderByGroup"].object.filter { $0.key != id })
    // A formerly collapsed Unassigned group must not conceal the moved chats.
    next["unassignedCollapsed"] = .bool(false)
    await saveSidebar(next)
  }
  func toggleSection(_ id: String) async {
    var next = store.sidebar
    if id.isEmpty {
      next["unassignedCollapsed"] = .bool(!next["unassignedCollapsed"].bool)
    } else {
      var values = next["sections"].array
      if let i = values.firstIndex(where: { $0["id"].string == id }) {
        values[i]["collapsed"] = .bool(!values[i]["collapsed"].bool)
      }
      next["sections"] = .array(values)
    }
    await saveSidebar(next)
  }
  func move(_ channel: String, to section: String) async {
    var next = store.sidebar
    next["sectionByChannel"][channel] = .string(section)
    await saveSidebar(next)
  }
  func markUnread(_ id: String) async {
    await store.markUnread(id)
  }
  private func toggleUnread(_ channel: Channel) async {
    if store.isUnread(channel) {
      await store.markRead(channel.id, through: store.latestMessage(channel.id)?.sequence ?? "0", fromInbox: true)
    } else { await store.markUnread(channel.id) }
  }
}

private struct ConversationPreview: View {
  @Environment(AppStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let channel: Channel
  let width: CGFloat
  @State private var revealed = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        ChannelAvatar(channel: channel, size: 24, animatesWhenInactive: true)
        Text(channel.name).font(.subheadline.weight(.semibold)).lineLimit(1)
      }.padding(14)
      Divider()
      Text(store.latestMessage(channel.id)?.previewText
        ?? store.bot(for: channel)?.description ?? channel.description)
        .font(.subheadline).lineLimit(12).padding(12)
        .background(NativePalette.assistant, in: RoundedRectangle(cornerRadius: 14))
        .padding(12)
    }
      .foregroundStyle(NativePalette.text)
      .frame(width: width, alignment: .leading)
      .background(NativePalette.background, in: RoundedRectangle(cornerRadius: 12))
      .mask(alignment: .top) {
        GeometryReader { geometry in
          RoundedRectangle(cornerRadius: 12)
            .frame(height: reduceMotion || revealed ? geometry.size.height : 52)
        }
      }
      .scaleEffect(reduceMotion || revealed ? 1 : 0.94, anchor: .topLeading)
      .background {
        PreviewPresentationObserver {
          guard !revealed else { return }
          NativeHaptics.play(.medium, source: "conversation.long-press")
          withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.82)) {
            revealed = true
          }
        }.frame(width: 0, height: 0)
      }
      .onDisappear { revealed = false }
  }
}

/// Previews are measured offscreen. Start their motion when UIKit attaches them to a window.
private struct PreviewPresentationObserver: UIViewRepresentable {
  var presented: () -> Void

  func makeUIView(context: Context) -> PresentationView { PresentationView() }
  func updateUIView(_ view: PresentationView, context: Context) { view.presented = presented }

  final class PresentationView: UIView {
    var presented: (() -> Void)?
    override func didMoveToWindow() {
      super.didMoveToWindow()
      guard window != nil else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, self.window != nil else { return }
        self.presented?()
      }
    }
  }
}

/// The first bot's row arriving after onboarding: it springs up into place, its
/// color glows behind it for a moment, and a light tap marks it. Reduce Motion fades it.
private struct LandingArrival: ViewModifier {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let active: Bool
  let tint: Color
  @State private var arrived = false
  @State private var glowing = false
  func body(content: Content) -> some View {
    let waiting = active && !arrived
    let moving = waiting && !reduceMotion
    content
      .background {
        RoundedRectangle(cornerRadius: 22, style: .continuous)
          .fill(tint.opacity(glowing ? 0.16 : 0))
          .padding(.horizontal, -10)
          .allowsHitTesting(false)
      }
      .scaleEffect(moving ? 0.9 : 1, anchor: .top)
      .offset(y: moving ? 34 : 0)
      .blur(radius: moving ? 8 : 0)
      .opacity(waiting ? 0 : 1)
      .onAppear {
        guard active, !arrived else { return }
        withAnimation(
          (reduceMotion ? Animation.easeOut(duration: 0.3) : .bouncy(duration: 0.6, extraBounce: 0.1))
            .delay(0.3)
        ) { arrived = true }
        guard !reduceMotion else { return }
        withAnimation(.smooth(duration: 0.4).delay(0.45)) { glowing = true }
        Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(560))
          NativeHaptics.play(.light, source: "home.first-bot")
          try? await Task.sleep(for: .milliseconds(340))
          withAnimation(.smooth(duration: 0.55)) { glowing = false }
        }
      }
  }
}

/// Explains why bots are silent when the server has no working model.
struct ModelStatusBannerView: View {
  let banner: ModelStatusBanner
  var action: () -> Void
  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      Image(systemName: "exclamationmark.circle.fill").foregroundStyle(NativePalette.warning)
        .accessibilityHidden(true)
      Text(banner.message).font(.footnote).foregroundStyle(NativePalette.text)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
      Button(banner.action) {
        NativeHaptics.play(.light, source: "home.model-banner")
        action()
      }
      .font(.footnote.weight(.semibold)).foregroundStyle(NativePalette.text)
      .padding(.horizontal, 12).frame(minHeight: 32)
      .background(NativePalette.warning.opacity(0.18), in: Capsule())
      .buttonStyle(.plain)
      .accessibilityIdentifier("model-status-banner-action")
    }
    .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 8)
    .background(NativePalette.warning.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
    .overlay {
      RoundedRectangle(cornerRadius: 14).strokeBorder(NativePalette.warning.opacity(0.2), lineWidth: 0.5)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("model-status-banner")
  }
}

extension AppStore {
  func isUnread(_ channel: Channel) -> Bool {
    (channel.unreadCount ?? 0) > 0
      || sidebar["unreadIds"].array.map(\.string).contains(channel.id)
  }
}

/// Compact width (a folded iPhone Duo, any iPhone in portrait) stacks chats over
/// the list; regular width shows them side by side.
enum HomeLayout: Equatable {
  case stack, split
  init(sizeClass: UserInterfaceSizeClass?) { self = sizeClass == .regular ? .split : .stack }
  /// About a third of the window, as Settings uses on iPhone Duo and iPad.
  static func sidebarWidth(for width: CGFloat) -> CGFloat { min(360, max(280, (width * 0.36).rounded())) }
  /// The fold's band while iPhone Duo is partly folded, when it divides the inner display.
  static func fold(in geometry: GeometryProxy) -> CGRect? {
    guard #available(iOS 27.1, *) else { return nil }
    return geometry.reservedRegions(kind: .division)
      .first { $0.isActive && $0.frame.height > $0.frame.width }?.frame
  }
  /// How far the list can be dragged: never under 240 pt, never over half the window.
  static func sidebarRange(for width: CGFloat) -> ClosedRange<CGFloat> {
    240...max(sidebarWidth(for: width), min(480, (width / 2).rounded()))
  }
}

/// The conversation list's trailing edge, which drags to resize it, as split
/// views' column dividers do. A double tap returns it to its usual width.
private struct SidebarResizeHandle: View {
  static let hitWidth: CGFloat = 20
  var width: CGFloat
  var range: ClosedRange<CGFloat>
  var dragging: Bool
  var onDrag: (CGFloat) -> Void
  var onEnd: (CGFloat) -> Void
  var onSet: (Double) -> Void
  var body: some View {
    Capsule()
      // Shown only while it drags, as the edge itself is the affordance.
      .fill(NativePalette.muted.opacity(dragging ? 0.6 : 0))
      .frame(width: dragging ? 5 : 4, height: 36)
      .frame(width: Self.hitWidth)
      .frame(maxHeight: .infinity)
      .contentShape(Rectangle())
      .highPriorityGesture(
        DragGesture(minimumDistance: 2, coordinateSpace: .global)
          .onChanged { onDrag($0.translation.width) }
          .onEnded { onEnd($0.translation.width) }
      )
      .onTapGesture(count: 2) { onSet(0) }
      .animation(.snappy(duration: 0.15), value: dragging)
      .accessibilityElement()
      .accessibilityLabel("Conversation list width")
      .accessibilityValue("\(Int(width)) points")
      .accessibilityIdentifier("sidebar-resize")
      .accessibilityAdjustableAction { direction in
        let step: CGFloat = direction == .increment ? 40 : -40
        onSet(Double(min(range.upperBound, max(range.lowerBound, width + step))))
      }
  }
}

/// iPhone Duo's outer display gives the status bar its own region down one
/// side, and apps put their controls in that region below it, as Apple's apps
/// and system toolbars do. The region's edge and span come from iOS, so the
/// controls move when the status area grows, as with a Live Activity.
struct SideChrome: Equatable {
  static let rightColumnWidth: CGFloat = 72
  /// Space for the portrait clock and connectivity cluster above the content.
  static let topStatusWidth: CGFloat = 140
  /// Reserve this width inside the page when UIKit provides no right-side region.
  var contentInset: CGFloat = 0
  var edge: HorizontalEdge
  /// The region's width.
  var width: CGFloat
  /// How far from the screen's edge controls center, in line with the status bar.
  var center: CGFloat
  /// Whether the compact chat uses a title-only top bar.
  var holdsAllControls: Bool
  /// Space from the safe area's top and bottom to the region's usable span.
  var controlsTop: CGFloat
  var controlsBottom: CGFloat
  /// Top bars' padding above their controls.
  static let topBarPadding: CGFloat = 6
  /// Room above top bars where iOS places top bars lower than the safe area, as
  /// on iPhone Duo, where they center level with the clock beside it.
  static func topBarClearance(_ regions: BarRegions, insets: EdgeInsets) -> CGFloat {
    max(0, regions.top - insets.top - topBarPadding)
  }
  init?(regions: BarRegions, insets: EdgeInsets, holdsAllControls: Bool) {
    guard let edge = regions.sideEdge, regions.sideWidth > 0 else { return nil }
    self.edge = edge
    width = regions.sideWidth
    center = regions.sideCenter > 0 ? regions.sideCenter : regions.sideWidth / 2
    self.holdsAllControls = holdsAllControls
    controlsTop = max(0, regions.sideTop - insets.top)
    controlsBottom = max(0, regions.sideBottom - insets.bottom)
  }
  init(rightColumnHoldingAllControls holdsAllControls: Bool) {
    edge = .trailing
    width = Self.rightColumnWidth
    center = width / 2
    self.holdsAllControls = holdsAllControls
    controlsTop = Self.topBarPadding
    controlsBottom = 0
    contentInset = width
  }
}

/// Places screen controls in a top bar, or in the side region when there is
/// one. Content keeps the safe area, so it stays clear of that region.
struct SideChromeBar<Top: View, Side: View>: ViewModifier {
  @Environment(\.sideChrome) private var chrome
  @Environment(\.topBarClearance) private var clearance
  /// Without one, the screen draws its own top bar.
  var top: Top?
  var side: Side
  func body(content: Content) -> some View {
    if let top {
      if let chrome {
        // Under the side controls, content still starts level with the clock.
        content.safeAreaPadding(.top, clearance).modifier(SideChromeControls(chrome: chrome, side: side))
      } else {
        content.fadingTopBar { top }
      }
    } else {
      // One structure either way: turning iPhone Duo must not rebuild the open chat, and with
      // it whatever is being filled in there.
      content.modifier(SideChromeControls(chrome: chrome, side: side))
    }
  }
}

private struct SideChromeControls<Side: View>: ViewModifier {
  let chrome: SideChrome?
  let side: Side
  func body(content: Content) -> some View {
    content.overlay(alignment: chrome?.edge == .trailing ? .topTrailing : .topLeading) {
      if let chrome {
        // Centered where iOS centers bar controls, under the status bar's items.
        let shift = chrome.contentInset > 0 ? 0 : chrome.width + chrome.width / 2 - chrome.center
        side.environment(\.nativeRailControl, true)
          .padding(.horizontal, 4).frame(width: max(52, chrome.width))
          .padding(.top, chrome.controlsTop)
          .padding(.bottom, chrome.controlsBottom + 8)
          .frame(maxHeight: .infinity, alignment: .top)
          .offset(x: chrome.edge == .trailing ? shift : -shift)
      }
    }
  }
}

struct ContextualSideControlsKey: PreferenceKey {
  static let defaultValue = false
  static func reduce(value: inout Bool, nextValue: () -> Bool) {
    value = value || nextValue()
  }
}

/// A row the first bot's chat zooms out of, drawn over the list's own color.
private struct ZoomSource: ViewModifier {
  @Environment(\.canvasColor) private var canvas
  @Environment(\.opensConversationsInPlace) private var inPlace
  var id: String
  var namespace: Namespace.ID
  func body(content: Content) -> some View {
    // Beside a chat nothing zooms, and the source's fill would cover the selection.
    if inPlace {
      content
    } else {
      content.matchedTransitionSource(id: id, in: namespace) { source in
        source.background(canvas).clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
      }
    }
  }
}

/// Top padding for a top bar plus any clearance the screen needs above it.
struct TopBarClearance: ViewModifier {
  @Environment(\.topBarClearance) private var clearance
  var base: CGFloat
  init(_ base: CGFloat) { self.base = base }
  func body(content: Content) -> some View { content.padding(.top, base + clearance) }
}

/// The chat's leading header button when the chat shares the window with the
/// conversation list. Without one the chat shows Back.
struct ChatLeadingControl {
  var title: String
  var external = false
  var action: @MainActor () -> Void
}
extension EnvironmentValues {
  @Entry var botVoicePresentation: UUID?
  @Entry var chatLeadingControl: ChatLeadingControl?
  @Entry var leadingChatTitle = false
  @Entry var conversationListVisible = false
  @Entry var topBarTrailingInset: CGFloat = 0
  /// Conversation links select the chat beside the list instead of pushing it.
  @Entry var opensConversationsInPlace = false
  /// The side region holding the status bar, when controls belong there.
  @Entry var sideChrome: SideChrome?
}

/// Pushes a conversation over the list on narrow screens and opens it beside the
/// list on wide ones, marking the open conversation.
private struct ConversationLink<Label: View>: View {
  @Environment(AppStore.self) private var store
  @Environment(\.opensConversationsInPlace) private var inPlace
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let id: String
  var isSidebar = false
  var highlightsSelection = true
  @ViewBuilder var label: Label
  private var selected: Bool { highlightsSelection && store.navigation.last == id }
  var body: some View {
    if inPlace {
      Button {
        guard store.navigation.last != id else { return }
        ChatOpenTrace.mark("tap", id)
        NativeHaptics.play(.light, source: "conversation.select")
        Task { await store.open(id) }
      } label: {
        label.background {
          RoundedRectangle(cornerRadius: isSidebar ? SidebarMetrics.selectionRadius : 18)
            .fill(NativePalette.sidebarSelection)
            .padding(.horizontal, isSidebar
              ? SidebarMetrics.selectionInset - SidebarMetrics.rowLeading : -10)
            .padding(.vertical, isSidebar ? SidebarMetrics.selectionVerticalInset : 0)
            .opacity(selected ? 1 : 0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: selected)
        }
      }.buttonStyle(ConversationSelectionButtonStyle(isSidebar: isSidebar))
        .accessibilityAddTraits(store.navigation.last == id ? .isSelected : [])
    } else {
      NavigationLink(value: id) { label }.buttonStyle(.borderless)
        .simultaneousGesture(TapGesture().onEnded {
          ChatOpenTrace.mark("tap", id)
          NativeHaptics.play(.light, source: "conversation.select")
        })
    }
  }
}

/// Contract the entire row on touch, then spring just past its resting size.
/// Scale is visual only: the layout and other rows stay in place.
private struct ConversationSelectionButtonStyle: ButtonStyle {
  var isSidebar: Bool
  func makeBody(configuration: Configuration) -> some View {
    ConversationSelectionTouch(configuration: configuration, isSidebar: isSidebar)
  }
}

private struct ConversationSelectionTouch: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var configuration: ButtonStyleConfiguration
  var isSidebar: Bool
  @State private var touching = false
  private var pressed: Bool { configuration.isPressed || touching }
  var body: some View {
    configuration.label
      .opacity(pressed ? 0.65 : 1)
      .animation(reduceMotion || !isSidebar ? nil : .easeOut(duration: 0.18), value: pressed)
      .scaleEffect(isSidebar && !reduceMotion && pressed ? SidebarMetrics.pressedScale : 1)
      .animation(
        reduceMotion || !isSidebar ? nil : pressed
          ? .easeOut(duration: 0.04)
          : .spring(response: 0.23, dampingFraction: 0.5),
        value: pressed)
      // Context-menu/swipe recognizers can delay the Button's pressed state.
      // Observe the initial touch without recognizing an action or consuming a
      // scroll; movement cancels the feedback and releasing resets the state.
      .gesture(SidebarTouchObservation(isEnabled: isSidebar) { touching = $0 })
  }
}

struct ChannelRow: View {
  @Environment(AppStore.self) private var store
  let channel: Channel
  var isSidebar = false
  @Environment(\.opensConversationsInPlace) private var inPlace
  @Environment(\.canvasColor) private var canvas
  private var last: Message? { store.latestMessage(channel.id) }
  private var unread: Bool { store.isUnread(channel) }
  var body: some View {
    HStack(spacing: isSidebar ? SidebarMetrics.avatarGap : 16) {
      ChannelAvatar(
        channel: channel, size: isSidebar ? SidebarMetrics.avatarSize : 44,
        artworkScale: isSidebar ? SidebarMetrics.avatarArtworkScale : 1.35,
        animatesWhenInactive: true, showsInboxActivity: true,
        badgeRing: inPlace && store.navigation.last == channel.id
          ? NativePalette.sidebarSelection : canvas)
      VStack(alignment: .leading, spacing: 6) {
        HStack(alignment: .center) {
          Text(channel.name).font(isSidebar ? .system(size: 18, weight: .medium) : .system(size: 17, weight: .medium)).tracking(isSidebar ? 0 : 0.5).foregroundStyle(NativePalette.text)
            .lineLimit(1)
          if channel.showsGroupLabel {
            Text("Group").font(.system(size: 12)).foregroundStyle(NativePalette.muted)
              .padding(.horizontal, 6).padding(.vertical, 1)
              .background(NativePalette.text.opacity(0.07), in: RoundedRectangle(cornerRadius: 4))
              .layoutPriority(1)
          }
          LiveCallMark(channelId: channel.id).layoutPriority(1)
          Spacer(minLength: 8)
          if let date = last?.date {
            Text(InboxPresentation.dateLabel(date)).font(.system(size: 13)).foregroundStyle(NativePalette.chatFaint).fixedSize()
          }
        }
        HStack(spacing: 6) {
          if let last, let symbol = InboxPresentation.previewSymbol(last) {
            if symbol == "checklist" { InboxQuestionGlyph().accessibilityHidden(true) }
            else { Image(systemName: symbol).font(.system(size: 13)).frame(width: 14).accessibilityHidden(true) }
          }
          Text(preview).font(.system(size: 15)).tracking(isSidebar ? 0 : 0.2).lineLimit(1).truncationMode(.tail).frame(
            maxWidth: .infinity, alignment: .leading)
          if unread { Circle().fill(NativePalette.inboxUnread).frame(width: 10, height: 10).accessibilityLabel("Unread") }
        }.foregroundStyle(NativePalette.chatMuted)
      }
    }.frame(minHeight: isSidebar ? SidebarMetrics.rowHeight : 80).contentShape(Rectangle()).accessibilityElement(children: .combine)
  }
  var preview: String {
    if let last { return InboxPresentation.preview(last) }
    return store.bot(for: channel)?.description ?? channel.description
  }
}

private struct InboxQuestionGlyph: View {
  var body: some View {
    Path { path in
      for y: CGFloat in [1, 6, 11] {
        path.move(to: CGPoint(x: 0.5, y: y + 1))
        path.addLine(to: CGPoint(x: 1.7, y: y + 2.2))
        path.addLine(to: CGPoint(x: 4, y: y - 0.5))
        path.move(to: CGPoint(x: 7, y: y + 1))
        path.addLine(to: CGPoint(x: 13, y: y + 1))
      }
    }.stroke(style: StrokeStyle(lineWidth: 1.1, lineCap: .round, lineJoin: .round))
      .frame(width: 14, height: 14)
  }
}

struct CreateConversationView: View {
  @Environment(\.colorScheme) private var scheme
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  var group = false
  var onCreated: (String) -> Void
  @State private var name = ""
  @State private var selected: Set<String> = []
  @State private var color = "#a47952"
  @State private var shape = "classic"
  @State private var saving = false
  @State private var creationFailure: String?
  @State private var requestID = UUID().uuidString
  @State private var groupQuery = ""
  @State private var namingGroup = false
  @FocusState private var groupSearchFocused: Bool
  @FocusState private var groupNameFocused: Bool
  /// The new-bot page's size before a keyboard took part of it.
  @State private var botPage = CGSize.zero
  private let shapes = RobotShape.allCases.map(\.rawValue)
  private let colors = RobotArtwork.shared.colors
  var body: some View {
    VStack(spacing: 0) {
      if group {
        HStack(spacing: 0) {
          SheetHeading(title: "New Group Chat") {
            if namingGroup {
              namingGroup = false
              groupSearchFocused = true
            } else {
              dismiss()
            }
          }
          if !namingGroup {
            Button("Next") {
              namingGroup = true
              groupNameFocused = true
            }
            .font(.body.weight(.semibold)).foregroundStyle(NativePalette.background)
            .padding(.horizontal, 15).frame(height: 44)
            .background(NativePalette.text.opacity(selected.isEmpty ? 0.45 : 1), in: Capsule())
            .disabled(selected.isEmpty).padding(.trailing, 18)
          }
        }
        if namingGroup {
          TextField("Name your group", text: $name).padding(16).background(
            NativePalette.surface, in: RoundedRectangle(cornerRadius: 14)
          ).padding(16).accessibilityIdentifier("new-name").focused($groupNameFocused)
          Text("\(selected.count) bots selected").font(.footnote).foregroundStyle(
            NativePalette.muted)
        } else {
          HStack(spacing: 6) {
            Text("To:").foregroundStyle(NativePalette.faint)
            TextField("Search Bots", text: $groupQuery).focused($groupSearchFocused)
              .submitLabel(.search).textInputAutocapitalization(.never).autocorrectionDisabled()
              .accessibilityIdentifier("group-search")
          }.padding(.horizontal, 14).frame(height: 42).nativeGlass(radius: 22)
            .padding(.horizontal, 18).padding(.bottom, 16)
        }
        ScrollView {
          LazyVStack(spacing: 0) {
            ForEach(
              store.bots.filter { bot in
                namingGroup
                  ? selected.contains(bot.id)
                  : groupQuery.isEmpty || bot.name.localizedCaseInsensitiveContains(groupQuery)
              }
            ) { bot in
              Button {
                if selected.contains(bot.id) {
                  NativeHaptics.play(.selection, source: "group.member")
                  selected.remove(bot.id)
                } else if selected.count < 6 {
                  NativeHaptics.play(.selection, source: "group.member")
                  selected.insert(bot.id)
                }
              } label: {
                HStack(spacing: 14) {
                  BotGlyph(color: Color(hex: bot.color), kind: bot.icon, size: 34, mode: .idle)
                  Text(bot.name).font(.body).foregroundStyle(NativePalette.text)
                  Spacer()
                  if selected.contains(bot.id) { Image(systemName: "checkmark.circle.fill") }
                }.frame(minHeight: 54).contentShape(Rectangle())
              }.buttonStyle(.plain).accessibilityLabel(bot.name)
                .accessibilityAddTraits(selected.contains(bot.id) ? .isSelected : [])
            }
          }.padding(.horizontal, 22).padding(.top, namingGroup ? 12 : 16)
        }.scrollDismissesKeyboard(.interactively)
          .overlay {
            if !namingGroup && !groupQuery.isEmpty
              && !store.bots.contains(where: {
                $0.name.localizedCaseInsensitiveContains(groupQuery)
              })
            {
              ContentUnavailableView.search(text: groupQuery)
            }
          }
      } else {
        SheetHeading(title: "Create New Bot") { dismiss() }
        GeometryReader { geo in
          let height = botPage.width == geo.size.width ? max(botPage.height, geo.size.height) : geo.size.height
          // On a short page, such as iPhone Duo's inner display, the preview gives up its room
          // so every shape and color is in view.
          let short = height < 610
          let preview = short ? min(156, max(72, height - 370)) : 156
          ScrollView {
            VStack(spacing: 0) {
              Spacer(minLength: 0).frame(height: short ? 10 : max(24, height * 0.10 - 4))
              BotGlyph(
                color: Color(hex: color), kind: shape, size: preview, mode: .idle
              )
              .offset(y: 3).accessibilityLabel(
                "Bot avatar")
              Spacer(minLength: 0).frame(height: short ? 18 : max(30, height * 0.12))
              TextField("Name your Bot", text: $name).font(.system(size: 20, weight: .medium))
                .multilineTextAlignment(.center)
                .padding(.vertical, 14).background(
                  NativePalette.surface, in: RoundedRectangle(cornerRadius: 14)
                )
                .accessibilityIdentifier("new-name")
              LazyVGrid(
                columns: Array(repeating: GridItem(.fixed(44), spacing: 16), count: 4), spacing: 14
              ) {
                ForEach(shapes, id: \.self) { value in
                  Button {
                    if shape != value { NativeHaptics.play(.selection, source: "bot.shape") }
                    shape = value
                  } label: {
                    BotGlyph(color: Color(hex: color), kind: value, size: 38, mode: .idle).padding(
                      3
                    )
                    .overlay(
                      Circle().stroke(
                        shape == value ? NativePalette.muted.opacity(0.6) : .clear, lineWidth: 2)
                    )
                    .contentShape(Rectangle())
                  }.buttonStyle(.plain).accessibilityLabel(value).accessibilityAddTraits(
                    shape == value ? .isSelected : [])
                }
              }.padding(.top, short ? 20 : 38)
              VStack(spacing: 13) {
                colorRow(Array(colors.prefix(6)))
                colorRow(Array(colors.suffix(5)))
              }.padding(.top, short ? 20 : 30).padding(.bottom, short ? 8 : 24)
            }.frame(maxWidth: .infinity)
          }.scrollDismissesKeyboard(.interactively)
            .onChange(of: geo.size, initial: true) { _, size in
              if size.width != botPage.width || size.height > botPage.height { botPage = size }
            }
        }.padding(.horizontal, 16)
      }
      if !group || namingGroup {
        Button(saving ? "Creating…" : "Create") { Task { await save() } }
          .buttonStyle(PrimaryActionStyle()).disabled(
            saving || store.syncingState || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || (group && (selected.isEmpty || selected.count > 6 || name.count > 80))
          )
          .accessibilityIdentifier("create-confirm").padding(.horizontal, 28).padding(.bottom, -4)
          .padding(.top, 12)
      }
    }.disabled(saving).interactiveDismissDisabled(saving).nativeCanvas()
      .background { TopFailureBanner(message: creationFailure).frame(width: 0, height: 0) }
      .onChange(of: name) { _, _ in creationFailure = nil }
      .onAppear { if group { groupSearchFocused = true } }
  }
  func colorRow(_ values: [String]) -> some View {
    HStack(spacing: 31) {
      ForEach(values, id: \.self) { value in
        Button {
          if color != value { NativeHaptics.play(.selection, source: "bot.color") }
          color = value
        } label: {
          Circle().fill(Color(hex: value)).frame(width: 25, height: 25)
            // Black would vanish into a dark sheet.
            .overlay { Circle().strokeBorder(Color.white.opacity(scheme == .dark ? 0.22 : 0), lineWidth: 1) }
            .padding(3)
            .overlay(
              Circle().stroke(
                color == value ? NativePalette.muted.opacity(0.6) : .clear, lineWidth: 2))
        }.buttonStyle(.plain).accessibilityLabel("Color " + value)
      }
    }
  }
  func save() async {
    guard !saving, !store.syncingState else { return }
    saving = true
    creationFailure = nil
    defer { saving = false }
    let body: JSON =
      group
      ? .object([
        "clientId": .string(requestID),
        "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
        "description": .string(""),
        "botIds": .array(selected.sorted().map(JSON.string)),
        "timeZone": .string(TimeZone.current.identifier),
      ])
      : .object([
        "clientRequestId": .string(requestID),
        "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
        "description": .string(""),
        "color": .string(color), "icon": .string(shape),
      ])
    do {
      let result = try await store.request(
        group ? "/api/v0/channels" : "/api/v0/bots", method: "POST", body: body)
      await store.refresh(quiet: true)
      NativeHaptics.play(.success, source: "conversation.create")
      let id = group ? result["id"].string : result["dmChannelId"].string
      if !id.isEmpty { onCreated(id) }
    } catch {
      guard !UserFacingError.isCancelled(error) else { return }
      creationFailure = group
        ? "Could not create the group. Please try again."
        : "Could not create the Bot. Please try again."
      NativeHaptics.failure(error, source: "conversation.create")
    }
  }
}

struct SearchView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  var onSelect: (String, String?, String?) -> Void
  @State private var query = ""
  @State private var category = "all"
  @State private var results: [SearchResult] = []
  @State private var resultsKey = ""
  @State private var loading = false
  @State private var failure: String?
  @State private var retryID = 0
  @State private var submittedSearch: String?
  // Scoped to this sheet, so results cannot leak across servers or accounts.
  @State private var cachedResults: [String: [SearchResult]] = [:]
  @FocusState private var focused: Bool
  private var searchQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var searchKey: String { category + "\n" + searchQuery }
  var body: some View {
    ScrollView {
      LazyVStack(spacing: 0) {
        if loading { LoadingOrb(label: "Searching").padding() }
        if let failure {
          if failure == "Search unavailable" {
            VStack(spacing: 18) {
              Image(systemName: "magnifyingglass").font(.system(size: 32, weight: .regular))
              Text(failure).font(.title2.weight(.semibold))
                .accessibilityIdentifier("search-error")
              Text("Try again in a moment.").foregroundStyle(NativePalette.muted)
              Button("Try Again") { retryID += 1 }
                .accessibilityIdentifier("search-retry")
            }.frame(maxWidth: .infinity).padding(.vertical, 56)
          } else {
            InlineFailure(message: failure) { retryID += 1 }.padding()
          }
        }
        if searchQuery.isEmpty {
          ForEach(store.channels.filter { $0.kind != "agent_dm" }) { channel in
            Button {
              focused = false
              onSelect(channel.id, nil, nil)
            } label: {
              searchRow(
                channel: channel, title: channel.name,
                subtitle: store.bot(for: channel)?.description
                  ?? (channel.description.isEmpty && channel.isGroup ? "Group Chat" : channel.description),
                kind: channel.isGroup ? "Group Chat" : "Bot")
            }.buttonStyle(.plain)
          }
        }
        ForEach(resultsKey == searchKey ? results : []) { result in
          Button {
            if result.kind == "link", let raw = result.url, let url = URL(string: raw),
              InAppBrowser.open(url)
            {
              return
            }
            if let channel = result.channelId
              ?? store.bots.first(where: { $0.id == result.botId })?.dmChannelId
            {
              focused = false
              let routine =
                result.kind == "routine"
                ? (result.id.hasPrefix("routine:") ? String(result.id.dropFirst(8)) : result.id)
                : nil
              onSelect(channel, routine == nil ? result.messageId : nil, routine)
            } else {
              failure = "This result is no longer available. Search again to refresh the results."
            }
          } label: {
            searchRow(
              channel: store.channel(result.channelId ?? ""),
              // A message's first words, without its Markdown.
              title: result.kind == "message" ? MessagePreview.text(result.title) : result.title,
              subtitle: result.subtitle, kind: result.kind.capitalized)
          }.buttonStyle(.plain)
        }
        if !loading, !searchQuery.isEmpty, results.isEmpty, failure == nil {
          ContentUnavailableView.search(text: searchQuery)
        }
      }.padding(.horizontal, 20).padding(.top, 18)
    }.scrollDismissesKeyboard(.interactively)
      .scrollClipDisabled()
      .floatingBar(edge: .top) { header }
      .nativeCanvas()
      .task { focused = true }
      .task(id: searchKey + "\n" + String(retryID)) {
        let key = searchKey
        let text = searchQuery
        let selectedCategory = category
        let submitted = submittedSearch == key
        submittedSearch = nil
        results = cachedResults[key] ?? []
        resultsKey = key
        failure = nil
        guard !searchQuery.isEmpty, store.api != nil else {
          loading = false
          return
        }
        loading = cachedResults[key] == nil
        do {
          // Coalesce keystrokes, but a submitted query runs immediately. Cached
          // results appear at once when editing back to a previous query.
          if !submitted { try await Task.sleep(for: .milliseconds(120)) }
          let response = try await store.fetch(
            "/api/v0/search", as: SearchResponse.self, query: ["q": text, "category": selectedCategory])
          try Task.checkCancellation()
          guard key == searchKey else { return }
          if cachedResults.count >= 20 { cachedResults.removeAll() }
          cachedResults[key] = response.results
          results = response.results
          loading = false
        } catch {
          if !Task.isCancelled, key == searchKey {
            failure = "Search unavailable"
            loading = false
          }
        }
      }
  }
  private var header: some View {
    HStack(spacing: 8) {
      ChromeButton(title: "Close", symbol: "xmark") { dismiss() }.accessibilityIdentifier(
        "sheet-close")
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(NativePalette.faint).font(
          .system(size: 17))
        TextField("Search", text: $query).font(.system(size: 17)).textInputAutocapitalization(
          .never
        ).autocorrectionDisabled().focused($focused).submitLabel(
          .search
        ).tint(NativePalette.chatInsertion).accessibilityIdentifier("search-input")
          .onSubmit { submittedSearch = searchKey; retryID += 1 }
        if !query.isEmpty {
          Button("Clear", systemImage: "xmark.circle.fill") { query = "" }.labelStyle(.iconOnly)
            .foregroundStyle(NativePalette.muted)
        }
      }.padding(.horizontal, 14).frame(height: 44).nativeGlass()
      Menu {
        Picker("Search in", selection: $category.hapticSelection("search.category")) {
          ForEach(
            ["all", "messages", "bots", "channels", "files", "links", "routines"], id: \.self
          ) { Text($0.capitalized).tag($0) }
        }
      } label: {
        Image(systemName: "line.3.horizontal.decrease").font(.system(size: 20)).frame(
          width: 44, height: 44
        ).nativeGlass()
      }
    }.padding(.horizontal, 18).padding(.top, 18).padding(.bottom, 14)
  }
  func searchRow(channel: Channel?, title: String, subtitle: String, kind: String) -> some View {
    HStack(spacing: 14) {
      if let channel { ChannelAvatar(channel: channel, size: 48) }
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text(title).font(.system(size: 17, weight: .medium)).lineLimit(1)
          Spacer()
          Text(kind).font(.system(size: 13)).foregroundStyle(NativePalette.faint)
        }
        if !subtitle.isEmpty {
          Text(subtitle).font(.system(size: 15)).foregroundStyle(NativePalette.muted).lineLimit(1)
        }
      }
    }.frame(minHeight: 80).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      .accessibilityElement(children: .combine)
  }
}

/// Track the finger directly, then settle using release velocity. One shared
/// selection closes the previous row when another conversation is swiped.
private struct ConversationSwipeRow<Content: View>: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.canvasColor) private var canvas
  let id: String
  @Binding var openRow: String?
  let unread: Bool
  let pinned: Bool
  let toggleUnread: () -> Void
  let pin: () -> Void
  @ViewBuilder let content: () -> Content
  @State private var offset: CGFloat = 0
  @State private var dragging = false
  @State private var swipe = InboxSwipeGesture()
  @State private var tension = InboxSwipeTensionFeedback()
  @State private var width: CGFloat = 320
  private var motion: Animation? { reduceMotion ? nil : .interactiveSpring(response: 0.34, dampingFraction: 0.86) }
  private var unreadTitle: String { unread ? "Mark read" : "Mark unread" }
  var body: some View {
    ZStack {
      HStack {
        if offset > 0 {
          actionButton(unreadTitle, unread ? "checkmark.circle.fill" : "bubble.fill",
            NativePalette.link, leading: true, action: toggleUnread)
        }
        Spacer(minLength: 0)
        if offset < 0 {
          actionButton(pinned ? "Unpin" : "Pin", pinned ? "pin.slash" : "pin",
            .orange, leading: false, action: pin)
        }
      }.padding(.horizontal, 8)
      content()
        .background(canvas)
        .overlay {
          if offset != 0 && !dragging {
            Color.clear.contentShape(Rectangle()).onTapGesture { close() }
          }
        }
        .offset(x: offset)
        .gesture(MessageReplyGesture(allowsLeftward: true,
          onChanged: { translation in
            if !dragging {
              swipe.begin(at: Double(offset), width: Double(width))
              dragging = true
              openRow = id
              tension.begin(at: Double(offset), leadingTarget: swipe.activationDistance,
                trailingTarget: swipe.activationDistance)
              NativeHaptics.prepareSwipe()
            }
            updateDrag(translation.width)
          }, onEnded: { translation, velocity, cancelled in
            guard dragging else { return }
            if !cancelled { updateDrag(translation.width) }
            dragging = false
            let result = swipe.release(velocity: Double(velocity), cancelled: cancelled)
            tension.reset()
            switch result {
            case .commit(let side):
              perform(side == .unread ? toggleUnread : pin, alreadySignalled: true)
            case .settle(let target):
              withAnimation(motion) { offset = CGFloat(target) }
              if target == 0 { openRow = nil }
            }
            swipe.reset()
          }))
    }
    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    // The selection card reaches a little past the row on both sides; clip wide enough to
    // keep its round corners.
    .padding(.horizontal, 10).clipped().padding(.horizontal, -10)
    .onChange(of: openRow) { _, value in if value != id { close() } }
    .onDisappear { offset = 0; dragging = false; swipe.reset(); tension.reset() }
    .accessibilityAction(named: unreadTitle) { perform(toggleUnread) }
    .accessibilityAction(named: pinned ? "Unpin" : "Pin") { perform(pin) }
  }
  private func updateDrag(_ translation: CGFloat) {
    let proposed = swipe.origin + Double(translation)
    let newlyArmed = swipe.move(to: proposed)
    let now = ProcessInfo.processInfo.systemUptime
    let strength = tension.move(proposed, at: now)
    if newlyArmed {
      // Preview activation now, not after the finger is lifted. Retreat cancels.
      NativeHaptics.play(.rigid, source: "conversation.swipe-arm")
      tension.quiet(at: now)
    } else if let strength {
      NativeHaptics.play(.soft, intensity: strength, source: "conversation.swipe-tension")
    }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { offset = CGFloat(swipe.offset) }
  }
  private func close() {
    dragging = false
    swipe.reset()
    tension.reset()
    withAnimation(motion) { offset = 0 }
    if openRow == id { openRow = nil }
  }
  private func perform(_ action: () -> Void, alreadySignalled: Bool = false) {
    close()
    if !alreadySignalled { NativeHaptics.play(.rigid, source: "conversation.swipe-action") }
    action()
  }
  private func actionButton(_ title: String, _ icon: String, _ color: Color,
    leading: Bool, action: @escaping () -> Void) -> some View {
    let distance = leading ? offset : -offset
    return Button { perform(action) } label: {
      Image(systemName: icon).font(.system(size: 18, weight: .medium)).foregroundStyle(.white)
        .scaleEffect(swipe.armed == (leading ? .unread : .pin) ? 1.15 : 1)
        .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.65), value: swipe.armed)
        .frame(width: min(max(44, width - 16), max(44, distance - 16)), height: 44)
        .background(color, in: Capsule()).contentShape(Capsule())
    }.buttonStyle(.plain)
      .scaleEffect(min(1, max(0.01, distance / 52)), anchor: leading ? .leading : .trailing)
      .opacity(distance > 0 ? 1 : 0).allowsHitTesting(distance > 0)
      .accessibilityHidden(distance <= 0).accessibilityLabel(title)
      .accessibilityIdentifier("conversation-swipe-" + title.lowercased().replacingOccurrences(of: " ", with: "-"))
  }
}

/// The hidden list's progress over the chat, kept out of the home view's own
/// state so a drag redraws only the list that follows the finger.
@MainActor @Observable final class ListReveal {
  var width: CGFloat?
  /// Counts drag updates, so a settle that a new drag interrupts leaves it alone.
  @ObservationIgnored private(set) var drags = 0
  func drag(to width: CGFloat) {
    drags += 1
    self.width = width
  }
  func clear() {
    drags += 1
    if width != nil { width = nil }
  }
}

private struct ListRevealOverlay<List: View>: View {
  let reveal: ListReveal
  let listWidth: CGFloat
  /// Whether the chat still fills the screen under the list.
  let dims: Bool
  @ViewBuilder var list: List
  var body: some View {
    if let width = reveal.width {
      ZStack(alignment: .leading) {
        Color.black.opacity(dims ? 0.3 * width / max(1, listWidth) : 0).ignoresSafeArea()
        list
          .compositingGroup()
          .shadow(color: .black.opacity(dims ? 0.28 : 0), radius: 16, x: 6)
          .offset(x: width - listWidth)
      }
      .allowsHitTesting(false).accessibilityHidden(true)
    }
  }
}

extension EnvironmentValues {
  /// Off for the copy of the list an edge swipe pulls in, which is not the list
  /// whose visible rows count.
  @Entry var tracksListViewport = true
  /// The part of the screen between the list's bars. A row under one of them isn't in view.
  @Entry var listReadableArea: ClosedRange<CGFloat> = 0...CGFloat.greatestFiniteMagnitude
}

private struct ListViewportTracking: ViewModifier {
  let id: String
  /// The rows in view, each with the view showing it. A fold can add a chat's new row before
  /// its old one has gone, and the old one must not take the new one out.
  @Binding var visible: [String: UUID]
  @State private var row = Row()
  @Environment(\.tracksListViewport) private var tracks
  @Environment(\.listReadableArea) private var readable
  func body(content: Content) -> some View {
    content.onGeometryChange(for: Bool.self) { [readable] proxy in
      readable.contains(proxy.frame(in: .global).midY)
    } action: { isVisible in
      row.inView = isVisible
      report(isVisible)
    }
    // Coming back from a chat, the row is where it was, which is no change to report.
    .onAppear { if row.inView { report(true) } }
    .onDisappear { report(false) }
  }
  private func report(_ inView: Bool) {
    guard tracks else { return }
    if inView { visible[id] = row.view } else if visible[id] == row.view { visible[id] = nil }
  }
  private final class Row {
    let view = UUID()
    var inView = false
  }
}

/// A drag in from the screen's leading edge, reported as it moves. It stands
/// aside for a pushed page's own back swipe and for anything presented on top.
private struct LeadingEdgeSwipe: UIViewRepresentable {
  /// The distance dragged in from the edge.
  let onChange: (CGFloat) -> Void
  /// The final distance and the speed toward the content.
  let onEnd: (CGFloat, CGFloat) -> Void
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeUIView(context: Context) -> Anchor {
    let view = Anchor()
    view.isUserInteractionEnabled = false
    view.coordinator = context.coordinator
    return view
  }
  func updateUIView(_ view: Anchor, context: Context) {
    context.coordinator.onChange = onChange
    context.coordinator.onEnd = onEnd
  }
  static func dismantleUIView(_ view: Anchor, coordinator: Coordinator) { coordinator.attach(to: nil) }
  final class Anchor: UIView {
    weak var coordinator: Coordinator?
    override func didMoveToWindow() {
      super.didMoveToWindow()
      coordinator?.attach(to: window)
    }
  }
  @MainActor final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    /// The same strip a pushed page gives its back swipe.
    static let edgeWidth: CGFloat = 32
    var onChange: (CGFloat) -> Void = { _ in }
    var onEnd: (CGFloat, CGFloat) -> Void = { _, _ in }
    private var recognizer: UIPanGestureRecognizer?
    func attach(to window: UIWindow?) {
      guard recognizer?.view !== window else { return }
      if let recognizer {
        // Removed mid-drag, it reports no end of its own.
        if recognizer.state == .began || recognizer.state == .changed { onEnd(0, 0) }
        recognizer.view?.removeGestureRecognizer(recognizer)
      }
      recognizer = nil
      guard let window else { return }
      let pan = UIPanGestureRecognizer(target: self, action: #selector(dragged))
      pan.maximumNumberOfTouches = 1
      pan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
      pan.delegate = self
      window.addGestureRecognizer(pan)
      recognizer = pan
    }
    private func inward(_ x: CGFloat, in view: UIView) -> CGFloat {
      view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? -x : x
    }
    @objc private func dragged(_ pan: UIPanGestureRecognizer) {
      guard let window = pan.view else { return }
      let distance = inward(pan.translation(in: window).x, in: window)
      switch pan.state {
      case .began, .changed: onChange(distance)
      case .ended: onEnd(distance, inward(pan.velocity(in: window).x, in: window))
      case .cancelled, .failed: onEnd(0, 0)
      default: break
      }
    }
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
      guard let window = gestureRecognizer.view as? UIWindow,
        let root = window.rootViewController, root.presentedViewController == nil,
        // A pushed page keeps the edge for going back, wherever the touch lands.
        !Self.hasPushedPage(root)
      else { return false }
      // Only where the window's edge is the screen's, not in a floating window.
      let frame = window.convert(window.bounds, to: window.screen.coordinateSpace)
      let rightToLeft = window.effectiveUserInterfaceLayoutDirection == .rightToLeft
      guard abs(rightToLeft ? frame.maxX - window.screen.bounds.maxX : frame.minX) <= 1 else { return false }
      let x = touch.location(in: window).x
      let distance = rightToLeft ? window.bounds.maxX - x : x
      return distance >= 0 && distance <= Self.edgeWidth
    }
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      guard let pan = gestureRecognizer as? UIPanGestureRecognizer, let window = pan.view else { return false }
      let velocity = pan.velocity(in: window)
      return inward(velocity.x, in: window) > abs(velocity.y)
    }
    private static func hasPushedPage(_ controller: UIViewController) -> Bool {
      if let navigation = controller as? UINavigationController, navigation.viewControllers.count > 1 { return true }
      return controller.children.contains(where: hasPushedPage)
    }
    /// Replies, timestamps and scrolling in the edge strip wait for this drag to fail.
    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool { otherGestureRecognizer is UIPanGestureRecognizer }
  }
}
