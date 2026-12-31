// The 457 recorded reference search orders and the page sequences (evals/memory), replayed
// through the real UpdateMemory and RecallMemory tools and the database.
import { expect } from "bun:test";
import { Effect } from "effect";
import { cases } from "../../../evals/memory/cases";
import { probes } from "../../../evals/memory/drift";
import { folder, folderSearches } from "../../../evals/memory/folder";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, type SeededBot } from "./harness";

dbIt(
  "recorded search orders and page sequences hold through the tools and the store",
  async (h) => {
    const { db, store } = h;
    const service = new InternalToolService(
      db,
      { agentData: store } as never,
      new DurableStateService(db, {} as never, store, {} as never),
      async () => {},
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    const tools = async (bot: SeededBot) => {
      const { runId } = await h.turn(bot, "Replay.");
      return async (tool: "RecallMemory" | "UpdateMemory", args: Record<string, unknown>) =>
        String(
          await Effect.runPromise(
            service.execute({
              botId: bot.id,
              runId,
              conversationId: bot.conversationId,
              channelId: bot.channel.id,
              deliveryId: null,
              callId: crypto.randomUUID(),
              tool,
              arguments: args,
            })
          )
        );
    };
    const control = await h.bot("Replay control"),
      lab = await h.bot("Replay lab");
    h.onClose(() =>
      db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [control.id, lab.id] } } })
    );
    const onControl = await tools(control),
      onLab = await tools(lab);

    const letters = new Map<string, string>();
    const save = async (
      ask: typeof onControl,
      bot: SeededBot,
      path: string,
      letter: string,
      fact: string
    ) => {
      const reply = await ask("UpdateMemory", { action: "write", type: "workstream", path, fact });
      if (!reply.startsWith("Remembered")) throw new Error(`${path} ${letter}: ${reply}`);
      letters.set(`${bot.id}\n${path}\n${fact}`, letter);
    };
    const ids = async (ask: typeof onControl, bot: SeededBot, args: Record<string, unknown>) => {
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const text = await ask("RecallMemory", { ...args, ...(cursor ? { cursor } : {}) });
        const page: string[] = [];
        for (const line of text.split("\n")) {
          const match = line.match(
            /^- \(\d{4}-\d\d-\d\d\) \[workstream\] (\/bot\/workstream\/\S+) (.*?)(?: \[id: [^\]]+\])?$/
          );
          if (!match) continue;
          const letter = letters.get(`${bot.id}\n${match[1]}\n${match[2]}`);
          if (!letter) throw new Error(`Unmapped line: ${line}`);
          page.push(letter);
        }
        if (!page.length && !text.startsWith("No facts")) throw new Error(text);
        pages.push(page);
        cursor = text.match(/Next cursor: (\S+)/)?.[1];
      } while (cursor);
      return pages;
    };

    // The control bot holds the seven-file folder, oldest file first.
    for (const row of folder) await save(onControl, control, row.path, row.id, row.content);
    const inFolder = new Set(folder.map((row) => row.path));
    // Everything else lives on a second bot. Orchid Bench there keeps its first four facts.
    const seen = new Set<string>();
    for (const entry of cases) {
      if (inFolder.has(entry.path) && entry.path !== "/bot/workstream/orchid-bench") continue;
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      for (const [letter, fact] of Object.entries(entry.facts))
        await save(onLab, lab, entry.path, letter, fact);
    }

    const misses: string[] = [];
    let total = 0;
    for (const [query, expected] of folderSearches) {
      total++;
      const actual = (await ids(onControl, control, { query, path: "/bot/workstream", limit: 50 }))
        .flat()
        .join(" ");
      if (actual !== expected) misses.push(`folder ${JSON.stringify(query)}: ${expected} != ${actual}`);
    }
    for (const entry of cases) {
      const count = Object.keys(entry.facts).length;
      const onFolderBot =
        inFolder.has(entry.path) && !(entry.path.endsWith("orchid-bench") && count === 4);
      const [ask, bot] = onFolderBot ? [onControl, control] : [onLab, lab];
      // Folder ids carry a file code before the letter.
      const strip = (id: string) => (onFolderBot ? id.slice(1) : id);
      for (const [query, expected] of entry.searches) {
        total++;
        const actual = (await ids(ask, bot, { query, path: entry.path, limit: 50 }))
          .flat()
          .map(strip)
          .join("");
        if (actual !== expected)
          misses.push(`${entry.path} (${count}) ${JSON.stringify(query)}: ${expected} != ${actual}`);
      }
      for (const [action, limit, expected, query] of entry.pages) {
        const actual = (await ids(ask, bot, { action, path: entry.path, limit, query })).map(
          (page) => page.map(strip).join("")
        );
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          misses.push(`${entry.path} ${action} limit ${limit}: ${expected} != ${actual}`);
      }
    }
    expect(total).toBe(457);
    // Only the top two hits were recorded for the two order-sensitive probes.
    for (const [path, query, expected, limit] of probes) {
      const pages = await ids(onControl, control, { path, query, limit: limit ?? 50 });
      const actual = (limit ? pages[0]! : pages.flat()).join(" ");
      if (actual !== expected) misses.push(`follow-up ${path} ${JSON.stringify(query)}: ${expected} != ${actual}`);
    }
    expect(misses).toEqual([]);
  },
  600000
);
