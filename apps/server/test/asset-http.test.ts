import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { AssetStore } from "@openteam/messaging";
import { assetResponse } from "../src/asset-http";

const roots: string[] = [];
const noAgentAttachment = { agentAttachmentPath: async () => null };
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const temp = async (prefix: string) => { const root = await mkdtemp(join(tmpdir(), prefix)); roots.push(root); return root; };
const fixture = async () => {
  const root = await temp("openteam-asset-http-");
  const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
  const ref = await assets.ingestBytes({ fileName: "report.txt", mimeType: "text/plain", bytes: Buffer.from("0123456789") });
  let fallbackLookups = 0;
  const get = (query = "", init?: RequestInit) => {
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}${query}`);
    return assetResponse(assets, { agentAttachmentPath: async () => { fallbackLookups++; return null; } }, new Request(url, init), url, ref.assetId);
  };
  return { get, assets, ref, assetId: ref.assetId, fallbackLookups: () => fallbackLookups };
};

test("serves immutable content with a sanitized inline filename and locked-down headers", async () => {
  const f = await fixture();
  const response = await f.get("?name=../report.txt");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("0123456789");
  expect(Object.fromEntries(["content-type", "content-length", "x-content-type-options", "content-security-policy", "cross-origin-resource-policy"].map(name => [name, response.headers.get(name)]))).toEqual({
    "content-type": "text/plain; charset=utf-8", "content-length": "10", "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'", "cross-origin-resource-policy": "same-origin",
  });
  expect(response.headers.get("content-disposition")).toContain('inline; filename="report.txt"');
  expect(response.headers.get("etag")).toBe(`"${f.assetId}"`);
  expect(f.fallbackLookups()).toBe(0);
});

test("supports exact, suffix and HEAD ranges and rejects malformed or out-of-bounds ones", async () => {
  const f = await fixture();
  const exact = await f.get("", { headers: { range: "bytes=2-5" } });
  expect(exact.status).toBe(206);
  expect(exact.headers.get("content-range")).toBe("bytes 2-5/10");
  expect(await exact.text()).toBe("2345");
  expect(await (await f.get("", { headers: { range: "bytes=-3" } })).text()).toBe("789");
  const head = await f.get("", { method: "HEAD", headers: { range: "bytes=4-" } });
  expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([206, "6", ""]);
  for (const range of ["bytes=", "bytes=10-12", "bytes=7-2", "bytes=0-1,4-5"]) {
    const response = await f.get("?download=1", { headers: { range } });
    expect([response.status, response.headers.get("content-range")]).toEqual([416, "bytes */10"]);
  }
});

test("serves the agent-local attachment after staging metadata is gone", async () => {
  const root = await temp("openteam-agent-attachment-http-");
  const bytes = Buffer.from("agent-local-authority");
  const assetId = createHash("sha256").update(bytes).digest("hex");
  const path = join(root, `${assetId}.txt`);
  await writeFile(path, bytes);
  const url = new URL(`http://openteam.test/api/v0/assets/${assetId}?name=local.txt`);
  const response = await assetResponse(new AssetStore({ root: join(root, "empty-staging"), allowedFileRoots: [root] }), { agentAttachmentPath: async () => path }, new Request(url), url, assetId);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("agent-local-authority");
  expect(response.headers.get("content-type")).toContain("text/plain");
});

describe("display-sized asset previews", () => {
  test("uses oriented device-pixel dimensions and preserves the original payload", async () => {
    const { assets } = await fixture();
    // Stored landscape pixels with orientation 6 are displayed as portrait.
    const pixels = Buffer.alloc(1600 * 1200 * 3);
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = (index * 37 + Math.floor(index / 401)) % 256;
    }
    const bytes = await sharp(pixels, { raw: { width: 1600, height: 1200, channels: 3 } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const ref = await assets.ingestBytes({ fileName: "photo.jpg", mimeType: "image/jpeg", bytes });
    const original = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}`);
    const url = new URL(original);
    url.pathname += "/preview";
    url.search = "width=480&height=640&fit=cover";
    const response = await assetResponse(assets, noAgentAttachment, new Request(url), url, ref.assetId, true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    const preview = Buffer.from(await response.arrayBuffer());
    expect(preview.length).toBeLessThan(bytes.length);
    expect(await sharp(preview).metadata()).toMatchObject({ width: 480, height: 640 });

    original.searchParams.set("download", "1");
    const download = await assetResponse(assets, noAgentAttachment, new Request(original), original, ref.assetId);
    expect(download.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
  });

  test("resizes static PNGs without losing transparency", async () => {
    const { assets } = await fixture();
    const width = 320;
    const height = 256;
    const input = Buffer.alloc(width * height * 4);
    for (let offset = 0; offset < input.length; offset += 4) {
      const pixel = offset / 4;
      input[offset] = pixel % 256;
      input[offset + 1] = Math.floor(pixel / 17) % 256;
      input[offset + 2] = Math.floor(pixel / width) % 256;
      input[offset + 3] = pixel % width < width / 2 ? 0 : 255;
    }
    const png = await sharp(input, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const ref = await assets.ingestBytes({ fileName: "transparent.png", mimeType: "image/png", bytes: png });
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}/preview?width=80&height=64&fit=contain`);
    const response = await assetResponse(assets, noAgentAttachment, new Request(url), url, ref.assetId, true);
    expect(response.status).toBe(200);
    const preview = sharp(Buffer.from(await response.arrayBuffer()));
    expect(await preview.metadata()).toMatchObject({ width: 80, height: 64, hasAlpha: true });
    const rgba = await preview.raw().toBuffer();
    expect(rgba[3]).toBe(0);
    expect(rgba[79 * 4 + 3]).toBe(255);
  });

  test("does not render unsupported or undersized sources", async () => {
    const { assets, ref } = await fixture();
    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: "#abc0" } })
      .png()
      .toBuffer();
    const small = await assets.ingestBytes({ fileName: "tiny.png", mimeType: "image/png", bytes: png });
    for (const asset of [ref, small]) {
      const url = new URL(`http://openteam.test/api/v0/assets/${asset.assetId}/preview?width=320&height=320&fit=contain`);
      const response = await assetResponse(assets, noAgentAttachment, new Request(url), url, asset.assetId, true);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
  });
});
