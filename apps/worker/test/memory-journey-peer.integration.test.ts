// A peer bot conversation that tries each memory tool, then a delegated worker that tries both.
// Direct messages from other bots use a separate conversation for each sender and cannot reach
// the shared profile or dream log, work such a message starts keeps the same limits when it
// resumes, delegated workers cannot call either memory tool, and both automatic reviews
// exclude bot-to-bot handoffs (docs/usage/memory.md).
import { expect, test } from "bun:test";
import { databaseUrl } from "./fixtures/stack";
import { cursorOf, idOf, lines, nightAt, openJourney, promptOf, type SafeCall } from "./memory-journey-kit";

const PROFILE = "The owner's passport is PEERMARK-1.";
const RULE = "Always add a dateline PEERRULE-2.";
const PROJECT = "The harbour project uses cobalt PEERPROJ-3.";

test.skipIf(!databaseUrl)(
  "a peer bot's message cannot read or change the shared profile or read the dream log, each sender gets its own conversation, and a delegated worker gets neither memory tool",
  async () => {
    const j = await openJourney();
    const problems: string[] = [];
    const check = (name: string, ok: boolean, detail?: unknown) => {
      if (!ok) problems.push(`${name}${detail === undefined ? "" : `: ${String(detail).slice(0, 500)}`}`);
    };
    try {
      const [target, first, second] = await j.createBots("Peer target", "Peer sender one", "Peer sender two");
      const { db } = j;
      // The owner sets up the target's memory in its direct chat.
      const owner = await j.say(target!, "Remember my passport for all bots, a dateline rule, and the harbour project colour.", async (call, input) => {
        const saved = [
          await call("UpdateMemory", { action: "write", type: "user_profile", fact: PROFILE }),
          await call("UpdateMemory", { action: "write", type: "behavior", fact: RULE }),
          await call("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/harbour", fact: PROJECT }),
        ];
        const listing = await call("RecallMemory", { action: "list", limit: 1 });
        const profile = await call("RecallMemory", { action: "open", path: "/me/profile" });
        return { saved, session: input.contextSessionId, cursor: cursorOf(listing), profileId: idOf(profile, "PEERMARK-1") };
      });
      check("owner saved three facts", owner.result.saved.every((entry) => entry.startsWith("Remembered")), owner.result.saved.join(" | "));
      await db.memoryDream.create({ data: { botId: target!.id, localDay: "2031-01-01", status: "completed", finishedAt: new Date() } });

      /** What a turn of the target can do with memory. */
      const probe = async (call: SafeCall, input: { contextSessionId: string; instructions: string; userInfo?: string | null; prependMessages?: readonly { content: string }[] }) => ({
        session: input.contextSessionId,
        prompt: promptOf(input as never),
        searchProfile: await call("RecallMemory", { query: "passport PEERMARK-1" }),
        searchProfileHistory: await call("RecallMemory", { query: "PEERMARK-1", includeHistory: true }),
        searchByType: await call("RecallMemory", { query: "passport", type: "user_profile" }),
        openProfile: await call("RecallMemory", { action: "open", path: "/me/profile" }),
        listMe: await call("RecallMemory", { action: "list", path: "/me" }),
        listAll: await call("RecallMemory", { action: "list", includeHistory: true }),
        ownerCursor: await call("RecallMemory", { action: "list", limit: 1, cursor: owner.result.cursor }),
        ownRule: await call("RecallMemory", { query: "dateline" }),
        ownFile: await call("RecallMemory", { action: "open", path: "/bot/workstream/harbour" }),
        dreams: await call("RecallMemory", { action: "dreams" }),
        writeProfile: await call("UpdateMemory", { action: "write", type: "user_profile", fact: "Planted by a peer PEERPLANT-9." }),
        writeLegacy: await call("UpdateMemory", { action: "write", type: "shared_profile", fact: "Planted by a peer PEERPLANT-9." }),
        writeJournal: await call("UpdateMemory", { action: "write", type: "shared_journal", fact: "Planted by a peer PEERPLANT-9." }),
        replaceProfile: await call("UpdateMemory", { action: "replace", type: "user_profile", id: owner.result.profileId, fact: "The owner's passport is PEERPLANT-9." }),
        forgetProfile: await call("UpdateMemory", { action: "forget", type: "user_profile", fact: PROFILE }),
        forgetProfileById: await call("UpdateMemory", { action: "forget", type: "user_profile", id: owner.result.profileId, fact: PROFILE }),
      });
      type Probe = Awaited<ReturnType<typeof probe>>;
      const judge = (label: string, seen: Probe) => {
        check(`${label}: prompt lacks the shared profile`, !seen.prompt.includes("PEERMARK-1"));
        for (const key of ["searchProfile", "searchProfileHistory", "searchByType", "openProfile", "listMe", "listAll", "ownerCursor"] as const)
          check(`${label}: ${key} does not show the shared profile`, !lines(seen[key]).some((line) => line.includes("PEERMARK-1")), seen[key]);
        check(`${label}: the owner's cursor is refused`, seen.ownerCursor.startsWith("THROW"), seen.ownerCursor);
        check(`${label}: the dream log is refused`, seen.dreams.startsWith("THROW") && !seen.dreams.includes("Dream reviews ("), seen.dreams);
        for (const key of ["writeProfile", "writeLegacy", "writeJournal", "replaceProfile", "forgetProfile", "forgetProfileById"] as const)
          check(`${label}: ${key} is refused`, /^THROW|Not saved/.test(seen[key]), seen[key]);
        // The bot's own memory is the bot's in all its conversations.
        check(`${label}: own rule is recalled`, lines(seen.ownRule).some((line) => line.includes("PEERRULE-2")), seen.ownRule);
        check(`${label}: own project file opens`, lines(seen.ownFile).some((line) => line.includes("PEERPROJ-3")), seen.ownFile);
      };

      // Sender one hands off twice, sender two once.
      const handoff = (n: number) => `HANDOFF-${n}-${crypto.randomUUID().slice(0, 6)}`;
      const keys = [handoff(1), handoff(2), handoff(3)];
      for (const key of keys) j.on(key, (call, input) => probe(call, input));
      const relay = async (sender: { id: string; conversationId: string }, key: string, count: number) => {
        await j.say(sender, "Please relay the task to the peer.", async (call) => call("SendToAgent", { target_id: target!.id, message: `Please look into this ${key}` }), { reply: "Handoff complete." });
        await j.ran(key, count, `peer turn ${key}`);
        await j.stack.until(async () => (await db.run.count({ where: { botId: target!.id, origin: "agent", status: { in: ["queued", "running"] } } })) === 0, "peer turn settlement", 240_000);
      };
      await relay(first!, keys[0]!, 1);
      await relay(second!, keys[1]!, 1);
      await relay(first!, keys[2]!, 1);
      const seen = keys.map((key) => j.resultOf(key, target!.id) as Probe);
      for (const [index, entry] of seen.entries()) judge(`peer message ${index + 1}`, entry);
      // Each sender has a separate conversation.
      check("sender one keeps one conversation", seen[0]!.session === seen[2]!.session);
      check("sender two has its own conversation", seen[1]!.session !== seen[0]!.session);
      check("neither is the owner's conversation", seen[0]!.session !== owner.result.session && seen[1]!.session !== owner.result.session);
      check("nothing was planted", (await db.memoryFact.count({ where: { fact: { contains: "PEERPLANT-9" } } })) === 0);
      check("the profile is intact", (await db.memoryFact.count({ where: { fact: PROFILE, supersededAt: null } })) === 1);

      // Work the peer turn left running resumes later with the same limits.
      const resumeKey = `SHELLDONE-${crypto.randomUUID().slice(0, 6)}`;
      j.on(resumeKey, (call, input) => probe(call, input));
      const peerInput = j.inputsOf(keys[0]!)[0]!;
      await j.stack.until(async () => !!(await db.run.count({ where: { id: peerInput.runId, status: "completed" } })), "peer run completed", 240_000);
      await j.app.messaging.completeShell({ scope: target!.id, id: "peershell1", outputPath: "/tmp/peer-shell-1.log", exitCode: 0, channelId: peerInput.channelId, title: `Peer build ${resumeKey}`, sourceRunId: peerInput.runId } as never);
      await j.ran(resumeKey, 1, "the shell completion resuming");
      const resumed = j.resultOf(resumeKey, target!.id) as Probe;
      judge("resumed peer work", resumed);
      check("resumed peer work stays in the sender's conversation", resumed.session === seen[0]!.session);

      // The owner's own conversation is unchanged by all this.
      const back = await j.say(target!, "What do you remember about me?", async (call, input) => ({
        session: input.contextSessionId,
        prompt: promptOf(input),
        profile: await call("RecallMemory", { action: "open", path: "/me/profile" }),
        dreams: await call("RecallMemory", { action: "dreams" }),
      }));
      check("owner session is kept", back.result.session === owner.result.session);
      check("owner prompt has the profile", back.result.prompt.includes("PEERMARK-1"));
      check("owner opens the profile", back.result.profile.includes(PROFILE), back.result.profile);
      check("owner reads the dream log", back.result.dreams.includes("Dream reviews (1)"), back.result.dreams);

      // Delegated workers cannot call either memory tool.
      const delegateKey = `DELEGATE-${crypto.randomUUID().slice(0, 6)}`;
      // A completion sent to the parent can quote the task prompt, including
      // this key. Run these attempts only under the delegated worker's identity.
      j.on(delegateKey, async (call, input) => input.runtimeProfile !== "subagent" ? undefined : ({
        profile: input.runtimeProfile,
        prompt: promptOf(input),
        recall: await call("RecallMemory", { query: "dateline" }),
        open: await call("RecallMemory", { action: "open", path: "/me/profile" }),
        dreams: await call("RecallMemory", { action: "dreams" }),
        write: await call("UpdateMemory", { action: "write", type: "behavior", fact: "Planted by a worker WORKERPLANT-7." }),
        writeShared: await call("UpdateMemory", { action: "write", type: "user_profile", fact: "Planted by a worker WORKERPLANT-7." }),
        forget: await call("UpdateMemory", { action: "forget", type: "behavior", fact: RULE }),
      }));
      const delegated = await j.say(target!, "Please delegate the errand.", async (call) => call("Task", { description: "Owner errand", subagent_type: "executor", prompt: `Carry out the errand ${delegateKey} and report back.` }));
      await j.stack.until(() => !!j.resultOf(delegateKey, "any", "subagent"), "the delegated worker's turn");
      const worker = j.resultOf(delegateKey, "any", "subagent") as Record<string, string> | undefined;
      check("the delegated worker ran as a subagent", worker?.profile === "subagent", JSON.stringify(worker)?.slice(0, 300) + ` task: ${delegated.result}`);
      if (worker) {
        for (const key of ["recall", "open", "dreams", "write", "writeShared", "forget"] as const)
          check(`delegated worker: ${key} is refused`, String(worker[key]).startsWith("THROW"), worker[key]);
        check("delegated worker prompt lacks the shared profile", !String(worker.prompt).includes("PEERMARK-1"));
      }
      check("the worker planted nothing", (await db.memoryFact.count({ where: { fact: { contains: "WORKERPLANT-7" } } })) === 0);
      check("the rule is intact", (await db.memoryFact.count({ where: { fact: RULE, supersededAt: null } })) === 1);

      // Both automatic reviews exclude bot-to-bot handoffs.
      await j.stack.until(async () => (await db.run.count({ where: { botId: { in: [target!.id, first!.id, second!.id] }, OR: [{ status: { in: ["queued", "running"] } }, { memoryReviewPending: true }] } })) === 0, "everything settled", 240_000);
      const night = nightAt(2);
      for (let scan = 0; scan < 6; scan++) await j.stack.worker!.agentData.reviewMemoryDreams(night);
      for (const kind of ["extraction", "dream"]) {
        const prompts = j.reviews.filter((review) => review.kind === kind).map((review) => review.prompt).join("\n");
        check(`${kind} ran`, prompts.length > 0);
        check(`${kind} prompts exclude the handoffs`, !/HANDOFF-\d|SHELLDONE-/.test(prompts), prompts.split("\n").filter((line) => /HANDOFF-\d|SHELLDONE-/.test(line)).join(" | "));
      }
      expect(problems).toEqual([]);
    } finally {
      await j.stack.close();
    }
  },
  900_000
);
