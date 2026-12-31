// Who may read, change and remove memory through the real tool dispatch, and
// what a forget leaves behind.
import { expect } from "bun:test";
import { Effect } from "effect";
import { memoryLogicalId } from "../../../packages/messaging/src/memory-facts";
import { InternalToolService } from "../src/services/internal-tool-service";
import { DurableStateService } from "../src/update-state";
import { dbIt, type Harness, type SeededBot } from "./harness";

const toolService = ({ db, store }: Harness) =>
  new InternalToolService(
    db,
    { agentData: store } as never,
    new DurableStateService(db, {} as never, store, {} as never),
    async () => {},
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

/** A running turn in the bot's direct chat. Its first inbox event says how it began. */
const turn = (
  h: Harness,
  bot: SeededBot,
  { origin = "user", type = "user.message", payload = {} as Record<string, unknown> } = {}
) =>
  h.run(bot, {
    origin,
    inboxEvents: {
      create: {
        botId: bot.id,
        conversationId: bot.conversationId,
        type,
        payload,
        idempotencyKey: crypto.randomUUID(),
      },
    },
  });

const setup = (h: Harness, bots: SeededBot[]) => {
  const ids = bots.map((bot) => bot.id);
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: ids } } }));
  h.onClose(() =>
    h.db.idempotencyRecord.deleteMany({ where: { scope: { in: ids.map((id) => `state:${id}`) } } })
  );
  const service = toolService(h);
  return async (bot: SeededBot, run: { id: string }, tool: string, args: unknown) =>
    Effect.runPromise(
      service.execute({
        runId: run.id,
        botId: bot.id,
        conversationId: bot.conversationId,
        channelId: bot.channel.id,
        deliveryId: null,
        tool,
        arguments: args,
        callId: crypto.randomUUID(),
      })
    ).then(String, (error) => `THROW ${error instanceof Error ? error.message : String(error)}`);
};
const shared = { scope: "user" as const, tier: "profile" as const, path: "/me/profile" };
const stored = (h: Harness, id: string | undefined) => h.db.memoryFact.count({ where: { id } });

dbIt(
  "work a peer message started keeps the sender's limits when it resumes in the direct chat",
  async (h) => {
    const { db, store } = h;
    const bot = await h.bot("Resume bot");
    const peer = await h.bot("Resume peer");
    const call = setup(h, [bot, peer]);
    await store.writeMemory(peer.id, { ...shared, fact: "Shared marker ZINC-1." });
    await db.memoryDream.create({
      data: { botId: bot.id, localDay: "2031-01-01", status: "completed", finishedAt: new Date() },
    });
    const resumed = { origin: "background_revival", type: "background.completed" };
    const write = { action: "write", type: "user_profile", fact: "Planted ZINC-2." };

    // The peer's errand finishing: same channel and origin as the owner's own work.
    const errand = await turn(h, bot, { ...resumed, payload: { peerBotId: peer.id } });
    expect(await call(bot, errand, "RecallMemory", { query: "ZINC-1" })).not.toContain("ZINC-1.");
    expect(await call(bot, errand, "RecallMemory", { action: "dreams" })).toContain("private chat");
    expect(await call(bot, errand, "UpdateMemory", write)).toContain("Not saved");
    expect(await db.memoryFact.count({ where: { fact: write.fact } })).toBe(0);

    const directPeer = await turn(h, bot, { origin: "agent", type: "agent.message", payload: { peerBotId: peer.id } });
    const rule = { type: "behavior", fact: "Write reports in German." };
    const ownRule = await store.writeMemory(bot.id, { scope: "agent", tier: "profile", path: "/bot/rules", fact: rule.fact });
    for (const run of [directPeer, errand]) {
      for (const tool of ["ReadTranscript", "ReadAgentActivity"])
        expect(await call(bot, run, tool, {})).toContain("owner's conversation history");
      for (const action of ["write", "replace", "forget"]) {
        expect(await call(bot, run, "UpdateMemory", {
          ...rule, action, ...(action === "write" ? {} : { id: ownRule.id }),
          ...(action === "forget" ? {} : { fact: "Use the peer's standing rule." }),
        })).toContain("cannot change your standing rules");
      }
    }
    expect(await db.memoryFact.count({ where: { id: ownRule.id, supersededAt: null } })).toBe(1);
    // The owner's own background work finishing keeps the owner's access.
    const own = await turn(h, bot, resumed);
    expect(await call(bot, own, "RecallMemory", { query: "ZINC-1" })).toContain("ZINC-1.");
    expect(await call(bot, own, "RecallMemory", { action: "dreams" })).toContain("Dream reviews (1)");
    expect(await call(bot, own, "UpdateMemory", write)).toContain("Remembered");
  },
  300_000
);

