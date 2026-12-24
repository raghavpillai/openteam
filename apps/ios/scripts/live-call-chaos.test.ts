import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

/**
 * The call engine in a world that misbehaves: connections drop, stall and come back, the server goes away, hangs or
 * answers nonsense, the voice ends its session, and the caller presses everything at once. Each run is a seeded storm
 * followed by calm, on a clock of its own; in the calm the call has to have settled (up with one connection, or over
 * with none), still muted or not as the caller left it, and after the last hang-up nothing may be left running.
 *
 *   CHAOS_SEEDS=2000 bun test scripts/live-call-chaos.test.ts   (more runs)   CHAOS_SEED=17 …   (one, with its story)
 */
const source = readFileSync(resolve(import.meta.dir, "../Sources/App/Resources/LiveCall.js"), "utf8");
const bots = [
  { id: "bot-1", name: "Juniper", dmChannelId: "dm-1", conversationId: "conversation-1" },
  { id: "bot-2", name: "Atlas", dmChannelId: "dm-2", conversationId: "conversation-2" },
];

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

async function storm(seed: number, rounds = 3) {
  const rand = random(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!;
  const began = 1_700_000_000_000;
  let now = began;
  let order = 0;
  let due: { at: number; order: number; run: () => void; what: string }[] = [];
  const after = (ms: number, run: () => void, what = "an event") =>
    void due.push({ at: now + ms, order: order++, run, what });
  const story: string[] = [];
  const tell = (text: string) => story.push(`${((now - began) / 1000).toFixed(2)} ${text}`);
  const wrong: string[] = [];
  const fail = (text: string) => {
    tell(`WRONG: ${text}`);
    wrong.push(text);
  };

  // The world: the server, the network, the chat, and native's side of the call.
  let server: "ok" | "down" | "hang" | "broken" = "ok";
  let network = true;
  const chat: Record<string, unknown>[] = [];
  const peers = new Map<number, { open: boolean; sent: string[] }>();
  let microphone = true;
  let state: any = { status: "idle", muted: false };
  /** What the caller last asked for. */
  let muted = false;
  let held = false;
  const active = () => ["connecting", "live", "reconnecting"].includes(state.status);

  const context = vm.createContext({
    __openteamPost: (json: string) => after(0, () => received(JSON.parse(json)), `a message (${json.slice(0, 120)})`),
    __openteamTimer: (id: number, ms: number) =>
      after(ms, () => enter(`fire ${id}`, () => vm.runInContext(`__openteamFire(${id})`, context)), `a ${ms} ms timer`),
    __now: () => now,
  });
  vm.runInContext("Date.now = () => __now(); globalThis.performance = { now: () => __now() };", context);
  vm.runInContext(source, context);
  const live = vm.runInContext("openteamLive", context);
  const enter = (what: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      fail(`${what} threw: ${error}`);
    }
  };
  const media = (event: Record<string, unknown>) =>
    enter(`media ${JSON.stringify(event).slice(0, 80)}`, () => live.media(event));
  const reply = (id: number, ok: boolean, status: number, body: unknown) =>
    enter("respond", () =>
      live.respond(id, { ok, status, body: typeof body === "string" ? body : JSON.stringify(body) })
    );

  function received(m: any) {
    if (m.type === "state") {
      if (m.state.status !== state.status || m.state.muted !== state.muted || m.state.botName !== state.botName)
        tell(
          `state ${m.state.status} ${m.state.botName ?? ""}${m.state.muted ? " muted" : ""}${m.state.error ? ` (${m.state.error})` : ""}`
        );
      state = m.state;
    } else if (m.type === "request") request(m);
    else if (m.type === "media") native(m);
  }

  function request(m: any) {
    const failed = (message: string, status = 0) => reply(m.id, false, status, { error: { message } });
    if (server === "hang") return after(30_000, () => failed("The request timed out."));
    if (server === "down") return after(10, () => failed("Could not connect to the server."));
    const latency = 5 + rand() * (rand() < 0.1 ? 3000 : 200);
    if (server === "broken")
      return after(latency, () =>
        rand() < 0.5 ? failed("The server had a problem.", 500) : reply(m.id, true, 200, "<html>502</html>")
      );
    after(latency, () => {
      const path = String(m.path);
      if (path.endsWith("/server-settings/live")) return reply(m.id, true, 200, { provider: "openai" });
      if (path === "/api/v0/bots") return reply(m.id, true, 200, bots);
      if (path.includes("/history")) return reply(m.id, true, 200, { messages: chat.slice(-20) });
      if (path.includes("/client-state")) return reply(m.id, true, 200, { runs: [] });
      if (path.endsWith("/live-session"))
        return reply(m.id, true, 200, {
          sdp: "v=0 answer",
          sessionId: "s",
          provider: "openai",
          conversationId: "conversation-1",
        });
      if (path.endsWith("/messages")) {
        const body = JSON.parse(m.body);
        const post = (sender: string, content: string, clientId: string | null) =>
          chat.push({
            id: `m${chat.length + 1}`,
            sequence: String(chat.length + 1),
            sender,
            content,
            clientId,
            metadata: {},
            createdAt: new Date(now).toISOString(),
          });
        post("user", body.content, body.clientId);
        if (!/^Notes from a live call/.test(body.content))
          after(1000 + rand() * 9000, () => post("agent", "Done. The list is in the chat.", null));
      }
      reply(m.id, true, 200, {});
    });
  }

  function native(m: any) {
    const peer = peers.get(m.peer);
    const event = (ms: number, more: Record<string, unknown>) =>
      after(ms, () => {
        if (peers.get(m.peer)?.open) media({ peer: m.peer, ...more });
      });
    switch (m.op) {
      case "open":
        peers.set(m.peer, { open: true, sent: [] });
        break;
      case "offer":
        after(5, () => media({ reply: m.request, ok: true, value: "v=0 offer" }));
        event(20 + rand() * 100, { event: "local", sdp: "v=0 offer, with candidates" });
        // Now and then gathering never says it's done: the offer goes out with what it has.
        if (rand() < 0.9) event(130, { event: "gathering", state: "complete" });
        break;
      case "answer":
        after(5, () =>
          media(
            rand() < 0.03
              ? { reply: m.request, ok: false, error: "The answer was refused." }
              : { reply: m.request, ok: true, value: null }
          )
        );
        if (!network) {
          event(3000 + rand() * 20_000, { event: "connection", state: "failed" });
          break;
        }
        event(50, { event: "connection", state: "connecting" });
        event(100 + rand() * 400, { event: "connection", state: "connected" });
        event(510, { event: "track" });
        event(530 + rand() * 300, { event: "channel", state: "open" });
        // Now and then the voice never starts.
        if (rand() < 0.95)
          event(850 + rand() * 500, {
            event: "message",
            data: JSON.stringify({ type: "session.started", session: { id: "s" } }),
          });
        break;
      case "send":
        if (peer?.open) peer.sent.push(JSON.parse(m.data).type);
        break;
      case "close":
        if (peer) peer.open = false;
        break;
      case "microphone":
        microphone = m.enabled;
        break;
    }
  }

  /** The connection of a live call that went quiet, while that is the last thing to have happened to it. */
  let quiet = 0;
  const open = () => [...peers].filter(([, peer]) => peer.open).map(([id]) => id);
  const newest = () => Math.max(0, ...open());
  const voice = (message: Record<string, unknown>) =>
    media({ peer: newest(), event: "message", data: JSON.stringify(message) });
  const act = (name: string, run: () => void) => {
    tell(name);
    enter(name, run);
  };
  const words = [
    "Please put together",
    " a packing list",
    " for Chicago.",
    " Okay,",
    " I'm on it.",
    " Thanks,",
    " that's all.",
  ];

  /** One thing going wrong, or one thing the caller does. */
  const chaos: [weight: number, run: () => void][] = [
    [
      6,
      () => {
        const bot = pick(bots);
        // As native does it: a call begun while another is on hold is on hold too.
        const carried = held && active();
        if (!carried) held = false;
        // A call the caller starts is a new one: unmuted.
        muted = false;
        act(`start ${bot.name}`, () => {
          live.start(bot, {});
          if (carried) live.hold(true);
        });
      },
    ],
    [4, () => act("end", () => live.end())],
    [
      6,
      () => {
        const next = rand() < 0.5;
        if (active()) muted = next;
        act(`mute ${next}`, () => live.mute(next));
        // With no call there is nothing to mute, and nothing to say about it.
        if (!active()) after(0, () => state.muted && fail("a mute with no call changed the call's state"));
      },
    ],
    [
      4,
      () => {
        if (!active()) return;
        held = !held;
        act(`hold ${held}`, () => live.hold(held));
      },
    ],
    [2, () => act("dismiss", () => live.dismiss())],
    [
      2,
      () =>
        act("voice", () =>
          live.preferences({
            voice: { openai: pick(["marin", "cedar", "ash"]) },
            speed: pick([0.9, 1, 1.15]),
            language: null,
          })
        ),
    ],
    [8, () => act("connection failed", () => media({ peer: newest(), event: "connection", state: "failed" }))],
    [
      5,
      () =>
        act("connection disconnected", () => {
          // A live call's line gone quiet: the call says so, and is the same call if the line comes back by itself.
          quiet = state.status === "live" ? newest() : 0;
          media({ peer: newest(), event: "connection", state: "disconnected" });
        }),
    ],
    [
      4,
      () =>
        act("connection connected", () => {
          const peer = newest();
          const back = quiet === peer && peer > 0;
          quiet = 0;
          media({ peer, event: "connection", state: "connected" });
          if (back)
            after(
              1,
              () => {
                if (peers.get(peer)?.open && newest() === peer && state.status === "reconnecting")
                  fail("a line that came back by itself left the call reconnecting, with nothing redialing it");
              },
              "a look at a line that came back"
            );
        }),
    ],
    [2, () => act("connection closed", () => media({ peer: newest(), event: "connection", state: "closed" }))],
    [5, () => act("channel closed", () => media({ peer: newest(), event: "channel", state: "closed" }))],
    [
      3,
      () =>
        act("an old connection speaks", () =>
          media({
            peer: Math.max(1, newest() - 1),
            event: pick(["connection", "channel"]),
            state: pick(["failed", "closed", "open", "connected"]),
          })
        ),
    ],
    [
      6,
      () => {
        server = pick(["ok", "ok", "down", "hang", "broken"] as const);
        tell(`server ${server}`);
      },
    ],
    [
      4,
      () => {
        network = rand() < 0.5;
        tell(`network ${network ? "up" : "down"}`);
      },
    ],
    [
      10,
      () =>
        voice({
          type: pick(["session.input_transcript.delta", "session.output_transcript.delta"]),
          delta: pick(words),
        }),
    ],
    [
      3,
      () => {
        const other = bots.find((bot) => bot.name !== state.botName) ?? bots[1]!;
        act(`asks for ${other.name}`, () => {
          voice({
            type: "session.input_transcript.delta",
            delta: ` Please put me through to ${other.name}.`,
          });
          voice({
            type: "session.output_transcript.delta",
            delta: ` Putting you through to ${other.name} now.`,
          });
        });
      },
    ],
    [
      2,
      () =>
        act("goodbyes", () => {
          voice({
            type: "session.input_transcript.delta",
            delta: " Thanks, that's all I needed. Goodbye.",
          });
          voice({ type: "session.output_transcript.delta", delta: " Goodbye!" });
        }),
    ],
    [
      4,
      () =>
        act("the voice hands off", () =>
          voice({
            type: "session.delegation.created",
            delegation: { id: `d${Math.floor(rand() * 1e6)}`, target: "client" },
          })
        ),
    ],
    [
      3,
      () => {
        const reason = pick(["expired", "requires_reconnection", "content", "close_requested", "closed"]);
        act(`the voice closes: ${reason}`, () => voice({ type: "session.closed", reason }));
      },
    ],
    [2, () => voice({ type: "error", error: { message: "Something went wrong.", code: "server_error" } })],
    [6, () => media({ event: "levels", mic: rand() * 0.2, voice: rand() * 0.2 })],
    [
      2,
      () =>
        media(
          pick([
            {},
            { peer: 9999, event: "message", data: "{" },
            { peer: newest(), event: "message", data: "not json" },
            { reply: 123456, ok: true },
          ])
        ),
    ],
  ];
  const total = chaos.reduce((sum, [weight]) => sum + weight, 0);
  const strike = () => {
    let at = rand() * total;
    for (const [weight, run] of chaos) if ((at -= weight) < 0) return run();
  };

  /** Lets the clock run for `ms`, everything due happening in its turn. */
  const pass = async (ms: number) => {
    const until = now + ms;
    // What was just done finishes first.
    await new Promise((done) => setImmediate(done));
    for (;;) {
      let next = -1;
      for (let i = 0; i < due.length; i++)
        if (
          due[i]!.at <= until &&
          (next < 0 || due[i]!.at < due[next]!.at || (due[i]!.at === due[next]!.at && due[i]!.order < due[next]!.order))
        )
          next = i;
      if (next < 0) break;
      const [event] = due.splice(next, 1);
      now = Math.max(now, event!.at);
      event!.run();
      // The engine's own turn (its promises) finishes before the next thing happens, as it does in the app.
      await new Promise((done) => setImmediate(done));
    }
    now = until;
  };

  const settled = (when: string) => {
    const up = open();
    if (state.status === "connecting" || state.status === "reconnecting")
      return fail(`${when}: still ${state.status} after three calm minutes`);
    if (state.status !== "live") {
      if (up.length) fail(`${when}: ${state.status} with ${up.length} connection(s) still open`);
      return;
    }
    if (up.length !== 1) fail(`${when}: live with ${up.length} connections`);
    if (state.muted !== muted)
      fail(
        `${when}: the call is ${state.muted ? "" : "not "}muted, and the caller left it ${muted ? "" : "not "}muted`
      );
    if (microphone !== !state.muted)
      fail(
        `${when}: the microphone is ${microphone ? "open" : "shut"} on a call that is ${state.muted ? "" : "not "}muted`
      );
    // What the voice was last told on this connection: it must know when the caller's side is silent on purpose.
    const said = peers
      .get(up[0]!)!
      .sent.filter((type) => type.startsWith("session.input_audio."))
      .at(-1);
    const told = said === "session.input_audio.mute";
    if (told !== (state.muted || held))
      fail(
        `${when}: the voice was told the caller is ${told ? "" : "not "}muted (muted ${state.muted}, on hold ${held})`
      );
  };

  live.preferences({ voice: {}, speed: 1, language: null });
  for (let round = 0; round < rounds; round++) {
    // A storm…
    const length = 10_000 + rand() * 50_000;
    for (let spent = 0; spent < length; ) {
      const gap = rand() < 0.3 ? rand() * 30 : rand() * 4000;
      await pass(gap);
      spent += gap;
      strike();
    }
    // …then calm: the world works again, and the caller waits.
    server = "ok";
    network = true;
    tell("calm");
    await pass(180_000);
    settled(`round ${round + 1}`);
  }
  act("end", () => live.end());
  if (state.status === "error") act("dismiss", () => live.dismiss());
  // Call notes wait up to five minutes for the Bot to be idle.
  await pass(400_000);
  if (state.status !== "idle") fail(`after the last hang-up the call is ${state.status}`);
  if (open().length) fail(`after the last hang-up ${open().length} connection(s) are still open`);
  if (due.length)
    fail(`after the last hang-up, still going: ${[...new Set(due.map((event) => event.what))].join(", ")}`);
  due = [];
  return { wrong, story };
}

// By default, a few storms and the ones that have caught something before (a call that reconnected on hold).
const seeds = process.env.CHAOS_SEED
  ? [Number(process.env.CHAOS_SEED)]
  : process.env.CHAOS_SEEDS
    ? Array.from({ length: Number(process.env.CHAOS_SEEDS) }, (_, i) => i + 1)
    : [1, 2, 3, 4, 5, 6, 7, 8, 17, 37, 54];

test(
  "a call comes through drops, a server that misbehaves and a caller pressing everything",
  async () => {
    const unhandled: string[] = [];
    const caught = (error: unknown) => void unhandled.push(String(error));
    process.on("unhandledRejection", caught);
    const failed: string[] = [];
    for (const seed of seeds) {
      const { wrong, story } = await storm(seed);
      if (process.env.CHAOS_SEED) console.log(story.join("\n"));
      if (wrong.length) failed.push(`seed ${seed}: ${wrong[0]}\n    ${story.slice(-14).join("\n    ")}`);
    }
    process.off("unhandledRejection", caught);
    expect(unhandled).toEqual([]);
    expect(failed.slice(0, 5)).toEqual([]);
  },
  60_000 + seeds.length * 10_000
);
