// Experimental retrieval model only. All inputs are prefiltered to the permitted scope.
// Other weight functions may produce the same order. The stopword list is incomplete.
// Exclusions observed by appending a nonce to suppress literal substring fallback.
const excluded = new Set(
  (
    "the will be here with you this is your for me they have that and are in it about from " +
    "what when where how why who which should would could can may user before after my our " +
    "we ok no up on to of or if do their he she him her his them as by at so over because"
  ).split(" ")
);

// East Asian runs use overlapping character pairs. Split runs at script-family
// boundaries so that the adjacent Latin word in 東京blue is still searchable.
const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
export function tokens(value: string) {
  const result = new Set<string>();
  const remaining = value.toLowerCase().replace(eastAsian, (run) => {
    const chars = Array.from(run);
    for (let i = 1; i < chars.length; i++) result.add(chars.slice(i - 1, i + 1).join(""));
    return " ";
  });
  for (const word of remaining.match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
    if (!excluded.has(word)) result.add(word);
  }
  return result;
}

export function predict(query: string, path: string, facts: Record<string, string>) {
  return rank(query, fileRows(path, facts)).join("");
}

export function fileRows(path: string, facts: Record<string, string>) {
  return Object.entries(facts).map(([id, content]) => ({ id, content, path }));
}

// Each row retains its own path, even for a search over a parent folder.
export function rank(query: string, input: ReturnType<typeof fileRows>) {
  const terms = tokens(query);
  const rows = input.map(({ id, path, content }, index) => {
    const text = `${content} ${path}`.toLowerCase();
    return { id, index, text, keys: tokens(text) };
  });
  if (!rows.length) return [];
  const frequency = new Map<string, number>();
  for (const row of rows) {
    for (const word of row.keys) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const avg = rows.reduce((sum, row) => sum + row.keys.size, 0) / rows.length;
  const scored = rows.map((row) => {
    let score = 0;
    for (const term of terms) {
      if (!row.keys.has(term)) continue;
      const df = frequency.get(term) ?? 0;
      score += Math.log((rows.length + 1) / (df + 0.5));
    }
    // BM25 with binary term frequency, k1 = 1.2 and b = 0.75.
    score *= 2.2 / (1 + 1.2 * (0.25 + (0.75 * row.keys.size) / (avg || 1)));
    return { ...row, score };
  });
  const overlap = scored.some((row) => row.score > 0);
  return scored
    .filter((row) => (overlap ? row.score > 0 : row.text.includes(query.toLowerCase())))
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .map((row) => row.id);
}

export function paginate(
  mode: "list" | "open" | "search",
  limit: number,
  path: string,
  facts: Record<string, string>,
  query = ""
) {
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error("A positive integer page size is required");
  const ids = mode === "search" ? [...predict(query, path, facts)] : Object.keys(facts).reverse();
  const pages: string[] = [];
  for (let i = 0; i < ids.length; i += limit) {
    const page = ids.slice(i, i + limit);
    pages.push((mode === "open" ? page.reverse() : page).join(""));
  }
  return pages;
}
