import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";
import { assetResponse } from "../../server/src/asset-http";

const require = createRequire(import.meta.url);
const electron = require("electron") as string;
const smoke = process.env.ISSUE_239_SMOKE === "1";
const output = resolve(
  process.env.ISSUE_239_OUTPUT ?? `output/issue-239/${smoke ? "smoke" : "validated"}`
);
const temporary = await mkdtemp(join(tmpdir(), "openteam-239-"));
const runner = resolve(import.meta.dir, "../test/browser/issue-239-memory-runner.cjs");
const fixtures = resolve("output/issue-239/fixtures");
if (process.platform !== "darwin")
  throw Error("This investigation measures macOS physical footprint");
const footprint = join(temporary, "footprint");
const compile = Bun.spawnSync([
  "/usr/bin/clang",
  "-O2",
  resolve(import.meta.dir, "../test/browser/issue-239-footprint.c"),
  "-o",
  footprint,
]);
if (compile.exitCode !== 0) throw Error(compile.stderr.toString());
await mkdir(output, { recursive: true });
async function run(env: Record<string, string>) {
  const child = Bun.spawn([electron, runner], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });
  const timeout = setTimeout(() => child.kill(), 360_000);
  const code = await child.exited;
  clearTimeout(timeout);
  if (code !== 0) throw Error(`Investigation process failed (${code})`);
}
let server: ReturnType<typeof Bun.serve> | undefined;
try {
  if (!(await Bun.file(join(fixtures, "original-8.jpg")).exists())) {
    await mkdir(fixtures, { recursive: true });
    await run({ ISSUE_239_GENERATE: fixtures, ISSUE_239_PROFILE: join(temporary, "generator") });
  }
  const renderer = join(temporary, "renderer");
  await build({
    root: resolve(import.meta.dir, ".."),
    configFile: resolve(import.meta.dir, "../vite.config.ts"),
    logLevel: "warn",
    plugins: [
      {
        name: "issue-239-baseline",
        enforce: "pre",
        transform(source, id) {
          if (!id.endsWith("/components/openteam/image-attachment.tsx")) return;
          const marker = "if (!size || !mimeType";
          if (!source.includes(marker)) throw new Error("Update the benchmark baseline override");
          // Run the same renderer and asset handler with thumbnail negotiation disabled.
          return source.replace(
            marker,
            'if (new URLSearchParams(location.search).get("arm") === "original") return null; ' +
              marker
          );
        },
      },
    ],
    build: {
      outDir: renderer,
      emptyOutDir: true,
      rolldownOptions: {
        input: resolve(import.meta.dir, "../test/browser/issue-239-memory.html"),
      },
    },
  });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const match = /^\/api\/v0\/assets\/([a-f0-9]{64})(\/preview)?$/.exec(url.pathname);
      if (match) {
        const assetId = match[1]!;
        const path = join(fixtures, `original-${Number.parseInt(assetId, 16) - 1}.jpg`);
        const assets = {
          contentPath: () => path,
          metadata: async () => ({
            assetId,
            mimeType: "image/jpeg",
            kind: "image" as const,
            byteSize: Bun.file(path).size,
            createdAt: new Date(0).toISOString(),
          }),
        };
        return assetResponse(
          assets,
          { agentAttachmentPath: async () => null },
          request,
          url,
          assetId,
          Boolean(match[2])
        );
      }
      const pathname = decodeURIComponent(url.pathname);
      const path = resolve(renderer, "." + pathname);
      if (!path.startsWith(renderer + "/")) return new Response(null, { status: 404 });
      const file = Bun.file(path);
      return (await file.exists())
        ? new Response(file, { headers: { "cache-control": "no-store" } })
        : new Response(null, { status: 404 });
    },
  });
  const results = [];
  const arms = smoke ? ["thumbnail"] : ["original", "thumbnail"];
  for (const arm of arms) {
    if (process.env.ISSUE_239_ARM && process.env.ISSUE_239_ARM !== arm) continue;
    const name = "pair1-" + arm;
    const query = new URLSearchParams({ arm });
    if (process.env.ISSUE_239_SINGLE_IMAGE === "1") query.set("single", "1");
    console.log(`START ${name}`);
    await run({
      ISSUE_239_URL: `${server.url}test/browser/issue-239-memory.html?${query}`,
      ISSUE_239_RESULT: join(output, name + ".json"),
      ISSUE_239_PROFILE: join(temporary, name),
      ISSUE_239_FOOTPRINT: footprint,
      ISSUE_239_SMOKE: smoke ? "1" : "0",
    });
    results.push(JSON.parse(await readFile(join(output, name + ".json"), "utf8")));
    await writeFile(join(output, "results.json"), JSON.stringify(results, null, 2));
  }
} finally {
  server?.stop(true);
  await rm(temporary, { recursive: true, force: true });
}
