// Keep the outgoing trajectory in sync with iOS SendScrollMotion. Advance by
// displayed frames so a delayed render never becomes a large catch-up jump.
const duration = 0.3;
const ease = (distance: number, elapsed: number, seconds: number) => {
  const t = Math.min(1, elapsed / seconds);
  return {
    offset: distance * t * t * (3 - 2 * t),
    velocity: (distance * 6 * t * (1 - t)) / seconds,
    settled: t >= 1,
  };
};

export function sendScrollMotion(origin: number, destination: number) {
  let elapsed = 0;
  let addition: { height: number; start: number } | undefined;
  return (dt: number, target: number) => {
    const change = target - destination - (addition?.height ?? 0);
    if (Math.abs(change) > 0.5) {
      if (elapsed <= 1 / 60) destination = target;
      else {
        // Ease in the activity row without restarting the original movement.
        // Leave reversals, larger resizes and repeated changes to the spring.
        if (addition || destination <= origin || change < 0 || change > 80) return null;
        addition = { height: change, start: elapsed };
      }
    }
    elapsed += Math.min(dt, 1 / 60);
    const sample = ease(destination - origin, elapsed, duration);
    sample.offset += origin;
    if (addition) {
      const extra = ease(addition.height, elapsed - addition.start, Math.max(0.16, duration - addition.start));
      sample.offset += extra.offset;
      sample.velocity += extra.velocity;
      sample.settled &&= extra.settled;
    }
    if (sample.settled) sample.offset = target;
    return sample;
  };
}
