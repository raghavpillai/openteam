import { describe, expect, test } from "bun:test";
import {
  CALL_NOTE_PREFIX,
  chunkText,
  DEFAULT_LIVE_CONFIG,
  LIVE_GREETING,
  LIVE_RESUMED,
  landedSince,
  liveCallNotes,
  liveCallTitle,
  LiveChatFeed,
  liveInstructions,
  livePace,
  LiveSession,
  liveSession,
  type LiveHost,
  type LiveProtocol,
  type LiveSessionOptions,
  type LiveSocket,
  liveUpdate,
  liveWorkTitle,
  nextLiveSpeed,
  openaiLiveProtocol,
  parseLiveCallNotes,
  isFarewell,
  isRecallQuestion,
  isStatusCheck,
  type LiveSearchHit,
  postWhenIdle,
  searchChat,
  searchTerms,
  snippet,
  saysWait,
  withoutCallerWords,
  geminiLiveProtocol,
  geminiInteraction,
  geminiTools,
  DEFAULT_GEMINI_LIVE_CONFIG,
  GEMINI_RECEIPT_MS,
  GEMINI_CHECK_MS,
  transferTarget,
  putThroughTo,
  LIVE_VOICE_CHANGED,
} from "../src/index";

class FakeSocket implements LiveSocket {
  readyState: number | string = 1;
  sent: any[] = [];
  closed = false;
  private listeners = new Map<string, ((event: any) => void)[]>();
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    for (const l of this.listeners.get("close") ?? []) l({});
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(event: unknown) {
    for (const l of this.listeners.get("message") ?? []) l({ data: JSON.stringify(event) });
  }
  open() {
    this.readyState = 1;
    for (const l of this.listeners.get("open") ?? []) l({});
  }
  types() {
    return this.sent.map((e) => e.type);
  }
}

type Setup = {
  socket: FakeSocket;
  session: LiveSession;
  delegated: string[];
  ended: number;
  speeds: number[];
  closedWith: string[];
  clock: { now: number };
  tick: (ms: number) => Promise<void>;
};

/** A session on a fake socket with a hand-driven clock (the loop's timer runs on real time, so tests wait a tick). */
function setup(
  options: LiveSessionOptions & { protocol?: LiveProtocol; host?: Partial<LiveHost>; fail?: boolean; unstarted?: boolean } = {}
): Setup {
  const socket = new FakeSocket();
  const clock = { now: 0 };
  const t = { delegated: [] as string[], ended: 0, speeds: [] as number[], closedWith: [] as string[] };
  const session = new LiveSession(
    socket,
    options.protocol ?? openaiLiveProtocol,
    {
      delegate: async (request) => {
        if (options.fail) throw new Error("offline");
        t.delegated.push(request);
      },
      ended: () => t.ended++,
      speed: (v) => t.speeds.push(v),
      closed: (reason) => t.closedWith.push(reason),
      ...options.host,
    },
    { botName: "Relay", now: () => clock.now, ...options }
  );
  // The voice's session is up, as it is by the time a call is live (results that come before it wait for it).
  if (!options.unstarted) socket.emit({ type: "session.started", session: { id: "live_0" } });
  return {
    socket,
    session,
    clock,
    get delegated() {
      return t.delegated;
    },
    get ended() {
      return t.ended;
    },
    get speeds() {
      return t.speeds;
    },
    get closedWith() {
      return t.closedWith;
    },
    tick: async (ms: number) => {
      clock.now += ms;
      await Bun.sleep(130);
    },
  } as Setup;
}

const caller = (delta: string) => ({ type: "session.input_transcript.delta", delta, start_ms: 0, end_ms: 0 });
const voice = (delta: string) => ({ type: "session.output_transcript.delta", delta, start_ms: 0, end_ms: 0 });
const delegation = (id: string) => ({
  type: "session.delegation.created",
  delegation: { id, target: "client", type: "delegation" },
  offset_ms: 0,
});

