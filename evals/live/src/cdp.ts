/** Minimal Chrome DevTools Protocol client over one browser-level WebSocket, using flattened sessions. */

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
export type CdpEvent = { method: string; params: Record<string, any>; sessionId?: string };

export class Cdp {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(event: CdpEvent) => void>();

  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", (message) => {
      const data = JSON.parse(String(message.data));
      if (typeof data.id === "number") {
        const waiter = this.pending.get(data.id);
        if (!waiter) return;
        this.pending.delete(data.id);
        if (data.error) waiter.reject(new Error(`${data.error.message} (${data.error.code})`));
        else waiter.resolve(data.result);
        return;
      }
      for (const listener of this.listeners) listener(data as CdpEvent);
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }

  static async connect(port: number, timeoutMs = 30_000): Promise<Cdp> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        const socket = new WebSocket(version.webSocketDebuggerUrl);
        await new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve(), { once: true });
          socket.addEventListener("error", () => reject(new Error("CDP connect failed")), {
            once: true,
          });
        });
        return new Cdp(socket);
      } catch (error) {
        lastError = error;
        await Bun.sleep(500);
      }
    }
    throw new Error(`DevTools endpoint on port ${port} never came up: ${String(lastError)}`);
  }

  send<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<T> {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise<T>((resolve, reject) =>
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
    );
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async evaluate<T = unknown>(sessionId: string, expression: string): Promise<T> {
    const result = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (result.exceptionDetails) {
      throw new Error(
        `evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`
      );
    }
    return result.result?.value as T;
  }

  close() {
    this.socket.close();
  }
}