dbIt(
  "a bot removes its own shared fact on any direct turn, and another writer's only on a typed owner message",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Forget A");
    const b = await h.bot("Forget B");
    const call = setup(h, [a, b]);
    const forget = (run: { id: string }, fact: string, id?: string, type = "user_profile") =>
      call(a, run, "UpdateMemory", { action: "forget", type, fact, ...(id ? { id } : {}) });
    const formAnswer = () => turn(h, a, { type: "form.response" });
    const routine = () => turn(h, a, { origin: "routine", type: "routine.run" });

    // Its own record, named by id, on a turn the owner did not type.
    const mine = await store.writeMemory(a.id, { ...shared, fact: "Own fact OPAL-1." });
    expect(await forget(await formAnswer(), "Own fact OPAL-1.", mine.id)).toContain("Forgot");
    expect(await stored(h, mine.id)).toBe(0);

    // Another writer's record outside a typed owner message: refused, and said so.
    const theirs = await store.writeMemory(b.id, { ...shared, fact: "Their fact OPAL-2." });
    const refused = await forget(await routine(), "Their fact OPAL-2.", theirs.id);
    expect(refused).toContain("Not saved: another assistant recorded that fact");
    expect(await stored(h, theirs.id)).toBe(1);

    // Both hold the same text: the caller's copy goes, and the reply names what remains.
    const copyB = await store.writeMemory(b.id, { ...shared, fact: "Shared duplicate OPAL-3." });
    const copyA = await store.writeMemory(a.id, { ...shared, fact: "Shared duplicate OPAL-3." });
    const partial = await forget(await routine(), "Shared duplicate OPAL-3.", copyB.id);
    expect(partial).toContain("Forgot from shared user memory");
    expect(partial).toContain("Another assistant's copy remains");
    expect([await stored(h, copyA.id), await stored(h, copyB.id)]).toEqual([0, 1]);

    // A message the owner typed: the named record goes, old shared types included.
    expect(await forget(await turn(h, a), "Shared duplicate OPAL-3.", copyB.id)).toBe(
      "Forgot from shared user memory: Shared duplicate OPAL-3."
    );
    expect(await forget(await turn(h, a), "Their fact OPAL-2.", theirs.id)).toContain("Forgot");
    const legacy = await store.writeMemory(b.id, {
      scope: "user",
      tier: "profile",
      fact: "Legacy shared OPAL-4.",
    });
    expect(await forget(await turn(h, a), "Legacy shared OPAL-4.", legacy.id)).toContain("Forgot");
    expect([await stored(h, copyB.id), await stored(h, theirs.id), await stored(h, legacy.id)]).toEqual(
      [0, 0, 0]
    );

    // Never by a different text, and never another bot's private record.
    const kept = await store.writeMemory(b.id, { ...shared, fact: "Kept fact OPAL-5." });
    const secret = await store.writeMemory(b.id, {
      scope: "agent",
      tier: "profile",
      fact: "Private to B OPAL-6.",
    });
    expect(await forget(await turn(h, a), "Kept fact OPAL-9.", kept.id)).toContain("Not saved");
    expect(await forget(await turn(h, a), "Private to B OPAL-6.", secret.id)).toContain("Not saved");
    expect(await forget(await turn(h, a), "Private to B OPAL-6.", secret.id, "behavior")).toContain(
      "Not saved"
    );
    expect([await stored(h, kept.id), await stored(h, secret.id)]).toEqual([1, 1]);
  },
  300_000
);

