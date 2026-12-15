import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { assignAgentOwnership } from "../agent-process";

/** Browser extensions the image ships, read-only: uBlock Origin Lite, which blocks ads and trackers. */
export const BUNDLED_BROWSER_EXTENSIONS = "/usr/lib/openteam/browser-extensions";
/** Written by docker/computer.Dockerfile: a digest of the extension's files. */
const STAMP = ".openteam-stamp";

/**
 * Copy the image's browser extensions beside a bot's browser profile and return the copies to
 * load. Chromium writes each extension's rule index into the extension's own folder at every
 * launch, so it cannot load them from the read-only image, and two browsers must not index the
 * same folder at once. A copy is replaced only when the image ships different files.
 */
export async function prepareBrowserExtensions(
  browserProfileDirectory: string,
  source = BUNDLED_BROWSER_EXTENSIONS
): Promise<string[]> {
  const names = await readdir(source, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort())
    .catch(() => [] as string[]);
  const root = `${browserProfileDirectory}-extensions`;
  if (!names.length) {
    await rm(root, { recursive: true, force: true });
    return [];
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Refusing redirected browser extension directory");
  const copies: string[] = [];
  for (const name of names) {
    if (!(await readFile(join(source, name, "manifest.json"), "utf8").then(() => true, () => false))) continue;
    // The image stamps each extension's files (any change, not just its version, replaces a copy).
    const identity = (directory: string) => readFile(join(directory, STAMP), "utf8")
      .catch(() => readFile(join(directory, "manifest.json"), "utf8")).catch(() => null);
    const target = join(root, name);
    if ((await identity(target)) !== (await identity(join(source, name)))) {
      // A half-copied extension stops Chromium at a modal error, so only a complete copy takes its place.
      const staging = join(root, `.${name}-${randomUUID()}`);
      try {
        await cp(join(source, name), staging, { recursive: true });
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    copies.push(target);
  }
  for (const entry of await readdir(root))
    if (!names.includes(entry)) await rm(join(root, entry), { recursive: true, force: true });
  // Unlike chown(), this does not follow links a bot left in the folder.
  await assignAgentOwnership([root], true);
  return copies;
}
