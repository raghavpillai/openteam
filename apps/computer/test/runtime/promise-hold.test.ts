import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { replaceTaskProgressContext } from "@openteam/contracts/task-progress";
import { BotCompactionArchiveStore, BotCompactionCoordinator } from "../../src/bot-compaction";
import { endTurnHoldExtension, keepHeldTurnOpen } from "../../src/runtime/end-turn-hold";
import { END_TURN_HOLD_REMINDER, PROMISE_HOLD_REMINDER } from "../../src/runtime/prompt-context";
import {
  expectedReturn, isPromiseVerdictYes, personAwaitsTurn, promiseJudgeRequest, trackedRequestPending, typedUserRequest, type PromiseHoldHost, type PromiseQuestion,
} from "../../src/runtime/promise-hold";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";
import { tempDirs } from "../temp";
import { offlineComputerRuntime, offlineModel, openSession, piTurn, requestBody, sseStep, toolCall } from "./pi-fixtures";

const tempDir = tempDirs();
const model = offlineModel("promise-hold-fixture", { contextWindow: 128_000 });

let logs: string[] = [];
let info: ReturnType<typeof spyOn>;
beforeEach(() => {
  logs = [];
  info = spyOn(console, "info").mockImplementation((line: unknown) => { logs.push(String(line)); });
});
afterEach(() => info.mockRestore());
const logged = (event: string) => logs.flatMap((line) => {
  try { const entry = JSON.parse(line); return entry.event === `promise_hold.${event}` ? [entry] : []; } catch { return []; }
});

