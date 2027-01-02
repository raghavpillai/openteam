import { watchLocationWhileFocused } from "./lib/location";
import { startNotificationPresence } from "./lib/notification-presence";
import { isShortcut } from "./hooks/use-shortcut-bindings";
import { startTimeZoneReporting } from "./lib/time-zone";
import { authHeaders } from "./client/auth";
import { API_BASE } from "./client/http";
import type { PromptDraft } from "./components/ai-elements/prompt-input";
import { BotAvatarActivityProvider } from "./components/openteam/bot-avatar-activity";
import type {
  BotView,
  ChannelMessageView,
  ChannelView,
  CreateBotInput,
  SearchResultView,
  UpdateBotInput,
} from "@openteam/contracts";
import { createReadReceiptController } from "@openteam/product-core/read-receipts";
import type { DesktopNotificationTarget } from "@openteam/contracts/notification-content";
import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./client/openteam-api";
import { preloadMarkdownRenderers, preloadMessageRenderers } from "./components/ai-elements/message";
import { ChatPane } from "./components/openteam/chat-pane";
import { DesktopHeader } from "./components/openteam/desktop-header";
import { LiveCallBar } from "./components/openteam/live-call";
import { LiveCallPillLink } from "./hooks/use-live-call-pill";
import { useLiveCallAvailable } from "./lib/live/live-call";
import type { SearchAction } from "./components/openteam/search-dialog";
import type { PluginDialogTarget } from "./components/openteam/plugin-settings";
import { Sidebar } from "./components/openteam/sidebar";
import { FirstRunShell } from "./components/openteam/first-run-shell";
import { WorkspaceSkeleton } from "./components/openteam/workspace-skeleton";
import {
  clearLandingRow,
  LANDING_HOLD_MS,
  landingStep,
  markLandingRow,
} from "./components/openteam/landing";
import { ModelStatusBanner } from "./components/openteam/model-status-banner";
import { VersionMismatchBanner } from "./components/openteam/version-mismatch-banner";
import { Button } from "./components/ui/button";
import { LoadingOrb } from "./components/ui/loading-orb";
import { TooltipProvider } from "./components/ui/tooltip";
import { AttachmentStageChannel } from "./hooks/attachment-stage-channel";
import { AttachmentComposerProvider } from "./components/openteam/attachment-composer";
import { type InspectorMode, useBotRowActions } from "./hooks/use-bot-row-actions";
import { useChannelSelection } from "./hooks/use-channel-selection";
import { usePluginUpdates } from "./hooks/use-plugin-updates";
import { useRecentChannels } from "./hooks/use-recent-channels";
import { useSidebarPreferences } from "./hooks/use-sidebar-preferences";
import {
  type A2AExchangeState,
  closeA2AExchange,
  deriveA2AExchange,
  finishA2AExchangeAnimation,
  startA2AExchange,
} from "./lib/a2a-exchange";
import {
  OPENTEAM_DEEP_LINK_EVENT,
  parseOpenTeamDeepLink,
  type SettingsAnchor,
} from "./lib/app-deep-links";
import { activeAsyncTaskChannelIds, activeAsyncTasksForBot } from "./lib/async-tasks";
import { cn } from "./lib/cn";
import { requestDesktopUpdateRestart } from "./lib/desktop-update";
import {
  CHAT_SETTINGS_KEYWORDS,
  PLUGINS_PALETTE_KEYWORDS,
  SETTINGS_PALETTE_SECTIONS,
  THEME_PALETTE_COMMANDS,
  UPDATE_PALETTE_KEYWORDS,
  updatePalettePresentation,
} from "./lib/command-palette";
import {
  COMPUTER_HANDOFF_OPEN_EVENT,
  type ComputerHandoffOpenDetail,
} from "./lib/computer-handoff";
import { deriveUnreadChannelIds, resolveNotificationMessage, syncDesktopNotificationSnapshot } from "./lib/notifications";
import {
  COMPACT_SIDEBAR_WIDTH,
  canShowInspector,
  MIN_INSPECTOR_WIDTH,
  maxInspectorWidthForLayout,
  maxSidebarWidthForLayout,
  resizeInspector,
  shouldForceCompactSidebar,
} from "./lib/panel-resize";
import { measureUntilNextPaint, recordPerformance } from "./lib/performance";
import { requestErrorMessage, withDeadline } from "./lib/request-errors";
import { enableScreenForSession } from "./lib/screen-session";
import { useSnapshotIndex } from "./lib/snapshot-index";
import { SidebarBotOrderContext } from "./lib/sidebar-bot-order";
import { sidebarChannelOrder } from "./lib/sidebar-rows";
import { readThemePreference, setThemePreference, THEME_CHANGE_EVENT } from "./lib/theme";
import { useOpenTeam } from "./state/use-openteam";
import { MessagesGrantsPrompt } from "./components/openteam/settings/messages-permissions-dialog";

const Onboarding = lazy(() =>
  import("./components/openteam/onboarding").then((module) => ({ default: module.Onboarding }))
);
const A2AExchangeSheet = lazy(() =>
  import("./components/openteam/a2a-exchange-sheet").then((module) => ({
    default: module.A2AExchangeSheet,
  }))
);
const AsyncTasksPanel = lazy(() =>
  import("./components/openteam/async-tasks-panel").then((module) => ({
    default: module.AsyncTasksPanel,
  }))
);
const DesktopDialogs = lazy(() =>
  import("./components/openteam/desktop-dialogs").then((module) => ({
    default: module.DesktopDialogs,
  }))
);
const Inspector = lazy(() =>
  import("./components/openteam/inspector").then((module) => ({ default: module.Inspector }))
);
const RoutineDialog = lazy(() =>
  import("./components/openteam/routine-panel").then((module) => ({ default: module.RoutineDialog }))
);
const NewBotDialog = lazy(() =>
  import("./components/openteam/new-bot-dialog").then((module) => ({
    default: module.NewBotDialog,
  }))
);
const PluginDialog = lazy(() =>
  import("./components/openteam/plugin-settings").then((module) => ({
    default: module.PluginDialog,
  }))
);
const EMPTY_MESSAGES: ChannelMessageView[] = [];
const loadSearchDialog = () => import("./components/openteam/search-dialog");
const preloadSearchDialog = () => void loadSearchDialog();
const SearchDialog = lazy(() =>
  loadSearchDialog().then((module) => ({
    default: module.SearchDialog,
  }))
);
const AboutPanel = lazy(() => import("./components/openteam/settings/about"));
const SettingsPanel = lazy(async () => {
  const [module] = await Promise.all([
    import("./components/openteam/settings/panel"),
    import("./components/openteam/settings/general"),
  ]);
  return {
    default: module.SettingsPanel,
  };
});

const INSPECTOR_WIDTH_KEY = "openteam:inspector-width";
const DEFAULT_INSPECTOR_WIDTH = 320;
const DEFAULT_SIDEBAR_WIDTH = 280;
const clampInspectorWidth = (width: number, windowWidth: number, sidebarWidth: number) =>
  Math.min(
    maxInspectorWidthForLayout(windowWidth, sidebarWidth),
    Math.max(MIN_INSPECTOR_WIDTH, width)
  );
const readInspectorWidth = () => {
  const stored = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
  return Math.max(
    MIN_INSPECTOR_WIDTH,
    Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_INSPECTOR_WIDTH
  );
};

