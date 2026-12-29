import { expect, test } from "bun:test";
import type { DurableSendRecord } from "@openteam/product-core/durable-delivery";
import { channelSendSnapshot } from "../src/renderer/lib/channel-send-snapshot";

test("only changes to this chat's sends invalidate its snapshot", () => {
  const a = { target: { channelId: "a" }, nonce: "one" } as DurableSendRecord;
  const b = { target: { channelId: "b" }, nonce: "two" } as DurableSendRecord;
  let records: DurableSendRecord[] = [];
  const read = channelSendSnapshot(() => records, "a");
  const empty = read();
  records = [b];
  expect(read()).toBe(empty);
  records = [a, b];
  const pending = read();
  expect(pending).toEqual([a]);
  records = [{ ...b, phase: "failed" }, a];
  expect(read()).toBe(pending);
  records = [{ ...a, phase: "dispatching" }];
  expect(read()).not.toBe(pending);
  expect(read()[0]?.phase).toBe("dispatching");
  records = [];
  expect(read()).toEqual([]);
});
