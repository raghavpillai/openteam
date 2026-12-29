import { test, expect } from "bun:test";
import { mkdir, writeFile, symlink, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { attachmentPath, attachmentRoots, loadAttachmentImages, uploadedAttachmentRoots } from "../../src/runtime/attachments";
import { tempDirs } from "../temp";
const tempDir = tempDirs();

test("attachment roots include only the trusted owner's uploads", () => {
  const owner = "11111111-1111-4111-8111-111111111111";
  expect(attachmentRoots(owner)).toHaveLength(2);
  expect(attachmentRoots(owner)[1]).toEndWith(`/agents/${owner}/attachments`);
  expect(attachmentRoots("../../.pi")).toEqual(["/workspace"]);
  // Browser uploads take the same folder, where the server saves a message's files, and no other.
  expect(uploadedAttachmentRoots(owner)).toEqual([attachmentRoots(owner)[1]!]);
  expect(uploadedAttachmentRoots("../../.pi")).toEqual([]);
  expect(uploadedAttachmentRoots()).toEqual([]);
});

test("media paths accept workspace and owner uploads but reject sibling and symlink escapes", async () => {
  const dir = await realpath(await tempDir("attachment-scope-"));
  const workspace = join(dir,"workspace"), uploads = join(dir,"owner","attachments"), sibling = join(dir,"other","attachments");
  for (const root of [workspace,uploads,sibling]) { await mkdir(root,{recursive:true}); await writeFile(join(root,"image.png"),"fixture"); }
  const roots = [workspace,uploads];
  expect(await attachmentPath(workspace,"image.png",roots)).toBe(join(workspace,"image.png"));
  expect(await attachmentPath(workspace,join(uploads,"image.png"),roots)).toBe(join(uploads,"image.png"));
  await expect(attachmentPath(workspace,join(sibling,"image.png"),roots)).rejects.toThrow("owning agent");
  await expect(attachmentPath(workspace,"../other/attachments/image.png",roots)).rejects.toThrow("owning agent");
  await symlink(join(sibling,"image.png"),join(workspace,"escape.png"));
  await expect(attachmentPath(workspace,"escape.png",roots)).rejects.toThrow("resolves outside");
  const linkedRoot = join(dir,"linked-root");
  await symlink(sibling,linkedRoot);
  await expect(attachmentPath(workspace,join(linkedRoot,"image.png"),[linkedRoot])).rejects.toThrow("resolves outside");
});


test("a worker receives uploaded image bytes directly from its trusted parent's attachment directory", async () => {
  const dir = await realpath(await tempDir("attachment-image-"));
  const previous = process.env.OPENTEAM_AGENT_DATA_ROOT;
  process.env.OPENTEAM_AGENT_DATA_ROOT = dir;
  const owner = "11111111-1111-4111-8111-111111111111";
  try {
    const root = attachmentRoots(owner)[1]!;
    await mkdir(root, { recursive: true });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", "base64");
    const path = join(root, "fixture.png");
    await writeFile(path, png);
    const loaded = await loadAttachmentImages("/workspace", [path], owner);
    expect(loaded.images).toEqual([{type:"image", mimeType:"image/png", data:png.toString("base64")}]);
    expect(loaded.tempDirectories).toEqual([]);
    const alias = dir + "-alias";
    await symlink(dir, alias);
    try {
      process.env.OPENTEAM_AGENT_DATA_ROOT = alias;
      const aliasedPath = join(attachmentRoots(owner)[1]!, "fixture.png");
      expect((await loadAttachmentImages("/workspace", [aliasedPath], owner)).images).toEqual(loaded.images);
    } finally {
      process.env.OPENTEAM_AGENT_DATA_ROOT = dir;
      await rm(alias);
    }
    await expect(loadAttachmentImages("/workspace", [path], "22222222-2222-4222-8222-222222222222")).rejects.toThrow("owning agent");
  } finally {
    if (previous === undefined) delete process.env.OPENTEAM_AGENT_DATA_ROOT;
    else process.env.OPENTEAM_AGENT_DATA_ROOT = previous;
  }
});

test("attachment overflow is reported instead of silently dropping the 65th file", async () => {
  const previous = process.env.OPENTEAM_AGENT_DATA_ROOT;
  const dir = await realpath(await tempDir("attachment-count-"));
  process.env.OPENTEAM_AGENT_DATA_ROOT = dir;
  const owner = "11111111-1111-4111-8111-111111111111";
  try {
    const root = attachmentRoots(owner)[1]!;
    await mkdir(root, { recursive: true });
    const paths = await Promise.all(
      Array.from({ length: 65 }, async (_, i) => {
        const path = join(root, `${i}.png`);
        await writeFile(path, Buffer.from(`distinct image ${i}`));
        return path;
      })
    );
    expect((await loadAttachmentImages(root, paths.slice(0, 64), owner)).images).toHaveLength(64);
    await expect(loadAttachmentImages(root, paths, owner)).rejects.toThrow("A subagent can take at most 64 images in file_attachments. Attach fewer and try again.");
    await expect(loadAttachmentImages(root, [join(root, "missing.png")], owner)).rejects.toThrow(`Couldn't read the attached image ${join(root, "missing.png")}: it was not found or is over 25 MB.`);
  } finally {
    if (previous === undefined) delete process.env.OPENTEAM_AGENT_DATA_ROOT;
    else process.env.OPENTEAM_AGENT_DATA_ROOT = previous;
  }
});

test.skipIf(!Bun.which("ffmpeg"))(
  "video frames cannot crowd later image attachments out of the model input",
  async () => {
    const previous = process.env.OPENTEAM_AGENT_DATA_ROOT;
    const dir = await realpath(await tempDir("attachment-video-count-"));
    process.env.OPENTEAM_AGENT_DATA_ROOT = dir;
    const owner = "11111111-1111-4111-8111-111111111111";
    try {
      const root = attachmentRoots(owner)[1]!;
      await mkdir(root, { recursive: true });
      const video = join(root, "clip.mp4");
      const generated = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=16x16:r=1:d=120",
          "-c:v",
          "mpeg4",
          video,
        ],
        { stdout: "ignore", stderr: "pipe" }
      );
      const error = await new Response(generated.stderr).text();
      expect(await generated.exited, error).toBe(0);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
        "base64"
      );
      const image = join(root, "last.png");
      await writeFile(image, png);
      // Each clip gives up to 12 frames; one slot stays reserved for every later attachment.
      const many = Array(60).fill(image);
      const crowded = await loadAttachmentImages(root, [video, video, ...many], owner);
      try {
        expect(crowded.images).toHaveLength(64);
        expect(crowded.images.slice(-60).every((item) => item.mimeType === "image/png")).toBe(true);
        expect(crowded.images.filter((item) => item.mimeType === "image/jpeg")).toHaveLength(4);
      } finally {
        await Promise.all(crowded.tempDirectories.map((path) => rm(path, { recursive: true, force: true })));
      }
      for (const imageCount of [1, 6]) {
        const loaded = await loadAttachmentImages(
          root,
          [video, video, ...Array(imageCount).fill(image)],
          owner
        );
        try {
          expect(loaded.images.length).toBeLessThanOrEqual(64);
          expect(loaded.images.slice(-imageCount)).toEqual(
            Array(imageCount).fill({
              type: "image",
              mimeType: "image/png",
              data: png.toString("base64"),
            })
          );
          expect(loaded.images.filter((image) => image.mimeType === "image/jpeg").length).toBe(24);
        } finally {
          await Promise.all(
            loaded.tempDirectories.map((path) => rm(path, { recursive: true, force: true }))
          );
        }
      }
    } finally {
      if (previous === undefined) delete process.env.OPENTEAM_AGENT_DATA_ROOT;
      else process.env.OPENTEAM_AGENT_DATA_ROOT = previous;
    }
  },
  15000
);