describe("closing-call hook", () => {
  /** The extension's tool_result handler for a turn whose closing send has just returned. */
  function closing(turn: Record<string, unknown> = {}, host: Partial<PromiseHoldHost> & { answer?: boolean } = {}) {
    const asked: PromiseQuestion[] = [];
    const active = piTurn(model, "/unused", {
      requestSource: "turn", pluginAbortController: new AbortController(), endTurnRequested: true, finishResponseCalls: true,
      endTurnCallId: "closing", endTurnText: "A closing message.", userRequestText: "A request.",
      responseCallEnds: new Map(), failedResponseCalls: [], ...turn,
    }) as ActiveTurn & Record<string, any>;
    let handler!: (event: any) => Promise<any>;
    endTurnHoldExtension(active, {
      pendingReturn: () => undefined,
      judge: async (question) => { asked.push(question); return host.answer ?? true; },
      ...host,
      ...(host.judge ? { judge: (question, signal) => { asked.push(question); return host.judge!(question, signal); } } : {}),
    }).factory({ on: (_name: string, registered: any) => { handler = registered; } } as never);
    const result = (callId = "closing", details: Record<string, unknown> = { tool: "SendToUser" }) =>
      handler({ type: "tool_result", toolName: "SendToUser", toolCallId: callId, input: {}, content: [], details, isError: false });
    return { active, asked, result };
  }
  const stillClosed = (active: ActiveTurn) => {
    expect(active.endTurnRequested).toBe(true);
    expect(active.endTurnCallId).toBe("closing");
    expect(active.heldEndTurnCallId).toBeUndefined();
    expect(active.promiseHoldUsed).toBeUndefined();
  };

  test("a promise with nothing pending holds the turn once, and a second closing is not held", async () => {
    const { active, asked, result } = closing();
    expect(await result("closing", { tool: "SendToUser", systemReminders: ["earlier"] })).toEqual({
      details: { tool: "SendToUser", systemReminders: ["earlier", PROMISE_HOLD_REMINDER] },
    });
    expect(asked).toEqual([{ closing: "A closing message.", userRequest: "A request." }]);
    expect(active).toMatchObject({ endTurnRequested: false, finishResponseCalls: false, promiseHoldUsed: true, heldEndTurnCallId: "closing" });
    expect(active.endTurnCallId).toBeUndefined();
    expect(active.endTurnText).toBeUndefined();
    expect(active.endTurnHolds).toBeUndefined();
    expect(logged("judge")).toHaveLength(1);
    expect(logged("judge")[0]).toMatchObject({ runId: active.runId, outcome: "yes", model: model.id });
    expect(logged("judge")[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(logged("held")).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("A closing message.");

    // The model closes again later in the same turn.
    Object.assign(active, { endTurnRequested: true, finishResponseCalls: true, endTurnCallId: "closing-2", endTurnText: "Another promise." });
    expect(await result("closing-2")).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(active.endTurnRequested).toBe(true);
    expect(logged("held")).toHaveLength(1);
  });

  const skips: Record<string, Record<string, unknown>> = {
    "the turn waits on the user": { awaitingUser: true },
    "the turn was stopped": { pluginAbortController: (() => { const stop = new AbortController(); stop.abort(); return stop; })() },
    "the hold was already used": { promiseHoldUsed: true },
    "the closing message is empty": { endTurnText: "  \n" },
    "the closing call is a reaction": { endTurnText: undefined },
    "a helper's turn": { runtimeProfile: "subagent", subagentType: "executor", requestSource: "agent" },
    "a graphical helper's turn": { subagentType: "computerUse" },
    "a routine's turn": { requestSource: "automation" },
    "another agent's message": { requestSource: "agent" },
    "a voice call": { requestSource: "voice-call" },
  };
  for (const [name, turn] of Object.entries(skips))
    test(`${name} is never judged`, async () => {
      const { active, asked, result } = closing(turn);
      const before = active.promiseHoldUsed;
      expect(await result()).toBeUndefined();
      expect(asked).toEqual([]);
      expect(active.endTurnRequested).toBe(true);
      expect(active.promiseHoldUsed).toBe(before);
      expect(logged("judge")).toEqual([]);
    });

  for (const reason of ["helper_task", "background_shell", "scheduled_check", "routine", "tracked_request", "agent_message"])
    test(`pending ${reason} skips the judge`, async () => {
      const { active, asked, result } = closing({}, { pendingReturn: () => reason });
      expect(await result()).toBeUndefined();
      expect(asked).toEqual([]);
      stillClosed(active);
      expect(logged("skipped")).toMatchObject([{ reason, runId: active.runId }]);
    });

  for (const source of ["turn", "connector", "handoff-resume", "broadcast", "background-revival", "event"])
    test(`a main ${source} turn is judged`, async () => {
      const { asked, result } = closing({ requestSource: source }, { answer: false });
      expect(await result()).toBeUndefined();
      expect(asked).toHaveLength(1);
    });

  test("anything but a yes ends the turn as before", async () => {
    const no = closing({}, { answer: false });
    expect(await no.result()).toBeUndefined();
    stillClosed(no.active);
    expect(logged("judge")).toMatchObject([{ outcome: "no" }]);

    const failing = closing({}, { judge: async () => { throw new Error("provider unavailable"); } });
    expect(await failing.result()).toBeUndefined();
    stillClosed(failing.active);
    expect(logged("judge").at(-1)).toMatchObject({ outcome: "error" });
    expect(logged("held")).toEqual([]);
  });

  test("a judge that does not answer in time is abandoned", async () => {
    let cancelled = false;
    const { active, asked, result } = closing({}, {
      timeoutMs: 30,
      judge: (_question, signal) => new Promise<boolean>(() => { signal.addEventListener("abort", () => { cancelled = true; }); }),
    });
    const started = performance.now();
    expect(await result()).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(asked).toHaveLength(1);
    expect(cancelled).toBe(true);
    stillClosed(active);
    expect(logged("judge")).toMatchObject([{ outcome: "timeout" }]);
  });

  test("a turn stopped while the judge is out is not held", async () => {
    const stop = new AbortController();
    const late = closing({ pluginAbortController: stop }, {
      judge: async () => { stop.abort(); await Bun.sleep(5); return true; },
    });
    expect(await late.result()).toBeUndefined();
    stillClosed(late.active);
    expect(logged("judge")).toMatchObject([{ outcome: "stopped" }]);

    // A newer message superseded the turn just as the yes came back.
    const superseded = closing({}, { judge: async () => true });
    const answered = superseded.result();
    superseded.active.awaitingUser = true;
    expect(await answered).toBeUndefined();
    expect(superseded.active.promiseHoldUsed).toBeUndefined();
  });

  test("a failed sibling keeps its own hold and is not judged", async () => {
    const { active, asked, result } = closing({ failedResponseCalls: ["sibling"] });
    expect(await result()).toEqual({ details: { tool: "SendToUser", systemReminders: [END_TURN_HOLD_REMINDER] } });
    expect(asked).toEqual([]);
    expect(active).toMatchObject({ endTurnHolds: 1, endTurnRequested: false, heldEndTurnCallId: "closing" });
    expect(active.promiseHoldUsed).toBeUndefined();

    const exhausted = closing({ failedResponseCalls: ["sibling"], endTurnHolds: 2 });
    expect(await exhausted.result()).toBeUndefined();
    expect(exhausted.asked).toEqual([]);
    expect(exhausted.active.endTurnRequested).toBe(true);
  });

  test("without a host only the failed-sibling hold exists", async () => {
    const active = piTurn(model, "/unused", { requestSource: "turn", endTurnRequested: true, finishResponseCalls: true, endTurnCallId: "closing", endTurnText: "A promise." });
    let handler!: (event: any) => Promise<any>;
    endTurnHoldExtension(active).factory({ on: (_name: string, registered: any) => { handler = registered; } } as never);
    expect(await handler({ toolCallId: "closing", details: {} })).toBeUndefined();
    expect(active.endTurnRequested).toBe(true);
  });

  test("a held closing call no longer asks the tool loop to stop", async () => {
    const active = piTurn(model, "/unused", {});
    const agent = { afterToolCall: async (context: { toolCall: { id: string } }) => (context.toolCall.id === "plain" ? undefined : { details: { id: context.toolCall.id } }) };
    keepHeldTurnOpen(active, agent);
    expect(await agent.afterToolCall({ toolCall: { id: "plain" } })).toBeUndefined();
    expect(await agent.afterToolCall({ toolCall: { id: "closing" } })).toEqual({ details: { id: "closing" } });
    active.heldEndTurnCallId = "closing";
    expect(await agent.afterToolCall({ toolCall: { id: "closing" } })).toEqual({ details: { id: "closing" }, terminate: false } as never);
    expect(await agent.afterToolCall({ toolCall: { id: "other" } })).toEqual({ details: { id: "other" } });
  });
});

describe("what brings the agent back", () => {
  test("calls that start or schedule a return", () => {
    const cases: [string, unknown, unknown, string | undefined][] = [
      ["Task", { prompt: "p" }, { subagent_id: "sub_1", status: "running" }, "helper_task"],
      ["Task", { prompt: "p" }, "No such helper", undefined],
      ["MessageSubagent", {}, { delivered: true, subagent_id: "sub_1", run_id: "r" }, "helper_task"],
      ["MessageSubagent", {}, "That helper is not running", undefined],
      ["CheckSubagent", {}, { subagents: [{ subagent_id: "a", status: "completed" }, { subagent_id: "b", status: "running" }] }, "helper_task"],
      ["CheckSubagent", {}, { subagent_id: "a", status: "queued", run_status: null }, "helper_task"],
      ["CheckSubagent", {}, { subagents: [{ subagent_id: "a", status: "completed" }] }, undefined],
      ["SendToAgent", {}, { sent: true, message_id: "m" }, "agent_message"],
      ["SendToAgent", {}, "Refused", undefined],
      ["UpdateRoutine", { action: "create" }, { saved: true, id: "check-back" }, "routine"],
      ["UpdateRoutine", { action: "resume", id: "x" }, { saved: true, id: "x" }, "routine"],
      ["UpdateRoutine", { action: "create" }, { target: "routine", action: "create", refused: "no" }, undefined],
      ["UpdateRoutine", { action: "delete", id: "x" }, { saved: true, id: "x" }, undefined],
      ["UpdateRoutine", { action: "pause", id: "x" }, { saved: true, id: "x" }, undefined],
      ["ReportRequestProgress", { state: "waiting" }, { deferred: true, ended: false }, "scheduled_check"],
      ["ReportRequestProgress", { state: "working" }, { deferred: false, ended: false }, undefined],
      ["ReportRequestProgress", { state: "complete" }, { deferred: false, ended: true }, undefined],
      ["SendToUser", { type: "text", content: "hello" }, { sent: true }, undefined],
      ["TodoWrite", {}, { todos: [] }, undefined],
    ];
    for (const [tool, args, body, reason] of cases) expect([tool, body, expectedReturn(tool, args, body)]).toEqual([tool, body, reason]);
  });

  test("tracked requests the server resumes by itself", () => {
    const withRequests = (requests: unknown) => replaceTaskProgressContext("System fixture", { requests });
    expect(trackedRequestPending("System fixture")).toBe(false);
    expect(trackedRequestPending(withRequests([]))).toBe(false);
    expect(trackedRequestPending(withRequests([{ request_run_id: "r", progress: { state: "blocked", blockSource: "user" }, nextCheckAt: null }]))).toBe(false);
    expect(trackedRequestPending(withRequests([{ request_run_id: "r", progress: { state: "waiting", summary: "<pending>" }, nextCheckAt: "2031-01-01T00:00:00.000Z" }]))).toBe(true);
    expect(trackedRequestPending(withRequests([{ request_run_id: "r", progress: { state: "working" }, nextCheckAt: null }]))).toBe(true);
    // A record that cannot be read is not proof that nothing is pending.
    expect(trackedRequestPending("System fixture\n\n<durable_task_state>\n{broken\n</durable_task_state>")).toBe(true);
  });

  test("only main turns a person is waiting on are considered", () => {
    expect(personAwaitsTurn({ runtimeProfile: "agent", subagentType: null, requestSource: "turn" })).toBe(true);
    expect(personAwaitsTurn({ runtimeProfile: "subagent", subagentType: null, requestSource: "turn" })).toBe(false);
    expect(personAwaitsTurn({ runtimeProfile: "agent", subagentType: "executor", requestSource: "turn" })).toBe(false);
    expect(personAwaitsTurn({ runtimeProfile: "agent", subagentType: null, requestSource: "automation" })).toBe(false);
  });
});

describe("the judge's question", () => {
  test("carries only the closing message and the request it answers", () => {
    const { instructions, prompt } = promiseJudgeRequest({ closing: "  Closing text.  ", userRequest: "Request text." });
    expect(prompt).toBe("<user_message>\nRequest text.\n</user_message>\n\n<assistant_closing_message>\nClosing text.\n</assistant_closing_message>");
    expect(instructions).toContain("Reply with exactly one word: YES or NO.");
    expect(promiseJudgeRequest({ closing: "Closing text." }).prompt).toBe("<assistant_closing_message>\nClosing text.\n</assistant_closing_message>");
    // A long message keeps its start and its end.
    const long = promiseJudgeRequest({ closing: `START${"x".repeat(20_000)}END`, userRequest: `ASK${"y".repeat(20_000)}` }).prompt;
    expect(long.length).toBeLessThan(6_000);
    expect(long).toContain("START");
    expect(long).toContain("END\n</assistant_closing_message>");
    expect(long).toContain("ASK");
  });

  test("the request is the person's own words, without host framing", () => {
    expect(typedUserRequest("<timestamp>now</timestamp>\n<user_query>\nCheck the listings\n</user_query>\n\nA host note")).toBe("Check the listings");
    expect(typedUserRequest("A host notice with no typed message")).toBeUndefined();
    expect(typedUserRequest("<user_query>\n\n</user_query>")).toBeUndefined();
    expect(typedUserRequest(undefined)).toBeUndefined();
  });

  test("only a one-word yes is a yes", () => {
    for (const answer of ["YES", "yes", " Yes.\n", "**YES**", '"yes"']) expect(isPromiseVerdictYes(answer)).toBe(true);
    for (const answer of ["NO", "", "Yes, but it also asks a question", "yes no", "Maybe", "YES\nNO", "No, yes"]) expect(isPromiseVerdictYes(answer)).toBe(false);
  });
});

describe("whole turns on the scripted model", () => {
  const isJudge = (body: any) => JSON.stringify(body.messages[0]?.content ?? "").includes("Reply with exactly one word: YES or NO.");

  /**
   * A real runtime turn: real Pi loop, real tool host against a stand-in server, and the judge's
   * side call answered by the same scripted provider as the turn's own steps.
   */
  async function turn(options: {
    steps: (object[] | string)[];
    verdict?: string | (() => Promise<Response>);
    judge?: (question: PromiseQuestion) => Promise<boolean>;
    turn?: Record<string, unknown>;
    host?: (call: any) => unknown;
  }) {
    const root = await tempDir("promise-hold-");
    const input = "<timestamp>Mon 1 Jan 2031 09:00</timestamp>\n<user_query>\nLook at the three listings\n</user_query>\n\nA host note that is not the user's.";
    const steps: any[] = [], judged: any[] = [], host: any[] = [], events: any[] = [], order: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const call = (await request.json()) as any;
      if (call.tool === "ReadProcessSecrets") return Response.json({ environment: {} });
      host.push(call);
      order.push(`host:${call.tool}`);
      const custom = options.host?.(call);
      if (custom !== undefined) return Response.json(custom);
      if (call.tool === "UpdateRoutine") return Response.json({ saved: true, id: "check-back" });
      if (call.tool === "ReactToMessage") return Response.json({ reacted: true });
      return Response.json({ sent: true, message_id: `delivery-${host.length}` });
    } });
    const runtime = await offlineComputerRuntime(model, root, async (_url, init) => {
      const body = await requestBody(init);
      if (isJudge(body)) {
        judged.push(body);
        order.push("judge");
        return typeof options.verdict === "function" ? options.verdict() : sseStep(model, options.verdict ?? "YES");
      }
      steps.push(body);
      order.push("step");
      return sseStep(model, options.steps[steps.length - 1] ?? "");
    });
    runtime.started = true;
    runtime.settingsPath = join(root, "settings.json");
    runtime.compactionArchive = new BotCompactionArchiveStore(join(root, "archive"));
    runtime.compaction = new BotCompactionCoordinator(runtime.compactionArchive, 0);
    runtime.tools = new RuntimeTools({} as never, server.url.origin, "synthetic-control-token", root, root);
    if (options.judge) runtime.judgePromise = (_active: unknown, question: PromiseQuestion) => options.judge!(question);
    const active = piTurn(model, root, {
      conversationId: crypto.randomUUID(), channelId: crypto.randomUUID(), deliveryId: null, requestSource: "turn", endTurnRequested: false,
      initialUserStarted: true, pluginAbortController: new AbortController(), userRequestText: typedUserRequest(input),
      queue: { push: (event: any) => events.push(event), end() {} }, ...options.turn,
    }) as ActiveTurn & Record<string, any>;
    const manager = SessionManager.create(root, join(root, "sessions"), { id: active.contextSessionId });
    const session = await openSession(runtime, active, manager);
    runtime.bindTurnStop(active, session);
    try {
      await runtime.execute(active, input, []);
    } finally {
      runtime.tools.stopBackgroundShells(active.botId);
      server.stop(true);
    }
    const reminded = manager.getEntries().filter((entry: any) => entry.type === "message" && entry.message.role === "toolResult" &&
      (entry.message.details?.systemReminders ?? []).includes(PROMISE_HOLD_REMINDER)).map((entry: any) => entry.message.toolCallId);
    return { active, steps, judged, host, events, order, reminded, status: events.filter((event) => event.type === "turn.completed").at(-1)?.status };
  }
  const closingSend = (id: string, content: string) => toolCall(0, id, "SendToUser", { type: "text", content, end_turn: true });
  const promise = "I'll look at the three listings and get back to you.";

  test("a promise with nothing running is held, the work runs, and the turn completes", async () => {
    const run = await turn({ steps: [
      [closingSend("promise", promise)],
      [toolCall(0, "work", "Shell", { command: "echo listings-checked", description: "Check the listings" })],
      [closingSend("result", "All three listings are still available. I'll keep an eye on them.")],
    ] });
    expect(run.status).toBe("completed");
    expect(run.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    // The message went out before the judge was asked, unchanged, and was never sent again.
    expect(run.order).toEqual(["step", "host:SendToUser", "judge", "step", "step", "host:SendToUser"]);
    expect(run.host.map((call) => call.arguments.content)).toEqual([promise, "All three listings are still available. I'll keep an eye on them."]);
    // One judge call for the turn: the second closing message is not judged again.
    expect(run.judged).toHaveLength(1);
    expect(run.judged[0].tools ?? []).toEqual([]);
    expect(run.judged[0].messages).toHaveLength(2);
    expect(run.judged[0].messages[1].content).toEqual([{ type: "text", text:
      `<user_message>\nLook at the three listings\n</user_message>\n\n<assistant_closing_message>\n${promise}\n</assistant_closing_message>` }]);
    // The reminder rides on the closing call's own result, once.
    expect(run.reminded).toEqual(["promise"]);
    expect(JSON.stringify(run.steps[1].messages).split("Your turn did not end. The message you just sent was delivered")).toHaveLength(2);
    // The held turn ran its tool, then closed normally.
    expect(JSON.stringify(run.steps[2].messages)).toContain("listings-checked");
    expect(run.active).toMatchObject({ promiseHoldUsed: true, endTurnRequested: true, sentMessageCount: 2 });
    expect(logged("judge")).toMatchObject([{ outcome: "yes" }]);
    expect(logged("held")).toHaveLength(1);
    expect(logs.filter((line) => line.includes('"kind":"promise-check"'))).toHaveLength(1);
  }, 20_000);

  test("a held turn whose work was already done ends without another message", async () => {
    const run = await turn({ steps: [[closingSend("promise", promise)], ""] });
    expect(run.status).toBe("completed");
    expect(run.steps).toHaveLength(2);
    expect(run.host).toHaveLength(1);
    expect(run.reminded).toEqual(["promise"]);
  }, 20_000);

  test("a no, a failing judge and a slow judge all end the turn at the closing message", async () => {
    for (const verdict of ["NO", "It might.", () => Promise.resolve(new Response("unavailable", { status: 500 }))] as const) {
      const run = await turn({ steps: [[closingSend("promise", promise)]], verdict });
      expect(run.status).toBe("completed");
      expect(run.steps).toHaveLength(1);
      expect(run.judged).toHaveLength(1);
      expect(run.host).toHaveLength(1);
      expect(run.reminded).toEqual([]);
    }
    expect(logged("judge").map((entry) => entry.outcome)).toEqual(["no", "no", "error"]);
    expect(logged("held")).toEqual([]);
  }, 30_000);

  const judgedNever = async (options: Parameters<typeof turn>[0]) => {
    let asked = 0;
    const run = await turn({ ...options, judge: async () => { asked++; return true; } });
    expect(run.status).toBe("completed");
    expect(asked).toBe(0);
    expect(run.judged).toEqual([]);
    expect(run.steps).toHaveLength(1);
    expect(run.reminded).toEqual([]);
    return run;
  };

  test("a routine created in the turn brings the agent back, so the judge is not asked", async () => {
    await judgedNever({ steps: [[
      toolCall(0, "routine", "UpdateRoutine", { action: "create", name: "Check back", prompt: "Check the listings and tell the user in this chat.", schedule: "10 13 18 10 *" }),
      toolCall(1, "promise", "SendToUser", { type: "text", content: promise, end_turn: true }),
    ]] });
    expect(logged("skipped")).toMatchObject([{ reason: "routine" }]);
  }, 20_000);

  test("a command left running in the background brings the agent back", async () => {
    await judgedNever({ steps: [[
      toolCall(0, "watch", "Shell", { command: "sleep 30", description: "Watch the listings", block_until_ms: 0 }),
      toolCall(1, "promise", "SendToUser", { type: "text", content: promise, end_turn: true }),
    ]] });
    expect(logged("skipped")).toMatchObject([{ reason: "background_shell" }]);
  }, 20_000);

  test("a tracked request with a saved check brings the agent back", async () => {
    await judgedNever({
      steps: [[closingSend("promise", promise)]],
      turn: { instructions: replaceTaskProgressContext("System fixture", { requests: [
        { request_run_id: crypto.randomUUID(), progress: { state: "waiting", remaining: ["Hear back"], nextAction: "Check again" }, nextCheckAt: "2031-01-01T00:00:00.000Z" },
      ] }) },
    });
    expect(logged("skipped")).toMatchObject([{ reason: "tracked_request" }]);
  }, 20_000);

  test("a question and a lone closing reaction are never judged", async () => {
    const asked = await judgedNever({ steps: [[
      toolCall(0, "promise", "SendToUser", { type: "text", content: promise, end_turn: true }),
      toolCall(1, "question", "SendToUser", { type: "widget", widget: { prompt: "Which listing first?", options: [{ label: "The first", value: "first", style: "primary" }] } }),
    ]] });
    expect(asked.active.awaitingUser).toBe(true);
    await judgedNever({ steps: [[toolCall(0, "ack", "ReactToMessage", { message_address: "t1u", emoji: "\u{1F44D}", end_turn: true })]] });
    expect(logged("skipped")).toEqual([]);
  }, 30_000);

  test("a reaction that closes beside a closing send leaves that send's text to be judged", async () => {
    const run = await turn({ verdict: "NO", steps: [[
      toolCall(0, "promise", "SendToUser", { type: "text", content: promise, end_turn: true }),
      toolCall(1, "ack", "ReactToMessage", { message_address: "t1u", emoji: "\u{1F44D}", end_turn: true }),
    ]] });
    expect(run.status).toBe("completed");
    expect(run.judged).toHaveLength(1);
    expect(JSON.stringify(run.judged[0].messages[1].content)).toContain(promise);
    expect(run.steps).toHaveLength(1);
  }, 20_000);

  test("a routine's hand-off is never judged", async () => {
    await judgedNever({
      steps: [[toolCall(0, "handoff", "WakeParent", { message: "The listings changed; tell the user." })]],
      turn: { requestSource: "automation" }, host: (call) => (call.tool === "WakeParent" ? { woken: true, run_id: "parent-wake" } : undefined),
    });
    expect(logged("skipped")).toEqual([]);
  }, 30_000);
});
