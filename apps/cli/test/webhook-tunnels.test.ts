import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArguments } from "../src/arguments";
import { parseEnvironment, preserveWebhookProfiles } from "../src/config";
import type { CommandRunner } from "../src/process";
import { configureWebhookTunnel, webhookIngressStatus } from "../src/webhook-tunnels";
import { installStack, ok, scratch } from "./fixtures/harness";

const s = scratch();
const host = "bot.team.ts.net";
const token = "fake-cloudflare-connector-token".repeat(3);

function fixture() {
  const { paths, environment } = installStack(s.dir("openteam-webhook-tunnel-"));
  appendFileSync(paths.compose, "\n  webhook-gateway: {}\n");
  const config = {
    TCP: { "443": { HTTPS: true } } as Record<string, object>,
    Web: { [`${host}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } } } as Record<
      string,
      object
    >,
    AllowFunnel: {} as Record<string, boolean>,
  };
  const calls: string[][] = [];
  let failUp = false;
  let rejectedToken: string | null = null;
  let failAfterFunnel = false;
  let ready = true;
  const runner: CommandRunner = {
    run(command, args) {
      calls.push([command, ...args]);
      if (command === "tailscale") {
        if (args[0] === "status")
          return ok(
            JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: host },
              CertDomains: [host],
            })
          );
        if (args[1] === "status") return ok(JSON.stringify(config));
        if (args[0] !== "funnel") return ok();
        const port = args.find((arg) => arg.startsWith("--https="))!.split("=")[1]!;
        const authority = `${host}:${port}`;
        if (args.includes("off")) {
          delete config.TCP[port];
          delete config.Web[authority];
          delete config.AllowFunnel[authority];
        } else {
          config.TCP[port] = { HTTPS: true };
          config.Web[authority] = { Handlers: { "/": { Proxy: args.at(-1) } } };
          config.AllowFunnel[authority] = true;
          if (failAfterFunnel) return { status: 1, stdout: "", stderr: "ETIMEDOUT" };
        }
      }
      if (args.includes("version")) return ok("2.30.0");
      const replacing =
        rejectedToken &&
        args.includes("--wait") &&
        parseEnvironment(readFileSync(paths.environment, "utf8")).get(
          "OPENTEAM_CLOUDFLARE_TUNNEL_TOKEN"
        ) === rejectedToken;
      if (replacing || (args.includes("up") && failUp) || (args.includes("ready") && !ready))
        return { status: 1, stdout: "", stderr: token };
      return ok();
    },
  };
  return {
    paths,
    environment,
    runner,
    config,
    calls,
    readEnv: () => parseEnvironment(readFileSync(paths.environment, "utf8")),
    failNextStart: () => {
      failUp = true;
    },
    failAfterFunnelInstall: () => {
      failAfterFunnel = true;
    },
    disconnectCloudflare: () => {
      ready = false;
    },
    rejectReplacement: (token: string) => {
      rejectedToken = token;
    },
  };
}

test("webhook tunnel CLI parses provider options and keeps webhook profiles during access changes", () => {
  expect(
    parseArguments([
      "webhooks",
      "enable",
      "--provider",
      "cloudflare",
      "--hostname",
      "hooks.example.com",
      "--token-stdin",
    ])
  ).toMatchObject({
    command: "webhooks-enable",
    webhookProvider: "cloudflare",
    webhookHostname: "hooks.example.com",
    tokenStdin: true,
  });
  expect(() => parseArguments(["webhooks", "disable"])).toThrow("--provider");
  expect(() =>
    parseArguments(["webhooks", "enable", "--provider", "funnel", "--token-stdin"])
  ).toThrow("Cloudflare");
  expect(preserveWebhookProfiles("direct", "https,webhook-cloudflare,webhook-funnel")).toBe(
    "direct,webhook-funnel,webhook-cloudflare"
  );
});

test("Funnel exposes the dedicated gateway and preserves private Serve and Cloudflare", async () => {
  const f = fixture();
  expect(() =>
    configureWebhookTunnel(f.paths, f.runner, {
      provider: "funnel",
      action: "enable",
      httpsPort: "443",
    })
  ).toThrow("in use");
  configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "enable" });
  configureWebhookTunnel(f.paths, f.runner, {
    provider: "cloudflare",
    action: "enable",
    hostname: "HOOKS.example.com",
    token,
  });
  expect(f.calls.find((c) => c.includes("--bg"))).toEqual([
    "tailscale",
    "funnel",
    "--bg",
    "--https=8443",
    "http://127.0.0.1:8789",
  ]);
  expect(f.calls.flat().join(" ")).not.toContain(token);
  expect(f.readEnv().get("OPENTEAM_PUBLIC_URL")).toBe(
    parseEnvironment(f.environment).get("OPENTEAM_PUBLIC_URL")
  );
  const urls: string[] = [];
  const verify = async (url: string, marker: string) => {
    urls.push(url);
    return marker === f.readEnv().get("OPENTEAM_WEBHOOK_PROBE");
  };
  const result = await webhookIngressStatus(f.paths, f.runner, verify);
  expect(result).toMatchObject({
    funnel: { enabled: true, verified: true, publicUrl: `https://${host}:8443` },
    cloudflare: { enabled: true, verified: true, publicUrl: "https://hooks.example.com" },
  });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(urls).toContain("http://127.0.0.1:8789");
  configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "disable" });
  expect(f.config.AllowFunnel).toEqual({});
  expect(Object.keys(f.config.TCP)).toEqual(["443"]);
  expect(f.calls.some((args) => args.includes("rm"))).toBe(false);
  f.disconnectCloudflare();
  expect((await webhookIngressStatus(f.paths, f.runner, verify)).cloudflare.issue).toContain(
    "offline"
  );
  configureWebhookTunnel(f.paths, f.runner, { provider: "cloudflare", action: "disable" });
  expect(f.calls.at(-1)?.slice(-2)).toEqual(["webhook-cloudflared", "webhook-gateway"]);
  expect(readFileSync(f.paths.environment, "utf8")).not.toContain(token);
});

