/** The user-form card's motion, played only on the device that answered it.

    Submit seals the form: the characters typed into each field lift out as beads
    and run together into one drop of ink, which breathes while the page is
    filled. Once that is confirmed the drop winds up and arcs into the key tile.
    The tile takes the hit, the key turns as if in a lock, green floods it with a
    wobbling surface and splashes, and a check pops out of it. Meanwhile the form
    folds down into its receipt, which is written in behind.

    Dismiss and "Do it on the computer" are the quiet version: the characters
    evaporate, and the form folds into its receipt. A submit that fails gives the
    drop back: it splits into beads that settle back into the fields.

    Loaded on the first press so it stays out of startup. Values are never read
    beyond their length, and never written anywhere. */

type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };

// From the press: the beads take the characters' places, spring apart, and are drawn together.
const BEAD_IN = 60;
const SPREAD = 130;
const SPREAD_BY = 1.6;
const GATHER = 210;
const DROP_IN = 330;
/** The drop is whole by now; a fast answer waits for it. */
const HOLD = 520;
// From the confirmation.
const WIND = 100;
const HIT = 360;
const GHOST = { delay: 60, duration: 240 };
const CLOSE = { delay: 170, duration: 290 };
const FLOOD = 260;
const TURN = 110;
const CHECK = 220;
const COPY = { delay: HIT + 30, duration: 260 };
const PILL = { delay: HIT + 130, duration: 300 };
const END = HIT + 30 + TURN + CHECK + 40;
// A fold, from the confirmation.
const FOLD = {
  ghost: 150,
  close: { delay: 40, duration: 280 },
  copy: { delay: 170, duration: 240 },
};
const FOLD_END = FOLD.copy.delay + FOLD.copy.duration + 20;
const BLOB = 20;
const STEPS = 14;
/** The strand trails the head by this long. */
const CLING = 55;
const LAUNCH = [0.45, 0, 0.75, 0.35] as const;
const SPRING = "cubic-bezier(0.3, 1.45, 0.5, 1)";
const FOLDING = "cubic-bezier(0.6, 0, 0.3, 1)";

const goo = `<svg aria-hidden="true" width="0" height="0" style="position:absolute"><filter id="user-form-goo" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" stdDeviation="3.2"/><feColorMatrix values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 20 -8"/></filter></svg>`;

function curve([x1, y1, x2, y2]: readonly [number, number, number, number]) {
  const axis = (a: number, b: number, s: number) =>
    3 * (1 - s) ** 2 * s * a + 3 * (1 - s) * s * s * b + s ** 3;
  return (time: number) => {
    let low = 0;
    let high = 1;
    for (let pass = 0; pass < 20; pass++) {
      const middle = (low + high) / 2;
      if (axis(x1, x2, middle) < time) low = middle;
      else high = middle;
    }
    return axis(y1, y2, high);
  };
}
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const at = (point: Point, angle: number, along: number, across = along) =>
  `translate(${point.x}px, ${point.y}px) rotate(${angle}rad) scale(${along / BLOB}, ${across / BLOB})`;

export type Seal = {
  /** Resolves once the drop is whole (or at once for an evaporation). */
  ready: () => Promise<void>;
  /** Copies the form as it looks now, to fade out over the receipt. Call before the swap. */
  capture: () => void;
  /** After the receipt has replaced the form: fly into the tile (`sealed`) or fold. */
  land: (sealed: boolean, done: () => void) => void;
  /** The answer failed: the characters go back into their fields. */
  revert: (done: () => void) => void;
  cancel: () => void;
};

