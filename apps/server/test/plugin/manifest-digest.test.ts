import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { pluginCatalog, readPluginPackage } from "@openteam/plugins";
import { canonicalDigest, canonicalJson } from "../../src/services/plugin/values";

/** The digest package views and updates compared before it was streamed. */
const joined = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

describe("canonical digest", () => {
  test("equals the SHA-256 of the canonical JSON for every kind of value", () => {
    const large = (text: string) => text.repeat(Math.ceil((1.5 * 1024 * 1024) / text.length));
    const holes: unknown[] = new Array(3);
    holes[0] = 1;
    holes[2] = 3;
    const values: unknown[] = [
      null, undefined, true, 0, -0, 1.5, 1e21, Number.NaN, Number.POSITIVE_INFINITY, "", "plain",
      [], {}, [undefined, null, () => 1], holes, { b: 1, a: [2, { d: undefined, c: "x" }] },
      { "Z": 1, "a": 2, "_": 3, "é": 4, "10": 5, "9": 6, "": 7, "a\"b": 8, "line\nbreak": 9 },
      new Date(0), { nested: { deeper: { deepest: [[[["leaf"]]]] } } },
      // Strings over 1 MiB are escaped and hashed in slices.
      large("QUJDRA=="), large("ab"), large('quote " and \\ backslash'), large("tab\tand\u0001control"),
      large("emoji 😀 pairs"), large("lone \ud800 surrogate"), large("lone \udfff low"), large("ünïcödé — text"),
      { binaryFiles: { "b.br": large("QUJD"), "a.br": large("REVG") }, files: { "x.md": large("# Title\n") } },
      `${large("x")}😀`, `😀${large("y")}`,
      // Slice boundaries (1 MiB): a pair across one stays whole; lone halves are escaped either way.
      `${"a".repeat(2 ** 20 - 1)}😀${"b".repeat(9)}`, `${"a".repeat(2 ** 20 - 1)}\ud800x`, `${"a".repeat(2 ** 20)}\udc00`,
      `${"a".repeat(2 ** 20 - 1)}\ud800`,
    ];
    for (const value of values) expect(canonicalDigest(value)).toBe(joined(value));
  });

  test("equals the joined digest of every bundled package", async () => {
    for (const listed of pluginCatalog) {
      const plugin = await readPluginPackage(listed.key);
      expect(canonicalDigest(plugin)).toBe(joined(plugin));
    }
  }, 60_000);
});
