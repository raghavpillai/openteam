import { expect, test } from "bun:test";
import {
  pluginGlyphSize,
  readPluginArtworkPixels,
  SAMPLE_SIZE,
  UNREAD_ARTWORK,
} from "../src/renderer/components/openteam/plugins/plugin-artwork";

const SIDE = SAMPLE_SIZE;

/** Paints `colour` wherever `inside(x, y)` holds, on a transparent canvas. */
function artwork(colour: [number, number, number], inside: (x: number, y: number) => boolean) {
  const pixels = new Uint8ClampedArray(SIDE * SIDE * 4);
  for (let y = 0; y < SIDE; y++)
    for (let x = 0; x < SIDE; x++) {
      if (!inside(x + 0.5, y + 0.5)) continue;
      pixels.set([...colour, 255], (y * SIDE + x) * 4);
    }
  return pixels;
}
const circle = (cx: number, cy: number, r: number) => (x: number, y: number) =>
  (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
const roundedSquare = (x: number, y: number) => {
  const r = 14;
  const dx = Math.max(r - x, x - (SIDE - r), 0);
  const dy = Math.max(r - y, y - (SIDE - r), 0);
  return dx * dx + dy * dy <= r * r;
};

test("app-icon artwork fills the mark", () => {
  expect(readPluginArtworkPixels(artwork([0, 0, 0], () => true)).style).toBe("tile");
  expect(readPluginArtworkPixels(artwork([37, 211, 102], roundedSquare)).style).toBe("tile");
});

test("black glyphs invert in dark mode", () => {
  expect(readPluginArtworkPixels(artwork([24, 23, 23], circle(32, 32, 32))).style).toBe(
    "monochrome"
  );
});

test("coloured glyphs keep the tile", () => {
  expect(readPluginArtworkPixels(artwork([234, 67, 53], circle(32, 32, 32))).style).toBe("glyph");
  expect(readPluginArtworkPixels(artwork([255, 255, 255], (x) => x < 16)).style).toBe("glyph");
  expect(readPluginArtworkPixels(new Uint8ClampedArray(SIDE * SIDE * 4))).toEqual(UNREAD_ARTWORK);
});

test("bounds follow the visible artwork, not the canvas", () => {
  const read = readPluginArtworkPixels(artwork([234, 67, 53], circle(20, 40, 8)));
  expect(read.bounds).toEqual({ x: 12 / 64, y: 32 / 64, width: 16 / 64, height: 16 / 64 });
  expect(read.density).toBeCloseTo(Math.PI / 4, 1);
});

test("glyphs get equal visual weight, inside the tile's margin", () => {
  const small = pluginGlyphSize(readPluginArtworkPixels(artwork([234, 67, 53], circle(32, 32, 6))));
  const large = pluginGlyphSize(
    readPluginArtworkPixels(artwork([234, 67, 53], circle(32, 32, 30)))
  );
  expect(small.width).toBeCloseTo(large.width, 2);
  const tall = pluginGlyphSize(
    readPluginArtworkPixels(artwork([234, 67, 53], (x) => x > 28 && x < 36))
  );
  expect(tall.height).toBeCloseTo(0.74, 5);
  expect(tall.width).toBeLessThan(0.2);
  expect(pluginGlyphSize(UNREAD_ARTWORK)).toEqual({ width: 0.74, height: 0.74 });
});
