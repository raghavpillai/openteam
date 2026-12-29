/** Run with bun scripts/test-webhook-ingress.ts. Requires a local Docker daemon. */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const directory = mkdtempSync(join(tmpdir(), "openteam-webhook-ingress-"));
const project = `ot-webhook-ingress-${randomUUID().slice(0, 8)}`;
const config = join(directory, "compose.json");
const marker = randomUUID();
const secret = "openteam-webhook-ingress-fixture-signing-key";
const probePath = "/.well-known/openteam-webhook-ingress";
const webhookPath = `/api/v0/automation-hooks/rt_${randomUUID()}`;
const loadCount = 4_000;
const concurrency = 80;
const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = reservation.port;
await reservation.stop(true);

function run(args: string[], env?: Record<string, string | undefined>) {
  const result = Bun.spawnSync(args, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new Error(`${args.slice(0, 2).join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const compose = (...args: string[]) =>
  run(["docker", "compose", "-p", project, "-f", config, "--profile", "webhook-funnel", ...args]);

const required = [
  "OPENTEAM_AUTH_SECRET",
  "OPENTEAM_CONTROL_TOKEN",
  "OPENTEAM_IMAGE_PREFIX",
  "OPENTEAM_POSTGRES_PASSWORD",
  "OPENTEAM_PROXY_SECRET",
  "OPENTEAM_VERSION",
];
const composeEnv = {
  ...process.env,
  ...Object.fromEntries(required.map((key) => [key, "fixture"])),
  OPENTEAM_PUBLIC_URL: "http://127.0.0.1:8787",
  OPENTEAM_WEBHOOK_PROBE: marker,
  OPENTEAM_WEBHOOK_GATEWAY_PORT: String(port),
  OPENTEAM_CLOUDFLARE_TUNNEL_TOKEN: "fixture",
  COMPOSE_PROFILES: "",
};

let started = false;
try {
  const bundled = await Bun.build({
    entrypoints: [join(root, "apps/server/test/fixtures/webhook-ingress.ts")],
    outdir: directory,
    target: "bun",
    external: ["pg-native", "sharp"],
  });
  assert(bundled.success, bundled.logs.join("\n"));
  const production = JSON.parse(
    run(
      [
        "docker",
        "compose",
        "-f",
        "deploy/compose.yaml",
        "--profile",
        "webhook-cloudflare",
        "config",
        "--format",
        "json",
      ],
      composeEnv
    )
  );
  const gateway = production.services["webhook-gateway"];
  assert.equal(gateway.ports[0].host_ip, "127.0.0.1");
  const cloudflare = production.services["webhook-cloudflared"];
  assert.deepEqual(Object.keys(cloudflare.networks), ["webhook-ingress"]);
  assert.equal(cloudflare.ports, undefined);
  writeFileSync(
    config,
    JSON.stringify({
      services: {
        "webhook-gateway": gateway,
        server: {
          image: "oven/bun:1.3.8",
          command: ["bun", "/fixture.js"],
          volumes: [`${join(directory, "webhook-ingress.js")}:/fixture.js:ro`],
          networks: ["default"],
        },
      },
      networks: { default: {}, "webhook-ingress": {} },
    })
  );
  started = true;
  compose("up", "-d");
  const address = compose("port", "webhook-gateway", "8789");
  assert.equal(address, `127.0.0.1:${port}`);
  const url = `http://${address}`;

  async function request(path: string, options?: RequestInit) {
    const response = await fetch(url + path, { ...options, signal: AbortSignal.timeout(14_000) });
    const body = await response.text();
    return { status: response.status, headers: response.headers, body };
  }
  async function ready(phase: string) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = await request(probePath).catch(() => null);
      if (probe?.status === 204) {
        assert.equal(probe.headers.get("x-openteam-webhooks"), marker);
        assert.equal(probe.headers.get("cache-control"), "no-store");
        assert.equal(probe.body, "");
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error(`Webhook gateway did not become ready after ${phase}.`);
  }
  const send = (id: string, valid = true) => {
    const body = JSON.stringify({ id, kind: "fixture", text: "Signed payload with UTF-8: 夜" });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return request(webhookPath, {
      method: "POST",
      body,
      headers: { "x-openteam-signature-256": valid ? `sha256=${signature}` : "invalid" },
    });
  };

  await ready("startup");
  const privateRoutinePath = `${webhookPath}_${"a".repeat(43)}`;
  const forwarded = await request(privateRoutinePath, { method: "POST", body: "{}" });
  assert.equal(forwarded.status, 202);
  assert.equal(forwarded.headers.get("x-fixture-routine-webhook"), "forwarded");
  for (const [method, path] of [
    ["GET", "/api/v0/health"],
    ["GET", webhookPath],
    ["GET", privateRoutinePath],
    ["GET", "/api/v0/server-settings/routine-webhook-address"],
    ["POST", "/api/v0/auth/login"],
    ["POST", `${webhookPath}/extra`],
    ["POST", `${webhookPath}%2fextra`],
    ["POST", `${webhookPath}_wrong-length`],
    ["POST", `/api/v0/automation-hooks/${randomUUID()}`],
    ["POST", "/api/v0/server-settings/automation-webhooks"],
  ]) {
    const result = await request(path!, { method });
    assert.equal(result.status, 404, path);
    assert.equal(result.headers.get("x-fixture-upstream"), null);
  }
  assert.equal(
    (await request(webhookPath, { method: "POST", body: "x".repeat(1_000_001) })).status,
    413
  );

  const start = performance.now();
  let next = 0;
  const latency: number[] = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let index = next++; index < loadCount; index = next++) {
        const valid = index % 10 !== 0;
        const began = performance.now();
        const response = await send(`stress-${index}`, valid);
        assert.equal(response.status, valid ? 202 : 401, `Request ${index}`);
        if (valid) assert.deepEqual(JSON.parse(response.body), { accepted: true, status: "queued" });
        latency.push(performance.now() - began);
      }
    })
  );
  const seconds = (performance.now() - start) / 1000;
  latency.sort((left, right) => left - right);
  console.log(
    `${loadCount} requests at concurrency ${concurrency}: ${Math.round(loadCount / seconds)} req/s, p95 ${Math.round(latency[Math.floor(latency.length * 0.95)]!)} ms. 3,600 accepted, 400 rejected.`
  );

  compose("pause", "server");
  try {
    const startHang = performance.now();
    const [probe, delivery, privateDelivery] = await Promise.all([
      request(probePath),
      send("hung-upstream"),
      request(privateRoutinePath, {
        method: "POST", headers: { "X-Fixture-Secret": "fixture-sensitive-header" }, body: "{}",
      }),
    ]);
    assert(probe.status >= 500 && !probe.headers.has("x-openteam-webhooks"));
    assert(delivery.status >= 500 && performance.now() - startHang < 13_000);
    assert(privateDelivery.status >= 500);
    const gatewayLogs = compose("logs", "--no-color", "webhook-gateway");
    assert(gatewayLogs.includes("http.log.error"), "Upstream failures should remain visible");
    assert(!gatewayLogs.includes(privateRoutinePath) && !gatewayLogs.includes("fixture-sensitive-header") &&
      !gatewayLogs.includes("X-Openteam-Signature-256"), "Gateway logs contained request credentials");
    console.log(
      `Paused upstream: readiness ${probe.status}, delivery ${delivery.status}, failed within ${Math.round(performance.now() - startHang)} ms.`
    );
  } finally {
    compose("unpause", "server");
  }
  await ready("upstream unpause");

  compose("stop", "server");
  assert((await request(probePath)).status >= 500);
  assert((await send("replayed-after-outage")).status >= 500);
  compose("start", "server");
  await ready("upstream restart");
  assert.equal((await send("replayed-after-outage")).status, 202);
  compose("pause", "server");
  try {
    const deliveries = Array.from({ length: 24 }, (_, index) =>
      send(`interrupted-${index}`).then(
        (response) => response.status,
        () => null
      )
    );
    await Bun.sleep(150);
    compose("kill", "-s", "SIGKILL", "webhook-gateway");
    assert((await Promise.all(deliveries)).every((status) => status === null || status >= 500));
  } finally {
    compose("unpause", "server");
  }
  compose("start", "webhook-gateway");
  await ready("gateway restart");
  const replay = await Promise.all(
    Array.from({ length: 24 }, (_, index) => send(`interrupted-${index}`))
  );
  assert(replay.every(({ status }) => status === 202));
  console.log(
    "Upstream stop/start and gateway SIGKILL recovered. All 24 interrupted requests succeeded when retried."
  );
} catch (error) {
  if (started) console.error(compose("logs", "--tail", "8"));
  throw error;
} finally {
  try {
    if (started) compose("down", "--remove-orphans");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
