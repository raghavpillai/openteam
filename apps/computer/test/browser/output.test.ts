import { expect, test } from "bun:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveLargeBrowserOutput } from "../../src/browser/output";
import { BrowserUseSession } from "../../src/browser/use";
import { tempDirs } from "../temp";
const tempDir = tempDirs();
async function directory() { const p = await tempDir("browser-output-"); return p; }
test("full Unicode results remain retrievable, small observations and images remain inline", async () => {
  const dir = await directory();
  const text = "prefix\n" + "🧭 café <track-list>\n".repeat(8000) + "TAIL-EVIDENCE";
  const image = { type: "image" as const, data: "fixture", mimeType: "image/png" };
  const result = await saveLargeBrowserOutput({ content: [{ type: "text", text }, image, { type: "text", text: "small" }], details: { viewId: "view-2" } }, dir);
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  expect(await readFile(join(dir, files[0]!), "utf8")).toBe(text);
  expect(JSON.stringify(result.content)).not.toContain("TAIL-EVIDENCE");
  expect(JSON.stringify(result.content)).not.toContain("�");
  expect(result.content[1]).toEqual(image);
  expect(result.content[2]).toEqual({ type: "text", text: "small" });
  expect(result.details.viewId).toBe("view-2");
});
test("storage failure preserves completed action result; concurrent outputs do not overwrite", async () => {
  const dir = await directory();
  const result = { content: [{ type: "text" as const, text: "x".repeat(110000) }], details: {} };
  const blocked = join(dir, "not-directory"); await writeFile(blocked, "existing");
  expect(await saveLargeBrowserOutput(result, blocked)).toEqual(result);
  await Promise.all(Array.from({ length: 4 }, () => saveLargeBrowserOutput(result, dir)));
  expect((await readdir(dir)).filter(x => x.endsWith(".txt"))).toHaveLength(4);
});
test("browser execution redacts before persisting complete large results", async () => {
  const dir = await directory();
  const session = new (BrowserUseSession as any)({}, { on() {} }, dir);
  session.registerPrivateValues(["fixture-private-value"]);
  session.executeWithDialogs = async () => ({ content: [{ type: "text", text: "fixture-private-value\n" + "observation\n".repeat(12000) + "fixture-private-value" }], details: {} });
  const result = await session.execute("browser_snapshot", {});
  expect(JSON.stringify(result)).not.toContain("fixture-private-value");
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  const saved = await readFile(join(dir, files[0]!), "utf8");
  expect(saved).not.toContain("fixture-private-value");
  expect(saved).toContain("observation");
});
test("redaction keeps a result's data intact when a protected value is all digits", async () => {
  const session = new (BrowserUseSession as any)({}, { on() {} }, await directory());
  session.registerPrivateValues(["12"]);
  session.executeWithDialogs = async () => ({ content: [{ type: "text", text: "Row 12 of 120" }], details: { width: 1280, row: "12", exact: 12, nested: [{ bytes: 512 }] } });
  const result = await session.execute("browser_snapshot", {});
  expect(result.content).toEqual([{ type: "text", text: "Row [REDACTED] of [REDACTED]0" }]);
  expect(result.details).toEqual({ width: 1280, row: "[REDACTED]", exact: "[REDACTED]", nested: [{ bytes: 512 }] });
});
test("redaction covers a protected value's URL-encoded and base64 forms, and failures", async () => {
  const session = new (BrowserUseSession as any)({}, { on() {} }, await directory());
  const value = "pass word/1+2";
  session.registerPrivateValues([value, "ab"]);
  const forms = [value, encodeURIComponent(value), "pass+word%2F1%2B2", Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")];
  session.executeWithDialogs = async () => ({ content: [{ type: "text", text: forms.join(" | ") }], details: { url: `https://example.com/?q=${forms[1]}` } });
  const result = await session.execute("browser_snapshot", {});
  expect(result.content).toEqual([{ type: "text", text: forms.map(() => "[REDACTED]").join(" | ") }]);
  expect(result.details).toEqual({ url: "https://example.com/?q=[REDACTED]" });
  // A short value is redacted as it is; its encodings would match ordinary text.
  session.executeWithDialogs = async () => { throw new Error(`could not type ${value} (ab, ${Buffer.from("ab").toString("base64")})`); };
  await expect(session.execute("browser_type", {})).rejects.toThrow("could not type [REDACTED] ([REDACTED], YWI=)");
});
