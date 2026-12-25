import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Module mocks, globals and (for the upload fixtures) virtual time stay inside each fixture process.
test.each([
  "attachment-preupload",
  "asset-upload-progress",
  "resumable-upload",
  "durable-send-uploads",
  // The uploader against the server's own routes, over real sockets.
  "resumable-upload-server",
  // Seeded random soaks; a failure names the seed to re-run it with. The first is the uploader
  // against the server's routes under injected network faults (UPLOAD_CHAOS_SEED and
  // UPLOAD_CHAOS_ROUNDS), the second the send journal on virtual time (SEND_CHAOS_SEED and
  // SEND_CHAOS_ROUNDS).
  "resumable-upload-chaos",
  "durable-send-chaos",
])(
  "%s in an isolated process",
  async (name) => {
    const child = Bun.spawn(
      [process.execPath, "test", resolve(import.meta.dir, "fixtures", `${name}.ts`)],
      { stdout: "pipe", stderr: "pipe" }
    );
    // The soaks take seconds on an idle machine; on a loaded one their real sockets do not.
    const timeout = setTimeout(() => child.kill(), name.endsWith("-chaos") ? 280_000 : 90_000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error(`${name} failed (${code})\n${stdout}\n${stderr}`);
      expect(code).toBe(0);
    } finally {
      clearTimeout(timeout);
    }
  },
  300_000
);
