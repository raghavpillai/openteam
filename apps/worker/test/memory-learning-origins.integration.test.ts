// Which settled runs reach the per-turn learner, and what it is shown as the user's words.
// The real settlement, review dispatch, group round and messaging code run; only inference is scripted.
import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { bareWorker, dbIt, type Harness } from "../../server/test/harness";

type Review = { kind: string; prompt: string };

function workerFor(h: Harness, reviews: Review[]) {
  const agentData = new AgentDataStore(h.db, {
    root: h.dir,
    workspaceRoot: h.dir,
    memoryInference: async ({ kind, prompt }) => {
      reviews.push({ kind, prompt });
      return "NONE";
    },
  });
  return bareWorker({
    prisma: h.db,
    agentData,
    messaging: h.messaging,
    routines: { afterExecution: async () => {} },
    memoryReviews: new Map<string, Promise<void>>(),
    stopping: false,
  });
}

/** The computer reported the turn complete; run the worker's real settlement for it. */
async function settle(h: Harness, worker: any, runId: string) {
  const run = await h.db.run.update({
    where: { id: runId },
    data: { status: "completed", completedAt: new Date() },
    include: { inboxEvents: { orderBy: { createdAt: "asc" }, take: 1 } },
  });
  const inbox = run.inboxEvents[0]!;
  await worker.settleCompletedWake({
    inboxId: inbox.id,
    inboxType: inbox.type,
    runId,
    botId: run.botId,
    ownerId: crypto.randomUUID(),
    origin: run.origin,
    runtimeProfile: "agent",
    deliveryId: run.deliveryId,
    conversationId: run.conversationId,
    channelId: run.channelId,
  });
  return h.db.run.findUniqueOrThrow({ where: { id: runId } });
}

const userLine = (prompt: string) => prompt.slice(prompt.lastIndexOf("Latest exchange:"));

dbIt(
  "a typed direct message is reviewed once, from its visible text, and queued for a dream",
  async (h) => {
    const bot = await h.bot("Origin control");
    const reviews: Review[] = [];
    const worker = workerFor(h, reviews);
    const clientId = crypto.randomUUID();
    const content = "Please remember that I prefer the aisle seat on long flights.";
    await h.db.channelMessage.create({
      data: { channelId: bot.channel.id, sender: "user", content, clientId },
    });
    const context = await h.turn(bot, content, { clientId });
    const settled = await settle(h, worker, context.runId);
    expect(reviews.map((r) => r.kind)).toEqual(["extraction"]);
    expect(userLine(reviews[0]!.prompt)).toContain(`User: ${content}`);
    expect({
      review: settled.memoryReviewPending,
      dream: settled.memoryDreamPending,
    }).toEqual({ review: false, dream: true });
  },
  60000
);

for (const [type, hidden] of [
  [
    "form.response",
    "[SAND_HIDDEN_PROMPT]The user submitted the form. Read its host-provided outcome context and continue.",
  ],
  [
    "draft.response",
    "[SAND_HIDDEN_PROMPT]The draft was sent.\nRead the stored card outcome for full content. Acknowledge newly settled drafts briefly, then continue without repeating already reported results.",
  ],
  [
    "imessage.response",
    "[SAND_HIDDEN_PROMPT]A text you asked to send settled. Read its outcome context and continue.",
  ],
  [
    "template.updated",
    "[SAND_HIDDEN_PROMPT]A shared template changed. Read its outcome context and continue.",
  ],
] as const)
  dbIt(
    `a hidden ${type} wake (no typed message) is not sent to the per-turn learner as the user's words`,
    async (h) => {
      const bot = await h.bot("Hidden wake");
      const reviews: Review[] = [];
      const worker = workerFor(h, reviews);
      // The same call the server makes: origin "user", a host-written hidden prompt, no visible message.
      const context = await h.turn(bot, hidden, {
        type,
        wrapUserContent: false,
        clientId: `${type}:${crypto.randomUUID()}`,
      });
      await h.messaging.sendVisible(context, { type: "text", content: "Thanks, noted." });
      await settle(h, worker, context.runId);
      expect(reviews.map((r) => userLine(r.prompt))).toEqual([]);
    },
    60000
  );

