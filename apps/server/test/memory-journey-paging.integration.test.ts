// Paging through the memory tools: the order each action returns, page size and character
// limits, and which cursors survive a write, a removal or a changed request.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { cursorOf, kit, lines, type Tool } from "./memory-journey-kit";

const path = "/bot/workstream/big-ledger";
const TOTAL = 120;
const label = (n: number) => `Ledger entry number ${String(n).padStart(3, "0")}.`;
const numbers = (text: string) => lines(text).map((line) => Number(line.match(/entry number (\d{3})\./)?.[1]));

/** Follows cursors to the end. `limits` cycles, so the page size can change between pages. */
async function walk(call: Tool, request: Record<string, unknown>, limits: Array<number | undefined>) {
  const pages: number[][] = [];
  const sizes: number[] = [];
  const raw: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 400; page++) {
    const limit = limits[page % limits.length];
    const text = await call("RecallMemory", {
      ...request,
      ...(limit === undefined ? {} : { limit }),
      ...(cursor ? { cursor } : {}),
    });
    if (text.startsWith("THROW")) throw new Error(`page ${page}: ${text}`);
    raw.push(text);
    pages.push(numbers(text));
    sizes.push(text.length);
    cursor = cursorOf(text);
    if (!cursor) break;
  }
  return { pages, sizes, raw, flat: pages.flat() };
}
const descending = Array.from({ length: TOTAL }, (_, i) => TOTAL - i);

dbIt(
  "paging 120 facts in one file: every page size returns each fact once, in the documented order",
  async (h) => {
    const bot = await h.bot("Paging bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    for (let n = 1; n <= TOTAL; n++) {
      const saved = await call("UpdateMemory", { action: "write", type: "workstream", path, fact: label(n) });
      if (!saved.startsWith("Remembered")) throw new Error(saved);
    }
    const failures: string[] = [];
    const check = (name: string, actual: unknown, expected: unknown) => {
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        failures.push(`${name}: expected ${JSON.stringify(expected)?.slice(0, 300)} got ${JSON.stringify(actual)?.slice(0, 300)}`);
    };

    // Lists run newest first. Short lines are about 115 characters, so a page of up to 30
    // stays under the 4,000 character page and must hold exactly `limit` facts.
    for (const limit of [1, 2, 3, 7, 19, 20, 30]) {
      const list = await walk(call, { action: "list", path }, [limit]);
      check(`list limit ${limit} order`, list.flat, descending);
      check(`list limit ${limit} page sizes`, list.pages.slice(0, -1).every((page) => page.length === limit), true);
      check(`list limit ${limit} total`, list.raw.every((text) => text.includes(`${TOTAL} facts`)), true);
    }
    // Opening a file returns the newest page in chronological order.
    for (const limit of [1, 2, 7, 20, 30]) {
      const open = await walk(call, { action: "open", path }, [limit]);
      const expected: number[] = [];
      for (let top = TOTAL; top > 0; top -= limit)
        for (let n = Math.max(1, top - limit + 1); n <= top; n++) expected.push(n);
      check(`open limit ${limit} order`, open.flat, expected);
    }
    // Search: every fact matches "ledger"; equal scores break newest first.
    for (const limit of [2, 7, 20, 30]) {
      const search = await walk(call, { query: "ledger", path }, [limit]);
      check(`search limit ${limit} set`, [...search.flat].sort((a, b) => b - a), descending);
      check(`search limit ${limit} no repeats`, new Set(search.flat).size, TOTAL);
      check(`search limit ${limit} order`, search.flat, descending);
    }
    // The default is 20, and a limit outside 1 to 50 falls back to 20.
    for (const limit of [undefined, 0, -1, 51, 100, 1000]) {
      const first = await call("RecallMemory", { action: "list", path, ...(limit === undefined ? {} : { limit }) });
      check(`list limit ${limit} falls back to 20`, numbers(first), descending.slice(0, 20));
      const opened = await call("RecallMemory", { action: "open", path, ...(limit === undefined ? {} : { limit }) });
      check(`open limit ${limit} falls back to 20`, numbers(opened), descending.slice(0, 20).reverse());
      const found = await call("RecallMemory", { query: "ledger", path, ...(limit === undefined ? {} : { limit }) });
      check(`search limit ${limit} falls back to 20`, numbers(found).length, 20);
    }
    // The maximum is 50, and a page also ends at about 4,000 characters.
    for (const action of ["list", "open"] as const) {
      const big = await walk(call, { action, path }, [50]);
      check(`${action} limit 50 set`, [...big.flat].sort((a, b) => b - a), descending);
      check(`${action} limit 50 never over 50`, big.pages.every((page) => page.length <= 50), true);
      check(`${action} limit 50 pages near 4,000 chars`, big.sizes.every((size) => size <= 4400), true);
      check(`${action} limit 50 pages not far under 4,000 chars`, big.sizes.slice(0, -1).every((size) => size >= 3400), true);
    }
    // The limit may change between pages.
    const mixed = await walk(call, { action: "list", path }, [2, 5, 50, 1, 20, undefined, 3]);
    check("list mixed limits order", mixed.flat, descending);
    check("list mixed limits first sizes", mixed.pages.slice(0, 2).map((page) => page.length), [2, 5]);
    const mixedOpen = await walk(call, { action: "open", path }, [3, 10, 1, 50]);
    check("open mixed limits set", [...mixedOpen.flat].sort((a, b) => b - a), descending);
    check("open mixed limits no repeats", mixedOpen.flat.length, TOTAL);
    const mixedSearch = await walk(call, { query: "ledger entry", path }, [4, 50, 9, 1]);
    check("search mixed limits order", mixedSearch.flat, descending);
    // The folder above the file pages the same facts.
    const folder = await walk(call, { action: "list", path: "/bot/workstream" }, [25]);
    check("folder list order", folder.flat, descending);
    const all = await walk(call, { action: "list" }, [25]);
    check("unfiltered list order", all.flat, descending);
    expect(failures).toEqual([]);
  },
  600_000
);

