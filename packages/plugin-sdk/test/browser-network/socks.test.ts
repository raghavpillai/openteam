import { expect, test } from "bun:test";
import { createConnection, type Socket } from "node:net";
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
  }, 2);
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
  }, 1);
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

/** A SOCKS5 CONNECT to 127.0.0.1:port, sent with the greeting. */
const connectRequest = (port: number) =>
  Buffer.concat([greeting, Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 255])]);

async function withEcho(run: (echoPort: number) => Promise<void>) {
  const { createServer } = await import("node:net");
  const echo = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  try {
    await run((echo.address() as import("node:net").AddressInfo).port);
  } finally {
    await new Promise((resolve) => echo.close(resolve));
  }
}

const tunnel = async (proxyPort: number, echoPort: number, clients: Client[]) => {
  const client = await connect(proxyPort, clients);
  client.socket.write(connectRequest(echoPort));
  await Bun.sleep(100);
  return client;
};

test("a full proxy closes the tunnel idle the longest to admit a new connection", async () => {
  await withEcho(async (echoPort) => {
    const { connect: dial } = await import("node:net");
    const events: string[] = [];
    const proxy = createBrowserProxy(
      async (host, port) => dial({ host, port }),
      2,
      (event) => events.push(event.event),
      200
    );
    const port = await proxy.listen(0);
    const clients: Client[] = [];
    try {
      const idle = await tunnel(port, echoPort, clients);
      const busy = await tunnel(port, echoPort, clients);
      // Both pass the idle threshold; then one carries traffic again.
      await Bun.sleep(300);
      busy.socket.write("ping");
      await Bun.sleep(50);
      const fresh = await tunnel(port, echoPort, clients);
      expect(fresh.reply[0]?.[1]).toBe(0);
      expect(idle.socket.destroyed || idle.socket.readableEnded).toBe(true);
      expect(busy.socket.destroyed).toBe(false);
      busy.socket.write("still here");
      await Bun.sleep(50);
      expect(Buffer.concat(busy.reply).toString()).toContain("still here");
      expect(events).toEqual(["proxy_idle_closed"]);
    } finally {
      for (const client of clients) client.socket.destroy();
      await proxy.close();
    }
  });
}, 15_000);

test("a full proxy whose tunnels are all in use still refuses new connections", async () => {
  await withEcho(async (echoPort) => {
    const { connect: dial } = await import("node:net");
    const events: string[] = [];
    const proxy = createBrowserProxy(async (host, port) => dial({ host, port }), 2, (event) => events.push(event.event), 60_000);
    const port = await proxy.listen(0);
    const clients: Client[] = [];
    try {
      const first = await tunnel(port, echoPort, clients);
      const second = await tunnel(port, echoPort, clients);
      const third = await tunnel(port, echoPort, clients);
      expect(third.reply.length === 0 || third.reply[0]?.[1] !== 0).toBe(true);
      expect(first.socket.destroyed).toBe(false);
      expect(second.socket.destroyed).toBe(false);
      expect(events).toEqual(["proxy_capacity"]);
    } finally {
      for (const client of clients) client.socket.destroy();
      await proxy.close();
    }
  });
}, 15_000);
