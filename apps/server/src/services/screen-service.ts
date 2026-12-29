import { formPreparationFailureMessage, userFormPreparationRefusal, type UserForm } from "@openteam/contracts";
import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { ApiError, type ScreenActionInput, type ScreenClipboardInput, type ScreenClipboardView, type ScreenStatusView } from "@openteam/contracts";
import type { PrismaClient } from "@openteam/db";
import { Effect } from "effect";

interface ComputerScreenStatus {
  botId: string;
  state: "starting" | "ready" | "failed";
  width: number;
  height: number;
  display: number;
  viewerPort: number;
  viewerPassword: string;
  humanTakeover: boolean;
  controlSession?: { id: string; generation: number } | null;
  controlPending?: boolean;
  agentInputPaused: boolean;
  apps: Array<"chromium" | "thunar" | "terminal">;
  browserProfileScope: "computer";
  browserSessionScope: "computer";
  browserSessionMechanism: "shared-profiles";
  browserStateCoverage: ScreenStatusView["browserStateCoverage"];
  browserTargetRouting: "bot-owned-tabs";
  error: string | null;
}

type ComputerFetch = (path: string, init: RequestInit) => Promise<Response>;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

export const screenViewerUrl = (
  host: string,
  viewerPort: number,
  viewerPassword: string
): string => {
  const query = new URLSearchParams({
    autoconnect: "true",
    resize: "scale",
    path: "websockify",
  });
  const credential = new URLSearchParams({ password: viewerPassword });
  return `http://${host}:${viewerPort}/openteam.html?${query}#${credential}`;
};

/** The host refused to show a form; the message is the model-facing, status-only result. */
export class UserFormRefusal extends Error {}

