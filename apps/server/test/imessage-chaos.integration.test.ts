import { expect } from "bun:test";
import { Prisma } from "@openteam/db";
import { RoutineService } from "@openteam/messaging";
import { IMessagePoller } from "../src/services/imessage-poller";
import { dbIt, type Harness } from "./harness";

async function fixture(h: Harness) {
  const machineId = crypto.randomUUID();
  const mac = await h.db.hostMachine.create({ data: {
    machineId, label: "Fixture", transport: "relay", supportsIncomingIMessages: true,
    messagesEnabled: true, messagesPermissions: { fullDiskAccess: true },
  } });
  h.onClose(() => h.db.hostMachine.delete({ where: { machineId } }));
  const service = new RoutineService(h.db, h.messaging, h.store);
  const save = async (contains: string) => {
    const bot = await h.bot(contains);
    const saved = await service.mutate(bot.id, crypto.randomUUID(), null, {
      action: "create", name: contains, prompt: "Summarize.", trigger: { type: "imessage", machineId, contains },
    });
    return {
      channelId: bot.channelId!,
      received: async () => (await h.db.routineExecution.findMany({ where: { routineId: String(saved.id) } }))
        .flatMap(row => (row.events as Array<{ id: string }>).map(event => event.id)).sort(),
    };
  };
  const texts: string[] = [];
  let beforeRead = async () => {};
  let afterDelivery = async () => {};
  let transformEvents: (events: unknown[]) => unknown[] = events => events;
  const makePoller = () => new IMessagePoller(h.db, {
    list: async () => [{ ...mac, connected: true, messages: "ready", messagesPermissions: null }],
    callCapability: async (_, body) => {
      const { cursor, watches } = body.arguments as {
        cursor: number; watches: Array<{ filter: { contains: string } }>;
      };
      await beforeRead();
      const end = Math.min(cursor + 20, texts.length);
      const events = texts.slice(cursor, end).flatMap((text, i) =>
        watches.some(w => text.includes(w.filter.contains))
          ? [{ id: "m" + (cursor + i), channel: "chat", occurredAt: new Date().toISOString(), text }]
          : []);
      return { cursor: end, events: transformEvents(events) };
    },
  }, {
    watchedIMessages: () => service.watchedIMessages(),
    dispatchIMessageEvent: async (...args) => {
      const result = await service.dispatchIMessageEvent(...args);
      await afterDelivery();
      return result;
    },
  });
  const poller = makePoller();
  return {
    save, texts, machineId, makePoller,
    transform: (fn: typeof transformEvents) => { transformEvents = fn; },
    after: (fn: () => Promise<void>) => { afterDelivery = fn; },
    poll: () => poller.pollDue(),
    inject: (fn: () => Promise<void>) => { beforeRead = fn; },
  };
}

dbIt("a permanently unavailable destination cannot starve other routines beyond the first page", async h => {
  const f = await fixture(h);
  const failed = await f.save("red");
  const healthy = await f.save("blue");
  const archive = (archivedAt: Date | null) => h.db.channel.update({ where: { id: failed.channelId }, data: { archivedAt } });
  await archive(new Date());
  f.texts.push("red", "blue", ...Array(20).fill("unrelated"), "blue");
  await f.poll();
  await f.poll();
  expect(await healthy.received()).toEqual(["m1", "m22"]);
  expect(await failed.received()).toEqual([]);
  await archive(null);
  await f.poll();
  expect(await failed.received()).toEqual(["m0"]);
  expect(await healthy.received()).toEqual(["m1", "m22"]);
});

dbIt("a newly saved filter cannot lose messages to a previous poll already in flight", async h => {
  const f = await fixture(h);
  await f.save("red");
  let late!: Awaited<ReturnType<typeof f.save>>;
  f.inject(async () => {
    late = await f.save("blue");
    f.texts.push("blue");
    f.inject(async () => {});
  });
  await f.poll();
  await f.poll();
  expect(await late.received()).toEqual(["m0"]);
});

for (const [name, change] of [
  ["disabling the Mac", { enabled: false }],
  ["turning off Messages", { messagesEnabled: false }],
  ["revoking Full Disk Access", { messagesPermissions: { fullDiskAccess: false } }],
  ["downgrading the Mac", { supportsIncomingIMessages: false }],
  ["re-enrolling the Mac", { credentialHash: "new-enrollment" }],
] as const) {
  dbIt(`${name} during a poll discards its response and preserves the checkpoint`, async h => {
    const f = await fixture(h);
    const routine = await f.save("red");
    f.texts.push("red");
    f.inject(async () => {
      await h.db.hostMachine.update({ where: { machineId: f.machineId }, data: change });
    });
    await f.poll();
    expect(await routine.received()).toEqual([]);
    const mac = await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } });
    expect(mac.imessageCursors).toEqual({});
  });
}

