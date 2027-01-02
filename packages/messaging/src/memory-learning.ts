import { normalizeMemoryContent } from "./memory-facts";
import { resolveTimeZone } from "./timestamps";

// Choosing which older facts a reviewer sees is a different job from ranking a
// search. Short and common words would crowd out the one distinctive name that
// makes an old fact relevant, so keep the longer-word rule here.
const COMMON_WORDS = new Set(
  "that this with from they them then than what when where which will would could should have been being about just like your does were also into over only some more most very much here there their these those because while after before user".split(
    " "
  )
);
export const learningTokens = (text: string) =>
  new Set(
    [...text.toLowerCase().matchAll(/[\p{L}\p{N}]{4,}/gu)]
      .map(([token]) => token)
      .filter((token) => !COMMON_WORDS.has(token))
  );

// An instruction about sharing work can itself be worth remembering. Leave
// ambiguous opt-outs ("don't share this", "never share my name") private.
const optedOut = /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:ever\s+)?(?:remember|memorize|save|store|record|retain|log)\b|(?:keep|leave)\s+(?:this|that|it)\s+(?:off the record|out of (?:your )?memory|private|between us)\b)/iu;
const noSharing = /\b(?:do\s+not|don['’]?t|never)\s+(?:ever\s+)?share\b/giu;
const sharingRule = /^\s+(?:(?:my|our|the|any|external|internal|private|confidential|client|customer|project|draft|financial)\s+){0,4}(?:files?|documents?|drafts?|estimates?|proposals?|reports?|quotes?|invoices?|emails|spreadsheets?|presentations?|links?|attachments?|results?|work)\b/iu;
function requestsPrivacy(text: string) {
  if (optedOut.test(text)) return true;
  for (const match of text.matchAll(noSharing)) {
    const rest = text.slice(match.index + match[0].length);
    if (!sharingRule.test(rest)) return true;
  }
  return false;
}
const forgetRequest = /(?:^|[.!?]\s+)(?:please[ ,]+)?forget\s+(?:this|that|my|what I)\b/iu;
const secretAssignment = /\b(?:password|passcode|api[ _-]?key|access[ _-]?token|private[ _-]?key|recovery[ _-]?phrase|card number|security code|cvv|cvc)\s*(?::|=|\bis\b)\s*\S|-----BEGIN (?:\w+ )?PRIVATE KEY-----/iu;
const emailAddress = /[\p{L}\d.!#$%&'*+/=?^_`{|}~-]{1,64}@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/iu;
const streetAddress = /\b(?:p\.?\s*o\.?\s+box\s+\d+|\d{1,6}[a-z]?\s+(?:[\p{L}\d.'’]+\s+){1,6}(?:street|st|road|rd|avenue|ave|lane|ln|court|ct|drive|dr|boulevard|blvd|plaza|place|pl|way|terrace|circle|highway|parkway|pkwy|square|sq))\b/iu;
const phoneLabel = /\b(?:phone|telephone|mobile|cell|fax|tel|call me|text me)(?:\s+(?:number|is|at|on))*(?:\s*[:=#-])?\s*$/iu;
const cardDetails = /\b(?:card|visa|mastercard|amex)\s+(?:ending (?:in )?|ends (?:in )?|last four (?:digits )?(?:are )?|expires? )\d{2,4}\b/iu;

/** Check both sides of the exchange, tool writes and inferred plans. Keep
 * preferences like "call me in the afternoon" and ordinary dates usable. */
export function containsMemorySecret(text: string) {
  const value = text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/gu, "");
  if (secretAssignment.test(value) || cardDetails.test(value) || emailAddress.test(value) ||
      streetAddress.test(value.replace(/[-_]/g, " "))) return true;
  // Bounded separators also match common international phone and card formats.
  const undated = value.replace(/\b\d{4}-\d\d-\d\d(?=\s+\d\d?:)/gu, " ");
  for (const match of undated.matchAll(/(?<![\p{L}\d])\+?\(?\d(?:[ ().\t-]{0,4}\d){6,18}(?![\p{L}\d])/gu)) {
    const prefix = undated.slice(Math.max(0, match.index - 48), match.index);
    if (phoneLabel.test(prefix) || match[0].startsWith("+")) return true;
    const digits = match[0].replace(/\D/g, "");
    if (digits.length < 10) continue;
    if (/\b(?:order|invoice|tracking|ticket|receipt|reference)(?:\s+(?:number|id))?\s*[:#-]?\s*$/iu.test(prefix)) continue;
    return true;
  }
  return false;
}
export function excludeReviewEvidence(user: string, assistant: string): boolean {
  if (
    requestsPrivacy(user) ||
    forgetRequest.test(user.trim()) ||
    containsMemorySecret(user) ||
    containsMemorySecret(assistant)
  ) return true;
  // A standalone information request supplies no durable assertion. Keep
  // questions with context, such as “I moved to Lyon. Can you update this?”
  const question = user.trim();
  return /^(?:what|who|where|when|which|why|how)\b[^.?!\n]*\?$/iu.test(question) &&
    !/\b(?:I|my|our|we)\b/iu.test(question);
}

// Group learning has no profile destination. Never turn an introduction
// or a standalone identity disclosure into a standing rule for the bot.
export const isProfileIntroduction = (text: string) =>
  /^(?:hi[,! ]+|hello[,! ]+)?(?:my (?:full |preferred )?(?:name|pronouns|time ?zone|birthday|address|phone number) (?:is|are)|i (?:go by|live in|was born in))\s+[^.?!;\n]+[.!]?$/iu.test(text.trim());

// Small talk the per-turn learner never reviews.
const TRIVIAL_EXCHANGES = new Set(
  "hi|hey|hello|yo|sup|thanks|thank you|ty|thx|ok|okay|k|kk|cool|nice|great|awesome|perfect|yes|yep|yeah|no|nope|sure|got it|gotcha|lol|haha|np|done|good|bye".split(
    "|"
  )
);

const memoryKey = (content: string): string => normalizeMemoryContent(content).toLowerCase();

export const isMemorableExchange = (userMessage: string): boolean => {
  const user = userMessage.trim();
  if (!user) return false;
  if (user.length > 40 || user.includes("?")) return true;
  const normalized = user
    .toLowerCase()
    .replace(/[\s!.…,~)\]]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return !TRIVIAL_EXCHANGES.has(normalized);
};

interface ExtractionFact {
  content: string;
  tier: string;
  createdAt: Date;
  importance: number;
}

/** Profile first, then recent salient history, then up to ten relevant older facts. Facts arrive oldest first. */
export const gatherExtractionMemories = (
  facts: readonly ExtractionFact[],
  exchange: string
): string[] => {
  const indexed = facts.map((fact, order) => ({ fact, order }));
  type IndexedFact = (typeof indexed)[number];
  const byRecency = (left: IndexedFact, right: IndexedFact): number =>
    right.fact.createdAt.getTime() - left.fact.createdAt.getTime() || right.order - left.order;
  const rank = ({ fact }: IndexedFact): number =>
    Math.log2(fact.importance) + fact.createdAt.getTime() / (30 * 86_400_000);
  const profile = indexed.filter(({ fact }) => fact.tier === "profile").sort(byRecency);
  const logs = indexed.filter(({ fact }) => fact.tier !== "profile").sort(byRecency);
  const recent = [...logs].sort(
    (left, right) => rank(right) - rank(left) || byRecency(left, right)
  );
  const inPrompt = [...profile.slice(0, 100), ...recent.slice(0, 30)];
  const seen = new Set(inPrompt.map(({ fact }) => memoryKey(fact.content)));
  const queryTokens = learningTokens(exchange);
  const relevant = [...profile, ...logs]
    .slice(0, 500)
    .filter(({ fact }) => !seen.has(memoryKey(fact.content)))
    .map(({ fact }) => ({
      fact,
      overlap: [...learningTokens(fact.content)].filter((token) => queryTokens.has(token)).length,
    }))
    .filter(({ overlap }) => overlap > 0)
    .sort(
      (left, right) =>
        right.overlap - left.overlap ||
        right.fact.createdAt.getTime() - left.fact.createdAt.getTime()
    )
    .slice(0, 10);
  return [...inPrompt, ...relevant].map(({ fact }) => fact.content);
};

export interface MemoryExchange {
  user: string;
  agent: string;
}

/** An exchange held until its extraction finishes; one left over was interrupted. */
export interface HeldMemoryExchange extends MemoryExchange {
  id: string;
  occurredAt?: number;
  memoryRevision?: number;
  /** Persisted under the review lease so a replacement worker inherits the retry budget. */
  rejectedReplies?: number;
  providerFailures?: number;
  /** Written atomically with the plan. Recovery only needs to acknowledge this exchange. */
  applied?: true;
}

const MAX_HELD_EXCHANGE_SIDE_CHARS = 8_000;
const HELD_EXCHANGE_OMISSION = "\n[...middle omitted...]\n";

// A UTF-16 slice can leave a lone surrogate. PostgreSQL rejects it in JSONB,
// which would keep this bot's oldest review pending indefinitely.
export const reviewPrefix = (value: string, length: number) =>
  value.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");

const boundExchangeText = (value: string): string => {
  const text = value.trim();
  if (text.length <= MAX_HELD_EXCHANGE_SIDE_CHARS) return text;
  const half = Math.floor(MAX_HELD_EXCHANGE_SIDE_CHARS / 2);
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "");
  return reviewPrefix(text, half) + HELD_EXCHANGE_OMISSION + tail;
};

const reviewState = ({ rejectedReplies, providerFailures, applied }: Partial<HeldMemoryExchange>) => ({
  ...(applied === true ? { applied: true as const } : {}),
  ...(rejectedReplies && Number.isSafeInteger(rejectedReplies) && rejectedReplies > 0
    ? { rejectedReplies }
    : {}),
  ...(providerFailures && Number.isSafeInteger(providerFailures) && providerFailures > 0
    ? { providerFailures }
    : {}),
});

export const holdMemoryExchange = (exchange: HeldMemoryExchange): HeldMemoryExchange => ({
  id: exchange.id,
  ...reviewState(exchange),
  user: boundExchangeText(exchange.user),
  agent: boundExchangeText(exchange.agent),
  ...(exchange.occurredAt !== undefined ? { occurredAt: exchange.occurredAt } : {}),
  ...(exchange.memoryRevision !== undefined ? { memoryRevision: exchange.memoryRevision } : {}),
});

export const parseHeldMemoryExchanges = (value: unknown): HeldMemoryExchange[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const held = entry as Partial<HeldMemoryExchange> | null;
        return held && typeof held.id === "string" && typeof held.user === "string" && typeof held.agent === "string"
          ? [{ id: held.id, user: held.user, agent: held.agent, ...reviewState(held),
            ...(typeof held.occurredAt === "number" && Number.isFinite(held.occurredAt) ? { occurredAt: held.occurredAt } : {}),
            ...(typeof held.memoryRevision === "number" && Number.isSafeInteger(held.memoryRevision) && held.memoryRevision >= 0 ? { memoryRevision: held.memoryRevision } : {}),
          }]
          : [];
      })
    : [];

/** "Monday Oct 5, 2026 (Europe/Paris)": the turn's date in the user's configured zone. */
export const renderTurnMemoryDate = (at: Date, timeZone: string): string => {
  const zone = resolveTimeZone(timeZone);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "short", day: "2-digit", year: "numeric" })
      .formatToParts(at)
      .map((part) => [part.type, part.value])
  );
  return `${parts.weekday} ${parts.month} ${Number.parseInt(parts.day ?? "", 10)}, ${parts.year} (${zone})`;
};

const exchangeLines = (user: string, agent: string) => [
  `User: ${user.trim() || "(no message)"}`,
  `Assistant: ${agent.trim() || "(no message)"}`,
];

export const buildExtractionUserPrompt = (
  user: string,
  assistant: string,
  existingMemories: readonly string[],
  earlierExchanges: readonly MemoryExchange[] = [],
  today?: string
): string =>
  [
    "Existing memory:",
    existingMemories.length
      ? existingMemories.map((memory) => `- ${memory}`).join("\n")
      : "(empty)",
    "",
    ...(today === undefined ? [] : [`Today's date: ${today}`, ""]),
    ...earlierExchanges.flatMap((exchange) => [
      "Earlier exchange (not yet reviewed):",
      ...exchangeLines(exchange.user, exchange.agent),
      "",
    ]),
    "Latest exchange:",
    ...exchangeLines(user, assistant),
  ].join("\n");
