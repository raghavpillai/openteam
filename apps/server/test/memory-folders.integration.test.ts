import { expect } from "bun:test";
import { AgentDataStore } from "@openteam/messaging";
import { Effect } from "effect";
import { errorResponse } from "../src/http";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbItInUTC, gate, type Harness } from "./harness";

dbItInUTC(
  "memory tools isolate named files, pin rules, page over writes, and verify a direct owner turn for cross-writer forget",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("A"),
      b = await h.bot("B");
    const group = await h.channel({
      kind: "group",
      name: "group",
      members: {
        create: [
          { botId: a.id, ordinal: 0 },
          { botId: b.id, ordinal: 1 },
        ],
      },
    });
    h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
    const service = new InternalToolService(
      db,
      { agentData: store } as never,
      new DurableStateService(db, {} as never, store, {} as never),
      async () => {},
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    const tools = async (bot: typeof a, channelId = bot.channel.id, origin = "user") => {
      const runId =
        origin === "user"
          ? (await h.turn(bot, "Check test memories.", { channelId })).runId
          : (await h.run(bot, { channelId, origin })).id;
      return async (tool: "RecallMemory" | "UpdateMemory", args: Record<string, unknown>) =>
        String(
          await Effect.runPromise(
            service.execute({
              botId: bot.id,
              runId,
              conversationId: bot.conversationId,
              channelId,
              deliveryId: null,
              callId: crypto.randomUUID(),
              tool,
              arguments: args,
            })
          )
        );
    };
    const home = await tools(a),
      peer = await tools(b),
      room = await tools(b, group.id);
    const path = "/bot/workstream/fog-finch";
    const write = {
      action: "write",
      type: "workstream",
      path: "/bot/workstream/Fóg Finch",
      fact: "Amber bolt.",
    };
    expect(await home("UpdateMemory", write)).toContain(path);
    expect(await home("UpdateMemory", { ...write, path, fact: "  AMBER   bolt. " })).toContain(
      "already recorded"
    );
    for (const file of ["/bot/place/finch", "/bot/person/finch", "/bot/organization/finch"])
      expect(await home("UpdateMemory", { ...write, type: "world", path: file })).toContain(file);
    await expect(home("UpdateMemory", { ...write, path: "/me/profile" })).rejects.toThrow("path");
    expect(await peer("RecallMemory", { query: "bolt", path: "/bot" })).toContain("No facts");
    expect(await home("RecallMemory", { query: "bolt", type: "world" })).toContain("Top 3 matches");
    const id = (await db.memoryFact.findFirstOrThrow({ where: { path, writtenByBotId: a.id } })).id;
    await expect(
      home("UpdateMemory", {
        ...write,
        action: "replace",
        id,
        path: "/bot/workstream/different",
        fact: "Red bolt.",
      })
    ).rejects.toThrow(`That id names a workstream fact in ${path}. Repeat the correction with type workstream and leave the path out.`);
    expect(
      await home("UpdateMemory", { ...write, action: "replace", id, fact: "Red bolt." })
    ).toContain("Corrected");
    for (const fact of ["B.", "C.", "D.", "E."]) await home("UpdateMemory", { ...write, fact });
    const request = { action: "list", path, limit: 2 };
    const first = await home("RecallMemory", request);
    const cursor = first.match(/Next cursor: (\S+)/)?.[1];
    expect(cursor).toBeTruthy();
    expect(first).toContain("5 facts");
    expect(first).toContain(" E.");
    expect(first).toContain(" D.");
    expect(first.indexOf(" E.")).toBeLessThan(first.indexOf(" D."));
    await home("UpdateMemory", { ...write, fact: "F." });
    const second = await home("RecallMemory", { ...request, cursor, limit: 3 });
    expect(second).toContain("6 facts");
    expect(second).toContain(" C.");
    expect(second).toContain("Red bolt.");
    expect(second).not.toContain(" D.");
    await expect(home("RecallMemory", { ...request, cursor, path: "/bot" })).rejects.toThrow(
      "cursor"
    );
    await expect(peer("RecallMemory", { ...request, cursor })).rejects.toThrow("cursor");
    // A mistake in the request is the caller's to correct: HTTP 400 with the
    // message, never a server error. "database" in a path is not an outage.
    for (const [input, code, message] of [
      [{ action: "open", path: "/bot/projects/database-migration" }, "invalid_memory_path", "Unknown memory path /bot/projects/database-migration."],
      [{ action: "open", path: "/bot/workstream" }, "invalid_memory_path", "/bot/workstream is a folder. Use action list to see its files."],
      [{ ...request, after: "2026-02-30" }, "invalid_memory_request", "Use a valid UTC date in YYYY-MM-DD format"],
      [{ ...request, cursor: "abc" }, "invalid_memory_cursor", "Invalid memory cursor"],
      [{ ...request, cursor, path: "/bot" }, "memory_cursor_stale", "Memory cursor is stale or belongs to another request. Restart the listing."],
      [{}, "invalid_memory_request", "RecallMemory search requires a query"],
      [{ action: "find", query: "bolt" }, "invalid_memory_request", "action: "],
    ] as const) {
      const response = errorResponse(await home("RecallMemory", input).then(() => null, (error) => error));
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect({ input, code: body.error.code }).toEqual({ input, code });
      expect(body.error.message).toContain(message);
    }
    const opened = await home("RecallMemory", { ...request, action: "open" });
    expect(opened).toContain(" E.");
    expect(opened).toContain(" F.");
    expect(opened.indexOf(" E.")).toBeLessThan(opened.indexOf(" F."));
    await home("UpdateMemory", { ...write, action: "forget", fact: "red bolt." });
    expect(await home("RecallMemory", { query: "bolt", path })).toContain("No facts");
    expect(await home("RecallMemory", { query: "bolt", type: "world" })).toContain("Top 3 matches");

    await home("UpdateMemory", { action: "write", type: "behavior", fact: "Use a dateline." });
    const shared = { type: "user_profile", fact: "The fictional badge is OPAL-819." };
    await home("UpdateMemory", { ...shared, action: "write" });
    const sharedRow = await db.memoryFact.findFirstOrThrow({
      where: { writtenByBotId: a.id, path: "/me/profile" },
    });
    expect(
      await db.run.count({
        where: { botId: a.id, id: sharedRow.turnId ?? "", memoryLearningSuppressed: true },
      })
    ).toBe(1);
    const context = await db.contextSession.create({
      data: { botId: a.id, scope: "fork", scopeId: crypto.randomUUID() },
    });
    const prompt = await store.promptContext(a.id, context.id, a.channelId);
    expect(prompt.memory.facts).toContain("Use a dateline.");
    expect(prompt.memory.facts).toContain("OPAL-819");
    expect(prompt.memory.facts).not.toContain("Amber bolt.");
    const result = await peer("RecallMemory", { action: "open", path: "/me/profile" });
    expect(result).toContain(shared.fact);
    const sharedId = result.match(/OPAL-819\. \[id: ([^;]+)/)?.[1];
    expect(sharedId).toBeTruthy();
    const remove = { ...shared, action: "forget", id: sharedId };
    // Asked for by name in a room, the shared profile is unavailable, not empty.
    for (const request of [
      { query: "OPAL", path: "/me/profile" },
      { action: "open", path: "/me/profile" },
      { action: "list", type: "user_profile" },
    ])
      expect(await room("RecallMemory", request)).toBe(
        "The shared user profile (/me) is available only in the owner's direct chat with you. In a group chat, or in a turn another assistant started, only your own memory under /bot can be read."
      );
    // A search that only leaves shared facts out answers as before.
    expect(await room("RecallMemory", { query: "OPAL" })).toStartWith("No facts in your memory match");
    expect(await room("UpdateMemory", remove)).toContain("Not saved");
    await expect(room("RecallMemory", { action: "dreams" })).rejects.toThrow("private chat");
    expect(await (await tools(b, b.channel.id, "routine"))("UpdateMemory", remove)).toContain(
      "Not saved"
    );
    expect(await peer("UpdateMemory", { ...remove, fact: "Different." })).toContain("Not saved");
    expect(await peer("UpdateMemory", { ...remove, fact: shared.fact.toLowerCase() })).toContain(
      "Not saved"
    );
    expect(await peer("UpdateMemory", remove)).toContain("Forgot");
    expect(await home("RecallMemory", { query: "OPAL-819" })).toContain("No facts");
  },
  30000
);

async function pendingDream(h: Harness) {
  const { db } = h;
  const bot = await h.bot("Stale review");
  const botId = bot.id;
  h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: botId } }));
  const content = "Remember the fictional project code Cedar.";
  const turn = await h.turn(bot, content);
  const message = await db.message.findFirstOrThrow({
    where: { runId: turn.runId, role: "user" },
  });
  await db.channelMessage.create({
    data: { sender: "user", content, clientId: message.clientId, channelId: bot.channel.id },
  });
  await db.inboxEvent.updateMany({ where: { runId: turn.runId }, data: { status: "completed" } });
  const revision =
    (await db.memoryRevision.findUnique({ where: { scope: "user" } }))?.revision ?? 0;
  await db.run.update({
    where: { id: turn.runId },
    data: {
      status: "completed",
      completedAt: new Date(),
      memoryDreamPending: true,
      memoryReviewRevision: revision,
    },
  });
  return { botId, content, turn };
}

