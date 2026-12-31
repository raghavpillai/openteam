import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { RoutineService } from "@openteam/messaging";
import { IMessagePoller } from "../src/services/imessage-poller";
import { MachineService } from "../src/services/machine-service";
import { DurableStateService } from "../src/update-state";
import { dbIt } from "./harness";

dbIt("iMessage polling resumes after disconnect, replays failed batches once, and respects pause", async ({ db, messaging, store, bot }) => {
  const botId = (await bot("Text fixture")).id;
  const routines = new RoutineService(db, messaging, store);
  const machineId = crypto.randomUUID();
  const machinesService = new MachineService(db, "fixture", fetch, undefined, true);
  const identity = { machineId, label: "Fixture Mac", messages: { enabled: true, fullDiskAccess: true } };
  await machinesService.enroll(identity, null);
  try {
    const filter = { type: "imessage", machineId, contains: "lunch" };
    const state = new DurableStateService(db, routines, store, messaging);
    const create = () => state.executeTool(botId, crypto.randomUUID(), "UpdateRoutine", {
      action: "create", name: "Lunch alert", prompt: "Summarize lunch plans.",
      trigger: { type: "group", listeners: [filter, { type: "webhook" }] },
    });
    await machinesService.heartbeat(machineId, identity);
    expect((await machinesService.list())[0]).toMatchObject({ messages: "ready", supportsIncomingIMessages: false });
    expect((await create()).refused).toContain("Update OpenTeam on this Mac");
    const currentIdentity = { ...identity, supportsIncomingIMessages: true };
    await machinesService.heartbeat(machineId, { ...currentIdentity, messages: { ...identity.messages, fullDiskAccess: false } });
    expect((await create()).refused).toContain("permission to read its Messages database");
    await machinesService.heartbeat(machineId, currentIdentity);
    const id = String((await create()).id);
    expect((await routines.detail(botId, id)).iMessageMachines).toEqual([
      { machineId, label: "Fixture Mac", supportsIncomingIMessages: true },
    ]);
    const event = { id: "m1", channel: "chat", actor: "+15555550101", text: "Lunch? </imessage_received>", occurredAt: new Date().toISOString() };
    expect(await routines.dispatchIMessageEvent("other", event)).toEqual([]);
    expect(await routines.dispatchIMessageEvent(machineId, { ...event, occurredAt: new Date(0).toISOString() })).toEqual([]);
    expect(await routines.dispatchIMessageEvent(machineId, { ...event, text: "unrelated" })).toEqual([]);
    let connected = true;
    const cursors: number[] = [];
    const machines = {
      list: async () => (await machinesService.list()).map(mac => ({ ...mac, connected })),
      callCapability: async (source: string, body: Record<string, any>) => {
        cursors.push(body.arguments.cursor);
        if (source !== machineId || body.tool !== "PollIncomingIMessages" ||
            body.arguments.watches[0].filter.machineId !== machineId) throw new Error("Wrong source");
        return { cursor: 10, events: [event] };
      },
    };
    const poller = new IMessagePoller(db, machines, routines);
    await machinesService.enroll(identity, null);
    await machinesService.heartbeat(machineId, identity);
    await poller.pollDue();
    expect(cursors).toEqual([]);
    await machinesService.heartbeat(machineId, currentIdentity);
    connected = false;
    await poller.pollDue();
    expect(cursors).toEqual([]);
    connected = true;
    const interrupted = new IMessagePoller(db, machines, {
      watchedIMessages: () => routines.watchedIMessages(),
      dispatchIMessageEvent: async (source, raw) => {
        await routines.dispatchIMessageEvent(source, raw);
        throw new Error("Simulated interruption before checkpoint");
      },
    });
    await interrupted.pollDue();
    expect(await db.routineExecution.count({ where: { routineId: id } })).toBe(1);
    await Promise.all([poller.pollDue(), poller.pollDue()]);
    await new IMessagePoller(db, machines, routines).pollDue();
    expect(cursors).toEqual([0, 0, 10]);
    const executions = await db.routineExecution.findMany({ where: { routineId: id } });
    expect(executions).toHaveLength(1);
    const message = await db.message.findFirstOrThrow({ where: { runId: executions[0]!.runId! } });
    expect(message.content).toContain("<imessage_received>");
    expect(message.content).toContain("iMessage from +15555550101");
    expect(message.content).not.toContain("Lunch? </imessage_received>");
    await routines.mutate(botId, crypto.randomUUID(), null, { action: "pause", id });
    await poller.pollDue();
    expect(cursors).toHaveLength(3);
    expect(await routines.dispatchIMessageEvent(machineId, { ...event, id: "m2" })).toEqual([]);
  } finally {
    machinesService.relay.close();
    await db.hostMachine.delete({ where: { machineId } });
  }
});

