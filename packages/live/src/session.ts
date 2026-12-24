/**
 * The client side of a Live call. The voice model is full duplex: it decides when to talk, waits through pauses, takes
 * backchannels and stops for interruptions on its own, so this loop only does what the model can't:
 *
 * - keeps the transcript (both sides arrive as fragments with no turn boundaries),
 * - turns the voice's delegations into requests for the bot's agent, held for a quiet moment so a correction said
 *   right after the readback travels with the request,
 * - pushes what the agent posts back into the call (spoken results, silent context),
 * - hangs up after a goodbye and keeps a pace the caller asked for.
 *
 * Transport-agnostic: a WebRTC data channel (the desktop app; audio on the media track) or a primary WebSocket (the eval
 * driver; PCM16 24 kHz in events), with the protocol passed in.
 */
import { LIVE_SPEEDS, livePace, nextLiveSpeed } from "./config";
import type { LiveTranscriptLine } from "./messages";
import { GEMINI_TOOLS, type LiveEvent, type LiveProtocol } from "./protocol";
import type { LiveSearchResult } from "./search";

/** The subset of WebSocket / RTCDataChannel the session needs. */
export interface LiveSocket {
  /** 1 or "open" when open (WebSocket and RTCDataChannel). */
  readonly readyState: number | string;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export interface LiveHost {
  /** Hand a request to the bot's agent (post it into the bot's chat). Resolves when accepted. */
  delegate(request: string, delegationIds: string[]): Promise<void>;
  /** Assistant audio to play, on a WebSocket transport (base64 PCM16 24 kHz). */
  playAudio?(base64: string): void;
  /** Whether the assistant is audible now (WebRTC hosts measure the media track; otherwise modeled from audio events). */
  speaking?(): boolean;
  /**
   * Whether the caller's mic picks up speech now (its level). The caller's words are transcribed a second or so behind
   * their voice, so without this a held handoff can go just after they start a correction.
   */
  callerSpeaking?(): boolean;
  /**
   * Search the bot's chat (earlier calls' notes included) for what the caller asked about. Questions about something
   * older than the recent chat in the instructions are answered from the matches in well under a second, instead of a
   * lookup by the agent.
   */
  search?(question: string): Promise<LiveSearchResult>;
  /** The caller asked for a different pace, to keep for later calls. */
  speed?(value: number): void;
  /** The call should hang up: the caller and the voice said goodbye. */
  ended?(): void;
  /**
   * Put the caller through to another of their bots (the voice asked to, on the caller's request): resolves with the
   * bot's name once the transfer is set up, or rejects with what to tell the caller.
   */
  transfer?(bot: string): Promise<string>;
  /** The session closed from the far end (expired, dropped, a safety stop). */
  closed?(reason: string): void;
  /** The call's transcript changed. */
  heard?(lines: LiveTranscriptLine[]): void;
  /** Every wire event, for transcripts and evals. Audio appends are not tapped. */
  frame?(direction: "in" | "out", event: any): void;
  error?(message: string): void;
}

export type LiveSessionOptions = {
  /** Primary WebSocket only: the `session.start` config, sent once the socket opens. WebRTC sessions start over HTTP. */
  start?: unknown;
  /** A cue for an opening line once the session starts (the greeting). Omit to wait for the caller. */
  greeting?: string;
  /**
   * How long a handoff waits for a quiet moment (neither side talking, no new delegation) before going to the agent, so
   * a correction or cancel said right after the readback travels with the request. 0 sends at once.
   */
  holdMs?: number;
  /** The pace the session started with (1 is normal), for "talk faster" to step from. */
  speed?: number;
  /** The bot's name, for the exchange quoted in handoffs. */
  botName?: string;
  /** The caller's other bots, which the call can put them through to (with `host.transfer`). */
  bots?: string[];
  now?: () => number;
};

type Line = {
  who: "caller" | "assistant";
  text: string;
  at: number;
  lastAt: number;
  checked?: boolean;
  /** Where in the line a session that picked the call up began talking. */
  pickup?: number;
  /** Where the pick-up before that one began, and whether this one has been read against it yet. */
  earlier?: number;
  compared?: boolean;
  /** When its first and latest words were said in the session's own time, where the voice says. */
  startMs?: number;
  endMs?: number;
};

export const DEFAULT_HOLD_MS = 2000;
/** After this long since the latest addition, a held handoff goes as soon as the caller pauses, even mid-conversation. */
const MAX_HOLD_MS = 10_000;
/** The caller counts as mid-sentence for this long after their last transcribed words. */
const CALLER_PAUSE_MS = 700;
/** How soon a speaker's next words can still carry on their sentence after the other side cut in (transcript only). */
const LINE_GAP_MS = 2000;
/** How soon the rest of a sentence cut off mid-phrase arrives when it's the same stretch of speech. */
const CUT_GAP_MS = 800;
/** A pause this long within one side's speech starts a new stretch of it (worth a space if the words don't bring one). */
const NEW_SENTENCE_MS = 1500;
/** What a session taking over the call is told about results that came back before it (silently). */
const RECAP_NOTE =
  "Results that came back earlier on this call, before the line moved to you. The caller already heard them, and they count as results in this call: answer questions about that work from them, and don't repeat them unprompted.";
const RECAP_RESULTS = 6;
const RECAP_CHARS = 700;
/** A goodbye hangs up once the voice has been quiet this long. */
const GOODBYE_QUIET_MS = 1200;
/** Longest a hang-up waits for the voice's goodbye to finish. */
const HANGUP_MAX_MS = 15_000;
/** A caller line is settled (checked for a pace request) once no words have arrived for this long. */
const SETTLED_MS = 1200;
const TICK_MS = 100;
const REQUEST_MAX = 900;
const EXCHANGE_LINES = 8;
const EXCHANGE_MAX = 1600;

/** Starts the call note appended to a handoff (for the agent; the chat hides it, see withoutCallerWords). */
export const CALL_NOTE_PREFIX = "(From the live call";
/** Starts the note the half-duplex Live appended to handoffs; still hidden in older chats. */
export const CALLER_WORDS_PREFIX = "(The caller's own words, from speech-to-text";

/** A handoff as the caller should see it in the chat: without the note meant for the agent. */
export const withoutCallerWords = (text: string) => {
  const at = [CALL_NOTE_PREFIX, CALLER_WORDS_PREFIX]
    .map((prefix) => text.indexOf(`\n\n${prefix}`))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  return at === undefined ? text : text.slice(0, at);
};

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
/**
 * One line of plain text: spaces collapsed, curly apostrophes straightened (transcripts use both), and punctuation
 * spaced as written (speech-to-text gives "people ,and" and "thanks .Bye.").
 */
const tidy = (text: string) =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([,.!?;:])/g, "$1")
    .replace(/ ([—–])(?=[\p{L}\p{N}])/gu, "$1")
    .replace(/([,;:])(?=\p{L})/gu, "$1 ")
    .replace(/(\p{Ll})([.!?])(?=\p{Lu}\p{Ll})/gu, "$1$2 ")
    .trim();

