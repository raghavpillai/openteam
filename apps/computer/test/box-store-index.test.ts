// The box store's index (manifest.json): what every snapshot costs an idle computer, and
// which deleted-file records it keeps.
import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type BoxStoreManifest, BoxStoreSync } from "../src/box-store-sync";
import { collectBoxStoreBlobsLocked } from "../src/box-store/garbage-collection";
import { manifestEtag, TOMBSTONE_RETENTION_MS } from "../src/box-store/manifest";
import { tempDirs } from "./temp";
const tempDir = tempDirs();

const DAY = 24 * 60 * 60_000;

const layout = async (root: string, prefix: string) => {
  const home = join(root, `${prefix}-home`);
  const sandRoot = join(home, "sand-data");
  const workspaceRoot = join(root, `${prefix}-workspace`);
  await Promise.all([mkdir(sandRoot, { recursive: true }), mkdir(workspaceRoot, { recursive: true })]);
  return { home, sandRoot, workspaceRoot };
};
const onDisk = async (storeRoot: string, name = "manifest.json") =>
  JSON.parse(await readFile(join(storeRoot, name), "utf8")) as BoxStoreManifest;
/** An index file is valid when its etag is the digest of its own content. */
const expectValid = (manifest: BoxStoreManifest) => {
  const { etag, ...body } = manifest;
  expect(etag).toBe(manifestEtag(body));
};

test("a snapshot of an unchanged tree publishes no new index", async () => {
  const root = await tempDir("openteam-box-store-idle-");
  const dirs = await layout(root, "source");
  const storeRoot = join(root, "store");
  const first = join(dirs.workspaceRoot, "first.txt");
  await writeFile(first, "one");
  await writeFile(join(dirs.workspaceRoot, "second.txt"), "two");
  const sync = new BoxStoreSync({ storeRoot, ...dirs });
  const published = await sync.snapshotOut();
  const file = await stat(join(storeRoot, "manifest.json"));

  const idle = await sync.snapshotOut();
  expect(idle.revision).toBe(published.revision);
  expect(idle.etag).toBe(published.etag);
  // Every write replaces the file, so the same inode means nothing was written.
  expect((await stat(join(storeRoot, "manifest.json"))).ino).toBe(file.ino);

  // The same content written again is still nothing to publish, and it is read only once.
  await writeFile(first, "one");
  await utimes(first, new Date(), new Date(Date.now() + 5_000));
  const read = sync.diagnostics().sourceFilesRead;
  expect((await sync.snapshotOut()).revision).toBe(published.revision);
  expect(sync.diagnostics().sourceFilesRead).toBe(read + 1);
  expect((await sync.snapshotOut()).revision).toBe(published.revision);
  expect(sync.diagnostics().sourceFilesRead).toBe(read + 1);
  expect((await stat(join(storeRoot, "manifest.json"))).ino).toBe(file.ino);

  await writeFile(first, "changed");
  const changed = await sync.snapshotOut();
  expect(changed.revision).toBe(published.revision + 1);
  expect(await onDisk(storeRoot)).toEqual(changed);
  expectValid(await onDisk(storeRoot));

  await rm(first);
  const deleted = await sync.snapshotOut();
  expect(deleted.revision).toBe(published.revision + 2);
  expect(deleted.tombstones?.map(({ path }) => path)).toEqual(["workspace/first.txt"]);
  // A process started later, and blob collection, read what this one wrote.
  expect((await new BoxStoreSync({ storeRoot, ...dirs }).snapshotOut()).etag).toBe(deleted.etag);
  await collectBoxStoreBlobsLocked(storeRoot);
});

