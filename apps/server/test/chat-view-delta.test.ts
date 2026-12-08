import { expect, test } from "bun:test";
import { ChatViewDelta, chatViewJson } from "../src/chat-view-delta";

const first = { id: "first", content: "Original" };
const second = { id: "second", content: "Another message" };
const third = { id: "third", content: "New message" };
const page = { messages: [first, second], threadContext: [third], revision: "10" };

test("chat views reuse only byte-equivalent rows and preserve page order and revision", () => {
  const views = new ChatViewDelta();
  const base = views.encode("chat", "1", page);
  if (!("_openteamView" in base)) throw new Error("Expected a view tag");
  const next = views.encode("chat", base._openteamView.tag, {
    ...page,
    messages: [second, { ...first, content: "Edited" }],
    revision: "11",
  });
  expect(next).toMatchObject({
    _openteamView: { base: base._openteamView.tag, arrays: ["messages", "threadContext"] },
    value: { messages: [1, { ...first, content: "Edited" }], threadContext: null, revision: "11" },
  });
  expect(
    views.encode("chat", base._openteamView.tag, {
      ...page,
      messages: [third],
      threadContext: [],
      revision: "12",
    })
  ).toMatchObject({ value: { messages: [third], threadContext: [], revision: "12" } });
});

test("view tags are isolated by chat and session and recover with a full view after restart", async () => {
  const path = "/api/channels/one/history";
  const request = (tag?: string) =>
    new Request(
      "http://localhost" + path,
      tag ? { headers: { accept: "application/json; openteam-view=" + tag } } : {}
    );
  const full = await chatViewJson(
    { path, request: request("1"), authenticatedSessionId: "one" },
    page
  );
  expect(full.headers.get("vary")).toBe("Accept, Accept-Encoding");
  expect(full.headers.get("x-openteam-view")).toBe("1");
  const {
    _openteamView: { tag },
  } = await full.json();
  for (const [otherPath, session] of [
    [path, "other"],
    ["/api/channels/two/history", "one"],
  ]) {
    const other = await chatViewJson(
      { path: otherPath!, request: request(tag), authenticatedSessionId: session! },
      page
    );
    expect(await other.json()).toMatchObject({ value: page });
  }
  const restarted = new ChatViewDelta().encode("chat", tag, page);
  expect(restarted).toMatchObject({ value: page });
  const legacy = await chatViewJson(
    { path, request: request(), authenticatedSessionId: "one" },
    page
  );
  expect(legacy.headers.get("x-openteam-view")).toBeNull();
  expect(await legacy.json()).toEqual(page);
});
