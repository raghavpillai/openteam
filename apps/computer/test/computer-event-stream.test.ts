import { describe, expect, test } from "bun:test";
import type { ComputerEvent } from "@openteam/contracts";
import { ComputerEventQueue } from "../src/computer-event-queue";
import { computerEventStream } from "../src/computer-event-stream";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("computer event stream", () => {
  test("coalesces adjacent token fragments and flushes before a boundary", async () => {
    const queue = new ComputerEventQueue();
    queue.push({ type: "agent.delta", turnId: "run", itemId: "item", delta: "butter" });
    queue.push({ type: "agent.delta", turnId: "run", itemId: "item", delta: "y" });
    queue.push({ type: "item.completed", turnId: "run", item: { id: "item" } });
    queue.end();

    const events: ComputerEvent[] = [];
    for await (const event of queue) events.push(event);
    expect(events).toEqual([
      { type: "agent.delta", turnId: "run", itemId: "item", delta: "buttery" },
      { type: "item.completed", turnId: "run", item: { id: "item" } },
    ]);
  });

  test("the NDJSON stream pulls only one event ahead of a stalled peer", async () => {
    let nextCalls = 0;
    const events: AsyncIterable<ComputerEvent> = {
      [Symbol.asyncIterator]() {
        return { next: async () => ({ value: { type: "turn.started", turnId: String(++nextCalls) }, done: false }) as IteratorResult<ComputerEvent> };
      },
    };
    const stream = computerEventStream(events);

    await tick();
    expect(nextCalls).toBe(1);
    await tick();
    expect(nextCalls).toBe(1);
    await stream.cancel();
  });

  test("serializes events in order and reports iterator failures", async () => {
    async function* ordered() {
      yield { type: "turn.started", turnId: "run" } as const;
      yield { type: "turn.completed", turnId: "run", status: "completed" } as const;
    }
    const reader = computerEventStream(ordered()).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"turn.started"');
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"turn.completed"');
    expect((await reader.read()).done).toBe(true);

    async function* failed(): AsyncGenerator<ComputerEvent> {
      throw new Error("stream exploded");
    }
    const failedReader = computerEventStream(failed()).getReader();
    const errorChunk = new TextDecoder().decode((await failedReader.read()).value);
    expect(errorChunk).toContain('"type":"runtime.error"');
    expect(errorChunk).toContain("stream exploded");
    expect((await failedReader.read()).done).toBe(true);
  });

  test("quiet foreground tasks keep their HTTP event stream alive", async () => {
    // Bun checks idle sockets on a 4 s sweep. An idleTimeout of 1 s closes the socket at the next
    // sweep whatever was written, so use 5 s (two sweeps, which a write postpones) and stay quiet
    // longer than the 8 s an unwritten stream can last.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 5,
      fetch() {
        return new Response(
          computerEventStream(
            (async function* () {
              yield { type: "turn.started", turnId: "quiet-routine" } as any;
              await Bun.sleep(8500);
              yield { type: "turn.completed", turnId: "quiet-routine", status: "completed" } as any;
            })(),
            undefined,
            { heartbeatMs: 100 }
          ),
          { headers: { "content-type": "application/x-ndjson" } }
        );
      },
    });
    try {
      const response = await fetch(server.url);
      const body = await response.text();
      expect(body).toContain("\n\n");
      const events = body.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      expect(events.map((event) => event.type)).toEqual(["turn.started", "turn.completed"]);
    } finally {
      server.stop(true);
    }
  }, 20_000);

  test("disconnect cancels the owning runtime before returning its iterator", async () => {
    const order: string[] = [];
    const iterator = {
      async next() {
        return { done: false as const, value: { type: "turn.started", turnId: "cancel" } as any };
      },
      async return() {
        order.push("iterator");
        return { done: true as const, value: undefined };
      },
    };
    const stream = computerEventStream({ [Symbol.asyncIterator]: () => iterator }, undefined, { onCancel: async () => void order.push("runtime") });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(order).toEqual(["runtime", "iterator"]);
  });
});
