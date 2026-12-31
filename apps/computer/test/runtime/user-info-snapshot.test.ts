import { expect, test } from "bun:test";
import { pinDynamicToolCatalog } from "../../src/runtime/catalog-snapshot";
import { enrichUserInfo, renderDynamicToolCatalog } from "../../src/runtime/prompt-context";
import { pinUserInfo, refreshLegacyCatalogMessage } from "../../src/runtime/user-info-snapshot";

const log = () => {
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  return {
    getEntries: () => entries,
    appendCustomEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
  };
};

test("first epoch preserves the reference layout exactly; the next epoch adopts live context", () => {
  const session = log();
  const original = enrichUserInfo(
    "<user_info>\nToday's date: Friday Nov 13, 2026\n</user_info>\n\n<teammates>old</teammates>",
    { cwd: "/workspace", catalog: null }
  );
  const catalog = renderDynamicToolCatalog([{ name: "gmail", tools: [{ name: "Search" }] }]);
  const first = pinUserInfo(session, 0, original, catalog);
  expect(first.content).toBe(
    enrichUserInfo(
      "<user_info>\nToday's date: Friday Nov 13, 2026\n</user_info>\n\n<teammates>old</teammates>",
      { cwd: "/workspace", catalog }
    )
  );
  expect(first.update).toBeNull();
  const changed = original
    .replace("Friday Nov 13", "Saturday Nov 14")
    .replace("old</teammates>", "new</teammates>");
  const next = pinUserInfo(session, 1, changed, null);
  expect(next.content).toBe(changed);
  expect(next.update).toBeNull();
  expect(pinUserInfo(session, 1, changed, null).content).toBe(changed);
});

test("failed delivery retries; successful delivery survives a serialized restart without repeating", () => {
  const session = log();
  const first = pinUserInfo(session, 0, "original", null);
  const failed = pinUserInfo(session, 0, "changed", null);
  expect(failed.content).toBe(first.content);
  expect(failed.update).not.toBeNull();
  // Simulate a sendCustomMessage failure by withholding acknowledgement.
  const retry = pinUserInfo(session, 0, "changed", null);
  expect(retry.update).toBe(failed.update);
  retry.acknowledge();
  const restored = log();
  for (const entry of JSON.parse(JSON.stringify(session.getEntries())))
    restored.appendCustomEntry(entry.customType, entry.data);
  expect(pinUserInfo(restored, 0, "changed", null)).toMatchObject({
    content: "original",
    update: null,
  });
  const reverted = pinUserInfo(restored, 0, "original", null);
  expect(reverted.update).not.toBeNull();
  reverted.acknowledge();
  expect(pinUserInfo(restored, 0, "original", null).update).toBeNull();
});

test("removed sections explicitly clear old data and do not rewrite the original message", () => {
  const session = log();
  const original =
    "<user_info>date</user_info>\n\n<teammates>removed bot</teammates>\n\n<agent_skills>removed skill</agent_skills>";
  pinUserInfo(session, 0, original, null);
  const removed = pinUserInfo(session, 0, "<user_info>new date</user_info>", null);
  expect(removed.content).toBe(original);
  expect(removed.update).toContain("A section omitted below is now empty.");
  expect(removed.update).not.toContain("removed bot");
  expect(removed.update).not.toContain("removed skill");
});

test("full-context updates cannot reintroduce an outdated tool catalog", () => {
  const session = log();
  const initial = [{ name: "cursor", tools: [{ name: "Old" }] }];
  const changed = [{ name: "cursor", tools: [{ name: "New" }] }];
  const toolStart = pinDynamicToolCatalog(session, 0, initial);
  const start = pinUserInfo(session, 0, "original", toolStart.catalog);
  const toolUpdate = pinDynamicToolCatalog(session, 0, changed);
  expect(toolUpdate.update).toContain('tools="New"');
  const userUpdate = pinUserInfo(session, 0, "new roster", toolUpdate.catalog);
  expect(userUpdate.content).toBe(start.content);
  expect(userUpdate.update).not.toContain("<dynamic_tool_catalog>");
  expect(userUpdate.update).not.toContain('tools="Old"');
  expect(userUpdate.update).toContain("its separate updates still apply");
  userUpdate.acknowledge();
  expect(pinUserInfo(session, 0, "new roster", toolUpdate.catalog).update).toBeNull();
  expect(pinDynamicToolCatalog(session, 0, changed).update).toBeNull();
});

test("contexts with the same epoch keep independent opening snapshots", () => {
  const a = log(),
    b = log();
  pinUserInfo(a, 0, "A", null);
  pinUserInfo(b, 0, "B", null);
  expect(pinUserInfo(a, 0, "current", null).content).toBe("A");
  expect(pinUserInfo(b, 0, "current", null).content).toBe("B");
});

test("memory refreshes and clears independently of the epoch without persisting in catalog notes", () => {
  const session = log();
  const base = "<user_info>date</user_info>";
  const fact = (s: string) => base + "\n\n<memory_context>" + s + "</memory_context>";
  const first = pinUserInfo(session, 0, fact("retired"), "catalog");
  expect(first.content).toContain("retired");
  expect(JSON.stringify(session.getEntries())).not.toContain("retired");
  const next = pinUserInfo(
    session,
    0,
    fact("new $& $1") + "\n\n<teammates>one</teammates>",
    "catalog"
  );
  expect(next.content).toBe(fact("new $& $1") + "\n\ncatalog");
  expect(next.update).not.toContain("memory_context");
  expect(next.update).not.toContain("new $& $1");
  next.acknowledge();
  const cleared = pinUserInfo(session, 0, base, null);
  expect(cleared.content).toBe(base + "\n\ncatalog");
  expect(cleared.update).not.toContain("memory_context");

  const legacy = log();
  legacy.appendCustomEntry("openteam-user-info-snapshot", {
    epoch: 0,
    base: fact("retired"),
    announced: fact("retired"),
    catalog: null,
  });
  expect(pinUserInfo(legacy, 0, base, null)).toMatchObject({ content: base, update: null });
  const note = {
    role: "custom",
    customType: "openteam-user-info-update",
    content:
      '<user_info_catalog_update sections="user_info memory_context available_subagent_types">\n' +
      fact("retired") +
      "\n\n<teammates>one</teammates>",
  };
  expect(refreshLegacyCatalogMessage(note).content).not.toContain("retired");
  expect(refreshLegacyCatalogMessage(note).content).toContain("<teammates>one</teammates>");
  expect(refreshLegacyCatalogMessage({ ...note, role: "user" }).content).toContain("retired");
});
