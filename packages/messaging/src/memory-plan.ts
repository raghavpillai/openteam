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
};
type Change =
  | { action: "add"; path: string; tier: "profile" | "log"; fact: string }
  | { action: "replace"; source: ReviewFact; fact: string }
  | { action: "merge"; source: ReviewFact; into: ReviewFact };

const invalid = (): never => {
  throw new MemoryPlanRejected();
};

// Validate the entire plan against exactly the rows supplied to the model.
// No free-form delete, scope, bot id or destination file for a correction.
// `asOf` is the time of the newest exchange reviewed: a record learned after it
// is newer than the evidence, so the review may read it but never rewrite it.
export function parseMemoryPlan(
  raw: string,
  shown: readonly ReviewFact[],
  { asOf, allowUserProfile = false }: { asOf?: Date; allowUserProfile?: boolean } = {}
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
      .filter((row) => allowUserProfile || row.path !== "/me/profile")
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
          (item.path !== undefined && typeof item.path !== "string")
        )
          return invalid();
        let location: ReturnType<typeof memoryLocation>;
        try {
          location = memoryLocation(item.type, item.path);
        } catch {
          return invalid();
        }
        target(fact, location.path, location.tier);
        changes.push({ action: "add", fact, path: location.path, tier: location.tier });
        continue;
      }
      if (!only("id", "fact")) return invalid();
      const source = rows.get(item.id);
      if (!source || sources.has(key(source))) return invalid();
      if (key(source) === memoryFileId(fact, source.path)) continue;
      retire(source);
      target(fact, source.path, source.tier);
      if (!newer(source)) changes.push({ action: "replace", source, fact });
    } else if (item.action === "merge") {
      if (!only("id", "into")) return invalid();
      const source = rows.get(item.id),
        into = rows.get(item.into);
      if (
        !source ||
        !into ||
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
    facts.map(({ id, path, fact, tier, createdAt }) => ({
      id,
      path: path || (tier === "profile" ? "/bot/profile" : "/bot/journal"),
      ...(createdAt ? { learned: createdAt.toISOString().slice(0, 10) } : {}),
      fact,
    }))
  );
}
