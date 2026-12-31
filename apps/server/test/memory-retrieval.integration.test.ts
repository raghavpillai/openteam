import { expect } from "bun:test";
import { dbIt } from "./harness";

dbIt(
  "shared records are filtered by file, type and date before merging writer copies",
  async (h) => {
    const { store, db } = h;
    const a = await h.bot("First writer");
    const b = await h.bot("Second writer");
    h.onClose(() => db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
    const recall = (input: unknown) => store.recallMemory(a.id, input, a.channel.id);
    const first = { scope: "user" as const, tier: "profile" as const, at: new Date("2026-01-01") };
    const second = { ...first, at: new Date("2026-01-03") };
    const fact = "The Juniper badge is blue.";
    const legacyA = await store.writeMemory(a.id, { ...first, fact });
    const legacyB = await store.writeMemory(b.id, { ...second, tier: "log", fact });
    const profile = await recall({ action: "open", path: "/me/profile" });
    expect(profile).toContain(`[id: ${legacyA.id}; active]`);
    expect(profile).not.toContain(legacyB.id ?? "");
    await expect(recall({ action: "list", type: "shared_profile" })).rejects.toThrow("Unknown memory type");
    const log = await recall({ action: "open", path: "/me/journal" });
    expect(log).toContain(`[id: ${legacyB.id}; active]`);
    expect(log).not.toContain("editable id:");

    const shared = { path: "/me/profile", fact: "The Azalea badge is green." };
    const nativeA = await store.writeMemory(a.id, { ...first, ...shared });
    const nativeB = await store.writeMemory(b.id, { ...second, ...shared });
    const query = { query: "Azalea", type: "user_profile" };
    const combined = await recall(query);
    expect(combined).toContain("Top 1 match ");
    expect(combined).toContain(`[id: ${nativeB.id}; active; editable id: ${nativeA.id}]`);
    const earlier = await recall({ ...query, before: "2026-01-03" });
    expect(earlier).toContain(`[id: ${nativeA.id}; active]`);
    expect(earlier).not.toContain(nativeB.id ?? "");
    const later = await recall({ ...query, after: "2026-01-03" });
    expect(later).toContain(`[id: ${nativeB.id}; active]`);
    expect(later).not.toContain(nativeA.id ?? "");
    expect(await recall({ ...query, includeHistory: true })).toContain("Top 2 matches ");
  },
  30000
);
