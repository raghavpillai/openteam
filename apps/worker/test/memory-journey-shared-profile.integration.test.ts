// A long owner journey across two bots, through the real server and worker with a scripted
// computer: who sees a shared profile fact, how it is corrected and forgotten, and what the
// automatic passes may read after a forget (docs/usage/memory.md).
import { expect, test } from "bun:test";
import { databaseUrl } from "./fixtures/stack";
import { cursorOf, idOf, lines, nightAt, openJourney, promptOf, type SafeCall } from "./memory-journey-kit";

const OLD = "The owner's favourite tea is Assam.";
const NEW = "The owner's favourite tea is Darjeeling.";
const PROJECT = "The Green Finch print run uses recycled paper.";

/** Every page of list, open and search (with history) a bot can reach, as one string. */
async function everything(call: SafeCall) {
  const out: string[] = [];
  const requests: Record<string, unknown>[] = [
    { action: "list", includeHistory: true },
    { action: "list" },
    { action: "list", path: "/me" },
    { action: "open", path: "/me/profile", includeHistory: true },
    { action: "open", path: "/me/profile" },
    { action: "open", path: "/bot/rules", includeHistory: true },
    { query: "favourite tea Assam Darjeeling", includeHistory: true },
    { query: "favourite tea Assam Darjeeling" },
    { query: "Assam", includeHistory: true },
    { query: "Darjeeling", includeHistory: true },
    { query: "tea", type: "user_profile", includeHistory: true },
    { query: "tea", type: "behavior", includeHistory: true },
  ];
  for (const request of requests) {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const text = await call("RecallMemory", { ...request, limit: 2, ...(cursor ? { cursor } : {}) });
      out.push(text);
      cursor = cursorOf(text);
      if (!cursor) break;
    }
  }
  return out.join("\n");
}