dbItInUTC(
  "dreams honor the opt-out and idle period, recover an abandoned job and acknowledge a no-op once",
  async (h) => {
    const { db, dir } = h;
    const { botId, turn } = await pendingDream(h);
    const now = new Date(Date.now() + 2 * 86400000);
    now.setUTCHours(3, 0, 0, 0);
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60000);
    let calls = 0;
    const reviewer = new AgentDataStore(db, {
      root: dir,
      workspaceRoot: dir,
      memoryInference: async () => {
        calls++;
        return "NONE";
      },
    });
    const setting = process.env.OPENTEAM_MEMORY_DREAMING;
    try {
      process.env.OPENTEAM_MEMORY_DREAMING = "false";
      await reviewer.reviewMemoryDreams(now);
      expect(calls).toBe(0);
      process.env.OPENTEAM_MEMORY_DREAMING = "true";
      const where = { id: turn.runId };
      await db.run.update({ where, data: { completedAt: ago(29) } });
      await reviewer.reviewMemoryDreams(now);
      expect(await db.memoryDream.count({ where: { botId } })).toBe(0);
      await db.run.update({ where, data: { completedAt: ago(30) } });
      const job = await db.memoryDream.create({
        data: {
          botId,
          localDay: now.toISOString().slice(0, 10),
          status: "running",
          startedAt: ago(14),
        },
      });
      await reviewer.reviewMemoryDreams(now);
      expect(calls).toBe(0);
      await reviewer.reviewMemoryDreams(ago(-1));
      await reviewer.reviewMemoryDreams(ago(-20));
      await reviewer.reviewMemoryDreams(new Date(now.getTime() + 86400000));
      expect(calls).toBe(1);
      expect(await db.memoryDream.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
        status: "completed",
        attempts: 2,
        turns: 1,
        added: 0,
        corrected: 0,
        retired: 0,
      });
      expect((await db.run.findUniqueOrThrow({ where })).memoryDreamPending).toBe(false);
      expect(await db.memoryDream.count({ where: { botId } })).toBe(1);
    } finally {
      if (setting === undefined) delete process.env.OPENTEAM_MEMORY_DREAMING;
      else process.env.OPENTEAM_MEMORY_DREAMING = setting;
    }
  },
  30000
);

