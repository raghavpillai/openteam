// The pure RecallMemory engine (parse, tokenize, rank, page): properties of page walks,
// cursors and search over static and changing candidates.
import { expect, test } from "bun:test";
import {
  parseRecallInput,
  type RecallCandidate,
  recallMemoryResult,
  relevanceTokens,
} from "../src/recall-memory";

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
const at = (day: number) => new Date(Date.UTC(2026, 0, 1) + day * 86_400_000);
const cursorOf = (text: string) => text.match(/\nNext cursor: (\S+)$/)?.[1];
const idsOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("- ("))
    .map((line) => line.match(/\[id: ([^;\]]+);/)?.[1] ?? "?");
const own = (id: string, content: string, day = 1, path = "/bot/workstream/a"): RecallCandidate => ({
  id,
  content,
  createdAt: at(day),
  tier: "log",
  scope: "agent",
  path,
});
const shared = (id: string, day: number, content: string, via: string, extra = {}): RecallCandidate => ({
  id,
  content,
  path: "/me/profile",
  tier: "profile",
  scope: "user",
  createdAt: at(day),
  via,
  ...extra,
});

const words = ["amber", "cobalt", "stone", "ridge", "finch", "東京", "京都", "コーヒー", "café", "zircon", "the", "of", "42", "x", "ledger", "maple", "서울", "ไทย", "مرحبا", "🙂"];
const filePaths = ["/bot/rules", "/bot/workstream/a", "/bot/workstream/b", "/bot/person/rin", "/bot/place/rin", "/bot/organization/acme", ""];
const hex = (r: () => number) =>
  "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(r() * 16).toString(16));

/** Own facts in every file, legacy rows, superseded rows, shared copies from three writers, many date ties. */
function corpus(r: () => number, n: number): RecallCandidate[] {
  const out: RecallCandidate[] = [];
  const base = Date.UTC(2026, 11, 20);
  const texts: string[] = [];
  for (let i = 0; i < n; i++) {
    const length = r() < 0.1 ? 60 + Math.floor(r() * 30) : 1 + Math.floor(r() * 8);
    let content = `${Array.from({ length }, () => words[Math.floor(r() * words.length)]).join(" ")}.`;
    if (texts.length && r() < 0.25) content = texts[Math.floor(r() * texts.length)]!;
    if (r() < 0.1) content = content.toUpperCase();
    texts.push(content);
    const createdAt = new Date(
      base + Math.floor(r() * 4) * 86_400_000 + (r() < 0.5 ? 0 : Math.floor(r() * 3) * 1000)
    );
    const sourceOrdinal = Math.floor(r() * 5);
    if (r() < 0.35) {
      const legacy = r() < 0.4;
      const writer = `Bot${Math.floor(r() * 3)}`;
      const id = hex(r);
      out.push({
        id,
        content,
        createdAt,
        tier: legacy && r() < 0.5 ? "log" : "profile",
        scope: "user",
        via: writer,
        path: legacy ? "" : "/me/profile",
        sourceOrdinal,
        editableId: writer === "Bot0" ? id : undefined,
      });
    } else {
      const path = filePaths[Math.floor(r() * filePaths.length)]!;
      const superseded = r() < 0.15;
      out.push({
        id: hex(r),
        content,
        createdAt,
        tier: path === "/bot/rules" ? "profile" : path ? "log" : r() < 0.5 ? "profile" : r() < 0.5 ? "log" : "note",
        scope: "agent",
        path,
        sourceOrdinal,
        supersededAt: superseded ? new Date(base + 5 * 86_400_000) : null,
        supersededById: superseded ? hex(r) : null,
      });
    }
  }
  return out;
}

