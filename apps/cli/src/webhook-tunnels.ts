import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  funnelPorts,
  isWebhookHostname,
  type WebhookIngressStatus,
  type WebhookTunnelProvider,
  type WebhookTunnelStatus,
} from "@openteam/contracts/tailscale";
import type { CliOptions } from "./arguments";
import {
  composeProfiles,
  installationExists,
  parseEnvironment,
  readManifest,
  removeEnvironmentValue,
  replaceEnvironmentValue,
  type InstallationPaths,
  writeFileAtomic,
} from "./config";
import { requireComposeProject, type ComposeProject } from "./docker";
import { CliError } from "./errors";
import type { CommandRunner } from "./process";
import { createTerminalPrompter } from "./setup";
import {
  configureTailscaleRoute,
  readTailscaleServe,
  removeTailscaleRoute,
  requireTailscale,
  tailscaleHttpsHost,
  tailscaleRoute,
  type TailscaleHttps,
  validateTailscalePort,
} from "./tailscale-https";
import { acquireUpdateLock } from "./update-safety";

const gateway = "webhook-gateway";
const connector = "webhook-cloudflared";
const probePath = "/.well-known/openteam-webhook-ingress";
const funnelHostKey = "OPENTEAM_WEBHOOK_FUNNEL_HOST";
const funnelPortKey = "OPENTEAM_WEBHOOK_FUNNEL_PORT";
const cloudflareHostKey = "OPENTEAM_CLOUDFLARE_WEBHOOK_HOST";
const tokenKey = "OPENTEAM_CLOUDFLARE_TUNNEL_TOKEN";
const probeKey = "OPENTEAM_WEBHOOK_PROBE";
const profile = (provider: WebhookTunnelProvider) => `webhook-${provider}`;
const enabled = (env: ReadonlyMap<string, string>, provider: WebhookTunnelProvider) =>
  composeProfiles(env.get("COMPOSE_PROFILES")).includes(profile(provider));
const gatewayPort = (env: ReadonlyMap<string, string>) =>
  validateTailscalePort(env.get("OPENTEAM_WEBHOOK_GATEWAY_PORT") || "8789");

const supported = (paths: InstallationPaths) =>
  /^  webhook-gateway:/m.test(readFileSync(paths.compose, "utf8"));

