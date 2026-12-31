import { ApiError, type WakeParentInput } from "@openteam/contracts";
import { Prisma } from "@openteam/db";
import {
  renderAutomationHandoffPrompt,
  type AgentMessaging,
  type ToolContext,
  type WakeInput,
} from "./index";
import { requestIsStopped } from "./request-state";

export function automationContextRunId(runId: string, payload: unknown): string {
  const id =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).automationContextRunId
      : null;
  return typeof id === "string" ? id : runId;
}

export async function automationShellState(
  tx: Prisma.TransactionClient,
  botId: string,
  familyIds: string[],
  waitForCompletionTurn = false
) {
  type ShellRecord = {
    shellKind?: string;
    tool?: string;
    result?: { details?: { status?: string; outputPath?: string; output_path?: string } };
  };
  // Avoid loading browser screenshots or unrelated tool results just to check
  // whether an automation has a background shell to drain.
  const items = await tx.runItem.findMany({
    where: {
      runId: { in: familyIds },
      kind: "command",
      status: "completed",
      content: { path: ["shellKind"], equals: "background" },
    },
    select: { content: true },
  });
  const pending = items
    .map((item) => item.content as ShellRecord)
    .filter((item) => item.result?.details?.status === "running");
  if (!pending.length) return { active: false, failed: false, completedAt: null as Date | null };
  const waits = await tx.runItem.findMany({
    where: {
      runId: { in: familyIds },
      kind: "tool",
      status: "completed",
      content: { path: ["tool"], equals: "AwaitShell" },
    },
    select: { content: true },
  });
  const records = waits.map((item) => item.content as ShellRecord);
  const paths = new Set(
    pending.flatMap((item) => {
      const path = item.result?.details?.outputPath ?? item.result?.details?.output_path;
      return path ? [`Full output: ${path}`] : [];
    })
  );
  const receipts = (
    await tx.inboxEvent.findMany({
      where: { botId, type: "shell.completed" },
      select: {
        id: true,
        runId: true,
        payload: true,
        status: true,
        run: { select: { status: true, completedAt: true } },
      },
    })
  ).filter((receipt) => {
    const payload = receipt.payload as { content?: string; revival?: { block?: string } };
    return (payload.revival?.block ?? payload.content ?? "")
      .split("\n")
      .some((line) => paths.has(line));
  });
  const consumers = new Map<string, string>();
  if (waitForCompletionTurn && receipts.length) {
    // Older folded receipts recorded the consumer in the event journal only.
    const batches = await tx.event.findMany({
      where: {
        topic: "inbox.completed",
        entityId: { in: receipts.map((receipt) => receipt.id) },
      },
      select: { payload: true },
    });
    for (const event of batches) {
      const payload = event.payload as { runId?: string; batchedIntoRunId?: string };
      if (payload.runId && payload.batchedIntoRunId)
        consumers.set(payload.runId, payload.batchedIntoRunId);
    }
    for (const receipt of receipts) {
      const target = (receipt.payload as { batchedIntoRunId?: string }).batchedIntoRunId;
      if (target) consumers.set(receipt.runId, target);
    }
  }
  const consumerRuns =
    waitForCompletionTurn && consumers.size
      ? await tx.run.findMany({
          where: { botId, id: { in: [...consumers.values()] } },
          select: { id: true, status: true, completedAt: true },
        })
      : [];
  const consumerById = new Map(consumerRuns.map((run) => [run.id, run]));
  const states = pending.map((item) => {
    const details = item.result!.details!;
    const path = details.outputPath ?? details.output_path;
    if (!path) return { active: false, failed: false, completedAt: null as Date | null };
    // AwaitShell may consume completion itself; its owning turn records the outcome.
    if (
      records.some(
        (record) =>
          record.tool === "AwaitShell" &&
          ["completed", "failed"].includes(record.result?.details?.status ?? "") &&
          (record.result?.details?.outputPath ?? record.result?.details?.output_path) === path
      )
    ) {
      return { active: false, failed: false, completedAt: null as Date | null };
    }
    const receipt = receipts.find((receipt) => {
      const payload = receipt.payload as { content?: string; revival?: { block?: string } };
      return (payload.revival?.block ?? payload.content ?? "")
        .split("\n")
        .includes(`Full output: ${path}`);
    });
    const consumerId = receipt ? consumers.get(receipt.runId) : undefined;
    // Folded receipts are synthetic completions. Their actual processing turn
    // determines both overlap and outcome, including after it stops running.
    const turn = consumerId ? consumerById.get(consumerId) : receipt?.run;
    return {
      active:
        !receipt ||
        (waitForCompletionTurn &&
          (["pending", "processing"].includes(receipt.status) ||
            ["queued", "running"].includes(turn?.status ?? ""))),
      failed:
        waitForCompletionTurn &&
        ["failed", "cancelled", "interrupted"].includes(turn?.status ?? ""),
      completedAt: waitForCompletionTurn ? (turn?.completedAt ?? null) : null,
    };
  });
  const completedTimes = states.flatMap((state) =>
    state.completedAt ? [state.completedAt.getTime()] : []
  );
  return {
    active: states.some((state) => state.active),
    failed: states.some((state) => state.failed),
    completedAt: completedTimes.length ? new Date(Math.max(...completedTimes)) : null,
  };
}