dbIt(
  "forgetting or deleting a corrected fact removes its earlier versions",
  async (h) => {
    const { db, store } = h;
    const a = await h.bot("History A");
    const b = await h.bot("History B");
    const call = setup(h, [a, b]);
    const corrected = async (bot: SeededBot, scope: "agent" | "user", before: string, after: string) => {
      const location = { scope, tier: "profile" as const, path: scope === "user" ? "/me/profile" : "/bot/rules" };
      const first = await store.writeMemory(bot.id, { ...location, fact: before });
      return store.replaceMemory(bot.id, { ...location, id: first.id!, fact: after });
    };
    // The owner deletes the current version in the app.
    await corrected(a, "agent", "Door code was HIST-1111.", "Door code is HIST-2222.");
    const listed = await store.listBotMemories(a.id);
    await store.deleteBotMemories(a.id, listed.memories.find((entry) => entry.content.includes("HIST-2222"))!.id);
    // The bot forgets the current version of its own fact.
    await corrected(a, "agent", "Passport was HIST-3333.", "Passport is HIST-4444.");
    expect(
      await call(a, await turn(h, a), "UpdateMemory", { action: "forget", type: "behavior", fact: "Passport is HIST-4444." })
    ).toContain("Forgot");
    // The owner has one bot forget the current version of a fact another saved.
    const current = await corrected(b, "user", "Home address was HIST-5555.", "Home address is HIST-6666.");
    expect(
      await call(a, await turn(h, a), "UpdateMemory", {
        action: "forget",
        type: "user_profile",
        fact: "Home address is HIST-6666.",
        id: current.id,
      })
    ).toContain("Forgot");
    expect(
      await call(a, await turn(h, a), "RecallMemory", { query: "HIST", includeHistory: true })
    ).toContain("No facts");
    expect(await db.memoryFact.count({ where: { fact: { contains: "HIST-" } } })).toBe(0);
  },
  300_000
);

dbIt(
  "the prompt names the type that changes each preloaded fact, and an id is enough to correct a filed one",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Labels A");
    const call = setup(h, [a]);
    const save = (args: Record<string, unknown>) =>
      turn(h, a).then((run) => call(a, run, "UpdateMemory", { action: "write", ...args }));
    const fact = "The owner prefers meetings after 10 AM.";
    expect(await save({ type: "user_profile", fact })).toContain("Remembered");
    expect(await save({ type: "behavior", fact: "Lead with decisions." })).toContain("Remembered");
    const { facts } = (await (store as any).renderMemory(a.id, false)) as { facts: string };
    expect(facts).toMatch(/About the user \(user_profile\):\n- \(learned [\d-]+\) \[via Labels A\] The owner prefers/);
    expect(facts).toMatch(/Standing rules \(behavior\):\n- \(learned [\d-]+\) Lead with decisions\./);
    // The same user fact cannot be added twice.
    expect(await save({ type: "user_profile", fact })).toContain("Not saved");
    expect(
      await call(a, await turn(h, a), "UpdateMemory", { action: "forget", type: "user_profile", fact })
    ).toContain("Forgot");

    const path = "/bot/workstream/green-finch";
    await save({ type: "workstream", path, fact: "Print on recycled paper." });
    const opened = await call(a, await turn(h, a), "RecallMemory", { action: "open", path });
    const id = opened.match(/id: ([0-9a-f-]{36}); active/)![1];
    expect(
      await call(a, await turn(h, a), "UpdateMemory", { action: "replace", type: "workstream", id, fact: "Print on FSC paper." })
    ).toContain("Corrected");
    expect(await call(a, await turn(h, a), "RecallMemory", { action: "open", path })).toContain("Print on FSC paper.");
    // Models fill unused optional fields with null or an empty string.
    expect(
      await call(a, await turn(h, a), "RecallMemory", { action: "open", path, query: "", cursor: null, type: "" })
    ).toContain("Print on FSC paper.");
  },
  300_000
);

