import { createHash } from "node:crypto";
import { SEND_TO_USER_REPLY_NUDGE_PROMPT } from "@openteam/contracts";
import { estimateBotTextTokens } from "./token-estimate";
import type {
  BotArchiveBlob,
  BotCompactionEvent,
  BotMessage,
  BotPartition,
  BotSummaryRetryDirective,
} from "./types";

const BOT_CONTEXT_COMPACTION_RATIO = 0.9;

export const BOT_IMAGE_TRIGGER = 85;

const BOT_CONVERSATION_SOFT_BYTES = 256 * 1024 * 1024;

const BOT_CONVERSATION_HARD_BYTES = 1024 * 1024 * 1024;

const positiveByteLimit = (value: string | undefined, fallback: number): number => {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const botConversationSizeLimits = (
  environment: Record<string, string | undefined> = process.env
): { soft: number; hard: number } => ({
  soft: positiveByteLimit(
    environment.SAND_CONVERSATION_SOFT_LIMIT_BYTES,
    BOT_CONVERSATION_SOFT_BYTES
  ),
  hard: positiveByteLimit(
    environment.SAND_CONVERSATION_HARD_LIMIT_BYTES,
    BOT_CONVERSATION_HARD_BYTES
  ),
});

export const compactionEvent = (
  contextSessionId: string,
  blob: BotArchiveBlob
): BotCompactionEvent => ({
  contextSessionId,
  compactionId: blob.id,
  id: blob.id,
  epoch: blob.sequence,
  sequence: blob.sequence,
  reason: blob.reason,
  prefixDigest: blob.prefixDigest,
  summaryDigest: blob.summaryDigest,
  summaryBlob: sha256(canonicalJson(blob)),
  tokensBefore: blob.tokensBefore,
  tokensAfter: blob.tokensAfter,
  imageCount: blob.imageCount,
  turnCount: blob.turnCount,
  startedAt: blob.startedAt,
  completedAt: blob.completedAt,
  ...(blob.metrics ? { metrics: blob.metrics } : {}),
});

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)])
  );
};

export const canonicalJson = (value: unknown): string => JSON.stringify(canonical(value));

export const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

export const botMessageDigest = (messages: readonly BotMessage[]): string =>
  sha256(canonicalJson(messages));

const cursorOptions = (message: BotMessage): Record<string, unknown> => {
  const provider = message.providerOptions;
  if (!provider || typeof provider !== "object") return {};
  const cursor = provider.cursor;
  return cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>) : {};
};

export const isUserInfo = (message: BotMessage): boolean => {
  if (message.role !== "user") return false;
  const cursor = cursorOptions(message);
  return cursor.isUserInfo === true;
};

export const isSummary = (message: BotMessage): boolean =>
  cursorOptions(message).isSummary === true;

export const isInjectedReminder = (message: BotMessage): boolean => {
  const cursor = cursorOptions(message);
  // A user message holding only reminder blocks is host steering, never the request.
  if (message.role === "user" && /^<system_reminder>[\s\S]*<\/system_reminder>$/.test(messageText(message).trim())) return true;
  return [
    "loopReminder",
    "sandSendMessageReminder",
    "sandEarlyResultReminder",
    "sandStartOfTurnAckReminder",
    "sandDiskPressureReminder",
    "sandMcpUnavailableReminder",
  ].some((key) => cursor[key] === true);
};

/** Runtime-owned prompts that continue a turn instead of asking for something. */
export const RESUME_RECORDED_INPUT_PROMPT =
  "[SAND_HIDDEN_PROMPT]Resume work on the previously recorded user input. Its original content is already in the session; avoid repeating completed actions.";
const SYNTHETIC_USER_TURNS = [SEND_TO_USER_REPLY_NUDGE_PROMPT];

const isSyntheticUserTurn = (message: BotMessage): boolean => {
  const text = messageText(message).trim();
  return text.startsWith(RESUME_RECORDED_INPUT_PROMPT) ||
    SYNTHETIC_USER_TURNS.some((prompt) => text === prompt || text.endsWith(`\n${prompt}`));
};