async function pendingAutomationShells(
  tx: Prisma.TransactionClient,
  botId: string,
  familyIds: string[],
  waitForCompletionTurn = false
): Promise<boolean> {
  return (await automationShellState(tx, botId, familyIds, waitForCompletionTurn)).active;
}

/** Whether background work an automation context started (background subagents, or background
 * shells nothing has reported yet) is still running; its results wait until all of it is done. */
export async function automationBackgroundWorkRunning(
  tx: Prisma.TransactionClient,
  botId: string,
  rootId: string
): Promise<boolean> {
  const family = (
    await tx.run.findMany({
      where: {
        botId,
        origin: "routine",
        OR: [
          { id: rootId },
          {
            inboxEvents: {
              some: { payload: { path: ["automationContextRunId"], equals: rootId } },
            },
          },
        ],
      },
      select: { id: true },
    })
  ).map((entry) => entry.id);
  if (
    await tx.subagent.count({
      where: {
        parentRunId: { in: family },
        status: { in: ["provisioning", "queued", "running", "waiting"] },
      },
    })
  )
    return true;
  return pendingAutomationShells(tx, botId, family);
}

/** One saved occurrence can span several parent turns and delegated workers. Returns the
 * execution that settled, for what follows it (RoutineService.afterExecution). */
export async function reconcileRoutineExecution(
  tx: Prisma.TransactionClient,
  runId: string
): Promise<{ executionId: string; routineId: string } | undefined> {
  const run = await tx.run.findUnique({
    where: { id: runId },
    include: { inboxEvents: { take: 1, select: { payload: true } } },
  });
  if (!run || run.origin !== "routine") return;
  const rootId = automationContextRunId(run.id, run.inboxEvents[0]?.payload);
  const root = await tx.run.findFirst({
    where: { id: rootId, botId: run.botId, channelId: run.channelId, origin: "routine" },
  });
  if (!root) return;
  const stopped = requestIsStopped(root);
  const family = await tx.run.findMany({
    where: {
      botId: root.botId,
      channelId: root.channelId,
      origin: "routine",
      OR: [
        { id: rootId },
        {
          inboxEvents: { some: { payload: { path: ["automationContextRunId"], equals: rootId } } },
        },
      ],
    },
    orderBy: [
      { startedAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ],
    select: {
      id: true,
      status: true,
      completedAt: true,
      error: true,
      inboxEvents: { select: { payload: true } },
    },
  });
  if (!stopped && family.some((entry) => ["queued", "running"].includes(entry.status))) return;
  const handoff = await tx.automationResult.findUnique({
    where: { runId: rootId },
    select: { wakeRunId: true },
  });
  // A handoff ends the automation; background work it started no longer reports to it.
  if (
    !stopped &&
    !handoff?.wakeRunId &&
    (await tx.subagent.count({
      where: {
        parentRunId: { in: family.map((entry) => entry.id) },
        status: { in: ["provisioning", "queued", "running", "waiting"] },
      },
    }))
  )
    return;
  if (
    !stopped &&
    !handoff?.wakeRunId &&
    (await pendingAutomationShells(
      tx,
      root.botId,
      family.map((entry) => entry.id)
    ))
  )
    return;
  // Folded wakes are receipts for the turn consuming their batch. Their synthetic
  // completion cannot override that turn's failure. Events cover older receipts
  // written before batchedIntoRunId was also stored on their inbox payload.
  const foldedEvents = await tx.event.findMany({
    where: {
      topic: "inbox.completed",
      OR: family.map((entry) => ({ payload: { path: ["runId"], equals: entry.id } })),
    },
    select: { payload: true },
  });
  const foldedIds = new Set(
    foldedEvents.flatMap((event) => {
      const payload = event.payload as { runId?: string; batchedIntoRunId?: string };
      return payload.batchedIntoRunId && payload.runId ? [payload.runId] : [];
    })
  );
  const final =
    family.find(
      (entry) =>
        !foldedIds.has(entry.id) &&
        !entry.inboxEvents.some(
          (inbox) => !!(inbox.payload as { batchedIntoRunId?: string }).batchedIntoRunId
        ) &&
        (entry.error as { code?: string } | null)?.code !== "automation_context_ended"
    ) ?? root;
  const failedHandoff =
    !handoff?.wakeRunId &&
    (await tx.runItem.findFirst({
      where: {
        runId: { in: family.map((entry) => entry.id) },
        status: "failed",
        kind: "tool",
        OR: [
          { title: "WakeParent" },
          { content: { path: ["arguments", "toolName"], equals: "WakeParent" } },
        ],
      },
      select: { id: true },
    }));
  const status = stopped
    ? "cancelled"
    : failedHandoff
      ? "failed"
      : final.status === "completed"
        ? "completed"
        : final.status === "cancelled"
          ? "cancelled"
          : "failed";
  const updated = await tx.routineExecution.updateMany({
    where: { runId: rootId, status: { in: ["queued", "running"] } },
    data: {
      status,
      completedAt: (stopped ? root.completedAt : final.completedAt) ?? new Date(),
      ...(status === "completed"
        ? {}
        : {
            error: stopped
              ? (root.error ?? { code: "automation_stopped" })
              : failedHandoff
                ? {
                    code: "automation_handoff_failed",
                    message: "The required parent handoff failed; no result was delivered",
                    runItemId: failedHandoff.id,
                  }
                : (final.error ?? Prisma.JsonNull),
          }),
    },
  });
  if (!updated.count) return;
  const settled = await tx.routineExecution.findUnique({
    where: { runId: rootId },
    select: { id: true, routineId: true },
  });
  return settled ? { executionId: settled.id, routineId: settled.routineId } : undefined;
}

/** Shell and delegated-worker completions resume their owning automation. Once that
 * automation handed off to its parent, they are dropped (null). */
export async function automationContinuationRoute(
  tx: Prisma.TransactionClient,
  botId: string,
  sourceRunId: string
): Promise<Pick<WakeInput, "origin" | "automationContextRunId"> | null> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sourceRunId)) return null;
  const source = await tx.run.findFirst({
    where: { id: sourceRunId, botId },
    include: { inboxEvents: { take: 1, select: { payload: true } } },
  });
  if (!source) return null;
  if (source.origin !== "routine")
    return requestIsStopped(source) ? null : { origin: "background_revival" };
  const payload = source.inboxEvents[0]?.payload;
  const rootId = automationContextRunId(source.id, payload);
  const root =
    rootId === source.id
      ? source
      : await tx.run.findFirst({
          where: { id: rootId, botId, channelId: source.channelId, origin: "routine" },
        });
  if (!root || requestIsStopped(root)) return null;
  const handoff = await tx.automationResult.findUnique({
    where: { runId: rootId },
    select: { wakeRunId: true },
  });
  if (handoff?.wakeRunId) return null;
  return { origin: "routine", automationContextRunId: rootId };
}

