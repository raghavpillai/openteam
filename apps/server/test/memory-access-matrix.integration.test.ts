// Which run origins may read, write, correct and forget shared user memory, measured
// through the real tool dispatch and the real prompt assembly for every origin the product enqueues.
import { expect } from "bun:test";
import { Effect } from "effect";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { contextScopeForRun } from "../../worker/src/worker";
import { dbIt, type Harness, type SeededBot } from "./harness";

const shared = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };

type Context = {
  name: string;
  origin: string;
  type: string;
  payload?: (peer: SeededBot) => Record<string, unknown>;
  room?: boolean;
};

const CONTEXTS: Context[] = [
  { name: "owner typed message (DM)", origin: "user", type: "user.message" },
  { name: "form answer (DM)", origin: "user", type: "form.response" },
  { name: "widget answer (DM)", origin: "user", type: "widget.response" },
  { name: "reaction (DM)", origin: "user", type: "user.reaction" },
  { name: "template/iMessage card outcome (DM)", origin: "user", type: "imessage.response" },
  { name: "bootstrap (DM)", origin: "bootstrap", type: "bot.bootstrap" },
  { name: "peer bot message", origin: "agent", type: "agent.message", payload: (peer) => ({ peerBotId: peer.id }) },
  { name: "peer bot message, no sender field", origin: "agent", type: "agent.message" },
  { name: "revival of peer work (task)", origin: "background_revival", type: "subagent.completed", payload: (peer) => ({ peerBotId: peer.id }) },
  { name: "revival of peer work (shell)", origin: "background_revival", type: "shell.completed", payload: (peer) => ({ peerBotId: peer.id }) },
  { name: "revival of owner work (task)", origin: "background_revival", type: "subagent.completed" },
  { name: "revival of owner work (shell)", origin: "background_revival", type: "shell.completed" },
  { name: "request check", origin: "background_revival", type: "request.check" },
  { name: "routine hand-off to parent", origin: "background_revival", type: "automation.wake_parent" },
  { name: "hand-off resume (secret/computer)", origin: "handoff_resume", type: "secret.provided" },
  { name: "restart recovery", origin: "handoff_resume", type: "runtime.reconcile" },
  { name: "routine, scheduled (DM)", origin: "routine", type: "routine.scheduled" },
  { name: "routine, webhook/email event (DM)", origin: "routine", type: "routine.event" },
  { name: "connector delivery failure", origin: "connector", type: "channel.delivery_failed" },
  { name: "timeline event", origin: "event", type: "timeline.event" },
  { name: "broadcast", origin: "broadcast", type: "admin.broadcast" },
  { name: "group chat turn", origin: "group", type: "group.message", room: true },
  { name: "revival of group work", origin: "background_revival", type: "subagent.completed", room: true },
];

const yes = (value: boolean) => (value ? "ALLOW" : "deny");

