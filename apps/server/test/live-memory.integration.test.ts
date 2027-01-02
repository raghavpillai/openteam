import { expect } from "bun:test";
import { dbIt } from "./harness";

dbIt("a call uses active rules and the merged owner profile, each newest first", async (h) => {
  const a = await h.bot("Caller");
  const b = await h.bot("Writer");
  h.onClose(() => h.db.memoryFact.deleteMany({ where: { writtenByBotId: { in: [a.id, b.id] } } }));
  const tag = crypto.randomUUID();
  const rule = { scope: "agent", tier: "profile", path: "/bot/rules" } as const;
  const user = { scope: "user", tier: "profile", path: "/me/profile" } as const;
  const at = (n: number) => new Date(Date.UTC(2026, 11, n));
  await h.store.writeMemory(a.id, { ...rule, fact: "Use short replies.", at: at(1) });
  await h.store.writeMemory(a.id, { ...rule, fact: "Lead with decisions.", at: at(2) });
  await h.store.writeMemory(b.id, { ...rule, fact: "Private to Writer." });
  await h.store.writeMemory(a.id, {
    scope: "agent",
    tier: "log",
    path: "/bot/workstream/notes",
    fact: "Private project.",
  });
  await h.store.writeMemory(a.id, { ...user, fact: `I like tea. ${tag}`, at: at(3) });
  await h.store.writeMemory(b.id, { ...user, fact: `I like tea. ${tag}`, at: at(4) });
  const stale = await h.store.writeMemory(b.id, {
    ...user,
    fact: `I live in Oslo. ${tag}`,
    at: at(5),
  });
  await h.store.replaceMemory(b.id, { ...user, id: stale.id!, fact: `I live in Helsinki. ${tag}` });
  const memory = await h.store.liveCallMemory(a.id);
  expect({
    rules: memory.rules,
    profile: memory.profile.filter((fact) => fact.includes(tag)),
  }).toEqual({
    rules: ["Lead with decisions.", "Use short replies."],
    profile: [`I live in Helsinki. ${tag}`, `I like tea. ${tag}`],
  });
});
