import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  ApiError,
  canonicalMemoryPath,
  MEMORY_TYPES,
  type MemoryKind,
  normalizeMemorySearchText,
} from "@openteam/contracts";
import { dreamLogStatus } from "./memory-dream";
import { normalizeMemoryContent } from "./memory-facts";
import { memoryWriterLabel } from "./memory-rendering";

/** A request the caller can correct. The message tells the model what to change. */
const invalid = (message: string, code = "invalid_memory_request") =>
  new ApiError(400, code, message);

export interface RecallCandidate {
  id?: string;
  editableId?: string;
  supersededAt?: Date | null;
  supersededById?: string | null;
  content: string;
  createdAt: Date;
  tier: string;
  scope: "agent" | "user";
  via?: string;
  path?: string;
  origin?: string;
  sourceOrdinal?: number;
  /** Stable paging identity for merged shared copies. Set by recall itself. */
  cursorKey?: string;
  /** The copy that places a merged fact in a listing. Set by recall itself. */
  placedBy?: RecallCandidate;
}

const excluded = new Set(
  (
    "the will be here with you this is your for me they have that and are in it about from " +
    "what when where how why who which should would could can may user before after my our " +
    "we ok no up on to of or if do their he she him her his them as by at so over because"
  ).split(" ")
);
// The long-vowel mark belongs to the word it lengthens (コーヒー, データ). Unicode
// files it under Common, so name it or it would cut the run in two.
const eastAsian =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]+/gu;
const unspaced = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const segmenter = new Intl.Segmenter("und", { granularity: "word" });

export function relevanceTokens(text: string) {
  return tokensOf(normalizeMemorySearchText(text));
}

function tokensOf(text: string) {
  const tokens = new Set<string>();
  const remainder = text
    // Use ICU's dictionary boundaries for scripts where spaces separate phrases.
    // Restrict segmentation to those runs so the observed ranking stays stable.
    .replace(unspaced, (run) => {
      for (const part of segmenter.segment(run)) {
        if (part.isWordLike) tokens.add(part.segment);
      }
      return " ";
    })
    .replace(eastAsian, (run) => {
      let previous = "";
      for (const character of run) {
        if (previous) tokens.add(previous + character);
        previous = character;
      }
      return " ";
    });
  // Count base characters toward the minimum length, keeping their vowel
  // signs and other combining marks in the token.
  for (const [token] of remainder.matchAll(/(?:[\p{L}\p{N}]\p{M}*){2,}/gu)) {
    if (!excluded.has(token)) tokens.add(token);
  }
  return tokens;
}

const SEARCHED_LABEL = "your memory and the shared user memory";
const files = ["/bot/rules", "/bot/profile", "/bot/journal", "/me/profile", "/me/journal"];
const folders = ["/", "/bot", "/me", "/bot/workstream", "/bot/person", "/bot/place", "/bot/organization"];
const namedFile = /^\/bot\/(?:workstream|person|place|organization)\/[^/]+$/;
export const isNamedMemoryFile = (path: string) => namedFile.test(path);
const modes = ["search", "open", "list", "dreams"] as const;
type Mode = (typeof modes)[number];

function dateFilter(value: unknown) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw invalid("Use a valid UTC date in YYYY-MM-DD format");
  // The database has no year 0000.
  if (value < "0001-01-01")
    throw invalid(
      "Dates before 0001-01-01 are not supported. Use a later date, or leave the date out."
    );
  return value;
}