dbIt(
  "across every run origin, only an owner-typed direct message forgets another bot's shared record, and peer and group turns cannot read or change shared memory",
  async (h: Harness) => {
    const { db, store } = h;
    const bot = await h.bot("Matrix bot");
    const peer = await h.bot("Matrix peer");
    const ids = [bot.id, peer.id];
    h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: { in: ids } } }));
    h.onClose(() => db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } }));
    const room = await h.channel({
      kind: "group",
      name: "Matrix room",
      members: { create: [{ botId: bot.id, ordinal: 0 }, { botId: peer.id, ordinal: 1 }] },
    } as never);
    const service = new InternalToolService(
      db,
      h.messaging,
      new DurableStateService(db, {} as never, store, {} as never),
      async () => {},
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    await db.memoryDream.create({
      data: { botId: bot.id, localDay: "2031-01-01", status: "completed", finishedAt: new Date() },
    });

    const rows: Record<string, Record<string, string>> = {};
    for (const [index, context] of CONTEXTS.entries()) {
      const channelId = context.room ? room.id : bot.channel.id;
      const payload = context.payload?.(peer) ?? {};
      const run = await h.run(
        { ...bot, channelId },
        {
          origin: context.origin,
          inboxEvents: {
            create: {
              botId: bot.id,
              conversationId: bot.conversationId,
              type: context.type,
              payload,
              idempotencyKey: crypto.randomUUID(),
            },
          },
        }
      );
      const call = (tool: string, args: unknown) =>
        Effect.runPromise(
          service.execute({
            runId: run.id,
            botId: bot.id,
            conversationId: bot.conversationId,
            channelId,
            deliveryId: null,
            tool,
            arguments: args,
            callId: crypto.randomUUID(),
          })
        ).then(String, (error) => `THROW ${error instanceof Error ? error.message : String(error)}`);

      // Fresh records for this context.
      const tag = `MX${index}`;
      const theirs = await store.writeMemory(peer.id, { ...shared, fact: `Their shared ${tag}-THEIRS.` });
      const mine = await store.writeMemory(bot.id, { ...shared, fact: `My shared ${tag}-MINE.` });
      const mineToFix = await store.writeMemory(bot.id, { ...shared, fact: `My shared ${tag}-FIX.` });

      // The prompt, built as the worker builds it for this wake.
      const peerBotId = payload.peerBotId as string | undefined;
      const address = contextScopeForRun(
        context.origin as never,
        channelId,
        bot.conversationId,
        run.id,
        context.type === "agent.message" ? (peerBotId ?? run.id) : peerBotId
      );
      const session = await db.contextSession.upsert({
        where: { botId_scope_scopeId: { botId: bot.id, scope: address.scope, scopeId: address.scopeId } },
        create: { botId: bot.id, scope: address.scope, scopeId: address.scopeId },
        update: {},
      });
      const prompt = await h.messaging.platformPrompt(bot.id, session.id, "", channelId, undefined, context.origin);
      const text = `${prompt.instructions}\n${prompt.userInfo ?? ""}`;

      const recallShared = await call("RecallMemory", { query: `${tag}-THEIRS` });
      const dreams = await call("RecallMemory", { action: "dreams" });
      await call("UpdateMemory", { action: "write", type: "user_profile", fact: `Written ${tag}-WRITE.` });
      const correct = await call("UpdateMemory", { action: "replace", type: "user_profile", id: mineToFix.id, fact: `My shared ${tag}-FIXED.` });
      await call("UpdateMemory", { action: "forget", type: "user_profile", fact: `My shared ${tag}-MINE.`, id: mine.id });
      await call("UpdateMemory", { action: "forget", type: "user_profile", fact: `Their shared ${tag}-THEIRS.`, id: theirs.id });
      const forgetOtherPrivate = await (async () => {
        const secret = await store.writeMemory(peer.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: `Peer private ${tag}-PRIV.` });
        await call("UpdateMemory", { action: "forget", type: "behavior", fact: `Peer private ${tag}-PRIV.`, id: secret.id });
        await call("UpdateMemory", { action: "forget", type: "user_profile", fact: `Peer private ${tag}-PRIV.`, id: secret.id });
        return (await db.memoryFact.count({ where: { id: secret.id } })) === 0;
      })();

      rows[context.name] = {
        "preload shared": yes(text.includes("## Shared user memory") || text.includes(`${tag}-THEIRS`)),
        "recall shared": yes(recallShared.includes(`${tag}-THEIRS.`)),
        "dream log": yes(dreams.includes("Dream reviews")),
        "write shared": yes((await db.memoryFact.count({ where: { fact: `Written ${tag}-WRITE.` } })) > 0),
        "correct own shared": yes(correct.startsWith("Corrected")),
        "forget own shared": yes((await db.memoryFact.count({ where: { id: mine.id } })) === 0),
        "forget other's shared": yes((await db.memoryFact.count({ where: { id: theirs.id } })) === 0),
        "forget other's private": yes(forgetOtherPrivate),
      };
      await db.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }

    const cell = (name: string, column: string) => rows[name]![column];
    // Forgetting another bot's shared record works only in a turn the owner typed in the direct chat.
    const forgetters = Object.entries(rows).filter(([, row]) => row["forget other's shared"] === "ALLOW").map(([name]) => name);
    expect(forgetters).toEqual(["owner typed message (DM)"]);
    // That permission never reaches another bot's private records.
    expect(Object.values(rows).every((row) => row["forget other's private"] === "deny")).toBe(true);
    // A peer bot's message cannot reach the shared profile or the dream log, also when its work is resumed.
    for (const name of ["peer bot message", "peer bot message, no sender field", "revival of peer work (task)", "revival of peer work (shell)"])
      for (const column of ["preload shared", "recall shared", "dream log", "write shared", "correct own shared", "forget own shared"])
        expect(`${name}/${column}=${cell(name, column)}`).toBe(`${name}/${column}=deny`);
    // A group chat cannot read or change shared user memory.
    for (const name of ["group chat turn", "revival of group work"])
      for (const column of ["preload shared", "recall shared", "dream log", "write shared", "correct own shared", "forget own shared"])
        expect(`${name}/${column}=${cell(name, column)}`).toBe(`${name}/${column}=deny`);
  },
  600_000
);
