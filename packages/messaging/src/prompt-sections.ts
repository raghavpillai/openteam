/** Stable prompt prefixes with delivery-acknowledged, per-epoch change notes. */
export interface PromptSectionSnapshot {
  render: string;
  compactionEpoch: number;
  announcedRender?: string;
  memoryRevision?: number;
  memoryAudience?: "owner" | "room";
  memoryPriorityKey?: string;
  /** memory only: the other assistants' shared facts last shown, and their fingerprint. */
  otherAgentRender?: string;
  otherAgentFingerprint?: string;
  /** automations only: the <automation_status> reminder last delivered, and the epoch it was delivered in. */
  automationStatus?: { render: string; compactionEpoch: number };
}

export interface AutomationStatusReceipt {
  epoch: number;
  render: string;
}

/** Memory facts pin per epoch with no change notes; only other assistants' shared changes are announced. */
export interface MemoryContextLive {
  audience?: "owner" | "room";
  priorityKey?: string;
  revision?: number;
  facts: string;
  otherAgents?: { render: string; fingerprint: string };
}

export interface MemoryContextReceipt {
  epoch: number;
  render: string;
  previousFingerprint: string;
  otherAgentRender: string;
  otherAgentFingerprint: string;
}

export interface PromptSectionReceipt {
  name: string;
  epoch: number;
  render: string;
  previous: string;
  next: string;
}

const SECTION_LABELS: Record<string, string> = {
  automations: "Routines",
  agent_directory: "Teammates and groups",
  mcp_instructions: "Connector instructions",
};

export function parsePromptSections(value: unknown): Record<string, PromptSectionSnapshot> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, PromptSectionSnapshot> = {};
  for (const [name, candidate] of Object.entries(value)) {
    if ((!Object.hasOwn(SECTION_LABELS, name) && name !== "memory") || !candidate || typeof candidate !== "object")
      continue;
    const entry = candidate as PromptSectionSnapshot;
    if (typeof entry.render !== "string" || !Number.isSafeInteger(entry.compactionEpoch)) continue;
    result[name] = {
      render: entry.render,
      compactionEpoch: entry.compactionEpoch,
      ...(name === "memory" && (entry.memoryAudience === "owner" || entry.memoryAudience === "room") ? { memoryAudience: entry.memoryAudience } : {}),
      ...(name === "memory" && typeof entry.memoryPriorityKey === "string" ? { memoryPriorityKey: entry.memoryPriorityKey } : {}),
      ...(name === "memory" && Number.isSafeInteger(entry.memoryRevision) ? { memoryRevision: entry.memoryRevision } : {}),
      ...(typeof entry.announcedRender === "string"
        ? { announcedRender: entry.announcedRender }
        : {}),
      ...(name === "memory" && typeof entry.otherAgentRender === "string" && typeof entry.otherAgentFingerprint === "string"
        ? { otherAgentRender: entry.otherAgentRender, otherAgentFingerprint: entry.otherAgentFingerprint }
        : {}),
      ...(name === "automations" && typeof entry.automationStatus?.render === "string" &&
        Number.isSafeInteger(entry.automationStatus.compactionEpoch)
        ? { automationStatus: { render: entry.automationStatus.render, compactionEpoch: entry.automationStatus.compactionEpoch } }
        : {}),
    };
  }
  return result;
}

export function preparePromptSections(
  stored: unknown,
  epoch: number,
  live: Record<string, string>
) {
  const snapshots = parsePromptSections(stored);
  const sections: Record<string, string> = {};
  const receipts: PromptSectionReceipt[] = [];
  for (const [name, render] of Object.entries(live)) {
    if (!Object.hasOwn(SECTION_LABELS, name)) throw new Error(`Unknown prompt section ${name}`);
    let snapshot = snapshots[name];
    if (!snapshot || snapshot.compactionEpoch !== epoch) {
      // The last delivered status outlives the section's epoch; prepareAutomationStatus compares epochs.
      snapshot = { render, compactionEpoch: epoch, ...(snapshot?.automationStatus ? { automationStatus: snapshot.automationStatus } : {}) };
      snapshots[name] = snapshot;
    }
    sections[name] = snapshot.render;
    const previous = snapshot.announcedRender ?? snapshot.render;
    // Connector instructions are refreshed at the next summary, as in Grok's
    // stable-prefix path; they do not produce user-role change notes.
    // The routines entry only remembers the delivered <automation_status>, which carries the definitions.
    if (name !== "mcp_instructions" && name !== "automations" && previous !== render) {
      receipts.push({ name, epoch, render: snapshot.render, previous, next: render });
    }
  }
  return { snapshots, sections, receipts, update: renderPromptSectionUpdates(receipts) };
}