export const botUserInfoMessage = (
  content: string,
  summarizationEpoch: number,
  timestamp = summarizationEpoch
): BotMessage => ({
  role: "user",
  content: [{ type: "text", text: content }],
  timestamp,
  providerOptions: {
    cursor: {
      isUserInfo: true,
      userInfoSummarizationEpoch: summarizationEpoch,
    },
  },
});

export const replaceBotUserInfo = (
  messages: readonly BotMessage[],
  userInfoMessage: BotMessage | null
): BotMessage[] => {
  if (!userInfoMessage) return structuredClone([...messages]);
  return [
    structuredClone(userInfoMessage),
    ...messages
      .filter((message) => !isUserInfo(message))
      .map((message) => structuredClone(message)),
  ];
};

const hasModelVisibleContent = (message: BotMessage): boolean => {
  if (typeof message.content === "string") return message.content.trim().length > 0;
  if (!Array.isArray(message.content)) return false;
  return message.content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const record = part as Record<string, unknown>;
    if (typeof record.text === "string") return record.text.trim().length > 0;
    if (typeof record.thinking === "string") return record.thinking.trim().length > 0;
    return ["toolCall", "tool_call", "tool-call", "image", "image_url"].includes(
      String(record.type ?? "")
    );
  });
};

export const stripEmptyTrailingAssistantMessages = (
  messages: readonly BotMessage[]
): BotMessage[] => {
  let end = messages.length;
  while (
    end > 0 &&
    messages[end - 1]?.role === "assistant" &&
    !hasModelVisibleContent(messages[end - 1] as BotMessage)
  ) {
    end -= 1;
  }
  return structuredClone(messages.slice(0, end));
};

export const messageText = (message: BotMessage): string =>
  Array.isArray(message.content)
    ? message.content
        .flatMap((part) => {
          if (!part || typeof part !== "object") return [];
          const text = (part as Record<string, unknown>).text;
          return typeof text === "string" ? [text] : [];
        })
        .join("\n")
    : typeof message.content === "string"
      ? message.content
      : "";

export const xmlText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Reference transcript guidance, adapted: the session file is private runtime
// storage the bot cannot Read, so it points at ReadTranscript instead of a path.
export const TRANSCRIPT_LOCATION = `<transcript_location>
This is the full transcript of your past conversation with the user (pre- and post-summary): read it with cursor.ReadTranscript and no id.

If anything about the task or current state is unclear (missing context, ambiguous requirements, uncertain decisions, exact wording, IDs/paths, errors/logs), you should consult this transcript.

How to use it:
- It returns the newest messages first; page back with \`before\` until you reach the part you need (task name, filenames, IDs, errors, tool names).
- Then read a small window around it to reconstruct intent and state.
- Avoid reading linearly end-to-end; the transcript can be very large and some single entries can be huge.
- It contains one structured json event per entry, including user/assistant messages, tool calls and tool results.
</transcript_location>`;

export const botDurableBlocks = (
  lastUserMessage: BotMessage,
  context: {
    projectRoot?: string;
    isRootProject?: boolean;
    transcriptPath?: string;
    todoUpdate?: string;
  }
): string[] => {
  const blocks: string[] = [];
  // OpenTeam only renders the project-root reminder for a root-project agent.
  // Ordinary durable bots, including the live parity probe, omit it.
  if (context.isRootProject && context.projectRoot) {
    blocks.push(`<system_reminder>Project root: ${xmlText(context.projectRoot)}</system_reminder>`);
  }
  if (context.transcriptPath) blocks.push(TRANSCRIPT_LOCATION);
  if (context.todoUpdate) {
    blocks.push(
      `NOTE: There was an active todo list in the conversation. Here is the latest update before summarization:\n<todo_update>\n${context.todoUpdate}\n</todo_update>`
    );
  }
  if (lastUserMessage.role === "user") {
    const segments: string[] =
      typeof lastUserMessage.content === "string"
        ? [lastUserMessage.content]
        : Array.isArray(lastUserMessage.content)
          ? lastUserMessage.content.flatMap((part) =>
              part?.type === "text" && typeof part.text === "string" ? [part.text] : []
            )
          : [];
    for (const segment of segments) {
      blocks.push(
        ...Array.from(
          segment.matchAll(/<manually_attached_skills>[\s\S]*?<\/manually_attached_skills>/g),
          (match) => match[0].trim()
        )
      );
    }
  }
  return blocks;
};