async function verify(url: string, marker: string): Promise<boolean> {
  try {
    const response = await fetch(new URL(probePath, url), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return response.status === 204 && response.headers.get("x-openteam-webhooks") === marker;
  } catch {
    return false;
  }
}

const funnelNode = (env: ReadonlyMap<string, string>): TailscaleHttps & { port: string } => {
  const host = env.get(funnelHostKey) ?? "";
  const port = env.get(funnelPortKey) ?? "";
  if (!host.endsWith(".ts.net") || !isWebhookHostname(host) || !funnelPorts.some((p) => p === port))
    throw new CliError(
      "OpenTeam's Funnel configuration is incomplete. Inspect it on the server host."
    );
  return { host, port, addresses: [] };
};

function removeWebhookFunnel(env: ReadonlyMap<string, string>, runner: CommandRunner): void {
  if (enabled(env, "funnel")) removeTailscaleRoute(runner, funnelNode(env), gatewayPort(env), true);
}

async function tunnelStatus(
  env: ReadonlyMap<string, string>,
  runner: CommandRunner,
  provider: WebhookTunnelProvider,
  check: typeof verify,
  cloudflareReady?: () => boolean
): Promise<WebhookTunnelStatus> {
  const active = enabled(env, provider);
  const status: WebhookTunnelStatus = {
    enabled: active,
    publicUrl: null,
    verified: false,
    issue: null,
  };
  if (!active) return status;
  try {
    if (provider === "funnel") {
      const node = funnelNode(env);
      status.publicUrl = `https://${tailscaleHttpsHost(node)}`;
      const route = tailscaleRoute(
        readTailscaleServe(runner),
        node.host,
        gatewayPort(env),
        node.port,
        true
      );
      if (route !== "matching")
        throw new CliError(
          route === "free"
            ? "The Funnel route is missing. Apply the configuration to restore it."
            : "The Funnel port is occupied by a different route. Inspect Tailscale on the server."
        );
    } else {
      const host = env.get(cloudflareHostKey) ?? "";
      if (!isWebhookHostname(host)) throw new CliError("Enter a published Cloudflare hostname.");
      status.publicUrl = `https://${host}`;
    }
    const marker = env.get(probeKey);
    if (!marker || !(await check(`http://127.0.0.1:${gatewayPort(env)}`, marker)))
      throw new CliError(
        "The local webhook gateway cannot reach a ready OpenTeam server. Check that OpenTeam is running, then recheck."
      );
    if (provider === "cloudflare" && cloudflareReady && !cloudflareReady())
      throw new CliError(
        "The Cloudflare connector is offline. Check the tunnel token and outbound Cloudflare connectivity."
      );
    status.verified = await check(status.publicUrl, marker);
    if (!status.verified)
      status.issue =
        provider === "cloudflare"
          ? "The public URL has not reached this gateway. Check that the tunnel is connected and its hostname points to http://webhook-gateway:8789."
          : "The public URL has not reached this gateway. Check Funnel policy, DNS, and HTTPS, then refresh.";
  } catch (error) {
    status.issue = error instanceof Error ? error.message : "Webhook tunnel status is unavailable.";
  }
  return status;
}

export async function webhookIngressStatus(
  paths: InstallationPaths,
  runner: CommandRunner,
  check = verify
): Promise<WebhookIngressStatus> {
  const env = parseEnvironment(readFileSync(paths.environment, "utf8"));
  const cloudflareReady = () =>
    requireComposeProject(paths, runner, readManifest(paths)?.projectName).run(
      ["exec", "-T", connector, "cloudflared", "tunnel", "--metrics", "127.0.0.1:20241", "ready"],
      { timeoutMs: 5_000 }
    ).status === 0;
  const [funnel, cloudflare] = await Promise.all([
    tunnelStatus(env, runner, "funnel", check),
    tunnelStatus(env, runner, "cloudflare", check, cloudflareReady),
  ]);
  return { supported: supported(paths), funnel, cloudflare };
}

type TunnelChange = {
  provider: WebhookTunnelProvider;
  action: "enable" | "disable";
  httpsPort?: string;
  hostname?: string;
  token?: string;
};

const servicesFor = (provider: WebhookTunnelProvider) =>
  provider === "cloudflare" ? [gateway, connector] : [gateway];

function changeServices(
  project: ComposeProject,
  verb: "up" | "rm",
  services: string[],
  waitForConnector = false
): boolean {
  if (!services.length) return true;
  const flags = verb === "up" ? ["--detach", "--no-deps"] : ["--stop", "--force"];
  if (waitForConnector) flags.push("--wait", "--wait-timeout", "20");
  return project.run([verb, ...flags, ...services], { timeoutMs: 180_000 }).status === 0;
}

export function configureWebhookTunnel(
  paths: InstallationPaths,
  runner: CommandRunner,
  change: TunnelChange
): void {
  if (!installationExists(paths) || !supported(paths))
    throw new CliError(
      "Update the OpenTeam server installation to a release with webhook tunnels."
    );
  const release = acquireUpdateLock(paths);
  try {
    const manifest = readManifest(paths)!;
    if (!manifest.ownerUsername) throw new CliError("Finish OpenTeam account setup first.");
    const previous = readFileSync(paths.environment, "utf8");
    const env = parseEnvironment(previous);
    const { provider, action } = change;
    const active = enabled(env, provider);
    const turnOn = action === "enable";
    if (!turnOn && !active) return;
    const project = requireComposeProject(paths, runner, manifest.projectName);
    const other = provider === "funnel" ? "cloudflare" : "funnel";
    const profiles = composeProfiles(env.get("COMPOSE_PROFILES")).filter(
      (p) => p !== profile(provider)
    );
    if (turnOn) profiles.push(profile(provider));
    const values: Record<string, string> = { COMPOSE_PROFILES: profiles.join(",") };
    const backendPort = gatewayPort(env);
    let node: ReturnType<typeof funnelNode> | undefined;
    if (provider === "funnel") {
      if (turnOn) {
        const port = validateTailscalePort(change.httpsPort || env.get(funnelPortKey) || "8443");
        if (!funnelPorts.some((p) => p === port))
          throw new CliError("Funnel HTTPS port must be 443, 8443, or 10000.");
        node = { ...requireTailscale(runner, port), port };
        const previousRoute = active ? funnelNode(env) : null;
        if (previousRoute && (previousRoute.port !== port || previousRoute.host !== node.host))
          throw new CliError(
            "Disable the current Funnel route before changing its hostname or port."
          );
        const route = tailscaleRoute(
          readTailscaleServe(runner),
          node.host,
          backendPort,
          port,
          true
        );
        if (route === "occupied" || (route === "matching" && !active))
          throw new CliError(`Tailscale port ${port} is in use. Choose a free Funnel port.`);
      } else {
        removeWebhookFunnel(env, runner);
      }
      values[funnelHostKey] = node?.host ?? "";
      values[funnelPortKey] = node?.port ?? "";
    } else {
      const host = (change.hostname || env.get(cloudflareHostKey) || "").toLowerCase();
      const token = change.token ?? env.get(tokenKey) ?? "";
      if (turnOn && !isWebhookHostname(host))
        throw new CliError("Enter the Cloudflare published hostname, such as hooks.example.com.");
      if (turnOn && !/^[a-zA-Z0-9_+/=-]{32,4096}$/.test(token))
        throw new CliError("Enter the Cloudflare Tunnel token from the Cloudflare dashboard.");
      values[cloudflareHostKey] = turnOn ? host : "";
      values[tokenKey] = turnOn ? token : "";
    }
    const unwanted = [
      ...(provider === "cloudflare" ? [connector] : []),
      ...(!enabled(env, other) ? [gateway] : []),
    ];
    if (!turnOn) {
      if (!changeServices(project, "rm", unwanted))
        throw new CliError("Could not stop the webhook tunnel services. Retry on the server host.");
    } else {
      values[probeKey] = env.get(probeKey) || randomUUID();
    }
    let next = previous;
    for (const [key, value] of Object.entries(values)) {
      next = value ? replaceEnvironmentValue(next, key, value) : removeEnvironmentValue(next, key);
    }
    writeFileAtomic(paths.environment, next, 0o600);
    if (!turnOn) return;
    const rotatingToken =
      provider === "cloudflare" &&
      active &&
      change.token !== undefined &&
      change.token !== env.get(tokenKey);
    let applyingFunnel = false;
    try {
      if (!changeServices(project, "up", servicesFor(provider), rotatingToken))
        throw new CliError(
          rotatingToken
            ? "Cloudflare could not connect with the replacement token. Check the token and try again."
            : "Could not start the webhook tunnel services. Check Docker and the loopback gateway port on the server host."
        );
      if (node) {
        applyingFunnel = true;
        const created = configureTailscaleRoute(runner, node, backendPort, true);
        if (!active && !created) {
          applyingFunnel = false;
          throw new CliError(
            "The Funnel port was configured by another process. Choose a free port."
          );
        }
      }
    } catch (error) {
      if (!active) {
        // Tailscale may apply the route before reporting a timeout. Remove it before
        // taking the dedicated gateway offline, or keep enough state for recovery.
        try {
          if (node && applyingFunnel) removeTailscaleRoute(runner, node, backendPort, true);
          if (!changeServices(project, "rm", unwanted)) throw new Error();
        } catch {
          throw new CliError(
            `${error instanceof Error ? error.message : error} Cleanup needs attention. Run openteam webhooks status and disable the tunnel before retrying.`
          );
        }
      }
      writeFileAtomic(paths.environment, previous, 0o600);
      if (active && !changeServices(project, "up", servicesFor(provider), rotatingToken))
        throw new CliError(
          "Could not restore the existing webhook tunnel services. Apply the configuration again."
        );
      throw error;
    }
  } finally {
    release();
  }
}

async function tokenFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 4098) throw new CliError("Cloudflare Tunnel token is too long.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function webhookTunnelCommand(
  paths: InstallationPaths,
  options: CliOptions,
  runner: CommandRunner
) {
  if (!installationExists(paths)) throw new CliError("Install OpenTeam with openteam setup first.");
  if (options.command !== "webhooks-status") {
    const provider = options.webhookProvider!;
    const action = options.command === "webhooks-enable" ? "enable" : "disable";
    const token = options.tokenStdin
      ? await tokenFromStdin()
      : provider === "cloudflare" &&
          action === "enable" &&
          !parseEnvironment(readFileSync(paths.environment, "utf8")).get(tokenKey)
        ? (await createTerminalPrompter().secret("Cloudflare Tunnel token: ")).trim()
        : undefined;
    configureWebhookTunnel(paths, runner, {
      provider,
      action,
      httpsPort: options.httpsPort,
      hostname: options.webhookHostname,
      token,
    });
  }
  const status = await webhookIngressStatus(paths, runner);
  if (options.json) console.log(JSON.stringify(status));
  else if (!status.supported)
    console.log("Update the OpenTeam server installation to configure webhook tunnels.");
  else {
    for (const [provider, tunnel] of Object.entries({
      "Tailscale Funnel": status.funnel,
      "Cloudflare Tunnel": status.cloudflare,
    })) {
      console.log(
        `${provider}: ${tunnel.publicUrl || (tunnel.enabled ? "configured" : "disabled")}${tunnel.verified ? " (verified)" : ""}`
      );
      if (tunnel.issue) console.log(tunnel.issue);
    }
  }
  if (status.funnel.issue || status.cloudflare.issue) process.exitCode = 2;
}
