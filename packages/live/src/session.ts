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
 * driver; PCM16 24 kHz in events), with the protocol (OpenAI Live or ChatGPT voice) passed in.
 */
import { LIVE_SPEEDS, livePace, nextLiveSpeed } from "./config";
import type { LiveTranscriptLine } from "./messages";
import type { LiveEvent, LiveProtocol } from "./protocol";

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
  /** The caller asked for a different pace, to keep for later calls. */
  speed?(value: number): void;
  /** The call should hang up: the caller and the voice said goodbye. */
  ended?(): void;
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
  now?: () => number;
};

type Line = { who: "caller" | "assistant"; text: string; at: number; lastAt: number; checked?: boolean };

export const DEFAULT_HOLD_MS = 2000;
/** After this long since the latest addition, a held handoff goes as soon as the caller pauses, even mid-conversation. */
const MAX_HOLD_MS = 10_000;
/** The caller counts as mid-sentence for this long after their last transcribed words. */
const CALLER_PAUSE_MS = 700;
/** A goodbye hangs up once the voice has been quiet this long. */
const GOODBYE_QUIET_MS = 1200;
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
/** One line of plain text: spaces collapsed, curly apostrophes straightened (transcripts use both). */
const tidy = (text: string) => text.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();

const CALLER_BYE =
  /\b(bye|goodbye|good night|talk (to you )?(later|soon|tomorrow)|see (you|ya)|hang up|that'?s (all|it) for (now|today)|that'?s all|got(ta| to) go)\b/i;