test("deleted-file records expire, and those under directories snapshots skip are dropped", async () => {
  const root = await tempDir("openteam-box-store-records-");
  const dirs = await layout(root, "source");
  const storeRoot = join(root, "store");
  await writeFile(join(dirs.workspaceRoot, "kept.txt"), "kept");
  const saved = await new BoxStoreSync({ storeRoot, ...dirs }).snapshotOut();
  // An index as earlier releases wrote it: indented, with every record ever made, and with a
  // file saved before its directory was skipped.
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const body = {
    version: 1 as const,
    revision: saved.revision + 1,
    generatedAt: new Date().toISOString(),
    files: [...saved.files, { ...saved.files[0]!, path: "workspace/app/node_modules/package/saved-long-ago.js" }],
    tombstones: [
      { path: "home/box/chrome-profile-2/Default/Service Worker/CacheStorage/origin/entry_0", deletedAt: ago(1) },
      { path: "workspace/CacheStorage/note.txt", deletedAt: ago(1) },
      { path: "workspace/app/.git/objects/ab/cdef", deletedAt: ago(1) },
      { path: "workspace/app/node_modules/package/index.js", deletedAt: ago(1) },
      { path: "workspace/long-gone.txt", deletedAt: ago(TOMBSTONE_RETENTION_MS / DAY + 1) },
      { path: "workspace/recent.txt", deletedAt: ago(TOMBSTONE_RETENTION_MS / DAY - 1) },
    ],
  };
  await writeFile(join(storeRoot, "manifest.json"), `${JSON.stringify({ ...body, etag: manifestEtag(body) }, null, 2)}\n`);

  const trimmed = await new BoxStoreSync({ storeRoot, ...dirs }).snapshotOut();
  expect(trimmed.revision).toBe(body.revision + 1);
  // A workspace folder that only shares a browser cache's name is not skipped.
  expect(trimmed.tombstones?.map(({ path }) => path)).toEqual(["workspace/CacheStorage/note.txt", "workspace/recent.txt"]);
  expect(trimmed.files).toEqual(saved.files);
  expectValid(await onDisk(storeRoot));

  // Copied onto another volume, the store removes what it saw deleted and leaves what it never saved.
  const target = await layout(root, "target");
  const present = ["recent.txt", "CacheStorage/note.txt", "app/.git/objects/ab/cdef", "app/node_modules/package/index.js"];
  for (const path of present) {
    await mkdir(join(target.workspaceRoot, path, ".."), { recursive: true });
    await writeFile(join(target.workspaceRoot, path), path);
  }
  await new BoxStoreSync({ storeRoot, ...target }).copyIn();
  const left = async (path: string) => readFile(join(target.workspaceRoot, path), "utf8").catch(() => null);
  expect(await Promise.all(present.map(left))).toEqual([null, null, present[2]!, present[3]!]);
  expect(await left("kept.txt")).toBe("kept");
});

test("an index another writer replaced is read again, and one replaced during a snapshot is refused", async () => {
  const root = await tempDir("openteam-box-store-writers-");
  const dirs = await layout(root, "source");
  const storeRoot = join(root, "store");
  const write = (name: string) => writeFile(join(dirs.workspaceRoot, name), name);
  await write("a.txt");
  const one = new BoxStoreSync({ storeRoot, ...dirs });
  const other = new BoxStoreSync({ storeRoot, ...dirs });
  const first = await one.snapshotOut();
  await write("b.txt");
  expect((await other.snapshotOut()).revision).toBe(first.revision + 1);
  // `one` still holds the first index in memory, and must not build on it.
  await write("c.txt");
  const third = await one.snapshotOut();
  expect(third.revision).toBe(first.revision + 2);
  expect(third.files.map(({ path }) => path)).toEqual(["workspace/a.txt", "workspace/b.txt", "workspace/c.txt"]);

  // The other writer publishes while this snapshot is still reading files.
  const interrupt = (sync: BoxStoreSync, during: () => Promise<unknown>) => {
    const collect = (sync as any).collect.bind(sync);
    let done = false;
    (sync as any).collect = async (...args: unknown[]) => {
      await collect(...args);
      if (!done) { done = true; await during(); }
    };
  };
  const publishElsewhere = async (name: string) => {
    await write(name);
    // Inside the first snapshot's store lock already: publish without taking it again.
    await (other as any).snapshotOutLocked({ all: true });
  };
  await write("d.txt");
  interrupt(one, () => publishElsewhere("e.txt"));
  await expect(one.snapshotOut()).rejects.toThrow("conflict manifest");
  const conflicts = (await readdir(storeRoot)).filter((name) => name.startsWith("conflict.manifest-"));
  expect(conflicts).toHaveLength(1);
  expectValid(await onDisk(storeRoot, conflicts[0]!));
  expect((await onDisk(storeRoot)).revision).toBe(third.revision + 1);
  // Blob collection keeps a conflict's files, so it must be able to read one.
  await collectBoxStoreBlobsLocked(storeRoot);

  // With nothing of its own to publish, it still refuses to report an index that moved under it.
  const settled = await one.snapshotOut();
  interrupt(one, () => publishElsewhere("f.txt"));
  await expect(one.snapshotOut()).rejects.toThrow("changed during snapshot");
  expect((await onDisk(storeRoot)).revision).toBe(settled.revision + 1);
});
