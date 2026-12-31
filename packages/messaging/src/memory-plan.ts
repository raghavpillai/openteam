import { memoryLocation } from "@openteam/contracts";
import { memoryFileId, memoryLogicalId, memoryTier, normalizeMemoryContent } from "./memory-facts";
import { containsMemorySecret } from "./memory-learning";

const MAX_REVIEW_CHANGES = 16;
const isReviewText = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= 500 && !value.includes("\0");

/** The model's answer, not the service, was at fault. Retrying the same exchange
 * forever would block every later review, so callers bound these separately
 * from provider outages. */
export class MemoryPlanRejected extends Error {
  constructor(message = "Invalid memory review plan") {
    super(message);
    this.name = "MemoryPlanRejected";
  }
}

export type ReviewFact = {
  id: string;
  fact: string;
  path: string;
  tier: string;
  createdAt?: Date;
  /** Another bot's shared profile fact, available only for an owner correction. */
  peer?: boolean;
};
type Change =
  | { action: "add"; path: string; tier: "profile" | "log"; fact: string }
  | { action: "replace"; source: ReviewFact; fact: string }
  | { action: "merge"; source: ReviewFact; into: ReviewFact };

const invalid = (): never => {
  throw new MemoryPlanRejected();
};

// Only reconcile a model's accidental "add" when both records describe the
// owner's current home and the owner explicitly said they moved. A trip, a
// second home, a colleague's address or a city in the reply isn't a move.
const home = /^(?:(?:the )?(?:owner|user) (?:now )?lives in|i (?:now )?live in|(?:my|(?:the )?(?:owner|user)['’]s) (?:current |home )?city is) ([\p{L}\p{M}’'-]+(?: [\p{L}\p{M}’'-]+){0,5})[.!]?$/iu;
const move = /^(?:i(?:['’]ve| have)? (?:(?:just|recently) )?(?:moved|relocated) to|i (?:now )?live in|my (?:new |current |home )?city is) ([\p{L}\p{M}’'-]+(?: [\p{L}\p{M}’'-]+){0,5}?)(?: and (?:i )?(?:now )?live there)?[.!]?$/iu;
const cityOf = (text: string) => home.exec(text.trim())?.[1]?.toLowerCase();

function statedHome(evidence: readonly string[]) {
  let last: string | undefined;
  for (const text of evidence)
    for (const sentence of text.split(/(?:[.!]\s+|\n)/u)) {
      const city = move.exec(sentence.trim())?.[1];
      if (city) last = city.toLowerCase();
    }
  return last;
}

// A peer record appearing among the suggestions is not permission to rewrite
// it. The new detail must come from an owner statement about the same subject.
const contextWords = new Set("a an and are as by for from i in is it my now of on owner prefers s the to user was".split(" "));
const details = (text: string) =>
  (text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).filter(word => !contextWords.has(word));
function groundedCorrection(source: string, fact: string, evidence: readonly string[]) {
  const oldCity = cityOf(source), newCity = cityOf(fact);
  if (oldCity || newCity) return !!oldCity && !!newCity && statedHome(evidence) === newCity;
  const prior = new Set(details(source));
  const next = details(fact);
  const topic = next.filter(word => prior.has(word));
  const changed = next.filter(word => !prior.has(word));
  if (!topic.length || !changed.length) return false;
  return evidence.some(text => {
    const terms = new Set(details(text));
    return /\b(?:i|my)\b/iu.test(text) && topic.some(word => terms.has(word)) && changed.every(word => terms.has(word));
  });
}

// Validate the entire plan against exactly the rows supplied to the model.
// No free-form delete, scope, bot id or destination file for a correction.
// `asOf` is the time of the newest exchange reviewed: a record learned after it
// is newer than the evidence, so the review may read it but never rewrite it.
export function parseMemoryPlan(
  raw: string,
  shown: readonly ReviewFact[],
  { asOf, allowUserProfile = false, ownerEvidence = [] }: {
    asOf?: Date;
    allowUserProfile?: boolean;
    ownerEvidence?: readonly string[];
  } = {}
): Change[] {
  const text = raw
    .trim()
    .replace(/^```[a-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i, "$1")
    .trim();
  // "Nothing to change" in any casing, with or without a full stop.
  if (!text || /^none[.!]?$/i.test(text)) return [];
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    return invalid();
  }
  if (!Array.isArray(plan) || plan.length > MAX_REVIEW_CHANGES) return invalid();
  const rows = new Map(
    shown
      .filter((row) => (allowUserProfile || row.path !== "/me/profile") &&
        (!row.peer || row.path === "/me/profile"))
      .map((row) => [row.id, row])
  );
  const sources = new Set<string>(),
    targets = new Map<string, string>(),
    // Path-independent text identities. A value retired from one file must not
    // come back in another file of the same plan.
    sourceTexts = new Set<string>(),
    targetTexts = new Set<string>();
  const destinations = new Map<string, boolean>();
  const key = (row: ReviewFact) => memoryFileId(row.fact, row.path);
  const newer = (row: ReviewFact) =>
    !!asOf && !!row.createdAt && row.createdAt.getTime() > asOf.getTime();
  // Legacy profile, journal and note records share a text identity. A target
  // must not silently turn an existing record into a different kind of fact.
  const target = (fact: string, path: string, tier: string) => {
    const id = memoryFileId(fact, path);
    if (
      (!path && memoryTier(fact, tier === "profile" ? "profile" : "log") !== tier) ||
      (targets.has(id) && targets.get(id) !== tier) ||
      shown.some((row) => row.tier !== tier && key(row) === id)
    )
      return invalid();
    targets.set(id, tier);
    const textId = memoryLogicalId(fact.normalize("NFC"));
    const shared = path === "/me/profile";
    if (destinations.has(textId) && destinations.get(textId) !== shared) return invalid();
    destinations.set(textId, shared);
    targetTexts.add(textId);
  };
  const retire = (source: ReviewFact) => {
    sources.add(key(source));
    sourceTexts.add(memoryLogicalId(source.fact.normalize("NFC")));
  };
  const changes: Change[] = [];
  const replace = (source: ReviewFact, fact: string) => {
    if (sources.has(key(source))) return invalid();
    if (key(source) === memoryFileId(fact, source.path)) return;
    if (source.peer && !groundedCorrection(source.fact, fact, ownerEvidence)) return invalid();
    retire(source);
    target(fact, source.path, source.tier);
    if (!newer(source)) changes.push({ action: "replace", source, fact });
  };
  for (const item of plan) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return invalid();
    const only = (...fields: string[]) =>
      Object.keys(item).every((field) => field === "action" || fields.includes(field));
    if (item.action === "add" || item.action === "replace") {
      if (!isReviewText(item.fact) || containsMemorySecret(item.fact)) return invalid();
      const fact = normalizeMemoryContent(item.fact);
      if (item.action === "add") {
        if (
          !only("type", "fact", "path") ||
          !["user_profile", "behavior", "workstream", "world"].includes(item.type) ||
          (item.type === "user_profile" && !allowUserProfile) ||
          fact.startsWith("[note] ") ||
          (item.path !== undefined && (typeof item.path !== "string" || containsMemorySecret(item.path)))
        )
          return invalid();
        let location: ReturnType<typeof memoryLocation>;
        try {
          location = memoryLocation(item.type, item.path);
        } catch {
          return invalid();
        }
        const city = item.type === "user_profile" && cityOf(fact);
        if (city && statedHome(ownerEvidence) === city) {
          const existing = [...rows.values()].filter(row => row.path === "/me/profile" && cityOf(row.fact));
          if (existing.length === 1) {
            replace(existing[0]!, fact);
            continue;
          }
        }
        target(fact, location.path, location.tier);
        changes.push({ action: "add", fact, path: location.path, tier: location.tier });
        continue;
      }
      if (!only("id", "fact")) return invalid();
      const source = rows.get(item.id);
      if (!source) return invalid();
      replace(source, fact);
    } else if (item.action === "merge") {
      if (!only("id", "into")) return invalid();
      const source = rows.get(item.id),
        into = rows.get(item.into);
      if (
        !source ||
        !into ||
        source.peer ||
        into.peer ||
        source.path !== into.path ||
        source.tier !== into.tier ||
        source.id === into.id ||
        sources.has(key(source))
      )
        return invalid();
      retire(source);
      target(into.fact, into.path, into.tier);
      if (!newer(source)) changes.push({ action: "merge", source, into });
    } else return invalid();
  }
  for (const key of sources) if (targets.has(key)) return invalid();
  for (const text of sourceTexts) if (targetTexts.has(text)) return invalid();
  return changes;
}

export function reviewRecords(facts: readonly ReviewFact[]) {
  return JSON.stringify(
    facts.map(({ id, path, fact, tier, createdAt, peer }) => ({
      id,
      path: path || (tier === "profile" ? "/bot/profile" : "/bot/journal"),
      ...(createdAt ? { learned: createdAt.toISOString().slice(0, 10) } : {}),
      ...(peer ? { peer: true } : {}),
      fact,
    }))
  );
}