const VOICE_BYE = /\b(bye|goodbye|talk (to you )?(soon|later)|take care|have a (good|great|nice)|see you)\b/i;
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
  /\b((don'?t|do not) (do|post|send|start|change|touch) (anything|it|that|this) yet|still don'?t|not yet|hold off|thinking out loud|wait until I say)\b/gi;
const GO = /\b(go ahead|go for it|do it( now)?|now (post|send|do)|you can (post|send|do) it|okay,? (post|send) it|post it now|send it now)\b/gi;

/** "Don't do anything yet, I'm thinking out loud…" handed off as if it were a request: the agent must not act on it. */
export const saysWait = (text: string) => {
  const said = tidy(text);
  const lastWait = [...said.matchAll(WAIT)].at(-1)?.index ?? -1;
  if (lastWait < 0) return false;
  const lastGo = [...said.matchAll(GO)].at(-1)?.index ?? -1;
  return lastGo < lastWait;
};

const FASTER = /\b(talk|speak|go|read)\b[^.?!]{0,24}\b(faster|quicker)\b|\bspeed (it )?up\b|\bpick up the pace\b/i;
const SLOWER = /\b(talk|speak|go|read)\b[^.?!]{0,24}\b(slower|more slowly)\b|\bslow (it )?down\b/i;
const NORMAL = /\b(normal|regular|usual) (speed|pace)\b/i;

export class LiveSession {
  private lines: Line[] = [];
  private lastCallerAt = 0;
  private lastAssistantAt = 0;
  /** When the voice was last audible (its words are transcribed a little ahead of the sound). */
  private lastHeardVoiceAt = 0;
  /** When the caller's mic last picked up speech (ahead of the transcript). */
  private lastCallerSoundAt = 0;
  /** `line`: the caller's latest line when the delegation came (the turn it was for), -1 if none. */
  private held: { id: string; at: number; text?: string; line: number }[] = [];
  /** How far handoffs have quoted the transcript: lines before `line` fully, line `line` up to `chars`. */
  private quoted = { line: 0, chars: 0 };
  /** Delegations handed to the agent whose result hasn't come back. */
  private awaiting: string[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private playEnd = 0;
  private speed: number;
  private started = false;
  private closing = false;
  private closed = false;
  private readonly now: () => number;
  private onStarted: () => void = () => {};
  readonly opened: Promise<void>;

  constructor(
    private socket: LiveSocket,
    private protocol: LiveProtocol,
    private host: LiveHost,
    private options: LiveSessionOptions = {}
  ) {
    this.now = options.now ?? (() => performance.now());
    this.speed = options.speed ?? 1;
    let resolveOpened!: () => void;
    let rejectOpened!: (error: Error) => void;
    this.opened = new Promise((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    // A call that never started is reported through `opened` to whoever awaits it, not as an unhandled rejection.
    this.opened.catch(() => {});
    this.onStarted = () => {
      resolveOpened();
      if (options.greeting) this.send(protocol.instruct(options.greeting));
    };
    const onOpen = () => {
      if (options.start) this.send([{ type: "session.start", session: options.start }]);
    };
    if (this.isOpen()) onOpen();
    else socket.addEventListener("open", onOpen);
    socket.addEventListener("error", () => rejectOpened(new Error("Live connection error")));
    socket.addEventListener("message", (event) => {
      let message: unknown;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      this.host.frame?.("in", message);
      try {
        for (const e of protocol.parse(message)) this.onEvent(e);
      } catch (error) {
        this.host.error?.(`event: ${(error as Error).message}`);
      }
    });
    socket.addEventListener("close", () => {
      if (!this.started) rejectOpened(new Error("Live connection closed before the session started"));
      this.stopTimer();
      if (!this.closed && !this.closing) this.host.closed?.("connection_lost");
      this.closed = true;
    });
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** Caller audio on a WebSocket transport, base64 PCM16 24 kHz mono. */
  appendAudio(base64: string) {
    if (this.closed || !this.isOpen() || !this.started) return;
    this.socket.send(JSON.stringify(this.protocol.audio(base64)));
  }

  /** Something the agent did or said (a result, a teammate's reply relayed): the voice tells the caller. */
  deliver(text: string) {
    if (this.closed) return;
    // A single outstanding handoff is what this answers; with several, it's general context the voice matches up.
    const delegation = this.awaiting.length === 1 ? this.awaiting[0]! : null;
    if (delegation) this.awaiting = [];
    this.send(this.protocol.speak(text, delegation));
  }

  /** Context the voice should know without saying anything now (what the caller typed, replies they can read). */
  note(text: string) {
    if (this.closed) return;
    this.send(this.protocol.think(text, null));
  }

  /** The call so far, caller and assistant lines in order (for the call bar and the notes posted after the call). */
  transcript(): LiveTranscriptLine[] {
    return this.lines.map(({ who, text }) => ({ who, text: tidy(text) })).filter((l) => l.text);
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
      this.send([this.protocol.close()]);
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
        this.heard(event.who, event.delta);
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
        const last = this.held.at(-1);
        // A new request (a later turn that isn't a correction) sends what's held first, so separate tasks don't wait on
        // each other; a correction joins what it corrects. A goodbye sends it at once: the caller is leaving.
        if (last && line > last.line && start > last.line && (farewell || !CORRECTION.test(said))) void this.releaseHeld(start);
        this.held.push({ id: event.id, at: this.now(), text: event.text, line });
        if (!farewell && !isStatusCheck(said) && !saysWait(said))
          this.send(this.protocol.think(HANDOFF_NOTE, event.id));
        if ((this.options.holdMs ?? DEFAULT_HOLD_MS) <= 0) void this.releaseHeld();
        return;
      }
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

  private heard(who: Line["who"], delta: string) {
    const now = this.now();
    if (who === "caller") this.lastCallerAt = now;
    else this.lastAssistantAt = now;
    const last = this.lines.at(-1);
    if (last?.who === who) {
      last.text += delta;
      last.lastAt = now;
      last.checked = false;
    } else this.lines.push({ who, text: delta.trimStart(), at: now, lastAt: now });
    this.host.heard?.(this.transcript());
  }

  private tick() {
    if (this.closed) return;
    const now = this.now();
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
      // By transcript only, so a noisy room can't hold work forever.
      const overdue = latest >= MAX_HOLD_MS && now - this.lastCallerAt >= CALLER_PAUSE_MS;
      // A voice that answers progress questions and goodbyes itself sends no delegation for them, so nothing else
      // would send what's held before the next quiet moment. Such a turn adds nothing to the request: send it up to there.
      const next = this.nextTurn(this.held.at(-1)!.line);
      const movedOn =
        next && now - next.lastAt >= CALLER_PAUSE_MS && (isStatusCheck(next.said) || isFarewell(next.said));
      if (movedOn) void this.releaseHeld(next.start);
      else if (quiet || overdue) void this.releaseHeld();
    }
    // A caller line that has settled: did they ask for another pace?
    for (const line of this.lines) {
      if (line.who !== "caller" || line.checked || now - line.lastAt < SETTLED_MS) continue;
      line.checked = true;
      this.checkPace(line.text);
    }
    if (this.saidGoodbye() && now - this.lastAssistantAt >= GOODBYE_QUIET_MS && !this.speaking()) {
      this.stopTimer();
      this.host.ended?.();
    }
  }

  /** The caller said goodbye, the voice said it back, and nobody has said anything since. */
  private saidGoodbye(): boolean {
    const voice = this.lines.at(-1);
    const caller = this.lines.at(-2);
    if (voice?.who !== "assistant" || caller?.who !== "caller") return false;
    const said = tidy(caller.text);
    return (
      CALLER_BYE.test(said) &&
      words(said) <= 14 &&
      !REQUEST_VERB.test(said) &&
      VOICE_BYE.test(voice.text) &&
      this.now() - this.lastCallerAt >= GOODBYE_QUIET_MS
    );
  }

  private checkPace(text: string) {
    const said = tidy(text);
    if (words(said) > 16) return;
    const change = NORMAL.test(said) ? "normal" : FASTER.test(said) ? "faster" : SLOWER.test(said) ? "slower" : null;
    if (!change) return;
    const next = nextLiveSpeed(this.speed, change);
    if (next === this.speed) return;
    this.speed = next;
    this.host.speed?.(next);
    const label = LIVE_SPEEDS.find((s) => s.value === next)?.label.toLowerCase() ?? `${next}x`;
    this.send(
      this.protocol.think(
        `${livePace(next) ?? "The caller wants your normal pace again."} Keep this pace for the rest of the call (it's saved as "${label}" for later calls too).`,
        null
      )
    );
  }

  /** Sends what's held as one request, quoting the transcript up to line `end` (a new request starts there). */
  private releaseHeld(end = this.lines.length): Promise<void> {
    const batch = this.held.splice(0);
    if (!batch.length) return Promise.resolve();
    const request = this.request(batch, end);
    if (typeof request !== "string") {
      if (!this.closed && !this.closing)
        this.send(
          this.protocol.think(
            request.skipped === "status"
              ? "That was a question about progress, not a new request, so nothing was handed off. Answer it from the agent updates you have; if a result hasn't come back yet, say it's still in progress."
              : request.skipped === "wait"
                ? "The caller said not to do anything yet, so nothing was handed off. Answer what they asked, and delegate only once they say to go ahead."
                : request.skipped === "repeat"
                  ? "Nothing new to hand off: the caller hasn't asked for anything since your agent got their last request. Its result will arrive as an agent update; until then, it's still in progress."
                  : "Nothing to hand off there: the caller is only saying thanks or goodbye.",
            batch.at(-1)!.id
          )
        );
      return Promise.resolve();
    }
    this.awaiting.push(batch.at(-1)!.id);
    return this.host
      .delegate(
        request,
        batch.map((h) => h.id)
      )
      .then(() => {
        if (!this.closed && !this.closing)
          this.send(this.protocol.think("Your agent has the request now, but it isn't done yet: only an agent update saying so means it is.", batch.at(-1)!.id));
      })
      .catch((error) => {
        this.deliver(`Agent update: the handoff failed (${(error as Error).message}). Tell the caller.`);
      });
  }

  /**
   * The request for the agent: the caller's words in the turn the delegation was for, plus what they said during the
   * hold (or, with none, the text the delegation carried), plus the recent exchange so the agent knows what "that code"
   * or "the second one" means. Skipped when the caller said nothing new since the last handoff, or only thanks or
   * goodbye, a question about progress, or not to act yet.
   *
   * ChatGPT's delegations carry the caller's transcript since its previous handoff, not a summary, and the server can
   * cut it to the last word or two ("nine" for "post telescope seven four nine"), so this transcript leads.
   */
  private request(
    batch: { text?: string; line: number }[],
    end: number
  ): string | { skipped: "farewell" | "status" | "wait" | "repeat" } {
    const fresh = this.unquoted(this.turnStart(batch[0]!.line), end);
    const callerWords = tidy(
      fresh
        .filter((l) => l.who === "caller")
        .map((l) => l.text)
        .join(" ")
    );
    const stated = tidy(batch.map((h) => h.text?.trim()).filter(Boolean).join(" "));
    let main = callerWords || stated;
    // The voice handing off again with nothing new from the caller (OpenAI Live does when an update seems to leave the
    // request open): the agent already has it, and posting it again gets it done twice.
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
    return `${main}\n\n${CALL_NOTE_PREFIX}. ${source}. Where a value differs, go with what the caller said. The latest exchange:\n${exchange})`;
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