export function parseRecallInput(input: unknown) {
  // Models fill optional fields they do not need with null or an empty string.
  const args = Object.fromEntries(
    Object.entries((input ?? {}) as Record<string, unknown>).filter(
      ([, value]) => value !== null && !(typeof value === "string" && !value.trim())
    )
  );
  const action = (args.action ?? "search") as Mode;
  if (!modes.includes(action)) throw invalid("Unknown RecallMemory action");
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (action === "search" && !query) throw invalid("RecallMemory query must be nonempty");
  if (action !== "search" && query) throw invalid("Only search accepts a query");
  if (args.path !== undefined && typeof args.path !== "string")
    throw invalid("Memory path must be a string", "invalid_memory_path");
  let path: string | undefined;
  if (args.path !== undefined) {
    try {
      path = canonicalMemoryPath(args.path);
    } catch (error) {
      throw invalid((error as Error).message, "invalid_memory_path");
    }
  }
  if (action === "open" && !path) throw invalid("Open requires a file path");
  if (path !== undefined) {
    // A mistyped folder would otherwise read as an empty one.
    const file = files.includes(path) || isNamedMemoryFile(path);
    if (!file && !folders.includes(path))
      throw invalid(
        `Unknown memory path ${path}. Use /bot/rules, /me/profile, /bot/workstream/<name> or /bot/{person,place,organization}/<name>, or list a folder such as /bot/workstream.`,
        "invalid_memory_path"
      );
    if (action === "open" && !file)
      throw invalid(`${path} is a folder. Use action list to see its files.`, "invalid_memory_path");
  }
  const type = args.type as MemoryKind | undefined;
  if (type !== undefined && !MEMORY_TYPES.includes(type)) throw invalid("Unknown memory type");
  const after = dateFilter(args.after),
    before = dateFilter(args.before);
  if (after && before && before <= after)
    throw invalid("The end date must be later than the start date");
  if (
    args.cursor !== undefined &&
    (typeof args.cursor !== "string" || !/^[\w-]{43}$/.test(args.cursor))
  )
    throw invalid("Invalid memory cursor", "invalid_memory_cursor");
  if (action === "dreams" && (type || path || args.includeHistory))
    throw invalid("Dream history accepts dates, cursor and limit only");
  return {
    ...(action !== "search" ? { action } : {}),
    ...(query ? { query } : {}),
    ...(path ? { path } : {}),
    ...(type ? { type } : {}),
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
    ...(args.cursor ? { cursor: args.cursor } : {}),
    ...(args.includeHistory === true ? { includeHistory: true } : {}),
    limit:
      typeof args.limit === "number" &&
      Number.isInteger(args.limit) &&
      args.limit >= 1 &&
      args.limit <= 50
        ? args.limit
        : 20,
  };
}

type Filters = ReturnType<typeof parseRecallInput>;

function kind(fact: RecallCandidate) {
  if (fact.path === "/bot/rules") return "behavior";
  if (fact.path === "/me/profile") return "user_profile";
  if (fact.path?.startsWith("/bot/workstream/")) return "workstream";
  if (fact.path) return "world";
  const profile = fact.tier === "profile";
  return fact.scope === "agent"
    ? profile
      ? "profile"
      : "journal"
    : profile
      ? "shared_profile"
      : "shared_journal";
}

const pathOf = (fact: RecallCandidate) =>
  fact.path ||
  `/${fact.scope === "agent" ? "bot" : "me"}/${fact.tier === "profile" ? "profile" : "journal"}`;

const newest = (a: RecallCandidate, b: RecallCandidate) =>
  b.createdAt.getTime() - a.createdAt.getTime() ||
  (b.sourceOrdinal ?? 0) - (a.sourceOrdinal ?? 0) ||
  (b.id ?? "").localeCompare(a.id ?? "");

// One sentence is one fact per file, whichever assistant or older memory type
// recorded it, and however its accents were typed.
const sharedKey = (fact: RecallCandidate) =>
  `${pathOf(fact)}\0${normalizeMemoryContent(fact.content).normalize("NFC").toLowerCase()}`;
const ownKey = (fact: RecallCandidate) =>
  fact.id ?? JSON.stringify([pathOf(fact), fact.createdAt, fact.content]);
const keyOf = (fact: RecallCandidate) => fact.cursorKey ?? ownKey(fact);
const placeOf = (fact: RecallCandidate) => fact.placedBy ?? fact;
const listOrder = (a: RecallCandidate, b: RecallCandidate) => newest(placeOf(a), placeOf(b));

