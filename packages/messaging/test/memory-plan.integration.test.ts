import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrismaClient } from "@openteam/db";
import { AgentDataStore } from "../src/agent-data";

const url = process.env.OPENTEAM_TEST_DATABASE_URL;
test.skipIf(!url)(
  "the learner rolls back an automatic retype of a concurrently saved fact, then retries safely",
  async () => {
    if (!url) throw new Error("Test database required");
    const db = createPrismaClient(url);
    const root = await mkdtemp(join(tmpdir(), "memory-plan-"));
    const botId = crypto.randomUUID();
    const source = "The opening date is Tuesday.";
    const later = "The opening date is Friday.";
    const unrelated = "A partial write must roll back.";
    const exchange = {
      user: "The opening date changed.",
      assistant: "Understood.",
      runId: crypto.randomUUID(),
    };
    const store = new AgentDataStore(db, { root, workspaceRoot: root });
    try {
      await db.bot.create({
        data: { id: botId, status: "active", name: "Plan test", defaultDirectory: root },
      });
      const row = await store.writeMemory(botId, { scope: "agent", tier: "log", fact: source });
      const learner = new AgentDataStore(db, {
        root,
        workspaceRoot: root,
        memoryInference: async ({ prompt }) => {
          expect(prompt).toContain(source);
          expect(prompt).not.toContain(later);
          await store.writeMemory(botId, { scope: "agent", tier: "profile", fact: later });
          return JSON.stringify([
            { action: "add", type: "behavior", fact: unrelated },
            { action: "replace", id: row.id, fact: later },
          ]);
        },
      });
      expect(await learner.recordTurnMemory(botId, exchange)).toBe(false);
      const facts = () =>
        db.memoryFact.findMany({
          where: { writtenByBotId: botId },
          orderBy: { sourceOrdinal: "asc" },
          select: { fact: true, tier: true, supersededAt: true },
        });
      const original = [
        { fact: source, tier: "log", supersededAt: null },
        { fact: later, tier: "profile", supersededAt: null },
      ] as const satisfies Awaited<ReturnType<typeof facts>>;
      expect(await facts()).toEqual(original);
      const retry = (response: string, turn = exchange) =>
        new AgentDataStore(db, {
          root,
          workspaceRoot: root,
          memoryInference: async () => response,
        }).recordTurnMemory(botId, turn);
      // One change that is not a known action refuses the valid change next to it.
      expect(
        await retry(
          JSON.stringify([
            { action: "add", type: "behavior", fact: unrelated },
            { action: "note", fact: "not a known action" },
          ])
        )
      ).toBe(false);
      expect(await facts()).toEqual(original);
      const replace = (fact: string) => JSON.stringify([{ action: "replace", id: row.id, fact }]);
      // The third invalid plan exhausts this turn even across new workers.
      // Acknowledgement must still roll back every proposed change.
      expect(await retry(replace(later))).toBe(true);
      expect(await facts()).toEqual(original);
      expect((await db.bot.findUniqueOrThrow({ where: { id: botId } })).pendingMemoryExchanges).toEqual([]);
      const corrected = "The opening date is Thursday.";
      expect(await retry(replace(corrected), { ...exchange, user: corrected, runId: crypto.randomUUID() })).toBe(true);
      expect(await facts()).toEqual([
        { fact: source, tier: "log", supersededAt: expect.any(Date) },
        original[1],
        { fact: corrected, tier: "log", supersededAt: null },
      ]);
    } finally {
      await db.memoryFact.deleteMany({ where: { writtenByBotId: botId } });
      await db.event.deleteMany({ where: { entityId: botId } });
      await db.bot.deleteMany({ where: { id: botId } });
      await db.$disconnect();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);
