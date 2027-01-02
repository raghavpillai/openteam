import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { ApiError } from "@openteam/contracts";
import { RoutineService } from "../../../../packages/messaging/src/routines";
import { dbIt } from "../../../server/test/harness";
import { machineChannelResponse } from "../../../server/src/machine-http";
import { MachineService } from "../../../server/src/services/machine-service";
import { IMessagePoller } from "../../../server/src/services/imessage-poller";
import { createComputerSettingsStore } from "../../src/main/computer-settings";
import { startHostBridge } from "../../src/main/host/bridge";
import { HostCapabilities } from "../../src/main/host/capabilities";
import { DesktopMachineEnrollment } from "../../src/main/host/machine-enrollment";
import { MacMessages } from "../../src/main/host/messages";

dbIt("an enrolled Mac ignores a matching self-message and delivers incoming iMessages over the relay", async ({ db, dir, bot, messaging, store }) => {
  const machineId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const machines = new MachineService(db, token, fetch, undefined, true);
  const routines = new RoutineService(db, messaging, store);
  const poller = new IMessagePoller(db, machines, routines);
  const botId = (await bot()).id;
  const saved = await routines.mutate(botId, crypto.randomUUID(), null, {
    action: "create", name: "Incoming", prompt: "Summarize.",
    trigger: { type: "imessage", machineId, chatGuid: "group", from: ["+15555550101"], contains: "coffee" },
  });
  const chat = new Database(join(dir, "chat.db"), { create: true });
  chat.exec(`CREATE TABLE message(guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER,
    service TEXT, date INTEGER, is_from_me INTEGER, item_type INTEGER, associated_message_type INTEGER);
    CREATE TABLE handle(id TEXT);
    CREATE TABLE chat(guid TEXT);
    CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
    INSERT INTO chat VALUES('group');
    INSERT INTO handle VALUES('+15555550101');`);
  const when = BigInt(Date.now() - Date.UTC(2001, 0, 1)) * 1000000n;
  const insertMessage = (database: Database, id: string, text: string, outgoing: boolean) => {
    const row = database.query("INSERT INTO message VALUES(?,?,NULL,1,'iMessage',?,?,0,0)")
      .run(id, text, when, outgoing ? 1 : 0);
    database.query("INSERT INTO chat_message_join VALUES(1,?)").run(row.lastInsertRowid);
  };
  insertMessage(chat, "unrelated", "unrelated", false);
  insertMessage(chat, "self", "Coffee!", true);
  chat.close();
  let enabled = true;
  let fullDiskAccess = true;
  let prompts = 0;
  const bridge = await startHostBridge({
    hostname: "127.0.0.1", port: 0, token, machineId, terminalDir: dir,
    runJob: async () => { throw new Error("Unexpected job"); },
    computerSettings: createComputerSettingsStore(join(dir, "settings.json")),
    capabilities: new HostCapabilities(new MacMessages(process.platform === "darwin" ? undefined : async (_file, args) => {
      const reader = new Database(join(dir, "chat.db"), { readonly: true });
      try { return JSON.stringify(reader.query(args.at(-1)!).all()); } finally { reader.close(); }
    }, dir), undefined, "darwin", undefined, {
      enabled: async () => enabled,
      access: { permissions: async () => ({ fullDiskAccess }) } as never,
      onGrantMissing: () => { prompts++; },
    }),
  });
  const address = bridge.address();
  if (!address || typeof address === "string") throw new Error("Bridge unavailable");
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const path = new URL(request.url).pathname.replace("/api/v0/", "/api/");
    if (path === "/api/machines/enroll" && request.headers.get("authorization") === "Bearer " + token)
      return Response.json(await machines.enroll(await request.json(), null));
    try {
      return await machineChannelResponse(machines, request, path);
    } catch (error) {
      // A receipt racing with disconnect gets an HTTP error, as on the real server.
      if (error instanceof ApiError && ["machine_disconnected", "machine_request_gone"].includes(error.code))
        return Response.json({ error: error.code }, { status: error.status });
      throw error;
    }
  } });
  const client = new DesktopMachineEnrollment({
    machineId, localToken: token, localUrl: `http://127.0.0.1:${address.port}`, getToken: async () => token,
    getIdentity: async () => ({ label: "Fixture", supportsIncomingIMessages: true, messages: { enabled: true, fullDiskAccess: true } }),
  });
  const connect = async () => {
    client.configure(api.url.origin);
    const deadline = Date.now() + 10000;
    while (!(await machines.list()).some(m => m.machineId === machineId && m.connected && m.messages === "ready")) {
      if (Date.now() > deadline) throw new Error("Mac did not enroll");
      await Bun.sleep(25);
    }
  };
  try {
    await connect();
    await poller.pollDue();
    const checkpoint = async () => {
      const row = await db.hostMachine.findUniqueOrThrow({ where: { machineId } });
      return Object.values(row.imessageCursors as Record<string, { cursor: number }>)[0]?.cursor;
    };
    expect(await checkpoint()).toBe(2);
    expect(await db.routineExecution.count({ where: { routineId: String(saved.id) } })).toBe(0);
    // Keep the chat and handle fixed. Changing message direction is what makes this delivery eligible.
    const incoming = new Database(join(dir, "chat.db"));
    try {
      insertMessage(incoming, "m1", "Coffee?", false);
    } finally { incoming.close(); }
    await poller.pollDue();
    const rows = await db.routineExecution.findMany({ where: { routineId: String(saved.id) } });
    expect(rows).toHaveLength(1);
    const wake = await db.message.findFirstOrThrow({ where: { runId: rows[0]!.runId! } });
    expect(wake.content).toContain("Coffee?");
    expect(wake.content).not.toContain("Coffee!");
    expect(wake.content).not.toContain("unrelated");
    expect(await checkpoint()).toBe(3);
    await client.stop();
    const writer = new Database(join(dir, "chat.db"));
    writer.query("INSERT INTO message VALUES('offline','Coffee after reconnect',NULL,1,'iMessage',?,0,0,0)").run(when);
    writer.exec("INSERT INTO chat_message_join VALUES(1,4)");
    writer.close();
    await poller.pollDue();
    expect(await checkpoint()).toBe(3);
    fullDiskAccess = false;
    await connect();
    await poller.pollDue();
    expect(prompts).toBe(0);
    expect(await checkpoint()).toBe(3);
    fullDiskAccess = true;
    poller.start();
    await poller.pollDue();
    expect(await checkpoint()).toBe(4);
    const deliveries = async () => (await db.routineExecution.findMany({ where: { routineId: String(saved.id) } }))
      .flatMap(row => (row.events as Array<{ id: string }>).map(event => event.id)).sort();
    expect(await deliveries()).toEqual(["m1", "offline"]);
    await db.hostMachine.update({ where: { machineId }, data: { imessageCursors: {} } });
    // Let the actual interval fire, without manually driving another poll.
    // Allow a 15s relay timeout and a subsequent five-second retry on busy hosts.
    const deadline = Date.now() + 30000;
    while (await checkpoint() !== 4) {
      if (Date.now() > deadline) throw new Error("Timer failed to deliver replay: " + JSON.stringify(client.status()));
      await Bun.sleep(100);
    }
    await poller.stop();
    expect(await deliveries()).toEqual(["m1", "offline"]);
    // Lose the chat association, restart the server poller, then restore it without
    // inserting another message. The retry must come from the persisted checkpoint.
    const delayed = new Database(join(dir, "chat.db"));
    try {
      delayed.query("INSERT INTO message VALUES('late','Coffee again',NULL,1,'iMessage',?,0,0,0)").run(when);
      await poller.pollDue();
      expect(await checkpoint()).toBe(5);
      expect(await deliveries()).toEqual(["m1", "offline"]);
      delayed.exec("INSERT INTO chat_message_join VALUES(1,5)");
      await new IMessagePoller(db, machines, routines).pollDue();
      expect(await deliveries()).toEqual(["late", "m1", "offline"]);
      // Reusing the exact same row number must not fool a fresh poller after a restore.
      delayed.exec("UPDATE message SET guid='restored' WHERE ROWID=5");
      await new IMessagePoller(db, machines, routines).pollDue();
      expect(await deliveries()).toEqual(["late", "m1", "offline", "restored"]);
    } finally { delayed.close(); }
    enabled = false;
    await expect(machines.callCapability(machineId, {
      tool: "PollIncomingIMessages", botId: "routines", arguments: {},
    })).rejects.toThrow("turned off");
  } finally {
    await poller.stop();
    await client.stop();
    machines.relay.close();
    api.stop(true);
    bridge.close();
    await db.hostMachine.deleteMany({ where: { machineId } });
  }
}, 60000);
