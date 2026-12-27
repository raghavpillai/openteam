import { ButtonPrimitive } from "../ui/button-primitive";
import { Download, ImageOff, X, ZoomIn, ZoomOut } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { getAuthCredentialGeneration, subscribeAuthSnapshot } from "../../client/auth";
import { API_BASE } from "../../client/http";
import { useAuthenticatedResource } from "../../hooks/use-authenticated-resource";
import { usePreviewZoom } from "../../hooks/use-preview-zoom";
import { useResourceActive } from "../../hooks/resource-activity";
import { cn } from "../../lib/cn";
import { LoadingOrb } from "../ui/loading-orb";
import { AttachmentStage, AttachmentStageTools } from "./attachment-stage";
import { imageRowWidth, planImageRow } from "./attachment-visuals";
import { protectedResourceUrl } from "../../lib/resource-url";

interface DisplayImage {
  url: string;
  fileName?: string;
  mimeType?: string;
  alt?: string;
  width?: number;
  height?: number;
}

const previewMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
type PreviewSize = { width: number; height: number };

const getPixelRatio = () => window.devicePixelRatio || 1;
const subscribePixelRatio = (onChange: () => void) => {
  let query = window.matchMedia(`(resolution: ${getPixelRatio()}dppx)`);
  const update = () => {
    query.removeEventListener("change", update);
    query = window.matchMedia(`(resolution: ${getPixelRatio()}dppx)`);
    query.addEventListener("change", update);
    onChange();
  };
  query.addEventListener("change", update);
  return () => query.removeEventListener("change", update);
};

function imagePreviewUrl(
  source: string,
  mimeType: string | undefined,
  size: PreviewSize | undefined,
  pixelRatio: number,
  fit: "contain" | "cover"
) {
  if (!size || !mimeType || !previewMimeTypes.has(mimeType)) return null;
  const protectedUrl = protectedResourceUrl(source, API_BASE);
  if (!protectedUrl) return null;
  const url = new URL(protectedUrl);
  const asset = /^\/api\/(?:v0\/)?assets\/([a-f0-9]{64})$/.exec(url.pathname);
  if (!asset) return null;

  // Round up to reuse nearby sizes while always covering the device pixels.
  const width = Math.ceil((size.width * pixelRatio) / 32) * 32;
  const height = Math.ceil((size.height * pixelRatio) / 32) * 32;
  if (width < 1 || height < 1 || width > 2048 || height > 2048) return null;
  url.pathname = `/api/v0/assets/${asset[1]}/preview`;
  url.search = new URLSearchParams({
    width: String(width),
    height: String(height),
    fit,
  }).toString();
  url.hash = "";
  return url.toString();
}

function useImagePreview(
  source: string,
  mimeType: string | undefined,
  size: PreviewSize | undefined,
  fit: "contain" | "cover",
  enabled: boolean,
  onError?: () => void
) {
  const pixelRatio = useSyncExternalStore(subscribePixelRatio, getPixelRatio);
  const generation = useSyncExternalStore(subscribeAuthSnapshot, getAuthCredentialGeneration);
  const preview = imagePreviewUrl(source, mimeType, size, pixelRatio, fit);
  const [failedPreview, setFailedPreview] = useState<{ url: string; generation: number }>();
  const usePreview =
    preview !== null && (failedPreview?.url !== preview || failedPreview.generation !== generation);
  return useAuthenticatedResource(usePreview ? preview : source, {
    enabled,
    retainPreviousFor: source,
    onError: () => {
      if (usePreview) setFailedPreview({ url: preview, generation });
      else onError?.();
    },
  });
}

