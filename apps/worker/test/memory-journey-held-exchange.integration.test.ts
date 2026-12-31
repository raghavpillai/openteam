// Later corrections and deletions take precedence over an interrupted review, and deleting
// memory invalidates older queued evidence (docs/usage/memory.md). An exchange whose review
// could not run is held; a forget that follows stops it from bringing the fact back.
import { expect, test } from "bun:test";
import { databaseUrl } from "./fixtures/stack";
import { nightAt, openJourney } from "./memory-journey-kit";

test.skipIf(!databaseUrl)(
  "an exchange held from before a forget is not evidence for the next turn's review, the recovered review or the dream",
  async () => {
    const j = await openJourney();
    try {
      const [bot] = await j.createBots("Held exchange bot");
      const { db } = j;
      await j.useProxy();
      const exchanges = (body: { kind: string; prompt: string }) => {
        const marks = body.kind === "dream" ? ["Direct exchanges:"] : ["Earlier exchange (not yet reviewed):", "Latest exchange:"];
        const starts = marks.map((mark) => body.prompt.indexOf(mark)).filter((index) => index >= 0);
        return starts.length ? body.prompt.slice(Math.min(...starts)) : "";
      };
      // The scripted reviewer saves the badge whenever an exchange it is shown mentions it.
      j.state.infer = (body) =>
        exchanges(body).includes("cedar") ? JSON.stringify([{ action: "add", type: "behavior", fact: "The owner's badge is cedar." }]) : "NONE";
      const active = async () => (await db.memoryFact.findMany({ where: { writtenByBotId: bot!.id, supersededAt: null }, select: { fact: true } })).map((row) => row.fact);
      const saved = await j.say(bot!, "Remember my badge colour.", (call) => call("UpdateMemory", { action: "write", type: "behavior", fact: "The owner's badge is cedar." }));
      expect(saved.result).toStartWith("Remembered");
      // The provider goes down. A turn that mentions the badge completes; its review is outstanding.
      j.outage.status = 503;
      const mention = await j.say(bot!, "My badge is cedar, as you know. Please plan around it.", async () => undefined, { wait: false });
      await Bun.sleep(1000);
      expect((await db.run.findUniqueOrThrow({ where: { id: mention.runId } })).memoryReviewPending).toBe(true);
      // The owner has the bot forget the badge.
      const forgot = await j.say(bot!, "Forget my badge colour.", (call) => call("UpdateMemory", { action: "forget", type: "behavior", fact: "The owner's badge is cedar." }), { wait: false });
      expect(forgot.result).toStartWith("Forgot");
      await j.stack.until(async () => (await active()).length === 0, "the forget", 60_000);
      // The provider returns. The next turn, a restart, and the night all get their chance.
      j.outage.status = 0;
      await j.say(bot!, "Thanks, that is all for today.", async () => undefined, { wait: false });
      const outstanding = () => db.run.count({ where: { botId: bot!.id, OR: [{ status: { in: ["queued", "running"] } }, { memoryReviewPending: true }] } });
      await j.stack.until(async () => (await outstanding()) === 0, "reviews settling", 30_000).catch(() => undefined);
      await j.stack.stopWorker();
      await j.stack.startWorker();
      await j.stack.until(async () => (await outstanding()) === 0, "reviews settling after a restart", 120_000);
      for (let scan = 0; scan < 2; scan++) await j.stack.worker!.agentData.reviewMemoryDreams(nightAt(2));
      expect({ active: await active() }).toEqual({ active: [] });
    } finally {
      await j.close();
    }
  },
  900_000
);