export const partitionForBotSummary = (messages: readonly BotMessage[]): BotPartition | null => {
  // The system message is supplied separately by Pi. Preserve the complete
  // settled history for generation, including the request preserved verbatim.
  const compactable = messages.filter(
    (message) =>
      message.role !== "system" &&
      !(
        message.role === "assistant" &&
        (typeof message.content === "string" || Array.isArray(message.content)) &&
        message.content.length === 0
      )
  );
  if (messages.filter((message) => message.role !== "system").length < 2) return null;
  const firstMessage = compactable[0];
  const secondMessage = compactable[1];
  const userInfoIndex =
    firstMessage?.role === "user" && secondMessage?.role === "user" && isUserInfo(firstMessage)
      ? 0
      : -1;
  // Host nudges and resumes are not the request; fall back to them only when nothing else qualifies.
  const lastUserWhere = (skipped: (message: BotMessage) => boolean) =>
    compactable.findLastIndex(
      (message, index) =>
        index !== userInfoIndex &&
        message.role === "user" &&
        !isSummary(message) &&
        !isInjectedReminder(message) &&
        !skipped(message)
    );
  let lastUserIndex = lastUserWhere(isSyntheticUserTurn);
  if (lastUserIndex < 0) lastUserIndex = lastUserWhere(() => false);
  if (lastUserIndex < 0) return null;
  const messagesToSummarize = compactable.filter((_message, index) => index !== userInfoIndex);
  if (messagesToSummarize.length === 0) return null;
  const userInfoMessage = userInfoIndex >= 0 ? compactable[userInfoIndex] : undefined;
  const lastUserMessage = compactable[lastUserIndex];
  if (!lastUserMessage) return null;
  return {
    userInfoMessage: userInfoMessage ? structuredClone(userInfoMessage) : null,
    lastUserMessage: structuredClone(lastUserMessage),
    messagesToSummarize: structuredClone(messagesToSummarize),
  };
};

const isImagePart = (part: unknown): boolean =>
  Boolean(part) &&
  typeof part === "object" &&
  ["image", "image_url"].includes(String((part as Record<string, unknown>).type ?? ""));

export const imageParts = (content: unknown): number =>
  Array.isArray(content) ? content.filter(isImagePart).length : 0;

export const countBotImages = (messages: readonly BotMessage[]): number =>
  messages.reduce((total, message) => total + imageParts(message.content), 0);

export const countBotTurns = (messages: readonly BotMessage[]): number =>
  messages.filter(
    (message) =>
      message.role === "user" &&
      !isSummary(message) &&
      !isUserInfo(message) &&
      !isInjectedReminder(message)
  ).length;

export const isValidBotEarlyThreshold = (
  threshold: unknown,
  maxTokens: number
): threshold is number =>
  typeof threshold === "number" &&
  Number.isSafeInteger(threshold) &&
  Number.isFinite(maxTokens) &&
  threshold > 0 &&
  threshold < maxTokens;

// The reference starts once fewer than 10,000 tokens or 10% of the window remain.
const BOT_CONTEXT_UNUSED_TOKENS = 10_000;

export const botBackgroundThreshold = (maxTokens: number, earlyThreshold?: number): number =>
  Math.min(
    maxTokens - BOT_CONTEXT_UNUSED_TOKENS,
    Math.ceil(maxTokens * BOT_CONTEXT_COMPACTION_RATIO),
    isValidBotEarlyThreshold(earlyThreshold, maxTokens) ? earlyThreshold : Infinity
  );

export const botPersistThreshold = (maxTokens: number, earlyThreshold?: number): number =>
  botBackgroundThreshold(maxTokens, earlyThreshold);

// Pi's native predicate is `used > window - reserve`; add one so the first
// integer token at the inclusive persist boundary triggers.
export const botPiPersistReserve = (maxTokens: number): number =>
  Math.max(0, maxTokens - botPersistThreshold(maxTokens)) + 1;