dbIt("revocation after the first delivery prevents subsequent deliveries from the same response", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  f.texts.push("red 1", "red 2", "red 3");
  f.after(async () => {
    await h.db.hostMachine.update({ where: { machineId: f.machineId }, data: { messagesEnabled: false } });
  });
  await f.poll();
  expect(await routine.received()).toEqual(["m0"]);
  expect((await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } })).imessageCursors).toEqual({});
});

dbIt("an interrupted second delivery replays committed events once and drains the rest", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  f.texts.push("red 1", "red 2", "red 3", "red 4");
  let attempts = 0;
  f.after(async () => {
    if (++attempts === 2) throw new Error("lost acknowledgement");
  });
  await f.poll();
  expect(await routine.received()).toEqual(["m0", "m1"]);
  await Promise.all([f.poll(), f.poll(), f.poll()]);
  await f.poll();
  expect(await routine.received()).toEqual(["m0", "m1", "m2", "m3"]);
});

dbIt("a corrupt persisted checkpoint cannot prevent healthy routines on the Mac from advancing", async h => {
  const f = await fixture(h);
  const one = await f.save("red");
  const two = await f.save("blue");
  f.texts.push("red");
  await f.poll();
  const mac = await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } });
  const rows = mac.imessageCursors as Record<string, {cursor: number}>;
  rows[Object.keys(rows)[0]!] = { cursor: -1 };
  await h.db.hostMachine.update({ where: { machineId: f.machineId }, data: { imessageCursors: rows } });
  f.texts.push("red", "blue");
  await f.poll();
  expect(await one.received()).toEqual(["m0", "m1"]);
  expect(await two.received()).toEqual(["m2"]);
});

dbIt("two overlapping servers cannot duplicate a batch or regress the checkpoint", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  f.texts.push("red 1", "red 2");
  const firstCommitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  f.after(async () => {
    if (blocked) return;
    blocked = true;
    firstCommitted.resolve();
    await release.promise;
  });
  const slow = f.poll();
  try {
    await Promise.race([firstCommitted.promise, slow.then(() => { throw new Error("No delivery"); })]);
    f.texts.push("red 3");
    await f.makePoller().pollDue();
  } finally {
    release.resolve();
    await slow;
  }
  const mac = await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } });
  expect(Object.values(mac.imessageCursors as Record<string, {cursor: number}>).map(c => c.cursor)).toEqual([3]);
  expect(await routine.received()).toEqual(["m0", "m1", "m2"]);
}, 30000);

dbIt("malformed relay rows cannot block valid deliveries or poison their checkpoint", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  f.texts.push("red 1", "red 2");
  f.transform(events => [
    events[0],
    null,
    { id: "bad", channel: "chat", text: null },
    { id: "invalid text", channel: "chat", text: "red\0", occurredAt: new Date().toISOString() },
    events[1],
  ]);
  await f.poll();
  expect(await routine.received()).toEqual(["m0", "m1"]);
  const mac = await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } });
  expect(Object.values(mac.imessageCursors as Record<string, {cursor: number}>).map(c => c.cursor)).toEqual([2]);
});

dbIt("an expired login session stops the remainder of an in-flight batch", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  const userId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await h.db.user.create({ data: { id: userId, name: "Fixture", email: userId + "@example.test" } });
  h.onClose(() => h.db.user.delete({ where: { id: userId } }));
  await h.db.session.create({ data: {
    id: sessionId, userId, token: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000),
  } });
  await h.db.hostMachine.update({ where: { machineId: f.machineId }, data: { authSessionId: sessionId } });
  f.texts.push("red 1", "red 2");
  f.after(async () => {
    await h.db.session.update({ where: { id: sessionId }, data: { expiresAt: new Date(0) } });
  });
  await f.poll();
  expect(await routine.received()).toEqual(["m0"]);
});

dbIt("a JSON-null checkpoint is rebuilt through the normal poll path", async h => {
  const f = await fixture(h);
  const routine = await f.save("red");
  f.texts.push("red 1");
  await f.poll();
  await h.db.hostMachine.update({
    where: { machineId: f.machineId }, data: { imessageCursors: Prisma.JsonNull },
  });
  f.texts.push("red 2");
  await f.poll();
  const mac = await h.db.hostMachine.findUniqueOrThrow({ where: { machineId: f.machineId } });
  expect(Object.values(mac.imessageCursors as Record<string, {cursor: number}>).map(c => c.cursor)).toEqual([2]);
  expect(await routine.received()).toEqual(["m0", "m1"]);
});