// Select a representative only after filtering. Otherwise a peer's more
// recent copy outside the requested dates or file hides a matching record.
// `since` is the date of the newest fact when a listing began: a copy saved
// after that changes what the fact shows, not where it stands in that listing.
function mergeSharedCopies(facts: RecallCandidate[], since = Number.POSITIVE_INFINITY) {
  const settled = (fact: RecallCandidate) => fact.createdAt.getTime() <= since;
  const first = (a: RecallCandidate, b: RecallCandidate) =>
    settled(a) !== settled(b) ? (settled(a) ? a : b) : newest(a, b) < 0 ? a : b;
  const own: RecallCandidate[] = [];
  const shared = new Map<string, RecallCandidate>();
  let settledDuplicates = 0;
  for (const fact of facts) {
    if (fact.scope !== "user") {
      own.push(fact);
      continue;
    }
    // Page by the fact's identity: a copy saved between two pages changes
    // which row represents the fact, not which fact it is.
    const key = sharedKey(fact);
    const previous = shared.get(key);
    if (!previous) {
      shared.set(key, { ...fact, cursorKey: key, placedBy: fact });
      continue;
    }
    if (settled(fact) && settled(placeOf(previous))) settledDuplicates++;
    // Ties retain the first writer in the store's deterministic order.
    const latest = fact.createdAt > previous.createdAt ? fact : previous;
    shared.set(key, {
      ...latest,
      cursorKey: key,
      // The copy that sorts first places the fact, so another copy can only
      // move it toward the start of a listing, never past a page already shown.
      placedBy: first(fact, placeOf(previous)),
      editableId: previous.editableId ?? fact.editableId,
    });
  }
  return { rows: [...own, ...shared.values()], settledDuplicates };
}

// Binary term frequency. Compute statistics only after authorization and all filters.
function search(facts: RecallCandidate[], query: string) {
  const terms = [...relevanceTokens(query)];
  const frequencies = new Map<string, number>();
  let length = 0;
  const rows = facts.map((fact) => {
    const text = normalizeMemorySearchText(`${fact.content} ${pathOf(fact)}`);
    const words = tokensOf(text);
    length += words.size;
    const hits = terms.filter((term) => words.has(term));
    for (const term of hits) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    return { fact, text, length: words.size, hits };
  });
  if (!frequencies.size) {
    const literal = normalizeMemorySearchText(query);
    return rows
      .filter((row) => row.text.includes(literal))
      .map((row) => row.fact)
      .sort(newest);
  }
  const average = length / rows.length;
  const weights = new Map(
    [...frequencies].map(([term, count]) => [term, Math.log((rows.length + 1) / (count + 0.5))])
  );
  return rows
    .filter((row) => row.hits.length)
    .map((row) => ({
      fact: row.fact,
      score:
        row.hits.reduce((sum, t) => sum + (weights.get(t) ?? 0), 0) *
        (2.2 / (1 + 1.2 * (0.25 + (0.75 * row.length) / average))),
    }))
    .sort((a, b) => b.score - a.score || newest(a.fact, b.fact))
    .map((row) => row.fact);
}

const formatDate = (date: Date) =>
  Number.isFinite(date.getTime()) && date.getTime() > 0
    ? date.toISOString().slice(0, 10)
    : "unknown date";

function factLine(fact: RecallCandidate, args: Filters) {
  const status = fact.supersededAt
    ? `superseded ${formatDate(fact.supersededAt)}${fact.supersededById ? ` by ${fact.supersededById}` : ""}`
    : "active";
  const editable =
    fact.editableId && fact.editableId !== fact.id ? `; editable id: ${fact.editableId}` : "";
  const showId = args.action !== "open" || args.includeHistory;
  const metadata = showId && fact.id ? ` [id: ${fact.id}; ${status}${editable}]` : "";
  const writer = fact.scope === "user" && fact.via ? memoryWriterLabel(fact.via) : "";
  const via = writer ? ` via ${writer}` : "";
  const location = args.action || fact.path ? ` ${pathOf(fact)}` : "";
  const origin = fact.origin === "dream" ? " [saved by a dream]" : "";
  return `- (${formatDate(fact.createdAt)}) [${kind(fact)}${via}]${location}${origin} ${fact.content}${metadata}`;
}

// Cursors identify a visible anchor, never a permission or a numeric offset. Rebuild
// the eligible set on every call. Changing page size leaves the anchor intact.
// A cursor works only for the audience and filters that produced it, and for
// whatever else the caller binds: a search binds its whole ranked order.
function cursorSigner(args: Filters, audience: string, ...bound: unknown[]) {
  const { cursor, limit, ...filters } = args;
  const binding = createHash("sha256")
    .update(JSON.stringify([audience, filters, ...bound]))
    .digest();
  return (anchor: unknown) =>
    createHash("sha256")
      .update(binding)
      .update("\0")
      .update(JSON.stringify(anchor))
      .digest("base64url");
}

const staleCursor = () =>
  invalid(
    "Memory cursor is stale or belongs to another request. Restart the listing.",
    "memory_cursor_stale"
  );

