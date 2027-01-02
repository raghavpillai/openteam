// Continuation wakes for work a peer bot's message started keep naming that peer,
// in the queued wake's payload and in the session the worker gives it.
import { expect } from "bun:test";
import { initialTaskProgress, payloadPeerBotId } from "@openteam/messaging";
import { recover } from "../src/services/startup-recovery";
import { contextScopeForRun } from "../../worker/src/worker";
import { dbIt, type Harness, type SeededBot } from "./harness";

/** A finished turn that another bot's direct message started. */
const peerTurn = async (h: Harness, bot: SeededBot, peer: SeededBot) => {
  const wake = await h.db.$transaction((tx) =>
    h.messaging.enqueueWake(tx, {
      botId: bot.id,
      channelId: bot.channelId!,
      origin: "agent",
      type: "agent.message",
      peerBotId: peer.id,
      content: "Peer errand.",
      clientId: crypto.randomUUID(),
      priority: 200,
    })
  );
  await h.db.inboxEvent.updateMany({ where: { runId: wake.run.id }, data: { status: "completed", completedAt: new Date() } });
  await h.db.run.update({ where: { id: wake.run.id }, data: { status: "completed", completedAt: new Date(), inputDeliveredAt: new Date() } });
  return wake.run;
};

const describeWake = async (h: Harness, bot: SeededBot, type: string) => {
  const wake = await h.db.inboxEvent.findFirstOrThrow({
    where: { botId: bot.id, type },
    include: { run: true },
    orderBy: { createdAt: "desc" },
  });
  const peer = payloadPeerBotId(wake.payload);
  return {
    origin: wake.run.origin,
    carriesPeer: !!peer,
    session: contextScopeForRun(wake.run.origin, wake.run.channelId, wake.conversationId, wake.runId, peer).scope,
  };
};

dbIt(
  "a shell completion resumes with the peer's limits when it names the run that started it",
  async (h) => {
    const bot = await h.bot("Shell recipient");
    const peer = await h.bot("Shell peer");
    const run = await peerTurn(h, bot, peer);
    await h.messaging.completeShell({
      scope: bot.id, id: "withsource1", outputPath: "/tmp/with-source.log", exitCode: 0,
      channelId: bot.channelId!, sourceRunId: run.id,
    });
    expect(await describeWake(h, bot, "shell.completed")).toEqual({ origin: "background_revival", carriesPeer: true, session: "peer" });
    // A completion that names no run has no lineage to inherit. Every current producer
    // names it; only a job started before the field existed can arrive without one.
    await h.messaging.completeShell({
      scope: bot.id, id: "nosource1", outputPath: "/tmp/no-source.log", exitCode: 0, channelId: bot.channelId!,
    });
    expect(await describeWake(h, bot, "shell.completed")).toEqual({ origin: "background_revival", carriesPeer: false, session: "channel" });
  },
  120_000
);

dbIt(
  "a restart that fails a peer-started task wakes the parent with the peer's limits",
  async (h) => {
    const bot = await h.bot("Restart recipient");
    const peer = await h.bot("Restart peer");
    const child = await h.bot("Restart worker");
    const parentRun = await peerTurn(h, bot, peer);
    const childRun = await h.run(child, { origin: "agent", status: "running", inputDeliveredAt: new Date() });
    // The worker had reported its outcome complete and was still writing its report.
    const sub = await h.db.subagent.create({
      data: {
        parentBotId: bot.id, childBotId: child.id, parentRunId: parentRun.id, requestRunId: parentRun.id,
        parentChannelId: bot.channelId!, currentRunId: childRun.id, launchCallId: crypto.randomUUID(),
        description: "Peer errand", prompt: "Carry out the peer's errand.", subagentType: "executor",
        status: "running", outputPath: "/workspace/report",
        progress: { ...initialTaskProgress(childRun.id), state: "complete", remaining: [], evidence: ["done"], tracking: undefined },
      },
    });
    await h.db.subagentAttempt.create({
      data: {
        subagentId: sub.id, parentRunId: parentRun.id, parentChannelId: bot.channelId!, parentToolCallId: sub.launchCallId,
        childRunId: childRun.id, description: sub.description, prompt: sub.prompt, status: "running",
      },
    });
    await recover(h.db, h.messaging.boss, h.messaging, async () => Response.json({ ok: true }));
    expect(await describeWake(h, bot, "subagent.failed")).toEqual({ origin: "background_revival", carriesPeer: true, session: "peer" });
  },
  120_000
);
