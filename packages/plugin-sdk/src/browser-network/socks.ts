import { createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import ipaddr from "ipaddr.js";
import { networkErrorCode, type NetworkDiagnosticSink } from "./diagnostics";

/** Loopback-only SOCKS5 CONNECT gateway. It never chooses or falls back to a route. */
/**
 * Connections without traffic for this long may be closed to admit a new one when the proxy is
 * full. Two minutes spares a model call still thinking before its first byte and most interactive
 * sessions, while a browser's spare keep-alive sockets idle for up to five.
 */
export const PROXY_IDLE_EVICT_MS = 120_000;

export function createBrowserProxy(
  open: (host: string, port: number, signal: AbortSignal) => Promise<Duplex>,
  limit = 80,
  diagnostic?: NetworkDiagnosticSink,
  idleEvictMs = PROXY_IDLE_EVICT_MS
) {
  const clients = new Set<Socket>();
  // Open tunnels and when data last crossed them, oldest first is found by a scan when full.
  const tunnels = new Map<Socket, number>();
  // Browsers keep idle keep-alive sockets for minutes, and every connection on the computer shares
  // this proxy. When it is full, close the tunnel idle the longest (they reconnect when next needed)
  // rather than refuse a new connection that may be a model call.
  const evictIdle = (now: number): boolean => {
    let oldest: [Socket, number] | undefined;
    for (const entry of tunnels) if (!oldest || entry[1] < oldest[1]) oldest = entry;
    if (!oldest || now - oldest[1] < idleEvictMs) return false;
    tunnels.delete(oldest[0]);
    clients.delete(oldest[0]);
    oldest[0].destroy();
    return true;
  };
  let sequence = 0;
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const connectionId = ++sequence;
    client.setNoDelay(true);
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, upstream: Duplex | undefined;
    // Release capacity before admission: a rejected connection must not stay in the
    // set, because this set is the only capacity measure and, under computer-wide
    // routing, every container connection fails once it is exhausted.
    client.once("close", () => {
      clearTimeout(timer);
      life.abort();
      clients.delete(client);
      tunnels.delete(client);
      upstream?.destroy();
    });
    client.on("error", () => {});
    clients.add(client);
    if (clients.size > limit) {
      if (evictIdle(Date.now())) {
        diagnostic?.({ event: "proxy_idle_closed", connectionId, activeConnections: clients.size - 1, limit });
      } else {
        diagnostic?.({ event: "proxy_capacity", connectionId, activeConnections: clients.size - 1, limit });
        client.destroy();
        return;
      }
    }
    let stage = 0,
      bytes = Buffer.alloc(0),
      busy = false;
    // Release abandoned handshakes. After a complete CONNECT, FIN may mean a
    // valid request body has ended while its upstream is still being opened.
    client.once("end", () => {
      if (!upstream && !busy) client.destroy();
    });
    timer = setTimeout(() => client.destroy(), 30_000);
    timer.unref();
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
            socket.once("close", () => client.destroy());
            if (socket.destroyed) {
              reject(1);
              return;
            }
            clearTimeout(timer);
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            if (pending.length) socket.write(pending);
            const active = () => {
              if (tunnels.has(client)) tunnels.set(client, Date.now());
            };
            tunnels.set(client, Date.now());
            client.on("data", active);
            socket.on("data", active);
            client.pipe(socket).pipe(client);
            client.resume();
          },
          (error) => {
            diagnostic?.({ event: "proxy_dial_failed", ...details, code: networkErrorCode(error) });
            if (!client.destroyed) reject(1);
          }
        );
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
    close: () => {
      for (const client of clients) client.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
    server,
  };
}
