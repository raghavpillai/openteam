import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl, startStack } from "./fixtures/stack";

test.skipIf(!databaseUrl)(
  "a real DM reaches extraction, then one overnight review across concurrent scans, preserving provenance and history",
  async () => {
    let dreams = 0;
    let oldId = "";
    let duplicate = "",
      retained = "";
    let dreamPrompt = "";
    let extractions = 0;
    const stack = await startStack({
      streaming: true,
      infer(body) {
        if (body.kind === "extraction") extractions++;
        if (body.kind === "extraction")
          return JSON.stringify([
            {
              action: "add",
              type: "workstream",
              path: "/bot/workstream/Green Finch",
              fact: "Launch color was jade.",
            },
            { action: "add", type: "behavior", fact: "Begin reports with dates." },
            { action: "add", type: "behavior", fact: "Start reports with dates." },
          ]);
        if (body.kind !== "dream") return "NONE";
        dreams++;
        dreamPrompt = body.prompt;
        return JSON.stringify([
          { action: "merge", id: duplicate, into: retained },
          { action: "replace", id: oldId, fact: "Launch color is now amber." },
          {
            action: "add",
            type: "world",
            path: "/bot/place/Alder Grove",
            fact: "Alder Grove hosts the launch.",
          },
        ]);
      },
      async turn(input, call) {
        if (input.content.includes("Forget that Alder Grove"))
          await call("UpdateMemory", {
            action: "forget",
            type: "world",
            path: "/bot/place/alder-grove",
            fact: "Alder Grove hosts the launch.",
          });
        await call("SendToUser", { type: "text", content: "Understood about the launch." });
      },
    });
    try {
      const { app } = stack;
      const db = app.prisma;
      const bot = await Effect.runPromise(
        app.createBot({ clientRequestId: crypto.randomUUID(), name: "Dream test" })
      );
      const botId = bot.id;
      await stack.until(
        async () =>
          !!(await db.bot.count({
            where: { id: botId, status: "active", onboardingStatus: "completed" },
          })),
        "active"
      );
      await Effect.runPromise(
        app.sendMessage(bot.conversationId, {
          content:
            "Green Finch will launch at Alder Grove. We changed jade to amber. Begin reports with dates.",
          clientId: crypto.randomUUID(),
          timeZone: "UTC",
        })
      );
      await stack.until(
        async () =>
          !!(await db.run.count({
            where: { botId, memoryDreamPending: true, memoryReviewPending: false },
          })),
        "DM queued for a dream",
        15000
      );
      const saved = await db.memoryFact.findFirstOrThrow({
        where: { writtenByBotId: botId, path: "/bot/workstream/green-finch" },
      });
      expect(saved.origin).toBe("extract");
      oldId = saved.id;
      const rules = await db.memoryFact.findMany({
        where: { writtenByBotId: botId, path: "/bot/rules" },
        orderBy: { sourceOrdinal: "asc" },
      });
      if (!rules[0] || !rules[1] || !stack.worker)
        throw new Error("Expected two rules and a running worker");
      duplicate = rules[0].id;
      retained = rules[1].id;
      const memory = stack.worker.agentData;
      const now = new Date(Date.now() + 2 * 86400000);
      now.setUTCHours(3, 0, 0, 0);
      await db.userTimeZoneSettings.upsert({
        where: { id: "global" },
        create: { id: "global", detected: "UTC" },
        update: { detected: "UTC", override: null },
      });
      await memory.reviewMemoryDreams(new Date(now.getTime() + 12 * 3600000));
      expect(dreams).toBe(0);
      await Promise.all([memory.reviewMemoryDreams(now), memory.reviewMemoryDreams(now)]);
      await memory.reviewMemoryDreams(now);
      expect(dreams).toBe(1);
      expect(dreamPrompt).toContain("We changed jade to amber");
      expect(dreamPrompt).toContain("Understood about the launch.");
      expect(dreamPrompt).toContain(oldId);
      const job = await db.memoryDream.findFirstOrThrow({ where: { botId } });
      expect(job).toMatchObject({
        status: "completed",
        turns: 1,
        added: 1,
        corrected: 1,
        retired: 1,
        attempts: 1,
      });
      expect(
        (await db.memoryFact.findUniqueOrThrow({ where: { id: duplicate } })).supersededById
      ).toBe(retained);
      expect(
        await db.memoryFact.count({
          where: { writtenByBotId: botId, turnId: job.id, origin: "dream" },
        })
      ).toBe(2);
      expect(await memory.recallMemory(botId, { query: "amber" })).toContain("saved by a dream");
      expect(await memory.recallMemory(botId, { action: "open", path: saved.path })).not.toContain(
        "jade"
      );
      expect(await memory.recallMemory(botId, { query: "jade", includeHistory: true })).toContain(
        "superseded"
      );
      expect(await memory.recallMemory(botId, { action: "dreams" })).toContain(job.id);
      expect(await db.run.count({ where: { botId, memoryDreamPending: true } })).toBe(0);
      expect(await db.memoryFact.count({ where: { writtenByBotId: botId, scope: "user" } })).toBe(
        0
      );
      const before = extractions;
      await Effect.runPromise(
        app.sendMessage(bot.conversationId, {
          content: "Forget that Alder Grove hosts the launch.",
          clientId: crypto.randomUUID(),
        })
      );
      await stack.until(
        async () =>
          !!(await db.run.count({
            where: {
              botId,
              status: "completed",
              memoryLearningSuppressed: true,
              memoryReviewPending: false,
              memoryDreamPending: false,
              inboxEvents: { some: { status: "completed" } },
            },
          })),
        "forget receipt",
        12000
      );
      expect(extractions).toBe(before);
      await expect(
        memory.recallMemory(botId, { action: "open", path: "/bot/place/alder-grove" })
      ).rejects.toThrow("Memory file not found");
    } finally {
      await stack.close();
    }
  },
  60000
);