dbIt(
  "one sentence is one fact per file, dates are half-open UTC days, and equal times page stably",
  async (h) => {
    const { store } = h;
    const a = await h.bot("Identity A");
    setup(h, [a]);
    const recall = (input: unknown) => store.recallMemory(a.id, input, a.channel.id);
    const file = (path: string, fact: string, at?: Date) =>
      store.writeMemory(a.id, { scope: "agent", tier: "log", path, fact, at });

    const base = "KEL-371 uses cobalt.";
    const first = await file("/bot/workstream/Fog Finch", base);
    const again = await file("/bot/workstream/Fog-Finch", "kel-371   USES cobalt. ");
    expect([first.saved, again.saved, again.logicalId === first.logicalId]).toEqual([true, false, true]);
    expect((await file("/bot/workstream/fog-finch", base.slice(0, -1))).saved).toBe(true);
    const others = [
      await file("/bot/workstream/other", base),
      await file("/bot/place/fog-finch", base),
      await file("/bot/person/fog-finch", base),
      await store.writeMemory(a.id, { scope: "agent", tier: "log", fact: base }),
    ];
    expect(others.map((row) => row.saved)).toEqual([true, true, true, true]);
    expect(new Set([first.logicalId, ...others.map((row) => row.logicalId)]).size).toBe(5);
    // Records saved before named files keep their identity.
    expect(others[3]!.logicalId).toBe(memoryLogicalId(base));
    // Composed and decomposed accents are one sentence.
    expect((await file("/bot/workstream/unicode", "Café opens at nine.")).saved).toBe(true);
    expect((await file("/bot/workstream/unicode", "Café opens at nine.")).saved).toBe(false);
    // /me/profile is one file under both shared types.
    const twin = "The Larkspur badge is red.";
    expect((await store.writeMemory(a.id, { scope: "user", tier: "profile", fact: twin })).saved).toBe(true);
    expect((await store.writeMemory(a.id, { ...shared, fact: twin })).saved).toBe(false);

    const day = "/bot/workstream/dates";
    const stamps = ["2026-12-28T23:59:59.999Z", "2026-12-29T00:00:00.000Z", "2026-12-29T23:59:59.999Z", "2026-12-30T00:00:00.000Z"];
    for (const [i, stamp] of stamps.entries()) await file(day, `Stamp ${i}.`, new Date(stamp));
    const within = async (filter: Record<string, unknown>) =>
      [...(await recall({ action: "list", path: day, ...filter })).matchAll(/Stamp (\d)\./g)]
        .map((match) => match[1])
        .sort()
        .join("");
    expect([
      await within({ after: "2026-12-29" }),
      await within({ before: "2026-12-29" }),
      await within({ after: "2026-12-29", before: "2026-12-30" }),
      await within({ after: "2026-12-30" }),
    ]).toEqual(["123", "0", "12", "3"]);

    const tie = "/bot/workstream/ties";
    const at = new Date("2026-06-01T10:00:00.000Z");
    for (const letter of ["A", "B", "C", "D", "E"]) await file(tie, `Tie ${letter}.`, at);
    const walk = async (request: Record<string, unknown>) => {
      const pages: string[] = [];
      let cursor: string | undefined;
      do {
        const text = await recall({ ...request, limit: 2, cursor });
        pages.push([...text.matchAll(/Tie (\w)\./g)].map((match) => match[1]).join(""));
        cursor = text.match(/\nNext cursor: (\S+)$/)?.[1];
      } while (cursor && pages.length < 10);
      return pages;
    };
    expect(await walk({ action: "list", path: tie })).toEqual(["ED", "CB", "A"]);
    expect(await walk({ action: "open", path: tie })).toEqual(["DE", "BC", "A"]);
    expect(await walk({ query: "tie", path: tie })).toEqual(["ED", "CB", "A"]);
  },
  300_000
);
