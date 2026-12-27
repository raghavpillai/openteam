import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface ManifestFile {
  path: string;
  sha256: string;
  size: number;
  mode: number;
}

export interface ManifestTombstone {
  path: string;
  deletedAt: string;
}

export interface BoxStoreManifest {
  version: 1;
  revision: number;
  generatedAt: string;
  files: ManifestFile[];
  tombstones?: ManifestTombstone[];
  etag: string;
}

export interface SnapshotSignatureCache {
  version: 1;
  manifestEtag: string;
  signatures: Record<string, string>;
}

export interface BoxStoreDirtyHint {
  all?: boolean;
  sand?: boolean;
  agentIds?: readonly string[];
  sandPaths?: readonly string[];
  workspace?: boolean;
  pi?: boolean;
  chrome?: boolean;
  /** Profile directories under home (`chrome-profile`, `chrome-profile-2`) to capture even while their browser runs. */
  chromeProfiles?: readonly string[];
}

export interface BoxStoreSyncMetrics {
  scheduledRequests: number;
  coalescedRequests: number;
  snapshotRuns: number;
  directoriesVisited: number;
  sourceFilesInspected: number;
  sourceFilesRead: number;
  sourceBytesRead: number;
  contentHashes: number;
  signatureReuses: number;
  sqliteVacuums: number;
  repairRoots: number;
  repairDirectoriesVisited: number;
  repairEntriesInspected: number;
}

export const digest = (value: Uint8Array | string): string =>
  createHash("sha256").update(value).digest("hex");

export const sqliteName = (name: string): boolean =>
  name === "store.db" || name === "conversation-blobs.db";

export const sqliteSidecar = (name: string): boolean =>
  /^(?:store|conversation-blobs)\.db-(?:shm|wal)$/.test(name);

export const temporaryName = (name: string): boolean =>
  name.startsWith(".box-store-part-") || name.startsWith(".box-store-snap-");

export const sqliteRecoveryArtifact = (name: string): boolean =>
  /^(?:store|conversation-blobs)\.db(?:\.corrupt-.*|\.pending|.*\.(?:intent|pending|replacement))$/.test(
    name
  );

export const EXCLUDED_DIRECTORY_NAMES = new Set([
  "node_modules",
  ".git",
  "Cache",
  "Code Cache",
  "GPUCache",
]);

/** Chromium rebuilds these on demand, and BrowserBroker already carries origin
 * Cache Storage in the browser authority file. Snapshotting them only churns blobs. */
const CHROME_CACHE_DIRECTORY_NAMES = new Set([
  "CacheStorage",
  "component_crx_cache",
  "extensions_crx_cache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
]);

export const excludedDirectory = (logical: string): boolean => {
  const name = logical.slice(logical.lastIndexOf("/") + 1);
  return (
    EXCLUDED_DIRECTORY_NAMES.has(name) ||
    (CHROME_CACHE_DIRECTORY_NAMES.has(name) && /^home\/box\/chrome-profile(?:-\d+)?\//.test(logical))
  );
};

export const logicalContains = (parent: string, candidate: string): boolean =>
  candidate === parent || candidate.startsWith(`${parent}/`);

export const collapseLogicalPrefixes = (prefixes: Iterable<string>): string[] => {
  const sorted = [...new Set(prefixes)].sort(
    (left, right) => left.length - right.length || left.localeCompare(right)
  );
  const collapsed: string[] = [];
  for (const prefix of sorted) {
    if (!collapsed.some((parent) => logicalContains(parent, prefix))) collapsed.push(prefix);
  }
  return collapsed;
};

export const COPY_IN_CRITICAL_BASENAMES = new Set([
  "store.db",
  "conversation-blobs.db",
  "Cookies",
  "Login Data",
  "Web Data",
  "source-map.json",
]);

export const atomicWrite = async (path: string, bytes: Uint8Array, mode = 0o600): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.box-store-part-${randomUUID()}`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, "wx", mode);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};

const manifestBody = (manifest: Omit<BoxStoreManifest, "etag">): string =>
  JSON.stringify({
    version: manifest.version,
    revision: manifest.revision,
    generatedAt: manifest.generatedAt,
    files: manifest.files,
    ...(manifest.tombstones ? { tombstones: manifest.tombstones } : {}),
  });

export const manifestEtag = (manifest: Omit<BoxStoreManifest, "etag">): string =>
  digest(manifestBody(manifest));

/**
 * The index file and its etag from one serialisation: the etag's own body, with
 * the etag added as the last key. A large index is expensive to serialise, and
 * this runs on the main thread after every turn.
 */
export const encodeManifest = (
  manifest: Omit<BoxStoreManifest, "etag">
): { etag: string; bytes: Buffer } => {
  const body = Buffer.from(manifestBody(manifest), "utf8");
  const etag = digest(body);
  return {
    etag,
    bytes: Buffer.concat([body.subarray(0, body.length - 1), Buffer.from(`,"etag":"${etag}"}\n`)]),
  };
};

/**
 * The etag an index file ends with, read without parsing the file. Null when
 * there is no file or its end is not recognised; the caller then reads it whole.
 */
export const manifestFileEtag = async (path: string): Promise<string | null> => {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, 128);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return /"etag":\s*"([a-f0-9]{64})"\s*\}\s*$/.exec(buffer.toString("latin1"))?.[1] ?? null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

/**
 * How long the index remembers that a file was deleted. The records are only
 * used when a store is copied back in, to remove what the store no longer has.
 * A copy onto a volume that last matched the store longer ago than this keeps
 * the files deleted before then.
 */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Whether a path lies inside a directory snapshots skip. */
const underExcludedDirectory = (logical: string): boolean => {
  for (let end = logical.indexOf("/"); end !== -1; end = logical.indexOf("/", end + 1)) {
    if (excludedDirectory(logical.slice(0, end))) return true;
  }
  return false;
};

/**
 * Whether a deleted-file record is still worth carrying. A path under a
 * directory snapshots skip is no longer the store's to delete: the record is
 * left from before the directory was skipped, and following it would remove
 * files the store cannot put back.
 */
export const keepTombstone = (tombstone: ManifestTombstone, now: number): boolean =>
  Date.parse(tombstone.deletedAt) > now - TOMBSTONE_RETENTION_MS &&
  !underExcludedDirectory(tombstone.path);
