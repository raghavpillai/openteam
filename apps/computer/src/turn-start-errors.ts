/** The turn cannot start while an earlier one is still ending; the same request can be taken later. */
export class TurnConflictError extends Error {}

/** The turn cannot run as the settings stand: sent again, it would be turned down the same way. */
export class TurnRefusedError extends Error {}

/**
 * What the worker is told when a turn does not start. It fails a 400 for good, with the reason in
 * chat, and offers a 409 or a 500 again. Only a refusal named here is the request's fault. Anything
 * else that stops a turn starting, such as a full disk or a file that cannot be read, is the
 * computer's own trouble and may have passed by the next attempt.
 */
export const turnStartStatus = (error: unknown): 400 | 409 | 500 =>
  error instanceof TurnRefusedError ? 400 : error instanceof TurnConflictError ? 409 : 500;