dbIt(
  "a group routine's turns are not sent to the per-turn learner as the user's words",
  async (h) => {
    const member = await h.bot("Routine member");
    const group = await h.channel({
      kind: "group",
      name: "Routine group",
      members: { create: [{ botId: member.id, ordinal: 0 }] },
    });
    h.onClose(async () => {
      const deliveries = await h.db.channelDelivery.findMany({
        where: { round: { channelId: group.id } },
        select: { id: true },
      });
      if (deliveries.length)
        await h.db.idempotencyRecord.deleteMany({
          where: { OR: deliveries.map((d) => ({ scope: { startsWith: `group-outbox:${d.id}:` } })) },
        });
    });
    const reviews: Review[] = [];
    const worker = workerFor(h, reviews);
    // What seedGroupRoutine writes: the saved routine prompt as a system message that starts a round.
    const prompt = "ROUTINE-PROMPT: every morning, summarise the overnight alerts for the team.";
    const seed = await h.db.channelMessage.create({
      data: { channelId: group.id, sender: "system", content: prompt, clientId: crypto.randomUUID() },
    });
    const round = await h.db.$transaction((tx) =>
      h.messaging.createGroupRound(tx, {
        channelId: group.id,
        triggerMessageId: seed.id,
        initiatorBotId: null,
      })
    );
    await h.messaging.advanceRound(round.id);
    const run = await h.db.run.findFirstOrThrow({
      where: { channelId: group.id, delivery: { status: { in: ["queued", "processing"] } } },
    });
    expect(run.origin).toBe("group");
    await h.messaging.sendVisible(
      {
        runId: run.id,
        botId: run.botId,
        conversationId: run.conversationId,
        channelId: group.id,
        deliveryId: run.deliveryId,
        origin: run.origin,
        callId: crypto.randomUUID(),
        isFork: false,
        replyToMessageId: null,
      },
      { type: "text", content: "No alerts overnight." }
    );
    await settle(h, worker, run.id);
    expect(reviews.map((r) => userLine(r.prompt).split("\nAssistant:")[0])).toEqual([]);
  },
  120000
);

dbIt(
  "a group turn triggered by another bot's reply is not sent to the per-turn learner as the user's words",
  async (h) => {
    const first = await h.bot("Group one");
    const second = await h.bot("Group two");
    const group = await h.channel({
      kind: "group",
      name: "Banner group",
      members: {
        create: [
          { botId: first.id, ordinal: 0 },
          { botId: second.id, ordinal: 1 },
        ],
      },
    });
    h.onClose(async () => {
      const deliveries = await h.db.channelDelivery.findMany({
        where: { round: { channelId: group.id } },
        select: { id: true },
      });
      if (deliveries.length)
        await h.db.idempotencyRecord.deleteMany({
          where: { OR: deliveries.map((d) => ({ scope: { startsWith: `group-outbox:${d.id}:` } })) },
        });
    });
    const reviews: Review[] = [];
    const worker = workerFor(h, reviews);
    const active = () =>
      h.db.run.findFirst({
        where: { channelId: group.id, delivery: { status: { in: ["queued", "processing"] } } },
        orderBy: { createdAt: "asc" },
        include: { delivery: { include: { round: { include: { triggerMessage: true } } } } },
      });
    const owner = "Team, which colour did we settle on for the launch banner?";
    const root = await h.db.channelMessage.create({
      data: { channelId: group.id, sender: "user", content: owner, clientId: crypto.randomUUID() },
    });
    const round = await h.db.$transaction((tx) =>
      h.messaging.createGroupRound(tx, {
        channelId: group.id,
        triggerMessageId: root.id,
        initiatorBotId: null,
      })
    );
    await h.messaging.advanceRound(round.id);

    const seen: Array<{ trigger: string; reviewed: number; user: string }> = [];
    for (let turn = 0; turn < 4; turn++) {
      const run = await active();
      if (!run) break;
      const trigger = run.delivery!.round.triggerMessage.sender;
      const marker = `PEER-ONLY-${turn}`;
      await h.messaging.sendVisible(
        {
          runId: run.id,
          botId: run.botId,
          conversationId: run.conversationId,
          channelId: group.id,
          deliveryId: run.deliveryId,
          origin: run.origin,
          callId: crypto.randomUUID(),
          isFork: false,
          replyToMessageId: null,
        },
        { type: "text", content: `${marker}: the user's favourite colour is amber.` }
      );
      const before = reviews.length;
      await settle(h, worker, run.id);
      const mine = reviews.slice(before);
      seen.push({
        trigger,
        reviewed: mine.length,
        user: mine.map((r) => userLine(r.prompt).split("\nAssistant:")[0]!).join("\n"),
      });
    }
    const typed = seen.filter((s) => s.trigger === "user");
    const peer = seen.filter((s) => s.trigger !== "user");
    // The owner's typed message is the evidence for the first round.
    expect(typed.length).toBeGreaterThan(0);
    for (const s of typed) expect(s.user).toContain(`User: ${owner}`);
    // A follow-up round exists and was triggered by a bot's reply.
    expect(peer.length).toBeGreaterThan(0);
    expect(
      peer.map((s) => ({ reviewed: s.reviewed, peerTextShownAsUser: /User: [\s\S]*PEER-ONLY-/.test(s.user) }))
    ).toEqual(peer.map(() => ({ reviewed: 0, peerTextShownAsUser: false })));
  },
  120000
);

