import { expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { createBrowserProxy } from "../../src/browser-network/socks";

const greeting = Buffer.from([5, 1, 0]);

type Client = { socket: Socket; reply: Buffer[] };

function connect(port: number, clients: Client[]) {
  const socket = createConnection({ host: "127.0.0.1", port });
  const entry: Client = { socket, reply: [] };
  socket.on("data", (chunk) => entry.reply.push(chunk));
  socket.on("error", () => {});
  clients.push(entry);
  return new Promise<Client>((resolve, reject) => {
    socket.once("connect", () => resolve(entry));
    socket.once("error", reject);
  });
}

const admitted = (clients: Client[]) =>
  clients.filter((client) => client.reply[0]?.[0] === 5 && client.reply[0]?.[1] === 0).length;

test("rejected connections release capacity instead of leaking slots", async () => {
  const proxy = createBrowserProxy(async () => {
    throw new Error("unused");
  }, 2, undefined, { maxPending: 0 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    for (let round = 0; round < 3; round++) {
      const burst: Client[] = [];
      for (let index = 0; index < 6; index++) await connect(port, burst);
      for (const client of burst) client.socket.write(greeting);
      await Bun.sleep(150);
      // The limit is not degraded by the rejected connections of earlier rounds.
      expect(admitted(burst)).toBe(2);
      for (const client of burst) client.socket.destroy();
      await Bun.sleep(50);
      clients.push(...burst);
    }
  } finally {
    for (const client of clients) client.socket.destroy();
    await proxy.close();
  }
}, 15_000);

test("abandoned half-open clients release their slot immediately", async () => {
  const proxy = createBrowserProxy(async () => {
    throw new Error("unused");
  }, 1, undefined, { maxPending: 0 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    // Holds the only slot, never sends a greeting, then gives up.
    const first = await connect(port, clients);
    first.socket.end();
    await Bun.sleep(100);
    const burst: Client[] = [];
    const second = await connect(port, burst);
    second.socket.write(greeting);
    await Bun.sleep(150);
    expect(admitted(burst)).toBe(1);
    clients.push(...burst);
  } finally {
    for (const client of clients) client.socket.destroy();
    await proxy.close();
  }
}, 15_000);

const connectRequest = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 1, 187]);
async function request(port: number, clients: Client[]) {
  const { socket } = await connect(port, clients);
  const greetingReply = once(socket, "data");
  socket.write(greeting);
  expect((await greetingReply)[0]).toEqual(Buffer.from([5, 0]));
  const reply = once(socket, "data").then(([bytes]) => (bytes as Buffer)[1]);
  socket.write(connectRequest);
  return { socket, reply };
}

test("a CONNECT waits for a free slot and proceeds without starting a second dial", async () => {
  const streams: PassThrough[] = [];
  const proxy = createBrowserProxy(async () => {
    const stream = new PassThrough();
    streams.push(stream);
    return stream;
  }, 1);
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const active = await request(port, clients);
    expect(await active.reply).toBe(0);
    const waiting = await request(port, clients);
    expect(await Promise.race([waiting.reply, Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
    expect(streams).toHaveLength(1);
    streams[0]!.destroy();
    expect(await waiting.reply).toBe(0);
    expect(streams).toHaveLength(2);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a full CONNECT queue times out without dialing and returns a SOCKS failure", async () => {
  let dials = 0;
  const proxy = createBrowserProxy(async () => {
    dials++;
    return new PassThrough();
  }, 1, undefined, { maxPending: 1, waitMs: 50 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const active = await request(port, clients);
    expect(await active.reply).toBe(0);
    const waiting = await request(port, clients);
    const overflow = await connect(port, clients);
    await once(overflow.socket, "close");
    expect(await waiting.reply).toBe(1);
    expect(dials).toBe(1);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("queued CONNECT requests are dropped when their route changes", async () => {
  const streams: PassThrough[] = [];
  const proxy = createBrowserProxy(async () => {
    const stream = new PassThrough();
    streams.push(stream);
    return stream;
  }, 1);
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const active = await request(port, clients);
    expect(await active.reply).toBe(0);
    const waiting = await request(port, clients);
    expect(await Promise.race([waiting.reply, Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
    const closed = once(waiting.socket, "close");
    proxy.discardWaiting();
    await closed;

    streams[0]!.destroy();
    const fresh = await request(port, clients);
    expect(await fresh.reply).toBe(0);
    expect(streams).toHaveLength(2);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});
