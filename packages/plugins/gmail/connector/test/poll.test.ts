import { expect, test } from "bun:test";
import { harness } from "../../../test/parity-harness";
import { gmailTools } from "../server";
import { GoogleApi } from "../../../_shared/google";
import { pollGmail } from "../poll";

const inbox = "user@gmail.com";
const since = "2026-10-01T12:00:00.000Z";
const watches = { [inbox]: since };
const profile = { emailAddress: inbox, historyId: "9007199254740999" };
const message = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  threadId: "thread-a",
  internalDate: String(Date.parse("2026-10-01T12:00:01.000Z")),
  labelIds: ["INBOX"],
  payload: {
    headers: [
      { name: "From", value: '"Vendor, Inc." <billing@example.test>' },
      { name: "Subject", value: "Invoice available" },
    ],
  },
  ...overrides,
});

test("Gmail starts at watch creation and reads only metadata for new inbox mail", async () => {
  const h = harness(gmailTools, [
    profile,
    { messages: [{ id: "new" }, { id: "old" }, { id: "sent" }] },
    message("new"),
    message("old", { internalDate: String(Date.parse(since) - 1) }),
    message("sent", { labelIds: ["INBOX", "SENT"] }),
  ]);
  expect(h.tools.find((tool) => tool.name === "poll_new_mail")?._meta).toEqual({
    "openteam/hostOnly": true,
  });
  const result = await h.call("poll_new_mail", { cursor: null, mailboxes: watches });
  expect(result.events).toEqual([
    expect.objectContaining({
      id: `${inbox}:new`,
      kind: "received",
      channel: inbox,
      actor: "billing@example.test",
      threadId: "thread-a",
      messageId: "new",
      subject: "Invoice available",
    }),
  ]);
  expect(result.cursor).toMatchObject({ mode: "history", historyId: profile.historyId });
  expect(h.requests[1]?.url.searchParams.get("labelIds")).toBe("INBOX");
  expect(
    h.requests.slice(2).every(({ url }) => url.searchParams.get("format") === "metadata")
  ).toBe(true);
});

test("Gmail does not read history from a different signed-in account", async () => {
  const h = harness(gmailTools, [{ ...profile, emailAddress: "other@gmail.com" }]);
  const cursor = { mode: "history", inbox, historyId: profile.historyId, checkedAt: since };
  expect(await h.call("poll_new_mail", { cursor, mailboxes: watches })).toEqual({
    events: [],
    cursor,
  });
  expect(h.requests.map(({ url }) => url.pathname)).toEqual(["/profile"]);
});

test("Gmail resumes oversized history entries before advancing to the next page", async () => {
  const ids = Array.from({ length: 51 }, (_, index) => `message-${index}`);
  const page = {
    history: [{ messagesAdded: ids.map((id) => ({ message: { id } })) }],
    nextPageToken: "page-two",
    historyId: "9007199254741000",
  };
  const initial = { inbox, mode: "history", historyId: profile.historyId, checkedAt: since };
  const first = harness(gmailTools, [profile, page, ...ids.slice(0, 50).map((id) => message(id))]);
  const batch = await first.call("poll_new_mail", { cursor: initial, mailboxes: watches });
  expect(batch.events).toHaveLength(50);
  expect(batch.cursor).toEqual({ ...initial, offset: 50 });
  const second = harness(gmailTools, [profile, page, message(ids[50]!)]);
  const remainder = await second.call("poll_new_mail", {
    cursor: batch.cursor,
    mailboxes: watches,
  });
  expect(remainder.events).toMatchObject([{ messageId: ids[50] }]);
  expect(remainder.cursor).toEqual({ ...initial, pageToken: "page-two" });
  const third = harness(gmailTools, [profile, { historyId: page.historyId }]);
  const complete = await third.call("poll_new_mail", {
    cursor: remainder.cursor,
    mailboxes: watches,
  });
  expect(complete.cursor).toMatchObject({ mode: "history", historyId: page.historyId });
  expect(third.requests[1]?.url.searchParams.get("pageToken")).toBe("page-two");
});

test("Gmail resynchronizes an expired history checkpoint and skips a deleted message", async () => {
  const paths: URL[] = [];
  const checkedAt = "2026-10-01T12:00:00.500Z";
  const api = new GoogleApi(
    "https://gmail.googleapis.com/gmail/v1/users/me",
    "fixture",
    async (input) => {
      const url = new URL(input);
      paths.push(url);
      if (url.pathname.endsWith("/profile")) return Response.json(profile);
      if (url.pathname.endsWith("/history") || url.pathname.endsWith("/deleted"))
        return Response.json({}, { status: 404 });
      if (url.pathname.endsWith("/messages"))
        return Response.json({ messages: [{ id: "deleted" }, { id: "kept" }] });
      return Response.json(message("kept"));
    }
  );
  const result = await pollGmail(
    api,
    { inbox, mode: "history", historyId: "1", checkedAt },
    watches
  );
  expect(result.events).toMatchObject([{ messageId: "kept" }]);
  expect(paths[2]?.searchParams.get("q")).toBe(
    `after:${Math.floor(Date.parse(checkedAt) / 1000) - 1}`
  );
  expect(result.cursor).toMatchObject({ historyId: profile.historyId, mode: "history" });
});
