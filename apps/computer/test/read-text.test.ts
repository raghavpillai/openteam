import { describe, expect, test } from "bun:test";
import { decodeReadableText, readableTextEncoding, stripControlCharacters } from "../src/read-text";

const ESC = "\u001b";

describe("telling text from binary", () => {
  test("a few control characters do not make a file binary", () => {
    expect(decodeReadableText(Buffer.from("hello"))).toBe("hello");
    expect(decodeReadableText(Buffer.from("hello\u0007"))).toBe("hello");
    expect(decodeReadableText(Buffer.from(`${ESC}[32mINFO${ESC}[0m server started\n${ESC}[1;31mERROR${ESC}[0m disk full\n`)))
      .toBe("INFO server started\nERROR disk full\n");
    expect(decodeReadableText(Buffer.from("Shopping list\n\u0001 apples\n\u0001 pears\n"))).toBe("Shopping list\n apples\n pears\n");
  });

  test("tabs, line endings and non-English text pass through unchanged", () => {
    const text = "col\tcol\r\nnaïve café ☕\u000c次の行\n";
    expect(decodeReadableText(Buffer.from(text))).toBe(text);
    expect(decodeReadableText(Buffer.from("caf\xe9 au lait\n", "latin1"))).toBe("café au lait\n");
    expect(decodeReadableText(Buffer.from("\ufeffdone\u0007", "utf16le"))).toBe("done");
    expect(decodeReadableText(Buffer.alloc(0))).toBe("");
  });

  test("a NUL anywhere means binary", () => {
    expect(decodeReadableText(Buffer.from(`${"plain text ".repeat(1000)}\u0000`))).toBeUndefined();
    expect(decodeReadableText(Buffer.from("\ufeffa\u0000b", "utf16le"))).toBeUndefined();
    expect(readableTextEncoding(Buffer.from("text\u0000text"))).toBeUndefined();
  });

  test("a high share of control characters means binary", () => {
    expect(decodeReadableText(Buffer.from("\u0001\u0002\u0003\u0004ab\u0005\u0006"))).toBeUndefined();
    expect(readableTextEncoding(Buffer.from("\u0001\u0002\u0003\u0004ab\u0005\u0006"))).toBeUndefined();
    // Not valid UTF-8, no NUL: single-byte text is only a guess, so a few controls are enough.
    const blob = Buffer.from([0xfe, 0x12, 0x9d, 0x41, 0xc3, 0x03, 0x8f, 0x7a, 0xe1, 0x1b, 0x55, 0xd0, 0x08, 0x62, 0xff, 0x90]);
    expect(decodeReadableText(blob)).toBeUndefined();
    expect(readableTextEncoding(blob)).toBeUndefined();
  });

  test("a large file is judged by its sample the same way", () => {
    expect(readableTextEncoding(Buffer.from(`${ESC}[32mok${ESC}[0m line\n`.repeat(200)))).toBe("utf-8");
    expect(readableTextEncoding(Buffer.from("caf\xe9 au lait, s'il vous pla\xeet \x07\n".repeat(200), "latin1"))).toBe("windows-1252");
  });

  test("terminal sequences are removed whole", () => {
    expect(stripControlCharacters(`${ESC}[2K${ESC}[1G50%${ESC}[38;5;196m!${ESC}(B${ESC}[m`)).toBe("50%!");
    expect(stripControlCharacters(`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\ ${ESC}]0;title\u0007done`)).toBe("link done");
    expect(stripControlCharacters("a\u0000b\u007fc\u0085d")).toBe("abcd");
  });
});
