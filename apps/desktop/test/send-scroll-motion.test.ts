import { expect, test } from "bun:test";
import { sendScrollMotion } from "../src/renderer/lib/send-scroll-motion";

test("outgoing messages follow the iOS 300 ms trajectory at 60 and 120 Hz", () => {
  for (const fps of [60, 120]) {
    const step = sendScrollMotion(100, 148);
    for (let frame = 1; frame <= fps * 0.3; frame++) {
      const t = frame / (fps * 0.3);
      const sample = step(1 / fps, 148)!;
      expect(sample.offset).toBeCloseTo(100 + 48 * t * t * (3 - 2 * t), 3);
      expect(sample.settled).toBe(t === 1);
    }
  }
});

test("a stall and late activity row do not cause a jump or reversal", () => {
  for (const delay of [3, 14, 17]) {
    const step = sendScrollMotion(320, 416);
    let last = 320;
    for (let i = 0; i < 30; i++) {
      const target = i < delay ? 416 : 456;
      const next = step(i === 9 ? 0.1 : 1 / 60, target)!;
      expect(next.offset).toBeGreaterThanOrEqual(last);
      expect(next.offset).toBeLessThanOrEqual(target);
      expect(next.offset - last).toBeLessThan(12);
      last = next.offset;
      if (next.settled) break;
    }
    expect(last).toBe(456);
  }
});

test("reversals, large resizes and repeated changes hand off to the spring", () => {
  for (const targets of [[35], [300], [136, 156]]) {
    const step = sendScrollMotion(0, 96);
    for (let i = 0; i < 6; i++) step(1 / 60, 96);
    for (const target of targets.slice(0, -1)) expect(step(1 / 60, target)).not.toBeNull();
    expect(step(1 / 60, targets.at(-1)!)).toBeNull();
  }
});
