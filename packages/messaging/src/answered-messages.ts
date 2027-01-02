import type { Prisma, PrismaClient } from "@openteam/db";
import { wakePeerBotId } from "./peer-runs";

type Db = Pick<Prisma.TransactionClient | PrismaClient, "inboxEvent" | "channelMessage">;

// A review receipt is stamped at completion. Inputs also need a stamp at acceptance:
// a failed message can be answered by a much later turn, after the owner erased it.
// Only explicit changes advance these counters. Automatic corrections keep queued evidence.
export const privateInputScope = (botId: string) => `input:${botId}`;
export async function memoryInputRevision(db: Pick<Prisma.TransactionClient, "memoryRevision">, botId: string) {
  const revisions = await db.memoryRevision.findMany({
    where: { scope: { in: ["user", privateInputScope(botId)] } },
    select: { revision: true },
  });
  return revisions.reduce((sum, row) => sum + row.revision, 0);
}

export const inputRevision = (payload: unknown) =>
  (payload as { memoryInputRevision?: number } | null)?.memoryInputRevision;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** How many earlier turns one turn is followed back through. */
const MAX_EARLIER_TURNS = 20;
/** A turn that ended without completing was never reviewed for memory on its own. */
const UNFINISHED = ["failed", "cancelled", "interrupted"];

