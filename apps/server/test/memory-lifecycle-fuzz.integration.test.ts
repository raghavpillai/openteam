// Random walks of save, correct, forget and deletion by ID on one bot, checking the storage
// invariants after every step.
import { expect } from "bun:test";
import { memoryLocation, type MemoryKind } from "@openteam/contracts";
import { dbIt } from "./harness";

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const TYPES: Array<{ type: MemoryKind; path?: string }> = [
  { type: "behavior" },
  { type: "workstream", path: "/bot/workstream/alpha" }, { type: "workstream", path: "/bot/workstream/beta" },
  { type: "world", path: "/bot/person/ada" },
  { type: "user_profile" },
];
const TEXTS = ["Fuzz one.", "fuzz ONE.", "Fuzz two.", "Fuzz three.", "[note] Fuzz four.", "Fuzz  two."];
/** The file a fact is listed in. */
const fileOf = (row: { scope: string; path: string; tier: string }) =>
  row.path || `/${row.scope === "user" ? "me" : "bot"}/${row.tier === "profile" ? "profile" : "journal"}`;
const key = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

dbIt("random save/correct/forget walks keep one live copy per sentence per file and honour forget", async (h) => {
  const { db, store } = h;
  const violations = new Map<string, string>();
  const note = (kind: string, detail: string) => { if (!violations.has(kind)) violations.set(kind, detail); };
  for (let seed = 1; seed <= 12; seed += 1) {
    const bot = await h.bot(`Fuzz ${seed}`, {}, { dm: false });
    h.onClose(() => db.memoryFact.deleteMany({ where: { namespace: { in: [`agent:${bot.id}`, `user:agent:${bot.id}`] } } }));
    const random = rng(seed), pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)]!;
    const trace: string[] = [];
    for (let step = 0; step < 70; step += 1) {
      const target = pick(TYPES), text = pick(TEXTS), location = memoryLocation(target.type, target.path);
      const namespace = `${location.scope === "user" ? "user:" : ""}agent:${bot.id}`;
      const rows = await db.memoryFact.findMany({ where: { namespace } });
      const roll = random();
      let op = "", outcome = "";
      try {
        if (roll < 0.4) {
          op = `write ${target.type} ${target.path ?? ""} "${text}"`;
          const saved = await store.writeMemory(bot.id, { ...location, fact: text });
          outcome = saved.saved ? "saved" : "dup";
        } else if (roll < 0.7 && rows.length) {
          const row = pick(rows);
          // The tool derives the type from what RecallMemory listed for the row.
          const rowLocation = { scope: row.scope as "agent" | "user", tier: (row.tier === "profile" ? "profile" : "log") as "profile" | "log", ...(row.path ? { path: row.path } : {}) };
          op = `replace ${fileOf(row)} ${row.supersededAt ? "(history)" : ""} "${row.fact}" -> "${text}"`;
          const saved = await store.replaceMemory(bot.id, { ...rowLocation, id: row.id, fact: text });
          outcome = saved.saved ? "corrected" : "unchanged";
          if (saved.saved) {
            const live = await db.memoryFact.findMany({ where: { namespace, supersededAt: null } });
            if (!live.some((entry) => entry.id === saved.id && key(entry.fact) === key(text))) note("replace: reported winner is not live", [...trace, op].join("\n"));
          }
        } else if (roll < 0.92) {
          op = `forget ${target.type} ${target.path ?? ""} "${text}"`;
          const forgot = await store.forgetMemory(bot.id, {
            scope: location.scope, path: location.path, fact: text,
            ...(target.type === "user_profile" ? { aliasPath: "" } : {}),
          });
          outcome = forgot.forgotten ? "forgot" : "absent";
          // No copy of that sentence stays in the file, live or historical.
          const file = location.path || fileOf({ scope: location.scope, path: "", tier: location.tier });
          const left = (await db.memoryFact.findMany({ where: { namespace } })).filter((entry) => key(entry.fact) === key(text) &&
            (fileOf(entry) === file || (!location.path && !entry.path)));
          if (left.some((entry) => !entry.supersededAt)) note(`forget(${outcome}): sentence still live in ${file}`, [...trace, op].join("\n"));
          else if (left.length) note(`forget(${outcome}): sentence still in history of ${file}`, [...trace, op].join("\n"));
        } else {
          const live = rows.filter((row) => !row.supersededAt && row.scope === "agent");
          if (!live.length) continue;
          const row = pick(live);
          op = `delete-by-id "${row.fact}" ${fileOf(row)}`;
          await store.deleteBotMemories(bot.id, row.logicalId);
          outcome = "deleted";
          if (await db.memoryFact.count({ where: { namespace: `agent:${bot.id}`, logicalId: row.logicalId } })) note("deletion by ID left a copy", [...trace, op].join("\n"));
        }
      } catch (error) {
        const message = String((error as Error).message ?? error);
        outcome = `THROW ${message.slice(0, 80).replace(/\s+/g, " ")}`;
        if (!/already superseded|Memory type and file do not agree/.test(message)) note(`unexpected error: ${message.slice(0, 60).replace(/\s+/g, " ")}`, [...trace, op].join("\n"));
      }
      if (!op) continue;
      trace.push(`${op} => ${outcome}`);
      // Invariants over both namespaces.
      const all = await db.memoryFact.findMany({ where: { namespace: { in: [`agent:${bot.id}`, `user:agent:${bot.id}`] } } });
      const live = all.filter((row) => !row.supersededAt);
      const seen = new Map<string, number>();
      for (const row of live) {
        const id = `${row.namespace}|${fileOf(row)}|${key(row.fact)}`;
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      for (const [id, count] of seen) if (count > 1) note(`two live copies of one sentence in one file (${id.split("|")[1]})`, trace.join("\n"));
      for (const row of all) if (row.supersededById && !all.some((entry) => entry.id === row.supersededById)) note("history points at a deleted successor", trace.join("\n"));
      for (const row of all) if (row.supersededById && !row.supersededAt) note("live row carries a successor", trace.join("\n"));
    }
  }
  // A violation is reported with the last steps that led to it.
  expect([...violations].map(([kind, detail]) => `${kind}\n${detail.split("\n").slice(-8).join("\n")}`)).toEqual([]);
}, 600_000);
