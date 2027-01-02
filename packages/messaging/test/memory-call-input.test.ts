import { expect, test } from "bun:test";
import { isOwnerText } from "../src/answered-messages";

const typed = (content: string) =>
  isOwnerText({ sender: "user", senderBotId: null, metadata: null, content });

test("generated call transcripts and handoff context aren't owner-authored evidence for either memory review", () => {
  expect(
    typed("Notes from a live call (1:30:07), for the record.\n\nCaller: Hey\nDana: How can I help?")
  ).toBe(false);
  expect(typed("Notes from a live call, for the record.\n\nCaller: Hello")).toBe(false);
  expect(
    typed(
      "Look up the booking\n\n(From the live call. The latest exchange:\nDana: I think it's Tuesday.)"
    )
  ).toBe(false);
  expect(typed("Notes from a live call are helpful. Please ask before recording.")).toBe(true);
  expect(typed("My name is Dana.")).toBe(true);
});
