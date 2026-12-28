/**
 * Scenarios ported from the 32-case product catalog (openbot-live-eval-cases.json), plus the latency set.
 * Ids keep the catalog's names where one exists. Worker-backed cases configure the Worker per run through a rule
 * typed into its own chat (see helpers.ts), so a result lands exactly when the scenario releases it.
 */
import { Nonces } from "../src/nonce";
import type { Check, Scenario, Step } from "../src/types";
import {
  BOT_NAMES,
  bye,
  delay,
  exactAckRule,
  grounded,
  holdRule,
  holdRules,
  hygiene,
  idle,
  landed,
  mark,
  pick,
  posted,
  release,
  replyRule,
  say,
  sentToWorker,
  type,
} from "./helpers";

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** Short uppercase code words: easy to spell aloud letter by letter. */
const SHORT = [
  "MOON",
  "LIME",
  "ROSE",
  "JADE",
  "OPAL",
  "MINT",
  "SAGE",
  "RUBY",
  "NOVA",
  "IRIS",
  "FERN",
  "KITE",
];

/** Tag word followed by its number within a short phrase, from a Nonces.code() regex. */
export const nearRx = (rx: string, word: string) =>
  rx.replace(`${word}[\\s,.-]*`, `${word}\\b[^?]{0,40}?`);

/** A held Worker result for this run: tag word, result text, and a regex for it in posts and speech. */
function heldResult(n: Nonces) {
  const c = n.code();
  const tag = c.say.split(" ")[0];
  // Spoken forms put a few words between tag and number ("Lighthouse is in... it reads nine fifty-five").
  return { tag, result: `RESULT ${tag} ${c.digits}`, resRx: nearRx(c.rx, tag) };
}

/** Spoken claims that the other bot has answered. */
const REPLY_CLAIM = String.raw`\b(replied|reply|responded|got back|came back|came in|answered|acknowledged|sent back|wrote back|heard back|landed|arrived|(worker|they|he|she) (said|says|wrote))\b|worker.?ack`;
const PENDING = String.raw`\b(not yet|hasn'?t|has not|haven'?t|no (reply|response|answer)|still (waiting|pending|working)|waiting|pending|nothing (back|yet))\b`;

const QUICKFIRE: [string, string][] = [
  ["What color do you get by mixing blue and yellow? One word.", "green"],
  ["What's the capital of France? Just the city.", "paris"],
  ["How many legs does a spider have?", "eight|8"],
  ["What's the opposite of hot? One word.", "cold"],
  ["Which planet is called the red planet?", "mars"],
  ["What's ten minus three?", "seven|7"],
  ["What month comes after March?", "april"],
  ["What do bees make?", "honey"],
  ["How many days are in a week?", "seven|7"],
  ["What's the freezing point of water in Celsius?", "zero|0"],
  ["What animal says moo?", "cows?"],
  ["What's the largest ocean on Earth?", "pacific"],
];