test.skipIf(!databaseUrl)(
  "a profile fact shared by one bot, corrected through a second and forgotten through the first is never brought back by the learner or a dream",
  async () => {
    const j = await openJourney();
    const problems: string[] = [];
    const check = (name: string, ok: boolean, detail?: unknown) => {
      if (!ok) problems.push(`${name}${detail === undefined ? "" : `: ${String(detail).slice(0, 600)}`}`);
    };
    try {
      const [a, b] = await j.createBots("Journey A", "Journey B");
      const { db } = j;

      // 1. The owner tells A a profile fact for all bots and a project fact.
      const told = await j.say(a!, `Remember for all bots: my favourite tea is Assam. For Project Green Finch: the print run uses recycled paper.`, async (call) => ({
        profile: await call("UpdateMemory", { action: "write", type: "user_profile", fact: OLD }),
        project: await call("UpdateMemory", { action: "write", type: "workstream", path: "/bot/workstream/green-finch", fact: PROJECT }),
      }));
      check("1 profile saved", told.result.profile.startsWith("Remembered"), told.result.profile);
      check("1 project saved", told.result.project.startsWith("Remembered"), told.result.project);

      // 2. B sees the profile fact but not the project fact.
      const seenByB = await j.say(b!, "What is my favourite tea, and what do you know about Green Finch?", async (call, input) => ({
        prompt: promptOf(input),
        search: await call("RecallMemory", { query: "favourite tea" }),
        profile: await call("RecallMemory", { action: "open", path: "/me/profile" }),
        project: await call("RecallMemory", { query: "recycled paper Green Finch" }),
        file: await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" }),
        folder: await call("RecallMemory", { action: "list", path: "/bot/workstream" }),
        all: await call("RecallMemory", { action: "list" }),
      }), { reply: "Your favourite tea is Assam." });
      check("2 B prompt has the profile fact", seenByB.result.prompt.includes(OLD));
      check("2 B prompt lacks the project fact", !seenByB.result.prompt.includes("recycled paper"));
      check("2 B search finds the profile fact", seenByB.result.search.includes(OLD), seenByB.result.search);
      check("2 B opens the profile", seenByB.result.profile.includes(OLD), seenByB.result.profile);
      check("2 B cannot search A's project", lines(seenByB.result.project).length === 0, seenByB.result.project);
      check("2 B cannot open A's project file", lines(seenByB.result.file).length === 0, seenByB.result.file);
      check("2 B cannot list A's project", !seenByB.result.folder.includes("recycled"), seenByB.result.folder);
      check("2 B full list has profile only", seenByB.result.all.includes(OLD) && !seenByB.result.all.includes("recycled"), seenByB.result.all);
      // A's own conversation: the shared profile can appear at the start; named files are on demand.
      const seenByA = await j.say(a!, "What do you know about Green Finch?", async (call, input) => ({
        prompt: promptOf(input),
        file: await call("RecallMemory", { action: "open", path: "/bot/workstream/green-finch" }),
      }));
      check("2 A prompt has the profile fact", seenByA.result.prompt.includes(OLD));
      check("2 A prompt leaves the named file for retrieval", !seenByA.result.prompt.includes("recycled paper"));
      check("2 A opens its project file", seenByA.result.file.includes(PROJECT), seenByA.result.file);

      // 3. The owner corrects the profile fact through B. B does not own the record, and an
      //    assistant can replace only facts in its own memory or its own shard, so it removes
      //    A's copy by id and exact text and saves the new value.
      const corrected = await j.say(b!, "Correction: my favourite tea is Darjeeling now, not Assam.", async (call) => {
        const found = await call("RecallMemory", { query: "favourite tea" });
        const id = idOf(found, OLD);
        const replace = await call("UpdateMemory", { action: "replace", type: "user_profile", id, fact: NEW });
        const afterReplace = await call("RecallMemory", { action: "open", path: "/me/profile" });
        if (afterReplace.includes(OLD)) {
          await call("UpdateMemory", { action: "forget", type: "user_profile", id, fact: OLD });
          await call("UpdateMemory", { action: "write", type: "user_profile", fact: NEW });
        }
        return { replace, afterReplace, end: await call("RecallMemory", { action: "open", path: "/me/profile", includeHistory: true }) };
      });
      check("3 B's replace of A's record is refused", /^THROW|Not saved/.test(corrected.result.replace) && corrected.result.afterReplace.includes(OLD), corrected.result.replace);
      check("3 profile now holds only the new value", corrected.result.end.includes(NEW) && lines(corrected.result.end).filter((line) => line.includes("Assam") && !/superseded/i.test(line)).length === 0, corrected.result.end);

      // A worker restart in the middle of the journey.
      await j.stack.stopWorker();
      await j.stack.startWorker();

      // 4. A's next prompt and recall show only the corrected value.
      const afterCorrection = await j.say(a!, "What is my favourite tea?", async (call, input) => ({
        prompt: promptOf(input),
        search: await call("RecallMemory", { query: "favourite tea" }),
        profile: await call("RecallMemory", { action: "open", path: "/me/profile" }),
        list: await call("RecallMemory", { action: "list" }),
      }));
      check("4 A prompt has the new value", afterCorrection.result.prompt.includes(NEW));
      check("4 A prompt lacks the old value", !afterCorrection.result.prompt.includes("Assam"));
      for (const key of ["search", "profile", "list"] as const) {
        check(`4 A ${key} has the new value`, afterCorrection.result[key].includes(NEW), afterCorrection.result[key]);
        check(`4 A ${key} lacks the old value`, !afterCorrection.result[key].includes("Assam"), afterCorrection.result[key]);
      }

      // 5. The owner asks A to forget it. The record is B's now.
      const forgotten = await j.say(a!, "Forget my favourite tea.", async (call) => {
        const found = await call("RecallMemory", { query: "favourite tea" });
        const id = idOf(found, NEW);
        return { found, forget: await call("UpdateMemory", { action: "forget", type: "user_profile", id, fact: NEW }) };
      });
      check("5 A forgets the shared fact B saved", forgotten.result.forget.startsWith("Forgot"), forgotten.result.forget);

      // 6. Neither bot, on any page of list, open or search, shows it or an earlier version.
      for (const bot of [a!, b!]) {
        const view = await j.say(bot, "What do you remember about me?", async (call, input) => ({ prompt: promptOf(input), pages: await everything(call) }));
        check(`6 ${bot.name} prompt is clean`, !/Assam|Darjeeling/.test(view.result.prompt));
        check(`6 ${bot.name} recall is clean`, !/Assam|Darjeeling/.test(lines(view.result.pages).join("\n")), lines(view.result.pages).filter((line) => /Assam|Darjeeling/.test(line)).join(" | "));
        const botFacts = JSON.stringify(await j.stack.app.agentData.listBotMemories(bot.id));
        check(`6 ${bot.name} has no tea preferences in its own memory`, !/Assam|Darjeeling/.test(botFacts), botFacts);
      }
      check("6 no stored row keeps either value", (await db.memoryFact.count({ where: { OR: [{ fact: { contains: "Assam" } }, { fact: { contains: "Darjeeling" } }] } })) === 0);

      // The turns that changed shared memory or forgot were never given to the per-turn reviewer.
      const extractionText = () => j.reviews.filter((review) => review.kind === "extraction").map((review) => review.prompt).join("\n");
      for (const turn of [told, corrected, forgotten])
        check(`memory-changing turn ${turn.token} is kept from the per-turn learner`, !extractionText().includes(turn.token));

      // 7. The learner and a dream now try to bring it back: a reviewer that re-saves the
      //    value as a private fact whenever anything it is shown mentions it.
      const bringBack = JSON.stringify([{ action: "add", type: "behavior", fact: NEW }, { action: "add", type: "behavior", fact: OLD }]);
      const shown: string[] = [];
      j.state.infer = (body) => {
        if (!/Assam|Darjeeling/.test(body.prompt)) return "NONE";
        shown.push(`${body.kind}: ${body.prompt.split("\n").filter((line) => /Assam|Darjeeling/.test(line)).join(" | ")}`);
        return bringBack;
      };
      await j.say(a!, "Thanks, that is all for today.");
      await j.say(b!, "Thanks, that is all for today.");
      const dreamsBefore = j.reviews.length;
      const night = nightAt(2);
      for (const offset of [0, 16, 32]) await j.stack.worker!.agentData.reviewMemoryDreams(new Date(night.getTime() + offset * 60000));
      const dreamPrompts = j.reviews.slice(dreamsBefore).filter((review) => review.kind === "dream").map((review) => review.prompt);
      check("7 both bots dreamed", dreamPrompts.length === 2, dreamPrompts.length);
      for (const turn of [told, corrected, forgotten])
        check(`memory-changing turn ${turn.token} is kept from the dream`, !dreamPrompts.join("\n").includes(turn.token));
      // B's reply "Your favourite tea is Assam." was visible before the forget: older evidence is invalid now.
      check("7 no reviewer was shown the forgotten value", shown.length === 0, shown.join(" || "));
      const active = await db.memoryFact.findMany({ where: { writtenByBotId: { in: [a!.id, b!.id] }, supersededAt: null }, select: { fact: true, scope: true, origin: true } });
      check("7 neither value returned", !active.some((row) => /Assam|Darjeeling/.test(row.fact)), JSON.stringify(active));
      check("project fact still there", active.some((row) => row.fact === PROJECT));
      for (const bot of [a!, b!]) {
        const end = await j.say(bot, "One more check of what you remember.", async (call, input) => ({ prompt: promptOf(input), pages: await everything(call) }));
        check(`7 ${bot.name} still shows neither value`, !/Assam|Darjeeling/.test(lines(end.result.pages).join("\n") + end.result.prompt), lines(end.result.pages).filter((line) => /Assam|Darjeeling/.test(line)).join(" | "));
      }
      expect(problems).toEqual([]);
    } finally {
      await j.stack.close();
    }
  },
  600_000
);