dbItInUTC(
  "a malformed dream retries, then a concurrent owner deletion fences all delayed changes",
  async (h) => {
    const { db, store, dir } = h;
    const { botId, content, turn } = await pendingDream(h);
    await store.writeMemory(botId, { scope: "agent", tier: "log", fact: content });
    const started = gate(),
      release = gate();
    let attempts = 0;
    const reviewer = new AgentDataStore(db, {
      root: dir,
      workspaceRoot: dir,
      memoryInference: async () => {
        attempts++;
        if (attempts === 1)
          return '[{"action":"add","type":"shared_profile","fact":"must be rejected"}]';
        started.resolve();
        await release.promise;
        return JSON.stringify([{ action: "add", type: "behavior", fact: content }]);
      },
    });
    const now = new Date(Date.now() + 86400000 * 2);
    now.setUTCHours(2, 0, 0, 0);
    await reviewer.reviewMemoryDreams(now);
    const job = () => db.memoryDream.findFirstOrThrow({ where: { botId } });
    expect((await job()).status).toBe("failed");
    await reviewer.reviewMemoryDreams(now);
    expect(attempts).toBe(1);
    const retry = reviewer.reviewMemoryDreams(new Date(now.getTime() + 16 * 60000));
    await started.promise;
    try {
      await store.forgetMemory(botId, { scope: "agent", fact: content });
    } finally {
      release.resolve();
    }
    await retry;
    expect(await job()).toMatchObject({ status: "discarded", attempts: 2 });
    expect(await db.memoryFact.count({ where: { writtenByBotId: botId } })).toBe(0);
    await reviewer.reviewMemoryDreams(new Date(now.getTime() + 32 * 60000));
    expect(attempts).toBe(2);
    expect((await db.run.findUniqueOrThrow({ where: { id: turn.runId } })).memoryDreamPending).toBe(
      false
    );
  },
  15000
);
