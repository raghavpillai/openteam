import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RoutineService } from "@openteam/messaging";
import { bareWorker, dbIt, type Harness, interceptTransactions } from "./harness";

const marker = "Shared preference VERBENA-891";
async function setup(h: Harness) {
  const { db, messaging, store } = h;
  const bot = await h.bot("Recipient"),
    peer = await h.bot("Sender");
  const worker = bareWorker({ prisma: db, messaging, agentData: store, workspaceRoot: h.dir });
  const base = { botId: bot.id, channelId: bot.channel.id, priority: 300 };
  const finish = async (runId: string) => {
    const data = { status: "completed" as const, completedAt: new Date() };
    await db.run.update({ where: { id: runId }, data });
    await db.inboxEvent.updateMany({ where: { runId }, data });
    await db.botRunLease.deleteMany({ where: { runId } });
  };
  const sender = await h.turn(bot, "Peer request", {
    origin: "agent",
    type: "agent.message",
    peerBotId: peer.id,
  });
  const owner = await h.turn(bot);
  await finish(sender.runId);
  await finish(owner.runId);
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: bot.id } }));
  await store.writeMemory(bot.id, {
    scope: "user",
    tier: "profile",
    path: "/me/profile",
    fact: marker,
  });
  const prompt = (claim: {
    contextSessionId: string;
    runChannelId: string;
    origin: string;
    peerBotId?: string;
  }) =>
    messaging.platformPrompt(
      bot.id,
      claim.contextSessionId,
      "",
      claim.runChannelId,
      undefined,
      claim.origin,
      claim.peerBotId
    );
  return { bot, peer, worker, base, sender, owner, finish, prompt };
}

dbIt(
  "a live disconnect while answering a peer's widget preserves the sender across recovery",
  async (h) => {
    const { bot, peer, worker, base, sender, prompt } = await setup(h);
    await h.db.$transaction((tx) =>
      h.messaging.enqueueWake(tx, {
        ...base,
        type: "widget.response",
        origin: "user",
        content: "Widget choice",
        clientId: crypto.randomUUID(),
        continuesRunId: sender.runId,
      })
    );
    const card = await worker.claim(bot.id);
    expect(card.peerSession).toBe(true);
    await h.db.run.update({ where: { id: card.runId }, data: { inputDeliveredAt: new Date() } });
    await h.db.channelMessage.create({
      data: {
        channelId: base.channelId,
        sender: "agent",
        senderBotId: bot.id,
        sourceRunId: card.runId,
        content: "On it.",
        clientId: crypto.randomUUID(),
      },
    });
    await worker.fail(card, new Error("stream disconnected"), true);
    const resumed = await worker.claim(bot.id);
    expect(resumed).toMatchObject({
      inboxType: "runtime.reconcile",
      peerSession: true,
      peerBotId: peer.id,
    });
    expect(resumed.content).toContain("Widget choice");
    expect(JSON.stringify(await prompt(resumed))).not.toContain(marker);
  }
);

dbIt(
  "an interrupted replay receipt rolls back both delivery watermarks and can be retried",
  async (h) => {
    const { bot, worker, base } = await setup(h);
    const previous = await h.run(bot, { status: "failed" });
    const later = await h.turn(bot);
    const inbox = await h.db.inboxEvent.findFirstOrThrow({ where: { runId: later.runId } });
    const claim = { botId: base.botId, runId: later.runId, inboxId: inbox.id };
    const delivered = () =>
      h.db.run.count({
        where: {
          id: { in: [previous.id, later.runId] },
          inputDeliveredAt: { not: null },
        },
      });
    worker.prisma = interceptTransactions(h.db, (_, property) =>
      property === "$executeRaw"
        ? () => {
            throw new Error("receipt unavailable");
          }
        : undefined
    );
    await expect(worker.recordInputDelivery(claim, [previous.id])).rejects.toThrow(
      "receipt unavailable"
    );
    expect(await delivered()).toBe(0);
    worker.prisma = h.db;
    await worker.recordInputDelivery(claim, [previous.id]);
    expect(await delivered()).toBe(2);
    expect(
      (await h.db.inboxEvent.findUniqueOrThrow({ where: { id: inbox.id } })).payload
    ).toMatchObject({ replayedRunIds: [previous.id] });
  }
);

