// The memory block in an ongoing conversation's pinned user info follows memory: a
// correction, a forget and a new fact each replace it while the rest stays as first pinned.
import { expect, test } from "bun:test";
import { pinUserInfo } from "../src/runtime/user-info-snapshot";

type Entry = { type: string; customType: string; data: unknown };
const log = (entries: Entry[] = []) => ({
  getEntries: () => entries,
  appendCustomEntry(customType: string, data: unknown) {
    entries.push({ type: "custom", customType, data: structuredClone(data) });
  },
});
const base = "<user_info>\nToday's date: Tuesday Dec 29, 2026\n</user_info>";
const withMemory = (...facts: string[]) =>
  facts.length ? `${base}\n\n<memory_context>\n${facts.map((fact) => `- ${fact}`).join("\n")}\n</memory_context>` : base;

test("one ongoing conversation: a correction, a restart, a forget and a new fact each show only current memory", () => {
  const entries: Entry[] = [];
  let session = log(entries);
  const turn = (content: string) => {
    const pinned = pinUserInfo(session, 0, content, null);
    pinned.acknowledge?.();
    return pinned;
  };
  const first = turn(withMemory("The owner's favourite tea is Assam.", "Lead with decisions."));
  expect(first.content).toContain("Assam");
  // The owner corrects the fact mid-conversation.
  const corrected = turn(withMemory("The owner's favourite tea is Darjeeling.", "Lead with decisions."));
  expect(corrected.content).toContain("Darjeeling");
  expect(corrected.content).not.toContain("Assam");
  expect(corrected.content).toContain("Lead with decisions.");
  expect(String(corrected.update ?? "")).not.toContain("Assam");
  // Nothing the session persists keeps the retired value for a later turn to find.
  expect(JSON.stringify(entries)).not.toContain("Assam");
  // The runtime restarts: a new session object over the same persisted entries.
  session = log(structuredClone(entries));
  const restarted = turn(withMemory("The owner's favourite tea is Darjeeling.", "Lead with decisions."));
  expect(restarted.content).toContain("Darjeeling");
  expect(restarted.content).not.toContain("Assam");
  // The date and the rest stay as first pinned (the cached prefix), only memory moved.
  expect(restarted.content).toContain("Today's date: Tuesday Dec 29, 2026");
  // The owner has the bot forget the tea fact, then the rule: the block shrinks, then goes.
  const forgot = turn(withMemory("Lead with decisions."));
  expect(forgot.content).not.toContain("Darjeeling");
  expect(forgot.content).toContain("Lead with decisions.");
  const empty = turn(withMemory());
  expect(empty.content).not.toContain("memory_context");
  expect(empty.content).not.toContain("Lead with decisions.");
  expect(empty.content).not.toContain("Darjeeling");
  // A fact saved later appears again.
  const later = turn(withMemory("The owner now drinks coffee."));
  expect(later.content).toContain("The owner now drinks coffee.");
  expect(later.content).not.toContain("Darjeeling");
  expect(JSON.stringify(session.getEntries())).not.toMatch(/Assam|Darjeeling|coffee/);
});

test("two conversations of one bot keep their own pinned prefix but both follow memory", () => {
  const dm = log(), room = log();
  pinUserInfo(dm, 0, withMemory("The owner's badge is cedar."), null);
  pinUserInfo(room, 0, withMemory("Use a dateline."), null);
  const dmNext = pinUserInfo(dm, 0, withMemory("The owner's badge is maple."), null);
  const roomNext = pinUserInfo(room, 0, withMemory("Use a dateline.", "Sign off with initials."), null);
  expect(dmNext.content).toContain("maple");
  expect(dmNext.content).not.toContain("cedar");
  expect(roomNext.content).toContain("Sign off with initials.");
  expect(roomNext.content).not.toContain("badge");
});