export const AUTOMATION_RUN_INSTRUCTIONS = [
  "## Automation run",
  "You are running an automation as a fresh subagent with the parent agent's work capabilities. Complete the saved instruction autonomously.",
  "- You can't change the visible transcript, message the user or another agent, react, ask a question, or surface a form, handoff, connector, draft, or share card.",
  "- Older saved instructions may name SendMessage or SendToUser; neither exists in this run. Treat either as a request for user-visible communication and call WakeParent with the full payload instead.",
  "- WakeParent is the only way to reach the user or another agent from this run. Call it when the saved instruction asks you to ping, remind, tell, notify, ask, or say something to the user, even when the work succeeded, and when the parent must message an agent, make a decision, or take over a blocker. It ends your turn immediately, so include the complete outcome and what the parent should say or do.",
  "- Stay quiet by default: no acknowledgements, progress narration, or unsolicited offers. Guidance elsewhere to acknowledge, post updates, or ask with a widget doesn't apply here.",
  "- Email or messages to anyone but the user go out only when the saved instruction names that message and those recipients. Otherwise tell the parent to call DraftExternalMessage, and do not create the draft in the source app with Slack slack_send_message_draft, Gmail create_draft, Gmail update_draft, or another connector draft tool. Put that ask in WakeParent when you have it, and in your final message otherwise. Include the recipient, the channel or connector, the thread or other context, the proposed text, and why it should go out. The only exception is an email draft that the user asked to keep in their mailbox: save it there with the email connector's create_draft or the mail app's own UI, send nothing, and do not ask the parent to draft it. For a review card with file attachments, give the parent the absolute file paths to include in DraftExternalMessage attachments. Reading mail is not answering it.",
  "- When the result can wait for the parent's next natural stopping point, skip WakeParent and end with a complete final assistant message in plain text; it is saved silently as the automation result. Earlier assistant messages are not included.",
].join("\n");

