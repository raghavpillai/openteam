import { expect, test } from "bun:test";
import { ComputerRuntime, FINAL_REPLY_REMINDER, MAX_REPLY_NUDGES, REPLY_NUDGE_PROMPT } from "../../src/runtime";
import { markDelivered, routeEvent } from "../../src/runtime/events";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const call = (id: string, name: string, args: unknown = {}) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id: string, isError = false) => ({ role: "toolResult", toolCallId: id, isError, content: [] });
const ack = [call("ack", "SendToUser", { content: "On it." }), result("ack")];
const task = [call("task", "CallDynamicTool", { namespace: "cursor", toolName: "Task", arguments: { prompt: "x" } }), result("task")];
const memory = [call("memory", "UpdateMemory", { action: "write", fact: "x" }), result("memory")];

function fixture(options: { sent?: number; endTurn?: boolean; requestSource?: string; messages: any[]; onPrompt?: (prompt: string, active: any) => void }) {
  const runtime = new ComputerRuntime() as any;
  const events: any[] = [];
  const prompts: string[] = [];
  const active: any = {
    contextSessionId: "fixture", runId: "fixture", turnId: "fixture", botId: "fixture",
    runtimeProfile: "agent", subagentType: null, requestSource: options.requestSource ?? "turn",
    modelRef: { providerId: "fixture", modelId: "fixture" }, instructions: "fixture",
    sentMessageCount: options.sent ?? 0, endTurnRequested: options.endTurn, lastStopReason: "stop",
    attachmentTempDirectories: [], toolArgs: new Map(), pluginAbortController: new AbortController(),
    queue: { push: (event: any) => events.push(event), end() {} },
  };
  const messages = [user("<timestamp>now</timestamp>\n<user_query>do it</user_query>"), ...options.messages];
  active.session = {
    async prompt(prompt: string) {
      if (prompts.length || prompt !== "fixture") prompts.push(prompt);
      else prompts.push("turn");
      if (prompt !== "fixture") messages.push(user(prompt));
      options.onPrompt?.(prompt, active);
    },
    getContextUsage: () => undefined, getAllTools: () => [], getActiveToolNames: () => [], messages,
  };
  runtime.compaction = { beginUserQuery: async () => {}, settleAtTurnEnd: async () => null, parkBackground() {} };
  runtime.cleanup = async () => {};
  return { runtime, active, events, prompts, messages };
}

test("a rejected attachment after end_turn settles the turn without a nudge or a failure", async () => {
  const { runtime, active, events, prompts } = fixture({
    messages: [],
    onPrompt: (_prompt, active) => {
      active.sentMessageCount = 1;
      active.endTurnRequested = true;
      routeEvent(undefined, active, { type: "tool_execution_start", toolCallId: "zip", toolName: "SendToUser", args: { type: "attachment", url: "file:///workspace/result.zip" } } as any);
      routeEvent(undefined, active, { type: "tool_execution_end", toolCallId: "zip", toolName: "SendToUser", isError: true, result: { content: [{ type: "text", text: "The turn has ended after delivery; wait for the next user message." }] } } as any);
    },
  });
  await runtime.execute(active, "fixture", []);
  expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ status: "completed" });
  expect(prompts).toEqual(["turn"]);
});

test("a turn that never sends is nudged up to three times and still settles as completed", async () => {
  const { runtime, active, events, prompts } = fixture({ messages: [] });
  await runtime.execute(active, "fixture", []);
  expect(MAX_REPLY_NUDGES).toBe(3);
  expect(prompts).toEqual(["turn", REPLY_NUDGE_PROMPT, REPLY_NUDGE_PROMPT, REPLY_NUDGE_PROMPT]);
  expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ status: "completed" });
});

test("reply nudges stop once something is delivered", async () => {
  const { runtime, active, prompts } = fixture({
    messages: [],
    onPrompt: (prompt, active) => { if (prompt === REPLY_NUDGE_PROMPT) { active.sentMessageCount = 1; active.endTurnRequested = true; } },
  });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn", REPLY_NUDGE_PROMPT]);
});

// As in the reference, an acknowledged turn that ends on silent tool calls gets no closing nudge.
for (const [name, messages] of [
  ["a background dispatch", task],
  ["a memory save", memory],
] as const) {
  test(`an acknowledgement followed by ${name} settles without a nudge`, async () => {
    const { runtime, active, events, prompts } = fixture({ sent: 1, messages: [...ack, ...messages, { role: "assistant", content: [] }] });
    await runtime.execute(active, "fixture", []);
    expect(prompts).toEqual(["turn"]);
    expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ status: "completed" });
  });
}

test("routine runs and cancelled turns get no nudge", async () => {
  for (const variant of ["automation", "cancelled"] as const) {
    const { runtime, active, events, prompts } = fixture({
      requestSource: variant === "automation" ? "automation" : "turn",
      messages: [...ack, ...task],
      sent: 1,
      onPrompt: (_prompt, active) => { if (variant === "cancelled") active.pluginAbortController.abort(); },
    });
    await runtime.execute(active, "fixture", []);
    expect(prompts).toEqual(["turn"]);
    expect(events.find((event) => event.type === "turn.completed").status).toBe(variant === "cancelled" ? "interrupted" : "completed");
  }
});

test("a provider failure still fails the turn", async () => {
  const { runtime, active, events } = fixture({ messages: [], onPrompt: () => { throw new Error("Provider unavailable"); } });
  await runtime.execute(active, "fixture", []);
  const completion = events.find((event) => event.type === "turn.completed");
  expect(completion.status).toBe("failed");
  expect(completion.error.message).toContain("Provider unavailable");
});

test("an acknowledgement followed by a private final report gets one delivery reminder", async () => {
  const final = { role: "assistant", content: [{ type: "text", text: "Implemented durations.py. All 15 tests passed." }] };
  const { runtime, active, events, prompts } = fixture({ sent: 1, messages: [...ack, final] });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn", FINAL_REPLY_REMINDER]);
  expect(events.find(event => event.type === "turn.completed")?.status).toBe("completed");
});

test("a closing send suppresses the private final report reminder", async () => {
  const final = { role: "assistant", content: [{ type: "text", text: "All 15 tests passed." }] };
  const { runtime, active, prompts } = fixture({ sent: 1, endTurn: true, messages: [...ack, final] });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn"]);
});

test("the final reply reminder can deliver the outstanding result and close the turn", async () => {
  const final = { role: "assistant", content: [{ type: "text", text: "All 15 tests passed." }] };
  const { runtime, active, prompts } = fixture({
    sent: 1,
    messages: [...ack, final],
    onPrompt: (prompt, active) => {
      if (prompt !== FINAL_REPLY_REMINDER) return;
      markDelivered(active, true);
      active.endTurnRequested = true;
    },
  });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn", FINAL_REPLY_REMINDER]);
  expect(active.sentMessageCount).toBe(2);
});