/** Pin the memory facts for the epoch, and note when another assistant's shared facts changed since. */
export function prepareMemoryContext(
  snapshots: Record<string, PromptSectionSnapshot>,
  epoch: number,
  live: MemoryContextLive
): { facts: string; changed: boolean; receipt?: MemoryContextReceipt } {
  // Never restore an owner's cached profile into a room, even across upgrades
  // or a delayed preparation with an older revision.
  const pinned = snapshots.memory?.memoryAudience === live.audience ? snapshots.memory : undefined;
  // A delayed preparation must not overwrite a newer correction or summary,
  // nor replace its shared-memory delivery bookkeeping with older data.
  if (pinned && (pinned.compactionEpoch > epoch ||
      (pinned.memoryRevision !== undefined && live.revision !== undefined && pinned.memoryRevision > live.revision)))
    return { facts: pinned.render, changed: false };
  const other = live.otherAgents;
  if (!pinned || pinned.compactionEpoch !== epoch || pinned.memoryRevision !== live.revision || pinned.memoryPriorityKey !== live.priorityKey) {
    snapshots.memory = {
      render: live.facts,
      compactionEpoch: epoch,
      ...(live.audience ? {memoryAudience:live.audience} : {}),
      ...(live.priorityKey ? {memoryPriorityKey:live.priorityKey} : {}),
      ...(live.revision !== undefined ? { memoryRevision: live.revision } : {}),
      ...(other ? { otherAgentRender: other.render, otherAgentFingerprint: other.fingerprint } : {}),
    };
    return { facts: live.facts, changed: false };
  }
  if (!other) return { facts: pinned.render, changed: false };
  if (pinned.otherAgentRender === undefined || pinned.otherAgentFingerprint === undefined) {
    snapshots.memory = { ...pinned, otherAgentRender: other.render, otherAgentFingerprint: other.fingerprint };
    return { facts: pinned.render, changed: false };
  }
  if (pinned.otherAgentRender === other.render && pinned.otherAgentFingerprint === other.fingerprint)
    return { facts: pinned.render, changed: false };
  return {
    facts: pinned.render,
    changed: pinned.otherAgentFingerprint !== other.fingerprint && pinned.otherAgentRender !== other.render,
    receipt: {
      epoch,
      render: pinned.render,
      previousFingerprint: pinned.otherAgentFingerprint,
      otherAgentRender: other.render,
      otherAgentFingerprint: other.fingerprint,
    },
  };
}

/** The status reminder goes out only when it differs from the one still in context, as in the reference. */
export function prepareAutomationStatus(
  snapshots: Record<string, PromptSectionSnapshot>,
  epoch: number,
  live: string | null,
  cleared: string
): { note: string | null; receipt?: AutomationStatusReceipt } {
  const seen = snapshots.automations?.automationStatus;
  const inContext = seen?.compactionEpoch === epoch;
  const note = live !== null
    ? inContext && seen?.render === live ? null : live
    : seen === undefined || (inContext && seen.render === cleared) ? null : cleared;
  return note === null ? { note } : { note, receipt: { epoch, render: note } };
}

export function acknowledgeAutomationStatus(snapshots: Record<string, PromptSectionSnapshot>, receipt: AutomationStatusReceipt) {
  const current = snapshots.automations;
  if (current) snapshots.automations = { ...current, automationStatus: { render: receipt.render, compactionEpoch: receipt.epoch } };
  return snapshots;
}

export function acknowledgeMemoryContext(stored: unknown, receipt: MemoryContextReceipt) {
  const snapshots = parsePromptSections(stored);
  const current = snapshots.memory;
  if (
    current?.compactionEpoch === receipt.epoch &&
    current.render === receipt.render &&
    current.otherAgentFingerprint === receipt.previousFingerprint
  ) {
    snapshots.memory = {
      ...current,
      otherAgentRender: receipt.otherAgentRender,
      otherAgentFingerprint: receipt.otherAgentFingerprint,
    };
  }
  return snapshots;
}

export function acknowledgePromptSections(
  stored: unknown,
  receipts: readonly PromptSectionReceipt[]
) {
  const snapshots = parsePromptSections(stored);
  for (const receipt of receipts) {
    const current = snapshots[receipt.name];
    if (current?.compactionEpoch !== receipt.epoch || current.render !== receipt.render) continue;
    if ((current.announcedRender ?? current.render) !== receipt.previous) continue;
    snapshots[receipt.name] = { ...current, announcedRender: receipt.next };
  }
  return snapshots;
}

function renderPromptSectionUpdates(
  receipts: readonly PromptSectionReceipt[]
): string | null {
  if (!receipts.length) return null;
  return [
    "<instructions_update>",
    'These parts of your instructions changed since they were rendered. The copy above keeps the earlier version until your context is next summarized. A section marked "(changed lines only)" lists only the lines added (+) or removed (-) relative to that earlier version; any other section is shown in full and replaces it:',
    "",
    receipts.map(renderSectionUpdate).join("\n\n"),
    "</instructions_update>",
  ].join("\n");
}

function renderSectionUpdate({ name, previous, next }: PromptSectionReceipt): string {
  const heading = `## ${SECTION_LABELS[name]}`;
  if (!next) return `${heading}\n(This section is now empty.)`;
  const replacement = `${heading}\n${next}`;
  if (!previous) return replacement;
  const before = previous.split("\n"),
    after = next.split("\n");
  // Match the reference's bounded LCS diff, including deletion-first ties.
  // Large sections and edits longer than a replacement stay full replacements.
  if (before.length * after.length > 250_000) return replacement;
  const lcs = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      lcs[i]![j] =
        before[i] === after[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const edits: string[] = [];
  let i = 0,
    j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) edits.push(`- ${before[i++]}`);
    else edits.push(`+ ${after[j++]}`);
  }
  for (; i < before.length; i++) edits.push(`- ${before[i]}`);
  for (; j < after.length; j++) edits.push(`+ ${after[j]}`);
  return edits.length >= after.length
    ? replacement
    : [`${heading} (changed lines only)`, ...edits].join("\n");
}
