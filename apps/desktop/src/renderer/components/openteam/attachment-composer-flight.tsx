import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

export type Flight = {
  key: number;
  text: string;
  /** Bubble origin relative to the composer at the moment of sending. */
  left: number;
  top: number;
  height: number;
  width: number;
};

/**
 * One sent message: it pulls out of the composer through a goo neck, snaps free
 * (leaving a satellite droplet behind), turns the bot's colour, and arcs down into
 * the launcher.
 */
export default function SentFlight({
  flight,
  goo,
  fill,
  botColor,
  onLanded,
  onDone,
}: {
  flight: Flight;
  goo: HTMLElement;
  fill: string;
  botColor: string;
  onLanded: (key: number) => void;
  onDone: (key: number) => void;
}) {
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const blobRef = useRef<HTMLSpanElement>(null);
  const dropRef = useRef<HTMLSpanElement>(null);
  const callbacks = useRef({ onLanded, onDone });
  callbacks.current = { onLanded, onDone };

  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    const blob = blobRef.current;
    const drop = dropRef.current;
    if (!bubble || !blob || !drop) return;
    const w = bubble.offsetWidth;
    const h = bubble.offsetHeight;
    // Centres in composer coordinates, y measured up from the composer's bottom.
    const sx = flight.left + w / 2;
    const sy = Math.max(h / 2 + 2, flight.height - flight.top - h / 2);
    const ex = flight.width / 2;
    const ey = 24;
    const dx = ex - sx;
    const apex = Math.max(sy + 84, 132);
    const rise = (share: number) => sy + (apex - sy) * share;
    // The goo layer extends 88px beyond the sides and 24px below the composer.
    const place = (x: number, y: number, inGoo = true) =>
      `translate(calc(${x + (inGoo ? 88 : 0)}px - 50%), calc(${-(y + (inGoo ? 24 : 0))}px + 50%))`;
    const smooth = "cubic-bezier(.33, 0, .25, 1)";
    const fall = "cubic-bezier(.5, 0, .85, .5)";
    type Key = [
      offset: number,
      x: number,
      y: number,
      width: number,
      height: number,
      easing?: string,
    ];
    const keys = (frames: Key[]) =>
      frames.map(([offset, x, y, width, height, easing = smooth]) => ({
        offset,
        transform: place(x, y),
        width: `${width}px`,
        height: `${height}px`,
        easing,
      }));
    const timing = { duration: 1050, fill: "both" as const };
    const animations = [
      blob.animate(
        keys([
          [0, sx, sy, w, h, "cubic-bezier(.3, 0, .2, 1)"],
          [0.1, sx, sy - 4, w * 1.05, h * 0.84],
          [0.3, sx + dx * 0.2, rise(0.72), w * 0.93, h * 1.14],
          [0.44, sx + dx * 0.48, apex, Math.max(44, w * 0.5), Math.max(34, h * 0.92)],
          [0.56, sx + dx * 0.76, apex - 16, 34, 34, fall],
          [0.82, ex, ey + 30, 24, 34],
          [1, ex, ey, 12, 12],
        ]),
        timing
      ),
      blob.animate(
        [
          { offset: 0, backgroundColor: fill },
          { offset: 0.3, backgroundColor: fill },
          { offset: 0.56, backgroundColor: botColor },
          { offset: 1, backgroundColor: botColor },
        ],
        timing
      ),
      drop.animate(
        keys([
          [0, sx, sy - 6, 16, 16],
          [0.26, sx + dx * 0.15, rise(0.44), 22, 24],
          [0.38, sx + dx * 0.24, rise(0.52), 15, 15, fall],
          [0.6, ex - dx * 0.35, 40, 12, 14],
          [0.74, ex - dx * 0.3, 26, 6, 6],
          [1, ex - dx * 0.3, 26, 0, 0],
        ]),
        timing
      ),
      bubble.animate(
        [
          { offset: 0, transform: `${place(sx, sy, false)} scale(1)`, opacity: 1 },
          { offset: 0.1, transform: `${place(sx, sy - 4, false)} scale(1.03, .86)`, opacity: 1 },
          {
            offset: 0.3,
            transform: `${place(sx + dx * 0.2, rise(0.72), false)} scale(.95, 1.08)`,
            opacity: 1,
          },
          {
            offset: 0.43,
            transform: `${place(sx + dx * 0.46, apex, false)} scale(.62)`,
            opacity: 0,
          },
          { offset: 1, transform: `${place(sx + dx * 0.46, apex, false)} scale(.6)`, opacity: 0 },
        ],
        { ...timing, easing: "cubic-bezier(.3, 0, .2, 1)" }
      ),
    ];
    const landed = window.setTimeout(() => callbacks.current.onLanded(flight.key), 880);
    const done = window.setTimeout(() => callbacks.current.onDone(flight.key), 1100);
    return () => {
      window.clearTimeout(landed);
      window.clearTimeout(done);
      for (const animation of animations) animation.cancel();
    };
  }, [flight, fill, botColor]);

  return (
    <>
      {createPortal(
        <>
          <span className="attachment-composer-goo-sent" ref={blobRef} />
          <span className="attachment-composer-goo-sent" ref={dropRef} />
        </>,
        goo
      )}
      <span aria-hidden="true" className="attachment-composer-sent" ref={bubbleRef}>
        <span>{flight.text}</span>
      </span>
    </>
  );
}
