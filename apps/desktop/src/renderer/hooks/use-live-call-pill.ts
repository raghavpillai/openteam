import type { BotView } from "@openteam/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { endLiveCall, liveCallLevels, liveCallState, setLiveCallMuted, subscribeLiveCall } from "../lib/live/live-call";

/** How long a result that has just landed is called out, as on the call's bar. */
const LANDED_MS = 8000;
/** How often the pill hears how loud the call is, while it is up. */
const LEVELS_MS = 50;

/**
 * This window's half of the call's floating pill (src/main/live-call-pill.ts), which is shown while OpenTeam isn't
 * the window in use. The call lives here: this reports it, and does what the pill's buttons ask.
 */
function useLiveCallPill(bots: readonly BotView[], onOpenChat: (bot: BotView) => void) {
  const bridge = window.openteam?.livePill;
  const call = useSyncExternalStore(subscribeLiveCall, liveCallState, liveCallState);
  const on = call.status === "connecting" || call.status === "live" || call.status === "reconnecting";
  const bot = on ? bots.find((candidate) => candidate.id === call.botId) : undefined;

  // The bot object is new with every snapshot: effects read the latest one from here and are keyed by what they use.
  const latest = useRef({ bot, onOpenChat });
  latest.current = { bot, onOpenChat };

  // A custom avatar is an authenticated resource, so the pill is given a small copy.
  const [avatar, setAvatar] = useState<{ key: string; url: string } | null>(null);
  const avatarKey = bot?.hasAvatar ? `${bot.id}:${bot.updatedAt}` : null;
  useEffect(() => {
    const of = latest.current.bot;
    if (!bridge || !of || !avatarKey) return;
    let current = true;
    void import("../lib/screenbot-bridge")
      .then(({ avatarDataUrl }) => avatarDataUrl(of))
      .then((url) => { if (current && url) setAvatar({ key: avatarKey, url }); }, () => undefined);
    return () => { current = false; };
  }, [bridge, avatarKey]);

  const working = call.work.filter((work) => work.landedAt === null).length;
  const landedAt = call.work.reduce((latest, work) => Math.max(latest, work.landedAt ?? 0), 0);
  const [now, setNow] = useState(() => Date.now());
  const landed = landedAt > 0 && now - landedAt < LANDED_MS;
  useEffect(() => {
    if (!landedAt) return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, landedAt + LANDED_MS - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [landedAt]);

  const avatarDataUrl = avatar && avatar.key === avatarKey ? avatar.url : undefined;
  useEffect(() => {
    if (!bridge) return;
    bridge.publish(
      on
        ? {
            status: call.status as "connecting" | "live" | "reconnecting",
            botName: bot?.name ?? call.botName ?? "Call",
            color: bot?.color ?? "",
            icon: bot?.icon ?? "",
            ...(avatarDataUrl ? { avatarDataUrl } : {}),
            startedAt: call.startedAt,
            muted: call.muted,
            working,
            landed,
          }
        : null
    );
  }, [bridge, on, call.status, call.botName, call.startedAt, call.muted, bot?.name, bot?.color, bot?.icon, avatarDataUrl, working, landed]);
  // This window going away takes the call with it.
  useEffect(() => () => bridge?.publish(null), [bridge]);

  useEffect(() => {
    if (!bridge) return;
    let levels: ReturnType<typeof setInterval> | null = null;
    const stopActions = bridge.onAction((action) => {
      if (action === "mute") setLiveCallMuted(!liveCallState().muted);
      else if (action === "end") endLiveCall();
      else if (latest.current.bot) latest.current.onOpenChat(latest.current.bot);
    });
    const stopVisible = bridge.onVisible((visible) => {
      if (levels) clearInterval(levels);
      levels = visible === true
        ? setInterval(() => {
            const { voice, mic } = liveCallLevels();
            bridge.levels(voice, mic);
          }, LEVELS_MS)
        : null;
    });
    return () => {
      stopActions();
      stopVisible();
      if (levels) clearInterval(levels);
    };
  }, [bridge]);
}

/**
 * The pill's link to the call, as a component of its own that draws nothing: the call's state changes with every
 * word said, and held by the app's root that would re-render the whole app several times a second.
 */
export function LiveCallPillLink({ bots, onOpenChat }: { bots: readonly BotView[]; onOpenChat: (bot: BotView) => void }) {
  useLiveCallPill(bots, onOpenChat);
  return null;
}
