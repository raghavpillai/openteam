import "./pdf-preview.css";
import { ButtonPrimitive } from "../ui/button-primitive";
import type { AssetRef } from "@openteam/contracts";
import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import {
  ATTACHMENT_CODE_PREVIEW_CHAR_LIMIT,
  attachmentTextPreview,
} from "@openteam/product-core/attachments";
import { clientErrorMessage } from "@openteam/product-core/redaction";
import { ChevronLeft, ChevronRight, Download, FileText, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, TextLayer } from "pdfjs-dist";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { authHeaders } from "../../client/auth";
import { api } from "../../client/openteam-api";
import { useAuthenticatedResource } from "../../hooks/use-authenticated-resource";
import { usePreviewZoom } from "../../hooks/use-preview-zoom";
import { useVirtualWindow } from "../../hooks/use-virtual-window";
import { type AttachmentPreviewKind, attachmentPreviewKind } from "../../lib/attachment-preview";
import { MessageResponse } from "../ai-elements/message";
import { Button } from "../ui/button";
import { LoadingOrb } from "../ui/loading-orb";
import { AttachmentStage, AttachmentStageTools } from "./attachment-stage";
import { AudioFilePreview } from "./document-preview/audio-view";
import { VideoFilePreview } from "./document-preview/video-view";
import { SpreadsheetPreview } from "./document-preview/spreadsheet-view";
import { HtmlFilePreview, JsonFilePreview, TextFilePreview } from "./document-preview/text-views";
import { ImageAttachmentPreview } from "./image-attachment";
import { FileGlyph, fileGlyphVariant, formatAttachmentSize } from "./attachment-visuals";
import {
  renderSanitizedDocumentProgressively,
  sanitizePreviewDocument,
} from "./document-preview/progressive-dom";
import { parseDocumentPreview } from "./document-preview/worker-client";