const requests: Record<string, unknown>[] = [
  { action: "list" },
  { action: "list", path: "/" },
  { action: "list", path: "/bot" },
  { action: "list", path: "/me" },
  { action: "list", path: "/bot/workstream" },
  { action: "list", path: "/me/profile" },
  { action: "open", path: "/me/profile" },
  { action: "open", path: "/bot/workstream/a" },
  { action: "open", path: "/bot/rules" },
  { action: "open", path: "/bot/journal" },
  { action: "open", path: "/bot/profile" },
  { action: "open", path: "/me/journal" },
  { action: "list", includeHistory: true },
  { action: "list", type: "world" },
  { action: "list", type: "behavior" },
  { action: "list", type: "user_profile" },
  { action: "list", after: "2026-12-21", before: "2026-12-23" },
  ...["amber", "amber cobalt", "東京", "the", "x", "42", "コーヒー 京都", "bot", "rin", "profile", "🙂", ".", "zircon ledger maple"].flatMap(
    (query) => [{ query }, { query, path: "/bot/workstream" }, { query, includeHistory: true }, { query, path: "/me/profile" }]
  ),
];

test("with static data every walk visits each matching fact once, at any page size, and totals are true", () => {
  // Ten seeds keep this quick: each one walks every request for both audiences.
  let walks = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = rng(seed);
    const rows = corpus(r, 1 + Math.floor(r() * 45));
    for (const userVisible of [true, false])
      for (const request of requests) {
        if (request.action === "open" && request.path === "/bot/workstream/a" &&
            !rows.some((row) => row.path === request.path && !row.supersededAt)) {
          expect(() => recallMemoryResult(request, rows, { userVisible })).toThrow("Memory file not found");
          walks++;
          continue;
        }
        const walk = (limitOf: () => number, args = request) => {
          const pages: string[][] = [];
          let cursor: string | undefined;
          let total: number | undefined;
          for (let guard = 0; ; guard++) {
            if (guard > 400) throw new Error(`Paging never ended: seed ${seed} ${JSON.stringify(request)}`);
            const text = recallMemoryResult(
              { ...args, ...(cursor ? { cursor } : {}), limit: limitOf() },
              rows,
              { audience: "a", userVisible }
            );
            const ids = args.action === "open"
              ? text.split("\n").filter((line) => line.startsWith("- ("))
              : idsOf(text);
            const header = text.match(/\((\d+) facts?, showing (\d+)\)/);
            if (header) {
              total = Number(header[1]);
              expect(Number(header[2])).toBe(ids.length);
            }
            expect(ids).not.toContain("?");
            // The body of a page never exceeds the budget unless it is a single fact.
            const body = text.split("\n").filter((line) => line.startsWith("- ("));
            if (body.length > 1) expect(body.join("\n").length).toBeLessThanOrEqual(4000);
            pages.push(ids);
            cursor = cursorOf(text);
            if (!cursor) break;
            expect(ids.length).toBeGreaterThan(0);
          }
          return { pages, total };
        };
        const one = walk(() => 1);
        const order = one.pages.flat();
        if (request.action !== "open") expect(new Set(order).size).toBe(order.length);
        if (one.total !== undefined) expect(one.total).toBe(order.length);
        const many = walk(() => 1 + Math.floor(r() * 50));
        const flat =
          request.action === "open" ? many.pages.flatMap((page) => [...page].reverse()) : many.pages.flat();
        expect(flat).toEqual(order);
        // Open has the same rows as a listing, minus the editing metadata.
        const ids = request.action === "open"
          ? walk(() => 1, { ...request, action: "list" }).pages.flat()
          : order;
        if (request.action === "open") {
          expect(order).toEqual(ids.map((id) => {
            const row = rows.find((item) => item.id === id)!;
            return recallMemoryResult({ action: "list" }, [row]).split("\n")[1]!.replace(/ \[id: .+\]$/, "");
          }));
        }
        for (const id of ids) {
          const row = rows.find((candidate) => candidate.id === id)!;
          if (!request.includeHistory) expect(row.supersededAt ?? null).toBeNull();
          if (!userVisible) expect(row.scope).toBe("agent");
        }
        walks++;
      }
  }
  // Ten seeds, two audiences, 69 requests: the matrix is not quietly smaller than it reads.
  expect(walks).toBe(1380);
});

