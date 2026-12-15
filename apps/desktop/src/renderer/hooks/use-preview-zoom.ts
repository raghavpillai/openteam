import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

type Point = { x: number; y: number };

export function usePreviewZoom(min: number, max: number, enabled = true) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const anchor = useRef<{ content: Point; client: Point } | null>(null);

  const changeZoom = useCallback(
    (factor: number, from?: Point, to = from) => {
      const scroll = scrollRef.current;
      const content = contentRef.current;
      if (!scroll || !content) return;
      const bounds = scroll.getBoundingClientRect();
      const center = {
        x: bounds.left + scroll.clientWidth / 2,
        y: bounds.top + scroll.clientHeight / 2,
      };
      const origin = from ?? center;
      const target = to ?? center;
      const next = Math.min(max, Math.max(min, zoom * factor));
      if (next === zoom) {
        scroll.scrollLeft += origin.x - target.x;
        scroll.scrollTop += origin.y - target.y;
        return;
      }
      const rect = content.getBoundingClientRect();
      anchor.current = {
        content: { x: (origin.x - rect.left) / zoom, y: (origin.y - rect.top) / zoom },
        client: target,
      };
      setZoom(next);
    },
    [min, max, zoom]
  );

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const saved = anchor.current;
    if (!scroll || !content || !saved) return;
    anchor.current = null;
    const rect = content.getBoundingClientRect();
    scroll.scrollLeft += rect.left + saved.content.x * zoom - saved.client.x;
    scroll.scrollTop += rect.top + saved.content.y * zoom - saved.client.y;
  }, [zoom]);

  const change = useRef(changeZoom);
  useLayoutEffect(() => {
    change.current = changeZoom;
  }, [changeZoom]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !enabled) return;
    const apply = (factor: number, from: Point, to?: Point) => {
      // Commit each input before the next delta reads the scale and geometry.
      flushSync(() => change.current(factor, from, to));
    };
    const wheel = (event: WheelEvent) => {
      // Chromium exposes trackpad pinches as Ctrl+wheel.
      if (!event.ctrlKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1;
      apply(Math.exp((-event.deltaY * unit) / 100), { x: event.clientX, y: event.clientY });
    };

    let pinch: { distance: number; center: Point } | null = null;
    const touch = (event: TouchEvent) => {
      const touches = Array.from(event.touches).filter((touch) =>
        scroll.contains(touch.target as Node)
      );
      const [first, second] = touches;
      if (!first || !second || touches.length !== 2) {
        pinch = null;
        return;
      }
      event.preventDefault();
      const next = {
        distance: Math.max(
          1,
          Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY)
        ),
        center: {
          x: (first.clientX + second.clientX) / 2,
          y: (first.clientY + second.clientY) / 2,
        },
      };
      if (pinch && event.type === "touchmove") {
        apply(next.distance / pinch.distance, pinch.center, next.center);
      }
      pinch = next;
    };
    const cancelTouch = () => {
      pinch = null;
    };

    // Safari delivers trackpad pinches as gesture events instead of Ctrl+wheel.
    let gestureScale = 1;
    const startGesture = (event: Event) => {
      event.preventDefault();
      gestureScale = 1;
    };
    const updateGesture = (event: Event) => {
      if (pinch) return;
      const { clientX, clientY, scale } = event as MouseEvent & { scale: number };
      if (!(scale > 0)) return;
      event.preventDefault();
      apply(scale / gestureScale, { x: clientX, y: clientY });
      gestureScale = scale;
    };

    scroll.addEventListener("wheel", wheel, { passive: false });
    scroll.addEventListener("touchstart", touch, { passive: false });
    scroll.addEventListener("touchmove", touch, { passive: false });
    scroll.addEventListener("touchend", cancelTouch);
    scroll.addEventListener("touchcancel", cancelTouch);
    scroll.addEventListener("gesturestart", startGesture);
    scroll.addEventListener("gesturechange", updateGesture);
    return () => {
      scroll.removeEventListener("wheel", wheel);
      scroll.removeEventListener("touchstart", touch);
      scroll.removeEventListener("touchmove", touch);
      scroll.removeEventListener("touchend", cancelTouch);
      scroll.removeEventListener("touchcancel", cancelTouch);
      scroll.removeEventListener("gesturestart", startGesture);
      scroll.removeEventListener("gesturechange", updateGesture);
    };
  }, [enabled]);

  return { zoom, changeZoom, scrollRef, contentRef };
}
