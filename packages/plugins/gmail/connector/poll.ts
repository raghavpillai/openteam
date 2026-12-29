import addressparser from "nodemailer/lib/addressparser";
import { GoogleApiError, segment, type GoogleApi } from "../../_shared/google";
import { mapConcurrent } from "../../_shared/reference";
import { headersOf } from "./messages";

const LIMIT = 50;
const messageHeaders = ["From", "Subject", "Auto-Submitted", "List-Id"];

type Checkpoint = { inbox: string; historyId: string; checkedAt: string; pageToken?: string };
type GmailCursor = Checkpoint &
  ({ mode: "history"; offset?: number } | { mode: "sync"; since: string });
type GmailMessage = {
  id: string;
  threadId: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: { headers?: Array<{ name: string; value: string }> };
};
type HistoryPage = {
  history?: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>;
  nextPageToken?: string;
  historyId: string;
};

const asObject = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const historyId = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function readCursor(raw: unknown, inbox: string): GmailCursor | null {
  const cursor = asObject(raw);
  if (cursor.inbox !== inbox || !historyId(cursor.historyId) || !timestamp(cursor.checkedAt))
    return null;
  const checkpoint = {
    inbox,
    historyId: cursor.historyId,
    checkedAt: cursor.checkedAt,
    ...(typeof cursor.pageToken === "string" ? { pageToken: cursor.pageToken } : {}),
  };
  if (cursor.mode === "sync" && timestamp(cursor.since))
    return { ...checkpoint, mode: "sync", since: cursor.since };
  if (cursor.mode === "history")
    return {
      ...checkpoint,
      mode: "history",
      ...(typeof cursor.offset === "number" &&
      Number.isSafeInteger(cursor.offset) &&
      cursor.offset > 0
        ? { offset: cursor.offset }
        : {}),
    };
  return null;
}

async function newMail(api: GoogleApi, ids: string[], inbox: string, since: string) {
  const minimum = Date.parse(since);
  const messages = await mapConcurrent([...new Set(ids)], async (id) => {
    const message: GmailMessage | null = await api
      .request(`/messages/${segment(id)}`, {
        format: "metadata",
        metadataHeaders: messageHeaders,
        fields: "id,threadId,internalDate,labelIds,payload(headers)",
      })
      .catch((error: unknown) => {
        // The user may delete a message between listing its addition and fetching its headers.
        if (error instanceof GoogleApiError && error.status === 404) return null;
        throw error;
      });
    if (
      !message?.id ||
      !message.threadId ||
      !message.internalDate ||
      !message.labelIds?.includes("INBOX") ||
      message.labelIds.some((label) => ["DRAFT", "SENT", "SPAM", "TRASH"].includes(label))
    )
      return;
    const receivedAt = new Date(Number(message.internalDate));
    if (!(receivedAt.getTime() >= minimum)) return;
    const headers = headersOf(message);
    const addresses = addressparser(headers.from ?? "", { flatten: true });
    const sender = addresses[0]?.address?.toLowerCase() ?? "";
    if (sender === inbox) return;
    const subject = (headers.subject ?? "").replace(/\s+/g, " ").slice(0, 512);
    return {
      id: `${inbox}:${message.id}`,
      kind: "received",
      text: [
        `From: ${headers.from ?? ""}`,
        `Subject: ${subject}`,
        headers["auto-submitted"] ? `Auto-Submitted: ${headers["auto-submitted"]}` : "",
        headers["list-id"] ? `List-Id: ${headers["list-id"]}` : "",
        "Read the conversation with the selected Gmail account's get_thread tool.",
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 8_000),
      occurredAt: receivedAt.toISOString(),
      channel: inbox,
      actor: sender,
      subject,
      messageId: message.id,
      threadId: message.threadId,
    };
  });
  return messages.filter((message) => message !== undefined);
}

export async function pollGmail(api: GoogleApi, rawCursor: unknown, mailboxes: unknown) {
  // Capture the current provider identity and history position before listing. The
  // saved position covers mail that arrives during a recovery scan.
  const checkedAt = new Date().toISOString();
  const profile: { emailAddress?: string; historyId?: string } = await api.request("/profile");
  const inbox = profile.emailAddress?.trim().toLowerCase();
  if (!inbox || !historyId(profile.historyId))
    throw new Error("Gmail did not return its mailbox and history ID");
  const since = asObject(mailboxes)[inbox];
  if (!timestamp(since)) return { events: [], cursor: rawCursor };

  const baseline: Checkpoint = { inbox, historyId: profile.historyId, checkedAt };
  const cursor = readCursor(rawCursor, inbox);
  const sync = async (checkpoint: Extract<GmailCursor, { mode: "sync" }>) => {
    const page: { messages?: Array<{ id: string }>; nextPageToken?: string } = await api.request(
      "/messages",
      {
        labelIds: "INBOX",
        q: `after:${Math.floor(Date.parse(checkpoint.since) / 1000) - 1}`,
        maxResults: LIMIT,
        pageToken: checkpoint.pageToken,
      }
    );
    const events = await newMail(
      api,
      (page.messages ?? []).map((message) => message.id),
      inbox,
      since
    );
    const next: GmailCursor = page.nextPageToken
      ? { ...checkpoint, pageToken: page.nextPageToken }
      : {
          mode: "history",
          inbox,
          historyId: checkpoint.historyId,
          checkedAt: checkpoint.checkedAt,
        };
    return { events, cursor: next };
  };
  if (!cursor) return sync({ ...baseline, mode: "sync", since });
  if (cursor.mode === "sync") {
    try {
      return await sync(cursor);
    } catch (error) {
      if (
        !cursor.pageToken ||
        !(error instanceof GoogleApiError) ||
        ![400, 404].includes(error.status)
      )
        throw error;
      // A page token can expire across downtime. IDs already delivered are deduplicated.
      return sync({ ...baseline, mode: "sync", since: cursor.since });
    }
  }

  let page: HistoryPage;
  try {
    page = await api.request("/history", {
      startHistoryId: cursor.historyId,
      historyTypes: "messageAdded",
      labelId: "INBOX",
      maxResults: LIMIT,
      pageToken: cursor.pageToken,
    });
  } catch (error) {
    if (
      !(error instanceof GoogleApiError) ||
      !(error.status === 404 || (cursor.pageToken && error.status === 400))
    )
      throw error;
    // Recovery covers the unscanned interval, but remains bounded by when the watch started.
    return sync({
      ...baseline,
      mode: "sync",
      since: cursor.checkedAt > since ? cursor.checkedAt : since,
    });
  }
  const ids = (page.history ?? []).flatMap((entry) =>
    (entry.messagesAdded ?? []).map(({ message }) => message.id)
  );
  const offset = cursor.offset ?? 0;
  const events = await newMail(api, ids.slice(offset, offset + LIMIT), inbox, since);
  let next: GmailCursor;
  if (ids.length > offset + LIMIT) {
    next = { ...cursor, offset: offset + LIMIT };
  } else if (page.nextPageToken) {
    next = {
      mode: "history",
      inbox,
      historyId: cursor.historyId,
      checkedAt: cursor.checkedAt,
      pageToken: page.nextPageToken,
    };
  } else {
    // Keep the position sampled before the request as the safe resync lower bound.
    if (!historyId(page.historyId)) throw new Error("Gmail did not return a history ID");
    next = { ...baseline, mode: "history", historyId: page.historyId };
  }
  return { events, cursor: next };
}
