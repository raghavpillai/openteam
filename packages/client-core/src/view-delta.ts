const MAX_CHARACTERS = 2 * 1024 * 1024;
const MAX_VIEWS = 24;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface CachedView {
  tag: string;
  json: string;
}

export function decodeView(
  body: unknown,
  base?: CachedView
): { tag: string; value: Record<string, unknown> } | undefined {
  if (!record(body) || !record(body._openteamView) || !record(body.value)) return undefined;
  const { tag, base: baseTag, arrays } = body._openteamView;
  if (typeof tag !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(tag)) return undefined;
  const value = body.value;
  if (baseTag === undefined) return { tag, value };
  if (!base || baseTag !== base.tag || !Array.isArray(arrays)) return undefined;
  const previous = JSON.parse(base.json) as Record<string, unknown>;
  for (const field of arrays) {
    if (
      typeof field !== "string" ||
      !Object.hasOwn(value, field) ||
      !Object.hasOwn(previous, field)
    )
      return undefined;
    const old = previous[field];
    const encoded = value[field];
    if (!Array.isArray(old)) return undefined;
    if (encoded === null) {
      value[field] = old;
    } else {
      if (!Array.isArray(encoded)) return undefined;
      const rows = [];
      for (const item of encoded) {
        if (record(item)) rows.push(item);
        else if (
          typeof item === "number" &&
          Number.isInteger(item) &&
          item >= 0 &&
          item < old.length
        )
          rows.push(old[item]);
        else return undefined;
      }
      value[field] = rows;
    }
  }
  return { tag, value };
}

export class ViewCache {
  private readonly views = new Map<string, CachedView>();
  private characters = 0;

  get(key: string): CachedView | undefined {
    const cached = this.views.get(key);
    if (cached) {
      this.views.delete(key);
      this.views.set(key, cached);
    }
    return cached;
  }

  set(key: string, view: CachedView) {
    this.remove(key);
    if (view.json.length > MAX_CHARACTERS) return;
    this.views.set(key, view);
    this.characters += view.json.length;
    while (this.views.size > MAX_VIEWS || this.characters > MAX_CHARACTERS) {
      this.remove(this.views.keys().next().value!);
    }
  }

  clear() {
    this.views.clear();
    this.characters = 0;
  }

  private remove(key: string) {
    const previous = this.views.get(key);
    if (previous) this.characters -= previous.json.length;
    this.views.delete(key);
  }
}
