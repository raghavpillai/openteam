import { expect, test } from "bun:test";
import { Effect } from "effect";
import { databaseUrl } from "./fixtures/stack";
import { lines, openJourney, promptOf } from "./memory-journey-kit";

test.skipIf(!databaseUrl)(
  "deleting the writer removes its shared fact from recall and other bots’ cached prompts",
  async () => {
    const j = await openJourney();
    try {
      const [writer, reader] = await j.createBots("Archive writer", "Archive reader");
      const fact = "The owner is allergic to peanuts ARCHIVE-1.";
      const saved = await j.say(writer!, "Remember for all bots that I am allergic to peanuts.", (call) => call("UpdateMemory", { action: "write", type: "user_profile", fact }));
      expect(saved.result).toStartWith("Remembered");
      const before = await j.say(reader!, "What should you know about me?", async (call, input) => ({ prompt: promptOf(input), profile: await call("RecallMemory", { action: "open", path: "/me/profile" }) }));
      expect(lines(before.result.profile).some((line) => line.includes("ARCHIVE-1"))).toBe(true);
      expect(before.result.prompt).toContain("ARCHIVE-1");
      await Effect.runPromise(j.app.archiveBot(writer!.id));
      const after = await j.say(reader!, "What should you know about me now?", async (call, input) => ({ prompt: promptOf(input), profile: await call("RecallMemory", { action: "open", path: "/me/profile" }), search: await call("RecallMemory", { query: "allergic peanuts" }) }));
      expect({ profile: lines(after.result.profile).some((line) => line.includes("ARCHIVE-1")), search: lines(after.result.search).some((line) => line.includes("ARCHIVE-1")), prompt: after.result.prompt.includes("ARCHIVE-1") }).toEqual({ profile: false, search: false, prompt: false });
      await j.db.retiredAgent.deleteMany({ where: { id: writer!.id } });
    } finally {
      await j.close();
    }
  },
  900_000
);
