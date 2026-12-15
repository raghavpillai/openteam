import { Prisma, type PrismaClient } from "@openteam/db";
import { canonicalDigest } from "./values";

export type ListedManifest = { id: string; manifest: Prisma.JsonValue; sourceDigest: string | null };

/**
 * Each installation's manifest without package files (tens of MB of base64 for a native connector), by
 * installation id; the icon listings render stays. Postgres removes the files before a row is sent.
 * Every use of "manifest" in an expression reads the whole value again, files included, so each step
 * is a LATERAL subquery that runs once per row (OFFSET 0 keeps Postgres from inlining it into each use).
 */
export async function listedManifests(
  prisma: PrismaClient,
  where: Prisma.Sql = Prisma.sql`TRUE`
): Promise<Map<string, ListedManifest>> {
  const rows = await prisma.$queryRaw<ListedManifest[]>`
    SELECT i."id", i."sourceDigest",
      CASE WHEN listed.value IS NULL THEN i."manifest"
        ELSE listed.value || CASE WHEN icon.value IS NULL THEN '{}'::jsonb
          ELSE jsonb_build_object('binaryFiles', jsonb_build_object(listed.value->>'icon', icon.value)) END
      END AS "manifest"
    FROM "PluginInstallation" i
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(i."manifest") = 'object'
      THEN i."manifest" - ARRAY['files', 'binaryFiles'] END AS value OFFSET 0) listed
    CROSS JOIN LATERAL (SELECT i."manifest" #> ARRAY['binaryFiles', listed.value->>'icon'] AS value OFFSET 0) icon
    WHERE ${where}`;
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * `sourceDigest` stores `sha256:<canonicalDigest of the stored manifest>`, written with the manifest on
 * install and update. Older servers left it empty on install and stored a digest of the unsaved package
 * on update, so any other value is recomputed from the manifest once.
 */
const DIGEST_PREFIX = "sha256:";

/** The `sourceDigest` value for a manifest about to be stored. */
export const manifestDigestValue = (manifest: Prisma.InputJsonValue): string =>
  `${DIGEST_PREFIX}${canonicalDigest(manifest)}`;

/** The stored manifest digest, when this server wrote it. */
export const storedManifestDigest = (sourceDigest: string | null | undefined): string | undefined =>
  sourceDigest?.startsWith(DIGEST_PREFIX) ? sourceDigest.slice(DIGEST_PREFIX.length) : undefined;

/**
 * Digest a manifest read with its row and store it. Raw SQL leaves `updatedAt`, the lock updates
 * review against, unchanged; an update that stored its own digest meanwhile is kept.
 */
export async function saveManifestDigest(
  prisma: PrismaClient,
  id: string,
  seen: string | null,
  manifest: unknown
): Promise<string> {
  const digest = canonicalDigest(manifest);
  await prisma.$executeRaw`UPDATE "PluginInstallation" SET "sourceDigest" = ${DIGEST_PREFIX + digest}
    WHERE "id" = ${id}::uuid AND "sourceDigest" IS NOT DISTINCT FROM ${seen}`;
  return digest;
}

const backfills = new Map<string, Promise<string | undefined>>();

/**
 * The manifest digest of an installation whose row has none: reads its whole manifest once and
 * stores the digest. Concurrent requests share one read. Undefined when the plugin was uninstalled.
 */
export function backfillManifestDigest(prisma: PrismaClient, id: string): Promise<string | undefined> {
  let digest = backfills.get(id);
  if (!digest) {
    digest = (async () => {
      const row = await prisma.pluginInstallation.findUnique({
        where: { id },
        select: { manifest: true, sourceDigest: true },
      });
      if (!row) return undefined;
      return storedManifestDigest(row.sourceDigest) ?? saveManifestDigest(prisma, id, row.sourceDigest, row.manifest);
    })().finally(() => backfills.delete(id));
    backfills.set(id, digest);
  }
  return digest;
}
