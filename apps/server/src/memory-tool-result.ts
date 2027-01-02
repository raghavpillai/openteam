// The reference's UpdateMemory outcomes. Memory is kept off the bot's computer,
// so lookups point to RecallMemory. Structured results stay internal.
export function formatMemoryToolResult(result: Record<string, unknown>): string | Record<string, unknown> {
  if (result.target !== "memory" || !["write", "forget", "replace"].includes(String(result.action))) return result;
  if (typeof result.refused === "string") return `Not saved: ${result.refused}`;
  const label = result.type === "user_profile" ? "shared user memory" : "your memory";
  const note = typeof result.note === "string" ? result.note : undefined;
  if (result.action === "replace") {
    // The fact usually ends its own sentence.
    const fact = String(result.fact);
    const stop = /[.!?]$/.test(fact) ? "" : ".";
    return result.saved
      ? `Corrected in ${label} (${result.type}): ${fact}${stop} ${note ?? "The previous fact is superseded and excluded from current recall."}`
      : `Unchanged in ${label}: ${fact}`;
  }
  if (result.action === "write") {
    if (result.saved) return `Remembered in ${label} (${result.type}${result.path ? ` ${result.path}` : ""}): ${result.fact}`;
    // The short reference is for display only. A mutation still needs the full ID.
    return typeof result.existing_id === "string"
      ? `Not saved: that fact is already recorded in ${label} [id: ${result.existing_id.slice(0, 4)}]. Use RecallMemory list or search for its full id before replacing it. To remove it, call forget with its exact text.`
      : `Not saved: nothing was saved to ${label}. Call RecallMemory to see what is already there.`;
  }
  return result.forgotten
    ? `Forgot from ${label}: ${result.fact}${note ? ` ${note}` : ""}`
    : `Not saved: no fact with exactly that text is recorded in ${label}. Call RecallMemory for the exact wording first.`;
}