export default function App() {
  const {
    snapshot,
    detachedMessageIds,
    capabilities,
    error,
    liveConnected,
    refresh,
    mutate,
    clearSearchContext,
    ensureMessageLoaded,
    ensureNotificationLoaded,
    reactToMessage,
    historyByChannel,
    jumpToLatest,
    loadChannel,
    loadOlder,
    loadNewer,
    setHistoryViewportAtBottom,
    setHistoryViewport,
    threadContextMessageIdsByChannel,
    searchContextMessageIdsByChannel,
  } = useOpenTeam();
  const index = useSnapshotIndex(snapshot);
  // Previews and unread state include each channel's newest message from
  // bootstrap. Transcripts wait until a history read places it in order.
  const { transcriptMessagesByChannel, transcriptBehindChannelIds } = useMemo(() => {
    const behind = new Set<string>();
    if (detachedMessageIds.size === 0) {
      return {
        transcriptMessagesByChannel: index.messagesByChannel,
        transcriptBehindChannelIds: behind,
      };
    }
    const next = new Map(index.messagesByChannel);
    for (const [channelId, messages] of index.messagesByChannel) {
      if (messages.some((message) => detachedMessageIds.has(message.id))) {
        behind.add(channelId);
        next.set(
          channelId,
          messages.filter((message) => !detachedMessageIds.has(message.id))
        );
      }
    }
    return { transcriptMessagesByChannel: next, transcriptBehindChannelIds: behind };
  }, [detachedMessageIds, index.messagesByChannel]);
  const { selectedId, setSelectedId } = useChannelSelection(snapshot, index.channelById);
  const [searchOpen, setSearchOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const onboardingKey = `openteam:onboarding-finished:${API_BASE}`;
  const [onboardingFinished, setOnboardingFinished] = useState(
    () => localStorage.getItem(onboardingKey) === "1"
  );
  const finishOnboarding = useCallback(() => {
    localStorage.setItem(onboardingKey, "1");
    setOnboardingFinished(true);
  }, [onboardingKey]);
  // Setup is decided on arrival: a new server, or one with no model yet, gets a short guided
  // setup that stays open until it's finished. Losing the model later is flagged by the model
  // status toast instead of sending someone back to setup.
  const needsSetup = snapshot
    ? snapshot.bots.length === 0 || snapshot.runtime.inference === "missing"
    : null;
  const [setupOpen, setSetupOpen] = useState(false);
  const showSetup = !onboardingFinished && (setupOpen || needsSetup === true);
  useEffect(() => {
    if (showSetup) setSetupOpen(true);
    else if (needsSetup === false && !onboardingFinished) finishOnboarding();
  }, [finishOnboarding, needsSetup, onboardingFinished, showSetup]);
  // The first bot's landing: setup hands over to the main page with the bot arriving in the
  // sidebar, which holds for a moment before its chat opens (see landing.ts).
  const [landing, setLanding] = useState<{ channelId: string; name: string } | null>(null);
  const channelByIdRef = useRef(index.channelById);
  channelByIdRef.current = index.channelById;
  const [themePreference, setThemePreferenceState] = useState(readThemePreference);
  const [paletteUpdateStatus, setPaletteUpdateStatus] = useState<OpenTeamUpdateStatus | null>(null);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<{
    anchor: SettingsAnchor;
    nonce: number;
  } | null>(null);
  const [notificationOpening, setNotificationOpening] = useState<{
    target: DesktopNotificationTarget;
    error?: string;
  } | null>(null);
  const [pluginTarget, setPluginTarget] = useState<PluginDialogTarget | null>(null);
  const [asyncTasksBotId, setAsyncTasksBotId] = useState<string | null>(null);
  const [searchMessageTarget, setSearchMessageTarget] = useState<{
    channelId: string;
    messageId: string;
    nonce: number;
    readThroughSequence?: string;
  } | null>(null);
  const [routineOpenTarget, setRoutineOpenTarget] = useState<{
    channelId: string;
    routineId: string;
    trigger: HTMLElement;
  } | null>(null);
  const returnToWebhookRoutine = useRef<NonNullable<typeof routineOpenTarget> | null>(null);
  const [routineSectionTarget, setRoutineSectionTarget] = useState<{ channelId: string; nonce: number } | null>(null);
  useEffect(() => {
    setRoutineOpenTarget((current) => current?.channelId === selectedId ? current : null);
    setRoutineSectionTarget((current) => current?.channelId === selectedId ? current : null);
  }, [selectedId]);
  const [transferredDraft, setTransferredDraft] = useState<{
    channelId: string | null;
    draft: PromptDraft;
  } | null>(null);
  const consumeTransferredDraft = useCallback(() => setTransferredDraft(null), []);
  const [newBotPicker, setNewBotPicker] = useState(false);
  const [newChatDraft, setNewChatDraft] = useState(0);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<ChannelView | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sidebarLayout, setSidebarLayout] = useState({
    compact: false,
    width: DEFAULT_SIDEBAR_WIDTH,
  });
  const [inspectorWidth, setInspectorWidth] = useState(readInspectorWidth);
  const [inspectorResizing, setInspectorResizing] = useState(false);
  const inspectorResizeSessionRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    width: number;
    shouldClose: boolean;
    cursor: string;
    userSelect: string;
  } | null>(null);
  const inspectorPanelRef = useRef<HTMLDivElement | null>(null);
  const inspectorContentRef = useRef<HTMLDivElement | null>(null);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("summary");
  const showRoutineSection = useCallback((channelId: string) => {
    setInspectorMode("summary");
    setDetailsOpen(true);
    setRoutineSectionTarget((current) => ({ channelId, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);
  const clearRoutineSectionTarget = useCallback((nonce: number) => {
    setRoutineSectionTarget((current) => current?.nonce === nonce ? null : current);
  }, []);
  const [enabledScreenIds, setEnabledScreenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [computerHandoff, setComputerHandoff] = useState<ComputerHandoffOpenDetail | null>(null);
  const [a2aExchange, setA2AExchange] = useState<A2AExchangeState | null>(null);
  const a2aExchangeTrigger = useRef<HTMLElement | null>(null);
  const restoreA2AFocusAfterClose = useRef(false);
  const lastWritableChannelId = useRef<string | null>(null);
  const a2aPerspectiveBotId = useRef<string | null>(null);
  const [pendingBot, setPendingBot] = useState<{
    name: string;
    dmChannelId?: string;
  } | null>(null);
  const creatingBot = useRef(false);
  const sidebarPreferences = useSidebarPreferences();
  const previousUnreadSnapshot = useRef(snapshot);
  const [composerFocus, setComposerFocus] = useState<{ channelId: string; nonce: number } | null>(
    null
  );
  const requestComposerFocus = useCallback((channelId: string) => {
    setComposerFocus((previous) => ({ channelId, nonce: (previous?.nonce ?? 0) + 1 }));
  }, []);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const readReceipts = useRef(createReadReceiptController());
  const forcedSidebarCompact = shouldForceCompactSidebar(viewportWidth, sidebarLayout.width);
  const sidebarMaxWidth = maxSidebarWidthForLayout(viewportWidth, detailsOpen ? inspectorWidth : 0);
  const effectiveSidebarWidth =
    forcedSidebarCompact || sidebarLayout.compact
      ? COMPACT_SIDEBAR_WIDTH
      : Math.min(sidebarLayout.width, sidebarMaxWidth);
  const detailsDocked = canShowInspector(viewportWidth, effectiveSidebarWidth);
  const visibleDetailsOpen = detailsOpen;
  // Toasts sit bottom-right; while the details panel is open they move left of it, so they
  // don't cover its controls (bot settings ends with Duplicate and Delete there).
  const toastInsetRight = visibleDetailsOpen && selectedId ? inspectorWidth : 0;
  useEffect(() => {
    document.documentElement.style.setProperty("--toast-inset-right", `${toastInsetRight}px`);
  }, [toastInsetRight]);
  const detailsOverlay = detailsOpen && !detailsDocked;
  const inspectorMaxWidth = maxInspectorWidthForLayout(viewportWidth, effectiveSidebarWidth);
  const renderedInspectorWidth = clampInspectorWidth(
    inspectorWidth,
    viewportWidth,
    effectiveSidebarWidth
  );
  const handleSidebarLayoutChange = useCallback((layout: { compact: boolean; width: number }) => {
    setSidebarLayout((current) =>
      current.compact === layout.compact && current.width === layout.width ? current : layout
    );
  }, []);
  const searchLoadNonce = useRef(0);
  const notificationRequest = useRef<AbortController | null>(null);
  useEffect(() => () => notificationRequest.current?.abort(), []);
  const invalidateSearchNavigation = useCallback(
    (channelIds: Array<string | null | undefined>, preserveChannelId?: string) => {
      searchLoadNonce.current += 1;
      notificationRequest.current?.abort();
      setSearchMessageTarget(null);
      setNotificationOpening(null);
      for (const channelId of new Set(channelIds.filter((id): id is string => Boolean(id)))) {
        clearSearchContext(channelId, { preserveWindow: channelId === preserveChannelId });
      }
    },
    [clearSearchContext]
  );
  const loadedSurfaces = useRef({
    about: false,
    dialogs: false,
    plugins: false,
    search: false,
    settings: false,
  });
  const appReady = Boolean(snapshot);
  const pluginUpdateKeys = usePluginUpdates(appReady, pluginsOpen, liveConnected);
  const liveCallAvailable = useLiveCallAvailable(snapshot?.runtime.transcription ?? "missing");
  const pluginUpdatesAvailable = pluginUpdateKeys.size > 0;

  const markChannelRead = useCallback(
    (channelId: string) => {
      if (notificationOpening?.target.channelId === channelId) return;
      sidebarPreferences.markRead(channelId);
      const channel = index.channelById.get(channelId);
      if (channel?.unreadCount === 0 && !channel.notificationState?.activityUnreadCount) return;
      const transcript = transcriptMessagesByChannel.get(channelId);
      const notifiedSequence = searchMessageTarget?.channelId === channelId
        ? transcript?.find((message) => message.id === searchMessageTarget.messageId)?.sequence
          ?? searchMessageTarget.readThroughSequence
        : undefined;
      const latestSequence = notifiedSequence ?? transcript?.at(-1)?.sequence;
      const throughSequence =
        latestSequence && /^\d+$/.test(latestSequence) ? latestSequence : undefined;
      if (!throughSequence) return;
      const newestKnown = index.latestMessageByChannel.get(channelId)?.sequence;
      const viewingOlder = notifiedSequence && newestKnown && /^\d+$/.test(newestKnown)
        && BigInt(notifiedSequence) < BigInt(newestKnown);
      const throughNotificationSequence = viewingOlder
        ? channel?.notificationState?.lastReadNotificationSequence ?? "0"
        : channel?.notificationState?.notificationCursor ?? "0";
      // Publish before awaiting persistence or asynchronous notification-avatar work.
      window.openteam?.notifications.read?.({
        channelId,
        lastReadSequence: throughSequence,
        lastReadNotificationSequence: throughNotificationSequence,
      });
      void readReceipts.current.request(channelId, throughSequence, {
        throughNotificationSequence,
        send: (id, sequence, activity) => api.markChannelRead(id, sequence, activity),
        onAcknowledged: () => refresh(true),
      });
    },
    [index.channelById, index.latestMessageByChannel, notificationOpening, refresh,
      searchMessageTarget, sidebarPreferences.markRead, transcriptMessagesByChannel]
  );

  useEffect(() => () => readReceipts.current.clear(), []);
  // With Location on, the fix is kept current while the window is in use, so sends rarely wait.
  useEffect(() => watchLocationWhileFocused(), []);
  useEffect(
    () => () => {
      // Cancel avatar work and reset native presence/cursors across sign-out or server changes.
      syncDesktopNotificationSnapshot(window.openteam?.notifications, null);
    },
    []
  );

  useEffect(() => {
    const native = window.openteam;
    if (!appReady || native?.platform !== "darwin" || !native.notifications?.activity) return;
    const headers = { "content-type": "application/json", ...authHeaders() };
    const stop = startNotificationPresence({
      activity: () => native.notifications.activity(),
      subscribe: (changed) => native.notifications.onActivityChange(changed),
      send: (input) => api.updateNotificationPresence(input),
      release: (input) => {
        // Capture the old credentials: logout/server switch must retire the old lease.
        void fetch(`${API_BASE}/api/v0/notification-presence`, {
          method: "POST",
          headers,
          body: JSON.stringify(input),
          keepalive: true,
        }).catch(() => undefined);
      },
    });
    window.addEventListener("beforeunload", stop);
    return () => {
      window.removeEventListener("beforeunload", stop);
      stop();
    };
  }, [appReady]);

  useEffect(() => {
    if (!appReady) return;
    return startTimeZoneReporting({ send: (detectedTimeZone) => api.updateUserTimeZone({ detectedTimeZone }) });
  }, [appReady]);

  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  useEffect(() => {
    const handleDeepLink = (event: Event) => {
      const url = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (!url) return;
      const target = parseOpenTeamDeepLink(url);
      if (target?.kind === "settings") {
        setSettingsTarget({ anchor: target.anchor, nonce: Date.now() });
        setSettingsOpen(true);
      }
      if (target?.kind === "plugin") {
        setPluginTarget({ pluginId: target.pluginId });
        setPluginsOpen(true);
      }
      if (target?.kind === "routines" && selectedId) {
        const channel = index.channelById.get(selectedId);
        if (channel?.kind !== "bot_dm" && channel?.kind !== "group") return;
        showRoutineSection(selectedId);
      }
    };
    window.addEventListener(OPENTEAM_DEEP_LINK_EVENT, handleDeepLink);
    return () => window.removeEventListener(OPENTEAM_DEEP_LINK_EVENT, handleDeepLink);
  }, [index.channelById, selectedId, showRoutineSection]);
  const openDesktopNotification = useCallback((target: DesktopNotificationTarget) => {
    const { channelId } = target;
    invalidateSearchNavigation([selectedId, searchMessageTarget?.channelId, channelId], channelId);
    const nonce = ++searchLoadNonce.current;
    const request = new AbortController();
    notificationRequest.current = request;
    setNotificationOpening({ target });
    setA2AExchange(null);
    a2aExchangeTrigger.current = null;
    restoreA2AFocusAfterClose.current = false;
    setNewBotPicker(false);
    setSelectedId(channelId);
    requestComposerFocus(channelId);
    setInspectorMode("summary");
    setDetailsOpen(false);
    void (async () => {
      try {
        const message = await resolveNotificationMessage(
          target,
          snapshot?.channelMessages ?? [],
          api.channelHistory,
          request.signal
        );
        if (searchLoadNonce.current !== nonce) return;
        const messageId = await ensureNotificationLoaded(channelId, message.messageId, request.signal);
        if (searchLoadNonce.current !== nonce) return;
        if (!messageId) throw new Error("This message could not be loaded.");
        setSearchMessageTarget({
          channelId,
          messageId,
          nonce,
          readThroughSequence: message.sequence,
        });
        setNotificationOpening(null);
      } catch (cause) {
        if (!request.signal.aborted && searchLoadNonce.current === nonce) {
          setNotificationOpening({
            target,
            error: requestErrorMessage(cause, "Couldn’t open this message."),
          });
        }
      } finally {
        if (notificationRequest.current === request) notificationRequest.current = null;
      }
    })();
  }, [
    ensureNotificationLoaded,
    invalidateSearchNavigation,
    requestComposerFocus,
    searchMessageTarget?.channelId,
    selectedId,
    setSelectedId,
    snapshot,
  ]);
  useEffect(() => window.openteam?.onNotificationClick(openDesktopNotification), [openDesktopNotification]);
  useEffect(() => {
    if (selectedId && notificationOpening?.target.channelId !== selectedId
      && searchMessageTarget?.channelId !== selectedId) void loadChannel(selectedId).catch(() => undefined);
  }, [loadChannel, notificationOpening, searchMessageTarget?.channelId, selectedId]);
  useEffect(() => {
    syncDesktopNotificationSnapshot(window.openteam?.notifications, snapshot);
  }, [snapshot]);
  useEffect(() => {
    const publishVisibleChannel = () => {
      const focused = document.hasFocus();
      window.openteam?.notifications.setVisibleChannel(focused ? selectedId : null);
      if (focused && selectedId) markChannelRead(selectedId);
    };
    publishVisibleChannel();
    window.addEventListener("focus", publishVisibleChannel);
    window.addEventListener("blur", publishVisibleChannel);
    return () => {
      window.removeEventListener("focus", publishVisibleChannel);
      window.removeEventListener("blur", publishVisibleChannel);
    };
  }, [markChannelRead, selectedId]);
  useEffect(() => {
    if (!snapshot) return;
    const visibleChannelId = document.hasFocus() ? selectedIdRef.current : null;
    const unreadChannelIds: string[] = [];
    const readChannelIds: string[] = [];
    for (const channel of snapshot.channels) {
      if (channel.unreadCount === undefined) continue;
      if (channel.id === visibleChannelId && channel.unreadCount > 0) {
        markChannelRead(channel.id);
      } else if (channel.unreadCount > 0) {
        unreadChannelIds.push(channel.id);
      } else {
        readChannelIds.push(channel.id);
      }
    }
    sidebarPreferences.markUnreadMany(unreadChannelIds);
    sidebarPreferences.markReadMany(readChannelIds);
  }, [
    markChannelRead,
    sidebarPreferences.markReadMany,
    sidebarPreferences.markUnreadMany,
    snapshot,
  ]);
  useEffect(() => {
    const previous = previousUnreadSnapshot.current;
    previousUnreadSnapshot.current = snapshot;
    if (!previous || !snapshot || previous === snapshot) return;
    const visibleChannelId = document.hasFocus() ? selectedIdRef.current : null;
    const channelsWithServerReadState = new Set(
      snapshot.channels
        .filter((channel) => channel.unreadCount !== undefined)
        .map((channel) => channel.id)
    );
    if (channelsWithServerReadState.size === snapshot.channels.length) return;
    sidebarPreferences.markUnreadMany(
      deriveUnreadChannelIds(previous, snapshot, visibleChannelId).filter(
        (channelId) => !channelsWithServerReadState.has(channelId)
      )
    );
  }, [sidebarPreferences.markUnreadMany, snapshot]);
  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (!isShortcut(event, "search")) return;
      event.preventDefault();
      if (!event.repeat) setSearchOpen((current) => !current);
    };
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, []);
  useEffect(() => {
    const syncThemePreference = () => setThemePreferenceState(readThemePreference());
    window.addEventListener(THEME_CHANGE_EVENT, syncThemePreference);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, syncThemePreference);
  }, []);
  useEffect(() => {
    if (!searchOpen || !window.openteam) return;
    let active = true;
    void window.openteam.updates
      .status()
      .then((status) => active && setPaletteUpdateStatus(status))
      .catch(() => undefined);
    const unsubscribe = window.openteam.updates.onClientProgress((status) => {
      if (active) setPaletteUpdateStatus(status);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [searchOpen]);
  // The chat a launch restores is usually full of bot replies, and its rows stay hidden
  // until their renderer has loaded. Load it alongside the first snapshot, not after.
  useEffect(() => {
    void preloadMarkdownRenderers().catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!appReady) return;
    // Search is frequent enough that evaluating it on the first click is visible,
    // but it should not compete with the initial shell/bootstrap paint. Warm the
    // existing lazy boundary only after React has committed and Chromium is idle.
    const idle = window.requestIdleCallback(preloadSearchDialog, { timeout: 2_000 });
    // Rich messages otherwise show their raw Markdown until the renderer for
    // code, tables, math or diagrams first loads.
    const renderers = window.requestIdleCallback(
      () => void preloadMessageRenderers().catch(() => undefined),
      { timeout: 4_000 }
    );
    return () => {
      window.cancelIdleCallback(idle);
      window.cancelIdleCallback(renderers);
    };
  }, [appReady]);
  const {
    confirmDeleteBot,
    deleteBotTarget,
    handleBotRowAction: handleStandardBotRowAction,
    rowTranscript,
    setDeleteBotTarget,
    setRowTranscript,
  } = useBotRowActions({
    mutate,
    setSelectedId,
    setDetailsOpen,
    setInspectorMode,
    togglePinned: sidebarPreferences.togglePinned,
    toggleUnread: sidebarPreferences.toggleUnread,
  });
  if (aboutOpen) loadedSurfaces.current.about = true;
  if (deleteBotTarget || deleteGroupTarget || rowTranscript) {
    loadedSurfaces.current.dialogs = true;
  }
  if (pluginsOpen) loadedSurfaces.current.plugins = true;
  if (searchOpen) loadedSurfaces.current.search = true;
  if (settingsOpen) loadedSurfaces.current.settings = true;
  const handleBotRowAction = useCallback(
    (
      bot: Parameters<typeof handleStandardBotRowAction>[0],
      action: Parameters<typeof handleStandardBotRowAction>[1]
    ) => {
      if (action === "showAsyncTasks") {
        setAsyncTasksBotId(bot.id);
        return;
      }
      handleStandardBotRowAction(bot, action);
    },
    [handleStandardBotRowAction]
  );

  const createNewBot = useCallback(async (input: CreateBotInput, draft?: PromptDraft) => {
    if (creatingBot.current) return;
    creatingBot.current = true;
    try {
      const bot = await mutate(() => api.createBot(input));
      setNewBotPicker(false);
      setInspectorMode("summary");
      setDetailsOpen(false);
      setPendingBot({ name: bot.name, dmChannelId: bot.dmChannelId });
      if (draft) setTransferredDraft({ channelId: bot.dmChannelId, draft });
    } finally {
      creatingBot.current = false;
    }
  }, [mutate]);

  // Setup hands over to its first bot: the main page appears with the bot flying into its
  // sidebar row, holds there a moment with the row lit, then opens its chat for the
  // greeting. Also how setup opens a bot that another device made in the meantime.
  const landOnFirstBot = useCallback(
    async (bot: BotView) => {
      const channelId = bot.dmChannelId;
      // The bot's chat normally arrives within moments (a create refreshes the snapshot).
      for (let wait = 0; !channelByIdRef.current.has(channelId) && wait < 40; wait += 1) {
        if (wait === 10) void refresh();
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
      let unname = () => {};
      await landingStep(
        "arrive",
        () => {
          setInspectorMode("summary");
          setDetailsOpen(false);
          setLanding({ channelId, name: bot.name });
          finishOnboarding();
        },
        () => {
          unname = markLandingRow(channelId);
        }
      );
      unname();
      await new Promise((resolve) => window.setTimeout(resolve, LANDING_HOLD_MS));
      await landingStep("open", () => {
        clearLandingRow();
        setSelectedId(channelId);
        requestComposerFocus(channelId);
        setLanding(null);
      });
    },
    [finishOnboarding, refresh, requestComposerFocus, setSelectedId]
  );

  // Setup's first bot. Setup keeps one request ID per profile, so pressing Create again after
  // a lost answer returns the bot the server already made. A failure (or no answer in time)
  // is thrown back to setup, which shows it and retries.
  const createFirstBot = useCallback(
    async (input: CreateBotInput) => {
      if (creatingBot.current) throw new Error("A bot is already being created.");
      creatingBot.current = true;
      let bot: BotView;
      try {
        bot = await withDeadline((signal) => api.createBot(input, signal));
      } finally {
        creatingBot.current = false;
      }
      // The landing waits for the bot's chat to arrive, so a slow refresh can't hold it up.
      void refresh(true);
      await landOnFirstBot(bot);
    },
    [landOnFirstBot, refresh]
  );

  useEffect(() => {
    if (!pendingBot?.dmChannelId || !index.channelById.has(pendingBot.dmChannelId)) return;
    setSelectedId(pendingBot.dmChannelId);
    requestComposerFocus(pendingBot.dmChannelId);
    setPendingBot(null);
  }, [index.channelById, pendingBot, requestComposerFocus, setSelectedId]);

  const retryInspectorBot = useCallback(
    async (botId: string) => {
      await mutate(() => api.retryBot(botId));
    },
    [mutate]
  );
  const updateInspectorBot = useCallback(
    async (botId: string, input: UpdateBotInput) => {
      const current = index.botById.get(botId);
      const { name, ...profile } = input;
      const nextName = name?.replace(/\s+/g, " ").trim();
      if (current && nextName && nextName !== current.name) {
        await mutate(() => api.renameChannel(current.dmChannelId, nextName));
      }
      return mutate(() => api.updateBot(botId, profile));
    },
    [index.botById, mutate]
  );
  const setChannelMembers = useCallback(
    (channelId: string, botIds: string[]) =>
      mutate(() => api.setChannelMembers(channelId, botIds)).then(() => undefined),
    [mutate]
  );
  const confirmDeleteGroup = useCallback(() => {
    if (!deleteGroupTarget) return;
    const channelId = deleteGroupTarget.id;
    setDeleteGroupTarget(null);
    void mutate(() => api.deleteGroup(channelId)).then(() => {
      if (selectedId === channelId) setSelectedId(null);
    });
  }, [deleteGroupTarget, mutate, selectedId, setSelectedId]);
  const setChannelAvatar = useCallback(
    (channelId: string, pngBase64: string | null) =>
      mutate(() => api.setChannelAvatar(channelId, pngBase64)).then(() => undefined),
    [mutate]
  );
  const updateGroupProfile = useCallback(
    (channelId: string, name: string, description: string) =>
      mutate(() => api.updateChannelProfile(channelId, name, description)),
    [mutate]
  );
  const enableScreen = useCallback((botId: string) => {
    setEnabledScreenIds((current) => enableScreenForSession(current, botId));
  }, []);

  const snapshotChannels = snapshot?.channels;
  const visibleChannels = useMemo(
    () => snapshotChannels?.filter((channel) => channel.kind !== "agent_dm") ?? [],
    [snapshotChannels]
  );
  const sidebarBotOrder = useMemo(
    () => [
      ...new Set(
        sidebarChannelOrder(
          visibleChannels,
          index.latestMessageByChannel,
          sidebarPreferences.pinnedIds,
          sidebarPreferences.sections,
          sidebarPreferences.sectionByChannel
        ).flatMap((channel) => channel.members.map((member) => member.botId))
      ),
    ],
    [
      index.latestMessageByChannel,
      sidebarPreferences.pinnedIds,
      sidebarPreferences.sectionByChannel,
      sidebarPreferences.sections,
      visibleChannels,
    ]
  );
  const activeTaskChannelIds = useMemo(
    () => activeAsyncTaskChannelIds(snapshot?.subagents ?? []),
    [snapshot?.subagents]
  );

  const openNewBot = useCallback(() => {
    measureUntilNextPaint("view.new-bot-open");
    setNewChatDraft((draft) => draft + 1);
    setNewBotPicker(true);
  }, []);
  const openAbout = useCallback(() => setAboutOpen(true), []);
  const openSettingsTarget = useCallback((anchor: SettingsAnchor | null) => {
    setSettingsTarget(anchor ? { anchor, nonce: Date.now() } : null);
    setSettingsOpen(true);
  }, []);
  const openSettings = useCallback(() => openSettingsTarget(null), [openSettingsTarget]);
  const openWebhookDelivery = useCallback((routine: NonNullable<typeof routineOpenTarget>) => {
    returnToWebhookRoutine.current = routine;
    setRoutineOpenTarget(null);
    openSettingsTarget("webhook-delivery");
  }, [openSettingsTarget]);
  const changeSettingsOpen = useCallback((open: boolean) => {
    setSettingsOpen(open);
    if (!open && returnToWebhookRoutine.current) {
      setRoutineOpenTarget(returnToWebhookRoutine.current);
      returnToWebhookRoutine.current = null;
    }
  }, []);
  useEffect(
    () =>
      window.openteam?.onMenuAction?.((action) => {
        if (action === "about") openAbout();
        else if (action === "updates") openSettingsTarget("update-status");
        else if (action === "settings") openSettings();
      }),
    [openAbout, openSettings, openSettingsTarget]
  );
  const openPlugins = useCallback(() => {
    setPluginTarget(pluginUpdatesAvailable ? { page: "installed" } : null);
    setPluginsOpen(true);
  }, [pluginUpdatesAvailable]);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const selectSidebarChannel = useCallback(
    (id: string, focusComposer = false) => {
      if (focusComposer) requestComposerFocus(id);
      else setComposerFocus(null);
      invalidateSearchNavigation([selectedId, searchMessageTarget?.channelId]);
      setA2AExchange(null);
      a2aExchangeTrigger.current = null;
      restoreA2AFocusAfterClose.current = false;
      setNewBotPicker(false);
      markChannelRead(id);
      setSelectedId(id);
      setInspectorMode("summary");
    },
    [
      invalidateSearchNavigation,
      requestComposerFocus,
      searchMessageTarget?.channelId,
      selectedId,
      markChannelRead,
      setSelectedId,
    ]
  );
  useEffect(() => {
    const openHandoff = (event: Event) => {
      const { botId, messageId, reason } = (event as CustomEvent<ComputerHandoffOpenDetail>).detail;
      const channel = snapshot?.channels.find(
        (candidate) =>
          candidate.kind === "bot_dm" && candidate.members.some((member) => member.botId === botId)
      );
      if (!channel) return;
      selectSidebarChannel(channel.id);
      setInspectorMode("summary");
      setDetailsOpen(true);
      enableScreen(botId);
      setComputerHandoff({ botId, messageId, reason });
    };
    window.addEventListener(COMPUTER_HANDOFF_OPEN_EVENT, openHandoff);
    return () => window.removeEventListener(COMPUTER_HANDOFF_OPEN_EVENT, openHandoff);
  }, [enableScreen, selectSidebarChannel, snapshot?.channels]);
  const editSidebarChannel = useCallback(
    (id: string) => {
      selectSidebarChannel(id);
      setInspectorMode("settings");
      setDetailsOpen(true);
    },
    [selectSidebarChannel]
  );

  const recentIds = useRecentChannels(selectedId);
  const warmIds = useMemo(
    () =>
      selectedId ? [selectedId, ...recentIds.filter((id) => id !== selectedId)].slice(0, 3) : [],
    [recentIds, selectedId]
  );
  // History revisions change on every page. Keep the jump handlers stable and
  // read the latest status at invocation time so mounted sidebar/chat callbacks
  // cannot retain one complete snapshot index per traversed page.
  const historyByChannelRef = useRef(historyByChannel);
  historyByChannelRef.current = historyByChannel;
  const loadOlderHandlers = useMemo(
    () =>
      new Map(
        warmIds.map(
          (channelId) =>
            [
              channelId,
              (messageIds?: readonly string[]) => loadOlder(channelId, messageIds),
            ] as const
        )
      ),
    [loadOlder, warmIds]
  );
  const loadNewerHandlers = useMemo(
    () =>
      new Map(
        warmIds.map(
          (channelId) =>
            [
              channelId,
              (messageIds?: readonly string[]) => loadNewer(channelId, messageIds),
            ] as const
        )
      ),
    [loadNewer, warmIds]
  );
  const viewportMessageHandlers = useMemo(
    () =>
      new Map(
        warmIds.map(
          (channelId) =>
            [
              channelId,
              (messageIds: readonly string[], fill: "older-first" | "newer-first") =>
                setHistoryViewport(channelId, messageIds, fill),
            ] as const
        )
      ),
    [setHistoryViewport, warmIds]
  );
  const scrollNewestHandlers = useMemo(
    () =>
      new Map(
        warmIds.map((channelId) => {
          return [
            channelId,
            async () => {
              const historyStatus = historyByChannelRef.current.get(channelId);
              searchLoadNonce.current += 1;
              notificationRequest.current?.abort();
              setNotificationOpening(null);
              clearSearchContext(channelId, { preserveWindow: true });
              setSearchMessageTarget((current) =>
                current?.channelId === channelId ? null : current
              );
              if (historyStatus && (historyStatus.mode !== "latest" || historyStatus.hasNewerGap)) {
                await jumpToLatest(channelId);
              }
            },
          ] as const;
        })
      ),
    [clearSearchContext, jumpToLatest, warmIds]
  );
  const viewportBottomHandlers = useMemo(
    () =>
      new Map(
        warmIds.map(
          (channelId) =>
            [
              channelId,
              (atBottom: boolean) => setHistoryViewportAtBottom(channelId, atBottom),
            ] as const
        )
      ),
    [setHistoryViewportAtBottom, warmIds]
  );
  const openRoutineHandlers = useMemo(
    () =>
      new Map(
        warmIds.map(
          (channelId) =>
            [
              channelId,
              (routineId: string, trigger: HTMLElement, connectWebhook?: boolean) => {
                const target = { channelId, routineId, trigger };
                if (connectWebhook) openWebhookDelivery(target);
                else setRoutineOpenTarget(target);
              },
            ] as const
        )
      ),
    [openWebhookDelivery, warmIds]
  );

  const updateInspectorWidth = (width: number) => {
    const next = clampInspectorWidth(width, viewportWidth, effectiveSidebarWidth);
    if (inspectorResizeSessionRef.current) inspectorResizeSessionRef.current.width = next;
    setInspectorWidth(next);
  };
  const previewInspectorWidth = (width: number) => {
    const next = clampInspectorWidth(width, viewportWidth, effectiveSidebarWidth);
    const session = inspectorResizeSessionRef.current;
    if (session) session.width = next;
    if (inspectorPanelRef.current) inspectorPanelRef.current.style.width = `${next}px`;
    if (inspectorContentRef.current) inspectorContentRef.current.style.width = `${next}px`;
    return next;
  };
  const finishInspectorResize = (element: HTMLDivElement, canceled = false) => {
    const session = inspectorResizeSessionRef.current;
    if (!session) return;
    if (element.hasPointerCapture(session.pointerId)) {
      element.releasePointerCapture(session.pointerId);
    }
    localStorage.setItem(INSPECTOR_WIDTH_KEY, String(session.width));
    document.body.style.cursor = session.cursor;
    document.body.style.userSelect = session.userSelect;
    inspectorResizeSessionRef.current = null;
    setInspectorWidth(session.width);
    setInspectorResizing(false);
    if (!canceled && session.shouldClose) setDetailsOpen(false);
  };

  const selected = index.channelById.get(selectedId ?? "") ?? null;
  const a2aExchangeView = useMemo(() => {
    if (!a2aExchange) return undefined;
    const source = index.botById.get(a2aExchange.sourceBotId);
    const peer = index.botById.get(a2aExchange.peerId);
    const sourceChannel = index.channelById.get(a2aExchange.sourceChannelId);
    if (!source || !peer || sourceChannel?.kind !== "bot_dm") return undefined;
    return deriveA2AExchange({
      source,
      peer,
      sourceChannel,
      sourceMessages: index.messagesByChannel.get(sourceChannel.id) ?? [],
    });
  }, [a2aExchange, index.botById, index.channelById, index.messagesByChannel]);
  const a2aExchangeChannel = a2aExchangeView?.channel;
  const selectedBot =
    selected?.kind === "bot_dm" ? index.botById.get(selected.members[0]?.botId ?? "") : undefined;
  const asyncTasksBot = asyncTasksBotId ? (index.botById.get(asyncTasksBotId) ?? null) : null;
  const asyncTasks = useMemo(
    () =>
      asyncTasksBotId && snapshot
        ? activeAsyncTasksForBot(snapshot.subagents, asyncTasksBotId)
        : [],
    [asyncTasksBotId, snapshot]
  );
  useEffect(() => {
    if (selected && selected.kind !== "agent_dm") lastWritableChannelId.current = selected.id;
  }, [selected]);
  useEffect(() => {
    if (!a2aExchange || a2aExchangeChannel) return;
    setA2AExchange(null);
    a2aExchangeTrigger.current = null;
  }, [a2aExchange, a2aExchangeChannel]);
  const closeViewOnlyChat = useCallback(() => {
    const previous = lastWritableChannelId.current;
    a2aPerspectiveBotId.current = null;
    if (previous && index.channelById.has(previous)) {
      selectSidebarChannel(previous);
      return;
    }
    const memberHome = selected?.members
      .map((member) => index.botById.get(member.botId)?.dmChannelId)
      .find((channelId): channelId is string => Boolean(channelId));
    const fallback =
      memberHome ?? snapshotChannels?.find((channel) => channel.kind === "bot_dm")?.id;
    if (fallback) selectSidebarChannel(fallback);
  }, [index.botById, index.channelById, selectSidebarChannel, selected, snapshotChannels]);
  const openA2AChat = useCallback(
    (sourceBotId: string, peerId: string, trigger: HTMLButtonElement) => {
      const group = index.channelById.get(peerId);
      if (group?.kind === "group") {
        selectSidebarChannel(group.id);
        return;
      }
      const source = index.botById.get(sourceBotId);
      if (source?.dmChannelId && index.botById.has(peerId)) {
        a2aExchangeTrigger.current = trigger;
        setA2AExchange(startA2AExchange(source.dmChannelId, sourceBotId, peerId));
      }
    },
    [index.botById, index.channelById, selectSidebarChannel]
  );
  const closeA2AChat = useCallback(() => {
    setA2AExchange((current) => (current ? closeA2AExchange(current) : current));
  }, []);
  const openInspectorBot = useCallback(
    (botId: string) => {
      const target = index.botById.get(botId);
      if (!target) return;
      selectSidebarChannel(target.dmChannelId);
      setInspectorMode("summary");
    },
    [index.botById, selectSidebarChannel]
  );
  const openTranscriptBotProfile = useCallback(
    (botId: string) => {
      const target = index.botById.get(botId);
      if (!target) return;
      selectSidebarChannel(target.dmChannelId);
      setInspectorMode("settings");
      setDetailsOpen(true);
    },
    [index.botById, selectSidebarChannel]
  );
  const finishA2AAnimation = useCallback(() => {
    setA2AExchange((current) => {
      if (!current) return current;
      const next = finishA2AExchangeAnimation(current);
      if (!next) {
        restoreA2AFocusAfterClose.current = true;
      }
      return next;
    });
  }, []);
  useEffect(() => {
    if (a2aExchange || !restoreA2AFocusAfterClose.current) return;
    const trigger = a2aExchangeTrigger.current;
    const frame = window.requestAnimationFrame(() => {
      if (!restoreA2AFocusAfterClose.current) return;
      restoreA2AFocusAfterClose.current = false;
      a2aExchangeTrigger.current = null;
      // The transcript may remount its activity row while the exchange is open.
      const target = trigger?.isConnected ? trigger : document.getElementById(trigger?.id ?? "");
      target?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [a2aExchange]);
  useEffect(() => {
    if (!a2aExchange) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeA2AChat();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [a2aExchange, closeA2AChat]);
  // Remember the layout on screen for the next launch's skeleton: as the window hides or closes,
  // and shortly after the conversation or roster settles.
  const shapeReady = Boolean(snapshot) && !showSetup && !pendingBot && !landing && !a2aExchange;
  useEffect(() => {
    if (!shapeReady) return;
    let active = true;
    let stopCapture: (() => void) | undefined;
    // Measuring the live workspace only helps subsequent launches.
    void import("./lib/workspace-shape-capture").then(
      ({ watchWorkspaceShape }) => {
        if (active) stopCapture = watchWorkspaceShape(selectedId ?? null);
      },
      () => {
        // The skeleton still has a default layout if the capture module cannot load.
      }
    );
    return () => {
      active = false;
      stopCapture?.();
    };
  }, [shapeReady, selectedId, visibleChannels, sidebarLayout]);
  const directPerspectiveBotId =
    selected?.kind === "agent_dm"
      ? (a2aPerspectiveBotId.current ??
        (lastWritableChannelId.current
          ? index.channelById.get(lastWritableChannelId.current)?.members[0]?.botId
          : undefined))
      : undefined;
  const updatePaletteAction = updatePalettePresentation(paletteUpdateStatus?.status);
  const searchActions = useMemo<SearchAction[]>(
    () => [
      ...(selected
        ? [
            {
              id: "info:settings",
              title: "Chat Settings",
              subtitle: "Current chat",
              keywords: CHAT_SETTINGS_KEYWORDS,
              icon: "details" as const,
              run: () => {
                setInspectorMode("settings");
                setDetailsOpen(true);
              },
            },
          ]
        : []),
      ...SETTINGS_PALETTE_SECTIONS.map((settings) => ({
        id: `settings:${settings.id}`,
        title: `Settings: ${settings.label}`,
        subtitle: "Settings",
        keywords: settings.keywords,
        icon: settings.icon,
        run: () => openSettingsTarget(settings.target),
      })),
      {
        id: "overlay:plugins",
        title: "Plugins",
        subtitle: "",
        keywords: PLUGINS_PALETTE_KEYWORDS,
        icon: "plugins",
        run: openPlugins,
      },
      ...THEME_PALETTE_COMMANDS.map((theme) => ({
        id: `theme:${theme.preference}`,
        title: `Theme: ${theme.label}`,
        subtitle: "Settings · Appearance",
        keywords: theme.keywords,
        icon: theme.icon,
        current: themePreference === theme.preference,
        run: () => setThemePreference(theme.preference),
      })),
      ...(window.openteam
        ? [
            {
              id: "update:app",
              title: updatePaletteAction.title,
              subtitle: "Updates",
              keywords: UPDATE_PALETTE_KEYWORDS,
              icon: updatePaletteAction.icon,
              run: () => {
                if (paletteUpdateStatus?.status === "downloaded") {
                  requestDesktopUpdateRestart(paletteUpdateStatus);
                  return;
                }
                openSettingsTarget("update-status");
                if (
                  !paletteUpdateStatus ||
                  ["idle", "up-to-date", "error"].includes(paletteUpdateStatus.status)
                ) {
                  void window.openteam?.updates
                    .check()
                    .then(setPaletteUpdateStatus)
                    .catch(() => undefined);
                }
              },
            } satisfies SearchAction,
          ]
        : []),
    ],
    [
      openPlugins,
      openSettingsTarget,
      paletteUpdateStatus,
      selected,
      themePreference,
      updatePaletteAction.icon,
      updatePaletteAction.title,
    ]
  );

  const selectSearchResult = useCallback(
    (result: SearchResultView) => {
      if (result.kind === "link" && result.url) {
        window.open(result.url, "_blank", "noopener,noreferrer");
        return;
      }
      if (!result.channelId) return;
      selectSidebarChannel(result.channelId);
      if (result.kind === "routine") {
        showRoutineSection(result.channelId);
        return;
      }
      if (result.messageId) {
        const nonce = ++searchLoadNonce.current;
        const startedAt = performance.now();
        setSearchMessageTarget(null);
        const channelId = result.channelId;
        const messageId = result.messageId;
        void ensureMessageLoaded(channelId, messageId)
          .then((found) => {
            if (!found || searchLoadNonce.current !== nonce) return;
            setSearchMessageTarget({ channelId, messageId, nonce });
            // ChatPane centers and highlights the target after its 80 ms
            // virtualization settle. Measure the first paint after that work,
            // and record whether the actual target row survived the window.
            window.setTimeout(() => {
              window.requestAnimationFrame(() => {
                const painted = Boolean(
                  document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
                );
                recordPerformance(
                  "history.context.target-to-paint",
                  performance.now() - startedAt,
                  { targetPainted: painted }
                );
              });
            }, 96);
          })
          .catch(() => undefined);
      }
    },
    [ensureMessageLoaded, selectSidebarChannel, showRoutineSection]
  );

  // From the call's bar: back to the chat the call is in, or to a result it landed there (the jump a search makes).
  const openCallChat = useCallback((bot: BotView) => selectSidebarChannel(bot.dmChannelId), [selectSidebarChannel]);
  const openCallMessage = useCallback(
    (bot: BotView, messageId: string) =>
      selectSearchResult({
        id: messageId,
        kind: "message",
        title: "",
        subtitle: "",
        channelId: bot.dmChannelId,
        messageId,
        botId: null,
        url: null,
        createdAt: "",
      }),
    [selectSearchResult]
  );

  if (!snapshot) {
    // A first run keeps setup's frame on screen between signing in and the server check, and
    // says so in it, with a retry, when the server can't be loaded.
    const problem = error
      ? requestErrorMessage(error, "Couldn't load your server. Try again.")
      : null;
    if (!onboardingFinished) {
      return <FirstRunShell onRetry={() => void refresh()} problem={problem} serverCheck />;
    }
    return <WorkspaceSkeleton onRetry={() => void refresh()} problem={problem} />;
  }

  if (showSetup) {
    return (
      <Suspense fallback={<FirstRunShell serverCheck />}>
        <Onboarding
          bots={snapshot.bots}
          onCreateBot={createFirstBot}
          onOpenBot={landOnFirstBot}
          // Setup recedes as the app settles in underneath.
          onFinish={() => void landingStep("arrive", finishOnboarding)}
          runtime={snapshot.runtime}
        />
      </Suspense>
    );
  }

  return (
    <BotAvatarActivityProvider
      channel={pendingBot ? null : (a2aExchangeChannel ?? selected)}
      run={index.activeRunByChannel.get((a2aExchangeChannel ?? selected)?.id ?? "")}
      runsByChannel={index.runsByChannel}
      itemsByRun={index.itemsByRun}
      latestMessageByChannel={index.latestMessageByChannel}
    >
      <TooltipProvider>
        <main className="relative flex h-screen overflow-hidden bg-background text-foreground">
          {notificationOpening && (
            <div role={notificationOpening.error ? "alert" : "status"} data-notification-opening
              className="absolute bottom-28 left-1/2 z-50 flex max-w-md -translate-x-1/2 items-center gap-3 rounded-xl border bg-background px-4 py-3 shadow-lg">
              {notificationOpening.error ? <>
                <span>{notificationOpening.error}</span>
                <Button onClick={() => openDesktopNotification(notificationOpening.target)}>Retry</Button>
              </> : <><LoadingOrb size={24} label="Opening message" /><span>Opening message</span></>}
            </div>
          )}
          <div aria-hidden="true" className="electron-window-drag-strip" />
          <Sidebar
            itemsByRun={index.itemsByRun}
            activeRunByChannel={index.activeRunByChannel}
            activeTaskChannelIds={activeTaskChannelIds}
            botById={index.botById}
            channels={visibleChannels}
            forcedCompact={forcedSidebarCompact}
            maxExpandedWidth={sidebarMaxWidth}
            latestMessageByChannel={index.latestMessageByChannel}
            onBotAction={handleBotRowAction}
            onDeleteChannel={setDeleteGroupTarget}
            onEditChannel={editSidebarChannel}
            onLayoutChange={handleSidebarLayoutChange}
            onNewBot={openNewBot}
            onOpenPlugins={openPlugins}
            onOpenSettings={openSettings}
            onPreloadSearch={preloadSearchDialog}
            onSearch={openSearch}
            onSelect={selectSidebarChannel}
            pendingBot={pendingBot}
            pluginUpdateCount={pluginUpdateKeys.size}
            preferences={sidebarPreferences}
            serverConnection={liveConnected ? "connected" : "reconnecting"}
            selectedId={
              pendingBot || landing
                ? null
                : selected?.kind === "agent_dm"
                  ? lastWritableChannelId.current
                  : selectedId
            }
          />

          <section className="relative flex min-w-0 flex-1 flex-col" data-workspace-main="">
            <AttachmentStageChannel value={selected?.id ?? null}>
            <AttachmentComposerProvider>
            {!pendingBot && !landing && (
              <DesktopHeader
                agentNameById={index.agentNameById}
                botById={index.botById}
                detailsOpen={visibleDetailsOpen}
                directPerspectiveBotId={directPerspectiveBotId}
                inspectorWidth={inspectorWidth}
                inspectorMode={inspectorMode}
                onDetailsOpenChange={(open) => {
                  if (open) setInspectorMode("summary");
                  else setRoutineSectionTarget(null);
                  setDetailsOpen(open);
                }}
                onShowSummary={() => setInspectorMode("summary")}
                onShowSettings={() => setInspectorMode("settings")}
                exchange={
                  a2aExchange && a2aExchangeChannel
                    ? {
                        channel: a2aExchangeChannel,
                        perspectiveBotId: a2aExchange.sourceBotId,
                        phase: a2aExchange.phase,
                      }
                    : undefined
                }
                selected={selected}
                selectedBot={selectedBot}
              />
            )}
            {/* The call, floating above the composer in whatever chat is up. */}
            <LiveCallBar
              bots={snapshot.bots}
              chat={pendingBot || landing ? null : selected?.id}
              onOpenChat={openCallChat}
              onOpenMessage={openCallMessage}
              selectedBotId={a2aExchange || pendingBot || landing ? undefined : selectedBot?.id}
            />
            {/* The same call, floating over other apps while this window isn't the one in use. */}
            <LiveCallPillLink bots={snapshot.bots} onOpenChat={openCallChat} />

            <VersionMismatchBanner />
            <ModelStatusBanner
              inference={snapshot.runtime.inference}
              onOpenSettings={() => openSettingsTarget("inference-provider")}
            />

            {error && (
              <div className="flex items-center gap-2 border-b border-destructive/15 bg-destructive/8 px-4 py-2 text-xs text-destructive">
                <CircleAlert className="size-3.5" />
                <span className="flex-1">{error}</span>
                <Button onClick={() => void refresh()} size="sm" variant="ghost">
                  <RefreshCw className="size-3.5" /> Retry
                </Button>
              </div>
            )}

            {pendingBot ? (
              <div
                aria-label={`Creating ${pendingBot.name}`}
                aria-live="polite"
                className="grid min-h-0 flex-1 place-items-center bg-background text-muted-foreground"
                data-new-bot-state="creating"
                role="status"
              >
                <LoaderCircle className="size-8 animate-spin" strokeWidth={1.5} />
              </div>
            ) : landing ? (
              // The main page, for a moment, as the first bot arrives in the sidebar.
              <div
                aria-live="polite"
                className="grid min-h-0 flex-1 place-items-center"
                role="status"
              >
                <p className="landing-note text-[17px] font-medium text-foreground">
                  {landing.name} joined your team
                </p>
              </div>
            ) : selected ? (
              <div className="flex min-h-0 flex-1">
                <div className="relative min-w-0 flex-1">
                  {warmIds.map((channelId) => {
                    const channel = index.channelById.get(channelId);
                    if (!channel) return null;
                    const historyStatus = historyByChannel.get(channelId);
                    const bot =
                      channel.kind === "bot_dm"
                        ? index.botById.get(channel.members[0]?.botId ?? "")
                        : undefined;
                    return (
                      <div
                        aria-hidden={channelId !== selectedId || Boolean(a2aExchangeChannel)}
                        className={channelId === selectedId ? "absolute inset-0" : "hidden"}
                        inert={channelId === selectedId && Boolean(a2aExchangeChannel)}
                        key={channelId}
                      >
                        <ChatPane
                          active={channelId === selectedId && !a2aExchangeChannel}
                          threadContextTruncated={
                            historyByChannel.get(channelId)?.threadContextTruncated ?? false
                          }
                          activeRun={index.activeRunByChannel.get(channelId)}
                          liveCallAvailable={liveCallAvailable}
                          agentNameById={index.agentNameById}
                          botById={index.botById}
                          channel={channel}
                          composerFocusRequest={
                            composerFocus?.channelId === channelId ? composerFocus.nonce : undefined
                          }
                          incomingDraft={
                            transferredDraft?.channelId === channelId
                              ? transferredDraft.draft
                              : null
                          }
                          onDraftApplied={consumeTransferredDraft}
                          capabilities={capabilities}
                          focusMessage={
                            searchMessageTarget?.channelId === channelId
                              ? searchMessageTarget
                              : null
                          }
                          hasNewer={historyStatus?.hasNewer ?? false}
                          hasNewerGap={historyStatus?.hasNewerGap ?? false}
                          hasOlder={historyStatus?.hasOlder ?? false}
                          historyGeneration={historyStatus?.generation ?? 0}
                          historyMode={historyStatus?.mode ?? "latest"}
                          initialHistoryPending={historyStatus?.initialLoading ?? true}
                          transcriptBehind={transcriptBehindChannelIds.has(channelId)}
                          itemsByRun={index.itemsByRun}
                          messages={transcriptMessagesByChannel.get(channelId) ?? EMPTY_MESSAGES}
                          loadingNewer={historyStatus?.loadingNewer ?? false}
                          loadingOlder={historyStatus?.loadingOlder ?? false}
                          mutate={mutate}
                          onLoadOlder={loadOlderHandlers.get(channelId)}
                          onLoadNewer={loadNewerHandlers.get(channelId)}
                          onReactMessage={reactToMessage}
                          onScrollToNewest={scrollNewestHandlers.get(channelId)}
                          onViewportAtBottomChange={viewportBottomHandlers.get(channelId)}
                          onViewportMessagesChange={viewportMessageHandlers.get(channelId)}
                          onCloseViewOnly={
                            channel.kind === "agent_dm" ? closeViewOnlyChat : undefined
                          }
                          onOpenA2A={channel.kind === "bot_dm" && bot ? openA2AChat : undefined}
                          onOpenRoutine={openRoutineHandlers.get(channelId)}
                          onOpenBotChat={openInspectorBot}
                          onOpenBotProfile={openTranscriptBotProfile}
                          runs={index.runsByChannel.get(channelId) ?? []}
                          runtime={snapshot.runtime}
                          selectedBot={bot}
                          searchContextMessageIds={searchContextMessageIdsByChannel.get(channelId)}
                          subagents={index.subagentsByChannel.get(channelId) ?? []}
                          threadContextMessageIds={threadContextMessageIdsByChannel.get(channelId)}
                        />
                      </div>
                    );
                  })}
                  {a2aExchange && a2aExchangeChannel && (
                    <Suspense fallback={null}>
                      <A2AExchangeSheet
                        label={`${a2aExchangeChannel.name} agent exchange`}
                        onAnimationEnd={finishA2AAnimation}
                        phase={a2aExchange.phase}
                      >
                        <ChatPane
                          activeRun={undefined}
                          threadContextTruncated={false}
                          agentNameById={index.agentNameById}
                          botById={index.botById}
                          channel={a2aExchangeChannel}
                          capabilities={capabilities}
                          focusMessage={null}
                          itemsByRun={index.itemsByRun}
                          messages={a2aExchangeView?.messages ?? []}
                          mutate={mutate}
                          onReactMessage={reactToMessage}
                          onCloseViewOnly={closeA2AChat}
                          onOpenBotChat={openInspectorBot}
                          onOpenBotProfile={openTranscriptBotProfile}
                          runs={[]}
                          runtime={snapshot.runtime}
                          searchContextMessageIds={searchContextMessageIdsByChannel.get(
                            a2aExchangeChannel.id
                          )}
                          subagents={[]}
                          threadContextMessageIds={threadContextMessageIdsByChannel.get(
                            a2aExchangeChannel.id
                          )}
                        />
                      </A2AExchangeSheet>
                    </Suspense>
                  )}
                </div>
                <section
                  aria-label="Conversation details"
                  aria-hidden={!visibleDetailsOpen}
                  className={cn(
                    "shrink-0 overflow-hidden bg-inspector opacity-100",
                    detailsOverlay && "absolute inset-y-0 right-0 z-20 shadow-2xl",
                    !inspectorResizing && "transition-[width] duration-300 ease-[var(--ease-details)] motion-reduce:transition-none",
                    !visibleDetailsOpen && "pointer-events-none"
                  )}
                  inert={!visibleDetailsOpen}
                  ref={inspectorPanelRef}
                  style={{ width: visibleDetailsOpen ? renderedInspectorWidth : 0 }}
                >
                  <div
                    className="relative h-full"
                    ref={inspectorContentRef}
                    style={{ width: renderedInspectorWidth }}
                  >
                    {/* biome-ignore lint/a11y/useSemanticElements: This interactive separator contains a visible resize handle and exposes range semantics. */}
                    <div
                      aria-label="Resize details"
                      aria-orientation="vertical"
                      aria-valuemax={inspectorMaxWidth}
                      aria-valuemin={MIN_INSPECTOR_WIDTH}
                      aria-valuenow={renderedInspectorWidth}
                      className="electron-no-drag group absolute inset-y-0 left-0 z-40 w-2 cursor-col-resize touch-none outline-none"
                      data-inspector-resizer=""
                      data-resizing={inspectorResizing ? "true" : "false"}
                      onDoubleClick={() => {
                        setInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
                        localStorage.setItem(INSPECTOR_WIDTH_KEY, String(DEFAULT_INSPECTOR_WIDTH));
                      }}
                      onKeyDown={(event) => {
                        let next = renderedInspectorWidth;
                        if (event.key === "ArrowLeft") next += 16;
                        else if (event.key === "ArrowRight") next -= 16;
                        else if (event.key === "Home") next = MIN_INSPECTOR_WIDTH;
                        else if (event.key === "End") next = inspectorMaxWidth;
                        else return;
                        event.preventDefault();
                        updateInspectorWidth(next);
                        localStorage.setItem(
                          INSPECTOR_WIDTH_KEY,
                          String(clampInspectorWidth(next, viewportWidth, effectiveSidebarWidth))
                        );
                      }}
                      onPointerCancel={(event) => finishInspectorResize(event.currentTarget, true)}
                      onPointerDown={(event) => {
                        if (event.button !== 0) return;
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        inspectorResizeSessionRef.current = {
                          pointerId: event.pointerId,
                          startX: event.clientX,
                          startWidth: renderedInspectorWidth,
                          width: renderedInspectorWidth,
                          shouldClose: false,
                          cursor: document.body.style.cursor,
                          userSelect: document.body.style.userSelect,
                        };
                        setInspectorResizing(true);
                        document.body.style.cursor = "col-resize";
                        document.body.style.userSelect = "none";
                      }}
                      onPointerMove={(event) => {
                        const session = inspectorResizeSessionRef.current;
                        if (!session || session.pointerId !== event.pointerId) return;
                        const next = resizeInspector(
                          session.startWidth,
                          session.startX,
                          event.clientX
                        );
                        session.shouldClose = next.shouldClose;
                        const width = previewInspectorWidth(next.width);
                        event.currentTarget.setAttribute("aria-valuenow", String(width));
                      }}
                      onPointerUp={(event) => finishInspectorResize(event.currentTarget)}
                      role="separator"
                      tabIndex={0}
                    >
                      <span
                        className={cn(
                          "absolute inset-y-0 left-0 w-[0.5px] bg-divider transition-colors duration-150 ease-out group-hover:bg-divider-hover group-focus-visible:bg-divider-hover motion-reduce:transition-none",
                          inspectorResizing && "!bg-divider-active"
                        )}
                      />
                    </div>
                    {visibleDetailsOpen && selected && (
                      <div className="absolute inset-0">
                        <Suspense fallback={null}>
                          <Inspector
                            active
                            botById={index.botById}
                            channel={selected}
                            libraryRevision={index.messagesByChannel.get(selected.id)?.at(-1)?.id}
                            computerHandoff={
                              computerHandoff?.botId === selected.members[0]?.botId
                                ? computerHandoff
                                : null
                            }
                            key={selected.id}
                            screenEnabled={Boolean(
                              selected.kind === "bot_dm" &&
                                enabledScreenIds.has(selected.members[0]?.botId ?? "")
                            )}
                            mode={inspectorMode}
                            onEnableScreen={enableScreen}
                            onFinishComputerHandoff={() => setComputerHandoff(null)}
                            onModeChange={setInspectorMode}
                            onOpenTeam={openInspectorBot}
                            onRetryBot={retryInspectorBot}
                            onSetGroupAvatar={setChannelAvatar}
                            onSetMembers={setChannelMembers}
                            onUpdateGroupProfile={updateGroupProfile}
                            onOpenRoutine={(routineId, trigger) =>
                              setRoutineOpenTarget({ channelId: selected.id, routineId, trigger })
                            }
                            focusRoutinesRequest={routineSectionTarget?.channelId === selected.id ? routineSectionTarget.nonce : undefined}
                            onRoutineSectionFocused={clearRoutineSectionTarget}
                            onDraftRoutinePrompt={(content) => {
                              setTransferredDraft({
                                channelId: selected.id,
                                draft: { id: crypto.randomUUID(), content, attachments: [] },
                              });
                              if (detailsOverlay) setDetailsOpen(false);
                            }}
                            onUpdateBot={updateInspectorBot}
                            onBotAction={handleStandardBotRowAction}
                          />
                        </Suspense>
                      </div>
                    )}
                  </div>
                </section>
              </div>
            ) : (
              <div className="grid flex-1 place-items-center text-sm text-muted-foreground">
                {snapshot.bots.length === 0 ? (
                  <div className="flex flex-col items-center gap-3">
                    <span>Bots do the work in OpenTeam. Create one to get started.</span>
                    <Button onClick={openNewBot} size="sm">
                      Create a bot
                    </Button>
                  </div>
                ) : (
                  "Choose a chat, or press + to create a bot."
                )}
              </div>
            )}
            </AttachmentComposerProvider>
            </AttachmentStageChannel>
          </section>

          {routineOpenTarget && selected?.id === routineOpenTarget.channelId && (
            <Suspense fallback={null}>
              <RoutineDialog
                key={routineOpenTarget.routineId}
                routineId={routineOpenTarget.routineId}
                trigger={routineOpenTarget.trigger}
                onClose={() => setRoutineOpenTarget(null)}
                onConnectWebhook={() => openWebhookDelivery(routineOpenTarget)}
                onEdit={(content) => {
                  setTransferredDraft({
                    channelId: routineOpenTarget.channelId,
                    draft: { id: crypto.randomUUID(), content, attachments: [] },
                  });
                  if (detailsOverlay) setDetailsOpen(false);
                }}
              />
            </Suspense>
          )}

          {newBotPicker && (
            <Suspense fallback={null}>
              <NewBotDialog
                key={newChatDraft}
                onOpenChange={setNewBotPicker}
                onCreateBot={(input) => createNewBot(input, transferredDraft?.channelId === null ? transferredDraft.draft : undefined)}
              />
            </Suspense>
          )}
          <MessagesGrantsPrompt />
          {loadedSurfaces.current.dialogs && (
            <Suspense fallback={null}>
              <DesktopDialogs
                deleteBotTarget={deleteBotTarget}
                deleteGroupTarget={deleteGroupTarget}
                onConfirmDeleteBot={confirmDeleteBot}
                onConfirmDeleteGroup={confirmDeleteGroup}
                onDeleteBotOpenChange={(open) => !open && setDeleteBotTarget(null)}
                onDeleteGroupOpenChange={(open) => !open && setDeleteGroupTarget(null)}
                onTranscriptOpenChange={(open) => !open && setRowTranscript(null)}
                rowTranscript={rowTranscript}
              />
            </Suspense>
          )}
          {loadedSurfaces.current.search && (
            <Suspense fallback={null}>
              <SearchDialog
                actions={searchActions}
                botById={index.botById}
                channelById={index.channelById}
                onOpenChange={setSearchOpen}
                onSelectResult={selectSearchResult}
                open={searchOpen}
              />
            </Suspense>
          )}
          {loadedSurfaces.current.settings && (
            <Suspense fallback={null}>
              <SidebarBotOrderContext.Provider value={sidebarBotOrder}>
                <SettingsPanel
                  memoryImport={{ bots: snapshot.bots, onImported: (bot) => {
                    returnToWebhookRoutine.current = null;
                    changeSettingsOpen(false);
                    openCallChat(bot);
                  } }}
                  onOpenChange={changeSettingsOpen}
                  open={settingsOpen}
                  target={settingsTarget}
                  onWebhookReady={() => { if (returnToWebhookRoutine.current) changeSettingsOpen(false); }}
                />
              </SidebarBotOrderContext.Provider>
            </Suspense>
          )}
          {loadedSurfaces.current.plugins && (
            <Suspense fallback={null}>
              <PluginDialog
                onOpenChange={setPluginsOpen}
                open={pluginsOpen}
                target={pluginTarget}
                updateKeys={pluginUpdateKeys}
              />
            </Suspense>
          )}
          {loadedSurfaces.current.about && (
            <Suspense fallback={null}>
              <AboutPanel onOpenChange={setAboutOpen} open={aboutOpen} />
            </Suspense>
          )}
          {asyncTasksBot && (
            <Suspense fallback={null}>
              <AsyncTasksPanel
                bot={asyncTasksBot}
                onClose={() => setAsyncTasksBotId(null)}
                tasks={asyncTasks}
              />
            </Suspense>
          )}
        </main>
      </TooltipProvider>
    </BotAvatarActivityProvider>
  );
}