test("own facts added or removed between pages never make a walk skip or repeat a surviving fact", () => {
  let finished = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed);
    let next = 0;
    const make = (): RecallCandidate & { id: string } => ({
      id: `f${String(next++).padStart(3, "0")}`,
      content: `amber ${next}.`,
      createdAt: at(1 + Math.floor(r() * 5)),
      tier: "log",
      scope: "agent",
      path: r() < 0.5 ? "/bot/workstream/a" : "/bot/workstream/b",
      sourceOrdinal: next,
    });
    let rows = Array.from({ length: 3 + Math.floor(r() * 12) }, make);
    const action = r() < 0.5 ? "list" : "open";
    const request = action === "open" ? { action, path: "/bot/workstream/a" } : { action, path: "/bot/workstream" };
    if (action === "open" && !rows.some((row) => row.path === request.path)) {
      expect(() => recallMemoryResult(request, rows)).toThrow("Memory file not found");
      continue;
    }
    const original = new Set(rows.map((row) => row.id));
    const deleted = new Set<string>();
    const seen: string[] = [];
    let cursor: string | undefined;
    let ended = false;
    for (let guard = 0; guard < 100; guard++) {
      let text: string;
      try {
        text = recallMemoryResult({ ...request, limit: 1 + Math.floor(r() * 3), ...(cursor ? { cursor } : {}) }, rows);
      } catch (error) {
        // Only a removed anchor may end a walk early, and it must say so.
        expect((error as Error).message).toContain("Restart the listing");
        break;
      }
      const shown = action === "open"
        ? text.split("\n").filter((line) => line.startsWith("- ("))
            .map((line) => rows.find((row) => line.endsWith(` ${row.path} ${row.content}`))!.id)
        : idsOf(text);
      seen.push(...shown);
      cursor = cursorOf(text);
      if (!cursor) {
        ended = true;
        break;
      }
      const op = r();
      if (op < 0.4) rows = [...rows, make()];
      else if (op < 0.7 && rows.length) {
        const victim = rows[Math.floor(r() * rows.length)]!;
        deleted.add(victim.id);
        rows = rows.filter((row) => row !== victim);
      }
    }
    expect(new Set(seen).size).toBe(seen.length);
    if (!ended) continue;
    finished++;
    const missing = [...original].filter((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return row && !deleted.has(id) && (action === "list" || row.path === "/bot/workstream/a") && !seen.includes(id);
    });
    expect(missing).toEqual([]);
  }
  expect(finished).toBeGreaterThan(150);
});

test("a cursor works only with the request and audience that produced it", () => {
  const rows: RecallCandidate[] = Array.from({ length: 30 }, (_, i) => ({
    id: `g${i}`,
    content: `amber cobalt ${i % 4 === 0 ? "ridge" : "stone"} ${i}.`,
    createdAt: new Date(Date.UTC(2026, 11, 20 + (i % 5))),
    tier: i % 3 ? "log" : "profile",
    scope: i % 4 === 3 ? "user" : "agent",
    path: i % 4 === 3 ? "/me/profile" : i % 3 === 0 ? "/bot/rules" : `/bot/workstream/${i % 2 ? "a" : "b"}`,
    sourceOrdinal: i,
  }));
  const variants: Record<string, unknown>[] = [
    { action: "list" },
    { action: "list", path: "/" },
    { action: "list", path: "/bot" },
    { action: "list", path: "/bot/workstream" },
    { action: "list", path: "/bot/workstream/a" },
    { action: "open", path: "/bot/workstream/a" },
    { action: "open", path: "/bot/workstream/b" },
    { action: "list", type: "workstream" },
    { action: "list", after: "2026-12-20" },
    { action: "list", before: "2026-12-25" },
    { action: "list", after: "2026-12-20", before: "2026-12-25" },
    { action: "list", includeHistory: true },
    { query: "amber" },
    { query: "amber cobalt" },
    { query: "cobalt amber" },
    { query: "amber", path: "/bot" },
    { query: "amber", type: "workstream" },
    { query: "Amber" },
    { query: "amber", includeHistory: true },
    { query: "amber", after: "2026-12-20" },
    { query: "." },
  ];
  let tried = 0;
  for (const audience of ["x", "y"])
    for (const from of variants) {
      const cursor = cursorOf(recallMemoryResult({ ...from, limit: 1 }, rows, { audience }));
      expect(cursor).toBeTruthy();
      // The same request continues, at any page size and with equivalent spellings.
      expect(idsOf(recallMemoryResult({ ...from, limit: 7, cursor }, rows, { audience })).length).toBeGreaterThan(0);
      for (const other of ["x", "y"])
        for (const to of variants) {
          if (from === to && audience === other) continue;
          tried++;
          expect(() => recallMemoryResult({ ...to, limit: 1, cursor }, rows, { audience: other })).toThrow(
            "Memory cursor is stale or belongs to another request"
          );
        }
    }
  expect(tried).toBeGreaterThan(1500);
  // Equivalent spellings of one request share a cursor.
  const first = recallMemoryResult({ action: "list", path: "/bot/workstream/A/", limit: 1 }, rows);
  expect(
    idsOf(recallMemoryResult({ action: "list", path: " /BOT/Workstream/a ", limit: 2, cursor: cursorOf(first), query: "", type: null }, rows))
  ).toHaveLength(2);
});

