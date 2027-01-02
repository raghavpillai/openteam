/** Owner-facing bot memory. Shared user shards have separate ownership. */
export interface BotMemoryEntry {
  id: string;
  content: string;
  createdAt: number;
  kind: "profile" | "log";
  path?: string;
  origin?: string;
}

export interface BotMemoryList {
  botId: string;
  memories: BotMemoryEntry[];
  total: number;
  limit: number;
}

export const BOT_MEMORY_LIST_LIMIT = 1_000;
/** Maximum length of one saved fact, including a fact supplied by a template. */
export const MAX_MEMORY_CONTENT = 500;

export const MEMORY_TYPES = ["behavior", "user_profile", "workstream", "world"] as const;
export type MemoryKind = (typeof MEMORY_TYPES)[number];

/** Decide before validation. An unrecognized destination cannot safely be assumed private. */
export function suppressesMemoryLearning(args: unknown): boolean {
  const attempt = args as { action?: unknown; type?: unknown } | null;
  return attempt?.action === "forget" || attempt?.type === "user_profile" ||
    !MEMORY_TYPES.some(type => type === attempt?.type);
}

export function canonicalMemoryPath(raw: string): string {
  // Check the length before any pattern runs over the text.
  if (raw.length > 1024) throw new Error("Supply an absolute memory path under /bot or /me");
  // A name such as "Café / Étude 42" is one name, not two folders.
  const spaced = raw.trim().replace(/[ \t]+\/[ \t]+/g, "-");
  if (spaced === "/") return spaced;
  // A folder may be written with a closing slash.
  const value = spaced.endsWith("/") ? spaced.slice(0, -1) : spaced;
  if (!value.startsWith("/") || value.length > 256 || /[\\\p{Cc}]/u.test(value))
    throw new Error("Supply an absolute memory path under /bot or /me");
  const parts = value
    .slice(1)
    .split("/")
    .map((part) => {
      if (!part.trim() || part === "." || part === "..")
        throw new Error("Invalid memory path component");
      // Fold Latin accents (Café → cafe) without erasing letters in other
      // scripts. For example, パ and バ decompose to ハ plus different marks.
      const slug = part
        .normalize("NFKD")
        .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
        .normalize("NFC")
        .toLowerCase()
        // Some capitals have no composed form and their lowercase does (Greek
        // Ϋ́ → ΰ). Compose again, or a second pass would change the name.
        .normalize("NFC")
        .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)
        ?.join("-");
      if (!slug || slug.length > 100) throw new Error("Invalid memory name");
      return slug;
    });
  if (!["bot", "me"].includes(parts[0] ?? "") || parts.length > 3)
    throw new Error("Invalid memory path");
  return `/${parts.join("/")}`;
}

export function memoryLocation(type: MemoryKind, requested?: string) {
  if (!MEMORY_TYPES.includes(type)) throw new Error("Unknown memory type");
  const scope = type === "user_profile" ? ("user" as const) : ("agent" as const);
  const tier = type === "behavior" || type === "user_profile" ? ("profile" as const) : ("log" as const);
  const fixed = type === "behavior" ? "/bot/rules" : type === "user_profile" ? "/me/profile" : "";
  const path = requested === undefined ? fixed : canonicalMemoryPath(requested);
  if (
    type === "workstream"
      ? !/^\/bot\/workstream\/[^/]+$/.test(path)
      : type === "world"
        ? !/^\/bot\/(person|organization|place)\/[^/]+$/.test(path)
        : path !== fixed
  )
    throw new Error(
      fixed
        ? `Invalid path for ${type}. It is always ${fixed}; leave the path out.`
        : type === "workstream"
          ? `Invalid path for ${type}. Use /bot/workstream/<name>.`
          : `Invalid path for ${type}. Use /bot/person/<name>, /bot/organization/<name> or /bot/place/<name>.`
    );
  return { scope, tier, path };
}

/** Search is case-insensitive. Keep accents, dotted i and character width distinct. */
export function normalizeMemorySearchText(text: string): string {
  return text.toLowerCase().normalize("NFC");
}
