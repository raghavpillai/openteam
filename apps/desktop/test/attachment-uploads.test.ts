import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Module mocks and globals stay inside each fixture process.
test.each(["attachment-preupload", "asset-upload-progress"])(
  "%s in an isolated process",
  async (name) => {
    const child = Bun.spawn(
      [process.execPath, "test", resolve(import.meta.dir, "fixtures", `${name}.ts`)],
      { stdout: "pipe", stderr: "pipe" }
    );
    const timeout = setTimeout(() => child.kill(), 15_000);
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
  20_000
);