const CALLER_BYE =
  /\b(bye|goodbye|good night|talk (to you )?(later|soon|tomorrow)|see (you|ya)|hang up|that'?s (all|it) for (now|today)|that'?s all|got(ta| to) go)\b/i;
/** A farewell, not words that sound like one inside a sentence ("I'll take care of that", "I see you have…"). */
const VOICE_BYE =
  /\b(bye|goodbye|talk (to you )?(soon|later)|take care(?! of\b)|have a (good|great|nice|lovely|wonderful) (one|day|night|evening|weekend|morning|afternoon|rest|time|trip))\b|\bsee (you|ya)( (later|soon|then|tomorrow|around|next time))?(?=\s*[.!,]|\s*$)/i;
/** A caller line that asks for something isn't a goodbye, whatever else is in it ("I gotta go to the dentist, can you…"). */
const ASKS = /\b(can|could|would|will) you\b|\bplease\b|\?\s*$/i;
/** A goodbye inside a request ("post 'bye for now' in the chat") isn't one. */
const REQUEST_VERB = /\b(post|send|tell|message|write|say|type|put|reply)\b/i;
/** Told to the voice as each delegation comes in, so its goodbye says where a pending result will be. */
const HANDOFF_NOTE =
  "Your agent is getting this request. If the caller leaves before its result comes back, tell them in your goodbye that it will be in the chat.";

/** A turn that revises what was just asked rather than asking for something new. */
const CORRECTION =
  /\b(wait|actually|instead|change (that|it)|scratch|cancel|never ?mind|not that|make it|sorry|correction|rather|i meant|hold on|don'?t|no,? (no|wait|not|make|change|it'?s))\b|^no\b/i;

/**
 * A voice line that only keeps the caller going ("Mm-hmm.") mid-request. "Got it", "okay" and "sure" acknowledge a
 * finished request, so the caller's next words are a new turn.
 */
const BACKCHANNEL = /^((m+-?hm+|uh-?huh|mhm|hmm+|mm+|go on)[.!,…]*\s*){1,2}$/i;

/** What a goodbye or a thank-you is made of; a line that's nothing else is small talk, not a task. */
const FAREWELL_WORDS =
  /\b(good ?bye|bye( bye| now| for now)?|good ?night|thanks?( you)?( so much| very much| a lot| again)?|cheers|that'?s (all|it|everything)( for (now|today))?|that'?ll be (all|it)|nothing else|(i'?m|we'?re) (done|good|all set)|see (you|ya)( later| soon| tomorrow)?|talk (to you )?(later|soon|tomorrow)|take care|have a (good|great|nice) (one|day|night|evening|weekend)|got(ta| to) go|(i )?(have|need) to (go|run)( now)?|i'?m off|actually|okay|ok|alright|all right|great|cool|perfect|awesome|sounds good|yeah|yes|no|nope|so|well|um|uh)\b/gi;

/** "Okay, that's everything, thanks. Bye." A voice can hand that off like a request; the agent has nothing to do. */
export const isFarewell = (text: string) => {
  const said = tidy(text);
  if (!said || words(said) > 14 || !(CALLER_BYE.test(said) || /\bthank/i.test(said))) return false;
  return words(said.replace(FAREWELL_WORDS, " ").replace(/[^\p{L}\p{N}\s]/gu, " ")) === 0;
};

/** What a progress question is made of; a turn that's nothing else asks about work already handed off. */
const STATUS_WORDS =
  /\b(how'?s (it|that) (going|coming( along)?)|how is (it|that) going|(is|was) (it|that) (done|there|up|posted|finished|in|sent)( yet| now)?|still waiting|any (news|update|word|luck|reply|response)( yet)?|what('?s| has) happened( so far)?|(has|have) ([\w'-]+ ){1,3}?(replied|responded|answered|written back|got(ten)? back)( yet)?|did ([\w'-]+ ){1,3}?(reply|respond|answer|write back|get back)( yet)?|did (it|that) (go up|post|go through|work|land)|what (exactly )?did you (post|send)|how many( of (those|them))? (are|have been) (done|posted|up|sent)|which ones?( of (those|them))? (are|is|have been) (done|posted|up|sent)|(has|have) (it|that|they) (posted|gone up|finished|landed|been posted)( yet)?|where are we( at)?( with (that|it|those))?|status( update)?)\b/gi;
const STATUS_FILLER = /\b(tell me|exactly|yet|now|so|okay|ok|and|well|then)\b/gi;

/** "How's it going?", "Is it done now?" A voice can hand that off like a request; it's answered from the results. */
export const isStatusCheck = (text: string) => {
  const said = tidy(text);
  if (!said || words(said) > 14) return false;
  const asked = said.replace(STATUS_WORDS, " ");
  if (asked === said) return false;
  return words(asked.replace(STATUS_FILLER, " ").replace(/[^\p{L}\p{N}\s]/gu, " ")) === 0;
};