export const shouldStartBotSummary = (
  usedTokens: number,
  maxTokens: number,
  earlyThreshold?: number
): boolean =>
  Number.isFinite(maxTokens) &&
  maxTokens > 0 &&
  Number.isFinite(usedTokens) &&
  usedTokens >= botBackgroundThreshold(maxTokens, earlyThreshold);

export const shouldPersistBotSummary = (
  usedTokens: number,
  maxTokens: number,
  earlyThreshold?: number
): boolean => shouldStartBotSummary(usedTokens, maxTokens, earlyThreshold);

export const shouldWaitForBotSummary = (
  usedTokens: number,
  maxTokens: number,
  imageCount: number
): boolean =>
  imageCount >= BOT_IMAGE_TRIGGER ||
  (maxTokens > 0 &&
    Number.isFinite(maxTokens) &&
    usedTokens > maxTokens + Math.min(maxTokens * 0.25, 50_000));

/** Estimate the effective request, including the system and tool schemas. */
export const estimateBotContextTokens = (
  systemPrompt: string,
  messages: readonly BotMessage[],
  tools: readonly unknown[] = []
): number =>
  estimateBotTextTokens(systemPrompt) +
  (tools.length ? estimateBotTextTokens(canonicalJson(tools)) : 0) +
  messages.reduce((total, message) => total + estimateBotMessageTokens(message), 0);

const estimateBotMessageTokens = (message: BotMessage): number => {
  const content = message.content ?? message.summary ?? message.output ?? "";
  const parts = Array.isArray(content) ? content : [content];
  return (
    // Tool receipts acquire provider framing and an untrusted-data fence at
    // serialization. Reserve that overhead before the provider measures it.
    (message.role === "toolResult" ? 128 : 4) +
    parts.reduce((tokens: number, part: unknown) => {
      if (part === undefined) return tokens;
      // Like Pi's estimator, account for images separately from text. Encoded
      // file bytes are not prompt text tokens (and could be megabytes each).
      if (
        part &&
        typeof part === "object" &&
        ["image", "image_url"].includes(String((part as Record<string, unknown>).type))
      )
        return tokens + 1_200;
      // As in the reference, a text part counts its text, not its escaped JSON.
      const text =
        typeof part === "string"
          ? part
          : part && typeof part === "object" && (part as Record<string, unknown>).type === "text" &&
              typeof (part as Record<string, unknown>).text === "string"
            ? ((part as Record<string, unknown>).text as string)
            : canonicalJson(part);
      return tokens + estimateBotTextTokens(text);
    }, 0)
  );
};

/** Preserve the measured prefix; estimate only messages added after it. The
 * coordinator separately rejects measurements from before archive adoption. */
export function estimateBotMeasuredContextTokens(messages: readonly BotMessage[]): number | null {
  let trailing = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (
      message.role === "assistant" &&
      !["error", "aborted", "pending"].includes(String(message.stopReason))
    ) {
      const usage = message.usage as Record<string, unknown> | undefined;
      const positive = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
      const measured = Math.max(
        positive(usage?.totalTokens),
        ["input", "output", "cacheRead", "cacheWrite"].reduce(
          (sum, key) => sum + positive(usage?.[key]),
          0
        )
      );
      if (measured > 0) return measured + trailing;
    }
    trailing += estimateBotMessageTokens(message);
  }
  return null;
}

export const STORED_IMAGE_NOTE =
  "[image no longer stored: it was covered by a conversation summary]";

/** The same tool result with each image replaced by a note; other messages are returned as they are.
 * Only tool results: what a user attached is theirs and stays. */
export const withoutToolImages = (message: BotMessage): BotMessage => {
  if (message.role !== "toolResult" && message.role !== "tool") return message;
  if (!Array.isArray(message.content) || !message.content.some(isImagePart)) return message;
  return {
    ...message,
    content: message.content.map((part) =>
      isImagePart(part) ? { type: "text", text: STORED_IMAGE_NOTE } : part
    ),
  };
};

/** Summarized messages as an archive stores them. Their screenshots are never sent to the
 * model again, except in the few messages the preserved tail pulls back in to keep a tool
 * exchange whole, so only those keep their images. */
