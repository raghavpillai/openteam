import { describe, expect, test } from "bun:test";
import {
  SEND_PROGRESS_DELAY_MS,
  sendProgressOwner,
  sendProgressRevealDelay,
} from "../src/renderer/lib/send-progress";

const record = (
  nonce: string,
  createdAtMs: number,
  phase: "prepared" | "queued" | "dispatching" | "accepted-awaiting-echo" | "failed",
  sendStartedAtMs?: number
) => ({ nonce, createdAtMs, phase, ...(sendStartedAtMs === undefined ? {} : { sendStartedAtMs }) });

describe("desktop sending indicator", () => {
  test("follows the newest running send from the oldest send start", () => {
    expect(
      sendProgressOwner([
        record("uploading", 10, "prepared", 100),
        record("retrying", 20, "queued", 150),
        record("behind-earlier-send", 30, "queued"),
      ])
    ).toEqual({ nonce: "retrying", sinceMs: 100 });
  });

  test("ignores finished, failed and not-yet-started sends", () => {
    expect(
      sendProgressOwner([
        record("accepted", 10, "accepted-awaiting-echo", 100),
        record("failed", 20, "failed", 100),
        record("offline", 30, "queued"),
      ])
    ).toBeNull();
  });

  test("appears two seconds after the send began, wherever the view mounts", () => {
    expect(sendProgressRevealDelay(1_000, 1_000)).toBe(SEND_PROGRESS_DELAY_MS);
    expect(sendProgressRevealDelay(1_000, 2_500)).toBe(500);
    expect(sendProgressRevealDelay(1_000, 60_000)).toBe(0);
  });
});
