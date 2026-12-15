import { routineEmailAddress } from "@openteam/contracts";
import { PLUGIN_EVENT_POLL_DEFAULT_SECONDS } from "@openteam/plugin-sdk";
import { Prisma, type PrismaClient } from "@openteam/db";
import {
  parseAutomationEvent,
  withPluginManifests,
  type AutomationEvent,
  type RoutineService,
} from "@openteam/messaging";
import { toJson } from "../service-utils";
import { definitionFromManifest, jsonObject } from "./values";

export const emailPluginKeys = ["gmail", "email"] as const;
const MAX_EVENTS_PER_POLL = 50;
const TICK_MS = 15_000;
const FAILURE_LOG_INTERVAL_MS = 10 * 60_000;

export type PollableConnection = {
  id: string;
  configuration: Prisma.JsonValue;
  credentials: Prisma.JsonValue;
  runtimeGeneration: number;
};
type CallHostTool = (
  connection: PollableConnection,
  toolName: string,
  args: Record<string, unknown>
) => Promise<unknown>;

/** Host tools can return MCP JSON text or structured content. */
const parsePollResult = (raw: unknown): { events: unknown[]; cursor: unknown } => {
  const result = jsonObject(raw);
  const text = Array.isArray(result.content)
    ? result.content
        .map(jsonObject)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => String(part.text))
        .join("\n")
    : "";
  if (result.isError === true) throw new Error(text.slice(0, 500) || "The event poll failed");
  const body = jsonObject(result.structuredContent ?? JSON.parse(text));
  if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS_PER_POLL)
    throw new Error("The email poll returned an invalid event batch");
  return { events: body.events, cursor: body.cursor ?? null };
};

/** Polls only connected mailboxes with enabled routines and checkpoints after dispatch. */
export class PluginEventPoller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private readonly failureLoggedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly callHostTool: CallHostTool,
    private readonly routines: Pick<RoutineService, "watchedEmailMailboxes" | "dispatchEmailEvent">,
    private readonly now: () => Date = () => new Date()
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pollDue(), TICK_MS);
    this.timer.unref?.();
    void this.pollDue();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  pollDue(): Promise<void> {
    this.running ??= this.pollAll()
      .catch((error) => console.warn("Email event poll failed", error))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async pollAll() {
    const watches = await this.routines.watchedEmailMailboxes();
    if (!watches.size) return;
    const connections = await this.prisma.pluginConnection.findMany({
      where: {
        id: { in: [...watches.keys()] },
        status: "ready",
        transport: "stdio",
        installation: { status: "installed", pluginKey: { in: [...emailPluginKeys] } },
      },
      select: {
        id: true,
        alias: true,
        connectorKey: true,
        runtimeGeneration: true,
        installation: { select: { id: true, updatedAt: true, pluginKey: true } },
      },
    }).then((rows) => withPluginManifests(this.prisma, rows));
    for (const connection of connections) {
      const poll = definitionFromManifest(connection.installation.manifest)?.connections.find(
        (connector) => connector.key === connection.connectorKey
      )?.events;
      if (poll?.source !== "email") continue;
      const mailboxes = watches.get(connection.id)!;
      const now = this.now();
      const interval = (poll.intervalSeconds ?? PLUGIN_EVENT_POLL_DEFAULT_SECONDS) * 1000;
      const current = {
        id: connection.id,
        runtimeGeneration: connection.runtimeGeneration,
        status: "ready" as const,
        installation: { status: "installed" as const },
      };
      try {
        // Claim and read the cursor together so two server processes cannot replay
        // an older cursor selected before the previous process saved it.
        const [claimed] = await this.prisma.pluginConnection.updateManyAndReturn({
          where: {
            ...current,
            OR: [
              { eventsPolledAt: null },
              { eventsPolledAt: { lte: new Date(now.getTime() - interval + TICK_MS / 2) } },
            ],
          },
          data: { eventsPolledAt: now },
          select: {
            id: true,
            configuration: true,
            credentials: true,
            runtimeGeneration: true,
            eventCursor: true,
          },
        });
        if (!claimed) continue;
        const lease = { ...current, eventsPolledAt: now };
        const result = parsePollResult(
          await this.callHostTool(claimed, poll.pollTool, {
            cursor: claimed.eventCursor,
            mailboxes: Object.fromEntries(mailboxes),
          })
        );
        for (const raw of result.events) {
          const data = jsonObject(raw);
          const inbox = routineEmailAddress(data.channel);
          if (!inbox || !mailboxes.has(inbox)) continue;
          let event: AutomationEvent;
          try {
            event = parseAutomationEvent({
              ...data,
              source: "email",
              mailProvider: connection.installation.pluginKey,
              mailboxId: claimed.id,
              channel: inbox,
            });
          } catch (error) {
            console.warn(
              "Email event was rejected",
              error instanceof Error ? error.message : String(error)
            );
            continue;
          }
          // A new authentication or a newer poll may supersede this one while the provider is slow.
          if (!(await this.prisma.pluginConnection.count({ where: lease }))) break;
          await this.routines.dispatchEmailEvent(event);
        }
        await this.prisma.pluginConnection.updateMany({
          where: lease,
          data: { eventCursor: result.cursor === null ? Prisma.DbNull : toJson(result.cursor) },
        });
        this.failureLoggedAt.delete(connection.id);
      } catch (error) {
        const last = this.failureLoggedAt.get(connection.id) ?? 0;
        if (now.getTime() - last >= FAILURE_LOG_INTERVAL_MS) {
          this.failureLoggedAt.set(connection.id, now.getTime());
          console.warn(
            `Email event poll failed for ${connection.installation.pluginKey}/${connection.alias}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }
  }
}