export const redactBotArchiveMessages = (
  summarized: readonly BotMessage[],
  preservedTail: readonly BotMessage[] = []
): BotMessage[] => {
  const resent = closedTailIndices(summarized.length, [...summarized, ...preservedTail]);
  return summarized.map((message, index) =>
    resent.has(index) ? message : withoutToolImages(message)
  );
};

// Reference self-summary request (generalized variant), verbatim.
const SELF_SUMMARIZATION_PROMPT = `<user_query>
<summary_request>
Please summarize the conversation so far.

This summary (everything after your thinking) will be provided to another AI assistant to continue working on the task. The other assistant will only see the user's original query and your summary, it will not have access to any tool calls or tool outputs from this conversation. The purpose of the summary is to compress the conversation context while preserving the essential information needed to seamlessly continue.

Useful things to include: the user's requests and especially corrections, constraints and preferences, what you've done so far, key decisions and their reasons, names of relevant skills that were followed, relevant files/artifacts and specifics, any issues encountered and how they were resolved, and what remains to be done.

DO NOT call any tools in your response.
</summary_request>
</user_query>`;
const SHORTER_OUTPUT_RETRY_PROMPT = `

Additional instruction: Write a shorter summary that focuses on the highest-signal context. Avoid long code snippets and avoid unnecessarily exhaustive detail. Prioritize the most recent user intent, recent implementation work, and unresolved blockers.
IMPORTANT: When listing user messages, you do not need to repeat each message verbatim. Concisely capture user intent.`;

export const botSummaryPrompt = (shorter = false): string =>
  SELF_SUMMARIZATION_PROMPT + (shorter ? SHORTER_OUTPUT_RETRY_PROMPT : "");

export const botSummarySystemPrompt = (originalAgentSystemPrompt: string): string =>
  originalAgentSystemPrompt;

/** Match generic SelfSummarizer text extraction, including legacy thinking tags. */
export const botSummaryText = (content: unknown): string => {
  let text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) =>
              part?.type === "text" && typeof part.text === "string" && part.text ? [part.text] : []
            )
            .join("\n")
        : "";
  let start = text.indexOf("<think>");
  while (start !== -1) {
    const end = text.indexOf("</think>", start);
    if (end === -1) break;
    text = text.slice(0, start) + text.slice(end + "</think>".length);
    start = text.indexOf("<think>", start);
  }
  return text;
};