test("a malformed cursor is refused and a malformed limit falls back to 20", () => {
  const rows = [own("a", "A."), own("b", "B.", 2)];
  for (const cursor of ["abc", "a".repeat(42), "a".repeat(44), ` ${"a".repeat(43)}`, `${"a".repeat(43)}\n`, 5, {}, "é".repeat(43), "=".repeat(43)])
    expect(() => recallMemoryResult({ action: "list", cursor }, rows)).toThrow("Invalid memory cursor");
  expect(() => recallMemoryResult({ action: "list", cursor: "a".repeat(43) }, rows)).toThrow("Restart the listing");
  const good = cursorOf(recallMemoryResult({ action: "list", limit: 1 }, rows))!;
  for (let i = 0; i < good.length; i++) {
    const flipped = good.slice(0, i) + (good[i] === "A" ? "B" : "A") + good.slice(i + 1);
    expect(() => recallMemoryResult({ action: "list", limit: 1, cursor: flipped }, rows)).toThrow("Restart the listing");
  }
  for (const limit of [0, -1, 1.5, 51, 1e9, Number.NaN, Number.POSITIVE_INFINITY, "5", null, undefined, true, [3]])
    expect(parseRecallInput({ query: "x", limit }).limit).toBe(20);
  expect(parseRecallInput({ query: "x", limit: 50 }).limit).toBe(50);
  expect(parseRecallInput({ query: "x", limit: 1 }).limit).toBe(1);
});

test("a fact longer than the page budget is shown alone and the walk still ends", () => {
  const big = (id: string, n: number, day: number) => own(id, "x".repeat(n), day);
  const rows = [big("a", 9000, 5), big("b", 5000, 4), big("c", 10, 3), big("d", 3990, 2), big("e", 100, 1)];
  for (const action of ["list", "open"]) {
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const text = recallMemoryResult({ action, path: "/bot/workstream/a", limit: 50, ...(cursor ? { cursor } : {}) }, rows);
      pages.push(action === "open"
        ? text.split("\n").filter((line) => line.startsWith("- ("))
            .map((line) => rows.find((row) => line.endsWith(` ${row.path} ${row.content}`))!.id!)
        : idsOf(text));
      cursor = cursorOf(text);
      if (!cursor) break;
    }
    expect(pages).toEqual([["a"], ["b"], ["c"], ["d"], ["e"]]);
  }
});

