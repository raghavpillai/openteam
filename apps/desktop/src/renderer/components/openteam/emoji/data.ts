import emojiData from "emojibase-data/en/compact.json";
import type { EmojiRuntimeSource, PackedEmojiEntry } from "./types";

const EMOJI_GROUP_SPECS = [
  { id: 0, label: "Smileys & emotion" },
  { id: 1, label: "People & body" },
  { id: 3, label: "Animals & nature" },
  { id: 4, label: "Food & drink" },
  { id: 5, label: "Travel & places" },
  { id: 6, label: "Activities" },
  { id: 7, label: "Objects" },
  { id: 8, label: "Symbols" },
  { id: 9, label: "Flags" },
] as const;

// Vite packs the corpus. Direct imports from tests or an optimized dev dependency
// can still receive the original package records.
const EMOJI_ENTRIES = (emojiData as readonly (EmojiRuntimeSource | PackedEmojiEntry)[])
  .map((entry) => {
    if (Array.isArray(entry)) {
      const [unicode, label, group, search] = entry;
      return { unicode, label, group, search, order: 0 };
    }
    const { unicode, label, group, order, tags, emoticon } = entry;
    const search = [...(tags ?? []), ...(Array.isArray(emoticon) ? emoticon : [emoticon])]
      .filter(Boolean)
      .join(" ");
    return { unicode, label, group, search, order: order ?? 0 };
  })
  .filter(({ group }) => EMOJI_GROUP_SPECS.some(({ id }) => id === group))
  .sort((left, right) => left.order - right.order);

const EMOJI_ENTRY_BY_GLYPH = new Map(EMOJI_ENTRIES.map((entry) => [entry.unicode, entry]));

export const EMOJI_GROUPS = EMOJI_GROUP_SPECS.map(({ id, label }) => ({
  label,
  emojis: EMOJI_ENTRIES.filter((entry) => entry.group === id).map((entry) => entry.unicode),
}));

const ALL_EMOJIS = EMOJI_ENTRIES.map((entry) => entry.unicode);

const normalizeEmojiQuery = (value: string) =>
  value.trim().toLocaleLowerCase().replaceAll(/[_-]+/g, " ").replaceAll(/\s+/g, " ");

export const searchEmojis = (query: string): string[] => {
  const normalizedQuery = normalizeEmojiQuery(query);
  if (!normalizedQuery) return [...ALL_EMOJIS];
  const queryTokens = normalizedQuery.split(" ");

  return EMOJI_ENTRIES.map((entry, index) => {
    const terms = normalizeEmojiQuery([entry.unicode, entry.label, entry.search].join(" "));
    const termTokens = terms.split(" ");
    if (!queryTokens.every((token) => terms.includes(token))) return null;

    const score =
      entry.unicode === normalizedQuery
        ? 0
        : termTokens.includes(normalizedQuery)
          ? 1
          : termTokens.some((term) => term.startsWith(normalizedQuery))
            ? 2
            : 3;
    return { emoji: entry.unicode, index, score };
  })
    .filter((result) => result !== null)
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .map(({ emoji }) => emoji);
};

export const emojiLabel = (emoji: string) => EMOJI_ENTRY_BY_GLYPH.get(emoji)?.label ?? emoji;
