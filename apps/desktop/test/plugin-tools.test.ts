import { describe, expect, test } from "bun:test";
import { uniquePluginTools } from "../src/renderer/lib/plugin-tools";

describe("uniquePluginTools", () => {
  test("counts a tool shared by several accounts once", () => {
    const tools = uniquePluginTools([
      { alias: "mac-mini", tools: [{ name: "t3_thread_read", description: "Read" }, { name: "t3_thread_launch", description: "Launch" }] },
      { alias: "azure-vm", tools: [{ name: "t3_thread_read", description: "Read" }, { name: "t3_thread_launch", description: "Launch" }] },
    ]);
    expect(tools.map(tool => tool.name)).toEqual(["t3_thread_read", "t3_thread_launch"]);
    expect(tools[0]!.aliases).toEqual(["mac-mini", "azure-vm"]);
  });

  test("keeps the accounts that offer a tool the others lack", () => {
    const tools = uniquePluginTools([
      { alias: "mac-mini", tools: [{ name: "t3_thread_read", description: "Read" }, { name: "t3_environment_links", description: "Links" }] },
      { alias: "azure-vm", tools: [{ name: "t3_thread_read", description: "Read" }] },
      { alias: "signed-out", tools: [] },
    ]);
    expect(tools).toHaveLength(2);
    expect(tools.find(tool => tool.name === "t3_environment_links")!.aliases).toEqual(["mac-mini"]);
  });
});
