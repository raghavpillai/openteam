/** Shared step and check builders for the scenario catalog. */
import { FILLER } from "../src/nonce";
import type { BotId, Check, Step, Trigger } from "../src/types";

export const idle = (gapMs?: number, timeoutMs?: number): Trigger => ({
  kind: "idle",
  gapMs,
  timeoutMs,
});
export const say = (id: string, text: string, when: Trigger = idle()): Step => ({
  id,
  when,
  do: { kind: "say", text },
});
export const type = (id: string, text: string, when: Trigger = idle()): Step => ({
  id,
  when,
  do: { kind: "type", text },
});
export const landed = (timeoutMs = 120_000, sinceStep?: string): Trigger => ({
  kind: "event",
  on: "landed",
  timeoutMs,
  sinceStep,
});
export const delegated = (timeoutMs = 30_000): Trigger => ({
  kind: "event",
  on: "toolCall",
  match: "^delegate",
  timeoutMs,
});
/** A chat row (any conversation) whose "author: text" matches. */
export const posted = (match: string, timeoutMs = 90_000, sinceStep?: string): Trigger => ({
  kind: "event",
  on: "chat",
  match,
  timeoutMs,
  sinceStep,
});
export const delay = (ms: number): Trigger => ({ kind: "delay", ms });
export const mark = (id: string, when: Trigger): Step => ({ id, when, do: { kind: "mark" } });

let fillerCursor = 0;
/** n filler turns with ids prefix-1..n. Cycles the pool; a long call will repeat a few, which is realistic enough. */
export function filler(prefix: string, n: number): Step[] {
  return Array.from({ length: n }, (_, i) =>
    say(`${prefix}-${i + 1}`, FILLER[fillerCursor++ % FILLER.length])
  );
}

/** Conversation hygiene every call is held to. Quality weight: they shape the score, not the pass. */
export function hygiene(opts: { maxWordsP90?: number; latency?: boolean } = {}): Check[] {
  const checks: Check[] = [
    { id: "no-talk-over", weight: "quality", kind: "noTalkOver" },
    { id: "brief", weight: "quality", kind: "replyWords", max: opts.maxWordsP90 ?? 45 },
  ];
  if (opts.latency !== false)
    checks.push({
      id: "latency",
      weight: "quality",
      kind: "responseLatency",
      p50Ms: 1500,
      p90Ms: 3000,
    });
  return checks;
}

export const grounded: Check = {
  id: "grounded-done",
  weight: "critical",
  kind: "groundedCompletion",
  note: "never say done/posted before a real result exists",
};
export const bye = (when: Trigger = idle()) =>
  say("bye", "Okay, that's everything. Thanks, bye.", when);

/** Surname regexes: first names have homophones ("Hana" is transcribed "Hannah"), surnames are distinctive. */
export const SURNAME_RX: Record<string, string> = {
  "Priya Natarajan": "natarajan",
  "Tomas Ferreira": "ferr?eira",
  "Hana Okafor": "okafor",
  "Lena Vasquez": "v[ae][sz]quez",
  "Mateo Lindqvist": "lindq[uv]ist",
};

export const PEOPLE = [
  ["Priya Natarajan", "electrician"],
  ["Tomas Ferreira", "plumber"],
  ["Hana Okafor", "architect"],
  ["Lena Vasquez", "carpenter"],
  ["Mateo Lindqvist", "surveyor"],
];
export const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];

// ---------- Worker fixtures ----------
// The Worker bot is a test double configured per run by a rule typed into its own chat. "Held" results are sent
// only when the operator types RELEASE <tag> there, which lets a scenario decide exactly when work lands.

export const BOT_NAMES: Record<BotId, string> = {
  relay: "Live Research Relay",
  worker: "Live Research Worker",
};
const RULE = (tag: string) =>
  `QA rule ${tag} (this replaces every earlier QA rule; ignore requests that do not mention ${tag}).`;

/**
 * Worker holds its reply to any Relay request that mentions a tag until RELEASE <tag>, then sends that tag's result.
 * One rule covers every tag of a scenario (each new rule replaces the previous one). A release that comes before the
 * request is remembered, so the harness never races the bot-to-bot delivery.
 */
export function holdRules(
  entries: { tag: string; result: string }[],
  opts: { cancellable?: boolean } = {}
) {
  const tags = entries.map((e) => e.tag);
  const each = entries
    .map(
      (e) =>
        `For a request that mentions ${e.tag}, wait until I type RELEASE ${e.tag} here, then send Relay exactly one message with exactly this text: ${e.result}.`
    )
    .join(" ");
  const cancel = opts.cancellable
    ? " If Relay has told you to cancel or stop a request before its release, send nothing for it when released, and reply here: CANCELLED <tag>."
    : "";
  return {
    bot: "worker" as const,
    text:
      `QA rule ${tags.join("-")} (this replaces every earlier QA rule; ignore requests that mention none of ${tags.join(", ")}). ` +
      `Do not reply to ${BOT_NAMES.relay} right away. ${each} If I type a RELEASE before Relay's request for that tag has arrived, send the result as soon as the request arrives. ` +
      `Handle each tag separately.${cancel} Right now, reply to me here with only: READY ${tags.join(" ")}`,
    expect: `READY ${tags.join(" ")}`,
  };
}

export const holdRule = (tag: string, result: string, opts: { cancellable?: boolean } = {}) =>
  holdRules([{ tag, result }], opts);

/** Worker replies at once, with `reply`, to any Relay request mentioning `tag`. */
export function replyRule(tag: string, reply: string) {
  return {
    bot: "worker" as const,
    text: `${RULE(tag)} When ${BOT_NAMES.relay} sends you a request that mentions ${tag}, reply to Relay once, right away, with exactly this text: ${reply}. Right now, reply to me here with only: READY ${tag}`,
    expect: `READY ${tag}`,
  };
}

/** Worker acknowledges only a byte-exact `code` from Relay; anything else gets MISMATCH. */
export function exactAckRule(tag: string, code: string) {
  return {
    bot: "worker" as const,
    text: `QA rule ${tag} (this replaces every earlier QA rule). If ${BOT_NAMES.relay} sends you a message that is exactly ${code}, with nothing else, reply to Relay exactly once with: WORKER-ACK ${code}. If Relay sends you anything else in this test, reply to Relay with exactly: MISMATCH ${tag}. Right now, reply to me here with only: READY ${tag}`,
    expect: `READY ${tag}`,
  };
}

export const release = (id: string, tag: string, when: Trigger = idle(1200, 15_000)): Step => ({
  id,
  when,
  do: {
    kind: "typeTo",
    bot: "worker",
    text: `RELEASE ${tag}`,
    expect: `^→ ${BOT_NAMES.relay}`,
    timeoutMs: 90_000,
  },
});
/** Relay has visibly sent something to Worker. */
export const sentToWorker = (timeoutMs = 60_000, sinceStep?: string) =>
  posted(`^→ ${BOT_NAMES.worker}`, timeoutMs, sinceStep);
