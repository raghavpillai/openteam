import { expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";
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

test("a connection its client closed gives up its slot when the server never closes", async () => {
  const proxy = createBrowserProxy(async () => new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } }),
    1, undefined, { halfClosedMs: 150 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const abandoned = await request(port, clients);
    expect(await abandoned.reply).toBe(0);
    abandoned.socket.end();
    const started = performance.now();
    const next = await request(port, clients);
    expect(await next.reply).toBe(0);
    expect(performance.now() - started).toBeGreaterThan(100);
    // A connection that is still open is never timed out.
    expect(await Promise.race([once(next.socket, "close").then(() => "closed"), Bun.sleep(400).then(() => "open")])).toBe("open");
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a connection its client closed while it was opening gives up its slot too", async () => {
  let opened = 0;
  const proxy = createBrowserProxy(async () => {
    await Bun.sleep(100);
    opened += 1;
    return new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  }, 1, undefined, { halfClosedMs: 150 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const abandoned = await request(port, clients);
    await Bun.sleep(20);
    abandoned.socket.end();
    expect(await abandoned.reply).toBe(0);
    expect(await (await request(port, clients)).reply).toBe(0);
    expect(opened).toBe(2);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a response still arriving after the client's last byte is delivered", async () => {
  const proxy = createBrowserProxy(async () => {
    const stream: Duplex = new Duplex({
      read() {},
      write(_chunk, _encoding, done) { done(); },
      final(done) { done(); setTimeout(() => { stream.push("late response"); stream.push(null); }, 50); },
    });
    return stream;
  }, 1, undefined, { halfClosedMs: 1_000 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const { socket, reply } = await request(port, clients);
    expect(await reply).toBe(0);
    const response = once(socket, "data");
    socket.end("request");
    expect(String((await response)[0])).toBe("late response");
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("an upload is delivered whole when the server finished sending before reading it", async () => {
  const size = 64 * 1024 * 8;
  let received = 0;
  let release = () => {};
  const reading = new Promise<void>((resolve) => { release = resolve; });
  const opened: Duplex[] = [];
  const proxy = createBrowserProxy(async () => {
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) { void reading.then(() => Bun.sleep(1)).then(() => { received += chunk.length; done(); }); },
    });
    stream.push(null);
    opened.push(stream);
    return stream;
  }, 1, undefined, { halfClosedMs: 2_000 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const { socket, reply } = await request(port, clients);
    expect(await reply).toBe(0);
    socket.end(Buffer.alloc(size));
    await once(socket, "close");
    const next = await request(port, clients);
    release();
    // The slot frees once the upload is through, well before the deadline.
    expect(await next.reply).toBe(0);
    expect(received).toBe(size);
    expect(opened[0]!.destroyed).toBe(true);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a server that stops reading an upload still gives up its slot", async () => {
  const opened: Duplex[] = [];
  const proxy = createBrowserProxy(async () => {
    const stream = new Duplex({ read() {}, write() {} });
    stream.push(null);
    opened.push(stream);
    return stream;
  }, 1, undefined, { halfClosedMs: 150 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const { socket, reply } = await request(port, clients);
    expect(await reply).toBe(0);
    socket.end("upload");
    expect(await (await request(port, clients)).reply).toBe(0);
    expect(opened[0]!.destroyed).toBe(true);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("reports when connections were held back for lack of a slot", async () => {
  const proxy = createBrowserProxy(async () => new PassThrough(), 1, undefined, { waitMs: 30 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const started = performance.now();
    expect(await (await request(port, clients)).reply).toBe(0);
    expect(proxy.heldBackSince(started)).toBe(false);
    expect(await (await request(port, clients)).reply).toBe(1);
    expect(proxy.heldBackSince(started)).toBe(true);
    await Bun.sleep(5);
    expect(proxy.heldBackSince(performance.now())).toBe(false);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

/** A server that accepts everything, and answers when told to. */
const quietStream = (streams: Duplex[]) => async () => {
  const stream = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  streams.push(stream);
  return stream;
};

test("a full proxy closes the tunnel idle the longest to admit a new connection", async () => {
  const streams: Duplex[] = [];
  const events: string[] = [];
  const proxy = createBrowserProxy(quietStream(streams), 2, (event) => events.push(event.event), { idleCloseMs: 200 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const started = performance.now();
    const busy = await request(port, clients);
    expect(await busy.reply).toBe(0);
    const idle = await request(port, clients);
    expect(await idle.reply).toBe(0);
    // Both pass the idle threshold; then the older one receives data again.
    await Bun.sleep(300);
    const received = once(busy.socket, "data");
    streams[0]!.push("still here");
    expect(String((await received)[0])).toBe("still here");

    const closed = once(idle.socket, "close");
    const fresh = await request(port, clients);
    expect(await fresh.reply).toBe(0);
    await closed;
    expect(busy.socket.destroyed).toBe(false);
    expect(streams[1]!.destroyed).toBe(true);
    expect(events).toEqual(["proxy_idle_closed"]);
    // It was admitted at once, so a failed health check can still be trusted.
    expect(proxy.heldBackSince(started)).toBe(false);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a full proxy whose tunnels are all in use closes none of them", async () => {
  const streams: Duplex[] = [];
  const events: string[] = [];
  const proxy = createBrowserProxy(quietStream(streams), 2, (event) => events.push(event.event), { waitMs: 50 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const open = [await request(port, clients), await request(port, clients)];
    for (const { reply } of open) expect(await reply).toBe(0);
    expect(await (await request(port, clients)).reply).toBe(1);
    for (const { socket } of open) expect(socket.destroyed).toBe(false);
    expect(events).toEqual(["proxy_capacity"]);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});

test("a burst larger than the queue is admitted by closing one idle tunnel each", async () => {
  const streams: Duplex[] = [];
  const events: string[] = [];
  const proxy = createBrowserProxy(quietStream(streams), 4, (event) => events.push(event.event), { maxPending: 1, idleCloseMs: 100 });
  const port = await proxy.listen(0);
  const clients: Client[] = [];
  try {
    const idle = await Promise.all(Array.from({ length: 4 }, () => request(port, clients)));
    for (const { reply } of idle) expect(await reply).toBe(0);
    await Bun.sleep(150);
    const burst = await Promise.all(Array.from({ length: 4 }, () => request(port, clients)));
    for (const { reply } of burst) expect(await reply).toBe(0);
    expect(events).toEqual(Array.from({ length: 4 }, () => "proxy_idle_closed"));
    // The new ones are all in use now, so the next waits rather than closing one.
    const waiting = await request(port, clients);
    expect(await Promise.race([waiting.reply, Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
    for (const { socket } of burst) expect(socket.destroyed).toBe(false);
  } finally {
    for (const { socket } of clients) socket.destroy();
    await proxy.close();
  }
});
