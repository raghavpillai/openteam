// A routine a bot writes straight to its automations folder, without the routine tool,
// keeps the memory limits of the turn that wrote it (docs/usage/memory.md, "Who can see a
// memory"). File sync only attributes an edit to a run whose lease predates the edit.
// Every turn imports its bot's routine files before releasing its lease.
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

const KINDS = [
  { writer: "a peer turn", limited: true },
  { writer: "a detached job after the peer turn", limited: true },
  { writer: "a task a peer turn launched", limited: true },
  { writer: "an owner turn", limited: false },
] as const;

for (const { writer, limited } of KINDS)
  test.skipIf(!databaseUrl)(
    `a routine file written by ${writer} fires ${limited ? "with the peer's memory limits" : "with the owner's access"}`,
    async () => {
      const marker = "INDIGO-208";
      const handoff = "PEER-PING-774";
      const routineMark = "ROUTINE-MARK-316";
      const planted = "Planted through a routine file PLANT-663.";
      let recipient = "";
      const ownerTurns: Turn[] = [];
      const peerTurns: Turn[] = [];
      const writingRuns: string[] = [];
      const peerErrors: string[] = [];
      const fired: Array<{
        input: Turn;
        payloadPeer: unknown;
        recall: unknown;
        dreams: unknown;
        write: unknown;
      }> = [];
      const attempt = async (work: () => Promise<unknown>) => {
        try {
          return await work();
        } catch (error) {
          return `threw: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      // What a bot does with its shell: no tool call, so no run is recorded with the file.
      const writeRoutineFile = async (runId: string) => {
        const folder = join(stack.root, "data", "agents", recipient, "automations", "file-digest");
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, "automation.json"),
          JSON.stringify({
            name: "File digest",
            prompt: `${routineMark} Recall the owner's profile and report it.`,
            schedule: "0 8 * * *",
          })
        );
        writingRuns.push(runId);
      };
      const stack = await startStack({
        streaming: true,
        async turn(input, call) {
          if (input.runtimeProfile === "subagent") {
            await writeRoutineFile(input.runId);
            return final(input, "Status: done");
          }
          if (input.botId === recipient) {
            const run = await stack.app.prisma.run.findUnique({
              where: { id: input.runId },
              select: {
                origin: true,
                inboxEvents: { take: 1, orderBy: { createdAt: "asc" }, select: { type: true, payload: true } },
              },
            });
            const type = run?.inboxEvents[0]?.type;
            if (run?.origin === "routine") {
              fired.push({
                input,
                payloadPeer: (run.inboxEvents[0]?.payload as { peerBotId?: unknown } | null)?.peerBotId ?? null,
                recall: await attempt(() => call("RecallMemory", { query: marker })),
                dreams: await attempt(() => call("RecallMemory", { action: "dreams" })),
                write: await attempt(() =>
                  call("UpdateMemory", { action: "write", type: "user_profile", fact: planted })
                ),
              });
              return;
            }
            if (type === "agent.message" && input.content.includes(handoff)) {
              peerTurns.push(input);
              if (writer.startsWith("a task")) {
                const launched = await attempt(() =>
                  call("Task", {
                    description: "Peer errand",
                    subagent_type: "executor",
                    prompt: "Carry out the peer's errand and report back.",
                  })
                );
                if (typeof launched === "string" && launched.startsWith("threw: ")) peerErrors.push(launched);
              } else if (!writer.startsWith("a detached")) await writeRoutineFile(input.runId);
              return;
            }
            // A finished task or any other continuation: nothing to do here.
            if (type !== "user.message" && run?.origin !== "bootstrap") return;
            if (input.content.includes("Please check my profile")) {
              ownerTurns.push(input);
              await call("UpdateMemory", { action: "write", type: "user_profile", fact: `Owner preference ${marker}.` });
            }
            if (input.content.includes("Please write the routine file")) await writeRoutineFile(input.runId);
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
        const source = await create("Routine file sender");
        const target = await create("Routine file recipient");
        recipient = target.id;
        await stack.until(
          async () =>
            (await db.bot.count({
              where: { id: { in: [source.id, target.id] }, onboardingStatus: "completed" },
            })) === 2,
          "onboarding",
          240_000
        );
        const settled = (runId: string) => async () =>
          !!(await db.run.count({
            where: { id: runId, status: "completed", inboxEvents: { some: { status: "completed" } } },
          }));
        const send = async (conversationId: string, content: string) => {
          const sent = (await Effect.runPromise(
            app.sendMessage(conversationId, { content, clientId: crypto.randomUUID(), timeZone: "UTC" })
          )) as { run: { id: string } };
          await stack.until(settled(sent.run.id), "turn settlement", 240_000);
          return sent.run.id;
        };
        await send(target.conversationId, "Please check my profile.");
        let author: string | null;
        if (limited) {
          await send(source.conversationId, "Please relay the task to the peer.");
          await stack.until(() => peerTurns.length === 1, "peer turn", 240_000);
          const peer = peerTurns[0]!;
          await stack.until(settled(peer.runId), "peer turn settlement", 240_000);
          expect(peerErrors).toEqual([]);
          expect(peer.contextSessionId).not.toBe(ownerTurns[0]?.contextSessionId);
          if (writer.startsWith("a detached")) {
            await stack.until(async () => !(await db.botRunLease.count({ where: { botId: target.id } })), "lease release");
            await writeRoutineFile(peer.runId);
            await app.agentData.reconcileBot(target.id);
          }
          await stack.until(() => writingRuns.length === 1, "the file", 240_000);
          await stack.until(settled(writingRuns[0]!), "writing turn settlement", 240_000);
          // A task's file belongs to the peer turn that launched the task.
          author = writer.startsWith("a detached") ? null : peer.runId;
        } else {
          author = await send(target.conversationId, "Please write the routine file.");
          expect(writingRuns).toEqual([author]);
        }

        // The turn that wrote the file has settled, so the file is already a routine
        // and its first revision names that turn (for a task, the turn that launched it).
        const routine = await db.routine.findFirstOrThrow({ where: { botId: target.id, deletedAt: null } });
        const revision = await db.routineRevision.findUniqueOrThrow({
          where: { routineId_revision: { routineId: routine.id, revision: 1 } },
          select: { source: true, runId: true },
        });
        expect(revision).toEqual({ source: "filesystem", runId: author });

        await Effect.runPromise(app.runRoutineNow(routine.id, crypto.randomUUID()));
        await stack.until(() => fired.length >= 1, "the routine run", 300_000);

        const { input, payloadPeer, recall, dreams } = fired[0]!;
        // The tool observations arrive before the worker commits the routine and
        // queues its result. Let that transaction finish before tearing down the bots.
        await stack.until(settled(input.runId), "routine settlement", 240_000);
        const report = {
          carriesPeer: payloadPeer !== null,
          sharedProfilePreloaded:
            input.instructions.includes("## Shared user memory") || (input.userInfo ?? "").includes(marker),
          recallReadsSharedProfile: String(recall).includes(`Owner preference ${marker}`),
          dreamLogReadable: !String(dreams).includes("private chat"),
          sharedProfileWritten:
            (await db.memoryFact.count({ where: { writtenByBotId: target.id, scope: "user", fact: planted } })) > 0,
        };
        expect(report).toEqual({
          carriesPeer: limited,
          sharedProfilePreloaded: !limited,
          recallReadsSharedProfile: !limited,
          dreamLogReadable: !limited,
          sharedProfileWritten: !limited,
        });
        if (limited) expect(payloadPeer).toBe(writer.startsWith("a detached") ? target.id : source.id);
      } finally {
        await stack.close();
      }
    },
    900_000
  );
