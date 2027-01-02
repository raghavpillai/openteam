import {
  type ActivityHistory,
  type AgentActivityBounds,
  parseReadAgentActivityInput,
} from "@openteam/contracts/read-agent-activity";
import { createHash } from "node:crypto";
import type { PrismaClient } from "@openteam/db";
import { dreamLogStatus } from "./memory-dream";
import { redactSensitiveText } from "@openteam/product-core/redaction";

interface AgentActivitySummary {
  agentId: string;
  name: string;
  description: string;
  lastUserMessageAt: Date | null;
  lastAssistantMessageAt: Date | null;
  openTodos: Array<{ status: string; content: string }>;
  pendingQuestions: Array<{ askedAt: Date; text: string }>;
  recentExcerpt: string;
}

type AgentActivityResult =
  | { kind: "unavailable" }
  | { kind: "read"; agents: AgentActivitySummary[]; truncated: boolean };

const EXCERPT_MESSAGES = 12;
const QUESTION_CHARS = 300;

// The questions in the bot's messages since the user last spoke: those still wait on a reply.
const questionsIn = (text: string) =>
  text.split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter((part) => part.endsWith("?"));

/** What the user's other bots did lately, from each bot's main chat; nothing is marked read. */
async function readOwnedAgentActivity(db: PrismaClient, botId: string, bounds: AgentActivityBounds, now = new Date()): Promise<AgentActivityResult> {
  const bots = await db.bot.findMany({
    where: { id: { not: botId }, status: "active", subagentIdentity: { is: null } },
    select: { id: true, name: true, description: true },
  });
  if (!bots.length) return { kind: "unavailable" };
  const since = new Date(now.getTime() - bounds.sinceHours * 3_600_000);
  const active: Array<{ bot: (typeof bots)[number]; channelId: string; lastUser: Date | null; lastAgent: Date | null; lastAt: Date }> = [];
  for (const bot of bots) {
    const channel = await db.channel.findFirst({ where: { kind: "bot_dm", directKey: `bot:${bot.id}`, archivedAt: null }, select: { id: true } });
    if (!channel) continue;
    const [lastUser, lastAgent] = await Promise.all((["user", "agent"] as const).map((sender) =>
      db.channelMessage.findFirst({ where: { channelId: channel.id, sender }, orderBy: { sequence: "desc" }, select: { createdAt: true } })));
    const lastAt = [lastUser?.createdAt, lastAgent?.createdAt].filter((at): at is Date => !!at).sort((a, b) => b.getTime() - a.getTime())[0];
    if (!lastAt || lastAt < since) continue;
    active.push({ bot, channelId: channel.id, lastUser: lastUser?.createdAt ?? null, lastAgent: lastAgent?.createdAt ?? null, lastAt });
  }
  active.sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());
  const shown = active.slice(0, bounds.maxAgents);
  const agents = await Promise.all(shown.map(async ({ bot, channelId, lastUser, lastAgent }) => {
    const [todos, recent, unanswered] = await Promise.all([
      db.todoItem.findMany({ where: { botId: bot.id, status: { in: ["pending", "in_progress"] } }, orderBy: { position: "asc" }, select: { status: true, content: true } }),
      db.channelMessage.findMany({ where: { channelId, sender: { in: ["user", "agent"] } }, orderBy: { sequence: "desc" }, take: EXCERPT_MESSAGES, select: { sender: true, content: true } }),
      db.channelMessage.findMany({ where: { channelId, sender: "agent", ...(lastUser ? { createdAt: { gt: lastUser } } : {}) }, orderBy: { sequence: "asc" }, select: { content: true, createdAt: true } }),
    ]);
    const lines = recent.reverse().map((message) => `${message.sender === "user" ? "User" : bot.name}: ${message.content.replace(/\s+/g, " ").trim()}`);
    const excerpt = redactSensitiveText(lines.join("\n"));
    return {
      agentId: bot.id,
      name: bot.name,
      description: bot.description,
      lastUserMessageAt: lastUser,
      lastAssistantMessageAt: lastAgent,
      openTodos: todos.map((todo) => ({ status: todo.status, content: todo.content })),
      pendingQuestions: unanswered.flatMap((message) => questionsIn(message.content).map((text) => ({
        askedAt: message.createdAt,
        text: redactSensitiveText(text.length > QUESTION_CHARS ? `${text.slice(0, QUESTION_CHARS - 1)}…` : text),
      }))),
      recentExcerpt: excerpt.length > bounds.excerptChars ? `…${excerpt.slice(excerpt.length - bounds.excerptChars + 1)}` : excerpt,
    };
  }));
  return { kind: "read", agents, truncated: active.length > shown.length };
}

// Same buckets as the host's duration formatter: minutes keep seconds, hours keep minutes, days keep hours.
const age = (at: Date, now: Date) => {
  const elapsed = now.getTime() - at.getTime();
  if (elapsed < 60_000) return "just now";
  const total = Math.round(elapsed / 1000);
  const [days, hours, minutes, seconds] = [Math.floor(total / 86_400), Math.floor((total % 86_400) / 3_600), Math.floor((total % 3_600) / 60), total % 60];
  const text = total < 3_600 ? (seconds ? `${minutes}m ${seconds}s` : `${minutes}m`)
    : total < 86_400 ? (minutes ? `${hours}h ${minutes}m` : `${hours}h`)
    : hours ? `${days}d ${hours}h` : `${days}d`;
  return `${text} ago`;
};

