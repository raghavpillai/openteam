import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_TOOLS,
  liveInstructions,
  liveSession,
  LiveSession,
  type LiveSessionOptions,
  type LiveSocket,
  HEARD_PREFIX,
  liveCallNotes,
  LiveChatFeed,
  liveUpdate,
  postWhenIdle,
  landedSince,
  parseLiveCallNotes,
  liveCallTitle,
  nextLiveSpeed,
  searchChat,
  withoutCallerWords,
  searchTerms,
  snippet,
  type LiveSearchHit,
} from "../src/index";

class FakeSocket implements LiveSocket {
  readyState = 1;
  sent: any[] = [];
  private listeners = new Map<string, ((event: any) => void)[]>();
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    for (const l of this.listeners.get("close") ?? []) l({});
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(event: unknown) {
    for (const l of this.listeners.get("message") ?? []) l({ data: JSON.stringify(event) });
  }
  types() {
    return this.sent.map((e) => e.type);
  }
}

/** base64 of `ms` of PCM16 24 kHz audio. */
const audio = (ms: number) => Buffer.alloc(Math.round((ms / 1000) * 24_000) * 2).toString("base64");

function setup(options: LiveSessionOptions = {}) {
  let clock = 0;
  const socket = new FakeSocket();
  const delegated: string[] = [];
  let stopped = 0;
  const session = new LiveSession(
    socket,
    {
      delegate: async (request) => {
        delegated.push(request);
      },
      stopAudio: () => stopped++,
    },
    { now: () => clock, ...options }
  );
  return {
    socket,
    session,
    delegated,
    stopped: () => stopped,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("LiveSession", () => {
  test("a note adds context without asking for a response", () => {
    const { socket, session } = setup();
    socket.emit({ type: "session.updated" });
    const before = socket.sent.length;
    session.note("The caller typed in the chat: hi");
    expect(socket.sent.slice(before).map((e) => e.type)).toEqual(["conversation.item.create"]);
    expect(socket.sent.at(-1).item.role).toBe("system");
  });

  test("the greeting is a cue read with the session instructions, not a replacement for them", () => {
    const { socket } = setup({ greeting: "Greet the caller." });
    expect(socket.sent.map((e) => e.type)).toEqual(["conversation.item.create", "response.create"]);
    expect(socket.sent[0].item).toMatchObject({ role: "system", content: [{ text: "Greet the caller." }] });
    expect(socket.sent[1].response).toBeUndefined();
  });

  test("barge-in truncates the playing item at what was actually heard", () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a1", delta: audio(3000) });
    t.tick(1200);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    const truncate = t.socket.sent.find((e) => e.type === "conversation.item.truncate");
    expect(truncate).toEqual({
      type: "conversation.item.truncate",
      item_id: "a1",
      content_index: 0,
      audio_end_ms: 1200,
    });
    expect(t.stopped()).toBe(1);
    expect(t.session.speaking()).toBe(false);
  });

  test("speech while the assistant is quiet is not a barge-in", () => {
    const t = setup();
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a1", delta: audio(500) });
    t.tick(800);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    expect(t.socket.types()).not.toContain("conversation.item.truncate");
    expect(t.stopped()).toBe(0);
  });

  const call = (id: string, request: string, kind?: "new" | "change") => ({
    type: "response.output_item.done",
    item: {
      type: "function_call",
      name: "delegate",
      call_id: id,
      arguments: JSON.stringify({ request, kind }),
    },
  });

  const listen = (id: string, why: "unfinished" | "away") => ({
    type: "response.output_item.done",
    item: {
      type: "function_call",
      name: "keep_listening",
      call_id: id,
      arguments: JSON.stringify({ why }),
    },
  });
  const responseCreates = (t: ReturnType<typeof setup>) =>
    t.socket.types().filter((x) => x === "response.create").length;

  test("an unfinished sentence gets a moment to go on, then an answer", async () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(listen("l1", "unfinished"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    expect(responseCreates(t)).toBe(0);
    // An update that lands meanwhile waits too.
    t.session.deliver("Agent update: maple 472");
    t.tick(1400);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(0);
    t.tick(200);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(1);
    expect(
      t.socket.sent.some((e) => e.item?.content?.[0]?.text === "Agent update: maple 472")
    ).toBe(true);
    // Asked to answer and it still wants to wait: it's told to answer instead.
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit(listen("l2", "unfinished"));
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    expect(responseCreates(t)).toBe(2);
    expect(t.socket.sent.find((e) => e.item?.call_id === "l2").item.output).toContain(
      "Answer them now"
    );
  });

  test("an update with nothing new gets no spoken turn and no prompt", async () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        name: "keep_listening",
        call_id: "l1",
        arguments: JSON.stringify({ why: "nothing_new" }),
      },
    });
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    t.tick(5000);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(0);
    // Later updates still go out.
    t.session.deliver("Agent update: maple 472");
    expect(responseCreates(t)).toBe(1);
  });

  test("the caller going on cancels the prompt", async () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(listen("l1", "unfinished"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    t.tick(900);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.tick(5000);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(0);
  });

  test("a caller who goes on before the listening turn ends gets no prompt", async () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(listen("l1", "unfinished"));
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.socket.emit({ type: "response.done", response: { id: "r1", status: "cancelled" } });
    t.tick(3000);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(0);
  });

  test("after hold on, the voice waits for the caller however long it takes", async () => {
    const t = setup();
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(listen("l1", "away"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    t.session.deliver("Agent update: maple 472");
    t.tick(30_000);
    await Bun.sleep(80);
    expect(responseCreates(t)).toBe(0);
    // Back: the caller's turn gets its own answer, and the update follows it.
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a2", delta: audio(500) });
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    expect(responseCreates(t)).toBe(1);
  });

  test("keeping listening isn't moving on from a held handoff", async () => {
    const t = setup({ holdMs: 2000 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a1", delta: audio(500) });
    t.socket.emit(call("c1", "Post windmill 673"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    t.tick(600);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.tick(400);
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit(listen("l1", "unfinished"));
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    t.tick(100);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
  });

  test("each caller turn's transcription reaches the voice as a silent note", () => {
    const t = setup();
    t.socket.emit({ type: "conversation.item.added", item: { id: "u1" } });
    t.socket.emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "Remember ostrich one eight eight.",
    });
    expect(t.socket.types()).toEqual(["conversation.item.create"]);
    expect(t.socket.sent[0].item.content[0].text).toBe(
      `${HEARD_PREFIX} "Remember ostrich one eight eight."`
    );
  });

  test("a handoff carries the caller's transcribed words, each line once", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit({ type: "conversation.item.added", item: { id: "u1" } });
    t.socket.emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "Ask Worker for fixture row scarecrow.",
    });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(call("c1", "Ask Worker for fixture rose-carrot"));
    t.socket.emit(call("c2", "Post fig 9", "new"));
    await Bun.sleep(0);
    expect(t.delegated).toEqual([
      "Ask Worker for fixture rose-carrot\n\n(The caller's own words, from speech-to-text, which reads names and codes more reliably than the voice: \"Ask Worker for fixture row scarecrow.\" Where a value differs from the request above, go with the caller's words.)",
      "Post fig 9",
    ]);
  });

  test("delegate answers the tool at once; a silent tool call gets a follow-up turn", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(call("c1", "Post maple 472"));
    expect(t.socket.sent[0]).toMatchObject({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "c1" },
    });
    await Bun.sleep(0);
    expect(t.delegated).toEqual(["Post maple 472"]);
    // The follow-up response waits for the current one to finish.
    expect(t.socket.types()).not.toContain("response.create");
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    expect(t.socket.types()).toContain("response.create");
  });

  test("search results always get their own answer, after the response that searched", async () => {
    let finish: (text: string) => void = () => {};
    const socket = new FakeSocket();
    const queries: string[] = [];
    new LiveSession(socket, {
      delegate: async () => {},
      search: (query) => {
        queries.push(query);
        return new Promise((resolve) => (finish = resolve));
      },
    });
    const search = (id: string) => ({
      type: "response.output_item.done",
      item: { type: "function_call", name: "search_chat", call_id: id, arguments: '{"query":"locker code"}' },
    });
    // Result lands after the searching response finished: answered at once.
    socket.emit({ type: "response.created", response: { id: "r1" } });
    socket.emit(search("s1"));
    socket.emit({ type: "response.done", response: { id: "r1" } });
    expect(queries).toEqual(["locker code"]);
    expect(socket.types()).not.toContain("response.create");
    finish("- Tue, Caller: my locker code is MINT-98");
    await Bun.sleep(0);
    expect(socket.sent.at(-2)).toMatchObject({ item: { type: "function_call_output", call_id: "s1" } });
    expect(socket.sent.at(-1).type).toBe("response.create");
    // Result lands while a response that already spoke is still going: answered right after it.
    socket.sent = [];
    socket.emit({ type: "response.created", response: { id: "r2" } });
    socket.emit({ type: "response.output_audio.delta", item_id: "a2", delta: audio(300) });
    socket.emit(search("s2"));
    finish("nothing");
    await Bun.sleep(0);
    expect(socket.types()).toEqual(["conversation.item.create"]);
    socket.emit({ type: "response.done", response: { id: "r2" } });
    expect(socket.types()).toEqual(["conversation.item.create", "response.create"]);
  });

  test("the caller can change the speaking speed by voice, applied between turns and kept", () => {
    const socket = new FakeSocket();
    const kept: number[] = [];
    new LiveSession(socket, { delegate: async () => {}, speed: (v) => kept.push(v) }, { speed: 1.15 });
    const setSpeed = (id: string, change: string) => ({
      type: "response.output_item.done",
      item: { type: "function_call", name: "set_speed", call_id: id, arguments: JSON.stringify({ change }) },
    });
    socket.emit({ type: "response.created", response: { id: "r1" } });
    socket.emit(setSpeed("v1", "faster"));
    // The server only takes a speed change between turns, so it waits for the response to finish.
    expect(socket.types()).toEqual(["conversation.item.create"]);
    expect(socket.sent[0].item.output).toContain("set to fastest");
    expect(kept).toEqual([1.3]);
    socket.emit({ type: "response.done", response: { id: "r1" } });
    expect(socket.sent.slice(1)).toEqual([
      { type: "session.update", session: { type: "realtime", audio: { output: { speed: 1.3 } } } },
      { type: "response.create" },
    ]);
    // Already at the top: nothing changes, but the caller still hears why.
    socket.sent = [];
    socket.emit(setSpeed("v2", "faster"));
    expect(socket.sent[0].item.output).toContain("Already at the fastest");
    expect(socket.types()).toEqual(["conversation.item.create", "response.create"]);
    expect(kept).toEqual([1.3]);
    socket.sent = [];
    socket.emit(setSpeed("v3", "normal"));
    expect(socket.types()).toEqual(["conversation.item.create", "session.update", "response.create"]);
    expect(kept).toEqual([1.3, 1]);
    expect(nextLiveSpeed(1, "slower")).toBe(0.9);
    expect(nextLiveSpeed(0.9, "slower")).toBe(0.9);
    expect(nextLiveSpeed(1.2, "faster")).toBe(1.3);
  });

  test("a response that already spoke its acknowledgement gets no second turn", () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a1", delta: audio(900) });
    t.socket.emit(call("c1", "Post maple 472"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    expect(t.socket.types()).not.toContain("response.create");
  });

  test("handoffs wait for a quiet beat, so a correction travels with the request", async () => {
    const t = setup({ holdMs: 700 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a1", delta: audio(1000) });
    t.socket.emit(call("c1", "Post windmill 673"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    // The readback is still playing, then the caller corrects it.
    t.tick(1200);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.tick(2000);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.tick(400);
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit(call("c2", "Correction: post windmill 674 instead of windmill 673"));
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    t.tick(699);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
    t.tick(2);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([
      "Post windmill 673\n\nCorrection: post windmill 674 instead of windmill 673",
    ]);
  });

  test("a long-held handoff still waits for the answer to the caller's latest turn", async () => {
    const t = setup({ holdMs: 1500 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(call("c1", "Post bulldozer 948"));
    t.socket.emit({ type: "response.done", response: { id: "r1" } });
    // The caller keeps talking past the maximum hold.
    t.tick(100);
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.tick(15_000);
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
    t.tick(400);
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit(call("c2", "Post microscope 788 instead of bulldozer 948"));
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    // The correction just joined the batch, so it gets its own quiet beat.
    t.tick(1500);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([
      "Post bulldozer 948\n\nPost microscope 788 instead of bulldozer 948",
    ]);
  });

  test("a separate new task sends what was held, uncorrected, right away", async () => {
    const t = setup({ holdMs: 1500 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(call("c1", "Post accordion 857", "new"));
    t.socket.emit({ type: "response.done", response: { id: "r1", status: "completed" } });
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.tick(2000);
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit(call("c2", "Post pyramid 671", "new"));
    await Bun.sleep(0);
    expect(t.delegated).toEqual(["Post accordion 857"]);
  });

  test("answering the caller's next turn without a handoff sends what was held", async () => {
    const t = setup({ holdMs: 1500 });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit(call("c1", "Post accordion 857", "new"));
    t.socket.emit({ type: "response.done", response: { id: "r1", status: "completed" } });
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.tick(2000);
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.tick(300);
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit({ type: "response.output_audio.delta", item_id: "a2", delta: audio(1500) });
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
    t.socket.emit({ type: "response.done", response: { id: "r2", status: "completed" } });
    await Bun.sleep(80);
    expect(t.delegated).toEqual(["Post accordion 857"]);
  });

  test("a turn cut off by barge-in doesn't count as the caller moving on", async () => {
    const t = setup({ holdMs: 1500 });
    t.socket.emit(call("c1", "Post accordion 857", "new"));
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.socket.emit({ type: "response.done", response: { id: "r2", status: "cancelled" } });
    await Bun.sleep(80);
    expect(t.delegated).toEqual([]);
  });

  test("a correction chain longer than the maximum hold stays together", async () => {
    const t = setup({ holdMs: 2000 });
    const turn = async (id: string, request: string, kind: "new" | "change") => {
      t.socket.emit({ type: "input_audio_buffer.speech_started" });
      t.tick(4000);
      t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
      t.tick(400);
      t.socket.emit({ type: "response.created", response: { id } });
      t.socket.emit(call(id, request, kind));
      t.socket.emit({ type: "response.done", response: { id, status: "completed" } });
      t.tick(1500);
      await Bun.sleep(80);
    };
    await turn("r1", "Post crocodile 288", "new");
    await turn("r2", "Post avalanche 247 instead of crocodile 288", "change");
    await turn("r3", "Post pelican 868 instead, and nothing else", "change");
    // Twelve seconds after the first request, the chain is still one batch.
    expect(t.delegated).toEqual([]);
    t.tick(600);
    await Bun.sleep(80);
    expect(t.delegated).toEqual([
      "Post crocodile 288\n\nPost avalanche 247 instead of crocodile 288\n\nPost pelican 868 instead, and nothing else",
    ]);
  });

  test("hanging up sends held handoffs instead of dropping them", async () => {
    const t = setup({ holdMs: 700 });
    t.socket.emit(call("c1", "Post maple 472"));
    t.session.close();
    await Bun.sleep(0);
    expect(t.delegated).toEqual(["Post maple 472"]);
  });

  test("hanging up resolves once the held handoff has been posted", async () => {
    let posted = false;
    const socket = new FakeSocket();
    const session = new LiveSession(
      socket,
      { delegate: () => Bun.sleep(20).then(() => void (posted = true)) },
      { holdMs: 700 }
    );
    socket.emit({
      type: "response.output_item.done",
      item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"Post maple 472","kind":"new"}' },
    });
    await session.close();
    expect(posted).toBe(true);
  });

  test("agent updates wait for the caller and the pending reply, then go in once", () => {
    const t = setup();
    t.socket.emit({ type: "input_audio_buffer.speech_started" });
    t.session.deliver("Agent update: posted maple 472");
    expect(t.socket.types()).toEqual([]);
    t.socket.emit({ type: "input_audio_buffer.speech_stopped" });
    // The server is about to answer the caller's turn: still wait.
    t.session.deliver("Agent update: second");
    expect(t.socket.types()).toEqual([]);
    t.socket.emit({ type: "response.created", response: { id: "r2" } });
    t.socket.emit({ type: "response.done", response: { id: "r2" } });
    expect(t.socket.types()).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "response.create",
    ]);
    expect(t.socket.sent[0].item.role).toBe("system");
  });

  test("end_call hangs up after the goodbye has played", async () => {
    let ended = false;
    const socket = new FakeSocket();
    new LiveSession(socket, { delegate: async () => {}, ended: () => (ended = true) });
    socket.emit({
      type: "response.output_item.done",
      item: { type: "function_call", name: "end_call", call_id: "c9", arguments: "{}" },
    });
    expect(ended).toBe(false);
    await Bun.sleep(350);
    expect(ended).toBe(true);
  });
});

describe("messages", () => {
  test("agent posts and teammate replies become updates; the bot's own relays and caller posts don't", () => {
    expect(liveUpdate({ sender: "bot", content: "maple 472" })).toBe("Agent update: maple 472");
    expect(
      liveUpdate({ sender: "user", content: "hi", metadata: { fromAgent: { name: "Worker" } } })
    ).toBe("Agent update: Worker replied: hi");
    expect(
      liveUpdate({ sender: "bot", content: "ping", metadata: { toAgent: { name: "Worker" } } })
    ).toBeNull();
    expect(liveUpdate({ sender: "user", content: "Post maple 472" })).toBeNull();
  });

  test("the feed speaks results of the call's handoffs, and keeps typed messages and their replies silent", () => {
    const feed = new LiveChatFeed((m) => m.clientId === "call-1");
    expect(feed.next({ sender: "user", content: "Post maple 472", clientId: "call-1" })).toBeNull();
    expect(feed.next({ sender: "bot", content: "maple 472" })).toEqual({
      speak: true,
      text: "Agent update: maple 472",
    });

    const typed = feed.next({
      sender: "user",
      content: "Reply CHAT-ONLY-64 here, don't read it aloud.",
    });
    expect(typed?.speak).toBe(false);
    expect(typed?.text).toContain("The caller typed in the chat: Reply CHAT-ONLY-64");
    const reply = feed.next({ sender: "bot", content: "CHAT-ONLY-64" });
    expect(reply?.speak).toBe(false);
    expect(reply?.text).toContain("Agent update: CHAT-ONLY-64");

    // The next handoff from the call makes the agent's posts news again; earlier call notes are never news.
    expect(
      feed.next({ sender: "user", content: "Notes from a live call, for the record." })
    ).toBeNull();
    expect(feed.next({ sender: "user", content: "Post fig 9", clientId: "call-1" })).toBeNull();
    expect(feed.next({ sender: "bot", content: "fig 9" })?.speak).toBe(true);
    expect(feed.next({ sender: "bot", content: "Noted." })).toBeNull();
  });

  test("a teammate's reply is heard through the agent's post, once", () => {
    const feed = new LiveChatFeed(() => true);
    const reply = feed.next({
      sender: "user",
      content: "WORKER-ACK ROSE-29",
      metadata: { fromAgent: { name: "Worker" } },
    });
    expect(reply?.speak).toBe(false);
    expect(reply?.text).toContain("Agent update: Worker replied: WORKER-ACK ROSE-29");
    expect(feed.next({ sender: "bot", content: "Worker replied: WORKER-ACK ROSE-29" })?.speak).toBe(
      true
    );
    expect(feed.next({ sender: "bot", content: "WORKER-ACK ROSE-29" })).toEqual({
      speak: false,
      text: "Agent update: WORKER-ACK ROSE-29\n(The caller has already heard this.)",
    });
    expect(feed.next({ sender: "bot", content: "Worker also said ROSE-30 is free." })?.speak).toBe(
      true
    );
  });
});

describe("call notes", () => {
  test("the transcript follows conversation order, not transcription arrival", () => {
    const t = setup();
    t.socket.emit({ type: "conversation.item.added", item: { id: "u1" } });
    t.socket.emit({ type: "conversation.item.added", item: { id: "a1" } });
    // The assistant's line is done before the caller's transcription arrives.
    t.socket.emit({
      type: "response.output_audio_transcript.done",
      item_id: "a1",
      transcript: "Zebra lantern 543.",
    });
    t.socket.emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "The test marker is zebra lantern 543.",
    });
    expect(t.session.transcript()).toEqual([
      { who: "caller", text: "The test marker is zebra lantern 543." },
      { who: "assistant", text: "Zebra lantern 543." },
    ]);
    const notes = liveCallNotes(t.session.transcript(), "Relay")!;
    expect(notes).toContain("don't redo any of it");
    expect(notes).toContain("One correction from the call");
    expect(notes).toContain(
      "Caller: The test marker is zebra lantern 543.\nRelay: Zebra lantern 543."
    );
  });

  test("notes parse back into the call's lines for the chat's call record", () => {
    const notes = liveCallNotes(
      [
        { who: "caller", text: "Post maple 472: now" },
        { who: "assistant", text: "Posting maple 472." },
      ],
      "Relay"
    )!;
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
        { who: "Caller", text: "Okay so, ask Mia whether the walrus deck is ready for Friday's board review, and tell her it's urgent." },
      ])
    ).toBe("Ask Mia whether the walrus deck is ready for Friday's board…");
    expect(liveCallTitle([{ who: "Caller", text: "Remember my gate code." }])).toBe("Remember my gate code");
    expect(liveCallTitle([{ who: "Caller", text: "Hello?" }, { who: "Relay", text: "Post it now please" }])).toBeNull();
  });

  test("the chat can show a handoff without the note meant for the agent", async () => {
    const t = setup({ holdMs: 0 });
    t.socket.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Post maple 472" });
    t.socket.emit({ type: "response.created", response: { id: "r1" } });
    t.socket.emit({
      type: "response.output_item.done",
      item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"Post maple 472","kind":"new"}' },
    });
    await Bun.sleep(0);
    expect(t.delegated[0]).toContain("Post maple 472\n\n(The caller's own words");
    expect(withoutCallerWords(t.delegated[0]!)).toBe("Post maple 472");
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
    // Idle from the third poll (1000 ms); posts once it has been idle 1500 ms.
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

describe("search", () => {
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
    expect(out).not.toContain("PLUM");
    expect(out.indexOf("Relay: Got it")).toBeLessThan(out.indexOf("Caller: My locker code"));
  });

  test("no message with every word falls back to each word, best match first", async () => {
    const out = await searchChat("parcel bay", {
      channelId: "dm",
      botName: "Relay",
      deps: deps((q) => (q === "parcel bay" ? [] : q === "bay" ? [hit("m4", "dm", "2026-12-03T10:00:00Z")] : [])),
    });
    expect(out).toContain("Notes from an earlier call");
    expect(out).toContain("the parcel is in bay seven");
  });

  test("this chat's latest messages beat other chats crowding the server's results, and notes that repeat old values", async () => {
    const out = await searchChat("storage locker code", {
      channelId: "dm",
      botName: "Relay",
      max: 2,
      deps: {
        // The server's top results are other chats' and an old call's notes.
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
    expect(out).toContain("tangerine 456");
    expect(out).not.toContain("walrus");
  });

  test("nothing found says so instead of guessing", async () => {
    const out = await searchChat("zebra", { channelId: "dm", botName: "Relay", deps: deps(() => []) });
    expect(out).toContain("Don't guess");
  });

  test("snippets center on the match", () => {
    const text = `${"a ".repeat(400)}needle ${"b ".repeat(400)}`;
    const s = snippet(text, ["needle"], 50);
    expect(s).toContain("needle");
    expect(s.length).toBeLessThan(120);
    expect(s.startsWith("…") && s.endsWith("…")).toBe(true);
  });
});

describe("config", () => {
  test("session carries tools, VAD and transcription", () => {
    const session = liveSession(DEFAULT_LIVE_CONFIG, {
      botName: "Relay",
      history: [],
      now: new Date(0),
    });
    expect(session.tools).toBe(LIVE_TOOLS);
    expect(session.audio.input.turn_detection).toMatchObject({
      type: "server_vad",
      interrupt_response: true,
    });
    expect(session.audio.input).toHaveProperty("transcription");
  });

  test("instructions include the newest chat and clip long messages", () => {
    const text = liveInstructions({
      botName: "Relay",
      history: [
        { author: "Caller", text: "code is A1" },
        { author: "Caller", text: "x".repeat(2000) },
      ],
      now: new Date(0),
      timeZone: "UTC",
    });
    expect(text).toContain("Caller: code is A1");
    expect(text).not.toContain("x".repeat(600));
  });

  test("saved facts go in, newest kept when they're too long", () => {
    const text = liveInstructions({
      botName: "Relay",
      history: [],
      memories: ["old fact ".repeat(300), "The user's name is Sam."],
      now: new Date(0),
    });
    expect(text).toContain("Saved facts about the caller");
    expect(text).toContain("- The user's name is Sam.");
    expect(text).not.toContain("old fact old fact");
    expect(liveInstructions({ botName: "R", history: [], now: new Date(0) })).not.toContain("Saved facts");
  });
});
