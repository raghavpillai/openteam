/**
 * Which tabs are unloaded, and when each was last used by the agent or seen in front, by Chrome target ID.
 *
 * An unloaded (discarded) tab keeps its target ID, address, title and history, and every DevTools
 * connection to it stays open, but it has no page process: a command that needs the page waits
 * forever. Showing the tab loads it again. So everything that talks to pages asks here first.
 */
const unloaded = new Map<string, { title: string }>();
const usedAt = new Map<string, number>();
/** Tabs a new connection loaded again without the agent asking, which the agent has not been told about. */
const reloaded = new Set<string>();
/** Tabs shown only so a script could list them. Chrome stamped each as just used; up to `until`, that stamp is not use. */
const shown = new Map<string, { until: number; usedAt: number }>();

export const markTabUsed = (targetId: string): void => { usedAt.set(targetId, Date.now()); shown.delete(targetId); };
export const tabUsedAt = (targetId: string): number => usedAt.get(targetId) ?? 0;
export const unloadedTab = (targetId: string | undefined): { title: string } | undefined =>
  targetId === undefined ? undefined : unloaded.get(targetId);
export const markTabUnloaded = (targetId: string, title: string): void => { unloaded.set(targetId, { title }); reloaded.delete(targetId); };
/** The tab has its page back, or is gone. */
export const markTabLoaded = (targetId: string): void => { unloaded.delete(targetId); };
/** An unloaded tab got its page back without the agent going to it. */
export const markTabReloaded = (targetId: string): void => { unloaded.delete(targetId); reloaded.add(targetId); };
/** Whether the tab was loaded again behind the agent's back. Asked once: the agent is told now. */
export const takeTabReloaded = (targetId: string): boolean => reloaded.delete(targetId);
/** A tab shown only in passing goes back to when it was last really used. */
export const restoreTabUse = (targetId: string, lastUsedAt: number): void => {
  if (lastUsedAt) usedAt.set(targetId, lastUsedAt); else usedAt.delete(targetId);
  shown.set(targetId, { until: Date.now(), usedAt: lastUsedAt });
};
/** When Chrome says the tab was last shown, less a showing that was not use. */
export const tabShownAt = (targetId: string, lastAccessed: number): number => {
  const passing = shown.get(targetId);
  return passing && lastAccessed <= passing.until ? passing.usedAt : lastAccessed;
};
export const unloadedTabIds = (): string[] => [...unloaded.keys()];
export const forgetTab = (targetId: string): void => { unloaded.delete(targetId); usedAt.delete(targetId); reloaded.delete(targetId); shown.delete(targetId); };
/** Every tab something is remembered about. */
export const knownTabIds = (): string[] => [...new Set([...unloaded.keys(), ...usedAt.keys(), ...reloaded, ...shown.keys()])];
