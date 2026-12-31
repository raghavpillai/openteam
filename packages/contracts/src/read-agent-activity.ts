import { referenceTool } from "./tool-contracts";

const AGENT_ACTIVITY_LIMITS = {
  sinceHours: { fallback: 72, max: 168 },
  maxAgents: { fallback: 10, max: 20 },
  excerptChars: { fallback: 1500, max: 4000 },
} as const;

/** The captured ReadAgentActivity contract, adapted in tool-contracts. */
export const READ_AGENT_ACTIVITY_TOOL = referenceTool("ReadAgentActivity");

export interface ActivityHistory {
  kind: "turn" | "routine" | "helper" | "dream";
  trigger?: "typed" | "automatic";
  after?: string;
  before?: string;
  cursor?: string;
  limit: number;
}
export interface AgentActivityBounds {
  sinceHours: number;
  maxAgents: number;
  excerptChars: number;
  history?: ActivityHistory;
}

function historyFilter(input: Record<string, unknown>): ActivityHistory | undefined {
  if (!["kind", "trigger", "after", "before", "cursor", "limit"].some((k) => k in input)) return;
  if (["since_hours", "max_agents", "excerpt_chars"].some((k) => k in input))
    throw new Error(
      "Use date filters for run history and summary filters for the other-bot overview."
    );
  const { kind = "turn", trigger, cursor, limit = 20 } = input;
  if (kind !== "dream" && kind !== "turn" && kind !== "routine" && kind !== "helper")
    throw new Error("Choose turn, routine, helper or dream for kind.");
  if (trigger !== undefined && trigger !== "typed" && trigger !== "automatic")
    throw new Error("Choose typed or automatic for trigger.");
  const date = (value: unknown) => {
    if (value === undefined) return;
    if (
      typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value < "0001-01-01" ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value
    )
      throw new Error("Use a valid UTC date in YYYY-MM-DD format.");
    return value;
  };
  const after = date(input.after),
    before = date(input.before);
  if (after && before && after >= before)
    throw new Error("The end date must be later than the start date.");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error("Use a limit between 1 and 50.");
  if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 180))
    throw new Error("Invalid run history cursor.");
  return { kind, trigger, after, before, limit, cursor };
}

// Out-of-range values fall back to the default rather than failing the call.
const clamp = (value: unknown, limit: { fallback: number; max: number }) => {
  const floored = typeof value === "number" ? Math.floor(value) : Number.NaN;
  return Number.isFinite(floored) && floored >= 1 ? Math.min(floored, limit.max) : limit.fallback;
};

export function parseReadAgentActivityInput(raw: unknown): AgentActivityBounds {
  if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw)))
    throw new Error("Expected an object");
  const input = (raw ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(input))
    if (!Object.hasOwn(READ_AGENT_ACTIVITY_TOOL.inputSchema.properties, key))
      throw new Error(`Unknown field: ${key}`);
  const history = historyFilter(input);
  return {
    ...(history && { history }),
    sinceHours: clamp(input.since_hours, AGENT_ACTIVITY_LIMITS.sinceHours),
    maxAgents: clamp(input.max_agents, AGENT_ACTIVITY_LIMITS.maxAgents),
    excerptChars: clamp(input.excerpt_chars, AGENT_ACTIVITY_LIMITS.excerptChars),
  };
}
