/**
 * Chat history search for a Live call. The instructions carry only the recent chat; when the caller asks about
 * something older (a code from last week, what was said on an earlier call), the session searches this bot's chat
 * and gives the voice the matches, instead of a lookup by the agent that takes several seconds. Built on the existing
 * message search and message context endpoints, so the desktop call and the eval driver search the same way.
 */
import { isLiveNotes, type LiveChatMessage, liveHistoryEntry } from "./messages";

export type LiveSearchHit = {
  channelId: string | null;
  messageId: string | null;
  createdAt: string;
  /** The start of the message (the search index truncates it). */
  title: string;
};

export type LiveSearchDeps = {
  /** Message search across the user's chats (`GET /search?category=messages`). */
  search(query: string): Promise<LiveSearchHit[]>;
  /** The whole message, for a snippet around the match (`GET /channel-messages/:id/context`). */
  message(messageId: string): Promise<LiveChatMessage | null>;
  /** This chat's latest few hundred messages (`GET /channels/:id/history`), oldest first, searched locally. */
  recent?(): Promise<LiveChatMessage[]>;
};

export type LiveSearchOptions = {
  /** Only this chat (the bot's direct chat) is searched; other bots' chats stay private to them. */
  channelId: string;
  botName: string;
  deps: LiveSearchDeps;
  timeZone?: string;
  max?: number;
};

const STOP = new Set(
  "a an and are as at be but by can could did do does for from had has have i in is it its me my of on or our so that the their them then there they this to was we were what when where which who why will with would you your about again ago any back before call chat day earlier gave give given last mentioned month please remember remind said say sent tell time today told week yesterday".split(
    " "
  )
);

/** The words worth matching: the full-text index ANDs every term, so filler words would hide real hits. */
export function searchTerms(query: string): string[] {
  const words = query
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((w) => w.length > 1 && !STOP.has(w));
  return [...new Set(words ?? [])].slice(0, 6);
}

/** A window of the message around the first matched term, cut at word boundaries. */
export function snippet(text: string, terms: string[], radius = 220): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= radius * 2) return flat;
  const lower = flat.toLowerCase();
  const at = terms
    .map((t) => lower.indexOf(t))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  if (at === undefined) return `${flat.slice(0, radius * 2).replace(/\s\S*$/, "")}…`;
  let start = Math.max(0, at - radius);
  let end = Math.min(flat.length, at + radius);
  if (start > 0) start = flat.indexOf(" ", start) + 1 || start;
  if (end < flat.length) end = flat.lastIndexOf(" ", end) > at ? flat.lastIndexOf(" ", end) : end;
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

type Candidate = { id: string; createdAt: string; score: number; notes: boolean; message?: LiveChatMessage; title: string };

const matchCount = (text: string, terms: string[]) => {
  const lower = text.toLowerCase();
  return terms.filter((t) => lower.includes(t)).length;
};

export type LiveSearchResult = {
  /** How many messages matched (0 when nothing did, or there was nothing to search for). */
  found: number;
  /** The matches as the voice reads them: dated snippets with authors, newest first. */
  text: string;
};

/** Search the bot's chat for what the caller asked about. Never throws. */
export async function searchChat(query: string, options: LiveSearchOptions): Promise<LiveSearchResult> {
  const { channelId, botName, deps, max = 4 } = options;
  const terms = searchTerms(query);
  if (!terms.length) return { found: 0, text: "" };
  const inChat = (hits: LiveSearchHit[]) =>
    hits.filter((h) => h.channelId === channelId && h.messageId);
  const candidates = new Map<string, Candidate>();
  const add = (c: Candidate) => {
    const known = candidates.get(c.id);
    if (!known || c.score > known.score) candidates.set(c.id, { ...known, ...c, message: c.message ?? known?.message });
  };
  // This chat's latest messages, matched here, so other chats' hits can't crowd them out of the server's results; and
  // the server's full-text search for anything older, with every word.
  const [recent, all] = await Promise.all([
    deps.recent ? deps.recent().catch(() => []) : Promise.resolve([]),
    deps.search(terms.join(" ")).then(inChat, () => [] as LiveSearchHit[]),
  ]);
  for (const m of recent) {
    if (!m.id || !m.createdAt) continue;
    const score = matchCount(m.content, terms);
    if (score) add({ id: m.id, createdAt: m.createdAt, score, notes: isLiveNotes(m.content), message: m, title: m.content });
  }
  for (const hit of all)
    add({ id: hit.messageId!, createdAt: hit.createdAt, score: terms.length, notes: isLiveNotes(hit.title), title: hit.title });
  // Nothing has every word: each word on its own, ranked by how many it matches.
  if (![...candidates.values()].some((c) => c.score === terms.length) && terms.length > 1) {
    const perTerm = await Promise.all(
      terms.map((t) => deps.search(t).then(inChat, () => [] as LiveSearchHit[]))
    );
    const counts = new Map<string, { hit: LiveSearchHit; score: number }>();
    for (const list of perTerm)
      for (const hit of list) {
        const entry = counts.get(hit.messageId!) ?? { hit, score: 0 };
        entry.score++;
        counts.set(hit.messageId!, entry);
      }
    for (const { hit, score } of counts.values())
      add({ id: hit.messageId!, createdAt: hit.createdAt, score, notes: isLiveNotes(hit.title), title: hit.title });
  }
  if (!candidates.size) return { found: 0, text: "" };
  // Best match first; what was typed or posted before call notes that merely repeat it; then the newest.
  const top = [...candidates.values()]
    .sort(
      (a, b) =>
        b.score - a.score || Number(a.notes) - Number(b.notes) || b.createdAt.localeCompare(a.createdAt)
    )
    .slice(0, max)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const messages = await Promise.all(
    top.map((c) => c.message ?? deps.message(c.id).catch(() => null))
  );
  const lines = top.map((c, i) => {
    const m = messages[i];
    const entry = m ? liveHistoryEntry(m, botName) : { author: "?", text: c.title };
    const when = new Date(c.createdAt).toLocaleString("en-US", {
      timeZone: options.timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    return `- ${when}, ${entry.author}: ${snippet(entry.text || c.title, terms)}`;
  });
  return { found: candidates.size, text: lines.join("\n") };
}