export const downloadAttachments = async (attachments: readonly AssetRef[]) => {
  const files = attachments.map((attachment) => ({
    url: api.assetUrl(attachment, true),
    fileName: attachment.fileName,
  }));
  if (window.openteam?.files?.downloadAll) return window.openteam.files.downloadAll(files);
  for (const file of files) {
    const anchor = document.createElement("a");
    const response = await fetch(file.url, { headers: authHeaders(), redirect: "error" });
    if (!response.ok) throw new Error(`File request failed (${response.status})`);
    const objectUrl = URL.createObjectURL(await response.blob());
    anchor.href = objectUrl;
    anchor.download = file.fileName;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
  return { canceled: false, saved: files.length, directory: null };
};

const readBoundedResponse = async (
  response: Response,
  maximumBytes: number,
  truncate: boolean
): Promise<{ buffer: ArrayBuffer; truncated: boolean }> => {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (!truncate && Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new Error("This file is too large to preview here. Download it to open it in full.");
  }

  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (!truncate && buffer.byteLength > maximumBytes) {
      throw new Error("This file is too large to preview here. Download it to open it in full.");
    }
    return {
      buffer: buffer.byteLength > maximumBytes ? buffer.slice(0, maximumBytes) : buffer,
      truncated: buffer.byteLength > maximumBytes,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let wasTruncated = false;
  try {
    while (received <= maximumBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maximumBytes - received;
      if (value.byteLength > remaining) {
        if (!truncate) {
          await reader.cancel();
          throw new Error(
            "This file is too large to preview here. Download it to open it in full."
          );
        }
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        received = maximumBytes;
        wasTruncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    buffer: merged.buffer,
    truncated:
      wasTruncated ||
      (Number.isFinite(declaredLength) && declaredLength > 0 && declaredLength > received),
  };
};

function PreviewStatus({
  action,
  detail,
  title,
  loading = false,
}: {
  action?: ReactNode;
  detail?: string;
  title: string;
  loading?: boolean;
}) {
  return (
    <div className="grid h-full min-h-[300px] place-items-center px-8 text-center">
      <div>
        {loading ? (
          <LoadingOrb aria-hidden className="mx-auto mb-3" />
        ) : (
          <FileText className="mx-auto mb-3 size-7 text-foreground-tertiary" strokeWidth={1.45} />
        )}
        <div className="text-[13px] font-medium">{title}</div>
        {detail ? (
          <div className="mx-auto mt-1 max-w-[420px] text-[12px] leading-4 text-foreground-secondary">
            {detail}
          </div>
        ) : null}
        {action ? <div className="mt-3">{action}</div> : null}
      </div>
    </div>
  );
}

type PageSize = { width: number; height: number };

function PdfPage({
  document: pdf,
  pageNumber,
  scale,
  rasterZoom,
  selectable,
  onPageSize,
}: {
  document: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  rasterZoom: number;
  selectable: boolean;
  onPageSize: (pageNumber: number, size: PageSize) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<PDFPageProxy | null>(null);

  useEffect(() => {
    let active = true;
    void pdf
      .getPage(pageNumber)
      .then((loaded) => {
        if (!active) return;
        const { width, height } = loaded.getViewport({ scale: 1 });
        onPageSize(pageNumber, { width, height });
        setPage(loaded);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onPageSize, pageNumber, pdf]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!page || !canvas) return;
    let active = true;
    const viewport = page.getViewport({ scale: scale * rasterZoom });
    const ratio = Math.min(
      window.devicePixelRatio || 1,
      2,
      4096 / Math.max(viewport.width, viewport.height)
    );
    // Keep the previous pixels visible until the sharper render is ready.
    const buffer = window.document.createElement("canvas");
    buffer.width = Math.max(1, Math.floor(viewport.width * ratio));
    buffer.height = Math.max(1, Math.floor(viewport.height * ratio));
    const task = page.render({
      canvas: buffer,
      transform: [ratio, 0, 0, ratio, 0, 0],
      viewport,
    });
    void task.promise
      .then(() => {
        if (!active) return;
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.getContext("2d")?.drawImage(buffer, 0, 0);
      })
      .catch(() => undefined)
      .finally(() => {
        buffer.width = buffer.height = 0;
      });
    return () => {
      active = false;
      task.cancel();
    };
  }, [page, rasterZoom, scale]);

  useEffect(() => {
    const container = textRef.current;
    if (!page || !container) return;
    let active = true;
    let layer: TextLayer | undefined;
    void import("pdfjs-dist")
      .then(({ TextLayer }) => {
        if (!active) return;
        layer = new TextLayer({
          container,
          textContentSource: page.streamTextContent(),
          viewport: page.getViewport({ scale }),
        });
        return layer.render();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      layer?.cancel();
      container.replaceChildren();
    };
  }, [page, scale, selectable]);

  const viewport = page?.getViewport({ scale });
  if (!viewport) return null;
  return (
    <div className="relative">
      <canvas
        aria-hidden="true"
        className="block bg-white shadow-[0_2px_12px_rgba(0,0,0,0.12)]"
        ref={canvasRef}
        style={{ width: viewport.width, height: viewport.height }}
      />
      {selectable && (
        <div
          className="pdf-text-layer"
          ref={textRef}
          style={{ "--total-scale-factor": viewport.scale * viewport.userUnit } as CSSProperties}
        />
      )}
    </div>
  );
}

const PDF_MIN_ZOOM = 0.5;
const PDF_MAX_ZOOM = 4;
const PDF_PAGE_GUTTERS = 40;
// The page number takes 28px and the row has 8px of padding above and below.
const PDF_PAGE_CHROME_HEIGHT = 44;

function PdfPreview({ url }: { url: string }) {
  const [pdf, setPdf] = useState<{ document: PDFDocumentProxy; selectable: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loaded = pdf?.document;
  const selectable = pdf?.selectable ?? false;
  const { zoom, changeZoom, scrollRef, contentRef } = usePreviewZoom(
    PDF_MIN_ZOOM,
    PDF_MAX_ZOOM,
    !!loaded
  );
  const [rasterZoom, setRasterZoom] = useState(1);
  const [fitWidth, setFitWidth] = useState(728);
  const [pageSizes, setPageSizes] = useState<{
    pages: ReadonlyMap<number, PageSize>;
    widest: number;
  }>({
    pages: new Map(),
    widest: 0,
  });
  const [currentPage, setCurrentPage] = useState(1);
  const firstPage = pageSizes.pages.get(1);
  const baseScale = fitWidth / (firstPage?.width || 612);
  const onPageSize = useCallback((pageNumber: number, size: PageSize) => {
    setPageSizes((current) => {
      if (current.pages.has(pageNumber)) return current;
      const pages = new Map(current.pages).set(pageNumber, size);
      return { pages, widest: Math.max(current.widest, size.width) };
    });
  }, []);
  const estimatePageSize = useCallback(
    (index: number) =>
      ((pageSizes.pages.get(index + 1)?.height ?? firstPage?.height ?? 792) * baseScale +
        PDF_PAGE_CHROME_HEIGHT) *
      zoom,
    [baseScale, firstPage, pageSizes, zoom]
  );
  const pageKey = useCallback((index: number) => `pdf-page:${index + 1}`, []);
  const { syncViewport, totalSize, virtualItems } = useVirtualWindow({
    count: loaded?.numPages ?? 0,
    estimateSize: estimatePageSize,
    getKey: pageKey,
    initialViewportSize: 720,
    maxItems: 6,
    overscan: 1_120,
    scrollRef,
  });
  useLayoutEffect(syncViewport, [syncViewport, zoom]);

  useEffect(() => {
    const timer = window.setTimeout(() => setRasterZoom(zoom), 140);
    return () => window.clearTimeout(timer);
  }, [zoom]);

  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | null = null;
    void Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")])
      .then(async ([pdfjs, worker]) => {
        // An immediate close can happen before either lazy import resolves.
        // Creating a loading task after cleanup would leave its worker unowned.
        if (!active) return;
        const pdfWorkerUrl = worker.default;
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const currentTask = pdfjs.getDocument({
          url,
          httpHeaders: authHeaders() as Record<string, string>,
        });
        task = currentTask;
        const loaded = await currentTask.promise;
        const [first, permissions] = await Promise.all([
          loaded.getPage(1),
          loaded.getPermissions().catch((): number[] => []),
        ]);
        if (!active) return;
        const { width, height } = first.getViewport({ scale: 1 });
        onPageSize(1, { width, height });
        setPdf({
          document: loaded,
          selectable: permissions === null || permissions.includes(pdfjs.PermissionFlag.COPY),
        });
      })
      .catch((cause) => active && setError(clientErrorMessage(cause, "Preview unavailable")));
    return () => {
      active = false;
      void task?.destroy();
    };
  }, [onPageSize, url]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !loaded) return;
    const resize = () =>
      setFitWidth(Math.max(1, Math.min(728, element.clientWidth - PDF_PAGE_GUTTERS)));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loaded, scrollRef]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!selectable || !scroll) return;
    const doc = scroll.ownerDocument;
    const copy = (event: ClipboardEvent) => {
      const selection = doc.getSelection();
      if (event.defaultPrevented || !event.clipboardData || !selection || selection.isCollapsed)
        return;
      if (!scroll.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
      // Copy the words without the transparent glyph styling used over the canvas.
      const text = selection.toString().replaceAll("\0", "");
      if (!text) return;
      event.clipboardData.setData("text/plain", text);
      event.preventDefault();
    };
    doc.addEventListener("copy", copy);
    return () => doc.removeEventListener("copy", copy);
  }, [scrollRef, selectable]);

  const updateCurrentPage = useCallback(() => {
    const top = scrollRef.current?.scrollTop ?? 0;
    const item = virtualItems.find((item) => item.start + item.size > top);
    if (item) setCurrentPage(item.index + 1);
  }, [scrollRef, virtualItems]);
  useLayoutEffect(updateCurrentPage, [updateCurrentPage]);

  return (
    <>
      {loaded && (
        <AttachmentStageTools>
          <span className="preview-meta">
            {loaded.numPages} {loaded.numPages === 1 ? "page" : "pages"}
          </span>
          <div className="preview-zoom-controls">
            <button
              aria-label="Zoom out"
              className="preview-icon-button"
              disabled={zoom <= PDF_MIN_ZOOM}
              onClick={() => changeZoom(1 / 1.2)}
              type="button"
            >
              <ZoomOut size={15} />
            </button>
            <span aria-live="polite">
              {currentPage} / {loaded.numPages}
            </span>
            <button
              aria-label="Zoom in"
              className="preview-icon-button"
              disabled={zoom >= PDF_MAX_ZOOM}
              onClick={() => changeZoom(1.2)}
              type="button"
            >
              <ZoomIn size={15} />
            </button>
          </div>
        </AttachmentStageTools>
      )}
      <div
        aria-label={loaded ? `${loaded.numPages} page PDF preview` : "PDF preview"}
        className={loaded ? "pdf-preview-scroll preview-zoom-scroll bot-scrollbar" : "h-full"}
        onScroll={updateCurrentPage}
        ref={scrollRef}
      >
        {/* Keep the scrollport mounted while loading so the virtualizer can bind
            its scroll and resize listeners before the document arrives. */}
        {error ? (
          <PreviewStatus detail={error} title="Couldn’t render this PDF" />
        ) : !loaded ? (
          <PreviewStatus loading title="Loading PDF…" />
        ) : (
          <div
            className="pdf-preview-layout"
            ref={contentRef}
            style={{
              height: totalSize / zoom,
              width: pageSizes.widest * baseScale + PDF_PAGE_GUTTERS,
              zoom,
            }}
          >
            {virtualItems.map((item) => (
              <div
                className="absolute inset-x-0 top-0 flex justify-center px-5 py-2"
                key={item.key}
                style={{ transform: `translateY(${item.start / zoom}px)` }}
              >
                <div className="pdf-preview-page">
                  <PdfPage
                    document={loaded}
                    onPageSize={onPageSize}
                    pageNumber={item.index + 1}
                    rasterZoom={rasterZoom}
                    scale={baseScale}
                    selectable={selectable}
                  />
                  <span className="pdf-page-number">{item.index + 1}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function ProgressiveHtmlPreview({
  source,
  table = false,
}: {
  source: HTMLElement;
  table?: boolean;
}) {
  const articleRef = useRef<HTMLElement>(null);
  const [completedSource, setCompletedSource] = useState<HTMLElement | null>(null);
  const complete = completedSource === source;

  useLayoutEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    let releaseFrame: number | null = null;
    const stopRendering = renderSanitizedDocumentProgressively(source, article, {
      onComplete: () => {
        setCompletedSource(source);
        // Defer releasing the detached sanitized tree so React Strict Mode can
        // cancel its first effect pass without losing the source document.
        releaseFrame = requestAnimationFrame(() => source.replaceChildren());
      },
    });
    return () => {
      stopRendering();
      if (releaseFrame !== null) cancelAnimationFrame(releaseFrame);
    };
  }, [source]);

  return (
    <article
      aria-busy={complete ? undefined : true}
      className={
        table
          ? "openteam-document-preview openteam-table-preview"
          : "openteam-document-preview document-flow-preview"
      }
      ref={articleRef}
    />
  );
}

function LoadedDocumentPreview({
  attachment,
  kind,
  open,
}: {
  attachment: AssetRef;
  kind: AttachmentPreviewKind;
  open: boolean;
}) {
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "text"; value: string; truncated: boolean }
    | { kind: "html"; value: HTMLElement }
    | { kind: "error"; message: string }
  >({ kind: "idle" });
  const url = api.assetUrl(attachment);
  const mediaSource = useAuthenticatedResource(
    open && (kind === "audio" || kind === "video") ? url : null
  );

  useEffect(() => {
    if (!open || !["markdown", "text", "json", "table", "docx"].includes(kind)) return;
    const controller = new AbortController();
    setState({ kind: "loading" });
    void (async () => {
      const response = await fetch(url, {
        headers: authHeaders(),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) throw new Error(`File request failed (${response.status})`);
      const maximum = CLIENT_CAPABILITIES.uploads.maxRegularBytes;
      const loaded = await readBoundedResponse(
        response,
        maximum,
        !["docx", "table"].includes(kind)
      );
      const { buffer } = loaded;
      if (kind === "docx" || kind === "table") {
        const html = await parseDocumentPreview(kind, buffer, controller.signal);
        if (controller.signal.aborted) return;
        setState({ kind: "html", value: sanitizePreviewDocument(html) });
        return;
      }
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
      const value =
        kind === "json" && decoded.length <= ATTACHMENT_CODE_PREVIEW_CHAR_LIMIT
          ? (() => {
              try {
                return JSON.stringify(JSON.parse(decoded), null, 2);
              } catch {
                return decoded;
              }
            })()
          : decoded;
      if (controller.signal.aborted) return;
      const preview = attachmentTextPreview(value);
      setState({
        kind: "text",
        value: preview.content,
        truncated: loaded.truncated || preview.truncated,
      });
    })().catch((cause) => {
      if (controller.signal.aborted) return;
      setState({ kind: "error", message: clientErrorMessage(cause, "Preview unavailable") });
    });
    return () => controller.abort();
  }, [kind, open, url]);

  if (kind === "pdf") return <PdfPreview key={url} url={url} />;
  if (kind === "video") {
    return <VideoFilePreview source={mediaSource} fileName={attachment.fileName} />;
  }
  if (kind === "audio") {
    return <AudioFilePreview source={mediaSource} fileName={attachment.fileName} />;
  }
  if (kind === "unknown") {
    return (
      <PreviewStatus
        action={
          <Button
            onClick={() =>
              void downloadAttachments([attachment]).catch((error) =>
                toast.error(clientErrorMessage(error, "Couldn’t download file"))
              )
            }
            size="sm"
            variant="secondary"
          >
            Download
          </Button>
        }
        detail="This file type can’t be previewed. Download it to open it on your computer."
        title="Preview not available"
      />
    );
  }
  if (state.kind === "idle" || state.kind === "loading")
    return (
      <PreviewStatus loading title={kind === "docx" ? "Loading document…" : "Loading file…"} />
    );
  if (state.kind === "error")
    return <PreviewStatus detail={state.message} title="Couldn’t read file" />;
  if (state.kind === "html") {
    return kind === "table" ? (
      <SpreadsheetPreview source={state.value} />
    ) : (
      <ProgressiveHtmlPreview source={state.value} />
    );
  }
  if (kind === "json")
    return <JsonFilePreview value={state.value} fileName={attachment.fileName} />;
  if (/\.html?$/i.test(attachment.fileName) || attachment.mimeType === "text/html")
    return <HtmlFilePreview value={state.value} />;
  if (kind !== "markdown")
    return <TextFilePreview value={state.value} fileName={attachment.fileName} />;
  return (
    <div className="document-flow-preview markdown-file-preview">
      {state.truncated ? (
        <div className="mb-4 rounded-[8px] bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
          Showing the start of this file
        </div>
      ) : null}
      {kind === "markdown" ? (
        <MessageResponse>{state.value}</MessageResponse>
      ) : (
        <pre className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[18px]">
          {state.value}
        </pre>
      )}
    </div>
  );
}

export function FileAttachmentCard({ attachment }: { attachment: AssetRef }) {
  const [open, setOpen] = useState(false);
  const dot = attachment.fileName.lastIndexOf(".");
  const baseName = dot > 0 ? attachment.fileName.slice(0, dot) : attachment.fileName;
  const extension = dot > 0 ? attachment.fileName.slice(dot) : "";

  return (
    <>
      <article
        className="w-[354px] max-w-full rounded-[22px] bg-white shadow-[0_0_0_0.5px_rgba(28,28,28,0.08),0_1px_4px_0_rgba(28,28,28,0.07),0_6px_12px_0_rgba(28,28,28,0.035)] dark:bg-[#1f1f1f] dark:shadow-[0_0_0_0.5px_#f5f5f51f]"
        data-file-attachment-card=""
      >
        {/* As in the reference, every card opens the viewer; a type it can't show
            offers the download there. */}
        <ButtonPrimitive
          aria-label={`Open ${attachment.fileName}`}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[22px] p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
          onClick={() => setOpen(true)}
          type="button"
        >
          <FileGlyph variant={fileGlyphVariant(attachment.fileName)} />
          <span className="flex min-w-0 flex-1 flex-col gap-px">
            <bdi
              dir="ltr"
              className="flex min-w-0 text-[14px] font-medium leading-5 text-[#1c1c1c] dark:text-[#f5f5f5]"
            >
              <span className="truncate">{baseName}</span>
              <span className="shrink-0">{extension}</span>
            </bdi>
            <span className="truncate text-[13px] leading-[18px] text-[#1c1c1cad] dark:text-[#f5f5f5a8]">
              {formatAttachmentSize(attachment.byteSize)}
            </span>
          </span>
        </ButtonPrimitive>
      </article>

      <FileAttachmentPreview attachment={attachment} open={open} onOpenChange={setOpen} />
    </>
  );
}

export function FileAttachmentPreview({
  attachment,
  open,
  onOpenChange,
}: {
  attachment: AssetRef;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const kind = attachmentPreviewKind(attachment);
  if (attachment.kind === "image")
    return (
      <ImageAttachmentPreview
        title={attachment.fileName}
        images={[
          {
            url: api.assetUrl(attachment),
            fileName: attachment.fileName,
            alt: attachment.alt || attachment.fileName,
            width: attachment.width,
            height: attachment.height,
          },
        ]}
        activeIndex={open ? 0 : null}
        onActiveIndexChange={(next) =>
          onOpenChange((typeof next === "function" ? next(open ? 0 : null) : next) !== null)
        }
      />
    );
  return (
    <AttachmentStage
      dark={kind === "video"}
      onOpenChange={onOpenChange}
      open={open}
      title={attachment.fileName}
      actions={
        <>
          <ButtonPrimitive
            aria-label="Download file"
            className="desktop-elevated-control"
            onClick={() =>
              void downloadAttachments([attachment]).catch((error) =>
                toast.error(clientErrorMessage(error, "Couldn’t download file"))
              )
            }
            type="button"
          >
            <Download className="size-4" strokeWidth={1.8} />
          </ButtonPrimitive>
        </>
      }
    >
      <div className="attachment-stage-document bot-scrollbar file-preview-dialog">
        <LoadedDocumentPreview attachment={attachment} kind={kind} open={open} />
      </div>
    </AttachmentStage>
  );
}

export function MessageFileAttachments({ attachments }: { attachments: readonly AssetRef[] }) {
  return (
    <div className="flex max-w-full flex-col gap-1.5">
      {attachments.map((attachment) => (
        <FileAttachmentCard
          attachment={attachment}
          key={`${attachment.assetId}:${attachment.fileName}`}
        />
      ))}
    </div>
  );
}
