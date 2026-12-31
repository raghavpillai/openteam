// RecallMemory against the real store: page walks, cursors while memory changes, date
// filters, audiences and path spelling.
import { expect } from "bun:test";
import { memoryLocation } from "@openteam/contracts";
import { relevanceTokens } from "../../../packages/messaging/src/recall-memory";
import { dbIt, type Harness } from "./harness";

const cursorOf = (text: string) => text.match(/\nNext cursor: (\S+)$/)?.[1];
const idsOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("- ("))
    .map((line) => line.match(/\[id: ([0-9a-f-]{36});/)?.[1] ?? "?");

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function clean(h: Harness, ids: string[]) {
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: ids } } }));
}

/** Follow cursors until the listing ends. Returns each page's ids in displayed order. */
async function walk(
  recall: (input: Record<string, unknown>) => Promise<string>,
  request: Record<string, unknown>,
  limitOf: () => number,
  identify = idsOf
) {
  const pages: string[][] = [];
  const texts: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 400; guard++) {
    const text = await recall({ ...request, ...(cursor ? { cursor } : {}), limit: limitOf() });
    texts.push(text);
    const ids = identify(text);
    pages.push(ids);
    cursor = cursorOf(text);
    if (!cursor) return { pages, texts };
    if (!ids.length) throw new Error(`A page with a cursor showed nothing: ${text}`);
  }
  throw new Error("Paging never ended");
}

