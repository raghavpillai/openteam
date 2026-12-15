import { expect } from "bun:test";
import { parseAutomationEvent, RoutineService } from "@openteam/messaging";
import { PluginService } from "../src/services/plugin-service";
import { DurableStateService } from "../src/update-state";
import { PluginEventPoller } from "../src/services/plugin/events";
import { PluginInvocations } from "../src/services/plugin/invocations";
import { PluginTransport } from "../src/services/plugin/transport";
import { dbIt, type Harness } from "./harness";

const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
/** An installed plugin whose manifest declares `connections`; removed when the harness closes. */
async function plugin(h: Harness, name: string, connections: unknown[], pluginKey = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`) {
  h.onClose(() => h.db.pluginInstallation.deleteMany({ where: { pluginKey } }));
  const installation = await h.db.pluginInstallation.create({ data: { pluginKey, version: "1.0.0", name, publisher: "Test", manifest: { key: pluginKey, name, skills: [], connections } as never } });
  const connect = (data: Record<string, unknown>) => h.db.pluginConnection.create({ data: { installationId: installation.id, transport: "stdio", authType: "none", status: "ready", ...data } as never });
  return { connect };
}

dbIt("Gmail and agent inbox polls dispatch only to matching routines and checkpoint after durable delivery", async (h) => {
  const service = new RoutineService(h.db, h.messaging, h.store);
  const bot = await h.bot("Email fixture");
  const other = await h.bot("Unrelated fixture");
  const connect = async (provider: "gmail" | "email") => {
    const { connect } = await plugin(h, provider, [{
      key: provider, transport: "stdio", events: { pollTool: "poll_new_mail", source: "email", intervalSeconds: 60 },
    }], provider);
    return connect;
  };
  const gmail = await connect("gmail");
  const native = await connect("email");
  const gmailAddress = "me@example.test";
  const agentAddress = "agent@example.test";
  const agentAlias = "agent+invoices@example.test";
  const gmailAccount = await gmail({ connectorKey: "gmail", name: "Gmail", accountIdentity: gmailAddress });
  const otherGmail = await gmail({ connectorKey: "gmail", name: "Other Gmail", alias: "other", accountIdentity: "other@example.test" });
  const agentAccount = await native({
    connectorKey: "email", name: "Agent inbox", configuration: { values: { EMAIL_ADDRESS: agentAddress } },
  });
  const plugins = new PluginService(h.db);
  const mailboxList = await plugins.listRoutineEmailMailboxes();
  expect(mailboxList).toEqual(expect.arrayContaining([
    { id: gmailAccount.id, provider: "gmail", inbox: gmailAddress, label: "default" },
    { id: agentAccount.id, provider: "email", inbox: agentAddress, label: "default" },
  ]));
  const state = new DurableStateService(h.db, service, h.store, h.messaging, plugins.listRoutineEmailMailboxes);
  expect(await state.executeTool(bot.id, crypto.randomUUID(), "UpdateRoutine", { action: "mailboxes" }))
    .toEqual({ target: "routine", action: "mailboxes", mailboxes: mailboxList });
  const create = async (owner: string, name: string, trigger: unknown) => {
    const saved = await state.executeTool(owner, crypto.randomUUID(), "UpdateRoutine", {
      action: "create", name, prompt: "Summarize matching mail.", trigger,
    });
    expect(saved).toMatchObject({ created: true, delivery_nudge: true });
    expect(await state.executeTool(owner, crypto.randomUUID(), "UpdateRoutine", {
      action: "get", id: saved.folder,
    })).toMatchObject({ id: saved.id, name, enabled: true, trigger });
    return String(saved.id);
  };
  const one = await create(bot.id, "Gmail trigger", {
    type: "gmail", mailboxId: gmailAccount.id, inbox: gmailAddress, from: ["@vendor.test"], subjectContains: "FIXTURE",
  });
  const two = await create(bot.id, "Agent inbox trigger", { type: "group", listeners: [
    { type: "cron", schedule: "0 9 * * 1-5" },
    { type: "agent-email", mailboxId: agentAccount.id, inbox: agentAddress, to: agentAlias, isReply: false, hasAttachments: true },
  ] });
  const legacy = await create(other.id, "Existing email routine", {
    type: "email", mailboxId: agentAccount.id, inbox: agentAddress, from: ["legacy@vendor.test"],
  });
  expect(await state.executeTool(bot.id, crypto.randomUUID(), "UpdateRoutine", {
    action: "create", name: "Wrong connector", prompt: "Summarize mail.",
    trigger: { type: "gmail", mailboxId: agentAccount.id, inbox: agentAddress },
  })).toMatchObject({ refused: expect.stringContaining("requested type") });
  const stale = await create(other.id, "Relinked mailbox", {
    type: "email", mailboxId: gmailAccount.id, inbox: "previous@example.test",
  });

  let now = new Date(Date.now() + 5_000);
  const calls: Array<{ id: string; args: Record<string, unknown> }> = [];
  const savedCursor = { checkpoint: "recorded-after-dispatch" };
  const mail = (id: string, channel: string, actor = "sender@vendor.test") => ({
    id, source: "webhook", kind: "received", text: "Subject: Fixture mail", channel, actor,
    occurredAt: now.toISOString(), messageId: "provider-message", threadId: "provider-thread",
    subject: "Fixture mail", authenticatedUser: true, isReply: false, hasAttachments: true,
    recipients: [channel === agentAddress ? agentAlias : channel],
  });
  const call = async (connection: { id: string }, tool: string, args: Record<string, unknown>) => {
    expect(tool).toBe("poll_new_mail");
    calls.push({ id: connection.id, args });
    const inbox = connection.id === gmailAccount.id ? gmailAddress : agentAddress;
    return text({ events: [
      mail("same-delivery-id-between-providers", inbox),
      mail("different-sender", inbox, "sender@unrelated.test"),
      mail("different-inbox", "wrong@example.test"),
      ...(inbox === agentAddress ? [
        { ...mail("legacy-unauthenticated", inbox, "legacy@vendor.test"), authenticatedUser: false },
        { ...mail("different-alias", inbox), recipients: [agentAddress] },
        { ...mail("reply", inbox), isReply: true },
        { ...mail("no-attachments", inbox), hasAttachments: false },
      ] : [{ ...mail("different-subject", inbox), subject: "Other mail" }]),
      { ...mail("historical", inbox), occurredAt: "2000-01-01T00:00:00.000Z" },
    ], cursor: savedCursor });
  };
  const cursor = async () => (await h.db.pluginConnection.findUniqueOrThrow({ where: { id: gmailAccount.id } })).eventCursor;
  const poller = new PluginEventPoller(h.db, call, service, () => now);
  await poller.pollDue();
  expect(new Set(calls.map(({ id }) => id))).toEqual(new Set([gmailAccount.id, agentAccount.id]));
  expect(calls.find(({ id }) => id === gmailAccount.id)?.args).toMatchObject({
    cursor: null, mailboxes: { [gmailAddress]: expect.any(String), "previous@example.test": expect.any(String) },
  });
  expect(await cursor()).toEqual(savedCursor);
  expect(await h.db.pluginConnection.findUnique({ where: { id: otherGmail.id }, select: { eventCursor: true } }))
    .toEqual({ eventCursor: null });
  expect(await h.db.routineExecution.count({ where: { routineId: one } })).toBe(1);
  const gmailRun = await h.db.routineExecution.findFirstOrThrow({ where: { routineId: one } });
  expect(gmailRun.events).toMatchObject([{ source: "email", mailProvider: "gmail", mailboxId: gmailAccount.id, threadId: "provider-thread" }]);
  const wake = await h.db.message.findFirstOrThrow({ where: { runId: gmailRun.runId! } });
  expect(wake.content).toContain("<email_received>");
  expect(wake.content).toContain("provider-thread");
  const agentRun = await h.db.routineExecution.findFirstOrThrow({ where: { routineId: two } });
  expect(agentRun.events).toMatchObject([
    { source: "email", mailboxId: agentAccount.id, id: "same-delivery-id-between-providers" },
    { source: "email", mailboxId: agentAccount.id, id: "different-sender" },
  ]);
  const legacyRun = await h.db.routineExecution.findFirstOrThrow({ where: { routineId: legacy } });
  expect(legacyRun.events).toMatchObject([{ id: "legacy-unauthenticated" }]);
  expect(await h.db.routineExecution.count({ where: { routineId: stale } })).toBe(0);

  now = new Date(now.getTime() + 30_000);
  await poller.pollDue();
  expect(calls).toHaveLength(2);
  now = new Date(now.getTime() + 30_000);
  await poller.pollDue();
  expect(await h.db.routineExecution.count({ where: { routineId: one } })).toBe(1);
  expect(await h.db.routineExecution.count({ where: { routineId: two } })).toBe(1);

  now = new Date(now.getTime() + 60_000);
  const failDispatch = {
    watchedEmailMailboxes: () => service.watchedEmailMailboxes(),
    dispatchEmailEvent: async () => { throw new Error("fixture database unavailable"); },
  };
  await new PluginEventPoller(h.db, async (_, _tool, args) => {
    expect(args.cursor).toEqual(savedCursor);
    return text({ events: [mail("new", gmailAddress)], cursor: { checkpoint: "must-retry" } });
  }, failDispatch, () => now).pollDue();
  expect(await cursor()).toEqual(savedCursor);

  now = new Date(now.getTime() + 60_000);
  await new PluginEventPoller(h.db, async (connection) => {
    await h.db.pluginConnection.update({ where: { id: connection.id }, data: { runtimeGeneration: { increment: 1 } } });
    return text({ events: [mail("stale-poll", gmailAddress)], cursor: { checkpoint: "superseded" } });
  }, service, () => now).pollDue();
  expect(await cursor()).toEqual(savedCursor);
  expect(await h.db.routineExecution.count({ where: { routineId: one } })).toBe(1);

  // A failed Gmail dispatch must not acknowledge its poll or stall the agent inbox.
  // Both mailboxes have more new arrivals than a single wake can hold.
  const burstIds = Array.from({ length: 30 }, (_, i) => `burst-${i}`);
  const burstCursor = { checkpoint: "burst-delivered" };
  const deliveries = async (routineId: string) => (await h.db.routineExecution.findMany({ where: { routineId } }))
    .flatMap(({ events }) => (events as Array<{ id: string }>).map(({ id }) => id))
    .filter((id) => id.startsWith("burst-"))
    .sort();
  const burstPoll = async (connection: { id: string }, _tool: string, args: Record<string, unknown>) => {
    const inbox = connection.id === gmailAccount.id ? gmailAddress : agentAddress;
    const checkpoint = (args.cursor as { checkpoint?: string } | null)?.checkpoint;
    const events = checkpoint === burstCursor.checkpoint ? [] : burstIds.map((id) => mail(id, inbox));
    return text({ events, cursor: burstCursor });
  };
  now = new Date(now.getTime() + 60_000);
  await new PluginEventPoller(h.db, burstPoll, {
    watchedEmailMailboxes: () => service.watchedEmailMailboxes(),
    dispatchEmailEvent: async (input) => {
      const event = parseAutomationEvent(input);
      if (event.mailboxId === gmailAccount.id && event.id === burstIds[1]) throw new Error("fixture Gmail delivery interrupted");
      return service.dispatchEmailEvent(event);
    },
  }, () => now).pollDue();
  expect(await cursor()).toEqual(savedCursor);
  expect(await deliveries(one)).toEqual([burstIds[0]!]);
  expect(await deliveries(two)).toEqual(burstIds.toSorted());

  now = new Date(now.getTime() + 60_000);
  await new PluginEventPoller(h.db, burstPoll, service, () => now).pollDue();
  expect(await cursor()).toEqual(burstCursor);
  expect(await deliveries(one)).toEqual(burstIds.toSorted());
  expect(await deliveries(two)).toEqual(burstIds.toSorted());
});

dbIt("server-side callers can invoke a connector's declared host tools; Bot calls cannot", async h => {
  const executed: string[] = [];
  // The real execution path, with the Bot computer replaced by a stub.
  const transport = new PluginTransport(h.db, {} as never, "http://127.0.0.1:8787", async (_path, init) => {
    executed.push(JSON.parse(String(init?.body)).toolName);
    return Response.json({ result: { content: [{ type: "text", text: "{}" }] } });
  });
  const invocations = new PluginInvocations(h.db, callId => transport.executeInvocation(callId));
  const bot = await h.bot("Host tool fixture", {}, { dm: false });
  const run = await h.run(bot);
  const { connect } = await plugin(h, "Host", [{ key: "mail", transport: "stdio", drafts: { platform: "email", tool: "send_reviewed_email" } }, { key: "remote", transport: "http" }]);
  const stdio = await connect({ connectorKey: "mail", name: "Mail", toolSnapshot: [], configuration: { command: "bun", args: ["server.mjs"] } });
  const http = await connect({ connectorKey: "remote", name: "Remote", transport: "http", toolSnapshot: [] });
  const call = (connectionId: string, toolName: string, hostTool?: boolean) =>
    invocations.invoke({ connectionId, botId: bot.id, runId: run.id, callId: crypto.randomUUID(), toolName, arguments: { action: "send" }, hostTool });
  await expect(call(stdio.id, "send_reviewed_email")).rejects.toThrow("Plugin tool not found");
  expect(executed).toEqual([]);
  await call(stdio.id, "send_reviewed_email", true);
  expect(executed).toEqual(["send_reviewed_email"]);
  await expect(call(stdio.id, "some_hidden_tool", true)).rejects.toThrow("declares no such host tool");
  await expect(call(http.id, "send_reviewed_email", true)).rejects.toThrow("declares no such host tool");
  expect(executed).toHaveLength(1);
});