// A listing cursor names the last fact shown and carries the listing's horizon:
// the date of the newest fact when its first page was produced. Both are sealed
// with the request, so a cursor cannot be altered or moved to another request.
function listingCursors(args: Filters, audience: string, revision: number) {
  const { cursor, limit, ...filters } = args;
  const binding = createHash("sha256")
    .update(JSON.stringify([audience, filters, revision]))
    .digest();
  const sealed = (purpose: string, value: string | Buffer) =>
    createHash("sha256").update(binding).update(purpose).update(value).digest();
  const name = (anchor: unknown) => sealed("anchor\0", JSON.stringify(anchor)).subarray(0, 16);
  return {
    write(anchor: unknown, since: number) {
      const body = Buffer.alloc(24);
      name(anchor).copy(body);
      body.writeDoubleBE(since, 16);
      return Buffer.concat([body, sealed("cursor\0", body).subarray(0, 8)]).toString("base64url");
    },
    read(text: string) {
      const bytes = Buffer.from(text, "base64url");
      const body = bytes.subarray(0, 24);
      // The last character has two unused bits. Accept one spelling only.
      if (
        bytes.length !== 32 ||
        bytes.toString("base64url") !== text ||
        !sealed("cursor\0", body).subarray(0, 8).equals(bytes.subarray(24))
      )
        throw staleCursor();
      return {
        since: body.readDoubleBE(16),
        names: (anchor: unknown) => name(anchor).equals(body.subarray(0, 16)),
      };
    },
  };
}

/** Where the next page starts when the cursor names a row by identity alone. */
function afterRow<T>(rows: T[], cursor: string | undefined, token: (row: T) => string) {
  if (!cursor) return 0;
  const start = rows.findIndex((row) => token(row) === cursor) + 1;
  if (!start) throw staleCursor();
  return start;
}