export function ImageAttachment({
  image,
  onOpen,
  onRemove,
  overlay,
  previewSize,
  variant = "composer",
}: {
  image: DisplayImage;
  onOpen?: () => void;
  onRemove?: () => void;
  /** Drawn over the image, such as its upload state in the composer. */
  overlay?: ReactNode;
  previewSize?: PreviewSize;
  variant?: "composer" | "message" | "message-grid" | "tile";
}) {
  const [open, setOpen] = useState(false);
  const resourcesActive = useResourceActive();
  const generation = useSyncExternalStore(subscribeAuthSnapshot, getAuthCredentialGeneration);
  const label = image.alt?.trim() || "Image";
  const rawSource = image.url.startsWith("/api/")
    ? new URL(image.url, API_BASE).toString()
    : image.url;
  const [loadedStage, setLoadedStage] = useState<{
    url: string;
    fileName: string | undefined;
    generation: number;
  }>();
  useEffect(() => {
    if (!resourcesActive) setLoadedStage(undefined);
  }, [resourcesActive]);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const failureKey = `${generation}:${rawSource}`;
  const failed = failedImage === failureKey;
  // Reserve the frame from attachment metadata before fetching/decoding bytes.
  // Images without dimensions keep the fallback frame even after load, so
  // revisiting a chat or remounting a virtual row cannot change its height.
  const hasDimensions =
    typeof image.width === "number" &&
    Number.isFinite(image.width) &&
    image.width > 0 &&
    typeof image.height === "number" &&
    Number.isFinite(image.height) &&
    image.height > 0;
  const width = hasDimensions ? image.width! : 320;
  const height = hasDimensions ? image.height! : 180;
  const messageWidth = Math.min(width, 320, (width / height) * 300);
  const size = variant === "message"
    ? { width: messageWidth, height: messageWidth * height / width }
    : variant === "composer" ? { width: 56, height: 56 } : previewSize;
  const fetchedSource = useImagePreview(
    rawSource,
    image.mimeType,
    size,
    variant === "message" ? "contain" : "cover",
    resourcesActive,
    () => setFailedImage(failureKey)
  );
  // Keep the already loaded image element in place while fetching the upload.
  // The send queue can remove the staged file as soon as the upload commits.
  const stagedSource =
    resourcesActive &&
    loadedStage?.generation === generation &&
    loadedStage.fileName === image.fileName &&
    protectedResourceUrl(rawSource, API_BASE)
      ? loadedStage.url
      : null;
  const source = fetchedSource ?? stagedSource;
  const messageStyle =
    variant === "message"
      ? {
          aspectRatio: `${width} / ${height}`,
          width: `${messageWidth}px`,
        }
      : undefined;
  return (
    <>
      <div
        className={cn(
          "group/image relative shrink-0 overflow-hidden border border-black/10 bg-background dark:border-white/15",
          variant === "composer" &&
            "size-14 rounded-[10px] border-[#1c1c1c1f] dark:border-[#f5f5f51a]",
          variant === "tile" && "size-full rounded-[12px] border-0",
          variant === "message" && "inline-flex max-w-[min(66vw,100%)] rounded-[12px]",
          variant === "message-grid" && "aspect-square w-full min-w-0 rounded-[12px]"
        )}
        style={messageStyle}
      >
        <ButtonPrimitive
          aria-label={`Open ${label}`}
          className={cn(
            "absolute inset-0 block overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            "size-full"
          )}
          onClick={() => (onOpen ? onOpen() : setOpen(true))}
          style={{ cursor: "zoom-in" }}
          type="button"
        >
          {source && (!failed || source === stagedSource) ? (
            <img
              onLoad={() => {
                setLoadedStage(
                  source.startsWith("openteam-staged:")
                    ? { url: source, fileName: image.fileName, generation }
                    : undefined
                );
              }}
              onError={() => {
                if (source === stagedSource) setLoadedStage(undefined);
                else setFailedImage(failureKey);
              }}
              alt={label}
              className={cn(
                variant === "message" ? "size-full object-contain" : "size-full object-cover"
              )}
              decoding="async"
              loading={variant === "composer" ? "eager" : "lazy"}
              onContextMenu={(event) => event.stopPropagation()}
              src={source}
            />
          ) : failed ? (
            <span
              aria-label={`Image unavailable: ${label}`}
              className="grid size-full place-items-center text-foreground-secondary"
              role="img"
            >
              <ImageOff className="size-5" />
            </span>
          ) : null}
        </ButtonPrimitive>
        {overlay}
        {onRemove && (
          <ButtonPrimitive
            aria-label={`Remove ${label}`}
            className="absolute right-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-[#1c1c1c] text-[#fcfcfc] opacity-0 transition focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 group-hover/image:opacity-100 dark:bg-[#f5f5f5] dark:text-[#121212]"
            onClick={(event) => {
              event.stopPropagation();
              onRemove();
            }}
            type="button"
          >
            <X className="size-3" strokeWidth={2.4} />
          </ButtonPrimitive>
        )}
      </div>

      {!onOpen && (
        <ImageAttachmentPreview
          images={[image]}
          activeIndex={open ? 0 : null}
          onActiveIndexChange={(index) =>
            setOpen((typeof index === "function" ? index(open ? 0 : null) : index) !== null)
          }
        />
      )}
    </>
  );
}