dbIt(
  "every page walk of list, open and search visits each visible fact exactly once",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Walk A"),
      b = await h.bot("Walk B"),
      c = await h.bot("Walk C");
    await clean(h, [a.id, b.id, c.id]);
    const r = rng(20261229);
    const words = ["amber", "cobalt", "stone", "ridge", "finch", "東京", "京都", "zircon", "ledger", "maple"];
    const sentence = (n: number) =>
      `${Array.from({ length: n }, () => words[Math.floor(r() * words.length)]).join(" ")} ${Math.floor(r() * 1e6)}.`;
    const base = Date.UTC(2026, 11, 20);
    // Few distinct timestamps: most facts tie on createdAt.
    const at = () => new Date(base + Math.floor(r() * 3) * 86_400_000);
    const files = [
      memoryLocation("behavior"),
      memoryLocation("workstream", "/bot/workstream/a"),
      memoryLocation("workstream", "/bot/workstream/b"),
      memoryLocation("world", "/bot/person/rin"),
      memoryLocation("world", "/bot/place/rin"),
      { scope: "agent", tier: "profile" },
      { scope: "agent", tier: "log" },
    ] as const;
    for (let i = 0; i < 36; i++) {
      const file = files[Math.floor(r() * files.length)]!;
      const long = r() < 0.2;
      await store.writeMemory(a.id, {
        ...file,
        fact: long ? `${sentence(60)} ${"x".repeat(60)}` : sentence(1 + Math.floor(r() * 6)),
        at: at(),
      });
    }
    // Another bot's private memory, with the same words and the same file names.
    for (let i = 0; i < 6; i++)
      await store.writeMemory(b.id, {
        ...memoryLocation("workstream", "/bot/workstream/a"),
        fact: `PRIVATE-B amber cobalt ${i}.`,
        at: at(),
      });
    // Shared profile: some sentences saved by two or three bots, native and legacy.
    const sharedTexts = Array.from({ length: 10 }, () => sentence(3));
    for (const [i, fact] of sharedTexts.entries()) {
      for (const writer of [a, b, c]) {
        if (r() < 0.45 && writer !== b) continue;
        const location = i % 3 === 1 ? memoryLocation("user_profile")
          : { scope: "user", tier: i % 3 === 0 ? "profile" : "log" } as const;
        await store.writeMemory(writer.id, { ...location, fact, at: at() });
      }
    }
    // Corrections leave superseded rows behind.
    const own = await db.memoryFact.findMany({
      where: { namespace: `agent:${a.id}`, path: "/bot/workstream/a" },
      take: 3,
    });
    for (const row of own)
      await store.replaceMemory(a.id, {
        scope: "agent",
        tier: "log",
        path: row.path,
        id: row.id,
        fact: `corrected amber ${row.id.slice(0, 6)}.`,
      });

    const all = await db.memoryFact.findMany({
      where: { OR: [{ namespace: `agent:${a.id}` }, { namespace: { startsWith: "user:agent:" } }] },
    });
    const byId = new Map(all.map((row) => [row.id, row]));
    const pathOf = (row: (typeof all)[number]) =>
      row.path ||
      `/${row.scope === "agent" ? "bot" : "me"}/${row.tier === "profile" ? "profile" : "journal"}`;
    const identity = (id: string) => {
      const row = byId.get(id);
      if (!row) return `UNKNOWN:${id}`;
      return row.scope === "user" ? `${pathOf(row)}|${row.fact.toLowerCase()}` : row.id;
    };
    const active = all.filter((row) => !row.supersededAt);
    const expected = (keep: (row: (typeof all)[number]) => boolean, rows = active) =>
      [...new Set(rows.filter(keep).map((row) => identity(row.id)))].sort();
    const foreign = await db.memoryFact.findMany({ where: { namespace: `agent:${b.id}` } });
    expect(foreign.length).toBe(6);

    const dm = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    const cases: Array<{
      request: Record<string, unknown>;
      keep: (row: (typeof all)[number]) => boolean;
      history?: boolean;
    }> = [
      { request: { action: "list" }, keep: () => true },
      { request: { action: "list", path: "/" }, keep: () => true },
      { request: { action: "list", path: "/bot" }, keep: (row) => row.scope === "agent" },
      { request: { action: "list", path: "/me" }, keep: (row) => row.scope === "user" },
      {
        request: { action: "list", path: "/bot/workstream" },
        keep: (row) => row.path.startsWith("/bot/workstream/"),
      },
      { request: { action: "open", path: "/bot/workstream/a" }, keep: (row) => row.path === "/bot/workstream/a" },
      { request: { action: "open", path: "/bot/rules" }, keep: (row) => row.path === "/bot/rules" },
      { request: { action: "open", path: "/me/profile" }, keep: (row) => pathOf(row) === "/me/profile" },
      { request: { action: "open", path: "/me/journal" }, keep: (row) => pathOf(row) === "/me/journal" },
      { request: { action: "open", path: "/bot/profile" }, keep: (row) => pathOf(row) === "/bot/profile" },
      { request: { action: "open", path: "/bot/journal" }, keep: (row) => pathOf(row) === "/bot/journal" },
      {
        request: { action: "list", after: "2026-12-21", before: "2026-12-22" },
        keep: (row) => row.createdAt.toISOString().startsWith("2026-12-21"),
      },
      { request: { action: "list", type: "world" }, keep: (row) => /^\/bot\/(person|place)\//.test(row.path) },
      { request: { action: "list", type: "user_profile" }, keep: (row) => row.path === "/me/profile" },
      {
        request: { action: "list", type: "behavior" },
        keep: (row) => row.path === "/bot/rules",
      },
    ];
    for (const query of ["amber", "amber cobalt", "東京", "京都 ledger", "rin", "profile", "corrected"]) {
      const terms = [...relevanceTokens(query)];
      cases.push({
        request: { query },
        keep: (row) => {
          const tokens = relevanceTokens(`${row.fact} ${pathOf(row)}`);
          return terms.some((term) => tokens.has(term));
        },
      });
    }
    for (const { request, keep } of cases) {
      const want = expected(keep);
      // Ordinary open shows the fact and its date without the editing metadata.
      const identify = request.action === "open" ? (page: string) => {
        expect(page).not.toContain("[id:");
        return page.split("\n").filter((line) => line.startsWith("- (")).map((line) =>
          active.find((row) => keep(row) && line.endsWith(` ${pathOf(row)} ${row.fact}`))!.id
        );
      } : idsOf;
      const one = await walk(dm, request, () => 1, identify);
      const order = one.pages.flat();
      expect({ request, visited: order.map(identity).sort() }).toEqual({ request, visited: want });
      expect(new Set(order).size).toBe(order.length);
      for (const id of order) {
        expect(byId.get(id)?.supersededAt ?? null).toBeNull();
        expect(byId.get(id)?.namespace).not.toBe(`agent:${b.id}`);
      }
      for (const text of one.texts) expect(text).not.toContain("PRIVATE-B");
      const total = one.texts[0]!.match(/\((\d+) facts?, showing/)?.[1];
      if (total !== undefined) expect(Number(total)).toBe(want.length);
      // Any page size reaches the same facts in the same order.
      for (const limitOf of [() => 3, () => 50, () => 1 + Math.floor(r() * 9)]) {
        const many = await walk(dm, request, limitOf, identify);
        const flat =
          request.action === "open" ? many.pages.flatMap((page) => [...page].reverse()) : many.pages.flat();
        expect({ request, flat }).toEqual({ request, flat: order });
      }
    }
    // History: superseded rows appear only on request and are labeled.
    const history = await walk(dm, { action: "list", path: "/bot/workstream/a", includeHistory: true }, () => 4);
    const historyIds = history.pages.flat();
    expect(historyIds.sort()).toEqual(
      all.filter((row) => row.path === "/bot/workstream/a" && row.namespace === `agent:${a.id}`).map((row) => row.id).sort()
    );
    for (const line of history.texts.join("\n").split("\n").filter((l) => l.startsWith("- ("))) {
      const id = line.match(/\[id: ([0-9a-f-]{36});/)![1]!;
      expect(line.includes("; superseded ")).toBe(!!byId.get(id)!.supersededAt);
    }
  },
  240_000
);

dbIt(
  "after a peer removes its newer copy of the page anchor, the next page shows every remaining fact or the cursor is refused",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Reader"),
      b = await h.bot("Peer");
    await clean(h, [a.id, b.id]);
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const profile = memoryLocation("user_profile");
    const save = (bot: typeof a, fact: string, n: number) =>
      store.writeMemory(bot.id, { ...profile, fact, at: day(n) });
    await save(b, "Alpha is first.", 5);
    await save(b, "Badge is blue.", 4); // the peer's newer copy
    await save(b, "Likes tea.", 3);
    await save(a, "Badge is blue.", 2); // the reader's own older copy
    await save(b, "Older fact.", 1);
    const recall = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    const request = { action: "list", path: "/me/profile", limit: 2 };
    const first = await recall(request);
    expect(first).toContain("Alpha is first.");
    expect(first).toContain("Badge is blue.");
    expect(first).toContain("(4 facts, showing 2)");
    const cursor = cursorOf(first);
    expect(cursor).toBeTruthy();
    // The owner asks the peer to forget its copy. The fact itself is still in the profile.
    expect((await store.forgetMemory(b.id, { scope: "user", path: "/me/profile", fact: "Badge is blue." })).forgotten).toBe(true);
    let second: string;
    try {
      second = await recall({ ...request, cursor });
    } catch (error) {
      // Refusing the cursor is an honest answer too.
      expect((error as Error).message).toContain("Restart");
      return;
    }
    // Still four facts. Two were shown. The remaining two are "Likes tea." and "Older fact.".
    expect(second).toContain("(4 facts,");
    expect(second).toContain("Likes tea.");
    expect(second).toContain("Older fact.");
  },
  60_000
);

dbIt(
  "a peer saving a newer copy of the page anchor does not make the next page repeat a fact",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Reader"),
      b = await h.bot("Peer");
    await clean(h, [a.id, b.id]);
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const profile = memoryLocation("user_profile");
    await store.writeMemory(b.id, { ...profile, fact: "Likes tea.", at: day(3) });
    await store.writeMemory(a.id, { ...profile, fact: "Badge is blue.", at: day(2) });
    await store.writeMemory(b.id, { ...profile, fact: "Older fact.", at: day(1) });
    const recall = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    const request = { action: "list", path: "/me/profile", limit: 2 };
    const first = await recall(request);
    expect(first).toContain("Likes tea.");
    expect(first).toContain("Badge is blue.");
    await store.writeMemory(b.id, { ...profile, fact: "badge is BLUE.", at: day(4) });
    const second = await recall({ ...request, cursor: cursorOf(first) });
    expect(second).toContain("Older fact.");
    // "Likes tea." was on the first page.
    expect(second).not.toContain("Likes tea.");
  },
  60_000
);

