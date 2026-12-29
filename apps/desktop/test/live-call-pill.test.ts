import { describe, expect, test } from "bun:test";
import {
  clampPillSpot,
  defaultPillSpot,
  parseLiveCallPillState,
  parsePillSpot,
  PILL,
  restorePillSpot,
} from "../src/main/live-call-pill-model";

const laptop = { x: 0, y: 25, width: 1512, height: 920 };
const external = { x: 1512, y: 0, width: 2560, height: 1415 };
/** A screen as Electron describes it: all of it, and the part the menu bar and Dock leave. */
const display = (workArea: typeof laptop) => ({ bounds: { ...workArea, y: 0, height: workArea.y + workArea.height + 37 }, workArea });

describe("the call's floating pill", () => {
  test("a call is shown only while there is one, with nothing the pill doesn't draw", () => {
    const call = { status: "live", botName: "Juniper", color: "#E8642C", icon: "chip", startedAt: 1_000, muted: true, working: 2, landed: false };
    expect(parseLiveCallPillState({ ...call, transcript: ["private"], error: null })).toEqual(call);
    for (const status of ["idle", "error", undefined]) expect(parseLiveCallPillState({ ...call, status })).toBeNull();
    for (const nothing of [null, "live", 3]) expect(parseLiveCallPillState(nothing)).toBeNull();
  });

  test("what the main window reports is cut down to what is safe to draw", () => {
    const state = parseLiveCallPillState({
      status: "connecting",
      botName: "x".repeat(500),
      color: "url(javascript:1)",
      icon: 7,
      avatarDataUrl: "https://example.com/a.png",
      startedAt: Number.NaN,
      muted: "yes",
      working: 1e9,
      landed: 1,
    });
    expect(state).toEqual({ status: "connecting", botName: "x".repeat(80), color: "", icon: "", startedAt: null, muted: false, working: 99, landed: false });
    expect(parseLiveCallPillState({ status: "live", avatarDataUrl: "data:image/png;base64,AA" })?.avatarDataUrl).toBe("data:image/png;base64,AA");
    expect(parseLiveCallPillState({ status: "live", avatarDataUrl: `data:image/png;base64,${"A".repeat(500_000)}` })?.avatarDataUrl).toBeUndefined();
    expect(parseLiveCallPillState({ status: "live" })?.botName).toBe("Call");
  });

  test("it starts centred under the top of the screen", () => {
    const spot = defaultPillSpot(laptop);
    expect(spot.x + PILL.width / 2).toBe(laptop.x + laptop.width / 2);
    expect(spot.y).toBeGreaterThan(laptop.y);
    expect(spot.y).toBeLessThan(laptop.y + 20);
  });

  test("it can't be dragged off a screen", () => {
    expect(clampPillSpot({ x: -400, y: -400 }, laptop)).toEqual({ x: 12, y: 37 });
    expect(clampPillSpot({ x: 9000, y: 9000 }, laptop)).toEqual({ x: 1512 - PILL.width - 12, y: 25 + 920 - PILL.height - 12 });
    expect(clampPillSpot({ x: 300.4, y: 200.6 }, laptop)).toEqual({ x: 300, y: 201 });
    // A screen smaller than the pill still gets a place on it.
    expect(clampPillSpot({ x: 50, y: 50 }, { x: 0, y: 0, width: 100, height: 30 })).toEqual({ x: 12, y: 12 });
  });

  test("it comes back where it was left, while a screen still holds that place", () => {
    const left = { x: 1512 + 900, y: 600 };
    expect(restorePillSpot(left, [display(laptop), display(external)], laptop)).toEqual(left);
    // The second display is unplugged: back to the top of the screen OpenTeam is on.
    expect(restorePillSpot(left, [display(laptop)], laptop)).toEqual(defaultPillSpot(laptop));
    // Left at the bottom of a screen whose Dock has since grown over it: moved back up, not sent to the top.
    const shorter = { bounds: display(laptop).bounds, workArea: { ...laptop, height: 860 } };
    expect(restorePillSpot({ x: 1300, y: 890 }, [shorter], laptop)).toEqual({ x: 1512 - PILL.width - 12, y: 25 + 860 - PILL.height - 12 });
    expect(restorePillSpot(null, [display(laptop), display(external)], external)).toEqual(defaultPillSpot(external));
  });

  test("a damaged saved place is ignored", () => {
    expect(parsePillSpot({ x: 10.4, y: 20 })).toEqual({ x: 10, y: 20 });
    for (const damaged of [null, [], { x: "10", y: 20 }, { x: Number.POSITIVE_INFINITY, y: 0 }, { x: 1 }]) expect(parsePillSpot(damaged)).toBeNull();
  });
});
