import { expect, test } from "bun:test";
import { COMPLETED_REQUEST_REMINDER, ComputerRuntime, FINAL_REPLY_REMINDER, MAX_REPLY_NUDGES, REPLY_NUDGE_PROMPT, UNDELIVERED_WORK_REMINDER } from "../../src/runtime";
import { markDelivered, routeEvent } from "../../src/runtime/events";
import { BOOKKEEPING_TOOLS, HANDOFF_TOOLS } from "../../src/runtime/prompt-context";
import { REPORT_REQUEST_PROGRESS_TOOL } from "@openteam/contracts/task-progress";
import { referenceTool } from "@openteam/contracts/tool-contracts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const call = (id: string, name: string, args: unknown = {}) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id: string, isError = false) => ({ role: "toolResult", toolCallId: id, isError, content: [] });
const ack = [call("ack", "SendToUser", { content: "On it." }), result("ack")];
const task = [call("task", "CallDynamicTool", { namespace: "cursor", toolName: "Task", arguments: { prompt: "x" } }), result("task")];

function fixture(options: { sent?: number; endTurn?: boolean; requestSource?: string; subagentType?: string; messages: any[]; onPrompt?: (prompt: string, active: any) => void }) {
  const runtime = new ComputerRuntime() as any;
  const events: any[] = [];
  const prompts: string[] = [];
  const active: any = {
    contextSessionId: "fixture", runId: "fixture", turnId: "fixture", botId: "fixture",
    runtimeProfile: "agent", subagentType: options.subagentType ?? null, requestSource: options.requestSource ?? "turn",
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

test("a computerUse turn ends when the model ends it, with no extra verification prompt", async () => {
  const { runtime, active, events, prompts } = fixture({ messages: [], subagentType: "computerUse", requestSource: "subagent" });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn"]);
  expect(events.at(-1)).toMatchObject({ type: "turn.completed", status: "completed" });
});

const dynamic = (id: string, toolName: string, args: unknown = {}) => call(id, "CallDynamicTool", { namespace: "cursor", toolName, arguments: args });
const fetchPage = [dynamic("fetch", "WebFetch", { url: "https://stays.example/alder-flat" }), result("fetch")];
const emptyStop = { role: "assistant", content: [], stopReason: "stop" };

test("an acknowledgement, more work, then an empty stop gets one undelivered-work reminder", async () => {
  // A price check: "Checking now", fetch the listing, then the model ends with no text and no send.
  const { runtime, active, prompts } = fixture({ sent: 1, messages: [...ack, ...fetchPage, emptyStop] });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn", UNDELIVERED_WORK_REMINDER]);
});

test("bookkeeping and host task records after undelivered work do not hide it", async () => {
  // As in a live price-drift run: fetch, report progress (the host appends its task record), todo, then an empty stop.
  const progress = [call("progress", "ReportRequestProgress", { key: "k", state: "complete" }), result("progress")];
  const taskRecord = { role: "custom", customType: "openteam-task-progress", display: false, content: "Latest host task record (observations only)" };
  const todo = [dynamic("todo", "TodoWrite", { todos: [] }), result("todo")];
  const memory = [call("mem", "UpdateMemory", { fact: "x" }), result("mem")];
  const { runtime, active, prompts } = fixture({ sent: 1, messages: [...ack, ...fetchPage, ...progress, taskRecord, ...todo, ...memory, emptyStop] });
  await runtime.execute(active, "fixture", []);
  expect(prompts).toEqual(["turn", UNDELIVERED_WORK_REMINDER]);
});

test("a delivered result, a hand-off, or a failed final send decide the quiet finish", async () => {
  const delivered = [call("answer", "SendToUser", { content: "$440.40 all-in." }), result("answer")];
  const memory = [call("mem", "UpdateMemory", { fact: "x" }), result("mem")];
  const failedSend = [call("late", "SendToUser", { content: "$440.40" }), result("late", true)];
  const cases: Array<[any[], string[]]> = [
    [[...ack, ...fetchPage, ...delivered, ...memory, emptyStop], ["turn"]],
    [[...ack, ...fetchPage, ...delivered, call("recall", "RecallMemory", { query: "x" }), result("recall"), emptyStop], ["turn"]],
    [[...ack, ...fetchPage, dynamic("help", "request_box_help", { reason: "Press Confirm and pay" }), result("help"), emptyStop], ["turn"]],
    [[...ack, ...fetchPage, ...task, emptyStop], ["turn"]],
    [[...ack, ...fetchPage, ...failedSend, emptyStop], ["turn", UNDELIVERED_WORK_REMINDER]],
    [[...ack, emptyStop], ["turn"]],
  ];
  for (const [messages, expected] of cases) {
    const { runtime, active, prompts } = fixture({ sent: 1, messages });
    await runtime.execute(active, "fixture", []);
    expect(prompts).toEqual(expected);
  }
});

test("a background wake that completes its request silently is reminded once", async () => {
  const complete = (state: string, isError = false) => [
    call("progress", "ReportRequestProgress", { key: "booked", state, summary: "Booked, LK5D4709" }),
    result("progress", isError),
  ];
  const cases: Array<[{ requestSource: string; sent?: number; subagentType?: string }, any[], string[]]> = [
    [{ requestSource: "background-revival" }, [...complete("complete"), emptyStop], ["turn", COMPLETED_REQUEST_REMINDER]],
    [{ requestSource: "background-revival", sent: 1 }, [...complete("complete"), emptyStop], ["turn"]],
    [{ requestSource: "background-revival" }, [...complete("working"), emptyStop], ["turn"]],
    [{ requestSource: "background-revival" }, [...complete("complete", true), emptyStop], ["turn"]],
    [{ requestSource: "automation" }, [...complete("complete"), emptyStop], ["turn"]],
    [{ requestSource: "background-revival", subagentType: "computerUse" }, [...complete("complete"), emptyStop], ["turn"]],
  ];
  for (const [options, messages, expected] of cases) {
    const { runtime, active, prompts } = fixture({ ...options, messages });
    await runtime.execute(active, "fixture", []);
    expect(prompts).toEqual(expected);
  }
});

test("every tool the delivery check sorts by name is a real tool, so a rename fails here", () => {
  const known = (name: string) => {
    if (name === REPORT_REQUEST_PROGRESS_TOOL.name) return true;
    try { return Boolean(referenceTool(name)); } catch { return false; }
  };
  expect([...BOOKKEEPING_TOOLS, ...HANDOFF_TOOLS].filter((name) => !known(name))).toEqual([]);
});