function page<T>(
  args: Filters,
  rows: T[],
  start: number,
  token: (row: T) => string,
  render: (row: T) => string
) {
  const lines: string[] = [];
  let remaining = 4000;
  for (const row of rows.slice(start, start + args.limit)) {
    const line = render(row);
    if (lines.length && line.length > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  const end = start + lines.length;
  if (args.action === "open") lines.reverse();
  const last = rows[end - 1];
  const next = end < rows.length && lines.length && last !== undefined ? token(last) : undefined;
  return { lines, next };
}

const SHARED_MEMORY_UNAVAILABLE =
  "The shared user profile (/me) is unavailable in this turn. Only your own memory under /bot can be read. Ask the owner to request shared facts directly in chat.";

const counted = (count: number) => `${count} ${count === 1 ? "fact" : "facts"}`;

export function recallMemoryResult(
  input: unknown,
  candidates: readonly RecallCandidate[],
  {
    audience = "",
    userVisible = true,
    revision = 0,
  }: {
    audience?: string;
    userVisible?: boolean;
    /** Changes whenever a fact the caller can read is corrected or removed. */
    revision?: number;
  } = {}
) {
  const args = parseRecallInput(input);
  if (args.action === "dreams") throw new Error("Dream history requires the review log");
  const { path, query, after, before } = args;
  // Asked for by name, the shared profile is unavailable here, not empty.
  if (
    !userVisible &&
    (path === "/me" || path?.startsWith("/me/") || args.type === "user_profile")
  )
    return SHARED_MEMORY_UNAVAILABLE;
  // Named files come into existence with their first fact. Test existence
  // before applying the date and type filters, and preserve stale cursor errors.
  if (args.action === "open" && path && isNamedMemoryFile(path) && !args.cursor &&
      !candidates.some((f) => f.scope === "agent" && f.path === path && (args.includeHistory || !f.supersededAt)))
    throw new ApiError(404, "memory_file_not_found", `Memory file not found: ${path}. Use list to see available files.`);
  const filtered = candidates.filter((f) => {
    if (!userVisible && f.scope === "user") return false;
    if ((!args.includeHistory && f.supersededAt) || (args.type && kind(f) !== args.type))
      return false;
    if (
      (after && f.createdAt.getTime() < Date.parse(after)) ||
      (before && f.createdAt.getTime() >= Date.parse(before))
    )
      return false;
    return (
      !path ||
      pathOf(f) === path ||
      (args.action !== "open" && (path === "/" || pathOf(f).startsWith(`${path}/`)))
    );
  });
  const merged = !args.includeHistory;
  let eligible: RecallCandidate[];
  let matches: RecallCandidate[];
  let start = 0;
  let token: (fact: RecallCandidate) => string;
  if (query) {
    // Insertion can change the relative order of *old* BM25 hits. A bare
    // anchor would silently lose or repeat facts in that case, so a search
    // cursor is bound to the whole ranked order.
    eligible = merged ? mergeSharedCopies(filtered).rows : filtered;
    matches = search(eligible, query);
    const sign = cursorSigner(args, audience, matches.map(keyOf));
    token = (f) => sign(keyOf(f));
    start = afterRow(matches, args.cursor, token);
  } else {
    // A correction or a removal between two pages retires rows the walk has
    // not reached, so a listing cursor is bound to the memory revision. A
    // plain save only adds a row and leaves the cursor valid.
    const cursors = listingCursors(args, audience, revision);
    const from = args.cursor ? cursors.read(args.cursor) : undefined;
    const since =
      from?.since ??
      filtered.reduce((latest, f) => Math.max(latest, f.createdAt.getTime()), Number.NEGATIVE_INFINITY);
    // Shared facts stand where they stood when the listing began. A copy a
    // peer saves between two pages then neither repeats a fact already shown
    // nor hides one not yet reached.
    const copies = merged ? mergeSharedCopies(filtered, since) : undefined;
    eligible = copies?.rows ?? filtered;
    matches = eligible.sort(listOrder);
    // A delayed write can share the newest timestamp or even be backdated.
    // A new duplicate inside the horizon can move an unseen fact ahead of
    // the anchor. Restart that walk. Later copies and new facts are harmless.
    const mark = (key: string, place: RecallCandidate) => [
      copies?.settledDuplicates,
      key,
      place.id ?? null,
      place.createdAt.getTime(),
      place.sourceOrdinal ?? 0,
    ];
    token = (f) => cursors.write(mark(keyOf(f), placeOf(f)), since);
    if (from) {
      // The cursor names the last fact shown by the copy that placed it. The
      // next page is whatever stands after that copy, even if the fact has
      // since moved.
      const copyKey = (f: RecallCandidate) =>
        merged && f.scope === "user" ? sharedKey(f) : ownKey(f);
      const anchor = filtered.find((f) => from.names(mark(copyKey(f), f)));
      if (!anchor) throw staleCursor();
      const key = copyKey(anchor);
      const unmoved = matches.findIndex(
        (f) => keyOf(f) === key && newest(anchor, placeOf(f)) === 0
      );
      const later = matches.findIndex((f) => newest(anchor, placeOf(f)) < 0);
      start = unmoved >= 0 ? unmoved + 1 : later >= 0 ? later : matches.length;
    }
  }
  const { lines, next } = page(args, matches, start, token, (f) => factLine(f, args));
  const label = path ?? (userVisible ? SEARCHED_LABEL : "your memory");
  if (!lines.length && args.cursor) return `No more facts in ${label}.`;
  if (!lines.length)
    return query
      ? `No facts in ${label} match "${query}" (${eligible.length} searched). Try different words, or a shorter literal fragment.`
      : `No facts in ${label}.`;
  const header = query
    ? `${args.cursor ? "Next" : "Top"} ${lines.length} match${lines.length === 1 ? "" : "es"} for "${query}" in ${label} (${counted(eligible.length)} searched):`
    : `${label} (${counted(matches.length)}, showing ${lines.length}):`;
  return [header, ...lines, ...(next ? [`Next cursor: ${next}`] : [])].join("\n");
}

export function dreamHistory(
  args: Filters,
  audience: string,
  runs: Array<{
    id: string;
    status: string;
    startedAt: Date;
    finishedAt: Date | null;
    turns: number;
    added: number;
    corrected: number;
    retired: number;
    attempts: number;
  }>
) {
  const sign = cursorSigner(args, audience);
  const token = (run: { id: string }) => sign(run.id);
  const { lines, next } = page(
    args,
    runs,
    afterRow(runs, args.cursor, token),
    token,
    (r) =>
      `- dream ${r.id} ${dreamLogStatus(r.status)} started ${r.startedAt.toISOString()} finished ${r.finishedAt?.toISOString() ?? "—"} · ${r.turns} turns · ${r.added} added, ${r.corrected} corrected, ${r.retired} retired · ${r.attempts} attempts`
  );
  if (!lines.length && args.cursor) return "No more dream reviews.";
  return [
    `Dream reviews (${runs.length}):`,
    ...lines,
    ...(next ? [`Next cursor: ${next}`] : []),
  ].join("\n");
}