dbIt(
  "after a correction to a fact not yet reached, the listing still reaches the corrected fact or the cursor is refused",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Reader");
    await clean(h, [a.id]);
    const file = memoryLocation("workstream", "/bot/workstream/green-finch");
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    for (const [i, fact] of ["A1.", "B2.", "C3.", "D4.", "E5."].entries())
      await store.writeMemory(a.id, { ...file, fact, at: day(i + 1) });
    const recall = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    const request = { action: "list", path: file.path, limit: 2 };
    const first = await recall(request);
    expect(first).toContain("E5.");
    expect(first).toContain("D4.");
    const target = await db.memoryFact.findFirstOrThrow({ where: { namespace: `agent:${a.id}`, fact: "B2." } });
    await store.replaceMemory(a.id, { ...file, id: target.id, fact: "B2 corrected." });
    const seen = [first];
    let cursor = cursorOf(first);
    let refused = false;
    while (cursor) {
      try {
        const next = await recall({ ...request, cursor });
        seen.push(next);
        cursor = cursorOf(next);
      } catch (error) {
        expect((error as Error).message).toContain("Restart");
        refused = true;
        break;
      }
    }
    if (refused) return;
    const everything = seen.join("\n");
    // Five active facts exist the whole time. The walk must reach the corrected one,
    // or say that the listing changed.
    expect(everything).toContain("(5 facts,");
    expect(everything).toContain("B2 corrected.");
  },
  60_000
);

