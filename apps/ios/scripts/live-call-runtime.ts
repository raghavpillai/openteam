/**
 * What the Live call engine expects of a browser and a bare JavaScript engine doesn't have. The iOS app runs the
 * engine in JavaScriptCore, in its own process, so a call never depends on a web view being kept awake; native gives
 * it two functions (`__openteamPost`, `__openteamTimer`) and this file builds the rest on them.
 *
 * Imported first by live-call.ts, so everything here exists before the engine loads.
 */
declare const __openteamTimer: (id: number, ms: number) => void;

const scope = globalThis as any;

// Timers: native only knows "call me back in this long"; what runs then is kept here.
const timers = new Map<number, { run: () => void; every?: number }>();
let nextTimer = 0;
const schedule = (run: (...args: unknown[]) => void, ms: unknown, args: unknown[], repeat: boolean) => {
  const id = ++nextTimer;
  const delay = Math.max(0, Number(ms) || 0);
  timers.set(id, { run: () => run(...args), ...(repeat ? { every: Math.max(1, delay) } : {}) });
  __openteamTimer(id, repeat ? Math.max(1, delay) : delay);
  return id;
};
scope.setTimeout = (run: () => void, ms?: number, ...args: unknown[]) => schedule(run, ms, args, false);
scope.setInterval = (run: () => void, ms?: number, ...args: unknown[]) => schedule(run, ms, args, true);
scope.clearTimeout = scope.clearInterval = (id: number) => void timers.delete(id);
/** Native calls this when a timer is due. */
scope.__openteamFire = (id: number) => {
  const timer = timers.get(id);
  if (!timer) return;
  // An interval is set going again before it runs, so one that throws still comes round.
  if (timer.every === undefined) timers.delete(id);
  else __openteamTimer(id, timer.every);
  timer.run();
};

if (typeof scope.DOMException === "undefined") {
  scope.DOMException = class DOMException extends Error {
    constructor(message = "", name = "Error") {
      super(message);
      this.name = name;
    }
  };
}

if (typeof scope.AbortController === "undefined") {
  type Listener = (event: { type: "abort"; target: unknown }) => void;
  class Signal {
    aborted = false;
    reason: unknown = undefined;
    onabort: Listener | null = null;
    private listeners = new Set<Listener>();
    addEventListener(type: string, listener: Listener) {
      if (type === "abort") this.listeners.add(listener);
    }
    removeEventListener(type: string, listener: Listener) {
      if (type === "abort") this.listeners.delete(listener);
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    /** For the controller. */
    fire(reason: unknown) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason ?? new scope.DOMException("Aborted", "AbortError");
      const event = { type: "abort" as const, target: this };
      for (const listener of [this.onabort, ...this.listeners]) {
        try {
          listener?.(event);
        } catch {}
      }
      this.listeners.clear();
    }
  }
  scope.AbortSignal = Signal;
  scope.AbortController = class AbortController {
    signal = new Signal();
    abort(reason?: unknown) {
      this.signal.fire(reason);
    }
  };
}

if (typeof scope.TextEncoder === "undefined") {
  scope.TextEncoder = class TextEncoder {
    encode(text = "") {
      const bytes = unescape(encodeURIComponent(text));
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i);
      return out;
    }
  };
}

if (typeof scope.URLSearchParams === "undefined") {
  scope.URLSearchParams = class URLSearchParams {
    private pairs: [string, string][];
    constructor(init: Record<string, string> = {}) {
      this.pairs = Object.entries(init).map(([key, value]) => [key, String(value)]);
    }
    toString() {
      const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
      return this.pairs.map(([key, value]) => `${encode(key)}=${encode(value)}`).join("&");
    }
  };
}

if (typeof scope.performance === "undefined") {
  const origin = Date.now();
  scope.performance = { now: () => Date.now() - origin };
}

if (typeof scope.console === "undefined") {
  const quiet = () => {};
  scope.console = { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet };
}

export {};
