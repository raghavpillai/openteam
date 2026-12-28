const RECENT_LIMIT = 8;
const recent: Array<{ at: number; route: string }> = [];

/** The reason Bun gives `request.signal` when the client goes away before its response. */
export const isClientDisconnect = (reason: unknown): boolean =>
  typeof reason === "object" && reason !== null &&
  (reason as { name?: unknown }).name === "AbortError" &&
  (reason as { message?: unknown }).message === "The connection was closed.";

/** The abort reason carries no stack, so the last few dropped requests are the only lead to its origin. */
export function noteClientDisconnects(request: Request, path: string): void {
  request.signal.addEventListener("abort", () => {
    if (!isClientDisconnect(request.signal.reason)) return;
    recent.push({ at: Date.now(), route: `${request.method} ${path}` });
    if (recent.length > RECENT_LIMIT) recent.shift();
  }, { once: true });
}

/**
 * One client hanging up must not stop the server for everyone. Anything else left unhandled is
 * a fault of ours and still stops the process, as it did before this handler existed.
 */
export function handleUnhandledRejections(exit: (code: number) => void = (code) => process.exit(code)): void {
  process.on("unhandledRejection", (reason) => {
    if (isClientDisconnect(reason)) {
      const now = Date.now();
      console.error(
        "A client disconnected and a promise tied to its request had no handler; the server keeps running.",
        { recentDisconnects: recent.map(({ at, route }) => `${route} (${now - at} ms ago)`) }
      );
      return;
    }
    console.error("Unhandled rejection; stopping the server.", reason);
    exit(1);
  });
}
