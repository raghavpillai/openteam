import type {
  EmojiRuntimeSource,
  PackedEmojiEntry,
} from "../src/renderer/components/openteam/emoji/types";

export type { EmojiRuntimeSource } from "../src/renderer/components/openteam/emoji/types";

/** Omit exact repeated search words. Keep case here so the output preserves
 * runtime normalization even when the user's locale differs from the builder's. */
export function emojiPickerRuntimeEntries(source: readonly EmojiRuntimeSource[]) {
  const normalize = (value: string) =>
    value.trim().replaceAll(/[_-]+/g, " ").replaceAll(/\s+/g, " ");
  const groups = new Set([0, 1, 3, 4, 5, 6, 7, 8, 9]);
  return source
    .filter(
      (entry): entry is EmojiRuntimeSource & { group: number } =>
        entry.group !== undefined && groups.has(entry.group)
    )
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
    .map(({ unicode, label, group, tags, emoticon }) => {
      const emoticons = Array.isArray(emoticon) ? emoticon : emoticon ? [emoticon] : [];
      const words = new Set(normalize([unicode, label, ...emoticons].join(" ")).split(" "));
      const remaining = tags?.filter((tag) => {
        const word = normalize(tag);
        if (words.has(word)) return false;
        words.add(word);
        return true;
      });
      return { unicode, label, group, tags: remaining?.length ? remaining : undefined, emoticon };
    });
}

/** Store ordered entries without paying for the same JSON keys on every emoji. */
export function packEmojiRuntimeEntries(source: readonly EmojiRuntimeSource[]): PackedEmojiEntry[] {
  return emojiPickerRuntimeEntries(source).map(({ unicode, label, group, tags, emoticon }) => {
    const search = [...(tags ?? []), ...(Array.isArray(emoticon) ? emoticon : [emoticon])]
      .filter(Boolean)
      .join(" ");
    return search ? [unicode, label, group, search] : [unicode, label, group];
  });
}
