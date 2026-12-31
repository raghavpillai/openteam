import { expect, test } from "bun:test";
import { containsMemorySecret, excludeReviewEvidence } from "../src/memory-learning";
import { MemoryPlanRejected, parseMemoryPlan, reviewRecords } from "../src/memory-plan";
import { MEMORY_DREAM_SYSTEM_PROMPT, memoryExtractionPrompt } from "../src/memory-prompts";
import {
  renderMemorySystemPolicyPrompt,
  renderUserMemorySystemPolicyPrompt,
} from "../src/memory-rendering";
import catalog from "../src/prompts/managed-skills.json";

test("approval rules about sharing work can be learned, but privacy requests stay out of review", () => {
  for (const rule of [
    "Never share external estimates before I approve them.",
    "Remember, do not share my files without asking.",
  ])
    expect(excludeReviewEvidence(rule, "OK")).toBe(false);

  for (const privateMessage of [
    "Don't share this. I'm moving to Denver.",
    "Do not share my email address with other bots.",
    "Never share my name with the other bots.",
    "Do not share a customer's phone number.",
    "Keep this between us.",
    "Do not share my files without asking. Don't save this.",
    "Never share estimates without asking. Never share that I moved.",
    "Please forget my old time zone.",
  ])
    expect(excludeReviewEvidence(privateMessage, "OK")).toBe(true);
});

const moved = "I recently moved to Denver and now live there.";
const parse = (change: unknown, ownerEvidence = [moved]) =>
  parseMemoryPlan(JSON.stringify([change]), facts, { allowUserProfile: true, ownerEvidence });
const facts = [
  {
    id: "one",
    path: "/me/profile",
    tier: "profile",
    fact: "The owner lives in Miami.",
    peer: true,
  },
  { id: "two", path: "/me/profile", tier: "profile", fact: "The owner works in Miami." },
];

test("both sides of an exchange, proposed facts and corrections exclude contacts and payment details", () => {
  for (const value of [
    "My contact phone is 202-555-0101.",
    "My phone number is 555-0101.",
    "Contact +44 (0)20 7946 0101.",
    "See template-routines/routine-1.md. Phone: 202-555-0101.",
    "My mailing address is 123 Example Lane.",
    "Ship to 12B Market St., Apt 3.",
    "P.O. Box 8097",
    "Email the owner at owner+work@example.test.",
    "Card 4111 1111 1111 1111",
    "The owner uses the card ending in 1234.",
    "ＣＶＶ：１２３",
  ]) {
    expect([
      value,
      excludeReviewEvidence(value, "OK"),
      excludeReviewEvidence("Remember this", value),
    ]).toEqual([value, true, true]);
    for (const type of ["user_profile", "behavior"])
      expect(() => parse({ action: "add", type, fact: value })).toThrow(MemoryPlanRejected);
    expect(() => parse({ action: "replace", id: "two", fact: value })).toThrow(MemoryPlanRejected);
  }
  for (const path of [
    "/bot/place/123-example-lane",
    "/bot/person/owner@example.test",
    "/bot/person/202-555-0101",
  ])
    expect(() =>
      parse({ action: "add", type: "world", path, fact: "The owner prefers morning deliveries." })
    ).toThrow(MemoryPlanRejected);
  for (const value of [
    "Always ask before using my email or phone number.",
    "Call me in the afternoon. I live in London.",
    "File expense reports by 2026-03-24.",
    "Filed on 2026-03-24 14:30 UTC.",
    "See template-routines/routine-1.md. It is not scheduled.",
    "Order number 123456789012 shipped.",
    "My time zone is UTC+01:00.",
  ])
    expect([value, containsMemorySecret(value)]).toEqual([value, false]);
});