for (const source of ["detached", "group"] as const) {
  dbIt(
    `a scheduled routine authored by a ${source} writer never inherits direct-chat memory`,
    async (h) => {
      const { bot, peer, worker, base, finish, prompt } = await setup(h);
      const folder = join(h.store.botDirectory(bot.id), "automations", "daily-report");
      const write = async () => {
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, "automation.json"),
          JSON.stringify({
            name: "Daily report",
            prompt: "Summarize the report",
            schedule: "0 8 * * *",
          })
        );
      };
      if (source === "group") {
        const room = await h.channel({
          kind: "group",
          name: "Room",
          members: {
            create: [
              { botId: bot.id, ordinal: 0 },
              { botId: peer.id, ordinal: 1 },
            ],
          },
        });
        const trigger = await h.db.channelMessage.create({
          data: {
            channelId: room.id,
            sender: "user",
            content: "@Recipient please set up the report",
            clientId: crypto.randomUUID(),
          },
        });
        const round = await h.db.$transaction((tx) =>
          h.messaging.createGroupRound(tx, {
            channelId: room.id,
            triggerMessageId: trigger.id,
            initiatorBotId: null,
          })
        );
        await h.messaging.advanceRound(round.id);
      } else {
        // Force the delayed import to happen during a completely unrelated DM.
        await write();
        await h.db.$transaction((tx) =>
          h.messaging.enqueueWake(tx, {
            ...base,
            origin: "user",
            type: "user.message",
            content: "What's the weather?",
            clientId: crypto.randomUUID(),
          })
        );
      }
      const claimed = await worker.claim(bot.id);
      expect(JSON.stringify(await prompt(claimed)).includes(marker)).toBe(source === "detached");
      if (source === "group") await write();
      await worker.pickUpRoutineFiles(claimed);
      await finish(claimed.runId);
      const routine = await h.db.routine.findFirstOrThrow({
        where: { botId: bot.id, slug: "daily-report" },
      });
      const revision = await h.db.routineRevision.findFirstOrThrow({
        where: { routineId: routine.id },
      });
      expect(revision.runId).toBe(source === "group" ? claimed.runId : null);
      await new RoutineService(h.db, h.messaging, h.store).dispatchDue(routine.nextRunAt!);
      const scheduled = await worker.claim(bot.id);
      expect(scheduled).toMatchObject({ inboxType: "routine.scheduled", peerBotId: bot.id });
      expect(JSON.stringify(await prompt(scheduled))).not.toContain(marker);
    }
  );
}

dbIt("fifty peer outcomes cannot displace an owner's submitted form from the prompt", async (h) => {
  const { bot, worker, base, owner, sender, prompt } = await setup(h);
  const form = (sourceRunId: string, answer: string) => ({
    channelId: base.channelId,
    sender: "agent" as const,
    senderBotId: bot.id,
    sourceRunId,
    content: "Form",
    clientId: crypto.randomUUID(),
    metadata: {
      type: "user-form",
      cardState: "submitted",
      outcomeId: crypto.randomUUID(),
      outcomeText: answer,
      outcomeEchoed: false,
    },
  });
  await h.db.channelMessage.createMany({
    data: Array.from({ length: 50 }, () => form(sender.runId, "Peer answer")),
  });
  const mine = await h.db.channelMessage.create({ data: form(owner.runId, "Owner answer") });
  await h.db.$transaction((tx) =>
    h.messaging.enqueueWake(tx, {
      ...base,
      origin: "user",
      type: "form.response",
      content: "Form submitted",
      clientId: crypto.randomUUID(),
      continuesRunId: owner.runId,
    })
  );
  const view = await prompt(await worker.claim(bot.id));
  expect(view.ambientContext).toContain("Owner answer");
  expect(view.ambientContext).not.toContain("Peer answer");
  expect(view.acknowledgement?.outcomeIds?.map((row) => row.messageId)).toEqual([mine.id]);
});

for (const variant of ["control", "treatment"] as const) {
  dbIt(
    `draft notifications, receipts and continuations stay separate for peer and owner (${variant})`,
    async (h) => {
      const { bot, peer, worker, base, owner, sender, prompt, finish } = await setup(h);
      const post = async (sourceRunId: string, tag: string) => {
        const card = await h.db.channelMessage.create({
          data: {
            channelId: base.channelId,
            sender: "agent",
            senderBotId: bot.id,
            sourceRunId,
            content: "Draft",
            clientId: crypto.randomUUID(),
            metadata: {
              type: "external-draft",
              cardState: "sent",
              outcomeId: crypto.randomUUID(),
              outcomeText: tag + " outcome",
              outcomeEchoed: false,
              draftNotification: { variant },
              draft: { platform: "email", subject: tag, to: [tag + "@example.net"] },
            },
          },
        });
        const wake = await h.db.$transaction((tx) =>
          h.messaging.enqueueDraftOutcome(
            tx,
            {
              ...base,
              origin: "user",
              type: "draft.response",
              content: "Draft settled",
              clientId: crypto.randomUUID(),
              continuesRunId: sourceRunId,
            },
            variant === "treatment"
          )
        );
        return { id: card.id, runId: wake.run.id };
      };
      const theirs = await post(sender.runId, "peer");
      const mine = await post(owner.runId, "owner");
      await h.db.inboxEvent.updateMany({
        where: { botId: bot.id, type: "draft.response" },
        data: { availableAt: new Date(0) },
      });
      for (const [expected, other, tag] of [
        [theirs, mine, "peer"],
        [mine, theirs, "owner"],
      ] as const) {
        const claim = await worker.claim(bot.id);
        expect(claim.runId).toBe(expected.runId);
        expect(claim.peerBotId).toBe(tag === "peer" ? peer.id : undefined);
        expect(claim.content).toContain(expected.id);
        expect(claim.content).not.toContain(other.id);
        const snapshot = await h.messaging.draftReplySnapshot(claim);
        expect(snapshot.cards.map((row) => row.id)).toEqual([expected.id]);
        expect(snapshot.counts.sent).toBe(1);
        await h.messaging.flushDraftNotification(claim);
        const view = await prompt(claim);
        expect(view.ambientContext).toContain(tag + " outcome");
        expect(view.acknowledgement?.outcomeIds?.map((row) => row.messageId)).toEqual([
          expected.id,
        ]);
        await finish(claim.runId);
      }
    }
  );
}