export const botSummaryMessage = (
  summary: string,
  selfSummaryCount: number,
  timestamp = Date.now(),
  durableBlocks: readonly string[] = []
): BotMessage => {
  const leading = durableBlocks.filter((block) =>
    block.startsWith("<system_reminder>Project root:")
  );
  const trailing = durableBlocks.filter((block) => !leading.includes(block));
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${leading.map((block) => `${block}\n\n`).join("")}\n\nYour conversation was summarized due to context constraints. Here is the summary of the conversation so far:\n\n<summary_content>\n${summary}\n</summary_content>${trailing.map((block) => `\n\n${block}`).join("")}\n\nTotal summaries generated so far for this user query: ${selfSummaryCount}\n\nIf the task is complete, respond to the user. Otherwise, continue working on the task.`,
      },
    ],
    timestamp,
    providerOptions: { cursor: { isSummary: true } },
  };
};

export const messagesHavePrefixByValue = (
  captured: readonly BotMessage[],
  current: readonly BotMessage[]
): boolean =>
  captured.length <= current.length &&
  captured.every((message, index) => {
    const candidate = current[index];
    return candidate !== undefined && botMessageDigest([message]) === botMessageDigest([candidate]);
  });

const toolCallIds = (message: BotMessage): string[] => {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const record = part as Record<string, unknown>;
    if (!["toolCall", "tool_call", "tool-call"].includes(String(record.type ?? ""))) return [];
    const id = record.id ?? record.toolCallId ?? record.tool_call_id;
    return typeof id === "string" && id ? [id] : [];
  });
};

const toolResultIds = (message: BotMessage): string[] => {
  if (message.role !== "toolResult" && message.role !== "tool") return [];
  const direct = message.toolCallId ?? message.tool_call_id;
  if (typeof direct === "string" && direct) return [direct];
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const record = part as Record<string, unknown>;
    const id = record.toolCallId ?? record.tool_call_id;
    return typeof id === "string" && id ? [id] : [];
  });
};

export const reduceBotSummaryInputMessages = (messages: readonly BotMessage[]): BotMessage[] => {
  const isTool = (message: BotMessage) => message.role === "tool" || message.role === "toolResult";
  const toolCount = messages.filter(isTool).length;
  if (toolCount > 0 && toolCount / messages.length >= 0.25) {
    return structuredClone(
      messages.filter(
        (message) =>
          !isTool(message) && !(message.role === "assistant" && toolCallIds(message).length > 0)
      )
    );
  }
  if (messages.length <= 1) {
    const copy = structuredClone([...messages]);
    const only = copy[0];
    if (!only || isTool(only)) return copy;
    if (typeof only.content === "string" && only.content.length >= 2) {
      only.content = only.content.slice(Math.floor(only.content.length / 2));
    }
    return copy;
  }
  let start = Math.floor(messages.length / 2);
  while (start < messages.length && isTool(messages[start]!)) start += 1;
  // Match the generic reducer before provider serialization. Pi's serializer
  // completes unfinished tool calls; archive-adoption tail closure is separate.
  return structuredClone(messages.slice(start));
};

const noSummaryRetry = (): BotSummaryRetryDirective => ({
  retry: false,
  delay: false,
  reduceInputs: false,
  shorter: false,
});

const summaryRetry = (
  options: Partial<Omit<BotSummaryRetryDirective, "retry">> = {}
): BotSummaryRetryDirective => ({
  retry: true,
  delay: options.delay ?? false,
  reduceInputs: options.reduceInputs ?? false,
  shorter: options.shorter ?? false,
});

/** Normalize Pi failure messages and the structured/nested transport errors. */
export const botSummaryErrorKind = (error: unknown): string => {
  const records: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let next: unknown = error;
  while (next && typeof next === "object" && !seen.has(next) && records.length < 8) {
    seen.add(next);
    const record = next as Record<string, unknown>;
    records.push(record);
    next = record.cause ?? record.error;
  }
  const names = records.map((record) => String(record.name ?? ""));
  const hasName = (...values: string[]) => values.some((value) => names.includes(value));
  const messages = records
    .map((record) => String(record.message ?? record.errorMessage ?? ""))
    .join(" ");
  const codes = records.map((record) => record.code);
  const statuses = records.flatMap((record) => [record.status, record.statusCode]);
  const hasCode = (...values: (string | number)[]) => values.some((value) => codes.includes(value));
  const hasStatus = (...values: number[]) => values.some((value) => statuses.includes(value));
  const inputTooLarge =
    /context[_ -]?length[_ -]?exceeded|prompt is too long|input.{0,40}(?:context window|too long|token limit)|input\s*\+\s*max_tokens|text fields.{0,80}too large|(?:input|request).{0,40}too large|request.{0,20}size.{0,20}bytes/i.test(
      messages
    );
  const invalidJson = /not valid json|invalid json/i.test(messages);
  const keyRateLimit = /User API Key Rate limit exceeded/i.test(messages);
  // Preserve the captured reference's precedence when a transport wraps another
  // categorized error. Provider-specific HTTP/text normalization follows it.
  if (hasName("OutputTokensLimitExceededError")) return "OutputTokensLimitExceededError";
  if (hasName("InputTokenLimitError")) return "InputTokenLimitError";
  if (hasName("ResourceExhausted") || hasCode(8, "RESOURCE_EXHAUSTED")) {
    if (inputTooLarge) return "InputTokenLimitError";
    if (invalidJson) return "InvalidJson";
    if (/invalid argument/i.test(messages)) return "InvalidArgument";
    return "ResourceExhausted";
  }
  if (hasName("Unavailable") || hasCode(14, "UNAVAILABLE")) return "Unavailable";
  if (hasName("AbortError", "UserAbortedError") || hasCode(1, 10, "ABORTED", "CANCELLED"))
    return "AbortError";
  if (hasName("InteractionListenerStreamClosedError"))
    return "InteractionListenerStreamClosedError";
  if (hasName("Unauthenticated") || hasCode(16, "UNAUTHENTICATED")) return "Unauthenticated";
  if (hasName("InvalidArgument") || hasCode(3, "INVALID_ARGUMENT"))
    return keyRateLimit ? "RateLimit" : "InvalidArgument";
  if (hasName("NotFound", "StringNotFoundError") || hasCode(5, "NOT_FOUND")) return "NotFound";
  if (hasName("NoSummaryResponseError")) return "NoSummaryResponseError";
  if (hasName("CannotTruncatePromptError")) return "CannotTruncatePromptError";

  // Pi adapters resolve failed streams to text/status errors instead of Connect errors.
  if (hasName("InputTooLargeError") || inputTooLarge) return "InputTokenLimitError";
  if (
    hasStatus(401, 403) ||
    hasCode(401, 403) ||
    /invalid api key|authentication failed|unauthorized/i.test(messages)
  )
    return "Unauthenticated";
  if (hasStatus(404) || hasCode(404)) return "NotFound";
  if (invalidJson) return "InvalidJson";
  if (keyRateLimit) return "RateLimit";
  if (hasStatus(400) || hasCode(400)) return "InvalidArgument";
  if (hasStatus(429) || hasCode(429) || /rate.?limit/i.test(messages)) return "ResourceExhausted";
  if (hasStatus(502, 503, 504) || hasCode(502, 503, 504)) return "Unavailable";
  return error instanceof Error ? "UncategorizedError" : "UnknownError";
};

export const botSummaryRetryDirective = (
  error: unknown,
  options: { retryNoSummaryResponse?: boolean } = {}
): BotSummaryRetryDirective => {
  switch (botSummaryErrorKind(error)) {
    case "OutputTokensLimitExceededError":
      return summaryRetry({ delay: true, reduceInputs: true, shorter: true });
    case "InputTokenLimitError":
      return summaryRetry({ reduceInputs: true });
    case "NoSummaryResponseError":
      return options.retryNoSummaryResponse ? summaryRetry() : noSummaryRetry();
    case "ResourceExhausted":
    case "Unavailable":
    case "RateLimit":
    case "UncategorizedError":
      return summaryRetry({ delay: true });
    default:
      return noSummaryRetry();
  }
};

/**
 * Preserve appended messages verbatim without cutting a provider tool exchange
 * at the background-summary capture boundary. The coordinator accepts an appended suffix,
 * but a function result is not valid provider history unless the assistant call
 * that owns it (and the sibling results for that assistant message) travel with
 * the suffix.
 */
export const closeBotPreservedTail = (
  capturedMessageCount: number,
  messages: readonly BotMessage[]
): BotMessage[] => {
  const selected = closedTailIndices(capturedMessageCount, messages);
  return messages.flatMap((message, index) =>
    selected.has(index) ? [structuredClone(message)] : []
  );
};

function closedTailIndices(
  capturedMessageCount: number,
  messages: readonly BotMessage[]
): Set<number> {
  const selected = new Set<number>();
  for (let index = Math.max(0, capturedMessageCount); index < messages.length; index += 1) {
    selected.add(index);
  }
  if (selected.size === 0) return selected;

  const callIndex = new Map<string, number>();
  const resultIndices = new Map<string, number[]>();
  messages.forEach((message, index) => {
    for (const id of toolCallIds(message)) callIndex.set(id, index);
    for (const id of toolResultIds(message)) {
      const indices = resultIndices.get(id) ?? [];
      indices.push(index);
      resultIndices.set(id, indices);
    }
  });

  let changed = true;
  while (changed) {
    changed = false;
    for (const index of [...selected]) {
      const message = messages[index];
      if (!message) continue;
      for (const id of toolResultIds(message)) {
        const owner = callIndex.get(id);
        if (owner === undefined || selected.has(owner)) continue;
        selected.add(owner);
        changed = true;
      }
      for (const id of toolCallIds(message)) {
        for (const resultIndex of resultIndices.get(id) ?? []) {
          if (selected.has(resultIndex)) continue;
          selected.add(resultIndex);
          changed = true;
        }
      }
    }
  }

  return selected;
}
