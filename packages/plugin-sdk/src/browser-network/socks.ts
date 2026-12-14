import { createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import ipaddr from "ipaddr.js";
import { networkErrorCode, type NetworkDiagnosticSink } from "./diagnostics";

const CONNECT_TIMEOUT_MS = 30_000;
// tun2socks drops a half-closed connection after 60 s without telling this side, because
// its FIN was already sent. From then on nobody can read the response, but the socket
// would keep its slot for as long as the remote server stays open.
const HALF_CLOSED_TIMEOUT_MS = 60_000;
/**
 * Connections without traffic for this long may be closed to admit a new one when the proxy is
 * full. Two minutes spares a model call still thinking before its first byte and most interactive
 * sessions, while a browser's spare keep-alive sockets idle for up to five.
 */
const IDLE_CLOSE_MS = 120_000;

/** Loopback-only SOCKS5 CONNECT gateway. It never chooses or falls back to a route. */
export function createBrowserProxy(
  open: (host: string, port: number, signal: AbortSignal) => Promise<Duplex>,
  limit: number | (() => number) = 80,
  diagnostic?: NetworkDiagnosticSink,
  { maxPending = 32, waitMs = 2_000, halfClosedMs = HALF_CLOSED_TIMEOUT_MS, idleCloseMs = IDLE_CLOSE_MS } = {}
) {
  const clients = new Map<Socket, () => void>();
  const active = new Set<Socket>();
  const waiting = new Map<Socket, () => void>();
  // Open tunnels and when data last crossed them.
  const tunnels = new Map<Socket, number>();
  const capacity = typeof limit === "number" ? () => limit : limit;
  let sequence = 0;
  let closing = false;
  let heldBackAt = -Infinity;
  const startNext = () => {
    if (closing || active.size >= capacity()) return;
    for (const [client, start] of waiting) {
      waiting.delete(client);
      if (client.destroyed) continue;
      start();
      return;
    }
  };
  // Browsers keep idle keep-alive sockets for minutes, and every connection on the computer shares
  // this proxy. When it is full, close the tunnel idle the longest (its owner reconnects when next
  // needed), which hands its slot to the connection waiting the longest.
  const closeIdle = (): boolean => {
    let oldest: Socket | undefined;
    let usedAt = performance.now() - idleCloseMs;
    for (const [client, at] of tunnels) if (at < usedAt) [oldest, usedAt] = [client, at];
    if (!oldest) return false;
    clients.get(oldest)?.();
    return true;
  };
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const connectionId = ++sequence;
    const report = (event: "proxy_capacity" | "proxy_idle_closed") => diagnostic?.({
      event, connectionId, activeConnections: active.size, limit: capacity(),
    });
    const atCapacity = () => report("proxy_capacity");
    const madeRoom = () => {
      if (!closeIdle()) return false;
      report("proxy_idle_closed");
      return true;
    };
    // Include sockets that haven't finished their greeting in the total bound.
    if (closing || (clients.size >= capacity() + maxPending && !madeRoom())) {
      heldBackAt = performance.now();
      if (!closing) atCapacity();
      client.destroy();
      return;
    }
    client.setNoDelay(true);
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, upstream: Duplex | undefined;
    const deadline = (ms: number, expire: () => void = () => client.destroy()) => {
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
      timer.unref();
    };
    const finish = () => {
      clearTimeout(timer);
      life.abort();
      clients.delete(client);
      waiting.delete(client);
      tunnels.delete(client);
      client.destroy();
      upstream?.destroy();
      if (active.delete(client)) startNext();
    };
    clients.set(client, finish);
    client.once("close", () => {
      // After a server's last byte, tun2socks closes this side as soon as it has sent the
      // whole upload. The server may still be reading, so let the rest go out: the stream
      // closes itself after that, and the half-closed deadline still applies.
      if (client.readableEnded && upstream?.readableEnded && !upstream.destroyed) return;
      finish();
    });
    client.on("error", () => {});
    let stage = 0,
      bytes = Buffer.alloc(0),
      busy = false;
    // Release abandoned handshakes. After a complete CONNECT, FIN may mean a
    // valid request body has ended while its upstream is still being opened.
    client.once("end", () => {
      if (upstream) deadline(halfClosedMs, finish);
      else if (!busy) client.destroy();
    });
    deadline(CONNECT_TIMEOUT_MS);
    const reject = (code = 1) => {
      client.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
    };
    const data = (chunk: Buffer) => {
      if (busy) return;
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 65536) {
        client.destroy();
        return;
      }
      if (stage === 0) {
        if (bytes.length < 2) return;
        const count = bytes[1]!;
        if (bytes[0] !== 5 || !count) {
          client.destroy();
          return;
        }
        if (bytes.length < 2 + count) return;
        if (!bytes.subarray(2, 2 + count).includes(0)) {
          client.end(Buffer.from([5, 255]));
          return;
        }
        bytes = bytes.subarray(2 + count);
        stage = 1;
        client.write(Buffer.from([5, 0]));
      }
      if (bytes.length < 4) return;
      if (bytes[0] !== 5 || bytes[2] !== 0 || bytes[1] !== 1) {
        reject(7);
        return;
      }
      const kind = bytes[3];
      let size: number, host: string;
      if (kind === 1) size = 4;
      else if (kind === 4) size = 16;
      else if (kind === 3) {
        if (bytes.length < 5) return;
        size = bytes[4]!;
        if (!size) {
          reject(8);
          return;
        }
      } else {
        reject(8);
        return;
      }
      const offset = kind === 3 ? 5 : 4;
      if (bytes.length < offset + size + 2) return;
      try {
        host =
          kind === 3
            ? new TextDecoder("utf-8", { fatal: true }).decode(
                bytes.subarray(offset, offset + size)
              )
            : ipaddr.fromByteArray([...bytes.subarray(offset, offset + size)]).toString();
      } catch {
        reject(8);
        return;
      }
      const port = bytes.readUInt16BE(offset + size);
      if (!port || /[\s\x00-\x1f\x7f/@?#%\\]/.test(host)) {
        reject(8);
        return;
      }
      const pending = bytes.subarray(offset + size + 2);
      const details = { connectionId, address: host, port };
      client.on("error", (error) => diagnostic?.({ event: "proxy_socket_error", ...details,
        side: "client", code: networkErrorCode(error) }));
      busy = true;
      client.pause();
      client.off("data", data);
      const connect = () => {
        active.add(client);
        deadline(CONNECT_TIMEOUT_MS);
        void Promise.resolve()
          .then(() => {
            life.signal.throwIfAborted();
            return open(host, port, life.signal);
          })
          .then(
            (socket) => {
              upstream = socket;
              if (client.destroyed) {
                socket.destroy();
                return;
              }
              socket.on("error", (error) => {
                diagnostic?.({ event: "proxy_socket_error", ...details, side: "upstream", code: networkErrorCode(error) });
                client.destroy();
              });
              socket.once("close", finish);
              if (socket.destroyed) {
                reject(1);
                return;
              }
              // The client may have closed while this was opening.
              if (client.readableEnded) deadline(halfClosedMs, finish);
              else clearTimeout(timer);
              client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
              if (pending.length) socket.write(pending);
              const used = () => {
                if (tunnels.has(client)) tunnels.set(client, performance.now());
              };
              tunnels.set(client, performance.now());
              client.on("data", used);
              socket.on("data", used);
              client.pipe(socket).pipe(client);
              client.resume();
            },
            (error) => {
              diagnostic?.({ event: "proxy_dial_failed", ...details, code: networkErrorCode(error) });
              if (!client.destroyed) reject(1);
            }
          );
      };
      if (active.size < capacity()) {
        connect();
        return;
      }
      waiting.set(client, connect);
      madeRoom();
      if (!waiting.has(client)) return;
      // A brief burst can clear without resetting a browser or inference connection.
      // Only complete CONNECT requests wait, and nothing is dialed until a slot opens.
      heldBackAt = performance.now();
      deadline(waitMs, () => {
        waiting.delete(client);
        atCapacity();
        deadline(waitMs);
        reject();
      });
    };
    client.on("data", data);
  });
  return {
    listen: (port = 18791) =>
      new Promise<number>((resolve, reject) => {
        const events = server as unknown as import("node:events").EventEmitter;
        events.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          events.off("error", reject);
          resolve((server.address() as import("node:net").AddressInfo).port);
        });
      }),
    /** Whether a connection had to wait or was refused since `time` because every slot was taken. */
    heldBackSince: (time: number) => heldBackAt >= time,
    discardWaiting: () => {
      for (const client of waiting.keys()) client.destroy();
      waiting.clear();
    },
    close: () => {
      closing = true;
      for (const finish of clients.values()) finish();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
    server,
  };
}
