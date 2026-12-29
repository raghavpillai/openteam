import { Puzzle } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { cn } from "../../../lib/cn";
import {
  cachedPluginArtwork,
  type PluginArtwork,
  pluginGlyphSize,
  readPluginArtwork,
} from "./plugin-artwork";

/**
 * App-icon artwork fills the mark. Glyphs sit on a lit tile that follows the appearance,
 * sized by visual weight rather than canvas size, and black glyphs invert in dark mode.
 * See plugin-artwork.ts; the iOS app's PluginCatalogMark follows the same rules.
 */
export function PluginMark({
  logoUrl,
  name,
  size = "md",
}: {
  logoUrl?: string | null;
  name: string;
  size?: "xs" | "sm" | "md" | "lg";
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ url: string; artwork: PluginArtwork } | null>(null);
  const showImage = Boolean(logoUrl && logoUrl !== failedUrl);
  const artwork =
    (logoUrl && loaded?.url === logoUrl ? loaded.artwork : undefined) ??
    (logoUrl ? cachedPluginArtwork(logoUrl) : undefined);
  const tile = artwork?.style === "tile";
  return (
    <span
      aria-hidden="true"
      data-plugin-icon={name}
      data-plugin-artwork={showImage ? (artwork?.style ?? "pending") : undefined}
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-[10px]",
        size === "xs" && "size-6 rounded-[7px]",
        size === "sm" && "size-8 rounded-[8px]",
        size === "md" && "size-10",
        size === "lg" && "size-14 rounded-[13px]",
        // Until the artwork is read, show no tile so app icons never flash inside one.
        (!showImage || (artwork && !tile)) &&
          "bg-gradient-to-b from-white to-[#f3f3f5] dark:from-[#3a3a3c] dark:to-[#2a2a2c]",
        !showImage && "text-foreground-secondary"
      )}
    >
      {showImage ? (
        <img
          key={logoUrl}
          alt=""
          className={cn(
            "absolute max-w-none",
            artwork?.style === "monochrome" && "dark:invert",
            !artwork && "opacity-0"
          )}
          style={placement(artwork)}
          src={logoUrl ?? undefined}
          onLoad={(event) => {
            const image = event.currentTarget;
            setLoaded({ url: image.getAttribute("src") ?? "", artwork: readPluginArtwork(image) });
          }}
          onError={() => setFailedUrl(logoUrl ?? null)}
        />
      ) : (
        <Puzzle data-icon-fallback className="size-[50%]" strokeWidth={1.7} />
      )}
      {/* The rim draws over the artwork, so app-icon tiles get the same edge as glyph tiles. */}
      <span
        className={cn(
          "pointer-events-none absolute inset-0 rounded-[inherit]",
          tile
            ? "shadow-[inset_0_0_0_1px_rgba(0,0,0,0.05)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.12),inset_0_0_0_1px_rgba(255,255,255,0.07)]"
            : "shadow-[inset_0_0_0_1px_rgba(0,0,0,0.075)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.09),inset_0_0_0_1px_rgba(255,255,255,0.05)]"
        )}
      />
    </span>
  );
}

/** Places the image so its visible artwork lands centred at its optical size. */
function placement(artwork: PluginArtwork | undefined): CSSProperties {
  if (!artwork) return { inset: 0, width: "100%", height: "100%", objectFit: "contain" };
  if (artwork.style === "tile")
    return { inset: 0, width: "100%", height: "100%", objectFit: "cover" };
  const { bounds } = artwork;
  const glyph = pluginGlyphSize(artwork);
  const width = glyph.width / bounds.width;
  const height = glyph.height / bounds.height;
  return {
    width: `${width * 100}%`,
    height: `${height * 100}%`,
    left: `${(0.5 - width * (bounds.x + bounds.width / 2)) * 100}%`,
    top: `${(0.5 - height * (bounds.y + bounds.height / 2)) * 100}%`,
  };
}