function renderAgentActivity(result: AgentActivityResult, bounds: AgentActivityBounds, now = new Date()): string {
  if (result.kind === "unavailable") return "This user owns no other bots to read.";
  const scope = `last ${bounds.sinceHours}h, up to ${bounds.maxAgents} bots, ${bounds.excerptChars} excerpt chars each`;
  if (!result.agents.length) {
    return result.truncated
      ? `No activity on the ${bounds.maxAgents} bots read (${scope}). Truncated: more bots were left unread; raise max_agents (up to 20) to read them.`
      : `No activity on the user's other bots (${scope}).`;
  }
  const header = `Other bots' recent activity, ${result.agents.length} bot${result.agents.length === 1 ? "" : "s"} (${scope}). ${result.truncated ? "Truncated: more qualifying activity than shown." : "Complete."}`;
  return [header, ...result.agents.map((summary) => {
    const lines = [`## ${summary.name} (agent ${summary.agentId})`];
    if (summary.description.trim()) lines.push(summary.description.trim());
    lines.push(`Last user message: ${summary.lastUserMessageAt ? age(summary.lastUserMessageAt, now) : "none"}. Last assistant message: ${summary.lastAssistantMessageAt ? age(summary.lastAssistantMessageAt, now) : "none"}.`);
    if (summary.openTodos.length) lines.push(`Open todos (${summary.openTodos.length}):`, ...summary.openTodos.map((todo) => `- [${todo.status}] ${todo.content}`));
    if (summary.pendingQuestions.length) lines.push(`Pending questions (${summary.pendingQuestions.length}):`, ...summary.pendingQuestions.map((question) => `- ${age(question.askedAt, now)}: ${question.text}`));
    lines.push("Recent excerpt:", summary.recentExcerpt || "(no recent messages)");
    return lines.join("\n");
  })].join("\n\n");
}

/** Page by time and id. The cursor binds the filters and bot, never grants access. */
async function runHistory(db: PrismaClient, botId: string, filters: ActivityHistory) {
  const { kind, trigger, after, before, limit, cursor } = filters;
  const key = (at: Date, id: string) => {
    const anchor = at.getTime() + "." + id;
    const binding = createHash("sha256")
      .update(JSON.stringify([botId, kind, trigger, after, before, anchor]))
      .digest("base64url");
    return anchor + "." + binding;
  };
  const [stamp, id] = cursor?.split(".") ?? [];
  const at = new Date(Number(stamp));
  if (
    cursor &&
    (!id ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
      !Number.isFinite(at.getTime()) ||
      key(at, id) !== cursor)
  )
    throw new Error("Invalid run history cursor. Restart the listing.");
  const range = {
    gte: after ? new Date(after) : undefined,
    lt: before ? new Date(before) : undefined,
  };
  const window = cursor
    ? { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: id } }] }
    : {};
  const page = {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take: limit + 1,
  };
  const common = {
    id: true,
    status: true,
    createdAt: true,
    startedAt: true,
    completedAt: true,
  } as const;
  const noRows = `No ${kind} runs matched these filters.`;
  if (trigger === "typed" && kind !== "turn") return noRows;
  let rows: Array<{
    id: string;
    status: string;
    createdAt: Date;
    startedAt: Date | null;
    completedAt: Date | null;
    typed?: boolean;
    details?: string;
  }>;
  if (kind === "dream") {
    const dreams = await db.memoryDream.findMany({
      where: {
        botId,
        startedAt: range,
        ...(cursor ? { OR: [{ startedAt: { lt: at } }, { startedAt: at, id: { lt: id } }] } : {}),
      },
      select: {
        id: true,
        status: true,
        startedAt: true,
        finishedAt: true,
        added: true,
        corrected: true,
        retired: true,
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    rows = dreams.map((r) => ({
      ...r,
      createdAt: r.startedAt,
      completedAt: r.finishedAt,
      status: dreamLogStatus(r.status),
      details: `added ${r.added}, corrected ${r.corrected}, retired ${r.retired}`,
    }));
  } else if (kind === "helper") {
    rows = await db.subagent.findMany({
      where: { parentBotId: botId, createdAt: range, ...window },
      ...page,
      select: common,
    });
  } else {
    const message = { type: "user.message" };
    const inboxEvents =
      trigger === "typed"
        ? { some: message }
        : trigger === "automatic"
          ? { none: message }
          : undefined;
    const runs = await db.run.findMany({
      where: {
        botId,
        createdAt: range,
        ...window,
        origin: kind === "routine" ? "routine" : { notIn: ["routine", "group", "agent"] },
        AND: [{ OR: [{ channelId: null }, { channel: { kind: "bot_dm" } }] }],
        inboxEvents: kind === "turn" ? inboxEvents : undefined,
      },
      ...page,
      select: {
        ...common,
        inboxEvents: { where: message, take: 1, select: { id: true } },
      },
    });
    rows = runs.map((r) => ({ ...r, typed: kind === "turn" && !!r.inboxEvents.length }));
  }
  if (!rows.length) return noRows;
  const lines = rows.slice(0, limit).map((r) => {
    const start = r.startedAt ?? r.createdAt;
    const duration = r.completedAt
      ? ` ${Math.max(0, r.completedAt.getTime() - start.getTime())} ms`
      : "";
    return `${r.createdAt.toISOString()} ${kind} ${r.typed ? "typed" : "automatic"} ${r.status}${duration} ${r.details ?? ""}`.trim();
  });
  const last = rows[limit - 1];
  if (last && rows.length > limit) lines.push("Next cursor: " + key(last.createdAt, last.id));
  return lines.join("\n");
}

export async function readAgentActivity(
  db: PrismaClient,
  context: { botId: string; restricted?: boolean },
  raw: unknown
) {
  const bounds = parseReadAgentActivityInput(raw);
  if (bounds.history) {
    if (context.restricted) throw new Error("Run history is available in private chat only.");
    return runHistory(db, context.botId, bounds.history);
  }
  return renderAgentActivity(await readOwnedAgentActivity(db, context.botId, bounds), bounds);
}
