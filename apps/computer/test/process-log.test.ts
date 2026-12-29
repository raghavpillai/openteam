import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { appendToRotatingLog } from "../src/screen-broker";

test("process output is kept in a size-capped log with one rotated copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-process-log-"));
  try {
    const path = join(root, "chrome.log");
    const stream = new PassThrough();
    appendToRotatingLog(stream, path);
    const chunk = Buffer.alloc(1024 * 1024, "a");
    for (let index = 0; index < 7; index++) stream.write(chunk);
    stream.write("last line\n");
    stream.end();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect((await stat(path)).size).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect((await stat(`${path}.1`)).size).toBe(5 * 1024 * 1024);
    // Only the newest two chunks plus the last line remain after the second rotation.
    expect((await stat(path)).size).toBe(2 * 1024 * 1024 + "last line\n".length);
    expect(await readFile(path, "utf8")).toEndWith("last line\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