/** Starts on the press. `seal` gathers the characters into a drop; otherwise they evaporate. */
export function press(card: HTMLElement, seal: boolean): Seal {
  const screen = card.getBoundingClientRect();
  const zoom = screen.width / card.offsetWidth || 1;
  const local = (element: Element): Box => {
    const box = element.getBoundingClientRect();
    const origin = card.getBoundingClientRect();
    return {
      x: (box.left - origin.left) / zoom,
      y: (box.top - origin.top) / zoom,
      width: box.width / zoom,
      height: box.height / zoom,
    };
  };
  const styles = getComputedStyle(card);
  const ink = styles.getPropertyValue("--permission-text").trim();
  const green = styles.getPropertyValue("--user-form-green").trim();

  const layer = document.createElement("div");
  layer.className = "user-form-seal";
  layer.setAttribute("aria-hidden", "true");
  layer.innerHTML = `${goo}<div class="user-form-seal-ghost"></div><div class="user-form-seal-goo"></div>`;
  const ghostLayer = layer.children[1] as HTMLElement;
  const gooLayer = layer.children[2] as HTMLElement;
  card.append(layer);
  const animations: Animation[] = [];
  const play = (element: Element, frames: Keyframe[], options: KeyframeAnimationOptions) => {
    const animation = element.animate(frames, options);
    animations.push(animation);
    return animation;
  };
  const blob = (fill = ink, parent = gooLayer) => {
    const element = document.createElement("span");
    element.className = "user-form-seal-blob";
    element.style.backgroundColor = fill;
    parent.append(element);
    return element;
  };

  // Where each typed character sits: one bead per character, up to a dozen a field.
  const measure = document.createElement("canvas").getContext("2d");
  const points: Array<{ point: Point; size: number }> = [];
  // The leftmost a bead may spread to: inside the first field's text.
  let left0 = Number.POSITIVE_INFINITY;
  for (const input of card.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input.permission-input, textarea.permission-input"
  )) {
    const length = input.value.length;
    if (!length) continue;
    const box = local(input);
    const style = getComputedStyle(input);
    const left =
      box.x + Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.borderLeftWidth);
    let width = length * 7;
    if (measure) {
      measure.font = style.font;
      // A password shows bullets; other text is spread across what it occupies.
      width =
        input.type === "password"
          ? measure.measureText("•".repeat(length)).width
          : measure.measureText(input.value).width;
    }
    width = Math.min(width, box.width - (left - box.x) - 10);
    left0 = Math.min(left0, left);
    const count = Math.min(length, 12);
    const y = input instanceof HTMLTextAreaElement ? box.y + 18 : box.y + box.height / 2;
    for (let index = 0; index < count; index++)
      points.push({
        point: { x: left + ((index + 0.5) / count) * width, y },
        size: input.type === "password" ? 4.6 : 3.6,
      });
  }
  card.dataset.seal = "held";

  const middle = points.reduce((total, bead) => total + bead.point.x, 0) / (points.length || 1);
  // Spread apart, the beads would leave the field on the left; the whole spread
  // moves right instead, and the drop forms in its middle.
  const shift = Math.max(
    0,
    left0 + 3 - (middle + ((points[0]?.point.x ?? middle) - middle) * SPREAD_BY)
  );
  const first = points[0];
  const center = first ? { x: middle + shift, y: first.point.y } : null;
  // The drop: a little heavier for longer secrets.
  const size = 16 + Math.min(6, points.length * 0.5);
  let drop: HTMLElement | null = null;
  let breathing: Animation | null = null;
  // Each bead is drawn crisp while it stands for its character, then in the goo
  // once it is pulled toward the others, so they neck and run together.
  const crispLayer = document.createElement("div");
  crispLayer.className = "user-form-seal-beads";
  layer.append(crispLayer);
  const stagger = Math.min(10, 70 / Math.max(1, points.length - 1));
  const beads = points.map(({ point, size: dot }, index) => {
    const crisp = blob(ink, crispLayer);
    const hop = BEAD_IN + index * stagger;
    if (seal && center) {
      // They spring apart and up, the middle ones highest, as if breathed out...
      const reach =
        (point.x - middle) / Math.max(1, Math.abs((points.at(-1)?.point.x ?? middle) - middle));
      const spread = {
        x: center.x + (point.x - middle) * SPREAD_BY,
        y: point.y - 5 - 2.5 * (1 - Math.abs(reach)),
      };
      const free = hop + SPREAD;
      play(
        crisp,
        [
          { offset: 0, opacity: 0, transform: at(point, 0, dot * 0.6) },
          {
            offset: BEAD_IN / free,
            opacity: 1,
            transform: at(point, 0, dot),
            easing: "cubic-bezier(0.2, 0.9, 0.25, 1.25)",
          },
          { offset: 1, opacity: 1, transform: at(spread, 0, dot * 1.15) },
        ].filter(
          (frame, step, all) =>
            step === 0 || (frame.offset as number) > (all[step - 1]?.offset as number)
        ),
        { duration: free, fill: "forwards" }
      );
      play(crisp, [{ opacity: 0 }, { opacity: 0 }], { delay: free, duration: 1, fill: "forwards" });
      // ...then drawn in, accelerating, swelling as they meet.
      const goo = blob();
      goo.style.opacity = "0";
      play(
        goo,
        [
          {
            opacity: 1,
            transform: at(spread, 0, dot * 1.6),
            easing: "cubic-bezier(0.55, 0, 0.75, 0.4)",
          },
          { opacity: 1, transform: at(center, 0, dot * 2.1), offset: 0.82 },
          { opacity: 1, transform: at(center, 0, 0.01) },
        ],
        { delay: free, duration: GATHER, fill: "forwards" }
      );
      return { point, size: dot, crisp, goo };
    }
    // Evaporating: up and away, a little to either side, thinning to nothing.
    const drift = { x: point.x + ((index % 3) - 1) * 4, y: point.y - 14 - (index % 4) * 2 };
    play(
      crisp,
      [
        { opacity: 0, transform: at(point, 0, dot * 0.6) },
        {
          opacity: 1,
          transform: at(point, 0, dot),
          offset: 0.15,
          easing: "cubic-bezier(0.3, 0, 0.6, 1)",
        },
        { opacity: 0, transform: at(drift, 0, dot * 0.25) },
      ],
      { delay: index * 14, duration: 360, fill: "both" }
    );
    return { point, size: dot, crisp, goo: null };
  });
  if (seal && center) {
    drop = blob();
    // The drop forms under the first beads to arrive, with a little overshoot.
    play(
      drop,
      [
        { opacity: 0, transform: at(center, 0, 0.01) },
        { opacity: 1, transform: at(center, 0, size * 0.55), offset: 0.3 },
        {
          opacity: 1,
          transform: at(center, 0, size * 1.14, size * 0.92),
          offset: 0.72,
          easing: "ease-in-out",
        },
        { opacity: 1, transform: at(center, 0, size) },
      ],
      { delay: DROP_IN, duration: HOLD - DROP_IN, easing: "ease-out", fill: "both" }
    );
    // Waiting: it breathes, wobbling a little out of round.
    const bob = { x: center.x, y: center.y - 1.2 };
    breathing = play(
      drop,
      [
        { transform: at(center, 0, size) },
        { transform: at(bob, 0, size * 1.06, size * 1.02), offset: 0.5 },
        { transform: at(center, 0, size * 1.02, size * 1.07) },
      ],
      {
        delay: HOLD,
        duration: 1300,
        iterations: Number.POSITIVE_INFINITY,
        direction: "alternate",
        easing: "ease-in-out",
      }
    );
  }

  let ghost: HTMLElement | null = null;
  let finished = false;
  let landing = false;
  // Timed on the animation clock rather than with timers, so the steps stay in
  // step with the motion whatever its rate.
  const after = (delay: number, run: () => void) =>
    void play(layer, [], { duration: delay }).finished.then(run, () => {});
  const formed = play(layer, [], { duration: seal && drop ? HOLD : 0 }).finished.then(
    () => {},
    () => {}
  );
  const cleanup = () => {
    finished = true;
    for (const animation of animations) animation.cancel();
    layer.remove();
    delete card.dataset.seal;
    // The flood and the turning key live in the tile; the tile's own done state replaces them.
    for (const part of card.querySelectorAll(".user-form-seal-key, .user-form-seal-fill"))
      part.remove();
  };

  return {
    ready: () => formed,
    capture() {
      // The form as it is, without its values, to fade out over the receipt.
      const form = card.querySelector("form");
      if (!form) return;
      const box = local(form);
      ghost = form.cloneNode(true) as HTMLElement;
      for (const field of ghost.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "input, textarea"
      )) {
        field.value = "";
        field.removeAttribute("value");
        field.removeAttribute("id");
        field.removeAttribute("name");
      }
      for (const element of ghost.querySelectorAll("[id]")) element.removeAttribute("id");
      // It goes as it was while it waited: inert.
      for (const button of ghost.querySelectorAll("button")) button.setAttribute("disabled", "");
      ghost.removeAttribute("aria-labelledby");
      ghost.setAttribute("inert", "");
      Object.assign(ghost.style, {
        position: "absolute",
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        margin: "0",
      });
      ghostLayer.append(ghost);
      card.dataset.formHeight = String(card.offsetHeight);
    },
    land(sealed, done) {
      // Once: a status that changes again while it lands (a later update) doesn't start it over.
      if (landing) return;
      landing = true;
      if (finished) return done();
      const from = Number(card.dataset.formHeight) || card.offsetHeight;
      delete card.dataset.formHeight;
      const to = card.offsetHeight;
      // The title stays where it was; what changes is the line under it.
      const copy = card.querySelector<HTMLElement>(".permission-receipt-copy > .permission-copy");
      const pill = card.querySelector<HTMLElement>(".permission-pill");
      const tile = card.querySelector<HTMLElement>(".permission-receipt .user-form-tile");
      const fly = sealed && drop && tile && center;
      const timing = fly
        ? { close: CLOSE, ghost: GHOST, copy: COPY }
        : { close: FOLD.close, ghost: { delay: 0, duration: FOLD.ghost }, copy: FOLD.copy };

      // The form folds up into its receipt, the drop leading the way.
      if (Math.abs(from - to) > 1)
        play(card, [{ height: `${from}px` }, { height: `${to}px` }], {
          ...timing.close,
          easing: FOLDING,
          fill: "backwards",
        });
      if (ghost)
        play(ghost, [{ opacity: 1 }, { opacity: 0 }], {
          ...timing.ghost,
          easing: "ease-in",
          fill: "forwards",
        });
      const rise: Keyframe[] = [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "none" },
      ];
      if (copy) play(copy, rise, { ...timing.copy, easing: "ease-out", fill: "backwards" });

      if (!fly || !drop) {
        // Nothing to seal: a drop there was gives way as the card closes.
        breathing?.cancel();
        if (drop && center)
          play(
            drop,
            [
              { opacity: 1, transform: at(center, 0, size) },
              { opacity: 1, transform: at(center, 0, size * 1.15, size * 0.9), offset: 0.35 },
              { opacity: 0, transform: at(center, 0, 0.01) },
            ],
            { duration: 200, easing: "ease-in", fill: "forwards" }
          );
        if (pill) play(pill, rise, { ...timing.copy, easing: "ease-out", fill: "backwards" });
        after(FOLD_END, () => {
          cleanup();
          done();
        });
        return;
      }

      // The flight: a short wind-up, then an arc that leaves upward and pours into the tile.
      breathing?.cancel();
      const target = local(tile);
      const end = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
      const start = center;
      const bend = { x: start.x + (end.x - start.x) * 0.1, y: end.y + (start.y - end.y) * 0.15 };
      const launch = curve(LAUNCH);
      const along = (t: number): Point => {
        const u = clamp(t);
        return {
          x: (1 - u) ** 2 * start.x + 2 * (1 - u) * u * bend.x + u * u * end.x,
          y: (1 - u) ** 2 * start.y + 2 * (1 - u) * u * bend.y + u * u * end.y,
        };
      };
      const heading = (t: number) => {
        const a = along(t - 0.02);
        const b = along(t + 0.02);
        return Math.atan2(b.y - a.y, b.x - a.x);
      };
      const flight = HIT - WIND;
      const head: Keyframe[] = [
        { offset: 0, transform: at(start, 0, size), easing: "ease-out" },
        // Wind-up: it squats and dips, gathering itself.
        {
          offset: WIND / HIT,
          transform: at({ x: start.x, y: start.y + 3 }, 0, size * 1.22, size * 0.8),
          easing: "linear",
        },
        ...Array.from({ length: STEPS }, (_, step) => {
          const time = (step + 1) / STEPS;
          const progress = launch(time);
          const speed = clamp(
            (launch(Math.min(1, time + 0.05)) - launch(Math.max(0, time - 0.05))) / 0.1 / 2.2
          );
          // Long and thin with speed, and smaller as it pours into the tile.
          const mass = size * (1 - 0.3 * progress);
          return {
            offset: (WIND + time * flight) / HIT,
            transform: at(
              along(progress),
              heading(progress),
              mass * (1 + 0.9 * speed),
              mass * (1 - 0.36 * speed)
            ),
          };
        }),
      ];
      play(drop, head, { duration: HIT, fill: "forwards" });
      // It turns green as it reaches the tile, and is the tile's green when it lands.
      play(drop, [{ backgroundColor: ink }, { backgroundColor: green }], {
        delay: HIT - 90,
        duration: 80,
        fill: "forwards",
      });
      play(drop, [{ opacity: 1 }, { opacity: 0 }], { delay: HIT, duration: 30, fill: "forwards" });
      // A strand of the same ink: it hangs on at the launch, necks, and is pulled after the head.
      const strand = blob();
      play(
        strand,
        Array.from({ length: STEPS + 1 }, (_, step) => {
          const time = step / STEPS;
          const front = along(launch(time));
          const rear = along(launch(Math.max(0, time - CLING / flight)));
          const length = Math.hypot(front.x - rear.x, front.y - rear.y);
          const middle = { x: (front.x + rear.x) / 2, y: (front.y + rear.y) / 2 };
          return {
            opacity: time < 1 ? 1 : 0,
            transform: at(
              middle,
              Math.atan2(front.y - rear.y, front.x - rear.x) || 0,
              length + size * 0.6,
              size * Math.max(0.2, 0.58 - length / 160)
            ),
          };
        }),
        { delay: WIND, duration: flight + 20, fill: "forwards" }
      );
      // What stays behind for a moment, then snaps back to nothing.
      play(
        blob(),
        [
          { transform: at(start, 0, size * 0.55) },
          { transform: at({ x: start.x, y: start.y + 2 }, 0, 0.01) },
        ],
        {
          delay: WIND + 20,
          duration: 170,
          easing: "cubic-bezier(0.5, 0, 0.6, 1)",
          fill: "forwards",
        }
      );

      // The hit: the card gives a little along the drop's heading...
      const angle = heading(1);
      const nudge = (distance: number) =>
        `translate(${Math.cos(angle) * distance}px, ${Math.sin(angle) * distance}px)`;
      play(
        card,
        [
          { transform: nudge(0) },
          { transform: nudge(1.6), offset: 0.25, easing: "ease-in-out" },
          { transform: nudge(-0.6), offset: 0.6, easing: "ease-in-out" },
          { transform: nudge(0) },
        ],
        { delay: HIT, duration: 260 }
      );
      // ...and the tile squashes against it and springs back.
      play(
        tile,
        [
          { transform: "scale(1)", easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
          { transform: "scale(1.2, 0.84)", offset: 0.2, easing: "ease-in-out" },
          { transform: "scale(0.9, 1.1)", offset: 0.48, easing: "ease-in-out" },
          { transform: "scale(1.04, 0.97)", offset: 0.74, easing: "ease-in-out" },
          { transform: "scale(1)" },
        ],
        { delay: HIT, duration: 340 }
      );
      // Green floods the tile from the bottom; its surface rolls as it rises, and stays.
      const fill = document.createElement("span");
      fill.className = "user-form-seal-fill";
      fill.style.backgroundColor = green;
      tile.prepend(fill);
      play(
        fill,
        [
          {
            transform: "translate(-50%, 0) rotate(0deg)",
            easing: "cubic-bezier(0.25, 0.7, 0.3, 1)",
          },
          { transform: "translate(-50%, -92%) rotate(230deg)" },
        ],
        { delay: HIT - 20, duration: FLOOD, fill: "both" }
      );
      // The key turns over in it, like a key in a lock, and comes round as the check.
      const check = tile.querySelector<SVGElement>("svg");
      const key = ghost?.querySelector<SVGElement>(".user-form-tile svg")?.cloneNode(true) as
        | SVGElement
        | undefined;
      if (key) {
        key.classList.add("user-form-seal-key");
        tile.append(key);
        play(key, [{ color: "#fff" }, { color: "#fff" }], {
          delay: HIT + 30,
          duration: TURN,
          fill: "forwards",
        });
        play(
          key,
          [
            { transform: "scaleY(1)", easing: "cubic-bezier(0.5, 0, 0.9, 0.5)" },
            { transform: "scale(1.1, 0.06)" },
          ],
          { delay: HIT + 30, duration: TURN, fill: "forwards" }
        );
      }
      if (check)
        play(
          check,
          [
            {
              transform: "scale(1.1, 0.06)",
              color: "#fff",
              easing: "cubic-bezier(0.2, 0.9, 0.3, 1.3)",
            },
            { transform: "scale(1)", color: "#fff" },
          ],
          { delay: HIT + 30 + TURN, duration: CHECK, fill: "backwards" }
        );
      // Drops thrown off the top of the tile, arcing out and falling back into it.
      const splash: [number, number, number, number][] = [
        // [angle, reach, size, duration]
        [-2.3, 15, 5.5, 280],
        [-1.6, 20, 7, 330],
        [-0.9, 17, 6, 300],
        [-0.25, 12, 4.5, 250],
      ];
      const lip = { x: end.x, y: target.y + 6 };
      for (const [direction, reach, drip, duration] of splash) {
        const frames = Array.from({ length: 9 }, (_, step) => {
          const time = step / 8;
          const out = reach * (1 - (1 - time) ** 2.4);
          const point = {
            x: lip.x + Math.cos(direction) * out,
            y: lip.y + Math.sin(direction) * out + 20 * time * time,
          };
          return { opacity: 1, transform: at(point, 0, drip * (1 - time ** 1.5)) };
        });
        const drop = blob(green);
        drop.style.opacity = "0";
        play(drop, frames, { delay: HIT, duration, fill: "forwards" });
      }
      if (pill)
        play(
          pill,
          [
            { opacity: 0, transform: "scale(0.6)" },
            { opacity: 1, transform: "scale(1.06)", offset: 0.55 },
            { opacity: 1, transform: "scale(1)" },
          ],
          { ...PILL, easing: SPRING, fill: "backwards" }
        );
      after(END, () => {
        cleanup();
        done();
      });
    },
    revert(done) {
      if (finished) return done();
      // The drop splits back into beads, which settle into the fields; then the text returns.
      breathing?.cancel();
      if (drop && center)
        play(drop, [{ transform: at(center, 0, size) }, { transform: at(center, 0, 0.01) }], {
          duration: 180,
          easing: "ease-in",
          fill: "forwards",
        });
      beads.forEach((bead, index) => {
        bead.goo?.remove();
        for (const animation of bead.crisp.getAnimations()) animation.cancel();
        play(
          bead.crisp,
          [
            { opacity: 1, transform: at(center ?? bead.point, 0, bead.size * 0.6) },
            { opacity: 1, transform: at(bead.point, 0, bead.size), offset: 0.75 },
            { opacity: 0, transform: at(bead.point, 0, bead.size) },
          ],
          {
            delay: index * 8,
            duration: 320,
            easing: "cubic-bezier(0.3, 1.3, 0.5, 1)",
            fill: "both",
          }
        );
      });
      after(200, () => delete card.dataset.seal);
      after(340 + beads.length * 8, () => {
        cleanup();
        done();
      });
    },
    cancel: cleanup,
  };
}
