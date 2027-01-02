import { Prisma, type PrismaClient } from "@openteam/db";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type InboxReader = Pick<Prisma.TransactionClient | PrismaClient, "inboxEvent">;

/** The sender recorded on a wake's payload by the server, never taken from its text. */
export const payloadPeerBotId = (payload: unknown): string | undefined => {
  const peer = (payload as { peerBotId?: unknown } | null | undefined)?.peerBotId;
  return typeof peer === "string" && UUID.test(peer) ? peer : undefined;
};

/** The sender whose limits a wake runs under. A message the owner typed is always
 * the owner's, whatever its payload says. */
export const wakePeerBotId = (type: string | null | undefined, payload: unknown): string | undefined =>
  type === "user.message" ? undefined : payloadPeerBotId(payload);

/** The peer whose direct message or group reply started this work.
 * Work such a turn leaves behind (tasks, shells, checks, cards, routines) keeps that
 * sender, so it resumes in the peer's session and under the peer's limits instead of
 * the owner's chat. This is the one way to read a run's peer. */
export async function peerOfRun(
  db: InboxReader,
  botId: string,
  runId: string | null | undefined
): Promise<string | undefined> {
  if (!runId || !UUID.test(runId)) return undefined;
  const event = await db.inboxEvent.findFirst({
    where: { runId, botId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { type: true, payload: true },
  });
  return wakePeerBotId(event?.type, event?.payload);
}

/** SQL equivalent of peerOfRun for ChannelMessage AS card. Apply this before
 * limits, aggregation and receipt selection. A peer with no identity sees no cards. */
export function cardLineage(peer: string | null | undefined) {
  if (peer === null) return Prisma.sql`FALSE`;
  return Prisma.sql`(
    SELECT CASE WHEN event."type" <> 'user.message' THEN event."payload"->>'peerBotId' END
    FROM "InboxEvent" AS event
    WHERE event."runId" = card."sourceRunId" AND event."botId" = card."senderBotId"
    ORDER BY event."createdAt", event."id" LIMIT 1
  ) IS NOT DISTINCT FROM ${peer ?? null}::text`;
}

/** Keep list, fallback suggestions and bulk actions within the same sender's work. */
export async function inRunLineage<T>(
  db: InboxReader,
  botId: string,
  rows: T[],
  source: (row: T) => string | null,
  peer: string | undefined
): Promise<T[]> {
  const peers = await peersOfRuns(db, botId, rows.map(source));
  return rows.filter(row => peers.get(source(row) ?? "") === peer);
}

/** peerOfRun for several runs of one bot. Runs without a peer are absent from the map. */
export async function peersOfRuns(
  db: InboxReader,
  botId: string,
  runIds: ReadonlyArray<string | null | undefined>
): Promise<Map<string, string>> {
  const ids = [...new Set(runIds.filter((id): id is string => typeof id === "string" && UUID.test(id)))];
  const peers = new Map<string, string>();
  if (!ids.length) return peers;
  const events = await db.inboxEvent.findMany({
    where: { botId, runId: { in: ids } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { runId: true, type: true, payload: true },
  });
  const seen = new Set<string>();
  for (const event of events) {
    // The oldest event of a run decides, as in peerOfRun.
    if (seen.has(event.runId)) continue;
    seen.add(event.runId);
    const peer = wakePeerBotId(event.type, event.payload);
    if (peer) peers.set(event.runId, peer);
  }
  return peers;
}
