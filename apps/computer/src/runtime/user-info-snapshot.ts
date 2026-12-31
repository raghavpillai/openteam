interface SessionLog {
  getEntries(): ReadonlyArray<{ type: string; customType?: string; data?: unknown }>;
  appendCustomEntry(customType: string, data?: unknown): unknown;
}

interface Snapshot {
  epoch: number;
  base: string;
  catalog: string | null;
  announced: string;
}

const ENTRY = "openteam-user-info-snapshot";

// The server escapes fact text and places this block immediately after user_info.
// Keep the surrounding environment and catalog frozen, but take memory from the
// current authorized request even across a restart within one compaction epoch.
// Only the block directly after the first user_info counts: the same markup
// later in the text is content, and must stay where it is.
const USER_INFO_END = "</user_info>";
const memoryBlock = /^\n\n<memory_context>[\s\S]*?<\/memory_context>(?=\n\n|$)/;
function splitMemory(text: string): { rest: string; memory: string } {
  const end = text.indexOf(USER_INFO_END) + USER_INFO_END.length;
  if (end < USER_INFO_END.length) return { rest: text, memory: "" };
  const memory = text.slice(end).match(memoryBlock)?.[0] ?? "";
  return { rest: text.slice(0, end) + text.slice(end + memory.length), memory };
}
const withoutMemory = (text: string) => splitMemory(text).rest;

/** Prior versions also appended full snapshots to durable catalog reminders. */
export function refreshLegacyCatalogMessage<
  T extends { role?: string; customType?: unknown; content?: unknown },
>(message: T): T {
  if (
    message.role !== "custom" ||
    message.customType !== "openteam-user-info-update" ||
    typeof message.content !== "string" ||
    !message.content.includes("user_info memory_context available_subagent_types")
  )
    return message;
  return {
    ...message,
    content: withoutMemory(message.content).replace(
      "user_info memory_context available_subagent_types",
      "user_info available_subagent_types"
    ),
  };
}

export function pinUserInfo(
  log: SessionLog,
  epoch: number,
  base: string,
  catalog: string | null
): { content: string; update: string | null; acknowledge(): void } {
  const previous = log
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === ENTRY)?.data as
    | Snapshot
    | undefined;
  const { rest: live, memory } = splitMemory(base);
  const snapshot =
    previous?.epoch === epoch
      ? {
          ...previous,
          base: withoutMemory(previous.base),
          announced: withoutMemory(previous.announced),
        }
      : { epoch, base: live, catalog, announced: live };
  if (previous?.epoch !== epoch) log.appendCustomEntry(ENTRY, snapshot);
  // Use a callback so dollar sequences in saved text stay literal.
  const opening = snapshot.base.replace(USER_INFO_END, (end) => end + memory);
  const content = [opening, snapshot.catalog].filter(Boolean).join("\n\n");
  if (snapshot.announced === live) return { content, update: null, acknowledge() {} };
  return {
    content,
    update: [
      "<system_reminder>",
      '<user_info_catalog_update sections="user_info available_subagent_types teammates agent_skills">',
      "The user information and catalogs below replace those same-named sections at the start of this conversation. A section omitted below is now empty. The dynamic tool catalog is unchanged; its separate updates still apply.",
      live,
      "</user_info_catalog_update>",
      "</system_reminder>",
    ].join("\n"),
    // A failed append is retried on the next turn.
    acknowledge() {
      log.appendCustomEntry(ENTRY, { ...snapshot, announced: live } satisfies Snapshot);
    },
  };
}