dbIt(
  "restart recovery follows only typed same-chat requests, including across a failed reply retry",
  async (h) => {
    const bot = await h.bot("Restarted owner");
    const other = await h.bot("Another owner session");
    const reviews: Review[] = [];
    const worker = workerFor(h, reviews);
    for (const variant of ["recovered", "card", "suppressed", "retired", "foreign", "peer", "deleted", "projected", "stopped"] as const) {
      const owner = variant === "foreign" ? other : bot;
      const clientId = crypto.randomUUID();
      const content = "Only my typed text " + variant;
      if (variant !== "deleted")
        await h.db.channelMessage.create({
          data: {
            channelId: owner.channel.id, clientId, sender: "user", content,
            ...(variant === "projected" ? { metadata: { fromAgent: { id: other.id } } } : {}),
          },
        });
      const original = await h.turn(owner, "INTERNAL-PROMPT-385", {
        clientId, type: variant === "card" ? "widget.response" : "user.message",
      });
      await h.db.run.update({
        where: { id: original.runId },
        data: {
          status: variant === "retired" ? "completed" : "failed",
          memoryLearningSuppressed: variant === "suppressed",
          requestStoppedAt: variant === "stopped" ? new Date() : null,
        },
      });
      const nudge = await h.turn(bot, "HIDDEN-RETRY-822", {
        type: "ack.redrive", origin: "handoff_resume", clientId: "ack-redrive:" + original.runId,
        ...(variant === "peer" ? { peerBotId: other.id } : {}),
      });
      await h.db.run.update({ where: { id: nudge.runId }, data: { status: "interrupted" } });
      const retry = await h.turn(bot, "HOST-RECOVERY-339", {
        type: "runtime.reconcile", origin: "handoff_resume", interruptedRunId: nudge.runId,
      });
      const before = reviews.length;
      const run = await settle(h, worker, retry.runId);
      expect(run.memoryReviewPending).toBe(false);
      expect(run.memoryDreamPending).toBe(variant === "recovered");
      expect(reviews.length - before).toBe(variant === "recovered" ? 1 : 0);
    }
    expect(reviews).toHaveLength(1);
    expect(userLine(reviews[0]!.prompt)).toContain("User: Only my typed text recovered");
    expect(reviews[0]!.prompt).not.toMatch(/INTERNAL-PROMPT-385|HIDDEN-RETRY-822|HOST-RECOVERY-339/);
  },
  60000
);

dbIt(
  "suppressing learning for a group forget still publishes the answer and completes delivery",
  async (h) => {
    const member = await h.bot("Group forget");
    const group = await h.channel({
      kind: "group", name: "Group room",
      members: { create: [{ botId: member.id, ordinal: 0 }] },
    });
    const message = await h.db.channelMessage.create({
      data: { channelId: group.id, sender: "user", content: "Forget the old name.", clientId: crypto.randomUUID() },
    });
    const round = await h.db.$transaction((tx) =>
      h.messaging.createGroupRound(tx, { channelId: group.id, triggerMessageId: message.id, initiatorBotId: null })
    );
    await h.messaging.advanceRound(round.id);
    const run = await h.db.run.findFirstOrThrow({ where: { channelId: group.id, origin: "group" } });
    const deliveryId = run.deliveryId!;
    h.onClose(() => h.db.idempotencyRecord.deleteMany({ where: { scope: { startsWith: `group-outbox:${deliveryId}:` } } }));
    const reviews: Review[] = [];
    await h.store.suppressMemoryLearning(member.id, run.id);
    const answer = "Please ask me in a direct chat.";
    await h.messaging.sendVisible(
      h.context(member, { runId: run.id, origin: "group", channelId: group.id, deliveryId }),
      { type: "text", content: answer }
    );
    await settle(h, workerFor(h, reviews), run.id);
    expect((await h.db.channelDelivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("completed");
    expect(await h.db.channelMessage.count({ where: { channelId: group.id, content: answer } })).toBe(1);
    expect(reviews).toEqual([]);
  },
  60000
);
