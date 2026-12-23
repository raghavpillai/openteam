import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { createNativeMedia } from "./live-call-media";

type Message = Record<string, any>;

/** The engine as the app runs it: the bundle, in a context with nothing but the two functions native gives it. */
function engine() {
  const posted: Message[] = [];
  const timers: { id: number; ms: number }[] = [];
  const context = vm.createContext({
    __openteamPost: (json: string) => posted.push(JSON.parse(json)),
    __openteamTimer: (id: number, ms: number) => timers.push({ id, ms }),
  });
  vm.runInContext(readFileSync(resolve(import.meta.dir, "../Sources/App/Resources/LiveCall.js"), "utf8"), context);
  const live = vm.runInContext("openteamLive", context);
  const settle = () => new Promise((done) => setImmediate(done));
  const take = (match: (m: Message) => boolean) => {
    const index = posted.findIndex(match);
    return index < 0 ? undefined : posted.splice(index, 1)[0];
  };
  return { live, posted, timers, settle, take, context };
}

const bot = { id: "bot-1", name: "Juniper", dmChannelId: "dm-1", conversationId: "conversation-1" };

describe("the Live call engine outside a browser", () => {
  test("loads with only a clock and a way to post", () => {
    const { posted, context } = engine();
    expect(posted[0]?.type).toBe("ready");
    expect(Object.keys(posted[0]!.options)).toEqual(["voices", "speeds", "languages"]);
    for (const name of ["setTimeout", "AbortController", "TextEncoder", "URLSearchParams", "DOMException"])
      expect(vm.runInContext(`typeof ${name}`, context)).toBe("function");
    expect(vm.runInContext(`String(new URLSearchParams({ q: "a b", category: "x&y" }))`, context)).toBe(
      "q=a+b&category=x%26y"
    );
    expect(vm.runInContext(`new TextEncoder().encode("é").length`, context)).toBe(2);
  });

  test("timers run once or keep coming round, and stop when cleared", async () => {
    const { context, timers } = engine();
    vm.runInContext(
      `var ran = []; setTimeout(() => ran.push("once"), 10); var every = setInterval(() => ran.push("every"), 20);`,
      context
    );
    const fire = () => {
      for (const timer of timers.splice(0)) vm.runInContext(`__openteamFire(${timer.id})`, context);
    };
    fire();
    fire();
    expect(vm.runInContext("ran.join()", context)).toBe("once,every,every");
    vm.runInContext("clearInterval(every)", context);
    fire();
    expect(vm.runInContext("ran.length", context)).toBe(3);
    expect(timers).toEqual([]);
  });

  test("starts a call through native: its requests, its connection and its offer", async () => {
    const { live, posted, settle, take } = engine();
    live.preferences({ voice: {}, speed: 1, language: null });
    live.start(bot, {});
    await settle();
    expect(take((m) => m.type === "state")?.state.status).toBe("connecting");
    // The microphone is native's: the engine only says whether it's open.
    expect(take((m) => m.op === "microphone")).toMatchObject({ type: "media", enabled: true });
    const requests = posted.filter((m) => m.type === "request");
    expect(requests.map((m) => `${m.method} ${m.path}`).sort()).toEqual([
      "GET /api/v0/bots",
      "GET /api/v0/channels/dm-1/history?limit=20",
      "GET /api/v0/server-settings/live",
    ]);
    for (const request of requests) {
      const body = request.path.endsWith("/live") ? { provider: "openai" } : request.path.endsWith("/bots") ? [] : { messages: [] };
      live.respond(request.id, { ok: true, status: 200, body: JSON.stringify(body) });
    }
    await settle();
    const opened = take((m) => m.op === "open")!;
    expect(opened).toMatchObject({ type: "media", channel: "oai-events" });
    const offer = take((m) => m.op === "offer")!;
    expect(offer.peer).toBe(opened.peer);
    live.media({ reply: offer.request, ok: true, value: "v=0 offer" });
    live.media({ peer: opened.peer, event: "local", sdp: "v=0 offer with candidates" });
    live.media({ peer: opened.peer, event: "gathering", state: "complete" });
    await settle();
    // The offer goes to the server as it stood when gathering finished.
    const session = take((m) => m.type === "request" && m.path === "/api/v0/bots/bot-1/live-session")!;
    expect(JSON.parse(session.body).sdp).toBe("v=0 offer with candidates");
    live.respond(session.id, {
      ok: true,
      status: 200,
      body: JSON.stringify({ sdp: "v=0 answer", sessionId: "s1", provider: "openai", model: "m", conversationId: "conversation-1" }),
    });
    await settle();
    const answer = take((m) => m.op === "answer")!;
    expect(answer).toMatchObject({ peer: opened.peer, sdp: "v=0 answer" });
    live.end();
    await settle();
    expect(posted.filter((m) => m.type === "state").at(-1)?.state.status).toBe("idle");
  });

  test("muted before the microphone opens is muted once it has", async () => {
    const { live, posted, settle } = engine();
    live.preferences({ voice: {}, speed: 1, language: null });
    live.start(bot, {});
    live.mute(true);
    await settle();
    expect(posted.filter((m) => m.type === "state").at(-1)?.state).toMatchObject({ status: "connecting", muted: true });
    expect(posted.filter((m) => m.op === "microphone").at(-1)).toMatchObject({ enabled: false });
    live.end();
    await settle();
  });

  test("messages it has no use for are let go: nothing throws, and a call still starts and ends", async () => {
    const { live, posted, settle, context } = engine();
    const stray: unknown[] = [
      {}, null, "text", 7, { reply: 999, ok: true, value: "late" }, { reply: "x" }, { peer: 99, event: "connection", state: "failed" },
      { peer: 99, event: "message", data: "not json" }, { peer: 1, event: "channel", state: "open" }, { event: "levels" },
      { event: "levels", mic: "loud", voice: null }, { peer: 1, event: "local" }, { peer: 1, event: "nothing known" },
    ];
    // With no call, during one, and after it.
    const all = () => {
      for (const event of stray) expect(() => live.media(event)).not.toThrow();
      expect(() => live.respond(12345, { ok: true, status: 200, body: "{}" })).not.toThrow();
      expect(() => live.respond(99999, null)).not.toThrow();
      expect(() => live.mute(true)).not.toThrow();
      expect(() => live.hold(true)).not.toThrow();
      expect(() => live.hold(false)).not.toThrow();
      expect(() => live.mute(false)).not.toThrow();
      expect(() => live.dismiss()).not.toThrow();
      expect(() => vm.runInContext("__openteamFire(424242)", context)).not.toThrow();
    };
    all();
    live.preferences({ voice: {}, speed: 1, language: null });
    live.start(bot, {});
    await settle();
    all();
    await settle();
    expect(posted.filter((m) => m.type === "state").at(-1)?.state.status).toBe("connecting");
    // A reply that isn't one, to a request the call is waiting on, is a request that failed.
    const waiting = posted.find((m) => m.type === "request")!;
    expect(() => live.respond(waiting.id, null)).not.toThrow();
    await settle();
    const failed = posted.filter((m) => m.type === "state").at(-1)!.state;
    expect(failed.status).toBe("error");
    // No server on the other end reads as that, not as a request and a number.
    expect(failed.error).toBe("Couldn't reach OpenTeam.");
    live.dismiss();
    live.start(bot, {});
    await settle();
    live.end();
    await settle();
    all();
    await settle();
    expect(posted.filter((m) => m.type === "state").at(-1)?.state.status).toBe("idle");
  });

  test("an answer that isn't the server's fails the call in words, not with the engine's own error", async () => {
    const { live, posted, settle } = engine();
    live.preferences({ voice: {}, speed: 1, language: null });
    live.start(bot, {});
    await settle();
    // A proxy's error page, served as if all were well.
    for (const request of posted.filter((m) => m.type === "request"))
      live.respond(request.id, { ok: true, status: 200, body: "<html>502 Bad Gateway</html>" });
    await settle();
    const failed = posted.filter((m) => m.type === "state").at(-1)!.state;
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("Couldn't read the server's reply.");
    live.dismiss();
    await settle();
  });

  test("mute with no call changes nothing", async () => {
    const { live, posted, settle } = engine();
    live.mute(true);
    await settle();
    expect(posted.filter((m) => m.type === "state")).toEqual([]);
  });

  test("a call begun while another is up reaches native as one call that carries on", async () => {
    const { live, posted, settle } = engine();
    live.preferences({ voice: {}, speed: 1, language: null });
    live.start(bot, {});
    await settle();
    // The engine ends the first call and starts the second in one step; native is told how the step ended.
    live.start({ id: "bot-2", name: "Atlas", dmChannelId: "dm-2", conversationId: "conversation-2" }, {});
    await settle();
    const states = posted.filter((m) => m.type === "state").map((m) => `${m.state.status} ${m.state.botName}`);
    expect(states).toEqual(["connecting Juniper", "connecting Atlas"]);
    live.end();
    await settle();
    expect(posted.filter((m) => m.type === "state").at(-1)?.state.status).toBe("idle");
  });
});