export async function wakeAutomationParent(
  messaging: AgentMessaging,
  context: ToolContext,
  input: WakeParentInput
) {
  if (!input.message.trim())
    throw new ApiError(
      400,
      "wake_parent_message_empty",
      "message must contain the complete handoff"
    );
  return messaging.prisma.$transaction(async (tx) => {
    // Serialize handoff with Stop and claim, so a stopped context cannot notify
    // its parent through a still-running continuation.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${context.botId}`}))`;
    await tx.$executeRaw`SELECT 1 FROM "Run" WHERE "id" = ${context.runId}::uuid FOR UPDATE`;
    const run = await tx.run.findUnique({
      where: { id: context.runId },
      include: { inboxEvents: { take: 1, select: { payload: true } } },
    });
    if (
      !run ||
      run.botId !== context.botId ||
      run.origin !== "routine" ||
      run.channelId !== context.channelId ||
      !["running"].includes(run.status)
    ) {
      throw new ApiError(
        403,
        "wake_parent_unavailable",
        "WakeParent is available only in an active automation"
      );
    }
    const rootId = automationContextRunId(run.id, run.inboxEvents[0]?.payload);
    const root = await tx.run.findFirst({
      where: { id: rootId, botId: run.botId, origin: "routine", channelId: run.channelId },
    });
    if (!root || requestIsStopped(root))
      throw new ApiError(
        403,
        "wake_parent_unavailable",
        "Automation context does not belong to this run"
      );
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`automation-result:${rootId}`}))`;
    // The caller stops the background work these runs started.
    const automation_run_ids = (
      await tx.run.findMany({
        where: {
          botId: run.botId,
          channelId: run.channelId,
          origin: "routine",
          OR: [
            { id: rootId },
            {
              inboxEvents: {
                some: { payload: { path: ["automationContextRunId"], equals: rootId } },
              },
            },
          ],
        },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      })
    ).map((entry) => entry.id);
    const existing = await tx.automationResult.findUnique({ where: { runId: rootId } });
    if (existing?.wakeRunId) return { woken: true, run_id: existing.wakeRunId, automation_run_ids };
    const wake = await messaging.enqueueWake(tx, {
      botId: run.botId,
      channelId: context.channelId,
      origin: "background_revival",
      type: "automation.wake_parent",
      // A routine a peer's work wrote hands off to that peer's session, not the owner's.
      continuesRunId: run.id,
      content: renderAutomationHandoffPrompt(input.message),
      handoff: input.message,
      clientId: `automation:${rootId}:wake-parent`,
      priority: 260,
    });
    await tx.automationResult.upsert({
      where: { runId: rootId },
      create: { runId: rootId, message: input.message, wakeRunId: wake.run.id },
      update: { message: input.message, wakeRunId: wake.run.id },
    });
    return { woken: true, run_id: wake.run.id, automation_run_ids };
  });
}

/** Saving a final result never starts a parent turn. Explicit handoffs win. */
export async function saveSilentAutomationResult(tx: Prisma.TransactionClient, runId: string) {
  const run = await tx.run.findUnique({
    where: { id: runId },
    include: { inboxEvents: { take: 1, select: { payload: true } } },
  });
  if (!run || run.origin !== "routine") return;
  const rootId = automationContextRunId(run.id, run.inboxEvents[0]?.payload);
  if (
    !(await tx.run.findFirst({
      where: { id: rootId, botId: run.botId, channelId: run.channelId, origin: "routine" },
    }))
  )
    return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`automation-result:${rootId}`}))`;
  if (
    (
      await tx.automationResult.findUnique({
        where: { runId: rootId },
        select: { wakeRunId: true },
      })
    )?.wakeRunId
  )
    return;
  const family = await tx.run.findMany({
    where: {
      botId: run.botId,
      channelId: run.channelId,
      origin: "routine",
      OR: [
        { id: rootId },
        {
          inboxEvents: { some: { payload: { path: ["automationContextRunId"], equals: rootId } } },
        },
      ],
    },
    select: { id: true, status: true },
  });
  if (family.some((entry) => entry.id !== runId && ["queued", "running"].includes(entry.status)))
    return;
  const children = await tx.subagent.count({
    where: {
      parentRunId: { in: family.map((entry) => entry.id) },
      status: { in: ["provisioning", "queued", "running", "waiting"] },
    },
  });
  if (children) return;
  if (
    await pendingAutomationShells(
      tx,
      run.botId,
      family.map((entry) => entry.id)
    )
  )
    return;
  // Event sequence preserves stream order even when several messages share a
  // millisecond timestamp. Sorting Message.updatedAt can select earlier prose.
  const final = await tx.event.findFirst({
    where: {
      entityId: runId,
      topic: "run_item.completed",
      payload: { path: ["item", "type"], equals: "agentMessage" },
    },
    orderBy: { sequence: "desc" },
    select: { payload: true },
  });
  const payload = final?.payload as { item?: { text?: unknown } } | undefined;
  const message = typeof payload?.item?.text === "string" ? payload.item.text.trim() : "";
  if (!message) return;
  await tx.automationResult.upsert({
    where: { runId: rootId },
    create: { runId: rootId, message },
    update: { message },
  });
}
