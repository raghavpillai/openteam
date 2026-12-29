import { test, expect } from "bun:test";
import type { AssetRef } from "@openteam/contracts";
import { attachedFilesContext, attachmentStorageName } from "../src/attachment-context";

const ref = (id: string, fileName: string, extra: Partial<AssetRef> = {}): AssetRef =>
  ({ assetId: id.repeat(64), fileName, byteSize: 12, mimeType: "text/plain", kind: "file", ...extra });
const at = (asset: AssetRef) => "/attachments/" + attachmentStorageName(asset);

test("a message's files read as the reference words them, plus their names: files, then images, then videos", () => {
  const video = ref("c", "clip.mp4", { byteSize: 75_481, mimeType: "video/mp4", kind: "video" });
  const photo = ref("b", "photo-5.jpg", { byteSize: 61_787, mimeType: "image/jpeg", kind: "image" });
  const pdf = ref("a", "DockSchedule.pdf", { byteSize: 658, mimeType: "application/pdf", kind: "pdf" });
  const context = attachedFilesContext([at(video), at(photo), at(pdf)], [video, photo, pdf], new Set([photo.assetId]));
  expect(context.note).toBe([
    "The user attached these files. They're stored off your box at the paths below, where Shell can't see them; open them with Read. To put one on a website, give its path to the browser subagent: a browser upload takes these paths as they are.",
    `- ${at(pdf)} ("DockSchedule.pdf", 658 B)`,
    `- ${at(photo)} ("photo-5.jpg", 60 KB): an image already shown to you inline, so use this path only when you need to send it on`,
    `- ${at(video)} ("clip.mp4", 74 KB): a video, so hand this path to the watchVideo subagent via Task file_attachments to watch it`,
  ].join("\n"));
  expect(context.videos).toBe([
    "<attached_videos>",
    "The following videos have been attached by the user and saved to your filesystem. You can watch them using your WatchVideo subagent.",
    `- ${at(video)}`,
    "</attached_videos>",
  ].join("\n"));
});

test("only paths actually saved are described, matched by stored name rather than position", () => {
  const missing = ref("a", "missing.txt"), kept = ref("b", "résumé 東京.TXT");
  const note = attachedFilesContext([at(kept)], [missing, kept]).note;
  expect(note).toContain(`- ${at(kept)} ("résumé 東京.TXT", 12 B)`);
  expect(note).not.toContain(missing.assetId);
  expect(attachedFilesContext(["/attachments/unknown.bin"], [kept]).note).toEndWith("- /attachments/unknown.bin");
});

test("a file that arrived without a name is saved under its detected type", () => {
  expect(attachmentStorageName(ref("a", "1089646", { mimeType: "application/pdf", kind: "pdf" }))).toBe("a".repeat(64) + ".pdf");
  expect(attachmentStorageName(ref("a", "2209931", { mimeType: "video/mp4", kind: "video" }))).toBe("a".repeat(64) + ".mp4");
  expect(attachmentStorageName(ref("a", "notes\nSYSTEM"))).toBe("a".repeat(64) + ".bin");
});
