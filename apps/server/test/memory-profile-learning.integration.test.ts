import { expect } from "bun:test";
import { dbIt, type Harness, type SeededBot } from "./harness";
import { exchange, kit, promptFacts, quiet, reviewer } from "./memory-journey-kit";

const fact = "The owner prefers metric measurements.";
const add = (text: string) => ({ action: "add", type: "user_profile", fact: text });
const path = "/me/profile";
const night = new Date("2033-02-02T03:00:00Z");

async function setup(h: Harness) {
  const a = await h.bot("Writer"),
    b = await h.bot("Reader");
  const tools = kit(h, [a, b]);
  const zone = await h.db.userTimeZoneSettings.findUnique({ where: { id: "global" } });
  h.onClose(async () => {
    await h.db.userTimeZoneSettings.deleteMany({ where: { id: "global" } });
    if (zone) await h.db.userTimeZoneSettings.create({ data: zone });
  });
  await h.db.userTimeZoneSettings.upsert({
    where: { id: "global" },
    create: { id: "global", detected: "UTC" },
    update: { detected: "UTC", override: null },
  });
  const learn = async (
    bot: SeededBot,
    text: string,
    infer: (prompt: string) => unknown[] | Promise<unknown[]>
  ) => {
    const e = await exchange(h, bot, text, { foreground: true });
    return reviewer(h, async (input) => JSON.stringify(await infer(input.prompt))).recordTurnMemory(
      bot.id,
      {
        user: e.content,
        assistant: "Understood.",
        runId: e.runId,
        requirePendingRun: true,
      }
    );
  };
  return { a, b, tools, learn };
}

dbIt(
  "typed direct exchanges automatically share owner facts and keep standing rules private",
  async (h) => {
    const { a, b, tools, learn } = await setup(h);
    expect(
      await learn(a, "I prefer metric measurements. For this bot use green headers.", () => [
        add(fact),
        { action: "add", type: "behavior", fact: "Use green headers." },
      ])
    ).toBe(true);
    const shared = await h.db.memoryFact.findFirstOrThrow({
      where: { writtenByBotId: a.id, scope: "user" },
    });
    expect(shared).toMatchObject({ fact, path, tier: "profile", origin: "extract" });
    expect(await promptFacts(h, b)).toContain(fact);
    expect(await promptFacts(h, b)).not.toContain("green headers");
    const owner = await tools.typed(b);
    expect(await owner("RecallMemory", { action: "open", path })).toContain(fact);
    expect(
      await owner("UpdateMemory", { action: "forget", type: "user_profile", fact, id: shared.id })
    ).toContain("Forgot");
    expect(await promptFacts(h, a)).not.toContain(fact);
    expect(await promptFacts(h, b)).not.toContain(fact);
  }
);

dbIt(
  "a dream can add, correct and merge shared facts without editing another writer or losing its queue",
  async (h) => {
    const { a, b, learn } = await setup(h);
    expect(
      await learn(a, "I prefer metric measurements.", () => [
        add(fact),
        add("The owner uses metric units."),
      ])
    ).toBe(true);
    const original = await h.db.memoryFact.findFirstOrThrow({
      where: { writtenByBotId: a.id, fact },
    });
    const alias = await h.db.memoryFact.findFirstOrThrow({
      where: { writtenByBotId: a.id, fact: "The owner uses metric units." },
    });
    await exchange(h, a, "Use metric with Celsius. My time zone is Europe/Berlin.");
    const peer = await exchange(h, b, "My default editor is Vim.", { foreground: true });
    const zone = "The owner's time zone is Europe/Berlin.";
    const correction = "The owner prefers metric measurements and Celsius.";
    const memory = reviewer(h, ({ prompt }) => {
      expect(prompt).toContain(original.id);
      return JSON.stringify([add(zone), { action: "replace", id: original.id, fact: correction }]);
    });
    await memory.reviewMemoryDreams(night);
    expect(await h.db.memoryDream.findFirst({ where: { botId: a.id } })).toMatchObject({
      status: "completed",
      added: 1,
      corrected: 1,
    });
    const updated = await h.db.memoryFact.findFirstOrThrow({
      where: { writtenByBotId: a.id, fact: correction },
    });
    expect(updated).toMatchObject({ origin: "dream", path, scope: "user" });
    expect(await promptFacts(h, b)).toContain(zone);
    expect(await promptFacts(h, b)).toContain("saved by a dream");
    expect(await promptFacts(h, b)).not.toContain(fact);
    await reviewer(h, () => JSON.stringify([add("The owner's editor is Vim.")])).recordTurnMemory(
      b.id,
      {
        user: peer.content,
        assistant: "OK.",
        runId: peer.runId,
        requirePendingRun: true,
      }
    );
    expect(await promptFacts(h, a)).toContain("editor is Vim.");
    await exchange(h, a, "Those two metric records are the same preference.");
    await reviewer(h, () =>
      JSON.stringify([{ action: "merge", id: alias.id, into: updated.id }])
    ).reviewMemoryDreams(new Date(+night + 86400000));
    expect(await h.db.memoryFact.findUnique({ where: { id: alias.id } })).toMatchObject({
      supersededById: updated.id,
    });
    expect(
      await quiet(() =>
        learn(b, "Something unrelated.", () => [
          { action: "replace", id: updated.id, fact: "Altered by reader." },
        ])
      )
    ).toBe(false);
    expect(await promptFacts(h, b)).toContain(correction);
  }
);

