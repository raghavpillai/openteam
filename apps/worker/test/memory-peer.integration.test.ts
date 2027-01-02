import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl, startStack, type Turn } from "./fixtures/stack";

test.skipIf(!databaseUrl)(
  "a direct peer wake cannot inherit its recipient's home memory or leak handoffs into reviews",
  async () => {
    const marker = "LAGOON-711";
    const handoff = "PEER-ONLY-903";
    const receipt = crypto.randomUUID();
    const save = { action: "write", type: "user_profile", fact: `Owner preference ${marker}.` };
    const ownerTurns: Turn[] = [];
    const peerTurns: Turn[] = [];
    const reviews: { kind: string; prompt: string }[] = [];
    let recipient = "";
    const stack = await startStack({
      streaming: true,
      infer(body) {
        reviews.push(body);
        return "NONE";
      },
      async turn(input, call) {
        if (input.botId === recipient && input.content.includes(handoff)) {
          expect(input.instructions).not.toContain("## Shared user memory");
          expect(input.userInfo).not.toContain(marker);
          expect(input.prependMessages ?? []).toHaveLength(0);
          expect(await call("RecallMemory", { query: marker })).toContain("No facts");
          await expect(call("RecallMemory", { action: "dreams" })).rejects.toThrow("private chat");
          await expect(call("UpdateMemory", save, receipt)).rejects.toThrow("call id");
          expect(await call("UpdateMemory", { ...save, action: "forget" })).toContain("Not saved");
          expect(await call("UpdateMemory", { ...save, fact: "Injected." })).toContain("Not saved");
          peerTurns.push(input);
          return;
        }
        if (input.content.includes("Please check my profile")) {
          if (!ownerTurns.length) {
            expect(await call("UpdateMemory", save, receipt)).toContain("Remembered");
          } else {
            expect(input.userInfo).toContain(marker);
            expect(await call("RecallMemory", { query: marker })).toContain(marker);
          }
          ownerTurns.push(input);
        }
        if (input.content.includes("Please relay the task")) {
          await call("SendToAgent", { target_id: recipient, message: handoff });
          await call("SendToUser", { type: "text", content: "Handoff complete." });
        } else {
          await call("SendToUser", { type: "text", content: "Ready." });
        }
      },
    });
    try {
      const { app } = stack;
      const db = app.prisma;
      const create = (name: string) =>
        Effect.runPromise(app.createBot({ name, clientRequestId: crypto.randomUUID() }));
      const source = await create("Memory sender");
      const target = await create("Memory recipient");
      recipient = target.id;
      await stack.until(
        async () =>
          (await db.bot.count({
            where: { id: { in: [source.id, target.id] }, onboardingStatus: "completed" },
          })) === 2,
        "onboarding"
      );
      const send = async (conversationId: string, content: string) => {
        const result = await Effect.runPromise(
          app.sendMessage(conversationId, {
            content,
            clientId: crypto.randomUUID(),
            timeZone: "UTC",
          })
        );
        if (!result || typeof result !== "object" || !("run" in result))
          throw new Error("Expected a run");
        const { run } = result;
        if (!run || typeof run !== "object" || !("id" in run) || typeof run.id !== "string")
          throw new Error("Expected a run ID");
        const runId = run.id;
        await stack.until(
          async () =>
            !!(await db.run.count({
              where: {
                id: runId,
                status: "completed",
                memoryReviewPending: false,
                inboxEvents: { some: { status: "completed" } },
              },
            })),
          "turn settlement"
        );
      };
      await send(target.conversationId, "Please check my profile.");
      await send(source.conversationId, "Please relay the task to the peer.");
      await stack.until(
        async () =>
          peerTurns.length === 1 &&
          !!(await db.run.count({
            where: { botId: target.id, origin: "agent", status: "completed" },
          })),
        "direct agent reply"
      );
      expect(peerTurns[0]?.channelId).toBe(target.dmChannelId);
      expect(peerTurns[0]?.contextSessionId).not.toBe(ownerTurns[0]?.contextSessionId);
      expect(peerTurns[0]?.sessionPath).toBeNull();
      await send(source.conversationId, "Please relay the task again.");
      await stack.until(
        async () =>
          peerTurns.length === 2 &&
          (await db.run.count({
            where: { botId: target.id, origin: "agent", status: "completed" },
          })) === 2,
        "repeat direct agent reply"
      );
      expect(peerTurns[1]?.contextSessionId).toBe(peerTurns[0]?.contextSessionId);
      expect(
        await db.memoryFact.count({ where: { writtenByBotId: target.id, scope: "user" } })
      ).toBe(1);
      await send(target.conversationId, "Please check my profile once more.");
      expect(ownerTurns).toHaveLength(2);
      expect(ownerTurns[0]?.contextSessionId).toBe(ownerTurns[1]?.contextSessionId);
      const night = new Date(Date.now() + 2 * 86400000);
      night.setUTCHours(3, 0, 0, 0);
      if (!stack.worker) throw new Error("Expected a running worker");
      await stack.worker.agentData.reviewMemoryDreams(night);
      for (const kind of ["extraction", "dream"]) {
        const prompts = reviews
          .filter((request) => request.kind === kind)
          .map((r) => r.prompt)
          .join("\n");
        expect(prompts).toContain("Handoff complete.");
        expect(prompts).not.toContain(handoff);
      }

      // A delayed delivery must not recreate a context after sender cleanup.
      await stack.stopWorker();
      const peer = await db.inboxEvent.findFirstOrThrow({
        where: { botId: target.id, type: "agent.message" },
      });
      const address = { botId: target.id, conversationId: target.conversationId };
      const queued = await db.run.create({
        data: {
          ...address,
          userMessageId: crypto.randomUUID(),
          channelId: target.dmChannelId,
          origin: "agent",
          inboxEvents: {
            create: {
              ...address,
              type: peer.type,
              idempotencyKey: crypto.randomUUID(),
              payload: { ...(peer.payload as object), clientId: crypto.randomUUID() },
            },
          },
        },
      });
      await Effect.runPromise(app.archiveBot(source.id));
      const peerSessions = () =>
        db.contextSession.count({
          where: { botId: target.id, scope: "peer", scopeId: source.id },
        });
      expect(await peerSessions()).toBe(0);
      await stack.startWorker();
      const read = () => db.run.findUniqueOrThrow({ where: { id: queued.id } });
      await stack.until(async () => (await read()).status !== "queued", "late delivery");
      expect((await read()).status).toBe("cancelled");
      expect(await peerSessions()).toBe(0);
      expect(peerTurns).toHaveLength(2);
      await db.retiredAgent.deleteMany({ where: { id: source.id } });
    } finally {
      await stack.close();
    }
  },
  120000
);
