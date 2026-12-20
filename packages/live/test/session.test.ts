import { describe, expect, test } from "bun:test";
import {
  CALL_NOTE_PREFIX,
  chatgptLiveProtocol,
  chatgptLiveSession,
  chunkText,
  DEFAULT_LIVE_CONFIG,
  LIVE_GREETING,
  landedSince,
  liveCallNotes,
  liveCallTitle,
  LiveChatFeed,
  liveInstructions,
  livePace,
  liveProtocol,
  LiveSession,
  liveSession,
  type LiveHost,
  type LiveProtocol,
  type LiveSessionOptions,
  type LiveSocket,
  liveUpdate,
  nextLiveSpeed,
  openaiLiveProtocol,
  parseLiveCallNotes,
  isFarewell,
  isStatusCheck,
  postWhenIdle,
  saysWait,
  withoutCallerWords,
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
  options: LiveSessionOptions & { protocol?: LiveProtocol; host?: Partial<LiveHost>; fail?: boolean } = {}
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
    const t = setup();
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

  test("a caller who keeps talking still gets the work sent once they pause, after the maximum hold", async () => {
    const t = setup();
    t.socket.emit(caller("Post fig 9."));
    t.socket.emit(delegation("d1"));
    for (let i = 0; i < 9; i++) {
      t.clock.now += 1100;
      t.socket.emit(caller(" and so on"));
    }
    await t.tick(0);
    expect(t.delegated).toEqual([]);
    await t.tick(800);
    expect(t.delegated).toHaveLength(1);
    void t.session.close();
  });

  test("ChatGPT's delegations carry a transcript tail that can be cut short; the caller's words lead", async () => {
    const t = setup({ protocol: chatgptLiveProtocol, holdMs: 0 });
    t.socket.emit({ type: "input_transcript.added", item: { text: "Second, post telescope" } });
    t.socket.emit({ type: "input_transcript.added", item: { text: " seven four nine." } });
    // As seen on the wire: the delegation carried only the last word.
    t.socket.emit({
      type: "delegation.created",
      item: { id: "item_1", type: "delegation", target: "client", content: [{ type: "input_text", text: "nine" }] },
    });
    await Bun.sleep(0);
    expect(withoutCallerWords(t.delegated[0]!)).toBe("Second, post telescope seven four nine.");
    expect(t.delegated[0]).toContain("The request above is the caller's own words");
    expect(t.socket.sent.at(-1)).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "item_1",
      channel: "commentary",
      content: [{ type: "input_text", text: "Your agent has the request now, but it isn't done yet: only an agent update saying so means it is." }],
    });
    // With no transcript of its own (none arrived yet), the delegation's text is the request.
    t.socket.emit({
      type: "delegation.created",
      item: { id: "item_2", type: "delegation", target: "client", content: [{ type: "input_text", text: "Post blue falcon" }] },
    });
    await Bun.sleep(0);
    expect(withoutCallerWords(t.delegated[1]!)).toBe("Post blue falcon");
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
    const t = setup({ protocol: chatgptLiveProtocol });
    t.socket.emit({ type: "input_transcript.added", item: { text: "Okay, that's everything, thanks. Bye." } });
    t.socket.emit({
      type: "delegation.created",
      item: { id: "item_1", type: "delegation", target: "client", content: [{ type: "input_text", text: "Okay, that's everything, thanks. Bye." }] },
    });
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

describe("protocols", () => {
  test("OpenAI Live events normalize; other delegation targets are server-side", () => {
    const p = openaiLiveProtocol;
    expect(p.parse({ type: "session.started", session: { id: "s" } })).toEqual([{ type: "started", sessionId: "s" }]);
    expect(p.parse(delegation("d"))).toEqual([{ type: "delegation", id: "d" }]);
    expect(p.parse({ ...delegation("d"), delegation: { id: "d", target: "responses" } })).toEqual([]);
    expect(p.parse({ type: "error", error: { message: "bad", code: "x" } })).toEqual([
      { type: "error", message: "bad", code: "x" },
    ]);
    expect(p.parse({ type: "session.usage.updated" })).toEqual([]);
  });

  test("long context is split to the protocol's append limit", () => {
    const long = "word ".repeat(1000).trim();
    const openai = openaiLiveProtocol.speak(long, null) as { content: string }[];
    expect(openai.length).toBe(3);
    expect(openai.map((e) => e.content).join("")).toBe(long);
    const chatgpt = chatgptLiveProtocol.think(long, null) as { content: { text: string }[] }[];
    expect(chatgpt.every((e) => new TextEncoder().encode(e.content[0]!.text).length <= 500)).toBe(true);
    expect(chatgpt.map((e) => e.content[0]!.text).join("")).toBe(long);
    expect(chunkText("héllo wörld", 6).join("")).toBe("héllo wörld");
  });

  test("ChatGPT context: speakable results, quiet commentary for notes, session-wide without a delegation", () => {
    expect(chatgptLiveProtocol.speak("fig 9 posted", null)).toEqual([
      { type: "session.context.append", channel: "speakable", content: [{ type: "input_text", text: "fig 9 posted" }] },
    ]);
    expect(chatgptLiveProtocol.think("typed", null)).toEqual([
      { type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text: "typed" }] },
    ]);
    expect(liveProtocol("chatgpt")).toBe(chatgptLiveProtocol);
    expect(liveProtocol("openai")).toBe(openaiLiveProtocol);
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
});

describe("call notes", () => {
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

  test("a WebSocket session also fixes the PCM format; eagerness is passed when not the default", () => {
    const session = liveSession({ ...DEFAULT_LIVE_CONFIG, speechEagerness: "low" }, ctx, "websocket");
    expect(session.audio).toEqual({ format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } });
    expect((session as unknown as Record<string, unknown>).speech_eagerness).toBe("low");
  });

  test("ChatGPT's session is the same instructions with client delegation", () => {
    const session = chatgptLiveSession(DEFAULT_LIVE_CONFIG, ctx);
    expect(session.delegation).toEqual({ type: "client" });
    expect(session.instructions).toBe(liveInstructions(ctx));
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

  test("saved facts go in, newest kept when they're too long", () => {
    const memories = Array.from({ length: 30 }, (_, i) => `fact ${i} ${"z".repeat(120)}`);
    const text = liveInstructions({ ...ctx, memories });
    expect(text).toContain("fact 29");
    expect(text).not.toContain("fact 0 ");
  });
});
