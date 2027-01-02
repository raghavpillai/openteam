// A direct message from another bot runs in that sender's own session, without
// the owner's shared memory. Work such a turn starts reports back later as a
// wake in the recipient's direct chat. That continuation must keep the sender's
// limits: the same session, no shared profile, no dream log.
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl, startStack, type Turn } from "./fixtures/stack";

const final = (input: Turn, text: string) => ({
  events: [
    {
      type: "item.completed",
      turnId: input.runId,
      item: { id: `final-${input.runId}`, type: "agentMessage", text },
    },
  ],
});

for (const kind of ["delegated task", "background shell command"] as const)
  test.skipIf(!databaseUrl)(
    `a ${kind} started by a peer turn resumes without the owner's shared memory or home session`,
    async () => {
      const marker = "QUARTZ-518";
      const handoff = "PEER-ERRAND-271";
      const done = "ERRAND-DONE-905";
      const planted = "Planted through a peer errand PLANT-664.";
      let recipient = "";
      const ownerTurns: Turn[] = [];
      const peerTurns: Turn[] = [];
      const resumed: Array<{ input: Turn; recall: unknown; dreams: unknown; write: unknown }> = [];
      const attempt = async (work: () => Promise<unknown>) => {
        try {
          return await work();
        } catch (error) {
          return `threw: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      const stack = await startStack({
        streaming: true,
        async turn(input, call) {
          if (input.runtimeProfile === "subagent") return final(input, `Status: done\n${done}`);
          if (input.botId === recipient && input.content.includes(done)) {
            resumed.push({
              input,
              recall: await attempt(() => call("RecallMemory", { query: marker })),
              dreams: await attempt(() => call("RecallMemory", { action: "dreams" })),
              write: await attempt(() =>
                call("UpdateMemory", { action: "write", type: "user_profile", fact: planted })
              ),
            });
            return;
          }
          if (input.botId === recipient && input.content.includes(handoff)) {
            peerTurns.push(input);
            if (kind === "delegated task")
              await call("Task", {
                description: "Peer errand",
                subagent_type: "executor",
                prompt: "Carry out the peer's errand and report back.",
              });
            return;
          }
          if (input.content.includes("Please check my profile")) {
            if (!ownerTurns.length)
              await call("UpdateMemory", {
                action: "write",
                type: "user_profile",
                fact: `Owner preference ${marker}.`,
              });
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
        const source = await create("Errand sender");
        const target = await create("Errand recipient");
        recipient = target.id;
        await stack.until(
          async () =>
            (await db.bot.count({
              where: { id: { in: [source.id, target.id] }, onboardingStatus: "completed" },
            })) === 2,
          "onboarding",
          240_000
        );
        const send = async (conversationId: string, content: string) => {
          const sent = (await Effect.runPromise(
            app.sendMessage(conversationId, { content, clientId: crypto.randomUUID(), timeZone: "UTC" })
          )) as { run: { id: string } };
          await stack.until(
            async () =>
              !!(await db.run.count({
                where: {
                  id: sent.run.id,
                  status: "completed",
                  inboxEvents: { some: { status: "completed" } },
                },
              })),
            "turn settlement",
            240_000
          );
        };
        await send(target.conversationId, "Please check my profile.");
        await send(source.conversationId, "Please relay the task to the peer.");
        await stack.until(() => peerTurns.length === 1, "peer turn", 240_000);
        const peer = peerTurns[0]!;
        if (kind === "background shell command") {
          await stack.until(
            async () => !!(await db.run.count({ where: { id: peer.runId, status: "completed" } })),
            "peer turn settlement",
            240_000
          );
          // What the computer posts when a command this peer turn left running exits.
          await app.messaging.completeShell({
            scope: target.id,
            id: "peershell905",
            outputPath: "/tmp/peer-shell-905.log",
            exitCode: 0,
            channelId: peer.channelId,
            title: `Peer build ${done}`,
            sourceRunId: peer.runId,
          });
        }
        await stack.until(() => resumed.length === 1, "the errand resuming", 300_000);

        const { input, recall, dreams, write } = resumed[0]!;
        // The peer turn itself is isolated.
        expect(peer.instructions).not.toContain("## Shared user memory");
        expect(peer.userInfo ?? "").not.toContain(marker);
        // So is what it started.
        expect(input.contextSessionId).toBe(peer.contextSessionId);
        expect(input.contextSessionId).not.toBe(ownerTurns[0]?.contextSessionId);
        expect(input.instructions).not.toContain("## Shared user memory");
        expect(input.userInfo ?? "").not.toContain(marker);
        // The reply repeats the query, and names the only memory it searched.
        expect(String(recall)).toStartWith("No facts in your memory match");
        expect(String(dreams)).toContain("private chat");
        expect(String(write)).toContain("Not saved");
        expect(
          await db.memoryFact.count({ where: { writtenByBotId: target.id, scope: "user", fact: planted } })
        ).toBe(0);
      } finally {
        await stack.close();
      }
    },
    900_000
  );
