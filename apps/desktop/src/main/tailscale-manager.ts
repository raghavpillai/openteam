import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  funnelPorts,
  isWebhookHostname,
  type DesktopTailscaleStatus,
  type DesktopWebhookIngressStatus,
  type RemoteAccessRequest,
  type TailscaleStatus,
  type WebhookIngressStatus,
} from "@openteam/contracts/tailscale";
import { safeErrorMessage } from "@openteam/product-core/redaction";
import { canManageLocalInstallation, readManagedInstallation } from "./local-installation";

export function tailscaleRequest(value: unknown): RemoteAccessRequest {
  if (!value || typeof value !== "object") throw new Error("Invalid Tailscale request");
  const r = value as Record<string, unknown>;
  if (
    typeof r.serverUrl !== "string" ||
    r.serverUrl.length > 2048 ||
    !["status", "enable", "disable"].includes(String(r.action))
  )
    throw new Error("Invalid Tailscale request");
  const url = new URL(r.serverUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error("Invalid server URL");
  if (
    r.httpsPort !== undefined &&
    (typeof r.httpsPort !== "string" ||
      !/^\d+$/.test(r.httpsPort) ||
      Number(r.httpsPort) < 1 ||
      Number(r.httpsPort) > 65535)
  )
    throw new Error("HTTPS port must be between 1 and 65535");
  if (
    r.sshHost !== undefined &&
    (typeof r.sshHost !== "string" || !/^[a-z0-9][a-z0-9._-]{0,252}$/i.test(r.sshHost))
  )
    throw new Error("Enter an SSH host alias from your SSH configuration.");
  const request = {
    serverUrl: url.origin,
    action: r.action as RemoteAccessRequest["action"],
    ...(r.sshHost ? { sshHost: r.sshHost as string } : {}),
    ...(r.httpsPort !== undefined ? { httpsPort: String(Number(r.httpsPort)) } : {}),
  };
  if (r.provider === "funnel") {
    if (request.httpsPort && !funnelPorts.some((port) => port === request.httpsPort))
      throw new Error("Choose a Funnel port of 443, 8443, or 10000.");
    return { ...request, provider: "funnel" };
  }
  if (r.provider === "cloudflare") {
    if (
      r.hostname !== undefined &&
      (typeof r.hostname !== "string" || !isWebhookHostname(r.hostname))
    )
      throw new Error("Enter the Cloudflare published hostname.");
    if (
      r.token !== undefined &&
      (request.action !== "enable" ||
        typeof r.token !== "string" ||
        !/^[a-z0-9_+/=-]{32,4096}$/i.test(r.token))
    )
      throw new Error("Enter the Cloudflare Tunnel token from the Cloudflare dashboard.");
    return {
      ...request,
      provider: "cloudflare",
      hostname: r.hostname as string | undefined,
      token: r.token as string | undefined,
    };
  }
  if (r.provider !== undefined && r.provider !== "serve")
    throw new Error("Invalid remote access provider");
  return request;
}

/** Only mutate a local installation that matches the connected server. */
export function canManageTailscale(
  serverUrl: string,
  installation: ReturnType<typeof readManagedInstallation>
): boolean {
  if (canManageLocalInstallation(serverUrl, installation)) return true;
  if (!installation) return false;
  try {
    const env = readFileSync(join(installation.directory, ".env"), "utf8");
    const configured = env
      .match(/^OPENTEAM_PUBLIC_URL=(.+)$/m)?.[1]
      ?.trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    return !!configured && new URL(configured).origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

function parseServeStatus(output: string): TailscaleStatus {
  const status = JSON.parse(output) as TailscaleStatus;
  if (
    typeof status.enabled !== "boolean" ||
    typeof status.publicUrl !== "string" ||
    typeof status.backendUrl !== "string" ||
    typeof status.httpsPort !== "string" ||
    !["matching", "missing", "conflict", "unavailable", "disabled"].includes(status.route)
  )
    throw new Error("The host CLI returned invalid Tailscale status. Update OpenTeam and retry.");
  return status;
}

function parseWebhookStatus(output: string): WebhookIngressStatus {
  const status = JSON.parse(output) as WebhookIngressStatus;
  if (
    typeof status.supported !== "boolean" ||
    ![status.funnel, status.cloudflare].every(
      (tunnel) =>
        tunnel &&
        typeof tunnel.enabled === "boolean" &&
        typeof tunnel.verified === "boolean" &&
        (tunnel.publicUrl === null || typeof tunnel.publicUrl === "string") &&
        (tunnel.issue === null || typeof tunnel.issue === "string")
    )
  )
    throw new Error("The host CLI returned invalid webhook status. Update OpenTeam and retry.");
  return status;
}

export class TailscaleManager {
  private busy = false;
  constructor(
    private readonly options: {
      executablePath: string;
      cliPath: string;
      environment?: NodeJS.ProcessEnv;
      run?: (args: string[], environment: NodeJS.ProcessEnv, stdin?: string) => Promise<string>;
      runSsh?: (args: string[], environment: NodeJS.ProcessEnv, stdin?: string) => Promise<string>;
    }
  ) {}

  async request(value: unknown): Promise<DesktopTailscaleStatus | DesktopWebhookIngressStatus> {
    const request = tailscaleRequest(value);
    const environment = this.options.environment ?? process.env;
    const installation = readManagedInstallation(environment);
    if (!request.sshHost && !canManageTailscale(request.serverUrl, installation)) {
      if (request.action !== "status")
        throw new Error(
          "Run openteam tailscale on the server host. This app cannot manage that installation locally."
        );
      return {
        canManage: false,
        status: null,
        message: "Connect to the server over SSH to manage remote access from this app.",
      };
    }
    const changing = request.action !== "status";
    if (changing && this.busy)
      throw new Error("A remote access operation is already running. Wait for it to finish.");
    if (changing) this.busy = true;
    try {
      const env = {
        ...environment,
        ELECTRON_RUN_AS_NODE: "1",
        PATH: [
          environment.PATH,
          "/usr/local/bin",
          "/opt/homebrew/bin",
          "/Applications/Tailscale.app/Contents/MacOS",
          "/Applications/Docker.app/Contents/Resources/bin",
          "/usr/bin",
          "/bin",
        ]
          .filter(Boolean)
          .join(delimiter),
      };
      const run = (args: string[], stdin?: string) => {
        if (request.sshHost) {
          const sshArgs = [
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ConnectTimeout=8",
            "--",
            request.sshHost,
            'PATH="$HOME/.local/bin:$PATH" openteam',
            ...args,
            "--json",
          ];
          return this.options.runSsh
            ? this.options.runSsh(sshArgs, env, stdin)
            : execute("ssh", sshArgs, env, stdin);
        }
        const localArgs = [
          this.options.cliPath,
          ...args.slice(0, 2),
          "--dir",
          installation!.directory,
          "--json",
          ...args.slice(2),
        ];
        return this.options.run
          ? this.options.run(localArgs, env, stdin)
          : execute(this.options.executablePath, localArgs, env, stdin);
      };
      const webhook = request.provider === "cloudflare" || request.provider === "funnel";
      const serveStatus = request.sshHost
        ? parseServeStatus(await run(["tailscale", "status"]))
        : null;
      if (serveStatus) {
        const configured = new URL(serveStatus.publicUrl || serveStatus.backendUrl);
        if (configured.origin !== request.serverUrl)
          throw new Error(
            `This SSH host reports ${configured.origin} as its OpenTeam address. Connect the app to that address or check the SSH alias.`
          );
        if (!webhook && !changing) return { canManage: true, status: serveStatus, message: null };
      }
      const args = [webhook ? "webhooks" : "tailscale", request.action];
      if (webhook && changing) args.push("--provider", request.provider);
      if (request.action === "enable" && request.httpsPort && request.provider !== "cloudflare")
        args.push("--https-port", request.httpsPort);
      const cloudflare =
        request.provider === "cloudflare" && request.action === "enable" ? request : null;
      if (cloudflare?.hostname) args.push("--hostname", cloudflare.hostname);
      if (cloudflare?.token) args.push("--token-stdin");
      const output = await run(args, cloudflare?.token);
      return webhook
        ? { canManage: true, status: parseWebhookStatus(output), message: null }
        : { canManage: true, status: parseServeStatus(output), message: null };
    } finally {
      if (changing) this.busy = false;
    }
  }
}

function execute(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { env, timeout: 300_000, maxBuffer: 256 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        // Exit 2 can carry a valid status with a provider still waiting for DNS.
        if (error && !(Number(error.code) === 2 && stdout.trim().startsWith("{"))) {
          const detail = stderr.slice(-8000) || error.message;
          reject(
            new Error(
              safeErrorMessage(new Error(stdin ? detail.replaceAll(stdin, "[redacted]") : detail))
            )
          );
        } else resolve(stdout);
      }
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin);
  });
}