test("a shared reviewer can correct a supplied peer record, but cannot merge one or use a private peer fact", () => {
  expect(JSON.parse(reviewRecords(facts))[0].peer).toBe(true);
  const replace = { action: "replace", id: "one", fact: "The owner lives in Denver." };
  expect(parse(replace)[0]).toMatchObject({ action: "replace", source: { id: "one", peer: true } });
  for (const unrelated of [
    "Something unrelated.",
    "I'm visiting Denver.",
    "My friend moved to Denver.",
    "I moved to Austin.",
  ])
    expect(() => parse(replace, [unrelated])).toThrow(MemoryPlanRejected);
  expect(() => parse({ ...replace, fact: "Altered by reader." })).toThrow(MemoryPlanRejected);
  expect(() => parseMemoryPlan(JSON.stringify([replace]), facts)).toThrow(MemoryPlanRejected);
  expect(() =>
    parseMemoryPlan(JSON.stringify([replace]), [{ ...facts[0]!, path: "/bot/rules" }], {
      allowUserProfile: true,
    })
  ).toThrow(MemoryPlanRejected);
  for (const [id, into] of [
    ["one", "two"],
    ["two", "one"],
  ])
    expect(() => parse({ action: "merge", id, into })).toThrow(MemoryPlanRejected);
});

test("only a clear move and one existing home turn an add into a correction", () => {
  const add = { action: "add", type: "user_profile", fact: "The owner lives in Denver." };
  expect(parse(add)).toEqual([{ action: "replace", source: facts[0]!, fact: add.fact }]);
  expect(parse({ ...add, fact: "The owner works in Denver." })[0]?.action).toBe("add");
  expect(parse({ ...add, fact: "The owner's partner lives in Denver." })[0]?.action).toBe("add");
  expect(
    parse({ ...add, fact: "The owner lives in New York." }, ["I moved to New York."])[0]?.action
  ).toBe("replace");
  expect(
    parseMemoryPlan(JSON.stringify([add]), [], {
      allowUserProfile: true,
      ownerEvidence: [moved],
    })[0]?.action
  ).toBe("add");
  const peer = { ...facts[0]!, fact: "The owner's preferred language is Spanish." };
  const edit = JSON.stringify([
    { action: "replace", id: peer.id, fact: "The owner's preferred language is French." },
  ]);
  expect(
    parseMemoryPlan(edit, [peer], {
      allowUserProfile: true,
      ownerEvidence: ["My preferred language is French."],
    })[0]?.action
  ).toBe("replace");
  expect(() =>
    parseMemoryPlan(edit, [peer], {
      allowUserProfile: true,
      ownerEvidence: ["I enjoy French cooking."],
    })
  ).toThrow(MemoryPlanRejected);
});

test("the automatic reviewers and foreground prompts distinguish completed work, dated changes and mistakes", () => {
  for (const prompt of [
    memoryExtractionPrompt(false),
    memoryExtractionPrompt(true),
    MEMORY_DREAM_SYSTEM_PROMPT,
  ]) {
    expect(prompt).toContain("dated former value");
    expect(prompt).toContain("wrong or retracted");
    expect(prompt).toContain("/bot/workstream/work-log");
    expect(prompt).toContain("Never infer a personal fact or rule from an assistant reply");
  }
  expect(memoryExtractionPrompt(false)).not.toContain("peer: true");
  for (const prompt of [memoryExtractionPrompt(true), MEMORY_DREAM_SYSTEM_PROMPT])
    expect(prompt).toContain("peer: true");
  const room = renderUserMemorySystemPolicyPrompt(true);
  expect(room).toContain("never add or replace shared facts");
  expect(room).not.toContain("Save durable personal facts");
  expect(renderMemorySystemPolicyPrompt()).toContain("save eligible contact fields");
  expect(renderMemorySystemPolicyPrompt()).toContain("dated former value");
});

test("no built-in skill asks for an obsolete memory type", () => {
  for (const skill of catalog.skills)
    expect(skill.content).not.toMatch(/\btype\s*[:=]?\s*["'`]?((shared_)?(?:profile|journal))\b/i);
});
