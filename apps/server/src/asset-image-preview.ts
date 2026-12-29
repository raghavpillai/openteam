const PREVIEW_FORMATS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
};
const MAX_SOURCE_PIXELS = 32_000_000;
// libjpeg decodes a JPEG already scaled down, so a 48 or 50 MP phone photo costs
// about what a 12 MP one does. Other formats decode at full size.
const MAX_JPEG_SOURCE_PIXELS = 64_000_000;
const MAX_PREVIEW_PIXELS = 4_000_000;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_PREVIEWS = 4;
const MAX_WAITING_PREVIEWS = 32;
let activePreviews = 0;
const previewWaiters: Array<() => void> = [];

let previewCodec: Promise<typeof import("sharp")["default"]> | undefined;

// An APNG must declare its animation before IDAT. Leave unusually large or
// incomplete headers alone, since libvips can otherwise turn APNG into a still.
async function isStaticPng(file: ReturnType<typeof Bun.file>) {
  const bytes = Buffer.from(await file.slice(0, 256 * 1024).arrayBuffer());
  for (let offset = 8; offset + 8 <= bytes.length; ) {
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL") return false;
    if (type === "IDAT") return true;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}

export async function assetImagePreview(
  path: string,
  mimeType: string,
  byteSize: number,
  query: URLSearchParams,
  signal: AbortSignal
): Promise<Buffer | null> {
  const width = Number(query.get("width"));
  const height = Number(query.get("height"));
  const fit = query.get("fit");
  const format = PREVIEW_FORMATS[mimeType];
  if (
    !format ||
    byteSize > MAX_SOURCE_BYTES ||
    !Number.isInteger(width) ||
    width < 1 ||
    width > 2048 ||
    !Number.isInteger(height) ||
    height < 1 ||
    height > 2048 ||
    (fit !== "contain" && fit !== "cover") ||
    signal.aborted ||
    previewWaiters.length >= MAX_WAITING_PREVIEWS
  )
    return null;

  if (activePreviews < MAX_CONCURRENT_PREVIEWS) {
    activePreviews += 1;
  } else {
    await new Promise<void>((resume) => previewWaiters.push(resume));
  }
  try {
    if (signal.aborted) return null;
    const sharp = await (previewCodec ??= import("sharp").then(({ default: codec }) => {
      // The browser caches the rendered asset. Avoid keeping decoded work in libvips.
      codec.cache(false);
      return codec;
    }));
    const input = sharp(path, {
      limitInputPixels: format === "jpeg" ? MAX_JPEG_SOURCE_PIXELS : MAX_SOURCE_PIXELS,
      autoOrient: true,
    });
    const metadata = await input.metadata();
    if (
      metadata.format !== format ||
      metadata.depth !== "uchar" ||
      (metadata.pages ?? 1) > 1 ||
      metadata.delay?.length
    )
      return null;

    const source = metadata.autoOrient;
    const scale =
      fit === "cover"
        ? Math.max(width / source.width, height / source.height)
        : Math.min(width / source.width, height / source.height);
    const scaledWidth = Math.ceil(source.width * scale);
    const scaledHeight = Math.ceil(source.height * scale);
    // Preserve the whole image, so the browser retains control of object-fit
    // cropping. Very wide/tall images may need the original to cover the box.
    if (scale >= 0.75 || scaledWidth * scaledHeight > MAX_PREVIEW_PIXELS) return null;
    if (format === "png" && !(await isStaticPng(Bun.file(path)))) return null;

    const preview = await input
      .resize(scaledWidth, scaledHeight, { fit: "inside", withoutEnlargement: true })
      .keepIccProfile()
      // A JPEG is already lossy, and a lossless preview of a camera photo stays
      // near the original's size. Screenshots and graphics keep sharp edges.
      .webp(format === "jpeg" ? { quality: 85, effort: 4 } : { lossless: true, effort: 2 })
      .toBuffer();
    return preview.length < byteSize ? preview : null;
  } catch {
    // An unreadable or unsupported preview does not change original downloads.
    return null;
  } finally {
    const resume = previewWaiters.shift();
    if (resume) resume();
    else activePreviews -= 1;
  }
}
