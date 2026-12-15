import {
  ChevronLeft,
  Copy,
  LockKeyhole,
  Monitor,
  Network,
  SlidersHorizontal,
  Webhook,
} from "lucide-react";
import { type ReactNode, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { WebhookIngressStatus } from "@openteam/contracts/tailscale";
import { API_BASE } from "../../../client/http";
import { useServerUpdateStatus } from "../../../hooks/use-server-update-status";
import type { SettingsAnchor } from "../../../lib/app-deep-links";
import { Button } from "../../ui/button";
import { AdvancedComputerSettings, MachineSettings } from "./machines";
import { preloadable } from "./preloadable";
import { TailscaleSettings, useTailscaleAccess } from "./tailscale";
import { ServerActivity } from "./server-activity";
import {
  SettingsGroup,
  SettingsLink,
  SettingsRow,
  SettingsPageButton,
  SkeletonText,
  settingsSecondaryButton,
} from "./ui";

const BrowserNetworkSettings = preloadable(() => import("./browser-network")).Component;
const WebhookTunnelSettings = preloadable(() =>
  import("./webhook-tunnels").then((module) => ({ default: module.WebhookTunnelSettings }))
).Component;

const pages = {
  server: { title: "Server" },
  webhooks: { title: "Webhooks", anchor: "webhook-delivery", icon: Webhook },
  remote: { title: "Remote access", anchor: "tailscale-https", icon: LockKeyhole },
  devices: { title: "Connected computers", icon: Monitor },
  network: { title: "Computer network", anchor: "browser-network", icon: Network },
  advanced: { title: "Advanced", icon: SlidersHorizontal },
} as const;

type Page = keyof typeof pages;
type Entry = {
  page: Page;
  returnFocus?: HTMLElement;
  focusSsh?: boolean;
};
type Movement = { from: Entry; direction: "forward" | "back"; restoreFocus?: HTMLElement };
const home: Entry = { page: "server" };

function ServerOverview({
  access,
  onOpen,
}: {
  access: ReturnType<typeof useTailscaleAccess>;
  onOpen: (page: Page) => void;
}) {
  const { status: server } = useServerUpdateStatus(window.openteam?.versions.app ?? null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const serve = access.result?.status;

  return (
    <>
      <SettingsGroup>
        <SettingsRow
          title="Connected server"
          description={
            <>
              <span className="break-all">{API_BASE}</span>
              {server?.currentVersion && <span> · v{server.currentVersion}</span>}
            </>
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-x-3.5 gap-y-1">
              <Button
                size="xs"
                variant="secondary"
                className={settingsSecondaryButton}
                aria-label="Copy server address"
                onClick={() =>
                  void navigator.clipboard.writeText(API_BASE).then(
                    () => setCopyStatus("copied"),
                    () => setCopyStatus("failed")
                  )
                }
              >
                <Copy aria-hidden="true" className="size-3" />
                {copyStatus === "copied" ? "Copied" : "Copy"}
              </Button>
              <SettingsLink anchor="server-update">View updates</SettingsLink>
            </div>
          }
          stackControl
        />
        {copyStatus === "failed" && (
          <p className="pb-2 text-xs text-destructive" role="alert">
            Could not copy the server address.
          </p>
        )}
        <ServerActivity />
      </SettingsGroup>
      {(["webhooks", "remote", "devices", "network", "advanced"] as const).map((page) => {
        const { title, icon: Icon } = pages[page];
        const serveStatus = serve?.verified
          ? "Tailscale Serve enabled"
          : "Tailscale Serve needs attention";
        return (
          <SettingsGroup key={page}>
            <SettingsPageButton
              title={title}
              icon={<Icon className="size-4" />}
              description={
                page === "advanced"
                  ? "Manual bridge connections and bot display size"
                  : page === "remote" && serve?.enabled
                    ? serveStatus
                    : undefined
              }
              onOpen={() => onOpen(page)}
            />
          </SettingsGroup>
        );
      })}
    </>
  );
}

export default function ServerSettings({
  target,
  homeRequest = 0,
  onWebhookReady,
}: {
  target?: { anchor: SettingsAnchor; nonce: number } | null;
  homeRequest?: number;
  onWebhookReady?: () => void;
}) {
  const access = useTailscaleAccess();
  const [tunnels, setTunnels] = useState<WebhookIngressStatus | null>(null);
  const [{ stack, move }, setNavigation] = useState<{ stack: Entry[]; move?: Movement }>({
    stack: [home],
  });
  const current = stack.at(-1)!;
  const lastHomeRequest = useRef(homeRequest);
  const viewport = useRef<HTMLDivElement>(null);
  const animations = useRef<Animation[]>([]);

  function openPage(from: Page, destination: Entry) {
    const focus = document.activeElement;
    const returnFocus =
      focus instanceof HTMLElement && focus.closest("[data-server-page]") ? focus : undefined;
    const entry = { ...destination, returnFocus };
    setNavigation((navigation) => {
      const previous = navigation.stack.at(-1)!;
      if (previous.page !== from || previous.page === destination.page) return navigation;
      return {
        stack: [...navigation.stack, entry],
        move: { from: previous, direction: "forward" },
      };
    });
  }

  function back() {
    setNavigation((navigation) => {
      const previous = navigation.stack.at(-1)!;
      if (navigation.stack.length === 1) return navigation;
      return {
        stack: navigation.stack.slice(0, -1),
        move: { from: previous, direction: "back", restoreFocus: previous.returnFocus },
      };
    });
  }

  useLayoutEffect(() => {
    const entry = (["webhooks", "remote", "network"] as const).find(
      (page) => pages[page].anchor === target?.anchor
    );
    if (!entry) return;
    setNavigation((navigation) => {
      const previous = navigation.stack.at(-1)!;
      if (previous.page === entry) return { stack: [home, previous] };
      return { stack: [home, { page: entry }], move: { from: previous, direction: "forward" } };
    });
  }, [target]);

  useLayoutEffect(() => {
    if (lastHomeRequest.current === homeRequest) return;
    lastHomeRequest.current = homeRequest;
    setNavigation((navigation) => {
      const previous = navigation.stack.at(-1)!;
      return previous.page === "server"
        ? navigation
        : { stack: [home], move: { from: previous, direction: "back" } };
    });
  }, [homeRequest]);

  useLayoutEffect(
    () => () => {
      for (const animation of animations.current) animation.cancel();
    },
    []
  );

  useLayoutEffect(() => {
    const pageElement = (page: Page) =>
      viewport.current?.querySelector<HTMLElement>(`[data-server-page="${page}"]`);
    const outgoing = move && pageElement(move.from.page);
    const incoming = pageElement(current.page);
    // An immediate reversal starts at the panes' current positions.
    const position = (element: HTMLElement) => {
      if (
        !animations.current.some(
          (animation) => (animation.effect as KeyframeEffect).target === element
        )
      )
        return null;
      const { transform, opacity } = getComputedStyle(element);
      return { transform, opacity };
    };
    const fromPosition = outgoing ? position(outgoing) : null;
    const toPosition = incoming ? position(incoming) : null;
    for (const animation of animations.current) animation.cancel();
    animations.current = [];
    if (!move || !incoming || !outgoing) return;

    const focus =
      move.restoreFocus && incoming.contains(move.restoreFocus)
        ? move.restoreFocus
        : current.focusSsh
          ? incoming.querySelector<HTMLElement>('[aria-label="SSH host alias"]:not(:disabled)')
          : null;
    (focus ?? incoming.querySelector("h2"))?.focus({ preventScroll: true });
    const finish = () =>
      setNavigation((navigation) =>
        navigation.move === move ? { stack: navigation.stack } : navigation
      );
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }

    const forward = move.direction === "forward";
    const atRest = { transform: "none", opacity: 1 };
    const behind = { transform: "translateX(-24%)", opacity: 0.72 };
    const right = { transform: "translateX(100%)", opacity: 1 };
    const motion = {
      duration: 300,
      easing: "cubic-bezier(0.22, 0.75, 0.25, 1)",
      fill: "both",
    } as const;
    animations.current = [
      outgoing.animate([fromPosition ?? atRest, forward ? behind : right], motion),
      incoming.animate([toPosition ?? (forward ? right : behind), atRest], motion),
    ];
    void Promise.all(animations.current.map((animation) => animation.finished)).then(
      finish,
      () => {}
    );
  }, [move, current]);

  function content(entry: Entry): ReactNode {
    switch (entry.page) {
      case "server":
        return <ServerOverview access={access} onOpen={(page) => openPage("server", { page })} />;
      case "webhooks":
        return (
          <Suspense
            fallback={
              <SettingsGroup>
                <SettingsRow title={<SkeletonText size="title" width={142} />} />
              </SettingsGroup>
            }
          >
            <WebhookTunnelSettings
              canManage={!!access.result?.canManage}
              checkingAccess={!access.result && !!access.busy}
              sshHost={access.sshHost}
              servePort={access.result?.status?.enabled ? access.result.status.httpsPort : null}
              onConnect={
                window.openteam?.tailscale
                  ? () => openPage("webhooks", { page: "remote", focusSsh: true })
                  : undefined
              }
              status={tunnels}
              onStatusChange={setTunnels}
              onWebhookReady={onWebhookReady}
            />
          </Suspense>
        );
      case "remote":
        return <TailscaleSettings access={access} />;
      case "devices":
        return <MachineSettings />;
      case "network":
        return (
          <Suspense
            fallback={
              <SettingsGroup>
                <SettingsRow title={<SkeletonText size="title" width={142} />} />
              </SettingsGroup>
            }
          >
            <BrowserNetworkSettings />
          </Suspense>
        );
      case "advanced":
        return <AdvancedComputerSettings />;
    }
  }

  const rendered =
    move && !stack.some(({ page }) => page === move.from.page) ? [...stack, move.from] : stack;
  return (
    <div ref={viewport} className="relative isolate h-full overflow-clip">
      {rendered.map((entry, index) => {
        const { page } = entry;
        const active = page === current.page;
        const leaving = page === move?.from.page;
        const front = move && (move.direction === "forward" ? active : leaving);
        const definition = pages[page];
        const parent = rendered[index - 1];
        return (
          <section
            key={page}
            data-server-page={page}
            data-front={front || undefined}
            hidden={!active && !leaving}
            inert={!active}
            aria-label={definition.title}
            className="server-settings-page absolute inset-0 bg-[#fcfcfc] dark:bg-[#070707]"
          >
            <header className="flex min-h-[76px] shrink-0 items-center gap-2 px-8 pr-12 pt-1 max-[512px]:px-6 max-[512px]:pr-12">
              {parent && page !== "server" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="-ml-1.5 shrink-0 text-foreground-secondary"
                  aria-label={`Back to ${pages[parent.page].title}`}
                  title={`Back to ${pages[parent.page].title}`}
                  onClick={back}
                >
                  <ChevronLeft aria-hidden="true" className="size-4" />
                </Button>
              )}
              <h2
                tabIndex={-1}
                data-settings-anchor={"anchor" in definition ? definition.anchor : undefined}
                className="rounded-sm text-[17px] font-medium leading-6 tracking-[-0.018em] outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {definition.title}
              </h2>
            </header>
            <div className="bot-scrollbar min-h-0 flex-1 overflow-y-auto px-8 pb-8 max-[512px]:px-6">
              {content(entry)}
            </div>
          </section>
        );
      })}
    </div>
  );
}
