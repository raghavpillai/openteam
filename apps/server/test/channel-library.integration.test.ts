import { expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { ChannelLibraryService } from "../src/services/channel-library";
import { dbIt, type Harness } from "./harness";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const list = (h: Harness, channelId: string, cursor: string | null = null) =>
  Effect.runPromise(new ChannelLibraryService(h.db).list(channelId, cursor));
const names = (page: Awaited<ReturnType<typeof list>>) => page.items.map((item) => item.attachment.fileName);

dbIt("files a bot sends alone or with text reach the Library and search, and the text keeps its words", async h => {
  const bot = await h.bot("Library");
  const file = async (name: string, bytes: Buffer | string) => {
    await writeFile(join(h.dir, name), bytes);
    return pathToFileURL(join(h.dir, name)).href;
  };
  const send = async (input: Parameters<typeof h.messaging.sendVisible>[1]) => {
    const { acknowledgement } = await h.messaging.sendVisible(await h.turn(bot), input);
    return h.db.channelMessage.findUniqueOrThrow({ where: { id: (acknowledgement as { message_id: string }).message_id } });
  };
  const report = await send({ type: "attachment", url: await file("report.pdf", "%PDF-1.4"), alt: "Q3" });
  expect(report.content).toBe("report.pdf");
  expect(report.metadata).toMatchObject({ type: "attachment", attachments: [{ fileName: "report.pdf", alt: "Q3" }] });
  expect(report.metadata).not.toHaveProperty("attachment");
  const images = [{ url: await file("chart.png", PNG) }, { url: await file("table.png", PNG) }];
  const chart = await send({ type: "text", content: "Here is the chart you asked for.", images });
  expect(chart.content).toBe("Here is the chart you asked for.");

  expect(names(await list(h, bot.channelId!))).toEqual(["table.png", "chart.png", "report.pdf"]);
  expect(await h.db.$queryRaw<Array<{ kind: string; title: string }>>`SELECT kind, title FROM "SearchDocument" WHERE "messageId" IN (${report.id}::uuid, ${chart.id}::uuid) ORDER BY kind, title`).toEqual([
    { kind: "file", title: "chart.png" }, { kind: "file", title: "report.pdf" }, { kind: "file", title: "table.png" },
    { kind: "message", title: "Here is the chart you asked for." }, { kind: "message", title: "report.pdf" },
  ]);
}, 20_000);

dbIt("Library pages cover single and array attachments once each and skip malformed and user files", async h => {
  const bot = await h.bot("Library pages");
  const asset = (name: string) => ({ assetId: "a".repeat(64), fileName: name, mimeType: "application/pdf", byteSize: 1, kind: "file" });
  const expected: string[] = [];
  const rows: Array<{ sender: "agent" | "user"; metadata: object }> = [{ sender: "user", metadata: { attachments: [asset("user.pdf")] } }];
  for (let n = 0; n < 60; n++) {
    rows.push({ sender: "agent", metadata: { type: "attachment", attachment: asset(`single-${n}`) } });
    rows.push({ sender: "agent", metadata: { attachments: [asset(`first-${n}`), asset(`second-${n}`)] } });
    rows.push({ sender: "agent", metadata: { attachment: [null, "text", 3, [], {}][n % 5] } });
    expected.push(`single-${n}`, `first-${n}`, `second-${n}`);
  }
  for (const { sender, metadata } of rows)
    await h.db.channelMessage.create({ data: { channelId: bot.channelId!, sender, senderBotId: sender === "agent" ? bot.id : null, content: "", metadata } });
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await list(h, bot.channelId!, cursor);
    expect(page.items.length).toBeLessThanOrEqual(50);
    seen.push(...names(page));
    cursor = page.nextCursor;
  } while (cursor && seen.length <= expected.length);
  expect(seen).toEqual(expected.reverse());
}, 20_000);
