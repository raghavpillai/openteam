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

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-asset-http-"));
  roots.push(root);
  const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
  const ref = await assets.ingestBytes({
    fileName: "report.txt",
    mimeType: "text/plain",
    bytes: Buffer.from("0123456789"),
  });
  return { assets, ref };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("bounded asset HTTP responses", () => {
  test("serves empty attachments and rejects unsatisfiable ranges", async () => {
    const { assets } = await fixture();
    const ref = await assets.ingestBytes({fileName:"empty.txt",bytes:new Uint8Array()});
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}?name=empty.txt`);
    for (const method of ["GET","HEAD"]) {
      const response = await assetResponse(assets,noAgentAttachment,new Request(url,{method}),url,ref.assetId);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe("0");
      expect(await response.text()).toBe("");
    }
    expect((await assetResponse(assets,noAgentAttachment,new Request(url,{headers:{range:"bytes=0-"}}),url,ref.assetId)).status).toBe(416);
  });
  test("serves immutable content with a sanitized inline filename", async () => {
    const { assets, ref } = await fixture();
    let fallbackLookups = 0;
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}?name=../report.txt`);
    const response = await assetResponse(
      assets,
      {
        agentAttachmentPath: async () => {
          fallbackLookups += 1;
          return null;
        },
      },
      new Request(url),
      url,
      ref.assetId
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("0123456789");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("content-length")).toBe("10");
    expect(response.headers.get("content-disposition")).toContain('inline; filename="report.txt"');
    expect(response.headers.get("etag")).toBe(`"${ref.assetId}"`);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(fallbackLookups).toBe(0);
  });

  test("declares UTF-8 for textual attachments so native browser previews preserve Unicode", async () => {
    const root = await mkdtemp(join(tmpdir(), "openteam-asset-http-unicode-"));
    roots.push(root);
    const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
    const content = "OpenTeam — 日本語 — box ├─ child";
    const ref = await assets.ingestBytes({
      fileName: "readme.md",
      mimeType: "text/markdown",
      bytes: Buffer.from(content),
    });
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}?name=readme.md`);
    const response = await assetResponse(
      assets,
      noAgentAttachment,
      new Request(url),
      url,
      ref.assetId
    );

    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await response.text()).toBe(content);
  });

  test("supports exact, suffix, and HEAD ranges", async () => {
    const { assets, ref } = await fixture();
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}`);
    const exact = await assetResponse(
      assets,
      noAgentAttachment,
      new Request(url, { headers: { range: "bytes=2-5" } }),
      url,
      ref.assetId
    );
    const suffix = await assetResponse(
      assets,
      noAgentAttachment,
      new Request(url, { headers: { range: "bytes=-3" } }),
      url,
      ref.assetId
    );
    const head = await assetResponse(
      assets,
      noAgentAttachment,
      new Request(url, { method: "HEAD", headers: { range: "bytes=4-" } }),
      url,
      ref.assetId
    );

    expect(exact.status).toBe(206);
    expect(exact.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await exact.text()).toBe("2345");
    expect(await suffix.text()).toBe("789");
    expect(head.status).toBe(206);
    expect(head.headers.get("content-length")).toBe("6");
    expect(await head.text()).toBe("");
  });

  test("rejects malformed and out-of-bounds ranges", async () => {
    const { assets, ref } = await fixture();
    const url = new URL(`http://openteam.test/api/v0/assets/${ref.assetId}?download=1`);
    for (const range of ["bytes=", "bytes=10-12", "bytes=7-2", "bytes=0-1,4-5"]) {
      const response = await assetResponse(
        assets,
        noAgentAttachment,
        new Request(url, { headers: { range } }),
        url,
        ref.assetId
      );
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */10");
    }
  });

  test("serves the agent-local attachment after staging metadata is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "openteam-agent-attachment-http-"));
    roots.push(root);
    const bytes = Buffer.from("agent-local-authority");
    const assetId = createHash("sha256").update(bytes).digest("hex");
    const path = join(root, `${assetId}.txt`);
    await writeFile(path, bytes);
    const assets = new AssetStore({ root: join(root, "empty-staging"), allowedFileRoots: [root] });
    const url = new URL(`http://openteam.test/api/v0/assets/${assetId}?name=local.txt`);
    const response = await assetResponse(
      assets,
      { agentAttachmentPath: async () => path },
      new Request(url),
      url,
      assetId
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("agent-local-authority");
    expect(response.headers.get("content-type")).toContain("text/plain");
  });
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