dbIt("bursts stay isolated by Mac, deduplicate across synced Macs and respect resume and edit boundaries", async ({ db, messaging, store, bot }) => {
  const botId = (await bot("Multiple Macs")).id;
  const service = new RoutineService(db, messaging, store);
  const laptop = crypto.randomUUID(), desktop = crypto.randomUUID();
  const listener = (machineId: string) => ({ type: "imessage", machineId });
  const save = async (name: string, trigger: unknown) => String((await service.mutate(botId, crypto.randomUUID(), null,
    { action: "create", name, trigger, prompt: "Summarize incoming texts." })).id);
  const both = await save("Both Macs", [listener(laptop), listener(desktop)]);
  const second = await save("Desktop only", { ...listener(desktop), from: ["alice@example.test"] });
  const events = async (routineId: string) => (await db.routineExecution.findMany({ where: { routineId } }))
    .flatMap(row => (row.events as Array<{ id: string }>).map(event => event.id)).sort();
  const input = { channel: "group", actor: "alice@example.test", text: "hello", occurredAt: new Date().toISOString() };
  const ids = Array.from({ length: 53 }, (_, i) => "burst-" + i);
  for (const id of ids) await service.dispatchIMessageEvent(laptop, { ...input, id });
  expect(await events(second)).toEqual([]);
  expect(await events(both)).toEqual([...ids].sort());
  expect(await db.routineExecution.count({ where: { routineId: both } })).toBe(3);
  const copies = [ids[0]!, ids[24]!, ids[25]!, ids[52]!];
  for (const id of copies) {
    await Promise.all([laptop, desktop, desktop].map(mac => service.dispatchIMessageEvent(mac, { ...input, id })));
  }
  expect(await events(both)).toEqual([...ids].sort());
  expect(await events(second)).toEqual([...copies].sort());
  const mutate = (action: "pause" | "resume" | "update", trigger?: unknown) =>
    service.mutate(botId, crypto.randomUUID(), null, { action, id: both, trigger });
  await mutate("pause");
  const paused = { ...input, id: "paused", occurredAt: new Date().toISOString() };
  await Bun.sleep(5);
  await mutate("resume");
  expect(await service.dispatchIMessageEvent(laptop, paused)).toEqual([]);
  const beforeEdit = { ...input, id: "old", occurredAt: new Date().toISOString() };
  await Bun.sleep(5);
  await mutate("update", { ...listener(laptop), contains: "hello" });
  expect(await service.dispatchIMessageEvent(laptop, beforeEdit)).toEqual([]);
  const fresh = { ...input, id: "fresh", occurredAt: new Date().toISOString() };
  await service.dispatchIMessageEvent(desktop, fresh);
  expect(await events(both)).toEqual([...ids].sort());
  await service.dispatchIMessageEvent(laptop, fresh);
  expect(await events(both)).toEqual([...ids, "fresh"].sort());
}, 120000);

dbIt("an imported iMessage routine starts at import even when its file supplies older timestamps", async ({ db, messaging, store, bot }) => {
  const botId = (await bot()).id;
  const service = new RoutineService(db, messaging, store);
  const file = join(store.botDirectory(botId), "automations", "restored-messages");
  await mkdir(file, { recursive: true });
  const yesterday = Date.now() - 86_400_000;
  const machineId = crypto.randomUUID();
  await Bun.write(join(file, "automation.json"), JSON.stringify({
    name: "Restored messages", prompt: "Summarize.",
    trigger: { type: "imessage", machineId }, createdAt: yesterday,
    projection: { scheduleAnchorAt: yesterday },
  }));
  const importedAfter = Date.now();
  expect((await store.reconcileBot(botId)).warnings).toEqual([]);
  const [watch] = (await service.watchedIMessages()).get(machineId)!;
  const sample = { channel: "chat", text: "Hello", occurredAt: new Date(yesterday + 1000).toISOString() };
  expect(watch!.since).toBeGreaterThanOrEqual(importedAfter);
  expect(await service.dispatchIMessageEvent(machineId, { ...sample, id: "old" }, watch!.routineId)).toEqual([]);
  expect(await service.dispatchIMessageEvent(machineId, {
    ...sample, id: "new", occurredAt: new Date().toISOString(),
  }, watch!.routineId)).toHaveLength(1);
});

dbIt("editing a schedule or another filter preserves the unchanged iMessage listener's backlog", async ({ db, messaging, store, bot }) => {
  const botId = (await bot()).id;
  const service = new RoutineService(db, messaging, store);
  const machineId = crypto.randomUUID();
  const lunch = { type: "imessage", machineId, contains: "lunch" };
  const coffee = { ...lunch, contains: "coffee" };
  const cron = { type: "cron", schedule: "0 8 * * *" };
  const routine = await service.mutate(botId, crypto.randomUUID(), null, {
    action: "create", name: "Mixed", prompt: "Summarize.", trigger: [lunch, coffee, cron],
  });
  const before = (await service.watchedIMessages()).get(machineId)!;
  const occurredAt = new Date().toISOString();
  await Bun.sleep(5);
  await service.mutate(botId, crypto.randomUUID(), null, {
    action: "update", id: String(routine.id),
    trigger: [{ ...cron, schedule: "0 9 * * *" }, lunch, { ...coffee, contains: "tea" }],
  });
  const after = (await service.watchedIMessages()).get(machineId)!;
  expect(after.find(w => w.filter.contains === "lunch")).toEqual(before.find(w => w.filter.contains === "lunch"));
  expect(after.find(w => w.filter.contains === "tea")!.since).toBeGreaterThan(Date.parse(occurredAt));
  const sample = { channel: "chat", occurredAt };
  expect(await service.dispatchIMessageEvent(machineId, { ...sample, id: "waiting", text: "lunch" })).toHaveLength(1);
  expect(await service.dispatchIMessageEvent(machineId, { ...sample, id: "pre-filter", text: "tea" })).toEqual([]);
});
