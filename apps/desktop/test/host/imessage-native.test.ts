import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { IMessageCheckpoint } from "@openteam/contracts/routine-types";
import { HostCapabilities } from "../../src/main/host/capabilities";
import { MacMessages } from "../../src/main/host/messages";
import { nativeCommand } from "../../src/main/host/native-command";

const macTest = test.skipIf(process.platform !== "darwin");
const epoch = Date.UTC(2001, 0, 1);
const since = epoch + 800_000_000_000;
const filter = { type: "imessage", machineId: "fixture" };
const watches = [{ filter, since }];

test("turning off Messages during a local poll discards its result", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let enabled = true;
  const messages = new MacMessages();
  messages.pollIncoming = async () => {
    started.resolve();
    await finish.promise;
    return { cursor: 1, events: [{ id: "fixture", text: "fixture", channel: "chat", actor: undefined, occurredAt: new Date(since).toISOString() }] };
  };
  const capabilities = new HostCapabilities(messages, undefined, "darwin", undefined, {
    enabled: async () => enabled,
  });
  const poll = capabilities.handle({ tool: "PollIncomingIMessages", botId: "routines", arguments: { cursor: 0, watches } });
  await started.promise;
  enabled = false;
  finish.resolve();
  await expect(poll).rejects.toThrow("Messages is turned off");
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "imessage-wal-"));
  const db = new Database(join(dir, "chat.db"), { create: true });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB,
      handle_id INTEGER DEFAULT 1, service TEXT DEFAULT 'iMessage', date INTEGER,
      is_from_me INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
    CREATE TABLE handle(id TEXT);
    CREATE TABLE chat(guid TEXT);
    CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
    CREATE INDEX by_message ON chat_message_join(message_id);
    INSERT INTO handle VALUES('A@example.test');
    INSERT INTO chat VALUES('chat1'),('chat2');`);
  const add = (id: string, text: string, time = since, chat = 1) => {
    const row = db.query("INSERT INTO message(guid,text,date) VALUES(?,?,?)")
      .run(id, text, BigInt(time - epoch) * 1000000n);
    db.query("INSERT INTO chat_message_join VALUES(?,?)").run(chat, row.lastInsertRowid);
  };
  const reader = new MacMessages(nativeCommand, dir);
  return {
    db, dir, add, reader,
    close: async () => { db.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

macTest("native WAL reads skip uncommitted messages and recover all 401 same-time inserts in order", async () => {
  const f = await fixture();
  try {
    f.db.exec("BEGIN");
    f.add("old", "old", since - 1);
    for (let i = 0; i < 401; i++) f.add(String(i), "hello");
    const poll = (cursor: number) => f.reader.pollIncoming({ cursor, watches });
    expect(await poll(0)).toEqual({ cursor: 0, events: [] });
    f.db.exec("COMMIT");
    const ids = [];
    let cursor = 0;
    for (let page = 0; page < 21; page++) {
      const batch = await poll(cursor);
      expect(batch.cursor).toBeGreaterThan(cursor);
      ids.push(...batch.events.map(e => e.id));
      cursor = batch.cursor;
    }
    expect(ids).toEqual(Array.from({ length: 401 }, (_, i) => String(i)));
    expect(await poll(cursor)).toEqual({ cursor, events: [] });
    f.db.exec("DELETE FROM message; DELETE FROM chat_message_join; DELETE FROM sqlite_sequence");
    f.add("restored", "from a rebuilt store");
    expect((await poll(cursor)).events.map(e => e.id)).toEqual(["restored"]);
  } finally { await f.close(); }
}, 30000);

macTest("an insert between the native watermark and page query stays for the next poll", async () => {
  const f = await fixture();
  try {
    f.add("first", "first");
    let inserted = false;
    const reader = new MacMessages(async (file, args, signal) => {
      const output = await nativeCommand(file, args, signal);
      if (!inserted && args.at(-1)?.includes("MAX(ROWID)")) {
        inserted = true;
        f.add("second", "second");
      }
      return output;
    }, f.dir);
    const first = await reader.pollIncoming({ cursor: 0, watches });
    expect(first.events.map(e => e.id)).toEqual(["first"]);
    const second = await reader.pollIncoming({ cursor: first.cursor, watches });
    expect(second.events.map(e => e.id)).toEqual(["second"]);
  } finally { await f.close(); }
});

macTest("native polling applies each watch start and filters independently, including literal punctuation", async () => {
  const f = await fixture();
  try {
    f.add("before", "a_b%'", since);
    f.add("wrong-chat", "a_b%'", since + 1, 2);
    f.add("first", "A_B%'", since + 1);
    f.add("wrong-text", "acbXYZ'", since + 1);
    f.add("second", "☕️", since, 2);
    const result = await f.reader.pollIncoming({ cursor: 0, watches: [
      { since: since + 1, filter: { ...filter, chatGuid: "chat1", contains: "a_b%'", from: ["a@example.test"] } },
      { since, filter: { ...filter, chatGuid: "chat2", contains: "☕️" } },
    ] });
    expect(result.events.map(e => e.id)).toEqual(["first", "second"]);
  } finally { await f.close(); }
});

macTest("native polling cannot split a Unicode character at the event text limit", async () => {
  const f = await fixture();
  try {
    f.add("emoji", "x".repeat(31999) + "🍎");
    const { events } = await f.reader.pollIncoming({ cursor: 0, watches });
    expect(events[0]?.text.length).toBeLessThanOrEqual(32000);
    expect(events[0]?.text.isWellFormed()).toBe(true);
  } finally { await f.close(); }
});

macTest("corrupt message identifiers cannot poison a page of otherwise valid arrivals", async () => {
  const f = await fixture();
  try {
    f.add(" ".repeat(3), "missing ID");
    f.add("a".repeat(257), "oversized ID");
    f.add("valid", "reachable");
    const result = await f.reader.pollIncoming({ cursor: 0, watches });
    expect(result.events.map(e => e.id)).toEqual(["valid"]);
    expect(result.cursor).toBe(3);
  } finally { await f.close(); }
});

macTest("losing SQLite access between watermark and read is retryable without losing the row", async () => {
  const f = await fixture();
  try {
    f.add("survivor", "keep me");
    let fail = true;
    const reader = new MacMessages(async (file, args, signal) => {
      if (fail && args.at(-1)?.includes("pragma_table_info")) {
        fail = false;
        throw new Error("simulated database lock");
      }
      return nativeCommand(file, args, signal);
    }, f.dir);
    await expect(reader.pollIncoming({ cursor: 0, watches })).rejects.toThrow("database lock");
    const result = await reader.pollIncoming({ cursor: 0, watches });
    expect(result.events.map(e => e.id)).toEqual(["survivor"]);
  } finally { await f.close(); }
});

macTest("late joins, senders and bodies are retried without blocking new messages", async () => {
  const f = await fixture();
  try {
    f.add("join", "hello");
    f.add("sender", "hello");
    f.add("body", "");
    f.db.exec("DELETE FROM chat_message_join WHERE message_id=1; UPDATE message SET handle_id=2 WHERE ROWID=2");
    const rules = [{ since, filter: { ...filter, contains: "hello", from: ["a@example.test"] } }];
    const first = await f.reader.pollIncoming({ cursor: 0, watches: rules });
    expect(first.events).toEqual([]);
    f.add("new", "hello");
    const second = await new MacMessages(nativeCommand, f.dir).pollIncoming({ ...first, watches: rules });
    expect(second.events.map(e => e.id)).toEqual(["new"]);
    f.db.exec("INSERT INTO chat_message_join VALUES(1,1); INSERT INTO handle VALUES('A@example.test'); UPDATE message SET text='hello' WHERE ROWID=3");
    const recovered = await f.reader.pollIncoming({ ...second, watches: rules });
    expect(recovered.events.map(e => e.id).sort()).toEqual(["body", "join", "sender"]);
    expect((await f.reader.pollIncoming({ ...recovered, watches: rules })).events).toEqual([]);
  } finally { await f.close(); }
});

macTest("a watched chat joining an already associated message is picked up on retry", async () => {
  const f = await fixture();
  try {
    f.add("late-chat", "hello");
    f.add("unrelated", "goodbye");
    const rules = [{ since, filter: { ...filter, chatGuid: "chat2", contains: "hello" } }];
    const first = await f.reader.pollIncoming({ cursor: 0, watches: rules });
    expect(first.events).toEqual([]);
    expect(first.pending?.map(row => row.id)).toEqual([1]);
    f.db.exec("INSERT INTO chat_message_join VALUES(2,1),(2,2)");
    const next = await f.reader.pollIncoming({ ...first, watches: rules });
    expect(next.events.map(event => event.id)).toEqual(["late-chat"]);
    expect(next.pending).toBeUndefined();
    expect((await f.reader.pollIncoming({ ...next, watches: rules })).events).toEqual([]);
  } finally { await f.close(); }
});

macTest("a rebuilt store reusing the same or a larger row ID is rescanned", async () => {
  const f = await fixture();
  try {
    f.add("original", "old");
    const first = await f.reader.pollIncoming({ cursor: 0, watches });
    f.db.exec("DELETE FROM message; DELETE FROM chat_message_join; DELETE FROM sqlite_sequence");
    f.add("replacement", "new");
    const second = await f.reader.pollIncoming({ ...first, watches });
    expect(second.events.map(e => e.id)).toEqual(["replacement"]);
    f.db.exec("DELETE FROM message; DELETE FROM chat_message_join; DELETE FROM sqlite_sequence");
    f.add("third", "new");
    f.add("fourth", "new");
    expect((await f.reader.pollIncoming({ ...second, watches })).events.map(e => e.id)).toEqual(["third", "fourth"]);
  } finally { await f.close(); }
});

macTest("all associations of the twentieth message are considered before moving past its row", async () => {
  const f = await fixture();
  try {
    for (let i = 1; i <= 21; i++) f.add(String(i), "hello");
    f.db.exec("INSERT INTO chat_message_join VALUES(2,20)");
    const rules = [{ since, filter: { ...filter, chatGuid: "chat2" } }];
    const batch = await f.reader.pollIncoming({ cursor: 0, watches: rules });
    expect(batch.events.map(e => e.id)).toEqual(["20"]);
    expect((await f.reader.pollIncoming({ ...batch, watches: rules })).events).toEqual([]);
  } finally { await f.close(); }
});

macTest("keyword matching precedes truncation and the transmitted excerpt includes the match", async () => {
  const f = await fixture();
  try {
    f.add("long", "🍎".repeat(17000) + "NEEDLE" + "y".repeat(33000));
    const rules = [{ since, filter: { ...filter, contains: "needle" } }];
    const batch = await f.reader.pollIncoming({ cursor: 0, watches: rules });
    expect(batch.events).toHaveLength(1);
    expect(batch.events[0]?.text).toContain("NEEDLE");
    expect(batch.events[0]?.text.length).toBeLessThanOrEqual(32000);
    expect(batch.events[0]?.text.isWellFormed()).toBe(true);
  } finally { await f.close(); }
});

macTest("seeded WAL stress recovers partial rows across restarts and dropped responses", async () => {
  const f = await fixture();
  let seed = 0x7ba3;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  try {
    const expected = new Set<string>();
    const received = new Set<string>();
    const otherChats = new Set<number>();
    const rules = [{ since, filter: { ...filter, from: ["a@example.test"], contains: "ping", chatGuid: "chat2" } }];
    const delayed: Array<() => void> = [];
    let state: IMessageCheckpoint = { cursor: 0 };
    const step = async (drop: boolean) => {
      const reader = new MacMessages(nativeCommand, f.dir);
      const { events, ...checkpoint } = await reader.pollIncoming({ ...state, watches: rules });
      if (drop) return;
      for (const message of events) {
        expect(expected.has(message.id)).toBe(true);
        expect(received.has(message.id)).toBe(false);
        received.add(message.id);
      }
      state = JSON.parse(JSON.stringify(checkpoint));
    };
    let id = 0;
    for (let burst = 0; burst < 12; burst++) {
      f.db.exec("BEGIN");
      const size = 8 + random(15);
      for (let i = 0; i < size; i++) {
        const row = ++id;
        const kind = random(10);
        f.add(String(row), kind === 2 ? "" : "ping", since + random(4), kind === 3 ? 1 : 2);
        if (kind === 0) {
          f.db.exec(`DELETE FROM chat_message_join WHERE message_id=${row}`);
          delayed.push(() => f.db.exec(`INSERT INTO chat_message_join VALUES(2,${row})`));
        }
        if (kind === 1) {
          f.db.exec(`UPDATE message SET handle_id=NULL WHERE ROWID=${row}`);
          delayed.push(() => f.db.exec(`UPDATE message SET handle_id=1 WHERE ROWID=${row}`));
        }
        if (kind === 2) delayed.push(() => f.db.exec(`UPDATE message SET text='ping' WHERE ROWID=${row}`));
        if (kind === 3) otherChats.add(row);
        if (kind === 4) f.db.exec(`UPDATE message SET is_from_me=1 WHERE ROWID=${row}`);
        if (kind === 5) f.db.exec(`UPDATE message SET service='SMS' WHERE ROWID=${row}`);
        if (kind === 6) f.db.exec(`UPDATE message SET associated_message_type=2000 WHERE ROWID=${row}`);
        if (kind < 3 || kind > 6) expected.add(String(row));
      }
      f.db.exec("COMMIT");
      await step(burst % 4 === 0);
      for (const finish of delayed.splice(0, random(delayed.length + 1))) finish();
    }
    for (const finish of delayed) finish();
    for (let i = 0; i < 25 && (state.cursor < id || state.pending?.length); i++) await step(false);
    expect(received).toEqual(expected);
    expect(state.cursor).toBe(id);
    expect(state.pending?.length).toBeGreaterThan(0);
    expect(state.pending?.every(row => otherChats.has(row.id))).toBe(true);
    // Rows whose only missing field is the watched association stay pending for
    // one final read. Expiry must drop unrelated chats with no extra delivery.
    state.pending = state.pending?.map(row => ({ ...row, until: Date.now() - 1 }));
    while (state.pending?.length) await step(false);
    expect(state.pending).toBeUndefined();
  } finally { await f.close(); }
}, 60000);

macTest("a Mac returning after an overnight outage checks expired partial messages once more", async () => {
  const f = await fixture();
  try {
    f.add("overnight", "");
    f.add("still-empty", "");
    const rules = [{ since, filter: { ...filter, contains: "coffee" } }];
    const first = await f.reader.pollIncoming({ cursor: 0, watches: rules });
    const expired = first.pending!.map(item => ({ ...item, until: Date.now() - 12 * 3600_000 }));
    f.db.exec("UPDATE message SET text='coffee' WHERE ROWID=1");
    const result = await new MacMessages(nativeCommand, f.dir).pollIncoming({ ...first, pending: expired, watches: rules });
    expect(result.events.map(e => e.id)).toEqual(["overnight"]);
    expect(result.pending).toBeUndefined();
  } finally { await f.close(); }
});

macTest("320 incomplete rows can finish after fresh traffic has overtaken them", async () => {
  const f = await fixture();
  try {
    f.db.exec("BEGIN");
    for (let i = 1; i <= 320; i++) f.add("late-" + i, "");
    f.add("ready", "coffee");
    f.db.exec("COMMIT");
    const rules = [{ since, filter: { ...filter, contains: "coffee" } }];
    const received = new Set<string>();
    let state: {cursor: number; pending?: unknown[]} = { cursor: 0 };
    const read = async () => {
      const { events, ...progress } = await f.reader.pollIncoming({ ...state, watches: rules });
      for (const event of events) received.add(event.id);
      state = JSON.parse(JSON.stringify(progress));
    };
    for (let i = 0; i < 30 && state.cursor < 321; i++) await read();
    expect(received.has("ready")).toBe(true);
    f.db.exec("UPDATE message SET text='coffee'");
    for (let i = 0; i < 30 && state.pending?.length; i++) await read();
    expect(received.size).toBe(321);
    expect(state.pending).toBeUndefined();
  } finally { await f.close(); }
}, 90000);
