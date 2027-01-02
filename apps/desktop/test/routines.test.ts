import { expect, test } from "bun:test";
import {
  describeRoutineNextRun,
  describeRoutineTriggers,
  iMessageTriggerFields,
  routineEditPrompt,
  routineSetupPrompt,
  type RoutineView,
} from "../src/renderer/lib/routines";

const email = {
  type: "email",
  mailboxId: "173f15c2-831c-4a6e-8bf0-17637ccedd5b",
  inbox: "agent@example.org",
};
const routineWith = (trigger: unknown, schedules: string[] = []): RoutineView =>
  ({
    id: "routine",
    revision: 1,
    name: "Vendor replies",
    folder: "vendor-replies",
    prompt: "Summarize vendor replies.",
    enabled: true,
    schedule: schedules[0] ?? "Event: email",
    scheduleKind: schedules.length ? "cron" : "event",
    schedules,
    trigger,
    triggerPresentation: null,
  }) as RoutineView;

test("create and edit open editable chat prompts", () => {
  expect(routineSetupPrompt).toBe("What's a routine and how do I set one up?");
  expect(routineEditPrompt(routineWith(email)))
    .toBe('Change the routine "Vendor replies" (folder vendor-replies) so it ');
});

test("the saved routine view describes email, schedule, and webhook listeners", () => {
  expect(describeRoutineTriggers(routineWith(email))).toBe("Email to agent@example.org");
  const schedule = "0 9 * * 1-5";
  const mixed = routineWith(
    { type: "group", listeners: [email, { type: "cron", schedule }, { type: "webhook" }] },
    [schedule],
  );
  expect(describeRoutineTriggers(mixed)).toBe("On weekdays at 9:00 AM · Email to agent@example.org · On a webhook");
});

test("the routine list describes fixed hourly ranges and lists without reinterpreting other cron fields", () => {
  const describe = (schedule: string) =>
    describeRoutineTriggers(routineWith({ type: "cron", schedule }, [schedule]));
  expect(describe("6 8-19 * * *")).toBe("Every hour, 8:06 AM–7:06 PM");
  expect(describe("0 9,12 * * *")).toBe("At 9:00 AM, 12:00 PM");
  expect(describe("0 10,11,13,14 * * 1-5")).toBe("At 10:00 AM, 11:00 AM, 1:00 PM, 2:00 PM on weekdays");
  expect(describe("0 9,12 15 * *")).toBe("Cron 0 9,12 15 * *");
});

test("next run distinguishes known times, paused routines and event listeners", () => {
  const routine = { ...routineWith(email), nextRunAt: null };
  expect(describeRoutineNextRun(routine)).toBe("Waiting for an event");
  expect(describeRoutineNextRun({ ...routine, enabled: false })).toBe("Paused");
  expect(describeRoutineNextRun({ ...routine, validationError: "Invalid definition" })).toBe("Unavailable");
  expect(describeRoutineNextRun({
    ...routine, nextRunAt: "2026-12-09T14:00:00.000Z", timezone: "America/New_York",
  }, "en-US")).toContain("9:00 AM EST");
});

test("incoming iMessage separates the compact list label from exact filter values", () => {
  const trigger = {
    type: "imessage" as const, machineId: "mac", from: ["+15555550101"], chatGuid: "chat", contains: "lunch",
  };
  const routine = { ...routineWith(trigger), nextRunAt: null };
  expect(describeRoutineTriggers(routine)).toBe("Incoming iMessage");
  expect(describeRoutineNextRun(routine)).toBe("Waiting for an iMessage");
  expect(iMessageTriggerFields(trigger)).toEqual([
    { label: "From", value: "+15555550101" },
    { label: "Contains", value: "lunch" },
  ]);
  const mixed = { ...routine, trigger: { type: "group", listeners: [trigger, { type: "webhook" }] } };
  expect(describeRoutineTriggers(mixed)).toBe("Incoming iMessage · On a webhook");
  expect(describeRoutineNextRun(mixed)).toBe("Waiting for an event");
});