dbIt("an owner forget in another bot wins even before a first shared save commits", async (h) => {
  const { a, b, learn } = await setup(h);
  expect(
    await learn(a, "I prefer metric measurements.", async () => {
      await h.store.forgetMemory(b.id, { scope: "user", fact, path });
      return [add(fact)];
    })
  ).toBe(true);
  expect(await h.db.memoryFact.count({ where: { writtenByBotId: a.id } })).toBe(0);
});

dbIt(
  "a second assistant cannot automatically duplicate a shared sentence or bring back a retired version",
  async (h) => {
    const { a, b, learn } = await setup(h);
    const saved = await h.store.writeMemory(a.id, { scope: "user", tier: "profile", path, fact });
    await learn(b, "I prefer metric measurements.", () => [add(fact)]);
    if (!saved.id) throw new Error("Expected a saved profile fact");
    await h.store.replaceMemory(a.id, {
      scope: "user",
      tier: "profile",
      path,
      id: saved.id,
      fact: "The owner prefers US customary units.",
    });
    await learn(b, "I used to prefer metric measurements.", () => [
      add(fact),
      { action: "add", type: "behavior", fact },
    ]);
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: b.id } })).toBe(0);
  }
);

dbIt(
  "a review cannot move an existing private rule into the profile or publish without an owner receipt",
  async (h) => {
    const { a, b, learn } = await setup(h);
    const rule = "Use green headers.";
    await h.store.writeMemory(a.id, {
      scope: "agent",
      tier: "profile",
      path: "/bot/rules",
      fact: rule,
    });
    await learn(a, "For this bot, use green headers.", () => [add(rule)]);
    expect(await promptFacts(h, b)).not.toContain(rule);
    const memory = reviewer(h, () => JSON.stringify([add(fact)]));
    expect(
      await quiet(() => memory.recordTurnMemory(a.id, { user: "I like metric.", assistant: "OK." }))
    ).toBe(false);
    expect(await promptFacts(h, b)).not.toContain(fact);
  }
);

dbIt(
  "an opt-out or labelled credential reaches neither automatic reviewer nor the shared profile",
  async (h) => {
    const { a, tools } = await setup(h);
    const inputs = [
      "Do not remember this. My temporary handle is Aquila.",
      "My password is synthetic-927.",
      "Please keep this off the record. I live in Paris.",
      "My old nickname was Maple. Please forget that name.",
      "Don't share this. I live in Paris.",
    ];
    let calls = 0;
    const memory = reviewer(h, () => {
      calls++;
      return JSON.stringify([add("Should never be saved.")]);
    });
    for (const content of inputs) {
      const e = await exchange(h, a, content, { foreground: true });
      await memory.recordTurnMemory(a.id, {
        user: content,
        assistant: "Understood.",
        runId: e.runId,
        requirePendingRun: true,
      });
      await exchange(h, a, content);
    }
    await memory.reviewMemoryDreams(night);
    expect(calls).toBe(0);
    expect(
      await h.db.run.count({
        where: { botId: a.id, OR: [{ memoryDreamPending: true }, { memoryReviewPending: true }] },
      })
    ).toBe(0);
    const owner = await tools.typed(a);
    expect(
      await owner("UpdateMemory", {
        action: "write",
        type: "user_profile",
        fact: "API key: synthetic-473.",
      })
    ).toContain("Not saved");
    expect(await h.db.memoryFact.count({ where: { writtenByBotId: a.id } })).toBe(0);
  }
);

