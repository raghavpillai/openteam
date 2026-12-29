import type { BrowserContext, CDPSession, Page } from "playwright-core";

/** A healthy tab answers these exchanges in milliseconds. */
export const TAB_SESSION_MS = 5_000;

/**
 * Runs one short exchange on a temporary debug session for a tab.
 *
 * A tab whose page process has died ("Aw, Snap!") still attaches and still
 * answers browser-side commands, but page-side commands and Playwright's
 * detach neither answer nor fail. So the exchange is time-limited, and the
 * detach is never waited for.
 */
export async function withTabSession<T>(
  context: BrowserContext,
  page: Page,
  exchange: (cdp: CDPSession) => Promise<T>,
  limitMs = TAB_SESSION_MS
): Promise<T> {
  const session = context.newCDPSession(page);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      session.then(exchange),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The tab did not answer in time")), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    void session.then((cdp) => cdp.detach()).catch(() => {});
  }
}
