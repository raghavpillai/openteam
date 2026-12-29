/**
 * How a plugin mark draws its provider artwork, read from the artwork's own pixels so
 * third-party icons get the same treatment as bundled ones. Same rules as the iOS app's
 * PluginArtwork.swift.
 *
 * - `tile`: already an app icon (X, WhatsApp, T3 Code). Fills the mark with no backing.
 * - `glyph`: a transparent glyph with its own colours (Slack, Gmail), drawn on the mark's tile.
 * - `monochrome`: a transparent black glyph (GitHub, Notion, Linear). Inverted in dark mode.
 */
export type PluginArtworkStyle = "tile" | "glyph" | "monochrome";

export interface PluginArtwork {
  style: PluginArtworkStyle;
  /** The visible artwork, as fractions of the image, top-left origin. */
  bounds: { x: number; y: number; width: number; height: number };
  /** How much of `bounds` is visible artwork (a filled circle is about 0.79). */
  density: number;
  /** False when the pixels couldn't be read; `bounds` then still holds the canvas padding. */
  measured: boolean;
}

export const SAMPLE_SIZE = 64;
const FULL = { x: 0, y: 0, width: 1, height: 1 };
export const UNREAD_ARTWORK: PluginArtwork = {
  style: "glyph",
  bounds: FULL,
  density: 1,
  measured: false,
};

/** `pixels` is straight (unpremultiplied) RGBA of a `side` × `side` sample. */
export function readPluginArtworkPixels(
  pixels: ArrayLike<number>,
  side = SAMPLE_SIZE
): PluginArtwork {
  let covered = 0;
  let dark = 0;
  let colourful = 0;
  let minX = side;
  let minY = side;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const index = (y * side + x) * 4;
      const alpha = (pixels[index + 3] ?? 0) / 255;
      // Faint shadows and anti-aliasing don't count towards the visible bounds.
      if (alpha > 0.1) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      if (alpha <= 0.5) continue;
      covered++;
      const red = (pixels[index] ?? 0) / 255;
      const green = (pixels[index + 1] ?? 0) / 255;
      const blue = (pixels[index + 2] ?? 0) / 255;
      if (0.2126 * red + 0.7152 * green + 0.0722 * blue < 0.3) dark++;
      if (Math.max(red, green, blue) - Math.min(red, green, blue) > 0.15) colourful++;
    }
  }
  if (maxX < minX || covered === 0) return UNREAD_ARTWORK;
  const bounds = {
    x: minX / side,
    y: minY / side,
    width: (maxX - minX + 1) / side,
    height: (maxY - minY + 1) / side,
  };
  return {
    style: classifyPluginArtwork(covered / (side * side), dark / covered, colourful / covered),
    bounds,
    density: covered / (side * side * bounds.width * bounds.height),
    measured: true,
  };
}

/** A rounded-square tile covers about 95% of its canvas and a circle 79%. */
export function classifyPluginArtwork(
  coverage: number,
  dark: number,
  colourful: number
): PluginArtworkStyle {
  if (coverage >= 0.88) return "tile";
  if (dark >= 0.85 && colourful < 0.05) return "monochrome";
  return "glyph";
}

/**
 * The size of `bounds` on a tile of side 1, so glyphs of any shape carry the same visual
 * weight: equal area, nudged up for sparse marks (Slack) and down for solid ones (a filled
 * circle), and never closer than 13% to the tile's edge. Unread artwork keeps its own
 * padding, so it fills that same 74% box.
 */
export function pluginGlyphSize({ bounds, density, measured }: PluginArtwork): {
  width: number;
  height: number;
} {
  if (!measured) return { width: 0.74, height: 0.74 };
  const aspect = Math.max(bounds.width, 0.01) / Math.max(bounds.height, 0.01);
  const side = 0.62 * Math.min(Math.max((0.7 / Math.max(density, 0.05)) ** 0.25, 0.94), 1.12);
  const width = side * Math.sqrt(aspect);
  const height = side / Math.sqrt(aspect);
  const fit = Math.min(1, 0.74 / Math.max(width, height));
  return { width: width * fit, height: height * fit };
}

const read = new Map<string, PluginArtwork>();

export function cachedPluginArtwork(url: string): PluginArtwork | undefined {
  return read.get(url);
}

/** Remote artwork without CORS headers can't be read, so it keeps the plain glyph layout. */
export function readPluginArtwork(image: HTMLImageElement): PluginArtwork {
  const known = read.get(image.src);
  if (known) return known;
  let artwork = UNREAD_ARTWORK;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context) {
      context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      artwork = readPluginArtworkPixels(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
    }
  } catch {
    // A tainted canvas throws on getImageData.
  }
  read.set(image.src, artwork);
  return artwork;
}