describe("the native connection's stand-ins", () => {
  const setup = () => {
    const posted: Message[] = [];
    const media = createNativeMedia((message) => posted.push(message));
    const peer = media.platform.createPeer!() as any;
    const channel = peer.createDataChannel("events");
    return { posted, media, peer, channel, id: posted[0]!.peer as number };
  };

  test("an offer waits for native and fails with its reason", async () => {
    const { posted, media, peer, id } = setup();
    const offer = peer.createOffer();
    const asked = posted.find((m) => m.op === "offer")!;
    media.receive({ reply: asked.request, ok: true, value: "v=0" });
    expect(await offer).toEqual({ type: "offer", sdp: "v=0" });
    expect(peer.localDescription.sdp).toBe("v=0");
    const answer = peer.setRemoteDescription({ type: "answer", sdp: "v=1" });
    const sent = posted.find((m) => m.op === "answer")!;
    expect(sent).toMatchObject({ peer: id, sdp: "v=1" });
    media.receive({ reply: sent.request, ok: false, error: "bad answer" });
    expect(answer).rejects.toThrow("bad answer");
  });

  test("states and tracks reach the engine's listeners", () => {
    const { media, peer, id } = setup();
    const seen: string[] = [];
    peer.addEventListener("icegatheringstatechange", () => seen.push(peer.iceGatheringState));
    peer.addEventListener("connectionstatechange", () => seen.push(peer.connectionState));
    peer.addEventListener("track", (event: any) => seen.push(`track:${event.streams[0].getAudioTracks().length}`));
    media.receive({ peer: id, event: "gathering", state: "complete" });
    media.receive({ peer: id, event: "connection", state: "connected" });
    media.receive({ peer: id, event: "track" });
    expect(seen).toEqual(["complete", "connected", "track:1"]);
  });

  test("the events channel opens, carries messages both ways, and closes with its connection", () => {
    const { posted, media, peer, channel, id } = setup();
    const seen: string[] = [];
    channel.addEventListener("open", () => seen.push("open"));
    channel.addEventListener("message", (event: any) => seen.push(event.data));
    channel.addEventListener("close", () => seen.push("close"));
    channel.send("too early");
    media.receive({ peer: id, event: "channel", state: "open" });
    expect(channel.readyState).toBe("open");
    channel.send("hello");
    media.receive({ peer: id, event: "message", data: "{}" });
    peer.close();
    peer.close();
    media.receive({ peer: id, event: "message", data: "late" });
    expect(seen).toEqual(["open", "{}", "close"]);
    expect(posted.filter((m) => m.op === "send").map((m) => m.data)).toEqual(["hello"]);
    expect(posted.filter((m) => m.op === "close")).toHaveLength(1);
  });

  test("mute is the microphone's switch, and each side has its level", async () => {
    const { posted, media } = setup();
    const stream = await media.platform.openMicrophone(new AbortController().signal);
    const track = stream.getAudioTracks()[0]!;
    track.enabled = false;
    track.enabled = false;
    track.enabled = true;
    expect(posted.filter((m) => m.op === "microphone").map((m) => m.enabled)).toEqual([true, false, true]);
    const mic = media.platform.meter!(stream);
    media.receive({ event: "levels", mic: 0.12, voice: 0.05 });
    expect(mic.level()).toBe(0.12);
    media.platform.createPlayer!().pause();
    expect(posted.at(-1)).toEqual({ type: "media", op: "silence" });
    media.platform.chime!("up");
    expect(posted.at(-1)).toEqual({ type: "media", op: "chime", direction: "up" });
  });
});
