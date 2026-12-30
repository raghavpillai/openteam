import { expect } from "bun:test";
import { Effect } from "effect";
import { SearchService } from "../src/services/search-service";
import { dbIt } from "./harness";

dbIt("a file is found by any word of its name, by its whole name and by its description", async h => {
  const bot = await h.bot("File search");
  const send = (fileName: string, alt?: string, sender: "agent" | "user" = "agent") => h.db.channelMessage.create({ data: {
    channelId: bot.channelId!, sender, senderBotId: sender === "agent" ? bot.id : null, content: "",
    metadata: { attachments: [{ assetId: "a".repeat(64), fileName, mimeType: "application/octet-stream", byteSize: 1, kind: "file", ...(alt ? { alt } : {}) }] },
  } });
  await send("quarterly-zebra.pdf", "Revenue by region");
  await send("sales_walrus_chart.png", undefined, "user");
  await send("Trip (final) heron.v2.docx");
  await send("invoice-2026-0916.csv");
  await send("отчёт-продажи.pdf");
  await send("plainotter.txt");
  const found = async (query: string) =>
    (await Effect.runPromise(new SearchService(h.db).search(query, "files"))).results.filter((result) => result.channelId === bot.channelId).map((result) => result.title);

  for (const query of ["zebra", "zeb", "quarterly", "quarterly-zebra", "quarterly-zebra.pdf", "ZEBRA pdf", "revenue region"])
    expect([query, await found(query)]).toEqual([query, ["quarterly-zebra.pdf"]]);
  for (const query of ["walrus", "sales walrus", "sales_walrus", "sales_walrus_chart.png"])
    expect([query, await found(query)]).toEqual([query, ["sales_walrus_chart.png"]]);
  for (const query of ["heron", "final heron", "heron.v2", "Trip (final) heron.v2.docx"])
    expect([query, await found(query)]).toEqual([query, ["Trip (final) heron.v2.docx"]]);
  for (const query of ["0916", "2026-0916", "invoice-2026-0916.csv"])
    expect([query, await found(query)]).toEqual([query, ["invoice-2026-0916.csv"]]);
  expect(await found("продажи")).toEqual(["отчёт-продажи.pdf"]);
  expect(await found("plainotter.txt")).toEqual(["plainotter.txt"]);
  expect(await found("zebra walrus")).toEqual([]);
}, 60_000);