export class ScreenService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly agentDataRoot: string,
    private readonly screenViewerHost: string,
    private readonly computerFetch: ComputerFetch,
    private readonly computerUrl = "http://127.0.0.1:8790"
  ) {}

  async vncEndpoint(botId: string): Promise<{ url: string; password: string }> {
    const bot = await this.requireActiveBot(botId);
    // viewer=1 starts the desktop's VNC viewer, which the computer runs only for these connections.
    const response = await this.computerFetch(
      `/v1/screens/${bot.id}?cwd=${encodeURIComponent(bot.defaultDirectory)}&viewer=1`, { method: "GET" }
    );
    if (!response.ok) throw new ApiError(503, "screen_unavailable", "Computer is unavailable");
    const status = await response.json() as ComputerScreenStatus;
    if (status.state !== "ready" || !Number.isInteger(status.viewerPort) ||
      status.viewerPort < 6200 || status.viewerPort > 6299 || !status.viewerPassword)
      throw new ApiError(503, "screen_unavailable", "Computer is not ready");
    const url = new URL(this.computerUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.port = String(status.viewerPort);
    url.pathname = "/websockify";
    url.search = "";
    url.hash = "";
    return { url: url.toString(), password: status.viewerPassword };
  }

  async userFormAction(
    botId: string,
    formId: string,
    action: "prepare" | "prefill" | "submit" | "dismiss",
    input: unknown
  ) {
    await this.requireActiveBot(botId);
    const response = await this.computerFetch(
      `/v1/user-forms/${encodeURIComponent(botId)}/${encodeURIComponent(formId)}/${action}`,
      {
        method: "POST",
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(60_000),
      }
    );
    if (!response.ok) {
      const body = action === "prepare" ? await response.json().catch(() => undefined) : undefined;
      const form = action === "prepare" ? (input as { form?: UserForm } | undefined)?.form : undefined;
      const refusal = form && userFormPreparationRefusal(form, body);
      if (refusal) throw new UserFormRefusal(refusal);
      const diagnostic = formPreparationFailureMessage(body);
      throw new ApiError(
        409,
        diagnostic ? "form_preflight_failed" : "form_host_unavailable",
        diagnostic ?? "The form could not be processed on the computer. No values were put in the conversation. Check the browser and retry."
      );
    }
    return response.json();
  }

  status = (botId: string) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.prisma.bot.findUnique({ where: { id: botId } });
        if (!bot || bot.status === "archived") {
          throw new ApiError(404, "bot_not_found", "Bot not found");
        }
        if (bot.status !== "active") {
          return this.pendingView(bot.id, bot.status === "failed" ? "failed" : "starting");
        }
        const response = await this.computerFetch(
          `/v1/screens/${bot.id}?cwd=${encodeURIComponent(bot.defaultDirectory)}`,
          { method: "GET" }
        );
        if (!response.ok) throw new ApiError(503, "screen_unavailable", await response.text());
        return this.toView(bot.id, (await response.json()) as ComputerScreenStatus);
      },
      catch: ScreenService.toError,
    });

  frame = (botId: string) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.requireActiveBot(botId);
        const response = await this.computerFetch(
          `/v1/screens/${bot.id}/frame?cwd=${encodeURIComponent(bot.defaultDirectory)}`,
          { method: "GET", signal: AbortSignal.timeout(15_000) }
        );
        if (!response.ok) throw new ApiError(503, "screen_unavailable", await response.text());
        return {
          bytes: await response.arrayBuffer(),
          contentType: response.headers.get("content-type") ?? "image/png",
        };
      },
      catch: ScreenService.toError,
    });

  avatar = (botId: string) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.prisma.bot.findUnique({
          where: { id: botId },
          select: { avatarPath: true },
        });
        if (!bot?.avatarPath) throw new ApiError(404, "avatar_not_found", "Bot has no avatar");
        const path = await realpath(bot.avatarPath).catch(() => null);
        const expectedRoot = await realpath(join(this.agentDataRoot, "agents", botId)).catch(
          () => null
        );
        const difference = path && expectedRoot ? relative(expectedRoot, path) : "..";
        if (
          !path ||
          difference === "" ||
          difference === ".." ||
          difference.startsWith(`..${sep}`)
        ) {
          throw new ApiError(404, "avatar_not_found", "Bot avatar is unavailable");
        }
        const contentType = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".gif": "image/gif",
          ".svg": "image/svg+xml",
        }[extname(path).toLowerCase()];
        if (!contentType) {
          throw new ApiError(404, "avatar_not_found", "Bot avatar is unavailable");
        }
        const before = await lstat(path).catch(() => null);
        if (!before?.isFile() || before.isSymbolicLink() || before.size > MAX_AVATAR_BYTES) {
          throw new ApiError(404, "avatar_not_found", "Bot avatar is unavailable");
        }
        const bytes = await readFile(path);
        const after = await lstat(path).catch(() => null);
        if (
          !after?.isFile() ||
          after.isSymbolicLink() ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs
        ) {
          throw new ApiError(404, "avatar_not_found", "Bot avatar is unavailable");
        }
        return { bytes, contentType };
      },
      catch: ScreenService.toError,
    });

  stream = (botId: string, signal: AbortSignal) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.requireActiveBot(botId);
        const startup = new AbortController();
        const deadline = setTimeout(() => startup.abort(), 20_000);
        try {
          const response = await this.computerFetch(
            `/v1/screens/${bot.id}/stream?cwd=${encodeURIComponent(bot.defaultDirectory)}`,
            { method: "GET", signal: AbortSignal.any([signal, startup.signal]) }
          );
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new ApiError(
              response.status === 404 ? 501 : 503,
              "screen_unavailable",
              "Computer video is unavailable"
            );
          }
          return response.body;
        } finally {
          clearTimeout(deadline);
        }
      },
      catch: ScreenService.toError,
    });

  action = (botId: string, input: ScreenActionInput, control?: { controlId?: string; generation?: number }) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.requireActiveBot(botId);
        const response = await this.computerFetch(`/v1/screens/${bot.id}/actions`, {
          method: "POST",
          body: JSON.stringify({ cwd: bot.defaultDirectory, input, ...(control?.controlId ? { control } : {}) }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          throw new ApiError(409, "screen_action_rejected", await response.text());
        }
        return this.toView(bot.id, (await response.json()) as ComputerScreenStatus);
      },
      catch: ScreenService.toError,
    });

  clipboard = (botId: string, input: ScreenClipboardInput, signal?: AbortSignal, control?: { controlId?: string; generation?: number }) =>
    Effect.tryPromise({
      try: async () => {
        const bot = await this.requireActiveBot(botId);
        const response = await this.computerFetch(`/v1/screens/${bot.id}/clipboard`, {
          method: "POST",
          body: JSON.stringify({ cwd: bot.defaultDirectory, input, ...(control?.controlId ? { control } : {}) }),
          signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
        });
        if (!response.ok) {
          throw new ApiError(response.status === 404 ? 501 : 409, "screen_clipboard_rejected",
            response.status === 404 ? "Update your OpenTeam server to use clipboard sharing." : "The computer clipboard operation failed. Check the screen before trying again.");
        }
        return await response.json() as ScreenClipboardView;
      },
      catch: ScreenService.toError,
    });

  /** Called for input packets, not frames; avoid DB queries and desktop health probes per mouse move. */
  async viewerMayInput(botId: string, control: { controlId?: string; generation?: number }): Promise<boolean> {
    const response = await this.computerFetch(`/v1/screens/${botId}/control`, {
      method: "POST", body: JSON.stringify(control), signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    return ((await response.json()) as { allowed?: boolean }).allowed === true;
  }

  takeover = (botId: string, active: boolean, renew = false,
    control?: { controlId?: string; generation?: number; force?: boolean }) =>
    this.updateControl(botId, "takeover", { active, ...(renew ? { renew: true } : {}), ...control });

  /** The VNC proxy saw the user operate the computer; this resets the five-minute idle release. */
  reportActivity = (botId: string) =>
    this.updateControl(botId, "takeover", { active: true, renew: true, activity: true });

  pause = (botId: string, paused: boolean) => this.updateControl(botId, "pause", { paused });

  private async requireActiveBot(botId: string) {
    const bot = await this.prisma.bot.findUnique({ where: { id: botId } });
    if (!bot || bot.status !== "active") {
      throw new ApiError(404, "bot_not_found", "Active bot not found");
    }
    return bot;
  }

  private pendingView(botId: string, state: "starting" | "failed"): ScreenStatusView {
    return {
      botId,
      state,
      width: 1280,
      height: 800,
      display: -1,
      viewerUrl: "",
      humanTakeover: false,
      agentInputPaused: false,
      apps: ["chromium", "thunar", "terminal"],
      browserProfileScope: "computer",
      browserSessionScope: "computer",
      browserSessionMechanism: "shared-profiles",
      browserStateCoverage: [
        "cookies",
        "local-storage",
        "indexed-db",
        "service-workers",
        "cache-storage",
        "extensions",
        "saved-passwords",
        "client-certificates",
        "settings",
        "bookmarks",
        "history",
      ],
      browserTargetRouting: "bot-owned-tabs",
    };
  }

  private toView(botId: string, status: ComputerScreenStatus): ScreenStatusView {
    return {
      botId,
      state: status.state,
      width: status.width,
      height: status.height,
      display: status.display,
      viewerUrl: screenViewerUrl(this.screenViewerHost, status.viewerPort, status.viewerPassword),
      humanTakeover: status.humanTakeover,
      controlSession: status.controlSession ?? null,
      controlPending: status.controlPending ?? false,
      agentInputPaused: status.agentInputPaused,
      apps: status.apps,
      browserProfileScope: status.browserProfileScope,
      browserSessionScope: status.browserSessionScope,
      browserSessionMechanism: status.browserSessionMechanism,
      browserStateCoverage: status.browserStateCoverage,
      browserTargetRouting: status.browserTargetRouting,
    };
  }

  private updateControl(
    botId: string,
    endpoint: "takeover" | "pause",
    input: { active: boolean; renew?: boolean; activity?: boolean; controlId?: string; generation?: number; force?: boolean } | { paused: boolean }
  ) {
    return Effect.tryPromise({
      try: async () => {
        const bot = await this.requireActiveBot(botId);
        const response = await this.computerFetch(`/v1/screens/${bot.id}/${endpoint}`, {
          method: "POST",
          body: JSON.stringify({ cwd: bot.defaultDirectory, ...input }),
        });
        if (!response.ok) {
          throw new ApiError(409, "screen_control_rejected", await response.text());
        }
        return this.toView(bot.id, (await response.json()) as ComputerScreenStatus);
      },
      catch: ScreenService.toError,
    });
  }

  private static toError(error: unknown) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
