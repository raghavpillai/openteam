// Recall date filters select on UTC days, with an inclusive start and an exclusive end,
// for list, open and search alike.
import { expect } from "bun:test";
import { dbIt } from "./harness";
import { cursorOf, kit, lines, type Tool } from "./memory-journey-kit";

const file = "/bot/workstream/date-ledger";
const stamps = (text: string) => lines(text).map((line) => line.match(/Stamp (\w+)\./)?.[1] ?? "?");

async function walk(call: Tool, request: Record<string, unknown>) {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const text = await call("RecallMemory", { ...request, ...(cursor ? { cursor } : {}) });
    if (text.startsWith("THROW")) throw new Error(text);
    seen.push(...stamps(text));
    cursor = cursorOf(text);
    if (!cursor) break;
  }
  return seen;
}

dbIt(
  "date filters across a day boundary: start inclusive, end exclusive, in UTC, for list, open and search",
  async (h) => {
    const { store, db } = h;
    const bot = await h.bot("Date bot");
    const { typed } = kit(h, [bot]);
    const zone = await db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
    h.onClose(async () => {
      await db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
      if (zone) await db.userTimeZoneSettings.create({ data: zone as never });
    });
    // The owner is far from UTC: local dates differ from UTC dates for most of these facts.
    await db.userTimeZoneSettings.upsert({
      where: { id: "global" },
      create: { id: "global", detected: "Pacific/Kiritimati" },
      update: { detected: "Pacific/Kiritimati", override: null },
    });
    const at: Record<string, string> = {
      a: "2026-12-28T12:00:00.000Z",
      b: "2026-12-28T23:59:59.999Z",
      c: "2026-12-29T00:00:00.000Z",
      d: "2026-12-29T09:59:59.000Z", // already Dec 29 23:59 in Kiritimati
      e: "2026-12-29T10:00:00.000Z", // Dec 30 in Kiritimati
      f: "2026-12-29T23:59:59.999Z",
      g: "2026-12-30T00:00:00.000Z",
      h: "2026-12-31T08:00:00.000Z",
    };
    for (const [name, stamp] of Object.entries(at))
      await store.writeMemory(bot.id, { scope: "agent", tier: "log", path: file, fact: `Stamp ${name}.`, at: new Date(stamp) });
    const call = await typed(bot);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "abcdefgh"],
      [{ after: "2026-12-29" }, "cdefgh"],
      [{ before: "2026-12-29" }, "ab"],
      [{ after: "2026-12-29", before: "2026-12-30" }, "cdef"],
      [{ after: "2026-12-30" }, "gh"],
      [{ before: "2026-12-30" }, "abcdef"],
      [{ after: "2026-12-28", before: "2026-12-29" }, "ab"],
      [{ after: "2026-12-30", before: "2026-12-31" }, "g"],
      [{ after: "2026-12-31", before: "2027-01-01" }, "h"],
      [{ after: "2027-01-01" }, ""],
      [{ before: "2026-12-28" }, ""],
    ];
    const failures: string[] = [];
    for (const [filter, expected] of cases) {
      for (const base of [{ action: "list", path: file }, { action: "open", path: file }, { query: "stamp", path: file }, { action: "list" }, { query: "stamp" }]) {
        for (const limit of [3, undefined]) {
          const seen = await walk(call, { ...base, ...filter, ...(limit ? { limit } : {}) });
          if ([...seen].sort().join("") !== expected)
            failures.push(`${JSON.stringify({ ...base, ...filter, limit })}: expected ${expected} got ${[...seen].sort().join("")}`);
          if (new Set(seen).size !== seen.length) failures.push(`${JSON.stringify({ ...base, ...filter, limit })}: repeated ${seen.join("")}`);
        }
      }
    }
    expect(failures).toEqual([]);
    // The date a line prints is the UTC day the filter selects on.
    const listed = await call("RecallMemory", { action: "list", path: file });
    for (const [name, stamp] of Object.entries(at)) {
      const line = lines(listed).find((entry) => entry.includes(`Stamp ${name}.`))!;
      expect([name, line.includes(`(${stamp.slice(0, 10)})`)]).toEqual([name, true]);
    }
    // Order across the boundary: list newest first, open chronological.
    expect(stamps(await call("RecallMemory", { action: "list", path: file, after: "2026-12-29", before: "2026-12-30" })).join("")).toBe("fedc");
    expect(stamps(await call("RecallMemory", { action: "open", path: file, after: "2026-12-29", before: "2026-12-30" })).join("")).toBe("cdef");
    // The date filter is applied before search counts its candidates.
    expect(await call("RecallMemory", { query: "stamp", path: file, after: "2026-12-30", before: "2026-12-31" })).toContain("1 fact");
    // An empty or inverted range has nothing in it.
    for (const range of [{ after: "2026-12-29", before: "2026-12-29" }, { after: "2026-12-30", before: "2026-12-29" }]) {
      const text = await call("RecallMemory", { action: "list", path: file, ...range });
      expect([range, lines(text).length]).toEqual([range, 0]);
    }
  },
  300_000
);

dbIt(
  "seven facts saved today are after today, not before today; tomorrow reverses both",
  async (h) => {
    const bot = await h.bot("Today bot");
    const { typed } = kit(h, [bot]);
    const call = await typed(bot);
    const path = "/bot/workstream/today";
    for (let n = 1; n <= 7; n++)
      expect(await call("UpdateMemory", { action: "write", type: "workstream", path, fact: `Today fact ${n}.` })).toStartWith("Remembered");
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const count = async (filter: Record<string, unknown>) =>
      lines(await call("RecallMemory", { action: "list", path, ...filter })).length;
    expect([
      await count({ after: today }),
      await count({ before: today }),
      await count({ after: tomorrow }),
      await count({ before: tomorrow }),
    ]).toEqual([7, 0, 0, 7]);
  },
  120_000
);
