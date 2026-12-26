/**
 * Which tabs are unloaded, and when each was last used by the agent or seen in front, by Chrome target ID.
 *
 * An unloaded (discarded) tab keeps its target ID, address, title and history, and every DevTools
 * connection to it stays open, but it has no page process: a command that needs the page waits
 * forever. Showing the tab loads it again. So everything that talks to pages asks here first.
 */
const unloaded = new Map<string, { title: string }>();
const usedAt = new Map<string, number>();

export const markTabUsed = (targetId: string): void => { usedAt.set(targetId, Date.now()); };
export const tabUsedAt = (targetId: string): number => usedAt.get(targetId) ?? 0;
export const unloadedTab = (targetId: string | undefined): { title: string } | undefined =>
  targetId === undefined ? undefined : unloaded.get(targetId);
export const markTabUnloaded = (targetId: string, title: string): void => { unloaded.set(targetId, { title }); };
/** The tab has its page back, or is gone. */
export const markTabLoaded = (targetId: string): void => { unloaded.delete(targetId); };
export const unloadedTabIds = (): string[] => [...unloaded.keys()];
export const forgetTab = (targetId: string): void => { unloaded.delete(targetId); usedAt.delete(targetId); };
/** Every tab something is remembered about. */
export const knownTabIds = (): string[] => [...new Set([...unloaded.keys(), ...usedAt.keys()])];