dbIt(
  "the editable id recall shows is accepted with the type recall shows",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Legacy writer"),
      b = await h.bot("Native writer");
    await clean(h, [a.id, b.id]);
    const fact = "The Juniper badge is blue.";
    // The caller saved it as an older shared_profile fact. A peer later saved the same
    // sentence as user_profile. /me/profile shows one line for both.
    const mine = await store.writeMemory(a.id, { scope: "user", tier: "profile", fact, at: new Date("2026-01-01") });
    const theirs = await store.writeMemory(b.id, { ...memoryLocation("user_profile"), fact, at: new Date("2026-01-03") });
    const shown = await store.recallMemory(a.id, { action: "list", path: "/me/profile" }, a.channel.id);
    const line = shown.split("\n").find((l) => l.includes(fact))!;
    expect(line).toContain(`[id: ${theirs.id}; active; editable id: ${mine.id}]`);
    const type = line.match(/\) \[(\w+)/)![1] as "user_profile";
    expect(type).toBe("user_profile");
    // A correction uses the editable id when one is shown, with the corrected fact and its memory type.
    const corrected = await store
      .replaceMemory(a.id, { ...memoryLocation(type), id: mine.id!, fact: "The Juniper badge is green." })
      .then(
        (result) => `saved ${result.saved}`,
        (error) => `refused: ${(error as Error).message}`
      );
    expect({ type, corrected }).toEqual({ type, corrected: "saved true" });
  },
  60_000
);

dbIt(
  "the same shared sentence in composed and decomposed spelling is listed once",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Composed"),
      b = await h.bot("Decomposed");
    await clean(h, [a.id, b.id]);
    const profile = memoryLocation("user_profile");
    const nfc = "Café Juniper opens at nine.";
    const nfd = "Café Juniper opens at nine.";
    expect((await store.writeMemory(a.id, { ...profile, fact: nfc })).saved).toBe(true);
    // One writer cannot save both spellings: they are one fact in a file.
    expect((await store.writeMemory(a.id, { ...profile, fact: nfd })).saved).toBe(false);
    expect((await store.writeMemory(b.id, { ...profile, fact: nfd })).saved).toBe(true);
    const shown = await store.recallMemory(a.id, { action: "open", path: "/me/profile" }, a.channel.id);
    expect(shown.split("\n").filter((l) => l.includes("Juniper opens at nine.")).length).toBe(1);
  },
  60_000
);

