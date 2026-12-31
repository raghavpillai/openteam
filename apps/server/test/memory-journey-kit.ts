// Shared helpers for the memory journey tests. They drive the memory tools through
// the same public entry points as the other integration tests.
import { Effect } from "effect";
import { AgentDataStore } from "@openteam/messaging";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import type { Harness, SeededBot } from "./harness";

export const toolService = ({ db, store }: Harness) =>
  new InternalToolService(
    db,
    { agentData: store } as never,
    new DurableStateService(db, {} as never, store, {} as never),
    async () => {},
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

export type Tool = (tool: "RecallMemory" | "UpdateMemory", args: Record<string, unknown>) => Promise<string>;

/** Registers cleanup for the bots and returns helpers that open turns and call tools in them. */
export function kit(h: Harness, bots: SeededBot[]) {
  const ids = bots.map((bot) => bot.id);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: ids } } }));
  h.onClose(() => h.db.memoryDream.deleteMany({ where: { botId: { in: ids } } }));
  h.onClose(() =>
    h.db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } })
  );
  const service = toolService(h);
  const exec = (bot: SeededBot, runId: string, channelId: string, tool: string, args: unknown) =>
    Effect.runPromise(
      service.execute({
        runId,
        botId: bot.id,
        conversationId: bot.conversationId,
        channelId,
        deliveryId: null,
        tool,
        arguments: args,
        callId: crypto.randomUUID(),
      })
    ).then(String, (error) => `THROW ${error instanceof Error ? error.message : String(error)}`);

  /** A turn the owner typed in `channelId` (default: the bot's direct chat). */
  const typed = async (bot: SeededBot, channelId = bot.channel.id, content = "Owner message."): Promise<Tool> => {
    const context = await h.turn(bot, content, { channelId });
    return (tool, args) => exec(bot, context.runId, channelId, tool, args);
  };
  /** A turn with an explicit origin and first inbox event (routine, background, agent). */
  const started = async (
    bot: SeededBot,
    options: { origin?: string; type?: string; payload?: Record<string, unknown>; channelId?: string } = {}
  ): Promise<Tool> => {
    const channelId = options.channelId ?? bot.channel.id;
    const run = await h.run(bot, {
      channelId,
      origin: options.origin ?? "user",
      inboxEvents: {
        create: {
          botId: bot.id,
          conversationId: bot.conversationId,
          type: options.type ?? "user.message",
          payload: options.payload ?? {},
          idempotencyKey: crypto.randomUUID(),
        },
      },
    });
    return (tool, args) => exec(bot, run.id, channelId, tool, args);
  };
  return { typed, started, exec };
}

/** The fact lines of a recall result ("- ..." lines). */
export const lines = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));
export const cursorOf = (text: string) => text.match(/Next cursor: (\S+)/)?.[1];
export const idOf = (text: string, needle: string) => {
  const line = lines(text).find((entry) => entry.includes(needle));
  return line?.match(/\[id: ([0-9a-f-]{36})/)?.[1];
};
export const editableIdOf = (text: string, needle: string) => {
  const line = lines(text).find((entry) => entry.includes(needle));
  return line?.match(/editable id: ([0-9a-f-]{36})/)?.[1] ?? line?.match(/\[id: ([0-9a-f-]{36})/)?.[1];
};

/** A second store over the same database whose reviewer is scripted. */
export function reviewer(
  h: Harness,
  infer: (input: { prompt: string; kind: string }) => Promise<string> | string
) {
  return new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: async (input: { prompt: string; kind: string }) => infer(input),
  } as never);
}

/** The memory block a new conversation of `bot` in `channelId` would start with. */
export async function promptFacts(h: Harness, bot: SeededBot, channelId: string | null = bot.channelId) {
  const context = await h.db.contextSession.create({
    data: { botId: bot.id, scope: "fork", scopeId: crypto.randomUUID() },
  });
  const prompt = await h.store.promptContext(bot.id, context.id, channelId);
  return String((prompt as { memory: { facts: string } }).memory.facts ?? "");
}

export const minute = 60000;

/** A completed, visible direct exchange: queued for a dream, or awaiting its per-turn review. */
export async function exchange(
  h: Harness,
  bot: SeededBot,
  content: string,
  options: { foreground?: boolean; completedAt?: Date; reply?: string } = {}
) {
  const { db } = h;
  const clientId = crypto.randomUUID();
  const userMessageId = crypto.randomUUID();
  const common = { botId: bot.id, conversationId: bot.conversationId };
  const botRow = await db.bot.findUniqueOrThrow({ where: { id: bot.id } });
  const shared = (await db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  const completedAt = options.completedAt ?? new Date();
  const run = await db.run.create({
    data: {
      ...common,
      userMessageId,
      origin: "user",
      status: "completed",
      channelId: bot.channel.id,
      completedAt,
      memoryDreamPending: !options.foreground,
      memoryReviewPending: !!options.foreground,
      memoryReviewRevision: botRow.memoryRevision + shared,
      messages: {
        create: { ...common, id: userMessageId, clientId, role: "user", status: "completed", content },
      },
      inboxEvents: {
        create: {
          ...common,
          type: "user.message",
          payload: { clientId },
          status: "completed",
          idempotencyKey: clientId,
        },
      },
    },
  });
  const message = await db.channelMessage.create({
    data: { channelId: bot.channel.id, sender: "user", content, clientId, createdAt: completedAt },
  });
  if (options.reply)
    await db.channelMessage.create({
      data: {
        channelId: bot.channel.id,
        sender: "agent",
        senderBotId: bot.id,
        sourceRunId: run.id,
        content: options.reply,
        createdAt: completedAt,
      },
    });
  return { runId: run.id, messageId: message.id, content };
}

export const quiet = async <T>(work: () => Promise<T>) => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await work();
  } finally {
    console.warn = warn;
  }
};
