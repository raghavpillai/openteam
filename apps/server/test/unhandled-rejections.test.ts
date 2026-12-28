import { afterEach, expect, test } from "bun:test";
import { connect } from "node:net";
import { join } from "node:path";
import { isClientDisconnect } from "../src/unhandled-rejections";

const children: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

const start = async (handled: boolean) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "unhandled-rejection-server.ts")], {
    env: { ...process.env, HANDLE_REJECTIONS: handled ? "1" : "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let output = "";
  while (!/port \d+/.test(output)) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The fixture server did not start");
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { child, port: Number(output.match(/port (\d+)/)![1]) };
};

/** Opens a request with a body it never finishes sending, then hangs up. */
const disconnectMidRequest = (port: number) =>
  new Promise<void>((done) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("POST /api/dropped HTTP/1.1\r\nHost: test\r\nContent-Length: 100000\r\n\r\npartial");
      setTimeout(() => { socket.destroy(); done(); }, 100);
    });
    socket.on("error", () => undefined);
  });

const exitWithin = (child: ReturnType<typeof Bun.spawn>, ms: number) =>
  Promise.race([child.exited, Bun.sleep(ms).then(() => "running" as const)]);

test("a client that disconnects mid-request does not stop the server", async () => {
  const { child, port } = await start(true);
  await disconnectMidRequest(port);
  expect(await exitWithin(child, 1_500)).toBe("running");
  expect(await (await fetch(`http://127.0.0.1:${port}/api/health`)).text()).toBe("served");
  child.kill();
  const log = await new Response(child.stderr as ReadableStream<Uint8Array>).text();
  expect(log).toContain("A client disconnected");
  expect(log).toContain("POST /api/dropped");
}, 20_000);

test("without the handler the same disconnect stops the process", async () => {
  const { child, port } = await start(false);
  await disconnectMidRequest(port);
  expect(await exitWithin(child, 5_000)).toBe(1);
}, 20_000);

test("any other unhandled rejection still stops the server", async () => {
  const { child, port } = await start(true);
  await fetch(`http://127.0.0.1:${port}/api/health?fault=bug`).catch(() => undefined);
  expect(await exitWithin(child, 5_000)).toBe(1);
  const log = await new Response(child.stderr as ReadableStream<Uint8Array>).text();
  expect(log).toContain("Unhandled rejection; stopping the server.");
  expect(log).toContain("a real fault");
}, 20_000);

test("only Bun's client-disconnect reason counts as a disconnect", () => {
  expect(isClientDisconnect(new DOMException("The connection was closed.", "AbortError"))).toBeTrue();
  expect(isClientDisconnect(new DOMException("The operation was aborted.", "AbortError"))).toBeFalse();
  expect(isClientDisconnect(new Error("The connection was closed."))).toBeFalse();
  expect(isClientDisconnect(undefined)).toBeFalse();
});