dbIt(
  "long facts: a page ends at about 4,000 characters and the cursor continues without loss",
  async (h) => {
    const bot = await h.bot("Long page bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const file = "/bot/workstream/long-notes";
    const long = (n: number) => `Ledger entry number ${String(n).padStart(3, "0")}. ${"lorem ipsum dolor ".repeat(26)}`.trim().slice(0, 499) + ".";
    for (let n = 1; n <= 30; n++) {
      const saved = await call("UpdateMemory", { action: "write", type: "workstream", path: file, fact: long(n) });
      if (!saved.startsWith("Remembered")) throw new Error(saved);
    }
    const expected = Array.from({ length: 30 }, (_, i) => 30 - i);
    for (const request of [{ action: "list", path: file }, { action: "open", path: file }, { query: "ledger", path: file }]) {
      for (const limit of [undefined, 50, 20]) {
        const result = await walk(call, request, [limit]);
        expect([request, limit, [...result.flat].sort((a, b) => b - a)]).toEqual([request, limit, expected]);
        // About 4,000 characters: never more than one fact over, never a page of 20 facts (12,000 characters).
        expect([request, limit, result.sizes.every((size) => size <= 4700)]).toEqual([request, limit, true]);
        expect([request, limit, result.pages.every((page) => page.length >= 1 && page.length <= 8)]).toEqual([request, limit, true]);
      }
    }
  },
  300_000
);

dbIt(
  "a cursor survives a plain write to its listing, is refused with any other request or caller, and is refused after a removal or a changed search",
  async (h) => {
    const bot = await h.bot("Cursor bot"), other = await h.bot("Cursor peer");
    const { typed } = kit(h, [bot, other]);
    const call = await typed(bot);
    const peer = await typed(other);
    const file = "/bot/workstream/orchid-bench";
    const write = (fact: string, target = file) => call("UpdateMemory", { action: "write", type: "workstream", path: target, fact });
    for (const letter of ["A", "B", "C", "D", "E"]) await write(`Bench ${letter}.`);
    await write("Bench Z.", "/bot/workstream/zircon-ledger");
    const letters = (text: string) => lines(text).map((line) => line.match(/Bench (\w)\./)?.[1]).join("");

    // A listing of two starts with the newest pair.
    const request = { action: "list", path: file, limit: 2 };
    const first = await call("RecallMemory", request);
    expect(letters(first)).toBe("ED");
    const cursor = cursorOf(first)!;
    expect(cursor).toBeTruthy();
    // After F is saved the original cursor still returns CB then A, and the total is six.
    await write("Bench F.");
    const second = await call("RecallMemory", { ...request, cursor });
    expect(letters(second)).toBe("CB");
    expect(second).toContain("6 facts");
    const third = await call("RecallMemory", { ...request, cursor: cursorOf(second) });
    expect(letters(third)).toBe("A");
    expect(cursorOf(third)).toBeUndefined();
    // Reusing the cursor with a limit of three returns CBA.
    expect(letters(await call("RecallMemory", { ...request, cursor, limit: 3 }))).toBe("CBA");
    // Changing the file is rejected.
    expect(await call("RecallMemory", { ...request, cursor, path: "/bot/workstream/zircon-ledger" })).toStartWith("THROW");
    // A cursor is bound to its caller, action, query, path, filter and dates.
    expect(await call("RecallMemory", { ...request, cursor, path: "/bot/workstream" })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor, type: "workstream" })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor, after: "2020-01-01" })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor, before: "2999-01-01" })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor, includeHistory: true })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor, action: "open" })).toStartWith("THROW");
    expect(await call("RecallMemory", { query: "bench", path: file, limit: 2, cursor })).toStartWith("THROW");
    expect(await peer("RecallMemory", { ...request, cursor })).toStartWith("THROW");
    expect(await call("RecallMemory", { ...request, cursor: "not-a-cursor" })).toStartWith("THROW");

    // Open pages: FE is the newest window now.
    const opened = await call("RecallMemory", { action: "open", path: file, limit: 2 });
    expect(letters(opened)).toBe("EF");
    const openCursor = cursorOf(opened)!;
    await write("Bench G.");
    expect(letters(await call("RecallMemory", { action: "open", path: file, limit: 2, cursor: openCursor }))).toBe("CD");

    // When the last fact on a page is removed, the listing has to be restarted.
    const page = await call("RecallMemory", request);
    expect(letters(page)).toBe("GF");
    const boundary = cursorOf(page)!;
    expect(await call("UpdateMemory", { action: "forget", type: "workstream", path: file, fact: "Bench F." })).toStartWith("Forgot");
    const after = await call("RecallMemory", { ...request, cursor: boundary });
    // It must not silently return a page that repeats or skips: the caller is told to restart.
    expect(after).toStartWith("THROW");
    expect(after.toLowerCase()).toMatch(/restart|again|without the cursor|stale/);
    expect(letters(await call("RecallMemory", request))).toBe("GE");

    // A fact removed further down ends the walk the same way. A removal or a correction
    // retires rows the walk has not reached, so the caller is told to restart instead of
    // being handed a page that may have lost one.
    const top = await call("RecallMemory", request);
    await call("UpdateMemory", { action: "forget", type: "workstream", path: file, fact: "Bench C." });
    const rest = await call("RecallMemory", { ...request, cursor: cursorOf(top), limit: 10 });
    expect(rest).toStartWith("THROW");
    expect(rest).toContain("Restart the listing");
    // The restarted listing has every remaining fact once.
    expect(letters(await call("RecallMemory", { ...request, limit: 10 }))).toBe("GEDBA");

    // Search: when matching facts or their ranking change between pages, the old cursor is refused.
    const search = { query: "bench", path: file, limit: 2 };
    const hit = await call("RecallMemory", search);
    expect(letters(hit)).toBe("GE");
    await write("Bench H.");
    const stale = await call("RecallMemory", { ...search, cursor: cursorOf(hit) });
    expect(stale).toStartWith("THROW");
    const again = await call("RecallMemory", search);
    expect(letters(again)).toBe("HG");
    // An unchanged search pages to the end.
    const next = await call("RecallMemory", { ...search, cursor: cursorOf(again) });
    expect(letters(next)).toBe("ED");
    expect(letters(await call("RecallMemory", { ...search, cursor: cursorOf(next) }))).toBe("BA");
  },
  300_000
);
