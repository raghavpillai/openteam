import { expect, test } from "bun:test";
import { matchesAutomationEvent, parseAutomationEvent } from "../src/automation-events";
import { activeRoutineTrigger, parseStoredTrigger } from "../src/automation-trigger";
import { normalizeMainToolArguments } from "@openteam/contracts/reference-main-parsers";

const webhook = { type: "webhook" };
const cron = { type: "cron", schedule: "0 9 * * 1-5" };

test.each([
  "github",
  "slack",
  "linear",
  "sentry",
  "pagerduty",
  "microsoftTeams",
  "origin",
  "email",
])("new routines reject retired trigger %s while saved supported listeners still work", (type) => {
  const retired = { type };
  const mixed = { type: "group", listeners: [retired, cron, webhook] };
  expect(() => parseStoredTrigger(mixed)).toThrow("Use a schedule, webhook, iMessage, or connected mailbox");
  expect(() =>
    normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger: mixed })
  ).toThrow();
  expect(parseStoredTrigger(mixed, true)).toEqual(mixed);
  expect(activeRoutineTrigger(mixed)).toEqual({ type: "group", listeners: [cron, webhook] });
  expect(activeRoutineTrigger(retired)).toBeNull();
});

test("a union of schedules and webhooks supports both authored group shapes", () => {
  const listeners = [cron, webhook];
  const trigger = { type: "group", listeners };
  expect(parseStoredTrigger(listeners)).toEqual(trigger);
  expect(parseStoredTrigger(trigger)).toEqual(trigger);
  expect(() =>
    parseStoredTrigger({ type: "group", listeners: [{ type: "group", listeners }] })
  ).toThrow("may not contain another group");
  expect(() => parseStoredTrigger({ type: "group", listeners: [] })).toThrow(
    "at least one listener"
  );
  const event = parseAutomationEvent({
    source: "webhook",
    id: "fixture",
    kind: "alert",
    text: "Incoming",
  });
  expect(matchesAutomationEvent(trigger, event)).toBe(true);
  expect(matchesAutomationEvent(cron, event)).toBe(false);
  expect(matchesAutomationEvent(trigger, { ...event, source: "email" })).toBe(false);
});

test("a webhook body filter survives the UpdateRoutine parser and the stored trigger", () => {
  const filtered = { type: "webhook", where: { path: ["build", "status"], equals: "failed" } };
  for (const trigger of [filtered, { type: "group", listeners: [cron, filtered] }]) {
    const { trigger: parsed } = normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger });
    expect(parsed).toEqual(trigger);
    expect(parseStoredTrigger(parsed)).toEqual(trigger);
  }
  for (const where of [{ path: [], equals: "failed" }, { path: ["status"], equals: { nested: true } }, { path: ["status"] }]) {
    expect(() => normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger: { type: "webhook", where } })).toThrow();
    expect(() => parseStoredTrigger({ type: "webhook", where })).toThrow("scalar value");
  }
});

test("Gmail stands alone and the agent inbox can share a schedule", () => {
  const mailbox = { mailboxId: "11111111-2222-4333-8444-555555555555", inbox: "mail@example.com" };
  const gmail = { type: "gmail", ...mailbox, subjectContains: "Report" };
  const agent = { type: "agent-email", ...mailbox, to: "mail+reports@example.com", requireAuthPass: false };
  const grouped = { type: "group", listeners: [cron, agent] };
  expect(parseStoredTrigger(gmail)).toEqual(gmail);
  expect(() => parseStoredTrigger([cron, gmail])).toThrow("only trigger");
  expect(normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger: gmail })).toMatchObject({ trigger: gmail });
  expect(normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger: grouped })).toMatchObject({ trigger: grouped });
  expect(() => normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger: [cron, gmail] })).toThrow();
  expect(parseStoredTrigger({ ...agent, from: ["*@example.com"] })).toMatchObject({ from: ["@example.com"] });
  const email = parseAutomationEvent({
    source: "email", mailProvider: "email", id: "fixture", kind: "received", text: "Report",
    mailboxId: mailbox.mailboxId, channel: mailbox.inbox, subject: "new report",
    occurredAt: "2026-12-10T09:00:00Z", recipients: [agent.to], authenticatedUser: false,
  });
  expect(matchesAutomationEvent(agent, email)).toBe(true);
  expect(matchesAutomationEvent({ ...agent, requireAuthPass: true }, email)).toBe(false);
  expect(matchesAutomationEvent(gmail, email)).toBe(false);
  expect(matchesAutomationEvent(gmail, { ...email, mailProvider: "gmail" })).toBe(true);
});

test("iMessage filters survive authoring, combine with schedules and fail closed", () => {
  const filter = { type: "imessage", machineId: "mac", chatGuid: "group", from: ["A@b.com"], contains: "Lunch" };
  const incoming = parseAutomationEvent({
    source: "imessage", machineId: "mac", channel: "group", actor: "a@b.com", id: "guid",
    kind: "received", bySelf: false, text: "LUNCH?", occurredAt: new Date().toISOString(),
  });
  for (const trigger of [filter, { type: "group", listeners: [cron, filter] }]) {
    const { trigger: parsed } = normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger });
    expect(activeRoutineTrigger(parseStoredTrigger(parsed))).toEqual(trigger);
    expect(matchesAutomationEvent(trigger, incoming)).toBe(true);
    for (const mismatch of [{ machineId: "other" }, { channel: "other" }, { actor: "other" },
      { text: "hello" }, { bySelf: true }, { kind: "reaction" }])
      expect(matchesAutomationEvent(trigger, { ...incoming, ...mismatch })).toBe(false);
  }
  for (const invalid of [{ machineId: "" }, { contains: " " }, { from: [] }, { sender: "typo" }]) {
    const trigger = { ...filter, ...invalid };
    expect(() => parseStoredTrigger(trigger)).toThrow();
    expect(() => normalizeMainToolArguments("UpdateRoutine", { action: "create", trigger })).toThrow();
  }
});
