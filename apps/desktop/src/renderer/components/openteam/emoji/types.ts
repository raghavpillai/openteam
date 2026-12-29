export type EmojiRuntimeSource = {
  emoticon?: string | string[];
  group?: number;
  label: string;
  order?: number;
  tags?: string[];
  unicode: string;
};

export type PackedEmojiEntry = [glyph: string, label: string, group: number, search?: string];
