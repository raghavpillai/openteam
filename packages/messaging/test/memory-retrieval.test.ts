import { expect, test } from "bun:test";
import { canonicalMemoryPath } from "@openteam/contracts";
import { type RecallCandidate, recallMemoryResult } from "../src/recall-memory";

const path = "/bot/workstream/bench";

function row(id: string, day: number, content: string): RecallCandidate {
  return {
    id,
    content,
    path,
    tier: "log",
    scope: "agent",
    createdAt: new Date(Date.UTC(2026, 0, day)),
  };
}

function cursorFor(text: string) {
  const cursor = text.match(/Next cursor: (\S+)/)?.[1];
  if (!cursor) throw new Error("Expected another page");
  return cursor;
}

test("an insertion can move an unseen hit ahead of the ranked cursor", () => {
  const a = row("A", 2, "alpha"),
    b = row("B", 1, "beta"),
    c = row("C", 3, "alpha");
  const request = { query: "alpha beta", path, limit: 1 };
  const first = recallMemoryResult(request, [a, b]);
  expect(first).toContain("[id: A;");
  const cursor = cursorFor(first);
  const follow = { ...request, cursor, limit: 3 };
  expect(recallMemoryResult(follow, [b, a])).toContain("[id: B;");
  expect(recallMemoryResult(follow, [b, a, { ...c, path: "/bot/workstream/other" }])).toContain(
    "[id: B;"
  );
  expect(recallMemoryResult(request, [a, b, c])).toContain("[id: B;");
  expect(() => recallMemoryResult(follow, [a, b, c])).toThrow("stale");
});

test("list and open accept new leading rows and report an exhausted cursor after deletion", () => {
  const a = row("A", 2, "alpha"),
    b = row("B", 1, "beta"),
    c = row("C", 3, "alpha");
  for (const action of ["open", "list"]) {
    const request = { action, path, limit: 1 };
    const cursor = cursorFor(recallMemoryResult(request, [a, b]));
    expect(recallMemoryResult({ ...request, cursor }, [a, b, c])).toContain(" beta");
    expect(recallMemoryResult({ ...request, cursor }, [a, c])).toContain("No more facts");
    expect(() => recallMemoryResult({ ...request, cursor }, [b, c])).toThrow("stale");
  }
});

test("path folding preserves kana voicing, Indic vowel marks and equivalent Unicode spellings", () => {
  const person = (name: string) => canonicalMemoryPath(`/bot/person/${name}`);
  for (const name of ["パン", "バン", "ハン", "अनिल", "अनल", "서울"]) {
    expect(person(name)).toBe(`/bot/person/${name}`);
    expect(person(name.normalize("NFD"))).toBe(person(name));
  }
  expect(person("Cafe\u0301")).toBe(person("Cafe"));
  expect(() => person("\u0301")).toThrow();
  const rows = ["スズキ", "ススキ", "अनिल", "अनल"].map((name, i) => ({
    ...row(String(i), i + 1, "Record."),
    path: person(name),
  }));
  for (const fact of rows) {
    const query = `${fact.path.split("/").pop()?.normalize("NFD")} zxvv`;
    const result = recallMemoryResult({ query }, rows);
    expect(result).toContain("Top 1 match ");
    expect(result).toContain(`[id: ${fact.id};`);
  }
});

test("unspaced words match alongside an unrelated hit", () => {
  for (const [text, term] of [
    ["ฉันชอบกาแฟตอนเช้า", "กาแฟ"],
    ["ຂ້ອຍມັກກາເຟຕອນເຊົ້າ", "ກາເຟ"],
    ["ខ្ញុំចូលចិត្តកាហ្វេពេលព្រឹក", "កាហ្វេ"],
    ["မနက်တိုင်းကော်ဖီသောက်တယ်", "ကော်ဖီ"],
  ] as const) {
    const result = recallMemoryResult({ query: `${term} quartz` }, [
      row("target", 1, text),
      row("other", 2, "Quartz"),
    ]);
    expect(result).toContain(`${text} [id: target;`);
    expect(result).toContain("[id: other;");
  }
});

test("search distinguishes dotted i and character widths", () => {
  for (const [text, term] of [
    ["İstanbul", "istanbul"],
    ["island", "İSLAND"],
    ["Ｐａｒｉｓ", "paris"],
    ["ガイド", "ｶﾞｲﾄﾞ"],
    ["ｺｰﾋｰ", "コーヒー"],
  ] as const) {
    const result = recallMemoryResult({ query: `${term} quartz` }, [
      row("target", 1, text),
      row("other", 2, "Quartz"),
    ]);
    expect(result).not.toContain("[id: target;");
    expect(recallMemoryResult({ query: text }, [row("target", 1, text)])).toContain("[id: target;");
    expect(result).toContain("[id: other;");
  }
});

test("literal fallback respects width, dotted i, accents and voicing", () => {
  const rows = [row("a", 1, "Ａ５＠İstanbul"), row("b", 2, "Café バン")];
  for (const query of ["５＠", "＠İ", "＠i\u0307"]) {
    expect(recallMemoryResult({ query }, rows)).toContain("[id: a;");
  }
  for (const query of ["cafe", "パン", "5@", "@i", "＠ｉ", "istan"])
    expect(recallMemoryResult({ query }, rows)).toStartWith("No facts");
});

test("a shared copy tied with the listing's newest timestamp cannot hide an unseen fact", () => {
  const shared = (
    id: string,
    day: number,
    content: string,
    sourceOrdinal = 1
  ): RecallCandidate => ({
    ...row(id, day, content),
    scope: "user",
    path: "/me/profile",
    tier: "profile",
    sourceOrdinal,
  });
  const rows = [shared("a", 3, "A."), shared("b", 2, "B."), shared("c", 1, "C.")];
  for (const action of ["open", "list"]) {
    const request = { action, path: "/me/profile", limit: 2 };
    const cursor = cursorFor(recallMemoryResult(request, rows));
    const moved = [shared("copy", 3, "C.", 2), ...rows];
    expect(() => recallMemoryResult({ ...request, cursor }, moved)).toThrow("Restart the listing");
  }
});