describe("LiveSession", () => {
  test("a WebSocket session starts with session.start and greets once started", async () => {
    const socket = new FakeSocket();
    socket.readyState = 0;
    const session = new LiveSession(socket, openaiLiveProtocol, { delegate: async () => {} }, {
      start: { model: "gpt-live-1.2" },
      greeting: LIVE_GREETING,
    });
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(socket.sent[0]).toEqual({ type: "session.start", session: { model: "gpt-live-1.2" } });
    socket.emit({ type: "session.started", session: { id: "live_1" } });
    await session.opened;
    expect(socket.sent[1]).toEqual({ type: "session.instructions.append", content: LIVE_GREETING, delegation_id: null });
    void session.close();
  });

  test("a WebRTC data channel (readyState 'open') needs no start; caller audio waits for the session", async () => {
    const t = setup({ unstarted: true });
    t.socket.readyState = "open";
    t.session.appendAudio("AAAA");
    expect(t.socket.sent).toEqual([]);
    t.socket.emit({ type: "session.started", session: { id: "live_1" } });
    t.session.appendAudio("AAAA");
    expect(t.socket.sent).toEqual([{ type: "session.input_audio.append", audio: "AAAA" }]);
    void t.session.close();
  });

  test("the transcript joins fragments into lines, one per speaker change", () => {
    const t = setup();
    for (const d of ["The test", " marker is", " zebra lantern 543."]) t.socket.emit(caller(d));
    t.socket.emit(voice("Zebra lantern"));
    t.socket.emit(voice(" 543."));
    t.socket.emit(caller("Yeah."));
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "The test marker is zebra lantern 543." },
      { who: "assistant", text: "Zebra lantern 543." },
      { who: "caller", text: "Yeah." },
    ]);
    const notes = liveCallNotes(t.session.transcript(), "Relay")!;
    expect(notes).toContain("Caller: The test marker is zebra lantern 543.\nRelay: Zebra lantern 543.");
    void t.session.close();
  });

  test("a turn after a pause is its own line when the reply beat the last word of the turn before", () => {
    // As gpt-live sent it: the voice's answer arrives before the caller's last word is written down.
    const t = setup();
    t.socket.emit(voice("Hey, how can I help?"));
    t.clock.now = 7000;
    for (const d of [" Now", " please", " say", " the", " word"]) t.socket.emit(caller(d));
    t.clock.now = 7200;
    t.socket.emit(voice(" Banana."));
    t.clock.now = 7400;
    t.socket.emit(caller(" banana"));
    t.socket.emit(caller("."));
    t.clock.now = 13800;
    for (const d of [" What is", " seven", " plus"]) t.socket.emit(caller(d));
    t.clock.now = 14500;
    t.socket.emit(voice(" Twelve."));
    t.clock.now = 14700;
    t.socket.emit(caller(" five"));
    t.socket.emit(caller(" ?"));
    expect(t.session.transcript()).toEqual([
      { who: "assistant", text: "Hey, how can I help?" },
      { who: "caller", text: "Now please say the word banana." },
      { who: "assistant", text: "Banana." },
      { who: "caller", text: "What is seven plus five?" },
      { who: "assistant", text: "Twelve." },
    ]);
    void t.session.close();
    // The same pause with nothing said in between is still one line.
    const one = setup();
    one.socket.emit(voice("Hey, how can I help?"));
    one.socket.emit(caller("Give me a second"));
    one.clock.now = 6000;
    one.socket.emit(caller("Okay, what is seven plus five?"));
    expect(one.session.transcript()).toEqual([
      { who: "assistant", text: "Hey, how can I help?" },
      { who: "caller", text: "Give me a second Okay, what is seven plus five?" },
    ]);
    void one.session.close();
  });

  test("a line never opens with the full stop of the sentence before it", () => {
    const t = setup();
    t.socket.emit(caller("Thanks, that's all I needed"));
    t.clock.now = 400;
    t.socket.emit(voice("You're welcome. Goodbye."));
    t.clock.now = 3000;
    t.socket.emit(caller("."));
    t.socket.emit(caller(" Goodbye."));
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "Thanks, that's all I needed" },
      { who: "assistant", text: "You're welcome. Goodbye." },
      { who: "caller", text: "Goodbye." },
    ]);
    void t.session.close();
  });

  test("the transcript spaces punctuation as written", () => {
    const t = setup();
    t.socket.emit(caller("A list for six people ,and send it at 10:30 for 1,000 people. That's perfect,thanks .Bye. I like it —is it ready — or not?"));
    expect(t.session.transcript()[0]!.text).toBe(
      "A list for six people, and send it at 10:30 for 1,000 people. That's perfect, thanks. Bye. I like it—is it ready — or not?"
    );
    void t.session.close();
  });

  test("a new sentence from the same side gets its space", () => {
    const voiceSwitch = setup();
    voiceSwitch.socket.emit(voice("I posted the list in chat"));
    voiceSwitch.clock.now = 4000;
    voiceSwitch.socket.emit(voice("My voice is a little different now."));
    expect(voiceSwitch.session.transcript()[0]!.text).toBe("I posted the list in chat My voice is a little different now.");
    void voiceSwitch.session.close();
    // A voice switch cuts the old voice off mid-word, and the new one can start talking within a second.
    const cut = setup();
    cut.socket.emit(voice("It's about three"));
    const next = new FakeSocket();
    cut.session.reconnect(next);
    next.open();
    cut.clock.now = 600;
    next.emit(voice("This new voice sounds warmer."));
    expect(cut.session.transcript()[0]!.text).toBe("It's about three This new voice sounds warmer.");
    void cut.session.close();
    const t = setup();
    t.socket.emit(voice("Sure, I'll keep it brisk"));
    t.socket.emit(voice("."));
    t.socket.emit(voice("It’s in the chat: a 3"));
    t.socket.emit(voice(".5-day list."));
    expect(t.session.transcript()).toEqual([{ who: "assistant", text: "Sure, I'll keep it brisk. It's in the chat: a 3.5-day list." }]);
    void t.session.close();
  });

  test("a word the voice hyphenates stays one word however its halves arrive", () => {
    for (const halves of [["Forty", "-two."], ["Forty", " -two."], ["Forty ", "-two."], ["Forty-", "two."]]) {
      const t = setup();
      for (const half of halves) t.socket.emit(voice(half));
      expect(t.session.transcript()[0]!.text).toBe("Forty-two.");
      void t.session.close();
    }
    // A dash between words is left as said.
    const t = setup();
    t.socket.emit(voice("Two options - fast or cheap."));
    expect(t.session.transcript()[0]!.text).toBe("Two options - fast or cheap.");
    void t.session.close();
  });

  test("words a bad line held up aren't split, and a pause that arrived all at once is still one", () => {
    const at = (delta: string, start_ms: number) => ({ ...voice(delta), start_ms, end_ms: start_ms + 200 });
    const t = setup();
    t.socket.emit(at("T", 7400));
    // The rest of the word, two seconds late on the line and right behind it in the call's sound.
    t.clock.now += 2000;
    t.socket.emit(at("welve.", 7600));
    expect(t.session.transcript()[0]!.text).toBe("Twelve.");
    void t.session.close();
    const burst = setup();
    burst.socket.emit(at("It's in the chat", 1000));
    // Said four seconds on, and delivered in the same moment.
    burst.socket.emit(at("anything else", 5000));
    expect(burst.session.transcript()[0]!.text).toBe("It's in the chat anything else");
    void burst.session.close();
  });

  test("a pick-up line that the next drop cut off gives way to the next one", () => {
    const t = setup();
    t.socket.emit(caller("What is seven plus five?"));
    t.socket.emit(voice("Twelve."));
    const pickUp = (said: string[]) => {
      const next = new FakeSocket();
      t.session.reconnect(next, LIVE_RESUMED);
      next.open();
      next.emit({ type: "session.started", session: { id: "s" } });
      t.clock.now += 3000;
      for (const delta of said) next.emit(voice(delta));
      return next;
    };
    pickUp(["I'm back", "—"]);
    pickUp(["Sorry, ", "the line"]);
    pickUp(["Sorry, the line dropped. ", "Where were we?"]);
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "What is seven plus five?" },
      { who: "assistant", text: "Twelve. Sorry, the line dropped. Where were we?" },
    ]);
    // One that was said whole stays, whatever comes after the next drop.
    pickUp(["I'm back."]);
    expect(t.session.transcript()[1]!.text).toBe("Twelve. Sorry, the line dropped. Where were we? I'm back.");
    void t.session.close();
  });

  test("a line that drops again and again reads as one pick-up", () => {
    const t = setup();
    t.socket.emit(caller("What is seven plus five?"));
    t.socket.emit(voice("Twelve."));
    const pickUp = (said: string[]) => {
      const next = new FakeSocket();
      t.session.reconnect(next, LIVE_RESUMED);
      next.open();
      next.emit({ type: "session.started", session: { id: "s" } });
      t.clock.now += 3000;
      for (const delta of said) next.emit(voice(delta));
      return next;
    };
    pickUp(["I'm", " back."]);
    pickUp(["I'm", " back."]);
    expect(t.session.transcript()[1]!.text).toBe("Twelve. I'm back.");
    // One that's cut off gives way, and the next is read against the last whole one.
    pickUp(["Sorry, the li"]);
    pickUp(["I'm back", "—the list is still underway."]);
    expect(t.session.transcript()[1]!.text).toBe("Twelve. I'm back—the list is still underway.");
    // A pick-up that said more than the next one keeps what it said.
    const line = pickUp(["I'm back."]);
    expect(t.session.transcript()[1]!.text).toBe("Twelve. I'm back—the list is still underway. I'm back.");
    // And one the caller answered is part of the conversation.
    line.emit(caller("Good."));
    pickUp(["I'm back."]);
    expect(t.session.transcript().map((l) => l.text)).toEqual([
      "What is seven plus five?",
      "Twelve. I'm back—the list is still underway. I'm back.",
      "Good.",
      "I'm back.",
    ]);
    void t.session.close();
  });

  test("the caller's last word, held up by a bad line until after the answer, stays on their line", () => {
    const heard = (delta: string, start_ms: number) => ({ ...caller(delta), start_ms, end_ms: start_ms + 200 });
    const t = setup();
    t.socket.emit(heard("What is seven plus", 4000));
    t.clock.now += 500;
    t.socket.emit(voice("Twelve."));
    // Three seconds late on the line, and right behind "plus" in the call's sound.
    t.clock.now += 3000;
    t.socket.emit(heard(" five?", 4200));
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "What is seven plus five?" },
      { who: "assistant", text: "Twelve." },
    ]);
    // What they say after a real pause is a new line, however fast it arrives.
    t.socket.emit(heard("And six", 9000));
    expect(t.session.transcript().map((l) => l.text)).toEqual(["What is seven plus five?", "Twelve.", "And six"]);
    void t.session.close();
  });

  test("the transcript keeps a sentence whole when the other side cuts in mid-way", () => {
    const t = setup();
    const at = (ms: number) => (t.clock.now = ms);
    // As a full-duplex call delivers it: the caller's request around a backchannel, the voice's answer around "thanks".
    at(0);
    t.socket.emit(caller("Hey, can you find three coffee shops and send me the"));
    at(300);
    t.socket.emit(voice("Mm-hmm."));
    at(600);
    t.socket.emit(caller("list here"));
    at(4800);
    t.socket.emit(voice("I'll find three near Union Square, San"));
    at(5000);
    t.socket.emit(caller("Thanks"));
    at(5150);
    t.socket.emit(voice("Francisco"));
    t.socket.emit(caller("—oh, and could you talk a little faster"));
    t.socket.emit(voice("—"));
    t.socket.emit(caller("?"));
    at(9000);
    t.socket.emit(voice("Absolutely."));
    at(12000);
    t.socket.emit(caller("Great."));
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "Hey, can you find three coffee shops and send me the list here" },
      { who: "assistant", text: "Mm-hmm. I'll find three near Union Square, San Francisco—" },
      { who: "caller", text: "Thanks—oh, and could you talk a little faster?" },
      { who: "assistant", text: "Absolutely." },
      { who: "caller", text: "Great." },
    ]);
    void t.session.close();
  });

  test("a delegation goes to the agent at a quiet moment, as the caller's words plus the exchange", async () => {
    const t = setup();
    t.socket.emit(voice("Hi! What do you need?"));
    t.socket.emit(caller("Post the phrase blue falcon in the team channel."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Posting 'blue falcon' now."));
    await t.tick(1500);
    expect(t.delegated).toEqual([]);
    await t.tick(600);
    expect(t.delegated).toHaveLength(1);
    const request = t.delegated[0]!;
    expect(withoutCallerWords(request)).toBe("Post the phrase blue falcon in the team channel.");
    expect(request).toContain(`\n\n${CALL_NOTE_PREFIX}. The request above is the caller's own words`);
    expect(request).toContain("Relay: Hi! What do you need?\nCaller: Post the phrase blue falcon in the team channel.");
    // The voice learns the handoff went out, tied to its delegation.
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d1" });
    void t.session.close();
  });

  test("a correction said during the hold travels with the request", async () => {
    const t = setup();
    t.socket.emit(caller("Post blue falcon in the chat."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Posting blue falcon."));
    await t.tick(1200);
    t.socket.emit(caller("No wait, make it red falcon."));
    t.socket.emit(delegation("d2"));
    await t.tick(1500);
    expect(t.delegated).toEqual([]);
    await t.tick(600);
    expect(t.delegated).toHaveLength(1);
    expect(withoutCallerWords(t.delegated[0]!)).toBe("Post blue falcon in the chat. No wait, make it red falcon.");
    void t.session.close();
  });

  test("the hold waits out the voice's readback, so a correction right after it goes with the request", async () => {
    let audible = false;
    const t = setup({ host: { speaking: () => audible } });
    t.socket.emit(caller("Post escalator 982 in our chat."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Got it, posting escalator 982."));
    audible = true;
    await t.tick(2500); // the caller has been quiet 2.5 s, but the readback is still playing
    expect(t.delegated).toEqual([]);
    audible = false;
    await t.tick(1000);
    t.socket.emit(caller("Wait, make it vanilla 688."));
    t.socket.emit(delegation("d2"));
    await t.tick(1500);
    expect(t.delegated).toEqual([]);
    await t.tick(600);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post escalator 982 in our chat. Wait, make it vanilla 688."]);
    void t.session.close();
  });

  test("the caller's mic holds a handoff before their words are transcribed", async () => {
    let talking = false;
    const t = setup({ host: { callerSpeaking: () => talking } });
    t.socket.emit(caller("Post escalator 982 in our chat."));
    t.socket.emit(delegation("d1"));
    await t.tick(1500);
    talking = true; // a correction starts; no transcript yet
    await t.tick(1000);
    expect(t.delegated).toEqual([]);
    talking = false;
    t.socket.emit(caller(" Wait, make it vanilla 688."));
    await t.tick(2100);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post escalator 982 in our chat. Wait, make it vanilla 688."]);
    void t.session.close();
  });

  test("a handoff held past its wait doesn't go at a pause between the caller's sentences", async () => {
    const t = setup();
    t.socket.emit(caller("Prepare a draft titled Launch note with Monday as the send day."));
    t.socket.emit(delegation("d1"));
    await t.tick(500);
    t.socket.emit(voice("Starting the Launch note draft"));
    await t.tick(1500);
    t.socket.emit(voice(" with Monday"));
    await t.tick(1500);
    t.socket.emit(voice(" as the send day."));
    // The caller goes on before the line is quiet, so the hold runs past its longest wait.
    await t.tick(1500);
    t.socket.emit(caller(" Actually, use Friday"));
    await t.tick(1500);
    t.socket.emit(caller(" instead of Monday"));
    await t.tick(1500);
    t.socket.emit(caller(" as the send day."));
    await t.tick(1400);
    t.socket.emit(caller(" Keep the same draft."));
    // Most of a second between their sentences: still their turn, so nothing goes yet.
    await t.tick(900);
    expect(t.delegated).toEqual([]);
    t.socket.emit(caller(" Finalize it here in this chat."));
    t.socket.emit(delegation("d2"));
    await t.tick(300);
    t.socket.emit(voice("Switching it to Friday and finalizing it here."));
    await t.tick(2100);
    expect(t.delegated.map(withoutCallerWords)).toEqual([
      "Prepare a draft titled Launch note with Monday as the send day. Actually, use Friday instead of Monday as the send day. Keep the same draft. Finalize it here in this chat.",
    ]);
    void t.session.close();
  });

  test("a new request sends what's held at once; a correction joins it", async () => {
    const t = setup();
    t.socket.emit(caller("First, post avocado 844."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Starting there."));
    t.socket.emit(caller("Second, post umbrella 931."));
    t.socket.emit(delegation("d2"));
    await t.tick(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["First, post avocado 844."]);
    // The next request isn't quoted in this one's exchange, or the agent does it from here too.
    expect(t.delegated[0]).not.toContain("umbrella");
    t.socket.emit(voice("Adding the second one."));
    t.socket.emit(caller("Wait, make it umbrella 932."));
    t.socket.emit(delegation("d3"));
    await t.tick(2100);
    expect(t.delegated.map(withoutCallerWords)).toEqual([
      "First, post avocado 844.",
      "Second, post umbrella 931. Wait, make it umbrella 932.",
    ]);
    void t.session.close();
  });

  test("each handoff quotes only what the caller said since the last one", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    t.socket.emit(voice("Posting fig 9."));
    t.socket.emit(caller("Also ask Mia about the deck."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post fig 9.", "Also ask Mia about the deck."]);
    void t.session.close();
  });

  test("a request is the caller's turn it came from, not earlier conversation", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Remember saxophone 534."));
    t.socket.emit(voice("Okay, I'll remember that."));
    t.socket.emit(caller("What's two plus three?"));
    t.socket.emit(voice("Five."));
    t.socket.emit(caller("Now post fig 9 in the chat."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Now post fig 9 in the chat."]);
    // The exchange still gives the agent the context.
    expect(t.delegated[0]).toContain("Caller: What's two plus three?");
    t.socket.emit(voice("Posting fig 9 now, and I'll tell you when it's up."));
    t.socket.emit(caller("What's two plus two?"));
    t.socket.emit(voice("Four."));
    t.socket.emit(caller("Okay, that's everything. Thanks, bye."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated).toHaveLength(1); // a goodbye, not a request
    void t.session.close();
  });

  test("a goodbye sends what's held at once, and each delegation tells the voice where its result will go", async () => {
    const t = setup();
    t.socket.emit(caller("Ask Worker for the marshmallow result and let me know what they say."));
    t.socket.emit(delegation("d1"));
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d1" });
    expect(t.socket.sent.at(-1).content).toContain("it will be in the chat");
    t.socket.emit(voice("I'll check on the marshmallow result."));
    t.socket.emit(caller("Actually I have to go now. Bye!"));
    t.socket.emit(delegation("d2"));
    await t.tick(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Ask Worker for the marshmallow result and let me know what they say."]);
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    void t.session.close();
  });

  test("a goodbye after the voice acknowledged a request is its own turn", async () => {
    const t = setup();
    t.socket.emit(caller("What was the latest code Relay sent you?"));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Got it."));
    t.socket.emit(caller("Okay, that's everything. Thanks, bye."));
    t.socket.emit(delegation("d2"));
    await t.tick(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["What was the latest code Relay sent you?"]);
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    void t.session.close();
  });

  test("a turn a backchannel split in two is one request", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post the phrase"));
    t.socket.emit(voice("Mm-hmm."));
    t.socket.emit(caller("golden kiwi 42."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post the phrase golden kiwi 42."]);
    void t.session.close();
  });

  test("words the caller adds to the same line after a handoff go with the next one", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    t.socket.emit(caller(" Also post fig 10."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post fig 9.", "Also post fig 10."]);
    void t.session.close();
  });

  test("a caller who keeps talking still gets the work sent once they really pause, after the maximum hold", async () => {
    const t = setup();
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    for (let i = 0; i < 9; i++) {
      t.clock.now += 1100;
      t.socket.emit(caller(" and so on"));
    }
    await t.tick(0);
    expect(t.delegated).toEqual([]);
    // A pause between sentences isn't one: they may still be adding to the request.
    await t.tick(800);
    expect(t.delegated).toEqual([]);
    await t.tick(1300);
    expect(t.delegated).toHaveLength(1);
    void t.session.close();
  });

  test("a result answers the one outstanding handoff; with several it's general context", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    t.session.deliver("Agent update: fig 9 posted.");
    expect(t.socket.sent.at(-1)).toEqual({
      type: "session.commentary.append",
      content: "Agent update: fig 9 posted.",
      delegation_id: "d1",
    });
    t.session.deliver("Agent update: anything else.");
    expect(t.socket.sent.at(-1).delegation_id).toBeNull();
    t.session.note("The caller typed in the chat: hi");
    expect(t.socket.sent.at(-1)).toEqual({
      type: "session.thinking.append",
      content: "The caller typed in the chat: hi",
      delegation_id: null,
    });
    void t.session.close();
  });

  test("after two handoffs were out at once, a later one still gets its result as its own", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("On it."));
    t.socket.emit(caller("Post fig 10 too."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    t.session.deliver("Agent update: fig 9 posted.");
    expect(t.socket.sent.at(-1).delegation_id).toBeNull();
    t.session.deliver("Agent update: fig 10 posted.");
    expect(t.socket.sent.at(-1).delegation_id).toBe("d2");
    t.socket.emit(voice("Both are up."));
    t.socket.emit(caller("Now post fig 11."));
    t.socket.emit(delegation("d3"));
    await Bun.sleep(0);
    t.session.deliver("Agent update: fig 11 posted.");
    expect(t.socket.sent.at(-1)).toEqual({
      type: "session.commentary.append",
      content: "Agent update: fig 11 posted.",
      delegation_id: "d3",
    });
    void t.session.close();
  });

  test("a result that lands while the line is down is told once the call is back", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    t.socket.close();
    t.session.deliver("Agent update: posted in the chat: fig 9");
    t.session.note("The caller typed in the chat: thanks");
    const next = new FakeSocket();
    next.readyState = 0;
    t.session.reconnect(next, LIVE_RESUMED);
    t.session.deliver("Agent update: posted in the chat: fig 10");
    expect(next.sent).toEqual([]);
    next.open();
    next.emit({ type: "session.started", session: { id: "s2" } });
    // After the cue, in order, and not as something the caller already heard.
    expect(next.sent.map((e) => [e.type, e.content])).toEqual([
      ["session.instructions.append", LIVE_RESUMED],
      ["session.commentary.append", "Agent update: posted in the chat: fig 9"],
      ["session.thinking.append", "The caller typed in the chat: thanks"],
      ["session.commentary.append", "Agent update: posted in the chat: fig 10"],
    ]);
    void t.session.close();
  });

  test("a handoff that can't be posted is told to the caller", async () => {
    const t = setup({ holdMs: 0, fail: true });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(t.socket.sent.at(-1)).toMatchObject({
      type: "session.commentary.append",
      content: "Agent update: the handoff failed (offline). Tell the caller.",
    });
    void t.session.close();
  });

  test("hanging up sends held handoffs instead of dropping them, then closes the session", async () => {
    const t = setup();
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    await t.session.close();
    expect(t.delegated).toHaveLength(1);
    expect(t.socket.types()).toContain("session.close");
    // No "handed off" note into a session that's closing.
    expect(t.socket.sent.some((e) => String(e.content).startsWith("Your agent has the request now"))).toBe(false);
  });

  test("a delegated thank-you or goodbye isn't handed to the agent, even at hang-up", async () => {
    const t = setup();
    t.socket.emit(caller("Okay, that's everything, thanks. Bye."));
    t.socket.emit(delegation("d1"));
    await t.session.close();
    expect(t.delegated).toEqual([]);

    const u = setup({ holdMs: 0 });
    u.socket.emit(caller("Thanks so much, talk to you later!"));
    u.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(u.delegated).toEqual([]);
    expect(u.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d1" });
    // A request that ends with a goodbye is still a request.
    u.socket.emit(caller("Post fig 9 in the chat, thanks, bye."));
    u.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(u.delegated.map(withoutCallerWords)).toEqual(["Post fig 9 in the chat, thanks, bye."]);
    void u.session.close();
  });

  test("a question about something said before is answered from the chat history, not handed off", async () => {
    const asked: string[] = [];
    const t = setup({
      holdMs: 0,
      host: {
        search: async (question) => {
          asked.push(question);
          return { found: 1, text: "- Tue, Dec 9, 3:04 PM, Caller: my gate code is origami five one nine" };
        },
      },
    });
    t.socket.emit(caller("What was the gate code I gave you last week?"));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(asked).toEqual(["What was the gate code I gave you last week?"]);
    expect(t.delegated).toEqual([]);
    const sent = t.socket.sent.at(-1);
    expect(sent).toMatchObject({ type: "session.commentary.append", delegation_id: "d1" });
    expect(sent.content).toContain("origami five one nine");
    expect(sent.content).toContain("delegate the question to your agent instead");
    // The matches didn't answer it, so the voice hands the question off again: now it goes to the agent.
    t.socket.emit(voice("Let me check on that."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["What was the gate code I gave you last week?"]);
    expect(asked).toHaveLength(1);
    void t.session.close();
  });

  test("a history question with no match, or a slow search, goes to the agent", async () => {
    const t = setup({ holdMs: 0, host: { search: async () => ({ found: 0, text: "" }) } });
    t.socket.emit(caller("Remind me what Mia's flight number was."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    await t.tick(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Remind me what Mia's flight number was."]);
    expect(t.socket.sent.some((e) => e.type === "session.commentary.append")).toBe(false);

    const u = setup({ holdMs: 0, host: { search: () => Promise.reject(new Error("offline")) } });
    u.socket.emit(caller("Do you remember my storage locker code?"));
    u.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    await u.tick(0);
    expect(u.delegated).toHaveLength(1);
    void t.session.close();
    void u.session.close();
  });

  test("a request that uses an earlier value goes to the agent without a search", async () => {
    const asked: string[] = [];
    const t = setup({
      holdMs: 0,
      host: { search: async (q) => (asked.push(q), { found: 1, text: "- x" }) },
    });
    t.socket.emit(caller("Post the gate code I gave you yesterday in the chat."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(asked).toEqual([]);
    expect(t.delegated).toHaveLength(1);
    void t.session.close();
  });

  test("status questions aren't handed off again; the voice answers from its results", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Post watermelon 163 in our chat please."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    t.socket.emit(voice("Got it, sending that to the chat."));
    t.socket.emit(caller("How's it going? Is it there yet?"));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post watermelon 163 in our chat please."]);
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d2" });
    expect(t.socket.sent.at(-1).content).toContain("question about progress");
    void t.session.close();
  });

  test("a progress question or goodbye the voice answers itself sends what's held, without it", async () => {
    // gpt-live answers these without a delegation, so no new delegation releases the hold.
    const t = setup();
    t.socket.emit(caller("Post dolphin 688 in our chat please."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Posting dolphin 688 now."));
    t.socket.emit(delegation("d2")); // the same request, handed off again
    await t.tick(500);
    t.socket.emit(caller("How's it going?"));
    await t.tick(300);
    expect(t.delegated).toHaveLength(0);
    await t.tick(500);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post dolphin 688 in our chat please."]);
    expect(t.delegated[0]).not.toContain("How's it going");
    void t.session.close();

    const bye = setup();
    bye.socket.emit(caller("Post dolphin 688."));
    bye.socket.emit(delegation("d1"));
    bye.socket.emit(voice("Posting it."));
    bye.socket.emit(caller("Okay, thanks, bye."));
    await bye.tick(800);
    expect(bye.delegated.map(withoutCallerWords)).toEqual(["Post dolphin 688."]);
    void bye.session.close();

    // A pace ask is the call's own business: the voice changes pace, and the agent gets the request without it.
    const pace = setup();
    pace.socket.emit(caller("Make a packing list for Chicago and send it to me here"));
    pace.socket.emit(delegation("d1"));
    pace.socket.emit(voice("I'll put a packing list in the chat."));
    pace.socket.emit(caller("Thanks—oh, and could you talk a little"));
    pace.socket.emit(voice("Absolutely"));
    pace.socket.emit(caller(" faster?"));
    await pace.tick(800);
    expect(pace.delegated.map(withoutCallerWords)).toEqual(["Make a packing list for Chicago and send it to me here"]);
    void pace.session.close();

    // Anything else the caller adds might be part of the request: it waits for the quiet moment and goes with it.
    const more = setup();
    more.socket.emit(caller("Post dolphin 688."));
    more.socket.emit(delegation("d1"));
    more.socket.emit(voice("On it."));
    more.socket.emit(caller("In the general channel."));
    await more.tick(900);
    expect(more.delegated).toHaveLength(0);
    await more.tick(1200);
    expect(more.delegated.map(withoutCallerWords)).toEqual(["Post dolphin 688. In the general channel."]);
    void more.session.close();
  });

  test("handing off again with nothing new from the caller posts nothing", async () => {
    const t = setup();
    t.socket.emit(caller("Ask Worker for the flamingo result."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Asking Worker now."));
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    // OpenAI Live does this after an update like "I'll ask Worker" seems to leave the request open.
    t.socket.emit(delegation("d2"));
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d2" });
    expect(t.socket.sent.at(-1).content).toContain("Nothing new to hand off");
    void t.session.close();
  });

  test("a turn that says not to act yet isn't handed off; the go-ahead is", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit(caller("Don't do anything yet, I'm just thinking out loud. If I wanted you to post rainbow 614, how long would that take?"));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(0);
    expect(t.delegated).toEqual([]);
    expect(t.socket.sent.at(-1).content).toContain("not to do anything yet");
    t.socket.emit(voice("A few seconds. I won't post it until you say."));
    t.socket.emit(caller("Alright, now go ahead and post it."));
    t.socket.emit(delegation("d2"));
    await Bun.sleep(0);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Alright, now go ahead and post it."]);
    void t.session.close();
  });

  test("waiting is told apart from going ahead", () => {
    expect(saysWait("Okay. Still don't post it. What exactly would the message say?")).toBe(true);
    expect(saysWait("Don't do anything yet. Okay, go ahead and post it.")).toBe(false);
    expect(saysWait("Post fig 9 in the chat.")).toBe(false);
    // Corrections and limits aren't waiting.
    expect(saysWait("Don't post that, post vanilla 688 instead.")).toBe(false);
    expect(saysWait("Post fig 9 and don't do anything else.")).toBe(false);
    // Nor are requests that only contain the words.
    expect(saysWait("I still don't have the report, can you get it from Sam?")).toBe(false);
    expect(saysWait("Email Sam that the build is not yet ready.")).toBe(false);
    expect(saysWait("Tell the team to hold off on the release.")).toBe(false);
    expect(saysWait("No, not yet.")).toBe(true);
    expect(saysWait("Let's hold off on that for now.")).toBe(true);
  });

  test("a status question the transcript split around the voice's answer is one turn, and isn't handed off", async () => {
    const t = setup();
    t.socket.emit(caller("Ask Worker for the snowflake result."));
    t.socket.emit(delegation("d1"));
    t.socket.emit(voice("Asking Worker now."));
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    // The rest of the caller's sentence can arrive after the voice starts answering; it starts lowercase.
    t.socket.emit(caller("What has happened so far—has Worker"));
    t.socket.emit(delegation("d2"));
    t.socket.emit(voice("The request is out, but Worker hasn't replied yet."));
    t.socket.emit(caller(" replied?"));
    t.socket.emit(delegation("d3"));
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d3" });
    expect(t.socket.sent.at(-1).content).toContain("question about progress");
    void t.session.close();

    // A request with no end mark, answered, then the next request: two turns, two posts.
    const two = setup();
    two.socket.emit(caller("Second, post paintbrush 834"));
    two.socket.emit(delegation("d1"));
    two.socket.emit(voice("Posting paintbrush 834 now."));
    two.socket.emit(caller("Third, post submarine 977"));
    two.socket.emit(delegation("d2"));
    await two.tick(2100);
    expect(two.delegated.map(withoutCallerWords)).toEqual(["Second, post paintbrush 834", "Third, post submarine 977"]);
    void two.session.close();
  });

  test("status questions are told apart from requests", () => {
    for (const text of ["How's it going?", "Is it there yet?", "Still waiting?", "Okay, is it done now?", "Did it go up? What exactly did you post?", "Okay. Tell me which ones are posted now.", "How many of those are done?", "What has happened so far? Has Worker replied?", "Did Mia get back yet?", "Any reply?"])
      expect([text, isStatusCheck(text)]).toEqual([text, true]);
    for (const text of ["Is it posted in the team channel yet?", "Tell me when Mia replies.", "Now post fig 9.", "Okay.", "Has Worker replied? If so, post it in the team channel."])
      expect([text, isStatusCheck(text)]).toEqual([text, false]);
  });

  test("farewells are told apart from requests that mention one", () => {
    for (const text of ["Okay, that's everything. Thanks, bye.", "Okay, that\u2019s everything. Thanks\u2014bye", "Thank you!", "Bye.", "Great, that's all for now, take care.", "Alright, gotta go. See ya.", "Actually I have to go now. Bye!"])
      expect([text, isFarewell(text)]).toEqual([text, true]);
    // A cancellation is work for the agent even with a thank-you on it.
    for (const text of ["Thanks, can you look up the weather?", "Post bye for now in the chat.", "Okay, cancel it. Thanks.", "Okay."])
      expect([text, isFarewell(text)]).toEqual([text, false]);
  });

  test("the call hangs up once both sides said goodbye and the voice has gone quiet", async () => {
    let audible = true;
    const t = setup({ host: { speaking: () => audible } });
    t.socket.emit(caller("Okay, that's all. Bye!"));
    t.socket.emit(voice("Bye! I'll post the result in the chat."));
    await t.tick(1300);
    expect(t.ended).toBe(0);
    audible = false;
    await t.tick(100);
    expect(t.ended).toBe(1);
  });

  test("the goodbyes hang up even when the caller's last word lands inside the voice's", async () => {
    const t = setup();
    t.socket.emit(caller("Perfect, that's all I needed. Thanks—bye"));
    t.socket.emit(voice(" You’re"));
    t.socket.emit(caller("."));
    t.socket.emit(voice(" welcome, bye!"));
    await t.tick(1300);
    expect(t.ended).toBe(1);
  });

  test("the goodbyes hang up when the caller's bye comes after the voice's", async () => {
    const t = setup();
    t.socket.emit(caller("That's perfect—thanks"));
    t.clock.now = 500;
    t.socket.emit(voice("You're welcome. Bye!"));
    t.clock.now = 1800;
    t.socket.emit(caller(".Bye."));
    await t.tick(1300);
    expect(t.ended).toBe(1);
    // But not when what comes after the voice's goodbye is more than a goodbye.
    const more = setup();
    more.socket.emit(caller("Thanks"));
    more.clock.now = 500;
    more.socket.emit(voice("You're welcome. Bye!"));
    more.clock.now = 2500;
    more.socket.emit(caller("Wait, before bye, can you check fig 9?"));
    await more.tick(1300);
    expect(more.ended).toBe(0);
    void more.session.close();
  });

  test("a goodbye inside a request, or one the voice doesn't return, doesn't hang up", async () => {
    const t = setup();
    t.socket.emit(caller("Post bye for now in the team chat."));
    t.socket.emit(voice("Posting 'bye for now'. Bye!"));
    await t.tick(2000);
    expect(t.ended).toBe(0);
    t.socket.emit(caller("Goodbye."));
    t.socket.emit(voice("Wait, before you go: fig 9 is posted."));
    await t.tick(2000);
    expect(t.ended).toBe(0);
    void t.session.close();
  });

  test("a request that sounds like leaving, acknowledged with words that sound like a goodbye, doesn't hang up", async () => {
    const t = setup();
    t.socket.emit(caller("I gotta go to the dentist at three, can you move my three pm?"));
    t.socket.emit(voice("Sure, I'll take care of that."));
    await t.tick(2000);
    expect(t.ended).toBe(0);
    void t.session.close();
    const seen = setup();
    seen.socket.emit(caller("That's all for the list."));
    seen.socket.emit(voice("Got it. I see you have six people coming."));
    await seen.tick(2000);
    expect(seen.ended).toBe(0);
    void seen.session.close();
    // A real one still does.
    const real = setup();
    real.socket.emit(caller("Okay, I gotta go."));
    real.socket.emit(voice("Take care, see you later!"));
    await real.tick(1300);
    expect(real.ended).toBe(1);
  });

  test("asking for another pace is kept for later calls and held for this one", async () => {
    const t = setup();
    t.socket.emit(caller("Can you talk a bit faster?"));
    await t.tick(1300);
    expect(t.speeds).toEqual([nextLiveSpeed(1, "faster")]);
    expect(t.socket.sent.at(-1).type).toBe("session.thinking.append");
    expect(t.socket.sent.at(-1).content).toContain("a bit faster");
    t.socket.emit(voice("Sure."));
    t.socket.emit(caller("Back to normal speed please."));
    await t.tick(1300);
    expect(t.speeds).toEqual([1.15, 1]);
    // A long request that mentions speed isn't a pace request.
    t.socket.emit(voice("Okay."));
    t.socket.emit(caller("Tell the design team that the new carousel should scroll faster on mobile and slow down on desktop."));
    await t.tick(1300);
    expect(t.speeds).toEqual([1.15, 1]);
    // Picked in settings mid-call: the pace changes now, and it isn't reported back as the caller's ask.
    t.session.setSpeed(1.3);
    expect(t.socket.sent.at(-1).content).toContain("much faster");
    expect(t.speeds).toEqual([1.15, 1]);
    void t.session.close();
  });

  test("a session taking over the call hears the results that came back before it, ahead of its cue", async () => {
    const t = setup();
    t.socket.emit({ type: "session.started", session: { id: "s1" } });
    t.session.deliver("Agent update: posted in the chat: Taco night grocery list for 6");
    const next = new FakeSocket();
    t.session.reconnect(next, LIVE_VOICE_CHANGED);
    next.emit({ type: "session.started", session: { id: "s2" } });
    expect(next.sent[0]).toMatchObject({ type: "session.thinking.append", delegation_id: null });
    expect(next.sent[0].content).toContain("Taco night grocery list for 6");
    expect(next.sent[1]).toEqual({ type: "session.instructions.append", content: LIVE_VOICE_CHANGED, delegation_id: null });
    // A reattached session still has them; nothing to repeat.
    const same = new FakeSocket();
    t.session.reconnect(same, undefined, { fresh: false });
    same.emit({ type: "session.started", session: { id: "s2" } });
    expect(same.sent).toEqual([]);
    void t.session.close();
  });

  test("a dropped call picks up on a new connection: held work still goes, old delegations become session-wide", async () => {
    const t = setup();
    t.socket.emit({ type: "session.started", session: { id: "s1" } });
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    // The connection drops before the hold is over.
    const old = t.socket;
    old.close();
    expect(t.closedWith).toEqual(["connection_lost"]);
    const next = new FakeSocket();
    t.session.reconnect(next, LIVE_RESUMED);
    let opened = false;
    void t.session.opened.then(() => (opened = true));
    next.emit({ type: "session.started", session: { id: "s2" } });
    await Bun.sleep(0);
    expect(opened).toBe(true);
    expect(next.sent[0]).toEqual({ type: "session.instructions.append", content: LIVE_RESUMED, delegation_id: null });
    // The old connection's late events are ignored.
    old.emit(caller(" and fig 10"));
    expect(t.session.transcript().map((l) => l.text)).toEqual(["Post fig 9."]);
    await t.tick(2100);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post fig 9."]);
    // The new session doesn't know d1, so its notes and result go in session-wide.
    expect(next.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: null });
    t.session.deliver("Agent update: posted in the chat: fig 9");
    expect(next.sent.at(-1)).toMatchObject({ type: "session.commentary.append", delegation_id: null });
    // New delegations on the new session are its own.
    next.emit(voice("Done."));
    next.emit(caller("Now post fig 11."));
    next.emit(delegation("d2"));
    expect(next.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d2" });
    expect(t.closedWith).toEqual(["connection_lost"]);
    void t.session.close();
  });

  test("a session that closes from the far end tells the host", () => {
    const t = setup();
    t.socket.emit({ type: "session.closed", reason: "expired", session: {}, usage: { seconds: 3 } });
    expect(t.closedWith).toEqual(["expired"]);
  });

  test("WebSocket audio plays through the host and counts as speaking", () => {
    const played: string[] = [];
    const t = setup({ host: { playAudio: (b) => played.push(b) } });
    // 4800 bytes of PCM16 at 24 kHz = 100 ms.
    const chunk = Buffer.alloc(4800).toString("base64");
    t.socket.emit({ type: "session.output_audio.delta", delta: chunk });
    expect(played).toEqual([chunk]);
    expect(t.session.speaking()).toBe(true);
    t.clock.now += 150;
    expect(t.session.speaking()).toBe(false);
    void t.session.close();
  });
});

describe("history questions and search", () => {
  test("what counts as a question about something said before", () => {
    for (const said of [
      "What was the gate code I gave you last week?",
      "Remind me what Mia's flight number was.",
      "Do you remember my storage locker code?",
      "What did we decide about the offsite?",
      "What's my locker code again?",
      "Did I tell you where the spare key is?",
    ])
      expect([said, isRecallQuestion(said)]).toEqual([said, true]);
    for (const said of [
      "Post the gate code I gave you yesterday in the chat.",
      "Can you send me the code I gave you?",
      "Tell Worker the locker code I told you.",
      "What's the weather in Paris?",
      "Look up flights to Denver.",
    ])
      expect([said, isRecallQuestion(said)]).toEqual([said, false]);
  });

  const hit = (id: string, channelId: string, createdAt: string, title = ""): LiveSearchHit => ({
    channelId,
    messageId: id,
    createdAt,
    title,
  });
  const messages: Record<string, { sender: string; content: string }> = {
    m1: { sender: "user", content: "My locker code is MINT-98, keep it for later." },
    m2: { sender: "bot", content: "Got it: locker code MINT-98." },
    m3: { sender: "user", content: "Other bot's locker code is PLUM-11." },
    m4: { sender: "user", content: `Notes from a live call, for the record.\n\nCaller: ${"filler ".repeat(100)}the parcel is in bay seven ${"more ".repeat(100)}` },
  };
  const deps = (results: (q: string) => LiveSearchHit[]) => ({
    search: async (q: string) => results(q),
    message: async (id: string) => messages[id] ?? null,
  });

  test("filler words don't reach the AND query", () => {
    expect(searchTerms("What was the locker code I told you?")).toEqual(["locker", "code"]);
    expect(searchTerms("What was the gate code I gave you last week?")).toEqual(["gate", "code"]);
  });

  test("only this chat, newest first, with authors", async () => {
    const out = await searchChat("locker code", {
      channelId: "dm",
      botName: "Relay",
      timeZone: "UTC",
      deps: deps(() => [
        hit("m1", "dm", "2026-12-01T10:00:00Z"),
        hit("m3", "other", "2026-12-02T10:00:00Z"),
        hit("m2", "dm", "2026-12-01T10:01:00Z"),
      ]),
    });
    expect(out.found).toBe(2);
    expect(out.text).not.toContain("PLUM");
    expect(out.text.indexOf("Relay: Got it")).toBeLessThan(out.text.indexOf("Caller: My locker code"));
  });

  test("no message with every word falls back to each word, best match first", async () => {
    const out = await searchChat("parcel bay", {
      channelId: "dm",
      botName: "Relay",
      deps: deps((q) => (q === "parcel bay" ? [] : q === "bay" ? [hit("m4", "dm", "2026-12-03T10:00:00Z")] : [])),
    });
    expect(out.text).toContain("Notes from an earlier call");
    expect(out.text).toContain("the parcel is in bay seven");
  });

  test("this chat's latest messages beat other chats crowding the server's results, and notes that repeat old values", async () => {
    const out = await searchChat("storage locker code", {
      channelId: "dm",
      botName: "Relay",
      max: 2,
      deps: {
        search: async () => [
          hit("x1", "other", "2026-12-03T10:00:00Z"),
          hit("n1", "dm", "2026-12-02T10:00:00Z", "Notes from a live call… storage locker code is walrus 998"),
        ],
        message: async (id) =>
          id === "n1" ? { sender: "user", content: "Notes from a live call, for the record.\n\nRelay: Your storage locker code is walrus 998." } : null,
        recent: async () => [
          { id: "m9", sender: "user", content: "Please remember: my storage locker code is tangerine 456.", createdAt: "2026-12-03T09:00:00Z" },
          { id: "m10", sender: "bot", content: "Saved: storage locker code tangerine 456.", createdAt: "2026-12-03T09:00:05Z" },
        ],
      },
    });
    expect(out.text).toContain("tangerine 456");
    expect(out.text).not.toContain("walrus");
  });

  test("nothing found, or nothing to search for, finds nothing", async () => {
    expect(await searchChat("zebra", { channelId: "dm", botName: "Relay", deps: deps(() => []) })).toEqual({ found: 0, text: "" });
    expect(await searchChat("what was it again?", { channelId: "dm", botName: "Relay", deps: deps(() => []) })).toEqual({ found: 0, text: "" });
  });

  test("snippets center on the match", () => {
    const text = `${"a ".repeat(400)}needle ${"b ".repeat(400)}`;
    const s = snippet(text, ["needle"], 50);
    expect(s).toContain("needle");
    expect(s.length).toBeLessThan(120);
    expect(s.startsWith("…") && s.endsWith("…")).toBe(true);
  });
});

describe("protocol", () => {
  test("OpenAI Live events normalize; other delegation targets are server-side", () => {
    const p = openaiLiveProtocol;
    expect(p.parse({ type: "session.started", session: { id: "s" } })).toEqual([{ type: "started", sessionId: "s" }]);
    expect(p.parse(delegation("d"))).toEqual([{ type: "delegation", id: "d" }]);
    expect(p.parse({ ...delegation("d"), delegation: { id: "d", target: "responses" } })).toEqual([]);
    expect(p.parse({ type: "error", error: { message: "bad", code: "x" } })).toEqual([
      { type: "error", message: "bad", code: "x" },
    ]);
    expect(p.parse({ type: "session.usage.updated" })).toEqual([]);
    expect([...p.mute(true), ...p.mute(false)]).toEqual([
      { type: "session.input_audio.mute" },
      { type: "session.input_audio.unmute" },
    ]);
  });

  test("long context is split to the append limit", () => {
    const long = "word ".repeat(1000).trim();
    const openai = openaiLiveProtocol.speak(long, null) as { content: string }[];
    expect(openai.length).toBe(3);
    expect(openai.map((e) => e.content).join("")).toBe(long);
    expect(chunkText("héllo wörld", 6).join("")).toBe("héllo wörld");
  });
});

describe("messages", () => {
  test("agent posts and teammate replies become updates; the bot's own relays and caller posts don't", () => {
    expect(liveUpdate({ sender: "bot", content: "maple 472" })).toBe("Agent update: posted in the chat: maple 472");
    expect(liveUpdate({ sender: "user", content: "hi", metadata: { fromAgent: { name: "Worker" } } })).toBe(
      "Agent update: Worker replied: hi"
    );
    expect(liveUpdate({ sender: "bot", content: "ping", metadata: { toAgent: { name: "Worker" } } })).toBeNull();
    expect(liveUpdate({ sender: "user", content: "Post maple 472" })).toBeNull();
  });

  test("the feed speaks results of the call's handoffs, and keeps typed messages and their replies silent", () => {
    const feed = new LiveChatFeed((m) => m.clientId === "call-1");
    expect(feed.next({ sender: "user", content: "Post maple 472", clientId: "call-1" })).toBeNull();
    expect(feed.next({ sender: "bot", content: "maple 472" })).toEqual({ speak: true, text: "Agent update: posted in the chat: maple 472" });
    const typed = feed.next({ sender: "user", content: "Reply CHAT-ONLY-64 here, don't read it aloud." });
    expect(typed?.speak).toBe(false);
    expect(typed?.text).toContain("The caller typed in the chat: Reply CHAT-ONLY-64");
    const reply = feed.next({ sender: "bot", content: "CHAT-ONLY-64" });
    expect(reply?.speak).toBe(false);
    expect(reply?.text).toContain("Agent update: posted in the chat: CHAT-ONLY-64");
    expect(feed.next({ sender: "user", content: "Notes from a live call, for the record." })).toBeNull();
    expect(feed.next({ sender: "user", content: "Post fig 9", clientId: "call-1" })).toBeNull();
    expect(feed.next({ sender: "bot", content: "fig 9" })?.speak).toBe(true);
    expect(feed.next({ sender: "bot", content: "Noted." })).toBeNull();
  });

  test("a result that lands after the caller typed still settles the work the call handed off", () => {
    const feed = new LiveChatFeed((m) => m.clientId === "call-1");
    expect(feed.next({ sender: "user", content: "Make a packing list", clientId: "call-1" })).toBeNull();
    expect(feed.next({ sender: "user", content: "make it for 5 days" })?.speak).toBe(false);
    const result = feed.next({ sender: "bot", content: "Packing list for 5 days: socks" });
    expect(result?.speak).toBe(true);
    expect(result?.text).toContain("Agent update: posted in the chat: Packing list for 5 days: socks");
    expect(result?.text).toContain("Tell them it's in the chat; don't read it out unless they ask.");
    // Nothing from the call is out any more: what follows answers what was typed, and stays silent.
    expect(feed.next({ sender: "bot", content: "Anything else for the trip?" })?.speak).toBe(false);
  });

  test("a teammate's reply is heard through the agent's post, once", () => {
    const feed = new LiveChatFeed(() => true);
    const reply = feed.next({ sender: "user", content: "WORKER-ACK ROSE-29", metadata: { fromAgent: { name: "Worker" } } });
    expect(reply?.speak).toBe(false);
    expect(reply?.text).toContain("Agent update: Worker replied: WORKER-ACK ROSE-29");
    expect(feed.next({ sender: "bot", content: "Worker replied: WORKER-ACK ROSE-29" })?.speak).toBe(true);
    expect(feed.next({ sender: "bot", content: "WORKER-ACK ROSE-29" })).toEqual({
      speak: false,
      text: "Agent update: posted in the chat: WORKER-ACK ROSE-29\n(The caller has already heard this.)",
    });
    expect(feed.next({ sender: "bot", content: "Worker also said ROSE-30 is free." })?.speak).toBe(true);
  });

  test("two results that read the same are both told", () => {
    const feed = new LiveChatFeed(() => true);
    expect(feed.next({ sender: "bot", content: "Posted." })?.speak).toBe(true);
    expect(feed.next({ sender: "bot", content: "Posted." })).toEqual({ speak: true, text: "Agent update: posted in the chat: Posted." });
    expect(feed.next({ sender: "bot", content: "Posted fig 9 to the team." })?.speak).toBe(true);
    expect(feed.next({ sender: "bot", content: "Posted fig 9" })?.speak).toBe(true);
  });
});

describe("call notes", () => {
  test("handed-off work is named from the caller's ask", () => {
    const note = `\n\n(${CALL_NOTE_PREFIX}. The latest exchange:\nCaller: hi)`;
    expect(liveWorkTitle(`Can you put together a packing list for Chicago next week and post it here?${note}`)).toBe(
      "Put together a packing list for Chicago next…"
    );
    expect(liveWorkTitle(`Okay, so could you please book the Kimpton. Tuesday through Friday.${note}`)).toBe("Book the Kimpton");
    expect(liveWorkTitle(`. Finalize it here${note}`)).toBe("Finalize it here");
    expect(liveWorkTitle(`I need you to email Dana the agenda${note}`)).toBe("Email Dana the agenda");
    expect(liveWorkTitle("Please")).toBe("Please");
    expect(liveWorkTitle("")).toBe("Request");
  });

  test("notes parse back into the call's lines for the chat's call record", () => {
    const notes = liveCallNotes(
      [
        { who: "caller", text: "Post maple 472: now" },
        { who: "assistant", text: "Posting maple 472." },
      ],
      "Relay"
    )!;
    expect(notes).toContain("don't redo any of it");
    expect(notes).toContain("One correction from the call");
    expect(parseLiveCallNotes(notes)).toEqual([
      { who: "Caller", text: "Post maple 472: now" },
      { who: "Relay", text: "Posting maple 472." },
    ]);
    expect(parseLiveCallNotes("hello")).toBeNull();
  });

  test("long call records keep the first and last exchanges and the full text between them", () => {
    const text = "many words ".repeat(2000).trim();
    const notes = liveCallNotes([
      { who: "caller", text: "The first question" },
      { who: "assistant", text },
      { who: "caller", text: "The last question" },
    ], "Relay")!;
    expect(parseLiveCallNotes(notes)).toEqual([
      { who: "Caller", text: "The first question" },
      { who: "Relay", text },
      { who: "Caller", text: "The last question" },
    ]);
  });

  test("a call record is titled with the caller's first real request", () => {
    expect(
      liveCallTitle([
        { who: "Caller", text: "Hey, hi." },
        { who: "Relay", text: "Hi! What do you need?" },
        {
          who: "Caller",
          text: "Okay so, ask Mia whether the walrus deck is ready for Friday's board review, and tell her it's urgent.",
        },
      ])
    ).toBe("Ask Mia whether the walrus deck is ready for Friday's board…");
    expect(liveCallTitle([{ who: "Caller", text: "Remember my gate code." }])).toBe("Remember my gate code");
    expect(liveCallTitle([{ who: "Caller", text: "Hi — could you make a grocery list for six" }])).toBe(
      "Could you make a grocery list for six"
    );
    expect(liveCallTitle([{ who: "Caller", text: "Hello?" }, { who: "Relay", text: "Post it now please" }])).toBeNull();
  });

  test("the chat hides the note meant for the agent, from this version and the last", () => {
    expect(withoutCallerWords(`Post maple 472\n\n${CALL_NOTE_PREFIX}. The latest exchange:\nCaller: hi)`)).toBe("Post maple 472");
    expect(withoutCallerWords('Post maple 472\n\n(The caller\'s own words, from speech-to-text: "post maple")')).toBe(
      "Post maple 472"
    );
    expect(withoutCallerWords("plain")).toBe("plain");
  });

  test("no notes when the caller never spoke", () => {
    expect(liveCallNotes([{ who: "assistant", text: "Hi there!" }], "Relay")).toBeNull();
  });

  test("notes wait for the bot to be idle, and give up rather than interrupt work", async () => {
    let clock = 0;
    const timeline = [true, true, false, false, false, false, false, false, false, false];
    let polls = 0;
    const posted: string[] = [];
    const ok = await postWhenIdle({
      busy: async () => timeline[Math.min(polls++, timeline.length - 1)]!,
      post: async () => posted.push("notes"),
      quietMs: 1500,
      pollMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(ok).toBe(true);
    expect(clock).toBe(2500);
    expect(posted).toEqual(["notes"]);
    clock = 0;
    const gaveUp = await postWhenIdle({
      busy: async () => true,
      post: async () => posted.push("late"),
      timeoutMs: 5000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(gaveUp).toBe(false);
    expect(posted).toEqual(["notes"]);
  });

  test("notes still post when the device slept past the wait, once the bot is quiet again", async () => {
    let clock = 0;
    let polls = 0;
    const posted: string[] = [];
    const ok = await postWhenIdle({
      // Busy while the phone is awake; it is locked after the second look and opened ten minutes later.
      busy: async () => ++polls <= 2,
      post: async () => posted.push("notes"),
      quietMs: 1000,
      timeoutMs: 5000,
      pollMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        clock += polls === 2 ? 10 * 60_000 : ms;
      },
    });
    expect(ok).toBe(true);
    expect(posted).toEqual(["notes"]);
  });

  test("a post that fails is tried again, and given up on if it keeps failing", async () => {
    let clock = 0;
    const timed = { now: () => clock, sleep: async (ms: number) => void (clock += ms) };
    let tries = 0;
    const ok = await postWhenIdle({
      busy: async () => false,
      post: async () => {
        if (++tries < 3) throw new Error("Couldn't reach OpenTeam.");
      },
      quietMs: 1000,
      ...timed,
    });
    expect(ok).toBe(true);
    expect(tries).toBe(3);
    tries = 0;
    const refused = postWhenIdle({
      busy: async () => false,
      post: async () => {
        tries++;
        throw new Error("No.");
      },
      quietMs: 1000,
      ...timed,
    });
    expect(refused).rejects.toThrow("No.");
    await refused.catch(() => {});
    expect(tries).toBe(3);
  });
});

describe("landed since the last call", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 17, 12, 0, s)).toISOString();
  const ended = Date.parse(at(10));
  test("results after the call, minus acknowledgements, relays and what came before", () => {
    const landed = landedSince(
      [
        { sender: "bot", content: "Posting it now.", createdAt: at(5) },
        { sender: "bot", content: "helicopter 186", createdAt: at(12) },
        { sender: "user", content: "Notes from a live call, for the record.", createdAt: at(14) },
        { sender: "bot", content: "Noted.", createdAt: at(15) },
        { sender: "bot", content: "ping", metadata: { toAgent: { name: "Worker" } }, createdAt: at(16) },
        { sender: "user", content: "RESULT 7", metadata: { fromAgent: { name: "Worker" } }, createdAt: at(18) },
      ],
      ended
    );
    expect(landed).toEqual(["helicopter 186", "Worker replied: RESULT 7"]);
  });

  test("typing in the chat after the call means they've seen it", () => {
    const landed = landedSince(
      [
        { sender: "bot", content: "helicopter 186", createdAt: at(12) },
        { sender: "user", content: "thanks!", createdAt: at(20) },
      ],
      ended
    );
    expect(landed).toEqual([]);
    expect(landedSince([{ sender: "bot", content: "x", createdAt: at(12) }], undefined)).toEqual([]);
  });

  test("the instructions list it for the greeting", () => {
    const text = liveInstructions({ botName: "R", history: [], landed: ["helicopter 186"], now: new Date(0) });
    expect(text).toContain("Landed since the caller's last call");
    expect(text).toContain("- helicopter 186");
  });
});

describe("config", () => {
  const ctx = { botName: "Relay", history: [{ author: "Caller", text: "hi" }], now: new Date(0) };

  test("a WebRTC session: model, voice, client delegation with an acknowledgement delay, nothing stored", () => {
    const session = liveSession({ ...DEFAULT_LIVE_CONFIG, voice: "cedar" }, ctx, "webrtc");
    expect(session).toMatchObject({
      model: "gpt-live-1.2",
      audio: { output: { voice: "cedar" } },
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
      store: false,
    });
    expect(session.instructions).toContain("You are Relay");
    expect("speech_eagerness" in session).toBe(false);
  });

  test("a reconnecting call's session starts with the call so far, newest kept", () => {
    const resume = [
      { who: "caller" as const, text: "Post fig 9." },
      { who: "assistant" as const, text: "Posting fig 9 now." },
      { who: "caller" as const, text: "  " },
    ];
    const session = liveSession(DEFAULT_LIVE_CONFIG, { ...ctx, resume }, "webrtc");
    expect(session.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Post fig 9." }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Posting fig 9 now." }] },
    ]);
    expect(liveSession(DEFAULT_LIVE_CONFIG, ctx, "webrtc").input).toBeUndefined();
    const long = Array.from({ length: 300 }, (_, i) => ({ who: "caller" as const, text: `line ${i} ${"word ".repeat(20)}` }));
    const items = liveSession(DEFAULT_LIVE_CONFIG, { ...ctx, resume: long }, "webrtc").input!;
    expect(items.length).toBeLessThanOrEqual(128);
    expect(JSON.stringify(items.at(-1))).toContain("line 299");
  });

  test("a WebSocket session also fixes the PCM format; eagerness is passed when not the default", () => {
    const session = liveSession({ ...DEFAULT_LIVE_CONFIG, speechEagerness: "low" }, ctx, "websocket");
    expect(session.audio).toEqual({ format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } });
    expect((session as unknown as Record<string, unknown>).speech_eagerness).toBe("low");
  });

  test("instructions follow the full-duplex policies and carry the caller's pace", () => {
    const text = liveInstructions({ ...ctx, speed: 1.15 });
    for (const heading of ["Backchannel policy:", "Interruption policy:", "Delegation policy:", "Results:", "Ending the call:"])
      expect(text).toContain(heading);
    expect(text).toContain("talk a bit faster than usual");
    expect(text).not.toContain("keep_listening");
    expect(livePace(1)).toBeNull();
    expect(livePace(0.9)).toContain("slower");
  });

  test("the recent chat is kept newest-first within budget, long messages clipped", () => {
    const history = Array.from({ length: 200 }, (_, i) => ({ author: "Caller", text: `message ${i} ${"x".repeat(300)}` }));
    history.push({ author: "Caller", text: `newest ${"y".repeat(2000)}` });
    const text = liveInstructions({ ...ctx, history });
    expect(text).toContain("newest");
    expect(text).not.toContain("message 0 ");
    expect(text).toContain(`${"y".repeat(500)}`);
    expect(text).not.toContain(`${"y".repeat(700)}`);
    expect(text.length / 4).toBeLessThan(16_384);
  });

  test("voice budgets rules and profile separately and keeps the newest whole records in each", () => {
    const list = (name: string) => Array.from({ length: 12 }, (_, i) => `${name} ${i} ${"z".repeat(400)} END`);
    const memory = { rules: list("rule"), profile: list("profile") };
    const text = liveInstructions({ ...ctx, memory });
    for (const name of ["rule", "profile"]) {
      expect(text).toContain(`${name} 0 ${"z".repeat(400)} END`);
      expect(text).not.toContain(`${name} 11 `);
      expect(text.indexOf(`${name} 0 `)).toBeLessThan(text.indexOf(`${name} 1 `));
    }
    expect(text.indexOf("rule 0 ")).toBeLessThan(text.indexOf("Saved facts about the caller"));
    expect(text.indexOf("profile 0 ")).toBeGreaterThan(text.indexOf("Saved facts about the caller"));
  });
});

// Gemini Live duplex: the voice acts through functions, and results ride their results.
const gCaller = (id: string, text: string) => [
  { event_type: "output.transcript.start", transcript_id: id, source: "user" },
  { event_type: "output.transcript.delta", transcript_id: id, transcription_type: "final", text },
  { event_type: "output.transcript.stop", transcript_id: id },
];
const gVoice = (id: string, text: string) => [
  { event_type: "output.transcript.start", transcript_id: id, source: "model" },
  { event_type: "output.transcript.delta", transcript_id: id, transcription_type: "interim", text: "ignored " },
  { event_type: "output.transcript.delta", transcript_id: id, transcription_type: "final", text },
  { event_type: "output.transcript.stop", transcript_id: id },
];
const gCall = (call_id: string, name: string, args: Record<string, unknown> = {}) => ({
  event_type: "function_call",
  call_id,
  name,
  arguments: args,
});
const results = (socket: FakeSocket) => socket.sent.filter((e) => e.event_type === "function_result");

describe("Gemini Live duplex", () => {
  test("the open event channel starts the call; transcripts use committed text only", async () => {
    const t = setup({ protocol: geminiLiveProtocol(), greeting: "Greet them." });
    let opened = false;
    void t.session.opened.then(() => (opened = true));
    await Bun.sleep(0);
    expect(opened).toBe(true);
    // No text turns mid-session: the greeting is in the system instruction, so nothing is sent for it.
    expect(t.socket.sent).toEqual([]);
    for (const e of [...gCaller("t1", "Hi there."), ...gVoice("t2", "Hey!"), ...gCaller("t3", "How are you?")]) t.socket.emit(e);
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "Hi there." },
      { who: "assistant", text: "Hey!" },
      { who: "caller", text: "How are you?" },
    ]);
    void t.session.close();
    expect(t.socket.sent.at(-1)).toEqual({ event_type: "interaction.complete" });
  });

  test("a quick result rides send_task's own result, with the voice's summary in the handoff", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Post blue falcon in the chat.")) t.socket.emit(e);
    t.socket.emit(gCall("c1", "send_task", { request: "Post 'blue falcon' in the chat" }));
    // Nothing answers the call yet: the handoff note waits for the receipt.
    expect(results(t.socket)).toEqual([]);
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    expect(withoutCallerWords(t.delegated[0]!)).toBe("Post blue falcon in the chat.");
    expect(t.delegated[0]).toContain(`summed up as "Post 'blue falcon' in the chat"`);
    t.session.deliver("Agent update: posted blue falcon in the chat.");
    const [result] = results(t.socket);
    expect(result).toMatchObject({ call_id: "c1", name: "send_task", is_error: false });
    expect(JSON.parse(result.result)).toEqual({ status: "done", update: "Agent update: posted blue falcon in the chat." });
    void t.session.close();
  });

  test("a slow job's call returns that it's still working; the result rides an open check_work", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Book the 7pm table.")) t.socket.emit(e);
    t.socket.emit(gCall("c1", "send_task", { request: "Book the 7pm table" }));
    await t.tick(2100);
    await t.tick(GEMINI_RECEIPT_MS);
    const receipt = JSON.parse(results(t.socket)[0].result);
    expect(receipt.status).toBe("working");
    expect(receipt.note).toContain("check_work");
    // The voice keeps a check open; with nothing new it returns empty after a while.
    t.socket.emit(gCall("k1", "check_work"));
    await t.tick(GEMINI_CHECK_MS);
    expect(JSON.parse(results(t.socket)[1].result)).toMatchObject({ updates: [] });
    t.socket.emit(gCall("k2", "check_work"));
    await t.tick(1000);
    t.session.deliver("Agent update: booked 7pm at Nopa.");
    const last = results(t.socket).at(-1);
    expect(last.call_id).toBe("k2");
    expect(JSON.parse(last.result)).toEqual({ updates: ["Agent update: booked 7pm at Nopa."] });
    void t.session.close();
  });

  test("updates with no open call wait for the next one; context rides along unspoken", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    t.session.note("The caller typed in the chat: lunch is at noon");
    t.session.deliver("Agent update: Sam replied yes.");
    expect(results(t.socket)).toEqual([]);
    t.socket.emit(gCall("k1", "check_work"));
    expect(JSON.parse(results(t.socket)[0].result)).toEqual({
      updates: ["Agent update: Sam replied yes."],
      context: ["The caller typed in the chat: lunch is at noon"],
    });
    void t.session.close();
  });

  test("a request spoken while the voice is already answering is still handed off", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    const [start, delta, stop] = gCaller("t1", "Post fig 9 in the chat.");
    t.socket.emit(start);
    t.socket.emit(delta);
    // The voice starts before the caller's utterance is closed, so the closing space lands after its first words.
    t.socket.emit({ event_type: "output.transcript.start", transcript_id: "t2", source: "model" });
    t.socket.emit({ event_type: "output.transcript.delta", transcript_id: "t2", transcription_type: "final", text: "Posting" });
    t.socket.emit(stop);
    t.socket.emit({ event_type: "output.transcript.delta", transcript_id: "t2", transcription_type: "final", text: " fig 9 now." });
    t.socket.emit(gCall("c1", "send_task", { request: "Post fig 9" }));
    await t.tick(2100);
    expect(t.delegated.map(withoutCallerWords)).toEqual(["Post fig 9 in the chat."]);
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "Post fig 9 in the chat." },
      { who: "assistant", text: "Posting fig 9 now." },
    ]);
    void t.session.close();
  });

  test("a send_task the caller revised is answered when the two go as one request", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Post fig 9 in the chat.")) t.socket.emit(e);
    t.socket.emit(gCall("c1", "send_task", { request: "Post fig 9" }));
    for (const e of gCaller("t2", "Actually, make it fig 10.")) t.socket.emit(e);
    t.socket.emit(gCall("c2", "send_task", { request: "Post fig 10" }));
    await t.tick(2100);
    expect(t.delegated).toHaveLength(1);
    const merged = results(t.socket);
    expect(merged.map((r) => r.call_id)).toEqual(["c1"]);
    expect(JSON.parse(merged[0].result).status).toBe("merged");
    t.session.deliver("Agent update: posted fig 10.");
    expect(results(t.socket).map((r) => r.call_id)).toEqual(["c1", "c2"]);
    // Nothing is left open to report as still running.
    await t.tick(GEMINI_RECEIPT_MS + 100);
    expect(results(t.socket)).toHaveLength(2);
    void t.session.close();
  });

  test("a progress question handed off answers at once, without reaching the agent", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Is it done yet?")) t.socket.emit(e);
    t.socket.emit(gCall("c1", "send_task", { request: "Check whether it's done" }));
    await t.tick(2100);
    expect(t.delegated).toEqual([]);
    const result = JSON.parse(results(t.socket)[0].result);
    expect(result.status).toBe("not handed off");
    expect(result.note).toContain("question about progress");
    void t.session.close();
  });

  test("search_history answers from the chat, or says to hand the question off", async () => {
    const search = async (q: string) =>
      q.includes("gate") ? { found: 1, text: "- (Dec 2) Caller: the gate code is 4417" } : { found: 0, text: "" };
    const t = setup({ protocol: geminiLiveProtocol(), host: { search } });
    t.socket.emit(gCall("s1", "search_history", { query: "gate code" }));
    t.socket.emit(gCall("s2", "search_history", { query: "boat name" }));
    await Bun.sleep(10);
    const [hit, miss] = results(t.socket).map((r) => JSON.parse(r.result));
    expect(hit.found).toBe(1);
    expect(hit.matches).toContain("4417");
    expect(miss).toMatchObject({ found: 0 });
    expect(miss.note).toContain("send_task");
    void t.session.close();
  });

  test("end_call hangs up once the goodbye has played out", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Thanks, that's all.")) t.socket.emit(e);
    for (const e of gVoice("t2", "Bye now!")) t.socket.emit(e);
    t.socket.emit(gCall("e1", "end_call"));
    await t.tick(500);
    expect(t.ended).toBe(0);
    await t.tick(1300);
    expect(t.ended).toBe(1);
  });

  test("a reattached interaction keeps its open calls; a new one forgets them", async () => {
    const t = setup({ protocol: geminiLiveProtocol() });
    for (const e of gCaller("t1", "Post fig 9.")) t.socket.emit(e);
    t.socket.emit(gCall("c1", "send_task", { request: "Post fig 9" }));
    await t.tick(2100);
    const same = new FakeSocket();
    t.session.reconnect(same, undefined, { fresh: false });
    t.session.deliver("Agent update: posted fig 9.");
    expect(results(same)[0]).toMatchObject({ call_id: "c1" });
    const fresh = new FakeSocket();
    t.session.reconnect(fresh, LIVE_VOICE_CHANGED);
    t.session.deliver("Agent update: posted fig 10.");
    expect(results(fresh)).toEqual([]);
    fresh.emit(gCall("k1", "check_work"));
    const body = JSON.parse(results(fresh)[0].result);
    expect(body.updates).toEqual(["Agent update: posted fig 10."]);
    // The new interaction is caught up, silently, on what came back before it.
    expect(body.context.join("\n")).toContain("Agent update: posted fig 9.");
    void t.session.close();
  });

  test("the interaction carries the tools, the opening cue and a picked-up call's transcript", () => {
    const ctx = { botName: "Relay", history: [], now: new Date(0), bots: ["Relay", "Atlas"] };
    const fresh = geminiInteraction(DEFAULT_GEMINI_LIVE_CONFIG, ctx);
    expect(fresh.system_instruction).toContain("When the call connects: The call just connected");
    expect(fresh.system_instruction).toContain('other bots: "Atlas"');
    expect(fresh.tools.map((t) => t.name)).toContain("transfer_call");
    const resumed = geminiInteraction(DEFAULT_GEMINI_LIVE_CONFIG, {
      ...ctx,
      resume: [{ who: "caller", text: "Post fig 9." }],
    });
    expect(resumed.system_instruction).toContain("The line dropped");
    expect(resumed).toMatchObject({ input_mode: "silent", input: [{ type: "user_input" }] });
    expect(geminiTools({ botName: "Relay", bots: ["Relay"] }).map((t) => t.name)).not.toContain("transfer_call");
  });
});

describe("putting a call through", () => {
  test("a turn asking to be put through names one of the caller's bots", () => {
    const bots = ["Atlas", "Atlas Two", "Ledger"];
    expect(transferTarget("Can you put me through to Atlas Two?", bots)).toBe("Atlas Two");
    expect(transferTarget("Let me talk to Ledger please", bots)).toBe("Ledger");
    expect(transferTarget("Transfer me over to atlas.", bots)).toBe("Atlas");
    expect(transferTarget("Tell Atlas the meeting moved", bots)).toBeNull();
    expect(transferTarget("Put me through to Bob", bots)).toBeNull();
    // Passing work along is a request for the agent, not a transfer.
    expect(transferTarget("Pass this to Atlas and ask him to review it.", bots)).toBeNull();
    expect(transferTarget("Hand this over to Ledger.", bots)).toBeNull();
    expect(transferTarget("Pass the call to Ledger.", bots)).toBe("Ledger");
  });

  test("on gpt-live, a handoff that asks for another bot moves the call instead of reaching the agent", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    t.socket.emit(caller("Put me through to Atlas."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(5);
    expect(asked).toEqual(["Atlas"]);
    await t.tick(2100);
    expect(t.delegated).toEqual([]);
    expect(t.socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "d1" });
    expect(t.socket.sent.at(-1).content).toContain("putting them through to Atlas");
    void t.session.close();
  });

  test("a voice that says it's putting the caller through, and hands nothing off, still moves the call", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas", "Ledger"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    t.socket.emit(caller("Please put me through to Atlas."));
    t.socket.emit(voice("Putting you through to Atlas now."));
    await t.tick(1000);
    expect(asked).toEqual([]);
    await t.tick(1000);
    expect(asked).toEqual(["Atlas"]);
    // Once: a handoff that turns up late, and the line standing longer, move nothing more.
    t.socket.emit(delegation("d1"));
    await t.tick(4000);
    expect(asked).toEqual(["Atlas"]);
    expect(t.delegated).toEqual([]);
    void t.session.close();
  });

  test("the voice's own line moves the call only to the bot the caller asked for", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas", "Ledger"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    // Work passed along, with the voice saying so in a transfer's words.
    t.socket.emit(caller("Tell Atlas the meeting moved."));
    t.socket.emit(voice("Passing you over to Atlas with that."));
    await t.tick(2000);
    // Another bot than the one asked for.
    t.socket.emit(caller("Put me through to Ledger."));
    t.socket.emit(voice("Putting you through to Atlas."));
    await t.tick(2000);
    // Asked, and answered with something else.
    t.socket.emit(caller("Can I talk to Atlas?"));
    t.socket.emit(voice("Atlas handles your growth numbers. Want me to put you through?"));
    await t.tick(2000);
    expect(asked).toEqual([]);
    void t.session.close();
  });

  test("only a line that says the call is moving now counts as putting the caller through", () => {
    const bots = ["Atlas", "Atlas Two", "Ledger"];
    expect(putThroughTo("Putting you through to Atlas now.", bots)).toBe("Atlas");
    expect(putThroughTo("Sure. I’ll connect you with Ledger, one moment.", bots)).toBe("Ledger");
    expect(putThroughTo("Let me transfer you over to Atlas Two.", bots)).toBe("Atlas Two");
    // An offer, a refusal, a plan, a question, or an account of what happened.
    expect(putThroughTo("Want me to pass anything on before I put you through to Atlas?", bots)).toBeNull();
    expect(putThroughTo("I can't connect you with Atlas right now.", bots)).toBeNull();
    expect(putThroughTo("I'll put you through to Atlas once the list is in the chat.", bots)).toBeNull();
    expect(putThroughTo("Ledger put you through to me because you asked about growth.", bots)).toBeNull();
    expect(putThroughTo("Should I be putting you through to Atlas?", bots)).toBeNull();
    // Someone who isn't one of the caller's bots.
    expect(putThroughTo("Putting you through to the billing team now.", bots)).toBeNull();
  });

  test("a caller's last word landing after the voice began its line still moves the call", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    // As gpt-live sends it: both sides in pieces, each other's in between.
    t.socket.emit(voice("Hi, what can I help with?"));
    await t.tick(3000);
    t.socket.emit(caller("Please put me through to"));
    await t.tick(300);
    t.socket.emit(voice("Putting you"));
    await t.tick(100);
    t.socket.emit(caller(" Atlas"));
    await t.tick(100);
    t.socket.emit(voice(" through to Atlas."));
    await t.tick(2000);
    expect(asked).toEqual(["Atlas"]);
    void t.session.close();
  });

  test("the caller talking over the voice's line doesn't stop the call moving", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    t.socket.emit(caller("Please put me through to Atlas."));
    t.socket.emit(voice("Putting you through to Atlas now."));
    await t.tick(400);
    t.socket.emit(caller("Thanks."));
    await t.tick(2000);
    expect(asked).toEqual(["Atlas"]);
    void t.session.close();
  });

  test("a handoff's transfer isn't made a second time by the line the voice then says", async () => {
    const asked: string[] = [];
    const t = setup({ bots: ["Atlas"], host: { transfer: async (bot) => (asked.push(bot), bot) } });
    t.socket.emit(caller("Put me through to Atlas."));
    t.socket.emit(delegation("d1"));
    await Bun.sleep(5);
    t.socket.emit(voice("Putting you through to Atlas."));
    await t.tick(4000);
    expect(asked).toEqual(["Atlas"]);
    void t.session.close();
  });

  test("on Gemini, transfer_call's result says the line is moving, or why not", async () => {
    const t = setup({
      protocol: geminiLiveProtocol(),
      host: { transfer: async (bot) => (bot === "Atlas" ? bot : Promise.reject(new Error(`There's no bot called ${bot}.`))) },
    });
    t.socket.emit(gCall("x1", "transfer_call", { bot: "Atlas" }));
    t.socket.emit(gCall("x2", "transfer_call", { bot: "Zed" }));
    await Bun.sleep(5);
    const [ok, no] = results(t.socket).map((r) => JSON.parse(r.result));
    expect(ok.transferred_to).toBe("Atlas");
    expect(no.error).toContain("no bot called Zed");
    void t.session.close();
  });
});