dbIt(
  "date filters are half-open at UTC midnight against the database",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Dates");
    await clean(h, [a.id]);
    const file = memoryLocation("workstream", "/bot/workstream/dates");
    await store.writeMemory(a.id, { ...file, fact: "Last instant of the 28th.", at: new Date("2026-12-28T23:59:59.999Z") });
    await store.writeMemory(a.id, { ...file, fact: "Midnight of the 29th.", at: new Date("2026-12-29T00:00:00.000Z") });
    await store.writeMemory(a.id, { ...file, fact: "Last instant of the 29th.", at: new Date("2026-12-29T23:59:59.999Z") });
    await store.writeMemory(a.id, { ...file, fact: "Midnight of the 30th.", at: new Date("2026-12-30T00:00:00.000Z") });
    const recall = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    expect(await recall({ action: "open", path: file.path, before: "2026-12-01" })).toBe(`No facts in ${file.path}.`);
    const only = await recall({ action: "open", path: file.path, after: "2026-12-29", before: "2026-12-30" });
    expect(only).toContain("(2 facts, showing 2)");
    expect(only).toContain("Midnight of the 29th.");
    expect(only).toContain("Last instant of the 29th.");
    expect(await recall({ action: "open", path: file.path, before: "2026-12-29" })).toContain("Last instant of the 28th.");
    expect(await recall({ action: "open", path: file.path, before: "2026-12-29" })).toContain("(1 fact,");
    expect(await recall({ action: "open", path: file.path, after: "2026-12-30" })).toContain("Midnight of the 30th.");
    expect(await recall({ action: "open", path: file.path, after: "2026-12-30" })).toContain("(1 fact,");
    expect(await recall({ query: "midnight", after: "2026-12-29", before: "2026-12-30" })).toContain("Top 1 match ");
    expect(await recall({ action: "open", path: file.path, after: "0001-01-01", before: "9999-12-31" })).toContain("(4 facts,");
    for (const bad of [
      { after: "2026-12-30", before: "2026-12-29" },
      { after: "2026-12-29", before: "2026-12-29" },
      { after: "2026-02-30" },
      { after: "2026-12-29T00:00:00Z" },
      { before: "12/29/2026" },
      { after: 20261229 },
    ])
      await expect(recall({ action: "open", path: file.path, ...bad })).rejects.toThrow(/date/i);
  },
  60_000
);

dbIt(
  "a date in year 0000 is refused with a message that says what to change, not a database error",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Year zero");
    await clean(h, [a.id]);
    const file = memoryLocation("workstream", "/bot/workstream/dates");
    await store.writeMemory(a.id, { ...file, fact: "One fact." });
    for (const input of [{ after: "0000-01-01" }, { before: "0000-12-31" }]) {
      const result = await store.recallMemory(a.id, { action: "open", path: file.path, ...input }, a.channel.id).then(
        (text) => text.split("\n")[0]!,
        (error) => `threw ${(error as Error).constructor.name}: ${(error as Error).message.replace(/\s+/g, " ").slice(0, 160)}`
      );
      // The database has no year 0000, so the request is refused before it gets there.
      expect({ input, result }).toEqual({
        input,
        result: "threw ApiError: Dates before 0001-01-01 are not supported. Use a later date, or leave the date out.",
      });
    }
  },
  60_000
);