test("search output is finite and independent of candidate order for random Unicode", () => {
  const pool = ["a", "B", "é", "é", "İ", "ß", "東", "京", "ー", "ｺ", "ﾞ", "한", "ไ", "ท", "ย", "م", "ر", "َ", "🙂", "\ud83d", "\ude42", "‍", " ", " ", ".", "-", "/", "1", "٣", "\n", "𝐀", "x", "the", " of ", "ǅ", "Σ", "ς", "﻿", " "];
  let checked = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed);
    const text = (n: number) => Array.from({ length: n }, () => pool[Math.floor(r() * pool.length)]).join("");
    const rows: RecallCandidate[] = Array.from({ length: Math.floor(r() * 12) }, (_, i) => ({
      id: `id${i}`,
      content: text(1 + Math.floor(r() * 30)).replace(/\s+/g, " ").trim() || "x",
      createdAt: at(1 + Math.floor(r() * 3)),
      tier: "log",
      scope: "agent",
      path: r() < 0.5 ? "" : "/bot/workstream/a",
      sourceOrdinal: i,
    }));
    const query = text(1 + Math.floor(r() * 6));
    if (!query.trim()) continue;
    const out = recallMemoryResult({ query }, rows);
    expect(out.split("\n")[0]!.replace(query.trim(), "")).not.toMatch(/NaN|Infinity|undefined/);
    expect(recallMemoryResult({ query }, [...rows].reverse())).toBe(out);
    checked++;
  }
  expect(checked).toBeGreaterThan(300);
});

test("tokenizing is linear on long hostile input", () => {
  const cost = (text: string) => {
    const started = process.cpuUsage();
    relevanceTokens(text);
    const used = process.cpuUsage(started);
    return (used.user + used.system) / 1000;
  };
  for (const unit of ["́", "a ", "東 ", "a東", "a", "ab ", "á ", "ー"]) {
    cost(unit.repeat(1000));
    const small = Math.max(cost(`a${unit.repeat(20_000)}!`), 5);
    const large = cost(`a${unit.repeat(160_000)}!`);
    // Eight times the input. Quadratic work would cost about 64 times as much.
    expect(large).toBeLessThan(small * 40);
  }
});

test("a newer shared copy of the page anchor does not make the next page repeat a fact", () => {
  const rows = [
    shared("tea", 3, "Likes tea.", "Peer"),
    shared("mine", 2, "Badge is blue.", "Me", { editableId: "mine" }),
    shared("old", 1, "Older fact.", "Peer"),
  ];
  const request = { action: "list", path: "/me/profile", limit: 2 };
  const first = recallMemoryResult(request, rows);
  expect(idsOf(first)).toEqual(["tea", "mine"]);
  const second = recallMemoryResult({ ...request, cursor: cursorOf(first) }, [
    shared("peer-copy", 4, "badge is BLUE.", "Peer"),
    ...rows,
  ]);
  // The second page is exactly the one fact not yet shown.
  expect(idsOf(second)).toEqual(["old"]);
});

test("after the newer shared copy of the page anchor is removed, the next page shows every remaining fact or the cursor is refused", () => {
  const mine = shared("mine", 2, "Badge is blue.", "Me", { editableId: "mine" });
  const peer = shared("peer", 4, "Badge is blue.", "Peer");
  const alpha = shared("alpha", 5, "Alpha.", "Peer");
  const tea = shared("tea", 3, "Likes tea.", "Peer");
  const old = shared("old", 1, "Older.", "Peer");
  const request = { action: "list", path: "/me/profile", limit: 2 };
  const first = recallMemoryResult(request, [alpha, peer, tea, mine, old]);
  expect(idsOf(first)).toEqual(["alpha", "peer"]);
  let second: string;
  try {
    second = recallMemoryResult({ ...request, cursor: cursorOf(first) }, [alpha, tea, mine, old]);
  } catch (error) {
    expect((error as Error).message).toContain("Restart the listing");
    return;
  }
  // Four facts before and after, and "Likes tea." has not been shown yet.
  expect(idsOf(second)).toEqual(["tea", "old"]);
});

test("one shared sentence in composed and decomposed spelling is listed once", () => {
  const rows = [shared("a", 2, "Café opens at nine.", "A"), shared("b", 3, "Café opens at nine.", "B")];
  // memoryFileId treats the two spellings as one fact in a file, and search treats them as equal.
  expect(idsOf(recallMemoryResult({ action: "open", path: "/me/profile" }, rows))).toHaveLength(1);
});