test("failure restores configuration and handles a Funnel command that applied before timing out", () => {
  const f = fixture();
  f.failAfterFunnelInstall();
  expect(() =>
    configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "enable" })
  ).toThrow("timed out");
  expect(readFileSync(f.paths.environment, "utf8")).toBe(f.environment);
  expect(Object.keys(f.config.TCP)).toEqual(["443"]);
  expect(f.calls.some((args) => args.includes("off"))).toBe(true);

  f.failNextStart();
  expect(() =>
    configureWebhookTunnel(f.paths, f.runner, {
      provider: "cloudflare",
      action: "enable",
      hostname: "hooks.example.com",
      token,
    })
  ).toThrow("Could not start");
  expect(readFileSync(f.paths.environment, "utf8")).toBe(f.environment);
});

test("disable preserves a Funnel port that the operator repointed", () => {
  const f = fixture();
  configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "enable" });
  f.config.Web[`${host}:8443`] = { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } };
  expect(() =>
    configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "disable" })
  ).toThrow("changed");
  expect(f.calls.some((args) => args.includes("off"))).toBe(false);
  expect(f.readEnv().get("COMPOSE_PROFILES")).toContain("webhook-funnel");
});

test("a rejected Cloudflare rotation restores the previous connector configuration and keeps Funnel", () => {
  const f = fixture();
  configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "enable" });
  configureWebhookTunnel(f.paths, f.runner, {
    provider: "cloudflare",
    action: "enable",
    hostname: "hooks.example.com",
    token,
  });
  const before = readFileSync(f.paths.environment, "utf8");
  const replacement = "fake-invalid-replacement-token".repeat(2);
  f.rejectReplacement(replacement);
  expect(() =>
    configureWebhookTunnel(f.paths, f.runner, {
      provider: "cloudflare",
      action: "enable",
      hostname: "hooks.example.com",
      token: replacement,
    })
  ).toThrow("replacement token");
  expect(readFileSync(f.paths.environment, "utf8")).toBe(before);
  expect(f.calls.filter((args) => args.includes("--wait"))).toHaveLength(2);
  expect(f.config.AllowFunnel[`${host}:8443`]).toBe(true);
});

test("a down backend cannot report a verified public tunnel, and a retry recovers", async () => {
  const f = fixture();
  configureWebhookTunnel(f.paths, f.runner, { provider: "funnel", action: "enable" });
  const checked: string[] = [];
  const status = await webhookIngressStatus(f.paths, f.runner, async (url) => {
    checked.push(url);
    return false;
  });
  expect(status.funnel).toMatchObject({ enabled: true, verified: false });
  expect(status.funnel.issue).toContain("cannot reach a ready OpenTeam server");
  expect(checked).toEqual(["http://127.0.0.1:8789"]);
  expect((await webhookIngressStatus(f.paths, f.runner, async () => true)).funnel.verified).toBe(
    true
  );
});

test("concurrent host commands recover an abandoned lock with a single owner", async () => {
  const { paths } = fixture();
  mkdirSync(paths.updateLock);
  writeFileSync(join(paths.updateLock, "owner.json"), JSON.stringify({ pid: 2_000_000_000 }));
  const releaseFile = join(paths.directory, "release-test-lock");
  const source = `
    import { existsSync, writeFileSync } from "node:fs";
    import { acquireUpdateLock } from ${JSON.stringify(fileURLToPath(new URL("../src/update-safety.ts", import.meta.url)))};
    const [paths, signal, report] = process.argv.slice(1);
    let release;
    try { release = acquireUpdateLock(JSON.parse(paths)); }
    catch (error) {
      writeFileSync(report, error.message.includes("already running") ? "busy" : error.message);
      process.exit(0);
    }
    writeFileSync(report, "acquired");
    while (!existsSync(signal)) await Bun.sleep(10);
    release();
  `;
  const workers = Array.from({ length: 20 }, (_, index) =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        source,
        JSON.stringify(paths),
        releaseFile,
        join(paths.directory, `claim-${index}`),
      ],
      { stdout: "ignore", stderr: "inherit" }
    )
  );
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (
        readdirSync(paths.directory).filter((name) => name.startsWith("claim-")).length ===
        workers.length
      )
        break;
      await Bun.sleep(10);
    }
    const reports = Array.from({ length: workers.length }, (_, index) =>
      readFileSync(join(paths.directory, `claim-${index}`), "utf8")
    );
    expect(reports.filter((result) => result === "acquired")).toHaveLength(1);
    expect(reports.filter((result) => result === "busy")).toHaveLength(19);
  } finally {
    writeFileSync(releaseFile, "");
    await Promise.all(workers.map((worker) => worker.exited));
  }
});
