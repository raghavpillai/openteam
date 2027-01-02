import { expect } from "bun:test";
import { readAgentActivity } from "@openteam/messaging";
import { dbIt } from "./harness";
import { cursorOf, exchange, kit } from "./memory-journey-kit";

dbIt(
  "private activity history pages only this bot's runs, keeping the other-bot overview separate",
  async (h) => {
    const a = await h.bot("Owner"),
      b = await h.bot("Other");
    const { exec } = kit(h, [a, b]);
    const turn = await h.turn(a);
    const call = (args: Record<string, unknown>) =>
      exec(a, turn.runId, a.channel.id, "ReadAgentActivity", args);
    const date = (day: string) => new Date("2024-01-" + day + "T12:00:00Z");
    const seed = async (bot: typeof a, day: string) => {
      const { runId } = await exchange(h, bot, "hidden test message", { completedAt: date(day) });
      await h.db.run.update({
        where: { id: runId },
        data: { createdAt: date(day), startedAt: date(day) },
      });
    };
    await seed(a, "01");
    await seed(a, "02");
    await seed(a, "03");
    await seed(b, "02");
    for (const origin of ["routine", "agent", "group", "event"]) {
      await h.run(a, { origin, status: "completed", createdAt: date("02"), startedAt: date("02") });
    }
    const filters = { after: "2024-01-01", before: "2024-01-03", trigger: "typed", limit: 1 };
    const first = await call(filters);
    expect(first).toContain("2024-01-02T12:00:00.000Z turn typed completed");
    expect(first).not.toContain("hidden test message");
    const cursor = cursorOf(first);
    expect(cursor).toBeTruthy();
    await seed(a, "04");
    const second = await call({ ...filters, cursor });
    expect(second).toContain("2024-01-01T12:00:00.000Z turn typed completed");
    expect(cursorOf(second)).toBeUndefined();
    expect(await call({ ...filters, cursor, trigger: "automatic" })).toContain(
      "Invalid run history cursor"
    );
    expect(await call({ ...filters, cursor, kind: "routine" })).toContain(
      "Invalid run history cursor"
    );
    for (const after of ["2024-02-31", "0000-01-01", "2024-01-01T00:00:00Z"])
      expect(await call({ ...filters, after })).toContain("valid UTC date");
    expect(await call({ ...filters, max_agents: 1 })).toContain("summary filters");
    expect(await call({ ...filters, trigger: "automatic" })).toBe(
      "2024-01-02T12:00:00.000Z turn automatic completed"
    );
    expect(await call({ kind: "routine" })).toContain("routine automatic completed");
    expect(await call({ kind: "routine", trigger: "typed" })).toContain("No routine runs");
    const group = await h.run(a, { origin: "group" });
    expect(await exec(a, group.id, a.channel.id, "ReadAgentActivity", { kind: "turn" })).toContain(
      "private chat only"
    );
    await exchange(h, b, "A recent message");
    expect(await call({})).toContain("Other bots' recent activity");
    await expect(readAgentActivity(h.db, { botId: b.id }, { ...filters, cursor })).rejects.toThrow(
      "Invalid run history cursor"
    );
    await expect(
      readAgentActivity(h.db, { botId: a.id, restricted: true }, filters)
    ).rejects.toThrow("private chat only");
  }
);

dbIt(
  "dream and helper history reports counts and dates, without work content or other bots' runs",
  async (h) => {
    const a = await h.bot("Owner"),
      b = await h.bot("Peer"),
      child = await h.bot("Helper");
    const { exec } = kit(h, [a, b, child]);
    const turn = await h.turn(a);
    const call = (args: Record<string, unknown>) =>
      exec(a, turn.runId, a.channel.id, "ReadAgentActivity", args);
    await h.db.subagent.create({
      data: {
        childBotId: child.id,
        parentBotId: a.id,
        parentRunId: turn.runId,
        parentChannelId: a.channel.id,
        launchCallId: "test",
        description: "private description",
        prompt: "private task",
        subagentType: "general",
        outputPath: "/work",
      },
    });
    const helpers = await call({ kind: "helper", trigger: "automatic" });
    expect(helpers).toContain("helper automatic provisioning");
    expect(helpers).not.toContain("private");
    const startedAt = new Date("2025-02-02T02:00:00Z");
    for (const bot of [a, b]) {
      for (const localDay of ["2025-02-01", "2025-02-02"]) {
        await h.db.memoryDream.create({
          data: {
            botId: bot.id,
            localDay,
            startedAt,
            status: "completed",
            added: bot.id === a.id ? 3 : 9,
            corrected: 1,
            retired: Number(localDay.slice(-1)),
            finishedAt: new Date(+startedAt + 450),
          },
        });
      }
    }
    const options = { kind: "dream", limit: 1 };
    const first = await call(options);
    expect(first).toContain("dream automatic completed 450 ms added 3, corrected 1");
    const cursor = cursorOf(first);
    expect(cursor).toBeTruthy();
    const second = await call({ ...options, cursor });
    expect(second).toContain("dream automatic completed 450 ms added 3, corrected 1");
    expect(second).not.toBe(first.split("\n")[0]);
    expect(cursorOf(second)).toBeUndefined();
    expect(await call({ kind: "dream", before: "2025-02-02" })).toContain("No dream runs");
  }
);