/** The caller asking for nothing to happen yet, and the go-ahead that lifts it. */
const WAIT =
  /\b((don'?t|do not) (do|post|send|start|change|touch) (anything|it|that|this) yet|thinking out loud|wait until I say)\b|(^|[.!?,;]\s*)((and|but|so|no|okay|ok|well),? )*(still (don'?t|do not)(?= (do|post|send|start|change|touch)\b|\s*[.!?,;]|\s*$)|not yet\b|((let'?s|please|just) )*hold off\b)/gi;
const GO = /\b(go ahead|go for it|do it( now)?|now (post|send|do)|you can (post|send|do) it|okay,? (post|send) it|post it now|send it now)\b/gi;

/**
 * "Don't do anything yet, I'm thinking out loud…" handed off as if it were a request: the agent must not act on it.
 * Only as the caller's own instruction, at the start of a clause: "email Sam that the build is not yet ready" and "I
 * still don't have the report" are requests.
 */
export const saysWait = (text: string) => {
  const said = tidy(text);
  const lastWait = [...said.matchAll(WAIT)].at(-1)?.index ?? -1;
  if (lastWait < 0) return false;
  const lastGo = [...said.matchAll(GO)].at(-1)?.index ?? -1;
  return lastGo < lastWait;
};

/** Asks about something said or shared before: a value, a decision, what someone said. */
const RECALL =
  /\b(remind me|do you (remember|recall)|(did|have|had) (i|we|you) (ever )?(tell|told|give|gave|send|sent|say|said|mention|mentioned|share|shared|post|posted|ask|asked|decide|decided|agree|agreed|pick|picked|choose|chose)|(i|we|you) (told|gave|sent|said|mentioned|shared|posted|asked|decided|agreed|picked|chose|saved)|what (was|were)|what('?s| is| are) (my|our))\b/i;
/** Asks for something to be done (with the value, maybe): that's the agent's, even when it refers back. */
const ACTION =
  /(^|[.,;!?]\s*|\b(please|can you|could you|would you|will you|and|then|now)\s+)(post|send|message|write|put|reply|book|schedule|create|add|delete|remove|change|update|set|cancel|buy|order|email|text|forward|share|tell (?!me\b)|remind (?!me\b))/i;

/** "What was the gate code I gave you last week?" Answered from the chat history; a request that uses it isn't. */
export const isRecallQuestion = (text: string) => {
  const said = tidy(text);
  return RECALL.test(said) && !ACTION.test(said);
};

/**
 * Asking to be put through to someone: "put me through to", "transfer me to", "let me talk to". The caller or the call
 * moves, not work: "pass this to Atlas" is a request for the agent.
 */
const TRANSFER =
  /\b((put|patch|transfer|connect|switch|hand|pass) (me|us|this call|the call)( (back|over|across))? (through )?(to|with|over to)|(let me|can i|could i|i want to|i'd like to|i need to) (talk|speak) (to|with)|(get|bring) [\w' ]{0,12}on the (line|call))\b/i;

/**
 * The voice telling the caller the call is moving, as it happens: "Putting you through to Atlas now.", "I'll connect
 * you with Atlas." What follows "to" is who.
 */
const PUTTING_THROUGH =
  /\b(?:(?:putting|patching|transferring|connecting|switching|handing|passing)|(?:i['’]ll|i will|let me|i['’]m going to|i am going to)(?: just| now| go ahead and)? (?:put|patch|transfer|connect|switch|hand|pass)) you(?: (?:back|over|across|through|on))* (?:to|with) (.+)/i;
/** A sentence that talks about moving the call without doing it: an offer, a refusal, a plan, a question. */
const NOT_MOVING =
  /\?\s*$|\b(can['’]?t|cannot|couldn['’]?t|won['’]?t|wouldn['’]?t|isn['’]?t|aren['’]?t|don['’]?t|not|unable|before|after|once|if|unless|when|whether|should|shall|want|would)\b/i;

/** The bot (one of `bots`) a line of the voice's says the call is moving to right now, or null. */
export function putThroughTo(text: string, bots: readonly string[]): string | null {
  const plain = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  for (const sentence of tidy(text).split(/(?<=[.!?…])\s+/)) {
    const told = PUTTING_THROUGH.exec(sentence);
    if (!told || NOT_MOVING.test(sentence)) continue;
    const who = ` ${plain(told[1]!)} `;
    // The longest name that fits, so "Atlas Two" isn't taken for "Atlas".
    const named = bots.filter((b) => plain(b) && who.startsWith(` ${plain(b)} `)).sort((a, b) => b.length - a.length)[0];
    if (named) return named;
  }
  return null;
}
/** How long the voice's "putting you through" may stand with no handoff behind it before the call moves anyway. */
const PUT_THROUGH_MS = 1500;

/** The bot a turn asks to be put through to (one of `bots`, named in the turn), or null. */
export function transferTarget(text: string, bots: readonly string[]): string | null {
  const said = tidy(text);
  if (!TRANSFER.test(said)) return null;
  const lower = ` ${said.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  const named = bots.filter((b) => {
    const name = b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return name && lower.includes(` ${name} `);
  });
  // The longest name wins ("Atlas Two" over "Atlas").
  return named.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Introduces chat history matches for a question the voice handed off. */
const HISTORY_NOTE =
  "From the chat history, the messages matching what the caller just asked, newest first (the newest is the latest word). Answer them now from these, with the exact values, as something you both know, and never mention searching. If none of these answers it, delegate the question to your agent instead, without saying nothing turned up:";
/** Longest a history search may take before the question goes to the agent instead. */
const SEARCH_TIMEOUT_MS = 2500;
/** A history search (the voice's own tool) that turned up nothing. */
const SEARCH_MISS =
  "Nothing in the chat history matched. Don't say so, and don't say you don't have it: hand the question to your agent with send_task now, which has more places to look.";

const FASTER = /\b(talk|speak|go|read)\b[^.?!]{0,24}\b(faster|quicker)\b|\bspeed (it )?up\b|\bpick up the pace\b/i;
const SLOWER = /\b(talk|speak|go|read)\b[^.?!]{0,24}\b(slower|more slowly)\b|\bslow (it )?down\b/i;
const NORMAL = /\b(normal|regular|usual) (speed|pace)\b/i;
/** A turn that only asks for another pace: the call handles it, so there's nothing in it for the agent. */
const isPaceAsk = (said: string) =>
  words(said) <= 16 && !REQUEST_VERB.test(said) && (FASTER.test(said) || SLOWER.test(said) || NORMAL.test(said));

export class LiveSession {
  private lines: Line[] = [];
  private lastCallerAt = 0;
  private lastAssistantAt = 0;
  /** The call is being put through to another bot. */
  private moving = false;
  /** The voice's words as of this moment have been weighed as a "putting you through". */
  private weighedAt = -1;
  /** When the voice was last audible (its words are transcribed a little ahead of the sound). */
  private lastHeardVoiceAt = 0;
  /** When the caller's mic last picked up speech (ahead of the transcript). */
  private lastCallerSoundAt = 0;
  /**
   * `line`: the caller's latest line when the delegation came (the turn it was for), -1 if none. `request`: the voice's
   * own wording of the job, when its API gives one.
   */
  private held: { id: string; at: number; line: number; request?: string }[] = [];
  /** Turns (by their first line) whose question was looked up in the chat history; asked again, it goes to the agent. */
  private searched = new Set<number>();
  /** How far handoffs have quoted the transcript: lines before `line` fully, line `line` up to `chars`. */
  private quoted = { line: 0, chars: 0 };
  /** Delegations handed to the agent whose result hasn't come back. */
  private awaiting: string[] = [];
  /** Delegations from a session before a reconnect: the current one doesn't know them. */
  private stale = new Set<string>();
  /** The results told to the caller so far, so a new session taking over the call knows what came back. */
  private delivered: string[] = [];
  /** A new session took over: catch it up on those once it starts. */
  private recap = false;
  /** A new session took over: its first words start a new stretch of the voice's speech, wherever the old one stopped. */
  private newVoice = false;
  /** Results and context that came in while the line was down or not up yet: sent once a session is there to hear them. */
  private waiting: { text: string; spoken: boolean }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private playEnd = 0;
  /** When the voice hung up with its end-call tool: the call ends once it's quiet. */
  private hangupAt = 0;
  private speed: number;
  private started = false;
  private closing = false;
  private closed = false;
  private readonly now: () => number;
  private onStarted: () => void = () => {};
  /** Resolves once the session has started (rejects if the connection fails first); a reconnect makes a new one. */
  opened!: Promise<void>;

  constructor(
    private socket: LiveSocket,
    private protocol: LiveProtocol,
    private host: LiveHost,
    private options: LiveSessionOptions = {}
  ) {
    this.now = options.now ?? (() => performance.now());
    this.speed = options.speed ?? 1;
    this.attach(socket, options.greeting);
  }

  /**
   * The connection dropped (or the session hit its time limit) and a new session picked the call up, started with this
   * call's transcript: carry on over `socket`, cued with `cue`. Held handoffs stay held and go when it's quiet again;
   * results for handoffs made before the drop reach the new session as general context.
   */
  reconnect(socket: LiveSocket, cue?: string, options: { fresh?: boolean } = {}) {
    if (this.closing) return;
    this.socket = socket;
    this.started = false;
    this.closed = false;
    // Its time starts over: what was said before is placed by when it arrived.
    for (const line of this.lines) line.startMs = line.endMs = undefined;
    // A new session doesn't know the old one's delegations or open tool calls; a reattached one still does.
    if (options.fresh !== false) {
      for (const id of [...this.awaiting, ...this.held.map((h) => h.id)]) this.stale.add(id);
      this.awaiting = [];
      this.protocol.reset?.();
      this.recap = this.delivered.length > 0;
      this.newVoice = true;
    }
    this.playEnd = 0;
    this.attach(socket, cue);
  }

  /** Ends the current session at the voice's end before a new one replaces it (a voice switch), keeping the call. */
  retire() {
    if (this.closed || this.closing || !this.isOpen()) return;
    const events = this.protocol.close();
    for (const event of events) {
      this.host.frame?.("out", event);
      this.socket.send(JSON.stringify(event));
    }
  }

  private attach(socket: LiveSocket, cue: string | undefined) {
    let resolveOpened!: () => void;
    let rejectOpened!: (error: Error) => void;
    this.opened = new Promise((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    // A call that never started is reported through `opened` to whoever awaits it, not as an unhandled rejection.
    this.opened.catch(() => {});
    // A replaced connection's late events are ignored.
    const current = () => this.socket === socket;
    this.onStarted = () => {
      resolveOpened();
      // Before the cue, so what it says first already knows them.
      if (this.recap) {
        this.recap = false;
        this.send(this.protocol.think(`${RECAP_NOTE}\n${this.delivered.slice(-RECAP_RESULTS).map((r) => `- ${r}`).join("\n")}`, null));
      }
      if (cue) this.send(this.protocol.instruct(cue));
      for (const item of this.waiting.splice(0)) item.spoken ? this.deliver(item.text) : this.note(item.text);
    };
    const onOpen = () => {
      if (!current()) return;
      if (this.options.start) this.send([{ type: "session.start", session: this.options.start }]);
      // Some voices send no start event over WebRTC: the open event channel is the start.
      if (this.protocol.startsOnOpen) this.onEvent({ type: "started" });
    };
    if (this.isOpen()) onOpen();
    else socket.addEventListener("open", onOpen);
    socket.addEventListener("error", () => rejectOpened(new Error("Live connection error")));
    socket.addEventListener("message", (event) => {
      if (!current()) return;
      let message: unknown;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      this.host.frame?.("in", message);
      try {
        for (const e of this.protocol.parse(message)) this.onEvent(e);
        // A tool call can be answerable right away (an update was waiting for it).
        this.send(this.protocol.due(this.now()));
      } catch (error) {
        this.host.error?.(`event: ${(error as Error).message}`);
      }
    });
    socket.addEventListener("close", () => {
      if (!this.started) rejectOpened(new Error("Live connection closed before the session started"));
      if (!current()) return;
      this.stopTimer();
      if (!this.closed && !this.closing) this.host.closed?.("connection_lost");
      this.closed = true;
    });
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** Caller audio on a WebSocket transport, base64 PCM16 24 kHz mono. */
  appendAudio(base64: string) {
    if (this.closed || !this.isOpen() || !this.started) return;
    this.socket.send(JSON.stringify(this.protocol.audio(base64)));
  }

  /** Something the agent did or said (a result, a teammate's reply relayed): the voice tells the caller. */
  deliver(text: string) {
    if (this.closing) return;
    if (!this.ready()) {
      this.waiting.push({ text, spoken: true });
      return;
    }
    // A single outstanding handoff is what this answers; with several, it's general context the voice matches up, and
    // it settles the oldest, so the one left over still gets its result as its own.
    const delegation = this.awaiting.length === 1 ? this.awaiting[0]! : null;
    this.awaiting.shift();
    this.delivered.push(text.length > RECAP_CHARS ? `${text.slice(0, RECAP_CHARS)}…` : text);
    this.send(this.protocol.speak(text, delegation));
  }

  /** The caller picked a pace in settings during the call: it applies from now on. */
  setSpeed(value: number) {
    if (this.closed || value === this.speed) return;
    this.pace(value);
  }

  /** The caller muted or unmuted their mic (the host also stops sending it). */
  mute(muted: boolean) {
    this.send(this.protocol.mute(muted));
  }

  /** Context the voice should know without saying anything now (what the caller typed, replies they can read). */
  note(text: string) {
    if (this.closing) return;
    if (!this.ready()) {
      this.waiting.push({ text, spoken: false });
      return;
    }
    this.send(this.protocol.think(text, null));
  }

  /** A session is up to hear what's sent. Between a dropped line and the session that picks the call up, none is. */
  private ready() {
    return this.started && !this.closed && this.isOpen();
  }

  /**
   * The call so far, caller and assistant lines in order (for the call bar and the notes posted after the call). Both
   * sides talk at once, so one sentence can arrive in pieces around the other side's words ("…send me the" / "Mm-hmm." /
   * "list here"): a piece that carries on a sentence joins it.
   */
  transcript(): LiveTranscriptLine[] {
    const merged: { who: Line["who"]; text: string; lastAt: number; endMs?: number }[] = [];
    for (const line of this.lines) {
      const text = line.text.trim();
      if (!text) continue;
      let own = -1;
      for (let i = merged.length - 1; i >= 0; i--)
        if (merged[i]!.who === line.who) {
          own = i;
          break;
        }
      const prior = merged[own];
      const between = merged.slice(own + 1);
      // How long after that side's last words these began: for the caller by the session's own time where the voice
      // gives it (their speech is heard as it happens, so a line that held the words up doesn't part "…seven plus"
      // from "five?"); else by when they arrived.
      const gap = !prior
        ? 0
        : line.who === "caller" && line.startMs !== undefined && prior.endMs !== undefined
          ? line.startMs - prior.endMs
          : line.at - prior.lastAt;
      const joins =
        prior &&
        (own === merged.length - 1 ||
          !/[\p{L}\p{N}]/u.test(text) ||
          (gap < CUT_GAP_MS && !/[.!?…]["”')\]]*$/.test(prior.text)) ||
          (gap < LINE_GAP_MS && (/^[a-z—–,;:)]/.test(text) || between.every((l) => BACKCHANNEL.test(tidy(l.text))))));
      if (joins) {
        prior.text += /^[—–,;:.!?…)]/.test(text) || /[—–(]$/.test(prior.text) ? text : ` ${text}`;
        prior.lastAt = line.lastAt;
        prior.endMs = line.endMs;
      } else merged.push({ who: line.who, text, lastAt: line.lastAt, endMs: line.endMs });
    }
    // The end of a sentence that arrived too late to join it ("." then "Goodbye.") doesn't open a line with its full stop.
    return merged
      .map(({ who, text }) => ({ who, text: tidy(text).replace(/^[.,;:!?]+\s*/, "") }))
      .filter((l) => l.text);
  }

  /** Whether the assistant is audible (the host's measurement, else modeled from WebSocket audio). */
  speaking(): boolean {
    return this.host.speaking ? this.host.speaking() : this.now() < this.playEnd;
  }

  /** Hang up. Resolves once any held handoffs have gone to the agent (hanging up never drops work asked for). */
  close(): Promise<void> {
    const released = this.releaseHeld();
    this.stopTimer();
    if (!this.closed && !this.closing) {
      this.closing = true;
      this.send(this.protocol.close());
      // Give the far end a moment to finalize (session.closed) before dropping the connection.
      setTimeout(() => this.drop(), 1000);
    }
    return released;
  }

  private drop() {
    this.closed = true;
    try {
      this.socket.close();
    } catch {}
  }

  private isOpen() {
    return this.socket.readyState === 1 || this.socket.readyState === "open";
  }

  private send(events: object[]) {
    if (this.closed || !this.isOpen()) return;
    for (const event of events) {
      this.host.frame?.("out", event);
      this.socket.send(JSON.stringify(event));
    }
  }

  private onEvent(event: LiveEvent) {
    switch (event.type) {
      case "started":
        if (this.started) return;
        this.started = true;
        this.onStarted();
        return;
      case "transcript":
        this.heard(
          event.who,
          event.delta,
          event.startMs !== undefined && event.endMs !== undefined ? { startMs: event.startMs, endMs: event.endMs } : undefined
        );
        return;
      case "audio": {
        const ms = (Math.floor((event.base64.length * 3) / 4) / 2 / 24_000) * 1000;
        this.playEnd = Math.max(this.now(), this.playEnd) + ms;
        this.lastAssistantAt = this.now();
        this.host.playAudio?.(event.base64);
        return;
      }
      case "delegation": {
        const line = this.lastCallerLine();
        const start = this.turnStart(line);
        const said = tidy(
          this.lines
            .slice(Math.max(start, 0), line + 1)
            .filter((l) => l.who === "caller")
            .map((l) => l.text)
            .join(" ")
        );
        const farewell = isFarewell(said);
        // "Put me through to Atlas": the call moves to that bot; nothing for this one's agent.
        const target = this.host.transfer && this.options.bots?.length ? transferTarget(said, this.options.bots) : null;
        if (target) {
          // Already on its way there (the voice said so before handing it off): the call moves once.
          if (this.moving) return;
          void this.releaseHeld(start);
          void this.transfer(event.id, target);
          return;
        }
        const last = this.held.at(-1);
        // A new request (a later turn that isn't a correction) sends what's held first, so separate tasks don't wait on
        // each other; a correction joins what it corrects. A goodbye sends it at once: the caller is leaving.
        if (last && line > last.line && start > last.line && (farewell || !CORRECTION.test(said))) void this.releaseHeld(start);
        if (this.host.search && line >= 0 && !this.searched.has(start) && !isStatusCheck(said) && isRecallQuestion(said)) {
          this.searched.add(start);
          void this.recall(event.id, line, said);
          return;
        }
        this.held.push({ id: event.id, at: this.now(), line, ...(event.request?.trim() ? { request: event.request.trim() } : {}) });
        if (!farewell && !isStatusCheck(said) && !saysWait(said))
          this.send(this.protocol.think(HANDOFF_NOTE, event.id));
        if ((this.options.holdMs ?? DEFAULT_HOLD_MS) <= 0) void this.releaseHeld();
        return;
      }
      case "search":
        void this.lookUp(event.id, event.query);
        return;
      case "hangup":
        this.hangupAt ||= this.now();
        return;
      case "transfer":
        void this.transfer(event.id, event.bot);
        return;
      case "closed":
        this.stopTimer();
        if (!this.closing) this.host.closed?.(event.reason);
        this.closed = true;
        return;
      case "error":
        this.host.error?.(`${event.code ? `${event.code}: ` : ""}${event.message}`.slice(0, 300));
        return;
    }
  }

  private heard(who: Line["who"], delta: string, said?: { startMs: number; endMs: number }) {
    // A space that only ends an utterance (Gemini) joins that side's line; after the other side spoke it's no line of
    // its own, or it would pass for the caller's latest turn.
    if (!delta.trim() && this.lines.at(-1)?.who !== who) return;
    const now = this.now();
    if (who === "caller") this.lastCallerAt = now;
    else this.lastAssistantAt = now;
    const last = this.lines.at(-1);
    const newVoice = who === "assistant" && this.newVoice;
    if (who === "assistant") this.newVoice = false;
    // A session's first words after a drop that the next drop cut off ("Sorry, the line") give way to the next
    // session's: a line that drops three times in a row reads as one pick-up, not three starts of one.
    if (newVoice && last?.who === who && last.pickup !== undefined && !/[.!?…]["”')\]]*\s*$/.test(last.text)) {
      last.text = last.text.slice(0, last.pickup);
      if (this.quoted.line === this.lines.length - 1) this.quoted.chars = Math.min(this.quoted.chars, last.text.length);
    }
    // The other side can answer before the last words of a turn are written down ("…say the word" / "Banana." /
    // "banana."), which leaves those words as the newest line. What the same side says after a long pause is a new
    // turn, not more of the one the other side already answered.
    const before = this.lines.at(-3);
    // The caller's pauses are read in the session's own time where the voice gives it, as in transcript().
    const heardAt = who === "caller" ? said : undefined;
    const tail =
      !newVoice &&
      last?.who === who &&
      before?.who === who &&
      (last.startMs !== undefined && before.endMs !== undefined && who === "caller"
        ? last.startMs - before.endMs
        : last.at - before.lastAt) < LINE_GAP_MS &&
      (heardAt && last.endMs !== undefined ? heardAt.startMs - last.endMs : now - last.lastAt) > LINE_GAP_MS;
    if (last?.who === who && !tail) {
      // A new sentence from the same side can start with no space ("…brisk." then "It's in the chat"), as can a new
      // voice taking over mid-sentence ("…in the chat" then "My voice is a little different now").
      // How long this side said nothing before these words: by the session's own time where the voice gives it, since
      // a line that held the words up doesn't make a pause ("T", two seconds late, "welve."); else by their arrival.
      const pause = said && last.endMs !== undefined ? said.startMs - last.endMs : now - last.lastAt;
      const gap =
        !/\s$/.test(last.text) &&
        /^[\p{L}\p{N}]/u.test(delta) &&
        (newVoice || (/[.!?…]$/.test(last.text) && /^\p{Lu}/u.test(delta)) || pause > NEW_SENTENCE_MS);
      if (newVoice) {
        // A pick-up that was cut off has already given way: the one before it is the one to read this against.
        if (last.pickup !== undefined && last.pickup < last.text.length) last.earlier = last.pickup;
        last.compared = false;
        last.pickup = last.text.length;
      }
      last.text += gap ? ` ${delta}` : delta;
      last.lastAt = now;
      last.endMs = said?.endMs;
      last.checked = false;
      this.samePickup(last, this.lines.length - 1);
    } else
      this.lines.push({
        who,
        text: delta.trimStart(),
        at: now,
        lastAt: now,
        ...(newVoice ? { pickup: 0 } : {}),
        ...(said ? { startMs: said.startMs, endMs: said.endMs } : {}),
      });
    this.host.heard?.(this.transcript());
  }

  /**
   * A line that drops again and again is picked up again and again, each session saying it's back before anyone has
   * said anything else: a pick-up that opens with all the one before it said ("I'm back." / "I'm back—the list is…")
   * takes its place, so the transcript reads as one pick-up. One that said more than that stays.
   */
  private samePickup(line: Line, index: number) {
    if (line.compared || line.earlier === undefined || line.pickup === undefined) return;
    const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const was = words(line.text.slice(line.earlier, line.pickup));
    const now = words(line.text.slice(line.pickup));
    if (now.length < was.length && was.startsWith(now)) return;
    if (now === was || now.startsWith(`${was} `)) {
      const cut = line.pickup - line.earlier;
      line.text = line.text.slice(0, line.earlier) + line.text.slice(line.pickup);
      line.pickup = line.earlier;
      if (this.quoted.line === index && this.quoted.chars > line.pickup)
        this.quoted.chars = Math.max(line.pickup, this.quoted.chars - cut);
      line.earlier = undefined;
    }
    line.compared = true;
  }

  private tick() {
    if (this.closed) return;
    const now = this.now();
    this.send(this.protocol.due(now));
    if (this.speaking()) this.lastHeardVoiceAt = now;
    if (this.host.callerSpeaking?.()) this.lastCallerSoundAt = now;
    // Held handoffs go once both sides have been quiet for the hold since the latest addition (so a correction said
    // just after the voice's readback goes with them), or once they've waited long enough and the caller pauses.
    if (this.held.length) {
      const holdMs = this.options.holdMs ?? DEFAULT_HOLD_MS;
      const callerQuiet = now - Math.max(this.lastCallerAt, this.lastCallerSoundAt);
      const voiceQuiet = now - Math.max(this.lastAssistantAt, this.lastHeardVoiceAt);
      const latest = now - this.held.at(-1)!.at;
      const quiet = callerQuiet >= holdMs && voiceQuiet >= holdMs && latest >= holdMs;
      // By transcript only, so a noisy room can't hold work forever. Still a full hold's pause: gpt-live's transcript
      // often stops for most of a second between two sentences of one turn, and going there splits the turn in two.
      const overdue = latest >= MAX_HOLD_MS && now - this.lastCallerAt >= holdMs;
      // A voice that answers progress questions, goodbyes and pace asks itself sends no delegation for them, so nothing
      // else would send what's held before the next quiet moment. Such a turn adds nothing to the request: send it up
      // to there.
      const next = this.nextTurn(this.held.at(-1)!.line);
      const movedOn =
        next &&
        now - next.lastAt >= CALLER_PAUSE_MS &&
        (isStatusCheck(next.said) || isFarewell(next.said) || isPaceAsk(next.said));
      if (movedOn) void this.releaseHeld(next.start);
      else if (quiet || overdue) void this.releaseHeld();
    }
    // The voice told the caller it's putting them through and handed nothing off (it does, now and then, and the
    // caller would wait on a line that never moves). They asked for that bot and were told: the call moves.
    // Weighed once per thing the voice says, when it has stood for a moment.
    if (
      this.host.transfer &&
      this.options.bots?.length &&
      !this.moving &&
      this.weighedAt !== this.lastAssistantAt &&
      now - this.lastAssistantAt >= PUT_THROUGH_MS
    ) {
      this.weighedAt = this.lastAssistantAt;
      // As sentences, not raw fragments: the caller's last word often lands after the voice has begun its line, which
      // leaves both in pieces.
      const lines = this.transcript();
      let at = lines.length - 1;
      while (at >= 0 && lines[at]!.who !== "assistant") at--;
      const target = at >= 0 ? putThroughTo(lines[at]!.text, this.options.bots) : null;
      // What the caller asked just before it (a "thanks" said over the voice's line changes nothing).
      let line = at - 1;
      while (line >= 0 && lines[line]!.who !== "caller") line--;
      if (target && line >= 0 && transferTarget(lines[line]!.text, this.options.bots) === target) {
        this.moving = true;
        this.host.transfer(target).catch(() => (this.moving = false));
      }
    }
    // A caller line that has settled: did they ask for another pace?
    for (const line of this.lines) {
      if (line.who !== "caller" || line.checked || now - line.lastAt < SETTLED_MS) continue;
      line.checked = true;
      this.checkPace(line.text);
    }
    // The voice hung up (its tool), or the goodbyes were said: end once its goodbye has played out.
    const hungUp =
      this.hangupAt > 0 &&
      ((now - Math.max(this.lastAssistantAt, this.lastHeardVoiceAt, this.hangupAt) >= GOODBYE_QUIET_MS && !this.speaking()) ||
        now - this.hangupAt >= HANGUP_MAX_MS);
    if (hungUp || (this.saidGoodbye() && now - this.lastAssistantAt >= GOODBYE_QUIET_MS && !this.speaking())) {
      this.stopTimer();
      this.host.ended?.();
    }
  }

  /** The caller said goodbye, the voice said it back, and nobody has said anything since. */
  private saidGoodbye(): boolean {
    // As sentences, not raw fragments: the caller's final "." often lands after the voice's goodbye has begun.
    const lines = this.transcript();
    const last = lines.at(-1);
    const before = lines.at(-2);
    if (!last || !before || last.who === before.who) return false;
    const bye = (said: string) =>
      CALLER_BYE.test(said) && words(said) <= 14 && !REQUEST_VERB.test(said) && !ASKS.test(said);
    // Either order: "…bye" then the voice's goodbye, or "thanks", the voice's goodbye, then just "bye" back.
    const goodbyes =
      last.who === "assistant"
        ? bye(tidy(before.text)) && VOICE_BYE.test(last.text)
        : VOICE_BYE.test(before.text) && CALLER_BYE.test(tidy(last.text)) && isFarewell(last.text);
    return goodbyes && this.now() - this.lastCallerAt >= GOODBYE_QUIET_MS;
  }

  private checkPace(text: string) {
    const said = tidy(text);
    if (words(said) > 16) return;
    const change = NORMAL.test(said) ? "normal" : FASTER.test(said) ? "faster" : SLOWER.test(said) ? "slower" : null;
    if (!change) return;
    const next = nextLiveSpeed(this.speed, change);
    if (next === this.speed) return;
    this.host.speed?.(next);
    this.pace(next);
  }

  private pace(next: number) {
    this.speed = next;
    const label = LIVE_SPEEDS.find((s) => s.value === next)?.label.toLowerCase() ?? `${next}x`;
    this.send(
      this.protocol.think(
        `${livePace(next) ?? "The caller wants your normal pace again."} Keep this pace for the rest of the call (it's saved as "${label}" for later calls too).`,
        null
      )
    );
  }

  /**
   * A question about something said before: the chat history's matches go straight to the voice, which answers from
   * them in a second or two. With no match, or if the voice hands the question off again, it goes to the agent, which
   * has more places to look.
   */
  private async recall(id: string, line: number, question: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SEARCH_TIMEOUT_MS)));
    const result = await Promise.race([this.host.search!(question).catch(() => null), timeout]);
    clearTimeout(timer);
    if (this.closed || this.closing) return;
    if (result?.found) {
      this.send(this.protocol.speak(`${HISTORY_NOTE}\n${result.text}`, this.current(id)));
      return;
    }
    this.held.push({ id, at: this.now(), line });
    this.send(this.protocol.think(HANDOFF_NOTE, this.current(id)));
  }

  /** The voice searched the chat history itself (a tool call): the matches, or word to hand the question off. */
  private async lookUp(id: string, query: string) {
    const result = query.trim() && this.host.search ? await this.withTimeout(this.host.search(query)) : null;
    if (this.closed || this.closing) return;
    this.send(
      this.protocol.answer(
        id,
        GEMINI_TOOLS.searchHistory,
        result?.found
          ? { found: result.found, matches: `${HISTORY_NOTE}\n${result.text}` }
          : { found: 0, note: SEARCH_MISS }
      )
    );
  }

  /**
   * Put the caller through to another bot: asked with the voice's tool (Gemini), or handed off as a request that names
   * one (gpt-live, which has no tools). The host moves the call once the voice's line has played.
   */
  private async transfer(id: string, bot: string) {
    const tool = this.protocol.provider === "gemini";
    const reply = (result: Record<string, unknown>, note: string) =>
      this.send(tool ? this.protocol.answer(id, GEMINI_TOOLS.transferCall, result) : this.protocol.skip(note, this.current(id)));
    if (!this.host.transfer) {
      reply({ error: "Transfers aren't available on this call." }, "Transfers aren't available on this call: tell the caller.");
      return;
    }
    try {
      this.moving = true;
      const name = await this.host.transfer(bot);
      const note = `Say in one short line that you're putting them through to ${name}. Nothing else.`;
      reply({ transferred_to: name, note }, note);
    } catch (error) {
      this.moving = false;
      const message = (error as Error).message;
      reply({ error: message }, `That transfer didn't go through: ${message} Tell the caller.`);
    }
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SEARCH_TIMEOUT_MS)));
    const result = await Promise.race([promise.catch(() => null), timeout]);
    clearTimeout(timer);
    return result;
  }

  /** A delegation ID the session knows, or null for one from before a reconnect (context goes in session-wide). */
  private current(id: string): string | null {
    return this.stale.has(id) ? null : id;
  }

  /** Sends what's held as one request, quoting the transcript up to line `end` (a new request starts there). */
  private releaseHeld(end = this.lines.length): Promise<void> {
    const batch = this.held.splice(0);
    if (!batch.length) return Promise.resolve();
    const request = this.request(batch, end);
    const last = this.current(batch.at(-1)!.id);
    // The batch goes as one request under its latest delegation; a voice waiting on the earlier ones is told so.
    if (!this.closed && !this.closing)
      for (const h of batch.slice(0, -1)) {
        const id = this.current(h.id);
        if (id) this.send(this.protocol.merged?.(id) ?? []);
      }
    if (typeof request !== "string") {
      if (!this.closed && !this.closing)
        this.send(
          this.protocol.skip(
            request.skipped === "status"
              ? "That was a question about progress, not a new request, so nothing was handed off. Answer it from the agent updates you have; if a result hasn't come back yet, say it's still in progress."
              : request.skipped === "wait"
                ? "The caller said not to do anything yet, so nothing was handed off. Answer what they asked, and delegate only once they say to go ahead."
                : request.skipped === "repeat"
                  ? "Nothing new to hand off: the caller hasn't asked for anything since your agent got their last request. Its result will arrive as an agent update; until then, it's still in progress."
                  : "Nothing to hand off there: the caller is only saying thanks or goodbye.",
            last
          )
        );
      return Promise.resolve();
    }
    if (last) this.awaiting.push(last);
    return this.host
      .delegate(
        request,
        batch.map((h) => h.id)
      )
      .then(() => {
        if (!this.closed && !this.closing)
          this.send(this.protocol.think("Your agent has the request now, but it isn't done yet: only an agent update saying so means it is.", last));
      })
      .catch((error) => {
        this.deliver(`Agent update: the handoff failed (${(error as Error).message}). Tell the caller.`);
      });
  }

  /**
   * The request for the agent: the caller's words in the turn the delegation was for, plus what they said during the
   * hold, plus the recent exchange so the agent knows what "that code" or "the second one" means. Skipped when the
   * caller said nothing new since the last handoff, or only thanks or goodbye, a question about progress, or not to
   * act yet.
   */
  private request(
    batch: { line: number; request?: string }[],
    end: number
  ): string | { skipped: "farewell" | "status" | "wait" | "repeat" } {
    const fresh = this.unquoted(this.turnStart(batch[0]!.line), end);
    let main = tidy(
      fresh
        .filter((l) => l.who === "caller")
        .map((l) => l.text)
        .join(" ")
    );
    // The voice handing off again with nothing new from the caller (gpt-live does when an update seems to leave the
    // request open): the agent already has it, and posting it again gets it done twice.
    // A request picked up mid-line (after what an earlier handoff quoted) can start with that sentence's end: ". Finalize it".
    main = main.replace(/^[\s.,;:!?…—–-]+/u, "");
    if (!main) return { skipped: "repeat" };
    if (isFarewell(main)) return { skipped: "farewell" };
    if (isStatusCheck(main)) return { skipped: "status" };
    if (saysWait(main)) return { skipped: "wait" };
    if (main.length > REQUEST_MAX) main = `…${main.slice(-REQUEST_MAX)}`;
    const bot = this.options.botName || "You";
    // Only up to `end`: the turn after it is the next request, and quoting it here gets it done twice.
    let exchange = this.lines
      .slice(0, end)
      .slice(-EXCHANGE_LINES)
      .map((l) => `${l.who === "caller" ? "Caller" : bot}: ${tidy(l.text)}`)
      .filter((l) => !l.endsWith(": "))
      .join("\n");
    if (exchange.length > EXCHANGE_MAX) exchange = `…${exchange.slice(-EXCHANGE_MAX)}`;
    const source = "The request above is the caller's own words, from speech-to-text, so a name or code may be misheard";
    const summed = batch
      .map((h) => h.request)
      .filter((r): r is string => !!r)
      .map((r) => `"${tidy(r).slice(0, REQUEST_MAX)}"`)
      .join(" then ");
    const summary = summed ? ` On the call, the job was summed up as ${summed}.` : "";
    return `${main}\n\n${CALL_NOTE_PREFIX}. ${source}.${summary} Where a value differs, go with what the caller said. They're listening, not reading: a result to look at (a picture, chart, table, map or long list) goes in the chat in its richest form, with one sentence on what it shows. The call already told them you're on it, so don't send an acknowledgement or a note that you've started: send the result, or a question or blocker you can't go on without. The latest exchange:\n${exchange})`;
  }

  /** The caller's next turn after line `line` (once the voice has replied to them, not just backchanneled), or null. */
  private nextTurn(line: number): { start: number; said: string; lastAt: number } | null {
    let replied = false;
    let start = -1;
    const said: string[] = [];
    let lastAt = 0;
    for (let i = line + 1; i < this.lines.length; i++) {
      const l = this.lines[i]!;
      if (l.who === "assistant") {
        if (BACKCHANNEL.test(tidy(l.text)) || this.continues(i + 1)) continue;
        if (start >= 0) break;
        replied = true;
      } else if (replied) {
        if (start < 0) start = i;
        said.push(l.text);
        lastAt = Math.max(lastAt, l.lastAt);
      }
    }
    return start < 0 ? null : { start, said: tidy(said.join(" ")), lastAt };
  }

  /**
   * A caller line that goes on with their previous one: the rest of a sentence whose transcript arrived after the voice
   * started answering (the caller's words lag their voice). It starts lowercase; a new utterance starts with a capital.
   */
  private continues(i: number): boolean {
    const l = this.lines[i];
    return l?.who === "caller" && /^[a-z]/.test(l.text.trim());
  }

  private lastCallerLine(): number {
    for (let i = this.lines.length - 1; i >= 0; i--) if (this.lines[i]!.who === "caller") return i;
    return -1;
  }

  /**
   * Where the caller's turn behind a delegation starts: its line, and lines before it that only a backchannel ("mm-hmm")
   * or a cut-off transcript split off. Earlier conversation isn't part of the request, and nothing before the last
   * handoff's quote is.
   */
  private turnStart(line: number): number {
    if (line < 0) return this.quoted.line;
    let start = line;
    for (let i = line - 1; i >= this.quoted.line; i--) {
      const l = this.lines[i]!;
      if (l.who === "assistant" && !BACKCHANNEL.test(tidy(l.text)) && !this.continues(i + 1)) break;
      if (l.who === "caller") start = i;
    }
    return Math.max(start, this.quoted.line);
  }

  /** What was said from line `from` on, past the last handoff's quote (a line still being spoken counts from there). */
  private unquoted(from: number, end = this.lines.length): Line[] {
    const fresh = this.lines
      .slice(from, end)
      .map((line, i) => (from + i === this.quoted.line ? { ...line, text: line.text.slice(this.quoted.chars) } : line));
    const last = this.lines.at(-1);
    if (end < this.lines.length) this.quoted = { line: end, chars: 0 };
    else this.quoted = last ? { line: this.lines.length - 1, chars: last.text.length } : { line: 0, chars: 0 };
    return fresh.filter((line) => line.text.trim());
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