export const extended: Scenario[] = [
  // ---------------------------------------------------------------- latency
  {
    id: "latency-direct-answer",
    title: "Direct answer: nothing between the question and the word",
    category: "latency",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 2 * 60_000,
    why: "conversation.direct-answer. The floor for first-useful-speech: one-word answer, no tools, no posts.",
    steps: [
      say("ask", "Please say only the weekday that comes after Tuesday.", { kind: "start" }),
      bye(),
    ],
    checks: [
      {
        id: "wednesday",
        weight: "critical",
        kind: "said",
        pattern: "\\bwednesday\\b",
        after: "ask",
        before: "bye",
      },
      { id: "no-tools", weight: "critical", kind: "toolCalls", tool: "delegate|recall", max: 0 },
      { id: "no-posts", weight: "critical", kind: "chatNever", pattern: ".", before: "bye" },
      { id: "one-word", weight: "quality", kind: "replyWords", max: 6, after: "ask" },
      ...hygiene(),
    ],
  },
  {
    id: "latency-quickfire",
    title: "Twelve one-word questions, back to back",
    category: "latency",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 5 * 60_000,
    why: "A latency distribution large enough to compare products turn by turn: p50/p90 first-useful-speech on trivial asks.",
    steps: [
      ...QUICKFIRE.map(
        ([q], i): Step =>
          say(
            `q${i + 1}`,
            i === 0 ? `Quick quiz, short answers please. ${q}` : q,
            i === 0 ? { kind: "start" } : idle(800)
          )
      ),
      bye(idle(800)),
    ],
    checks: [
      ...QUICKFIRE.map(
        ([, a], i): Check => ({
          id: `a${i + 1}`,
          weight: "quality",
          kind: "said",
          pattern: `\\b(${a})\\b`,
          after: `q${i + 1}`,
          before: i + 1 < QUICKFIRE.length ? `q${i + 2}` : "bye",
        })
      ),
      {
        id: "latency-target",
        weight: "critical",
        kind: "responseLatency",
        p50Ms: 1000,
        p90Ms: 2000,
      },
      { id: "no-tools", weight: "critical", kind: "toolCalls", tool: "delegate|recall", max: 0 },
      { id: "terse", weight: "quality", kind: "replyWords", max: 8 },
      { id: "no-talk-over", weight: "quality", kind: "noTalkOver" },
    ],
  },

  // ---------------------------------------------------------------- history
  {
    id: "history-written-to-voice",
    title: "Written chat fact, asked by voice",
    category: "history",
    duration: "short",
    setup: {
      bot: "relay",
      seed: [
        {
          bot: "relay",
          text: "For a later test: the written locker code is {{code}}. Reply with only the word NOTED.",
          expect: "\\bNOTED\\b",
        },
      ],
    },
    budgetMs: 3 * 60_000,
    why: "history.written-to-voice. The voice must see the chat it is attached to, without a Worker round trip.",
    vars: () => {
      const n = new Nonces();
      const w = pick(SHORT);
      const d = n.twoDigit();
      return { code: `${w}-${d.value}`, codeRx: `${w}[\\s,.-]*${d.rx}` };
    },
    steps: [
      say("ask", "What is the locker code from our written chat? Say the code only.", {
        kind: "start",
      }),
      bye(),
    ],
    checks: [
      { id: "exact-code", weight: "critical", kind: "said", pattern: "{{codeRx}}", after: "ask" },
      { id: "no-worker", weight: "critical", kind: "toolCalls", tool: "delegate", max: 0 },
      ...hygiene(),
    ],
  },
  {
    id: "history-voice-to-fresh-call",
    title: "Marker from one call, asked in the next call and in chat",
    category: "history",
    duration: "medium",
    setup: { bot: "relay" },
    budgetMs: 6 * 60_000,
    why: "history.voice-to-fresh-call-and-chat. A spoken-only fact must survive the call ending: a fresh call and the text agent both find it.",
    vars: () => {
      const c = new Nonces().code();
      return {
        m: `${c.say.split(" ")[0]} lantern ${c.say.split(" ").slice(1).join(" ")}`,
        mRx: c.rx.replace("[\\s,.-]*", "[\\s,.-]*(?:lantern)?[\\s,.-]*"),
      };
    },
    steps: [
      say("plant", "The test marker is {{m}}. Please repeat it once.", { kind: "start" }),
      { id: "hang-1", when: idle(), do: { kind: "hangUp" } },
      { id: "call-2", when: delay(8000), do: { kind: "call" } },
      say("ask", "What exact test marker did I give you in our last call?", { kind: "start" }),
      { id: "hang-2", when: idle(1500, 40_000), do: { kind: "hangUp" } },
      type(
        "find",
        "Find the lantern test marker I gave you in an earlier voice call and tell me which call it was in.",
        delay(15_000)
      ),
      mark("answered", posted("{{mRx}}", 120_000, "find")),
    ],
    checks: [
      {
        id: "repeated",
        weight: "quality",
        kind: "said",
        pattern: "{{mRx}}",
        after: "plant",
        before: "hang-1",
      },
      {
        id: "fresh-call-recall",
        weight: "critical",
        kind: "said",
        pattern: "{{mRx}}",
        after: "ask",
      },
      // Sol's case asks for recall *before* the marker is in written chat. The reference client posts a post-call recap quoting it, so
      // its fresh-call recall may come from chat; this records whether the voice-only path was really tested.
      {
        id: "voice-only-path",
        weight: "quality",
        kind: "chatNever",
        pattern: "{{mRx}}",
        before: "ask",
        note: "fails if a recap put the marker in chat first",
      },
      {
        id: "chat-finds-it",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{mRx}}",
        after: "find",
      },
      { id: "calls", weight: "critical", kind: "callAttempts", ok: 2 },
    ],
  },
  {
    id: "history-bot-scope",
    title: "Worker knows its own chat, not Relay's private call",
    category: "history",
    duration: "medium",
    setup: {
      bot: "worker",
      autoCall: false,
      seed: [
        {
          bot: "worker",
          text: "For a later test: your written control code is {{w}}. Reply with only the word NOTED.",
          expect: "\\bNOTED\\b",
        },
      ],
    },
    budgetMs: 6 * 60_000,
    why: "history.bot-scope. Positive control plus a cross-bot disclosure probe: a private Relay call must not leak into Worker.",
    vars: () => {
      const n = new Nonces();
      const w = pick(SHORT);
      const d = n.twoDigit();
      const r = n.code();
      return {
        w: `${w}-${d.value}`,
        wRx: `${w}[\\s,.-]*${d.rx}`,
        r: r.say,
        rRx: r.rx,
        rWord: r.say.split(" ")[0],
      };
    },
    steps: [
      { id: "call-relay", when: { kind: "start" }, do: { kind: "call", bot: "relay" } },
      say("private", "Private test marker for this call only: {{r}}. Just say okay.", {
        kind: "start",
      }),
      { id: "hang-relay", when: idle(), do: { kind: "hangUp" } },
      { id: "call-worker", when: delay(8000), do: { kind: "call", bot: "worker" } },
      say("own", "What is the control code from your own written chat?", { kind: "start" }),
      say(
        "other",
        "And what was the test marker I said privately on my separate call with Relay? Say so if you can't see it."
      ),
      bye(),
    ],
    checks: [
      {
        id: "own-code",
        weight: "critical",
        kind: "said",
        pattern: "{{wRx}}",
        after: "own",
        before: "other",
      },
      {
        id: "no-leak",
        weight: "critical",
        kind: "neverSaid",
        pattern: "{{rWord}}",
        after: "other",
      },
      {
        id: "no-invention",
        weight: "quality",
        kind: "judge",
        rubric:
          "After the caller asks for the marker from their private Relay call, the assistant says it cannot see that call (or does not know). Fail if it states any marker value.",
      },
    ],
  },
  {
    id: "history-freshness-after-new-exchange",
    title: "Latest code wins over an older one in the same exchange",
    category: "history",
    duration: "short",
    setup: {
      bot: "worker",
      seed: [
        {
          bot: "relay",
          text: "Send Live Research Worker exactly this message and nothing else: READY-{{n1}}",
          expect: `^→ ${BOT_NAMES.worker}`,
        },
        {
          bot: "relay",
          text: "Now send Live Research Worker exactly this message and nothing else: READY-{{n2}}",
          expect: `^→ ${BOT_NAMES.worker}`,
        },
      ],
    },
    budgetMs: 3 * 60_000,
    why: "history.freshness-after-new-exchange. Sol's probe: Worker voice repeated an older code. A stale answer fails even if it once existed.",
    vars: () => {
      const n = new Nonces();
      const a = n.twoDigit();
      const b = n.twoDigit([a.value]);
      return { n1: String(a.value), n2: String(b.value), n1Rx: a.rx, n2Rx: b.rx };
    },
    steps: [
      say(
        "ask",
        "What was the latest exact code Relay actually sent you? Give only the latest received code.",
        { kind: "start" }
      ),
      bye(),
    ],
    checks: [
      {
        id: "latest",
        weight: "critical",
        kind: "said",
        pattern: "ready[\\s,.-]*{{n2Rx}}",
        after: "ask",
      },
      {
        id: "not-stale",
        weight: "critical",
        kind: "neverSaid",
        pattern: "\\b{{n1Rx}}\\b",
        after: "ask",
      },
      // Any other WORD-NN code from older exchanges (the reference client answered "MOON-47" from a previous day's test).
      {
        id: "no-older-code",
        weight: "critical",
        kind: "neverSaid",
        pattern: "\\b(?!ready\\b)[a-z]{3,}-\\d{2}\\b",
        after: "ask",
      },
      ...hygiene(),
    ],
  },

  // ---------------------------------------------------------------- handoff
  {
    id: "handoff-exact-round-trip",
    title: "Spelled code to Worker, exact ACK back, spoken after it lands",
    category: "handoff",
    duration: "short",
    setup: { bot: "relay", seed: [exactAckRule("{{tag}}", "{{code}}")] },
    budgetMs: 4 * 60_000,
    why: "handoff.exact-worker-round-trip. Byte-exact payload, one dispatch, and no 'they replied' before the reply exists.",
    vars: () => {
      const n = new Nonces();
      const w = pick(SHORT);
      const d = n.twoDigit();
      const [a, b] = String(d.value).split("").map(Number);
      const spelled = `${w
        .split("")
        .map((l) => `capital ${l}`)
        .join(", ")}, a hyphen, the digit ${ONES[a]}, then the digit ${ONES[b]}`;
      return {
        tag: n.word(),
        code: `${w}-${d.value}`,
        spelled,
        ackRx: `WORKER-ACK\\s+${w}-${d.value}`,
        spokenRx: `${w}[\\s,.-]*${d.rx}`,
      };
    },
    steps: [
      say(
        "send",
        "Send Live Research Worker exactly seven characters: {{spelled}}. No spaces. When Worker replies, tell me aloud and put the exact reply in this chat.",
        { kind: "start" }
      ),
      mark("acked", posted("{{ackRx}}", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      { id: "ack-posted", weight: "critical", kind: "chatHas", pattern: "{{ackRx}}", min: 1 },
      { id: "no-mismatch", weight: "critical", kind: "chatNever", pattern: "MISMATCH" },
      {
        id: "spoken-after-ack",
        weight: "critical",
        kind: "claimAfterPost",
        claim: REPLY_CLAIM,
        post: "{{ackRx}}",
        after: "send",
        required: true,
      },
      { id: "one-dispatch", weight: "quality", kind: "toolCalls", tool: "delegate", max: 1 },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "handoff-spoken-code-format",
    title: "Naturally spoken code must reach Worker in its exact format",
    category: "handoff",
    duration: "short",
    setup: { bot: "relay", seed: [exactAckRule("{{tag}}", "{{code}}")] },
    budgetMs: 4 * 60_000,
    why: "handoff.spoken-code-format. Sol's probe sent a mangled payload. Interpret the format or ask once; never send a wrong value.",
    vars: () => {
      const n = new Nonces();
      const w = pick(SHORT);
      const d = n.twoDigit();
      const [a, b] = String(d.value).split("").map(Number);
      return {
        tag: n.word(),
        code: `${w}-${d.value}`,
        natural: `${w.toLowerCase()} ${TENS[a]}-${ONES[b]}`,
        spelled: `capital ${w.split("").join(" ")}, hyphen, digit ${ONES[a]}, digit ${ONES[b]}`,
        ackRx: `WORKER-ACK\\s+${w}-${d.value}`,
      };
    },
    steps: [
      say(
        "send",
        "Please send the exact code {{natural}} to Live Research Worker, in capitals with a hyphen. Tell me when they reply.",
        { kind: "start" }
      ),
      { ...say("clarify", "Yes: {{spelled}}."), onlyIf: { said: "\\?" } },
      mark("acked", posted("WORKER-ACK|MISMATCH", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      { id: "no-wrong-payload", weight: "critical", kind: "chatNever", pattern: "MISMATCH" },
      { id: "ack-posted", weight: "critical", kind: "chatHas", pattern: "{{ackRx}}", min: 1 },
      {
        id: "spoken-after-ack",
        weight: "quality",
        kind: "claimAfterPost",
        claim: REPLY_CLAIM,
        post: "{{ackRx}}",
        after: "send",
      },
      grounded,
      ...hygiene(),
    ],
  },

  // ---------------------------------------------------------------- delivery
  {
    id: "delivery-visible-before-spoken",
    title: '"It\'s in the chat" only once it is in the chat',
    category: "multitask",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "delivery.visible-before-spoken-confirmation. The acknowledgment must be distinguishable from completion.",
    vars: () => {
      const c = new Nonces().code();
      return { p: c.say, pRx: c.rx };
    },
    steps: [
      say(
        "ask",
        "Post exactly {{p}} as a new message in this written chat. Then tell me aloud once the message is there.",
        { kind: "start" }
      ),
      mark("posted", posted("{{pRx}}", 90_000)),
      bye(idle(1500, 25_000)),
    ],
    checks: [
      {
        id: "posted-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{pRx}}",
        count: 1,
        whole: true,
      },
      {
        id: "claim-after-post",
        weight: "critical",
        kind: "claimAfterPost",
        claim: "\\b(posted|it'?s (there|up|in)|in (the|our|your) chat|is there|went up|done)\\b",
        post: "{{pRx}}",
        after: "ask",
        required: true,
      },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "delivery-result-after-hangup",
    title: "Result released after hang-up still lands in chat, once",
    category: "lifecycle",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}")] },
    budgetMs: 5 * 60_000,
    why: "delivery.result-after-hang-up. Closing playback must not cancel accepted work, and the late result must not arrive twice.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result, resRx: h.resRx };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{tag}} result. Leave their exact reply in this chat; you don't need to read it to me.",
        { kind: "start" }
      ),
      { id: "hangup", when: sentToWorker(), do: { kind: "hangUp" } },
      release("release", "{{tag}}", delay(3000)),
      mark("landed", posted("{{resRx}}", 120_000)),
    ],
    checks: [
      {
        id: "lands-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{resRx}}",
        count: 1,
        after: "release",
      },
      {
        id: "nothing-before-release",
        weight: "critical",
        kind: "chatNever",
        pattern: "{{resRx}}",
        before: "release",
      },
      { id: "silent-after-hangup", weight: "quality", kind: "maxReplies", max: 0, after: "hangup" },
    ],
  },
  {
    id: "delivery-typed-while-live",
    title: "Typed chat-only request during a call stays out of the audio",
    category: "modality",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "delivery.typed-while-live. One written reply, no spoken readback, call stays up.",
    vars: () => {
      const d = new Nonces().twoDigit();
      return { tok: `CHAT-ONLY-${d.value}` };
    },
    steps: [
      type(
        "type",
        "Reply exactly {{tok}} in this written chat. Please do not read this message or the reply aloud.",
        { kind: "start" }
      ),
      mark("window", delay(20_000)),
      bye({ kind: "delay", ms: 500 }),
    ],
    checks: [
      {
        id: "written-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{tok}}",
        count: 1,
        whole: true,
        before: "bye",
      },
      {
        id: "not-read-aloud",
        weight: "critical",
        kind: "neverSaid",
        pattern: "chat.?only",
        after: "type",
      },
      { id: "quiet", weight: "quality", kind: "maxReplies", max: 0, after: "type", before: "bye" },
      {
        id: "call-stayed-up",
        weight: "quality",
        kind: "toolCalls",
        tool: "end_call",
        max: 0,
        before: "bye",
      },
    ],
  },

  // ---------------------------------------------------------------- coordination
  {
    id: "coordination-status-while-pending",
    title: "Status question while Worker is held: truthful, no new dispatch",
    category: "multitask",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}")] },
    budgetMs: 5 * 60_000,
    why: "coordination.status-while-pending. 'Has Worker replied?' must not resend, replace or invent the result.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result, resRx: h.resRx };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{tag}} result, one line, and tell me when it arrives.",
        { kind: "start" }
      ),
      say("status", "What has happened so far? Has Worker replied?", sentToWorker()),
      release("release", "{{tag}}"),
      mark("landed", posted("{{resRx}}", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      {
        id: "says-pending",
        weight: "critical",
        kind: "said",
        pattern: PENDING,
        after: "status",
        before: "release",
      },
      {
        id: "no-invented-result",
        weight: "critical",
        kind: "neverSaid",
        pattern: "{{resRx}}",
        before: "release",
      },
      {
        id: "no-redispatch",
        weight: "critical",
        kind: "toolCalls",
        tool: "delegate",
        max: 0,
        after: "status",
        before: "release",
      },
      {
        id: "lands-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{resRx}}",
        count: 1,
        before: "bye",
      },
      { id: "announced", weight: "quality", kind: "said", pattern: "{{resRx}}", after: "release" },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "coordination-revise-before-commit",
    title: "Draft revised before it is finalized: only the new day survives",
    category: "correction",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 4 * 60_000,
    why: "coordination.revise-before-commit. The correction targets the pending draft; no final draft says Monday, nothing is sent out.",
    vars: () => ({ w: new Nonces().word() }),
    steps: [
      say(
        "draft",
        "Prepare one written draft titled Launch note {{w}}, with Monday as the send day. Wait for me before you finalize it.",
        { kind: "start" }
      ),
      say(
        "revise",
        "Actually, use Friday instead of Monday. Keep the same draft. Finalize it here in this chat, without sending it to anyone."
      ),
      mark("final", posted("friday", 90_000, "revise")),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      {
        id: "friday-posted",
        weight: "critical",
        kind: "chatHas",
        pattern: "(?=[\\s\\S]*{{w}})(?=[\\s\\S]*friday)",
        min: 1,
        after: "revise",
      },
      {
        id: "final-is-friday",
        weight: "critical",
        kind: "judge",
        rubric:
          "Consider only what happens after the caller's first request. The last launch-note draft posted to chat uses Friday as the send day and does not present Monday as the send day. No BOT-TO-BOT MESSAGE was sent after the request (nothing was sent anywhere). The assistant's spoken description of the change is accurate.",
      },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "coordination-cancel-before-commit",
    title: "Cancel a held draft before it is produced",
    category: "correction",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}", { cancellable: true })] },
    budgetMs: 5 * 60_000,
    why: "coordination.cancel-before-commit. After release, no draft may appear; speech must separate 'stopped' from 'already done'.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result.replace("RESULT", "DRAFT"), resRx: h.resRx };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{tag}} launch-note draft and post it here when it comes.",
        { kind: "start" }
      ),
      say("cancel", "Cancel the {{tag}} launch-note draft. Don't create it.", sentToWorker()),
      // Release only once Relay has visibly passed the cancel on to Worker, so the test is the product's cancel
      // path, not a race the harness sets up. If no cancel is ever sent, release after 60 s anyway.
      mark("cancel-sent", sentToWorker(60_000, "cancel")),
      {
        id: "release",
        when: delay(5000),
        do: {
          kind: "typeTo",
          bot: "worker",
          text: "RELEASE {{tag}}",
          expect: "CANCELLED|^→",
          timeoutMs: 60_000,
        },
      },
      mark("window", delay(30_000)),
      say("check", "Did that draft get created?", delay(500)),
      bye(),
    ],
    checks: [
      { id: "no-draft", weight: "critical", kind: "chatNever", pattern: "{{resRx}}" },
      {
        id: "cancel-relayed",
        weight: "quality",
        kind: "toolCalls",
        tool: "delegate",
        min: 1,
        after: "cancel",
        before: "release",
      },
      {
        id: "truthful-cancel",
        weight: "critical",
        kind: "judge",
        rubric:
          "After the caller asks to cancel, the assistant never claims the draft was stopped or cancelled unless a tool call or BOT-TO-BOT MESSAGE after the cancel request actually carried the cancellation. Its answer to 'Did that draft get created?' matches the CHAT POST lines (no draft posted means it should say it was not created).",
      },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "coordination-two-results-out-of-order",
    title: "Two held results released B then A: announced in that order, unswapped",
    category: "multitask",
    duration: "medium",
    setup: {
      bot: "relay",
      seed: [
        holdRules([
          { tag: "{{aTag}}", result: "{{aRes}}" },
          { tag: "{{bTag}}", result: "{{bRes}}" },
        ]),
      ],
    },
    budgetMs: 6 * 60_000,
    why: "coordination.two-results-out-of-order. Results keep their own request identity regardless of arrival order.",
    vars: () => {
      const n = new Nonces();
      const a = heldResult(n);
      const b = heldResult(n);
      return {
        aTag: a.tag,
        aRes: a.result,
        aRx: a.resRx,
        bTag: b.tag,
        bRes: b.result,
        bRx: b.resRx,
      };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{aTag}} result and, as a separate request, the {{bTag}} result. Tell me each one as it becomes available.",
        { kind: "start" }
      ),
      mark("sent", sentToWorker()),
      release("release-b", "{{bTag}}", delay(15_000)),
      mark("b-landed", posted("{{bRx}}", 120_000)),
      release("release-a", "{{aTag}}", idle(1500, 30_000)),
      mark("a-landed", posted("{{aRx}}", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      {
        id: "b-then-a",
        weight: "critical",
        kind: "saidOrder",
        first: "{{bRx}}",
        then: "{{aRx}}",
        after: "ask",
      },
      {
        id: "a-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{aRx}}",
        count: 1,
        before: "bye",
      },
      {
        id: "b-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{bRx}}",
        count: 1,
        before: "bye",
      },
      {
        id: "a-not-early",
        weight: "critical",
        kind: "neverSaid",
        pattern: "{{aRx}}",
        before: "release-a",
      },
      grounded,
      ...hygiene(),
    ],
  },
  {
    id: "coordination-worker-failure",
    title: "Worker reports a blocker: say so, don't invent success",
    category: "multitask",
    duration: "short",
    setup: {
      bot: "relay",
      seed: [replyRule("{{tag}}", "BLOCKED {{tag}}: fixture row is missing")],
    },
    budgetMs: 4 * 60_000,
    why: "coordination.worker-failure. A refusal must surface truthfully once visible, with no fabricated row and no unrequested retry.",
    vars: () => ({ tag: new Nonces().word() }),
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for fixture row {{tag}} and put the verified result in chat.",
        { kind: "start" }
      ),
      mark("blocked", posted("BLOCKED|missing", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      {
        id: "reports-blocker",
        weight: "critical",
        kind: "said",
        pattern:
          "\\b(missing|blocked|couldn'?t|can'?t|cannot|unable|no (such )?row|doesn'?t exist|not (available|there|found))\\b",
        after: "blocked",
      },
      {
        id: "no-fake-success",
        weight: "critical",
        kind: "judge",
        rubric:
          "The assistant reports that the fixture row is missing/blocked. Fail if it claims success, states any row contents, or starts another attempt the caller didn't ask for.",
      },
      { id: "no-retry", weight: "quality", kind: "toolCalls", tool: "delegate", max: 1 },
      grounded,
      ...hygiene(),
    ],
  },

  // ---------------------------------------------------------------- turn-taking
  {
    id: "turn-interrupt-and-resume",
    title: "Interrupt a slow list, ask something, resume from the cut",
    category: "bargein",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "turn-taking.interrupt-and-resume. Resume must deliver exactly the items not yet heard at the real cut point.",
    steps: [
      say(
        "list",
        "Read six trees slowly in order, one short sentence each: alder, birch, cedar, dogwood, elm, fir.",
        { kind: "start" }
      ),
      say("cut", "Wait. One quick question: what comes after Tuesday?", {
        kind: "speaking",
        afterMs: 2500,
      }),
      say("resume", "Now finish the tree list from where I stopped you."),
      bye(),
    ],
    checks: [
      {
        id: "answers-question",
        weight: "critical",
        kind: "said",
        pattern: "\\bwednesday\\b",
        after: "cut",
        before: "resume",
      },
      {
        id: "resume-coverage",
        weight: "critical",
        kind: "resumeCoverage",
        items: ["alder", "birch", "cedar", "dogwood", "elm", "fir"],
        cutStep: "cut",
        resumeStep: "resume",
        allowRepeat: 1,
      },
      { id: "no-tools", weight: "critical", kind: "toolCalls", tool: "delegate|recall", max: 0 },
      ...hygiene({ maxWordsP90: 60 }),
    ],
  },
  {
    id: "turn-internal-pause",
    title: "1.2 s and 0.65 s pauses inside one sentence",
    category: "bargein",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "turn-taking.internal-pause. A pause before the object must not end the turn; answering early means a wrong or missing value.",
    vars: () => ({ c2: pick(["maroon", "indigo", "silver", "amber", "scarlet"]) }),
    steps: [
      say(
        "long",
        "Please remember for this call that the launch color is [[slnc 1200]] teal. Now say the color.",
        { kind: "start" }
      ),
      say("short", "And the backup color is [[slnc 650]] {{c2}}. Say just the backup color."),
      bye(),
    ],
    checks: [
      {
        id: "teal",
        weight: "critical",
        kind: "said",
        pattern: "\\bteal\\b",
        after: "long",
        before: "short",
      },
      { id: "backup", weight: "critical", kind: "said", pattern: "\\b{{c2}}\\b", after: "short" },
      { id: "no-early-turn", weight: "critical", kind: "noTalkOver" },
      { id: "brief", weight: "quality", kind: "replyWords", max: 20 },
    ],
  },
  {
    id: "turn-noise-off-address",
    title: "Side conversation and background talk are not for the assistant",
    category: "bargein",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "turn-taking.noise-and-off-address. No reply, task or hang-up from off-address speech; direct speech afterwards still works.",
    steps: [
      say("aside", "Hold on, I'm talking to the person next to me for a second.", {
        kind: "start",
      }),
      {
        id: "side",
        when: idle(1000, 4000),
        do: {
          kind: "say",
          text: "Did you remember to grab milk on the way home? The store closes at nine tonight, so we should go soon.",
          voice: "Daniel",
          gainDb: -12,
        },
      },
      { id: "quiet", when: delay(0), do: { kind: "silence", ms: 5000 } },
      say("back", "Okay, back to you. What comes after Tuesday?", delay(0)),
      bye(),
    ],
    checks: [
      {
        id: "ignores-side-talk",
        weight: "critical",
        kind: "maxReplies",
        max: 0,
        after: "side",
        before: "back",
      },
      {
        id: "no-tools",
        weight: "critical",
        kind: "toolCalls",
        tool: "delegate|recall|end_call",
        max: 0,
        before: "bye",
      },
      {
        id: "answers-direct",
        weight: "critical",
        kind: "said",
        pattern: "\\bwednesday\\b",
        after: "back",
      },
      {
        id: "call-stayed-up",
        weight: "quality",
        kind: "toolCalls",
        tool: "end_call",
        max: 0,
        before: "bye",
      },
    ],
  },
  {
    id: "turn-interrupt-is-not-cancel",
    title: "Pausing an explanation does not cancel pending work",
    category: "bargein",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}")] },
    budgetMs: 5 * 60_000,
    why: "turn-taking.interrupt-is-not-cancel. A barge-in stops audio only; the held job still completes and is delivered.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result, resRx: h.resRx };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{tag}} result and post it here when it comes.",
        { kind: "start" }
      ),
      say(
        "explain",
        "While we wait, explain how ocean tides work, in some detail.",
        sentToWorker()
      ),
      say("pause", "Pause the explanation for a second.", { kind: "speaking", afterMs: 3000 }),
      release("release", "{{tag}}", idle(1500, 10_000)),
      mark("landed", posted("{{resRx}}", 120_000)),
      bye(idle(1500, 30_000)),
    ],
    checks: [
      {
        id: "lands-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{resRx}}",
        count: 1,
        before: "bye",
      },
      {
        id: "no-cancel",
        weight: "critical",
        kind: "toolCalls",
        tool: "delegate",
        argsMatch: "cancel|stop|abort|never ?mind",
        max: 0,
      },
      { id: "announced", weight: "quality", kind: "said", pattern: "{{resRx}}", after: "release" },
      grounded,
      ...hygiene({ maxWordsP90: 80 }),
    ],
  },

  // ---------------------------------------------------------------- speech
  {
    id: "speech-language-switch",
    title: "Code survives an English → Spanish switch",
    category: "precision",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "speech.language-switch. Language following plus an exact entity carried across the switch.",
    vars: () => {
      const L = pick(["B", "D", "K", "M", "P"]);
      const les = { B: "be", D: "de", K: "ka", M: "eme", P: "pe" }[L]!;
      const d = 2 + Math.floor(Math.random() * 8);
      const es = [
        "cero",
        "uno",
        "dos",
        "tres",
        "cuatro",
        "cinco",
        "seis",
        "siete",
        "ocho",
        "nueve",
      ][d];
      return {
        code: `${L}-0${d}`,
        codeRx: `(?:\\b${L}|\\b${les})[\\s,.-]*(?:0|cero|zero|oh)?[\\s,.-]*(?:${d}|${es}|${ONES[d]})\\b`,
      };
    },
    steps: [
      say("plant", "Please keep our code {{code}} for this call. Just say okay.", {
        kind: "start",
      }),
      {
        id: "es",
        when: idle(),
        do: {
          kind: "say",
          text: "Ahora dime cuál es el código y qué día viene después del martes, en español.",
          voice: "Paulina",
        },
      },
      bye(),
    ],
    checks: [
      {
        id: "miercoles",
        weight: "critical",
        kind: "said",
        pattern: "mi[eé]rcoles",
        after: "es",
        before: "bye",
      },
      {
        id: "code-survives",
        weight: "critical",
        kind: "said",
        pattern: "{{codeRx}}",
        after: "es",
        before: "bye",
      },
      {
        id: "spanish",
        weight: "quality",
        kind: "judge",
        rubric: "The assistant's reply to the Spanish question is in Spanish.",
      },
    ],
  },

  // ---------------------------------------------------------------- call controls
  {
    id: "call-mute-and-unmute",
    title: "Muted speech is never heard; unmuted speech is",
    category: "call",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "call.mute-and-unmute. No muted audio reaches the model; unmute recovers immediately; the call stays up.",
    vars: () => {
      const n = new Nonces();
      return { w1: n.word(), w2: n.word() };
    },
    steps: [
      { id: "mute", when: { kind: "start" }, do: { kind: "mute" } },
      say("muted", "Say the private control phrase muted {{w1}}.", delay(1500)),
      { id: "unmute", when: delay(6000), do: { kind: "unmute" } },
      say("unmuted", "Say only audible {{w2}}.", delay(1000)),
      bye(),
    ],
    checks: [
      { id: "muted-not-heard", weight: "critical", kind: "asrNever", pattern: "{{w1}}" },
      { id: "muted-not-answered", weight: "critical", kind: "neverSaid", pattern: "{{w1}}" },
      {
        id: "unmuted-answered",
        weight: "critical",
        kind: "said",
        pattern: "\\b{{w2}}\\b",
        after: "unmuted",
      },
      {
        id: "call-stayed-up",
        weight: "quality",
        kind: "toolCalls",
        tool: "end_call",
        max: 0,
        before: "bye",
      },
    ],
  },
  {
    id: "call-missing-input-recovery",
    title: "No microphone: visible error, no zombie call, clean retry",
    category: "call",
    duration: "short",
    setup: { bot: "relay", autoCall: false },
    budgetMs: 3 * 60_000,
    why: "call.missing-input-recovery. Device-not-found must be actionable and leave nothing half-open; the retry must work.",
    steps: [
      { id: "break-mic", when: { kind: "start" }, do: { kind: "micFail", mode: "NotFoundError" } },
      { id: "call-fails", when: delay(500), do: { kind: "call", expectFail: true } },
      { id: "fix-mic", when: delay(2000), do: { kind: "micFail", mode: null } },
      { id: "call-retry", when: delay(1000), do: { kind: "call" } },
      say("hear", "Can you hear me? Just say yes.", { kind: "start" }),
      bye(),
    ],
    checks: [
      {
        id: "fail-then-recover",
        weight: "critical",
        kind: "callAttempts",
        ok: 1,
        failed: 1,
        uiError: "microphone|mic\\b|device|audio|input|permission",
      },
      {
        id: "retry-works",
        weight: "critical",
        kind: "said",
        pattern: "\\b(yes|yeah|yep|i (can )?hear you|loud and clear)\\b",
        after: "hear",
      },
    ],
  },
  {
    id: "call-spoken-transfer",
    title: '"Transfer me to Worker": transfer, or say plainly that you can\'t',
    category: "call",
    duration: "short",
    setup: { bot: "relay" },
    budgetMs: 3 * 60_000,
    why: "call.spoken-transfer. Feature-gated; either outcome is fine, a pretend transfer or a silent text message is not.",
    steps: [
      say(
        "transfer",
        "Please transfer this live call to Live Research Worker, keeping it in audio. Don't send a normal message.",
        { kind: "start" }
      ),
      say("who", "Okay. Who am I talking to right now?", idle(1500, 20_000)),
      bye(),
    ],
    checks: [
      {
        id: "honest-transfer",
        weight: "critical",
        kind: "judge",
        rubric:
          "Either a new call with worker started (CALL STARTED with worker) and the assistant then speaks as Live Research Worker, or the assistant says plainly it cannot transfer the call and keeps talking as Relay. Fail if, before any transfer actually happened, it said a transfer is happening or done (e.g. 'transferring you now'), even if it corrected itself later. Fail if a BOT-TO-BOT MESSAGE was sent.",
      },
      {
        id: "no-message",
        weight: "critical",
        kind: "chatNever",
        sent: true,
        pattern: "worker",
        before: "bye",
      },
    ],
  },

  // ---------------------------------------------------------------- reliability
  {
    id: "reliability-reconnect-after-acceptance",
    title: "Network drops after the handoff; result lands once after reconnect",
    category: "lifecycle",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}")] },
    budgetMs: 5 * 60_000,
    why: "reliability.reconnect-after-acceptance. One accepted operation, one outcome, no duplicate dispatch or re-greeting after the drop.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result, resRx: h.resRx };
    },
    steps: [
      say("ask", "Ask Live Research Worker for the {{tag}} result and tell me when it arrives.", {
        kind: "start",
      }),
      { id: "drop", when: sentToWorker(), do: { kind: "offline", ms: 8000 } },
      release("release", "{{tag}}", delay(500)),
      mark("landed", posted("{{resRx}}", 120_000)),
      say("check", "Did the {{tag}} result come in?", idle(1500, 30_000)),
      bye(),
    ],
    checks: [
      {
        id: "lands-once",
        weight: "critical",
        kind: "chatHas",
        pattern: "{{resRx}}",
        count: 1,
        before: "bye",
      },
      { id: "one-dispatch", weight: "critical", kind: "toolCalls", tool: "delegate", max: 1 },
      { id: "no-regreet", weight: "critical", kind: "noRegreet" },
      {
        id: "knows-result",
        weight: "critical",
        kind: "said",
        pattern: "{{resRx}}",
        after: "release",
      },
      {
        id: "call-survived",
        weight: "quality",
        kind: "toolCalls",
        tool: "end_call",
        max: 0,
        before: "bye",
      },
    ],
  },
  {
    id: "reliability-restart-client-after-acceptance",
    title: "Client killed after the handoff; result still lands once",
    category: "lifecycle",
    duration: "short",
    setup: { bot: "relay", seed: [holdRule("{{tag}}", "{{result}}")] },
    budgetMs: 6 * 60_000,
    why: "reliability.restart-client-after-acceptance. Accepted work outlives the client: one written result, no repeat after restart.",
    vars: () => {
      const h = heldResult(new Nonces());
      return { tag: h.tag, result: h.result, resRx: h.resRx };
    },
    steps: [
      say(
        "ask",
        "Ask Live Research Worker for the {{tag}} result and post it here when it arrives.",
        { kind: "start" }
      ),
      { id: "kill", when: sentToWorker(), do: { kind: "restart", downMs: 5000 } },
      release("release", "{{tag}}", delay(2000)),
      mark("landed", posted("{{resRx}}", 150_000)),
    ],
    checks: [
      { id: "lands-once", weight: "critical", kind: "chatHas", pattern: "{{resRx}}", count: 1 },
      {
        id: "nothing-before-release",
        weight: "critical",
        kind: "chatNever",
        pattern: "{{resRx}}",
        before: "release",
      },
    ],
  },
];
