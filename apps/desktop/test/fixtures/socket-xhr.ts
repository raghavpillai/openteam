import { connect, type Socket } from "node:net";

// Just enough of XMLHttpRequest for the uploader, over a real socket. Each request is written
// to its own socket by hand, so a body really leaves in pieces and an abort really cuts it short.

const KIB = 1024;

/** Every socket a fixture opens, so it can close whatever a test left behind. */
export const sockets = new Set<Socket>();

export class SocketXHR {
  /** Told of every request as it is sent; a fixture may watch what the uploader asks for. */
  static onSend: ((method: string, url: URL) => void) | null = null;
  upload: { onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = "";
  private method = "GET";
  private url = new URL("http://127.0.0.1");
  private headers: Record<string, string> = {};
  private socket?: Socket;
  private ended = false;
  open(method: string, url: string) { this.method = method; this.url = new URL(url); }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() {
    if (this.ended) return;
    this.ended = true;
    this.socket?.destroy();
    this.onabort?.();
  }
  private fail() {
    if (this.ended) return;
    this.ended = true;
    this.socket?.destroy();
    this.onerror?.();
  }
  send(body: Blob | null) {
    SocketXHR.onSend?.(this.method, this.url);
    void (async () => {
      const bytes = body ? Buffer.from(await body.arrayBuffer()) : Buffer.alloc(0);
      if (this.ended) return;
      const socket = connect(Number(this.url.port), this.url.hostname);
      this.socket = socket;
      sockets.add(socket);
      let received = Buffer.alloc(0);
      const finish = () => {
        if (this.ended) return;
        const end = received.indexOf("\r\n\r\n");
        if (end < 0) return this.fail();
        const head = received.subarray(0, end).toString("latin1");
        const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? Number.NaN);
        const payload = received.subarray(end + 4);
        if (Number.isFinite(length) && payload.length < length) return this.fail();
        this.ended = true;
        this.status = Number(head.split(" ")[1]);
        this.responseText = (Number.isFinite(length) ? payload.subarray(0, length) : payload).toString("utf8");
        socket.destroy();
        this.onload?.();
      };
      socket.on("data", (data: Buffer) => {
        received = Buffer.concat([received, data]);
        const end = received.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/\r\ncontent-length: *(\d+)/i.exec(received.subarray(0, end).toString("latin1"))?.[1] ?? Number.NaN);
        if (Number.isFinite(length) && received.length - end - 4 >= length) finish();
      });
      socket.on("error", () => this.fail());
      socket.on("close", () => { sockets.delete(socket); finish(); });
      await new Promise<void>((resolve) => socket.once("connect", resolve).once("error", resolve));
      if (this.ended) return;
      const head = [
        `${this.method} ${this.url.pathname}${this.url.search} HTTP/1.1`,
        `host: ${this.url.host}`,
        "connection: close",
        `content-length: ${bytes.length}`,
        ...Object.entries(this.headers).map(([name, value]) => `${name}: ${value}`),
      ].join("\r\n");
      socket.write(`${head}\r\n\r\n`);
      for (let at = 0; at < bytes.length && !this.ended; at += 16 * KIB) {
        const piece = bytes.subarray(at, at + 16 * KIB);
        await new Promise<void>((resolve) => socket.write(piece, () => resolve()));
        if (this.ended) return;
        this.upload.onprogress?.({ loaded: Math.min(bytes.length, at + piece.length), total: bytes.length, lengthComputable: true });
      }
    })();
  }
}
