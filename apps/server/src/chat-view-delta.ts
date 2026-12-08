import { createHash, randomBytes } from "node:crypto";
import { chatJson } from "./http";
import type { RouteContext } from "./routes/context";

const MAX_VIEWS = 256;
const MAX_ROWS = 32_768;
const MAX_ROWS_PER_VIEW = 4_096;
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const isRow = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

interface ViewFingerprint {
  key: string;
  rows: number;
  fields: Map<string, string[]>;
}
interface EncodedView {
  _openteamView: { tag: string; base?: string; arrays?: string[] };
  value: Record<string, unknown>;
}

/** Retain fingerprints, so history edits and reordered rows can be detected without retaining chat content. */
export class ChatViewDelta {
  private readonly salt = randomBytes(16).toString("hex");
  private readonly views = new Map<string, ViewFingerprint>();
  private rows = 0;

  encode<T extends object>(key: string, requestedBase: string, value: T): T | EncodedView {
    const entries = Object.entries(value);
    const arrays = entries.filter(([, rows]) => Array.isArray(rows) && rows.every(isRow)) as [
      string,
      object[],
    ][];
    const count = arrays.reduce((total, [, rows]) => total + rows.length, 0);
    if (!arrays.length || count > MAX_ROWS_PER_VIEW) return value;

    const fields = new Map(
      arrays.map(([field, rows]) => [field, rows.map((row) => digest(JSON.stringify(row)))])
    );
    const tag = digest(JSON.stringify([this.salt, key, [...fields]]));
    const previous = this.views.get(requestedBase);
    const encoded: Record<string, unknown> = Object.fromEntries(entries);
    const reused: string[] = [];
    if (previous?.key === key) {
      for (const [field, rows] of arrays) {
        const old = previous.fields.get(field);
        if (!old?.length || !rows.length) continue;
        const next = fields.get(field)!;
        if (old.length === next.length && old.every((hash, index) => hash === next[index])) {
          encoded[field] = null;
          reused.push(field);
          continue;
        }
        const indices = new Map(old.map((hash, index) => [hash, index] as const));
        const compact = next.map((hash, index) => indices.get(hash) ?? rows[index]);
        if (compact.some((row) => typeof row === "number")) {
          encoded[field] = compact;
          reused.push(field);
        }
      }
    }
    const existing = this.views.get(tag);
    if (existing) this.views.delete(tag);
    else this.rows += count;
    this.views.set(tag, existing ?? { key, rows: count, fields });
    while (this.views.size > MAX_VIEWS || this.rows > MAX_ROWS) {
      const oldest = this.views.keys().next().value!;
      this.rows -= this.views.get(oldest)!.rows;
      this.views.delete(oldest);
    }
    return {
      _openteamView: { tag, ...(reused.length ? { base: requestedBase, arrays: reused } : {}) },
      value: encoded,
    };
  }
}

const views = new ChatViewDelta();

export function chatViewJson(
  {
    request,
    path,
    authenticatedSessionId,
  }: Pick<RouteContext, "request" | "path" | "authenticatedSessionId">,
  value: object,
  headers?: Record<string, string>
) {
  const base = request.headers
    .get("accept")
    ?.match(/(?:^|;)\s*openteam-view=(1|[A-Za-z0-9_-]{43})(?:\s*;|\s*$)/)?.[1];
  const body = base
    ? views.encode(JSON.stringify([authenticatedSessionId, path]), base, value)
    : value;
  return chatJson(request, body, {
    ...headers,
    vary: "Accept, Accept-Encoding",
    ...("_openteamView" in body ? { "x-openteam-view": "1" } : {}),
  });
}