dbIt(
  "a room and a peer message see only the bot's own memory, and a cursor does not cross audiences",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Room A"),
      b = await h.bot("Room B");
    await clean(h, [a.id, b.id]);
    const group = await h.channel({
      kind: "group",
      name: "Recall room",
      members: { create: [{ botId: a.id, ordinal: 0 }, { botId: b.id, ordinal: 1 }] },
    });
    const file = memoryLocation("workstream", "/bot/workstream/room");
    for (const fact of ["Own amber one.", "Own amber two.", "Own amber three."])
      await store.writeMemory(a.id, { ...file, fact });
    await store.writeMemory(b.id, { ...file, fact: "PRIVATE-B amber." });
    await store.writeMemory(a.id, { ...memoryLocation("user_profile"), fact: "Shared amber by A." });
    await store.writeMemory(b.id, { ...memoryLocation("user_profile"), fact: "Shared amber by B." });
    await store.writeMemory(b.id, { scope: "user", tier: "log", fact: "Shared amber journal by B." });
    const dm = (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id);
    const views = {
      room: (input: Record<string, unknown>) => store.recallMemory(a.id, input, group.id),
      peer: (input: Record<string, unknown>) => store.recallMemory(a.id, input, a.channel.id, "agent"),
    };
    const inDm = await dm({ query: "amber", includeHistory: true });
    expect(inDm).toContain("Shared amber by B.");
    expect(inDm).toContain("Shared amber journal by B.");
    expect(inDm).not.toContain("PRIVATE-B");
    const cursor = cursorOf(await dm({ action: "list", limit: 1 }));
    for (const [name, view] of Object.entries(views)) {
      for (const input of [
        { action: "list" },
        { action: "list", path: "/" },
        { action: "list", path: "/me" },
        { action: "list", includeHistory: true },
        { action: "list", type: "user_profile" },
        { action: "open", path: "/me/profile" },
        { action: "open", path: "/me/journal" },
        { query: "amber" },
        { query: "amber", includeHistory: true },
        { query: "shared" },
        { query: "Shared amber by B." },
      ]) {
        // The header echoes the query, so judge the fact lines only.
        const facts = (await view(input)).split("\n").filter((line) => line.startsWith("- (")).join("\n");
        expect({ name, input, leaked: /Shared amber|PRIVATE-B/.test(facts) }).toEqual({ name, input, leaked: false });
      }
      expect(await view({ action: "list" })).toContain("your memory (3 facts, showing 3)");
      await expect(view({ action: "list", limit: 1, cursor })).rejects.toThrow("Restart the listing");
      await expect(view({ action: "dreams" })).rejects.toThrow("private chat");
    }
    // A bot that is not in the room cannot use it as its audience.
    const lone = await h.bot("Outsider");
    await expect(store.recallMemory(lone.id, { action: "list" }, group.id)).rejects.toThrow("not a member");
  },
  60_000
);

dbIt(
  "in a room the shared profile does not read as an empty file",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Room A"),
      b = await h.bot("Room B");
    await clean(h, [a.id, b.id]);
    const group = await h.channel({
      kind: "group",
      name: "Recall room",
      members: { create: [{ botId: a.id, ordinal: 0 }, { botId: b.id, ordinal: 1 }] },
    });
    await store.writeMemory(a.id, { ...memoryLocation("user_profile"), fact: "Owner lives in Lyon." });
    const text = await store.recallMemory(a.id, { action: "open", path: "/me/profile" }, group.id).catch(
      (error) => (error as Error).message
    );
    // UpdateMemory and the dream log both say they need the owner's direct chat here. Recall
    // must not answer as if the profile held nothing.
    expect(text).not.toBe("No facts in /me/profile.");
  },
  60_000
);

dbIt(
  "the path memoryLocation returns is the path the fact is stored under",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("Greek capitals");
    await clean(h, [a.id]);
    // Capital iota with dialytika and tonos has no composed capital form.
    const location = memoryLocation("world", "/bot/place/\u039c\u0391\u03aa\u0301\u039f\u03a5");
    const saved = await store.writeMemory(a.id, { ...location, fact: "The May house." });
    const row = await db.memoryFact.findUniqueOrThrow({ where: { id: saved.id! } });
    // UpdateMemory reports location.path to the model. Recall shows row.path.
    expect([...row.path].map((c) => c.codePointAt(0)!.toString(16))).toEqual(
      [...location.path].map((c) => c.codePointAt(0)!.toString(16))
    );
  },
  60_000
);