// Voice handoffs and call records are posted as user messages but include assistant words
// and generated instructions. Neither review can use those as statements by the owner.
const liveCallMessage = /^(?:Notes from a live call(?: \([\d:]+\))?, for the record\.)|\n\n\((?:From the live call\.|The caller's own words, from speech-to-text)/u;

/** A peer handoff can be projected into a DM with the same sender label as a user. */
export const isOwnerText = (message: {
  sender: string;
  senderBotId: string | null;
  content: string;
  metadata: unknown;
}) =>
  message.sender === "user" &&
  message.senderBotId === null &&
  !liveCallMessage.test(message.content) &&
  !(message.metadata && typeof message.metadata === "object" && "fromAgent" in message.metadata);

export const replyRetryTypes = ["ack.redrive", "runtime.reconcile"];

/** A retry must also pass retryTypedSource before any text can be learned. */
export const directMemoryRunFilter = {
  deliveryId: null,
  OR: [
    { origin: "user", inboxEvents: { some: { status: "completed", type: "user.message" } } },
    {
      origin: "handoff_resume",
      inboxEvents: { some: { status: "completed", type: { in: replyRetryTypes } } },
    },
  ],
} satisfies Prisma.RunWhereInput;

/** Recovery prompts are host-written. Follow only the server's recorded retry links
 * to a failed owner message in this chat. Neither the nudge nor its embedded copy of
 * the original text is evidence. Recheck this chain at settlement, review and dream. */
export async function retryTypedSource(db: Db, botId: string, runId: string) {
  const seen = new Set<string>();
  const replayed = new Set<string>();
  let channelId: string | undefined;
  let id = runId;
  while (UUID.test(id) && !seen.has(id) && seen.size <= MAX_EARLIER_TURNS) {
    seen.add(id);
    const wake = await db.inboxEvent.findFirst({
      where: {
        botId,
        runId: id,
        run: {
          botId,
          deliveryId: null,
          memoryLearningSuppressed: false,
          requestStoppedAt: null,
          status: id === runId ? "completed" : { in: ["failed", "interrupted"] },
          channel: { kind: "bot_dm", archivedAt: null, members: { some: { botId } } },
        },
      },
      select: {
        type: true,
        payload: true,
        idempotencyKey: true,
        status: true,
        run: {
          select: {
            origin: true,
            channelId: true,
            userMessageId: true,
            messages: {
              where: { role: "user", status: "completed" },
              select: { id: true, clientId: true },
            },
          },
        },
      },
    });
    if (!wake?.run.channelId || wakePeerBotId(wake.type, wake.payload)) return null;
    channelId ??= wake.run.channelId;
    if (channelId !== wake.run.channelId || (id === runId && wake.status !== "completed"))
      return null;
    const payload = wake.payload as { clientId?: unknown; interruptedRunId?: unknown } | null;
    if (wake.run.origin === "user" && wake.type === "user.message" && id !== runId) {
      const clientId = wake.run.messages.find((m) => m.id === wake.run.userMessageId)?.clientId;
      if (!clientId || payload?.clientId !== clientId) return null;
      return { runId: id, clientId, replayed: [...replayed], inputRevision: inputRevision(wake.payload) };
    }
    if (wake.run.origin !== "handoff_resume" || !replyRetryTypes.includes(wake.type)) return null;
    for (const earlier of takenOverRunIds(wake.payload)) replayed.add(earlier);
    const parent =
      wake.type === "ack.redrive"
        ? /^ack-redrive:(.+)$/.exec(wake.idempotencyKey)?.[1]
        : payload?.interruptedRunId;
    if (typeof parent !== "string") return null;
    id = parent;
  }
  return null;
}

/** The turns a wake took over: the one its typed message superseded (recorded when the
 * message was accepted) and those whose undelivered input it replayed (recorded by the
 * worker when the model received them). */
const takenOverRunIds = (payload: unknown): string[] => {
  const value = (payload ?? {}) as { interruptedRunId?: unknown; replayedRunIds?: unknown };
  return [
    value.interruptedRunId,
    ...(Array.isArray(value.replayedRunIds) ? value.replayedRunIds : []),
  ].filter((id): id is string => typeof id === "string" && UUID.test(id));
};

/**
 * The earlier messages the owner typed that a direct-chat turn answered along with its own,
 * oldest first, as the chat shows them. A typed message that arrives while the bot is still
 * answering an earlier one supersedes that turn, and a turn that failed before its input
 * reached the model has the input replayed into the next one. Those earlier turns never
 * complete, so memory never reviews them; the turn that took over is the one that answered
 * their messages. Only unfinished turns the owner typed in the same chat count, and the
 * trail stops at a turn whose learning a memory request switched off.
 */
export async function earlierTypedMessagesAnswered(
  db: Db,
  botId: string,
  runId: string,
  replayed: string[] = []
): Promise<{ messages: Array<{ id: string; content: string; createdAt: Date }>; omitReply: boolean }> {
  const typedTurn = (id: string) =>
    db.inboxEvent.findFirst({
      where: { runId: id, botId, type: "user.message", run: { origin: "user", deliveryId: null } },
      orderBy: { createdAt: "asc" },
      select: {
        payload: true,
        run: { select: { status: true, channelId: true, memoryLearningSuppressed: true } },
      },
    });
  const channelOf = (turn: { payload: unknown; run: { channelId: string | null } }) => {
    const recorded = (turn.payload as { channelId?: unknown } | null)?.channelId;
    return turn.run.channelId ?? (typeof recorded === "string" ? recorded : null);
  };
  const own = await typedTurn(runId);
  const channelId = own && channelOf(own);
  let omitReply = false;
  if (!own || !channelId) return { messages: [], omitReply };
  const seen = new Set([runId]);
  const clientIds: string[] = [];
  const pending = [...takenOverRunIds(own.payload), ...replayed];
  while (pending.length && seen.size <= MAX_EARLIER_TURNS) {
    const id = pending.shift();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const turn = await typedTurn(id);
    if (!turn || channelOf(turn) !== channelId || !UNFINISHED.includes(turn.run.status)) continue;
    if (turn.run.memoryLearningSuppressed || inputRevision(turn.payload) !== inputRevision(own.payload)) {
      // A single reply can quote both messages. Its old and new parts cannot be
      // separated reliably, so review only the still-eligible typed text.
      omitReply = true;
      continue;
    }
    const clientId = (turn.payload as { clientId?: unknown } | null)?.clientId;
    if (typeof clientId === "string") clientIds.push(clientId);
    pending.push(...takenOverRunIds(turn.payload));
  }
  if (!clientIds.length) return { messages: [], omitReply };
  const messages = await db.channelMessage.findMany({
    where: { channelId, sender: "user", senderBotId: null, clientId: { in: clientIds } },
    orderBy: { sequence: "asc" },
    select: {
      id: true,
      content: true,
      createdAt: true,
      sender: true,
      senderBotId: true,
      metadata: true,
    },
  });
  // Only text the owner typed and the chat still shows. A deleted message supplies nothing.
  return {
    messages: messages
      .filter((message) => message.content.trim() && isOwnerText(message))
      .map(({ id, content, createdAt }) => ({ id, content, createdAt })),
    omitReply,
  };
}