function MediaThumbnail({
  image,
  index,
  total,
  active,
  onSelect,
}: {
  image: DisplayImage;
  index: number;
  total: number;
  active: boolean;
  onSelect: () => void;
}) {
  const thumbnail = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (active)
      thumbnail.current?.scrollIntoView({
        block: "nearest",
        inline: "center",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
  }, [active]);
  const [visible, setVisible] = useState(active);
  useEffect(() => {
    const element = thumbnail.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry?.isIntersecting ?? false),
      {
        root: element.closest("[data-media-filmstrip]"),
        rootMargin: "0px 56px",
      }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const resourcesActive = useResourceActive();
  const raw = image.url.startsWith("/api/") ? new URL(image.url, API_BASE).toString() : image.url;
  const source = useImagePreview(
    raw,
    image.mimeType,
    { width: 48, height: 48 },
    "cover",
    resourcesActive && (visible || active)
  );
  return (
    <ButtonPrimitive
      ref={thumbnail}
      aria-current={active || undefined}
      aria-label={`View media ${index + 1} of ${total}`}
      className={cn(
        "grid size-12 shrink-0 place-items-center overflow-hidden rounded-[8px] focus-visible:outline-none",
        active
          ? "border-2 border-[#f5f5f5]"
          : "border border-[#f5f5f51a] opacity-50 hover:opacity-80"
      )}
      onClick={onSelect}
      type="button"
    >
      {source ? (
        <img
          alt=""
          className={cn(
            "object-cover",
            active ? "size-10 rounded-[4px]" : "size-[46px] rounded-[7.5px]"
          )}
          src={source}
        />
      ) : null}
    </ButtonPrimitive>
  );
}

/** Measure the full message row so attachment content can size independently. */
const useChatColumnWidth = (ref: RefObject<HTMLElement | null>) => {
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const column = ref.current?.closest<HTMLElement>(".group-message-body, [data-thread-message-id]")
      ?? ref.current?.parentElement;
    if (!column) return;
    const measure = () => setWidth(column.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [ref]);
  return width;
};

export function MessageImageGallery({ images }: { images: DisplayImage[] }) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const columnWidth = useChatColumnWidth(rowRef);
  if (images.length === 0) return null;
  // Images keep their position in a message. Keying by position keeps a sent
  // image mounted when its staged preview URL becomes the uploaded asset URL.
  const keyedImages = images.map((value, index) => ({ value, key: `image-${index}` }));
  const plan = planImageRow(images, imageRowWidth(columnWidth));
  return (
    <>
      <div className="flex max-w-full gap-1.5" data-image-row="" ref={rowRef}>
        {plan.widths.map((width, index) => {
          const { value: image, key } = keyedImages[index]!;
          const folded = plan.foldedCount > 0 && index === plan.widths.length - 1;
          return (
            <div
              className="relative shrink-0 overflow-hidden rounded-[12px]"
              data-image-tile=""
              key={key}
              style={{ width, height: plan.height }}
            >
              <ImageAttachment
                image={image}
                onOpen={() => setActiveIndex(index)}
                previewSize={{ width, height: plan.height }}
                variant="tile"
              />
              {folded ? (
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/50 text-[22px] font-semibold text-white/[0.96]">
                  +{plan.foldedCount}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      <ImageAttachmentPreview
        images={images}
        activeIndex={activeIndex}
        onActiveIndexChange={setActiveIndex}
      />
    </>
  );
}

export function ImageAttachmentPreview({
  images,
  activeIndex,
  onActiveIndexChange,
  title,
}: {
  images: DisplayImage[];
  activeIndex: number | null;
  title?: string;
  onActiveIndexChange: (next: number | null | ((current: number | null) => number | null)) => void;
}) {
  const [filmstrip, setFilmstrip] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!filmstrip) return;
    const update = () => {
      const start = String(filmstrip.scrollLeft > 1);
      const end = String(filmstrip.scrollLeft + filmstrip.clientWidth < filmstrip.scrollWidth - 1);
      if (filmstrip.dataset.overflowStart !== start) filmstrip.dataset.overflowStart = start;
      if (filmstrip.dataset.overflowEnd !== end) filmstrip.dataset.overflowEnd = end;
    };
    update();
    filmstrip.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(filmstrip);
    return () => {
      filmstrip.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [filmstrip, images.length]);
  const resourcesActive = useResourceActive();

  useEffect(() => {
    if (activeIndex === null || !images[activeIndex]) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable=true]")
      )
        return;
      if (event.key === "ArrowLeft" && images.length > 1) {
        onActiveIndexChange((current) =>
          current === null ? null : (current - 1 + images.length) % images.length
        );
      }
      if (event.key === "ArrowRight" && images.length > 1) {
        onActiveIndexChange((current) => (current === null ? null : (current + 1) % images.length));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, images.length]);

  const activeImage = activeIndex === null ? null : (images[activeIndex] ?? null);
  const activeRawSource = activeImage
    ? activeImage.url.startsWith("/api/")
      ? new URL(activeImage.url, API_BASE).toString()
      : activeImage.url
    : null;
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const activeSource = useAuthenticatedResource(activeRawSource, {
    enabled: resourcesActive,
    onError: () => setFailedImage(activeRawSource),
  });
  const activeLabel = title || activeImage?.alt?.trim() || "Image";
  const downloadActive = () => {
    if (!activeImage || !activeSource) return;
    const anchor = document.createElement("a");
    anchor.href = activeSource;
    anchor.download = activeImage.fileName || activeLabel;
    anchor.click();
  };
  return (
    <AttachmentStage
      closeLabel="Close media preview"
      dark
      onOpenChange={(open) => {
        if (!open) onActiveIndexChange(null);
      }}
      open={activeImage !== null}
      title={activeLabel}
      actions={
        <ButtonPrimitive
          aria-label="Download media"
          className="desktop-elevated-control"
          disabled={!activeSource}
          onClick={downloadActive}
          type="button"
        >
          <Download className="size-4" strokeWidth={1.8} />
        </ButtonPrimitive>
      }
    >
      {activeImage && (
        <div className="media-stage-viewer" data-media-viewer="">
          <div className="media-stage-cell">
            {activeSource && failedImage !== activeRawSource ? (
              <ZoomableImage
                alt={activeImage.alt || activeLabel}
                key={`${activeIndex}:${activeRawSource}`}
                onError={() => setFailedImage(activeRawSource)}
                source={activeSource}
              />
            ) : (
              <div className="media-stage-status" role="status">
                {failedImage === activeRawSource && activeRawSource !== null ? (
                  <>
                    <ImageOff className="size-6" />
                    <span>This image couldn’t be loaded.</span>
                  </>
                ) : (
                  <>
                    <LoadingOrb className="size-5" />
                    <span>Loading image…</span>
                  </>
                )}
              </div>
            )}
          </div>
          <span className="media-stage-caption" data-image-viewer-filename="">
            {activeLabel}
            {images.length > 1 ? ` · ${(activeIndex ?? 0) + 1} / ${images.length}` : ""}
          </span>
          {images.length > 1 && (
            <div className="media-stage-filmstrip" data-media-filmstrip="" ref={setFilmstrip}>
              {images.map((image, index) => (
                <MediaThumbnail
                  active={index === activeIndex}
                  image={image}
                  index={index}
                  key={`thumb-${index}`}
                  onSelect={() => onActiveIndexChange(index)}
                  total={images.length}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </AttachmentStage>
  );
}

const IMAGE_MAX_ZOOM = 5;

function ZoomableImage({
  alt,
  onError,
  source,
}: {
  alt: string;
  onError: () => void;
  source: string;
}) {
  const { zoom, changeZoom, scrollRef, contentRef } = usePreviewZoom(1, IMAGE_MAX_ZOOM);
  const [naturalSize, setNaturalSize] = useState<PreviewSize>();
  const [fit, setFit] = useState<PreviewSize>();

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!naturalSize || !scroll) return;
    const resize = () => {
      // Measure the whole scrollport so newly visible scrollbars don't change the fit.
      const ratio = Math.min(
        1,
        scroll.offsetWidth / naturalSize.width,
        scroll.offsetHeight / naturalSize.height
      );
      setFit({ width: naturalSize.width * ratio, height: naturalSize.height * ratio });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [naturalSize, scrollRef]);

  return (
    <>
      {fit && (
        <AttachmentStageTools>
          <div className="preview-zoom-controls">
            <button
              aria-label="Zoom out"
              className="preview-icon-button"
              disabled={zoom <= 1}
              onClick={() => changeZoom(1 / 1.25)}
              type="button"
            >
              <ZoomOut size={15} />
            </button>
            <button
              aria-label="Fit image"
              className="preview-icon-button image-zoom-reset"
              disabled={zoom === 1}
              onClick={() => changeZoom(1 / zoom)}
              type="button"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              aria-label="Zoom in"
              className="preview-icon-button"
              disabled={zoom >= IMAGE_MAX_ZOOM}
              onClick={() => changeZoom(1.25)}
              type="button"
            >
              <ZoomIn size={15} />
            </button>
          </div>
        </AttachmentStageTools>
      )}
      <div className="image-zoom-scroll preview-zoom-scroll" ref={scrollRef}>
        <div className="image-zoom-layout">
          <div ref={contentRef} style={{ zoom }}>
            <img
              alt={alt}
              decoding="async"
              draggable={false}
              onContextMenu={(event) => event.stopPropagation()}
              onDoubleClick={(event) => {
                changeZoom(zoom > 1 ? 1 / zoom : 2, { x: event.clientX, y: event.clientY });
              }}
              onError={onError}
              onLoad={({ currentTarget }) => {
                const { naturalWidth: width, naturalHeight: height } = currentTarget;
                if (width > 0 && height > 0) setNaturalSize({ width, height });
              }}
              src={source}
              style={fit ?? { width: 0, height: 0 }}
            />
          </div>
        </div>
      </div>
    </>
  );
}
