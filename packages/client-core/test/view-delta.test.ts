import { expect, test } from "bun:test";
import { createJsonTransport } from "../src/http";

const tag = "a".repeat(43);
const nextTag = "b".repeat(43);
const full = {
  messages: [{ id: "1" }, { id: "2" }],
  threadContext: [{ id: "root" }],
  revision: "2",
};
const envelope = (value: unknown, metadata: unknown = { tag }) =>
  Response.json({ _openteamView: metadata, value });

test("chat view requests reconstruct reordered rows, scope their base and recover from invalid deltas", async () => {
  let token = "alpha";
  const requests: string[] = [];
  const replies = [
    envelope(full),
    envelope(
      { messages: [1, { id: "3" }], threadContext: null, revision: "3" },
      {
        tag: nextTag,
        base: tag,
        arrays: ["messages", "threadContext"],
      }
    ),
    envelope({ messages: [99] }, { tag, base: nextTag, arrays: ["messages"] }),
    envelope(full),
    Response.json(full),
  ];
  const transport = createJsonTransport({
    baseUrl: "http://localhost",
    getAuthToken: () => token,
    fetch: async (_url, init) => {
      requests.push(new Headers(init?.headers).get("accept")!);
      return replies.shift()!;
    },
  });
  const prefix = "application/json; openteam-view=";
  const path = "/api/v0/channels/chat/history";
  expect(await transport.project<unknown>(path + "?limit=24")).toEqual(full);
  expect(await transport.project<unknown>(path + "?limit=60")).toEqual({
    messages: [{ id: "2" }, { id: "3" }],
    threadContext: [{ id: "root" }],
    revision: "3",
  });
  expect(await transport.project<unknown>(path)).toEqual(full);
  token = "beta";
  expect(await transport.project<unknown>(path)).toEqual(full);
  expect(requests).toEqual(["1", tag, nextTag, "1", "1"].map((value) => prefix + value));
});