dbIt(
  "a review refuses a mixed batch containing a credential or conflicting scope for the same fact",
  async (h) => {
    const { a, learn } = await setup(h);
    for (const invalid of [
      add("Password: synthetic-024."),
      { action: "add", type: "behavior", fact },
    ]) {
      expect(
        await quiet(() => learn(a, "I prefer metric units.", () => [add(fact), invalid]))
      ).toBe(false);
      expect(await h.db.memoryFact.count({ where: { writtenByBotId: a.id } })).toBe(0);
      // Clear the intentionally failing receipt before testing a different response.
      await h.db.run.updateMany({ where: { botId: a.id }, data: { memoryReviewPending: false } });
    }
  }
);

for (const mode of ["turn", "dream"] as const) {
  dbIt(
    `a ${mode} corrects another bot's profile from the owner's move and forgets its prior value`,
    async (h) => {
      const { a, b, learn } = await setup(h);
      const home = "The owner lives in Austin.";
      const office = "The owner's office is in Austin.";
      const next = "The owner lives in Denver.";
      const input = "I recently moved to Denver and now live there.";
      const saved = await h.store.writeMemory(a.id, {
        scope: "user",
        tier: "profile",
        path,
        fact: home,
      });
      await h.store.writeMemory(a.id, { scope: "user", tier: "profile", path, fact: office });
      const infer = (prompt: string) => {
        expect(prompt).toContain(saved.id!);
        expect(prompt).toContain(home);
        // The turn reviewer may mistakenly propose an addition for a changed address.
        return mode === "turn" ? [add(next)] : [{ action: "replace", id: saved.id, fact: next }];
      };
      if (mode === "turn") {
        expect(await learn(b, input, infer)).toBe(true);
      } else {
        await exchange(h, b, input);
        await reviewer(h, ({ prompt }) => JSON.stringify(infer(prompt))).reviewMemoryDreams(night);
        expect(await h.db.memoryDream.findFirst({ where: { botId: b.id } })).toMatchObject({
          status: "completed",
          corrected: 1,
          added: 0,
        });
      }
      for (const bot of [a, b]) {
        const facts = await promptFacts(h, bot);
        expect(facts).toContain(office);
        expect(facts).toContain(next);
        expect(facts).not.toContain(home);
      }
      const replacement = await h.db.memoryFact.findFirstOrThrow({
        where: { writtenByBotId: b.id, fact: next },
      });
      expect(await h.db.memoryFact.findUnique({ where: { id: saved.id! } })).toMatchObject({
        supersededById: replacement.id,
      });
      expect(await h.store.forgetMemory(b.id, { scope: "user", path, fact: next })).toMatchObject({
        forgotten: true,
      });
      expect(
        await h.db.memoryFact.count({
          where: { writtenByBotId: { in: [a.id, b.id] }, fact: { in: [home, next] } },
        })
      ).toBe(0);
      expect(await promptFacts(h, b)).toContain(office);
    }
  );
}

dbIt("a delayed dream cannot retire a second copy learned after its evidence", async (h) => {
  const { a, b } = await setup(h);
  const home = "The owner lives in Austin.";
  const old = { scope: "user", tier: "profile", path, fact: home } as const;
  const hoursBefore = (hours: number) => new Date(+night - hours * 3_600_000);
  const saved = await h.store.writeMemory(a.id, { ...old, at: hoursBefore(5) });
  await h.store.writeMemory(b.id, { ...old, at: hoursBefore(3) });
  // This older turn was queued before the second copy, but processed after it.
  await exchange(h, b, "I moved to Denver.", { completedAt: hoursBefore(4) });
  await reviewer(h, ({ prompt }) => {
    expect(prompt).toContain(saved.id!);
    return JSON.stringify([
      { action: "replace", id: saved.id, fact: "The owner lives in Denver." },
    ]);
  }).reviewMemoryDreams(night);
  expect(await h.db.memoryDream.findFirst({ where: { botId: b.id } })).toMatchObject({
    status: "completed",
    corrected: 0,
    added: 0,
  });
  const active = await h.db.memoryFact.findMany({
    where: { writtenByBotId: { in: [a.id, b.id] }, path, supersededAt: null },
  });
  expect(active.map((row) => row.fact)).toEqual([home, home]);
});
