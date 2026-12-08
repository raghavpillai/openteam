import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { chatJson } from "../src/http";

const transcript = { content: "A representative chat message. ".repeat(100) };
const client = (encoding?: string) =>
  new Request("http://localhost/api/v0/client-bootstrap", {
    headers: encoding ? { "accept-encoding": encoding } : undefined,
  });

test("chat JSON compresses for gzip clients and keeps the original content and headers", async () => {
  const response = await chatJson(client("br, GZIP;q=0.5"), transcript, {
    "server-timing": "bootstrap;dur=2",
  });
  expect(response.headers.get("content-encoding")).toBe("gzip");
  expect(response.headers.get("vary")).toBe("Accept-Encoding");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("server-timing")).toBe("bootstrap;dur=2");
  const bytes = await response.bytes();
  expect(bytes.length).toBeLessThan(JSON.stringify(transcript).length);
  expect(JSON.parse(gunzipSync(bytes).toString())).toEqual(transcript);
});

test("chat JSON preserves identity for older clients, explicit opt-outs and small replies", async () => {
  for (const encoding of [undefined, "br", "gzip;q=0, *;q=1"]) {
    const response = await chatJson(client(encoding), transcript);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.json()).toEqual(transcript);
  }
  const response = await chatJson(client("gzip"), { events: [] });
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await response.json()).toEqual({ events: [] });
});
