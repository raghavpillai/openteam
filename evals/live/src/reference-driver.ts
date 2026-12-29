/**
 * Drives the reference desktop client (Electron) over the Chrome DevTools Protocol.
 *
 * - Launch: --remote-debugging-port plus --autoplay-policy=no-user-gesture-required.
 * - Mic: browser-level Target.setAutoAttach(waitForDebuggerOnStart) installs MIC_SCRIPT in every page before
 *   its own scripts run, including voice-host.html, which owns the realtime socket and opens the mic.
 * - Wire: Network.webSocketFrame* from every attached target feed the Recorder.
 * - UI: buttons by aria-label; chat rows by [role=log] [data-row-key] (virtualized transcript rows).
 */
import { Cdp, type CdpEvent } from "./cdp";
import { MIC_SCRIPT } from "./mic";
import type { Recorder } from "./recorder";
import type { Driver, Seed } from "./runner";
import type { BotId } from "./types";

function appPath(): string {
  const path = process.env.LIVE_EVAL_APP;
  if (!path?.startsWith("/") || !path.endsWith(".app") || !Bun.file(path + "/Contents/Info.plist").size)
    throw new Error("Set LIVE_EVAL_APP to the absolute path of the reference .app bundle");
  return path;
}

const BOTS = { relay: "Live Research Relay", worker: "Live Research Worker" } as const;

type Attached = { sessionId: string; url: string; type: string };

export class ReferenceDriver implements Driver {
  private readonly app = appPath();
  readonly name = "reference";
  readonly toolKinds = {
    send_task: "delegate",
    search_conversations: "recall",
    end_the_call: "end_call",
  };
  rec!: Recorder;
  private cdp!: Cdp;
  private targets = new Map<string, Attached>();
  private main?: string;
  private micSession?: string;
  private realtimeSockets = new Set<string>();
  /** Rows already in each bot's chat before the scenario: never recorded. */
  private preexisting = new Map<BotId, Set<string>>();
  private chatTimer?: ReturnType<typeof setInterval>;
  private callLive = false;
  private home: BotId = "relay";
  private viewing?: BotId;
  private navigating = false;
  private micFailMode: string | null = null;
  private flagScripts = new Map<string, string>();

  constructor(
    private port = 9333,
    private relaunch = false
  ) {}

  async prepare(bot: BotId, rec: Recorder, seeds: Seed[] = []) {
    this.rec = rec;
    this.home = bot;
    if (this.relaunch || !(await this.portUp())) await this.launch();
    await this.attach();
    for (const seed of seeds) {
      await this.selectBot(seed.bot);
      const before = new Set((await this.rows()).map((r) => r.key));
      await this.typeHere(seed.text);
      if (seed.expect) {
        const pattern = new RegExp(seed.expect, "i");
        const deadline = Date.now() + (seed.timeoutMs ?? 90_000);
        let seen = false;
        while (!seen && Date.now() < deadline) {
          await Bun.sleep(1000);
          seen = (await this.rows()).some(
            (r) => !before.has(r.key) && pattern.test(this.parseRow(r).line)
          );
        }
        if (!seen) throw new Error(`seed: no reply matching ${pattern} in ${seed.bot}'s chat`);
      }
      await Bun.sleep(2000);
    }
    for (const b of Object.keys(BOTS) as BotId[]) {
      await this.selectBot(b);
      this.preexisting.set(b, new Set((await this.rows()).map((r) => r.key)));
    }
    await this.selectBot(bot);
    // Let late posts from earlier runs (a held result released after its scenario ended) land before we start:
    // wait until the call's chat has been still for 5 s (at most 30 s), and treat everything so far as pre-existing.
    const known = this.preexisting.get(bot)!;
    for (let still = 0, waited = 0; still < 5000 && waited < 30_000; waited += 1000) {
      await Bun.sleep(1000);
      const fresh = (await this.rows()).filter((r) => !known.has(r.key));
      for (const r of fresh) known.add(r.key);
      still = fresh.length ? 0 : still + 1000;
    }
    this.chatTimer = setInterval(() => this.pollChat().catch(() => {}), 1000);
  }

  /** Connect over CDP, auto-attach with the mic shim, reload open windows, find the main window. */
  private async attach() {
    this.targets.clear();
    this.cdp = await Cdp.connect(this.port);
    this.cdp.on((event) =>
      this.onCdp(event).catch((error) => this.rec.errors.push(`cdp: ${error.message}`))
    );
    await this.cdp.send("Target.setDiscoverTargets", { discover: true });
    await this.cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    // Reload already-open windows so the mic shim runs before the app's own modules capture mediaDevices.
    await Bun.sleep(500);
    for (const [, t] of this.targets) {
      if (t.type === "page")
        await this.cdp.send("Page.reload", { ignoreCache: false }, t.sessionId).catch(() => {});
    }
    await Bun.sleep(4000);
    this.main = await this.findMainWindow();
    this.viewing = undefined;
  }

  private async selectBot(bot: BotId) {
    if (this.viewing === bot) return;
    this.navigating = true;
    try {
      await this.eval(
        this.main!,
        `(() => { const b = [...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(BOTS[bot])})); if (!b) throw new Error("bot not in sidebar"); b.click(); })()`
      );
      await this.waitFor(
        this.main!,
        `[...document.querySelectorAll("h1,h2,[role=heading]")].some(h => h.textContent.trim() === ${JSON.stringify(BOTS[bot])})`,
        10_000
      );
      await Bun.sleep(1200); // let the virtualized transcript swap rows
      this.viewing = bot;
    } finally {
      this.navigating = false;
    }
  }

  async startCall(bot: BotId = this.home) {
    await this.selectBot(bot);
    const openedBefore = new Map<string, number>();
    for (const [, t] of this.targets)
      openedBefore.set(
        t.sessionId,
        await this.eval<number>(
          t.sessionId,
          `window.__evalMic ? window.__evalMic.opened() : 0`
        ).catch(() => 0)
      );
    const socketsBefore = new Set(this.realtimeSockets);
    this.micSession = undefined;
    await this.eval(
      this.main!,
      `(() => { const b = document.querySelector('button[aria-label="Start voice chat"]'); if (!b) throw new Error("no Start voice chat button"); b.click(); })()`
    );
    const newSocket = () => [...this.realtimeSockets].some((id) => !socketsBefore.has(id));
    const deadline = Date.now() + (this.micFailMode ? 10_000 : 20_000);
    while (Date.now() < deadline && !(this.micSession && newSocket())) {
      for (const [, t] of this.targets) {
        if (this.micSession) break;
        const opened = await this.eval<number>(
          t.sessionId,
          `window.__evalMic ? window.__evalMic.opened() : 0`
        ).catch(() => 0);
        if (opened > (openedBefore.get(t.sessionId) ?? 0)) this.micSession = t.sessionId;
      }
      await Bun.sleep(100);
    }
    if (this.micSession && newSocket()) {
      this.callLive = true;
      return { ok: true };
    }
    const error = !this.micSession ? "no page opened the microphone" : "no realtime socket";
    const uiError = await this.visibleError();
    await this.dismissError();
    await Bun.sleep(2000);
    // A failed start must not leave a session behind: no open realtime socket once the error is dismissed.
    const zombie = [...this.realtimeSockets].some((id) => !socketsBefore.has(id));
    this.callLive = false;
    return {
      ok: false,
      error: zombie ? `${error}; a realtime socket stayed open` : error,
      uiError,
    };
  }

  async play(b64: string): Promise<{ delayMs: number; durationMs: number }> {
    return this.eval(this.micSession!, `window.__evalMic.play(${JSON.stringify(b64)})`);
  }

  async type(text: string) {
    await this.selectBot(this.home);
    await this.typeHere(text);
  }

  async typeTo(bot: BotId, text: string, expect?: RegExp, timeoutMs = 60_000) {
    await this.selectBot(bot);
    const since = this.rec.now();
    await this.typeHere(text);
    let ok = !expect;
    const deadline = Date.now() + timeoutMs;
    while (!ok && Date.now() < deadline) {
      await this.pollChat().catch(() => {});
      ok = [...this.rec.chat.values()].some(
        (m) => m.conv === bot && m.atMs >= since && expect!.test(`${m.author}: ${m.text}`)
      );
      if (!ok) await Bun.sleep(1000);
    }
    await this.selectBot(this.home);
    return ok;
  }

  async setMuted(on: boolean) {
    const label = on ? "Mute" : "Unmute";
    for (const session of this.sessions()) {
      const clicked = await this.eval<boolean>(
        session,
        `(() => { const b = document.querySelector('button[aria-label=${JSON.stringify(label)}]'); if (!b) return false; b.click(); return true; })()`
      ).catch(() => false);
      if (clicked) return;
    }
    throw new Error(`no ${label} control found`);
  }

  async failMic(mode: string | null) {
    this.micFailMode = mode;
    for (const [, t] of this.targets) await this.setMicFlag(t.sessionId);
  }

  private async setMicFlag(sessionId: string) {
    const old = this.flagScripts.get(sessionId);
    if (old)
      await this.cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: old }, sessionId)
        .catch(() => {});
    this.flagScripts.delete(sessionId);
    const source = `window.__evalMicFail = ${JSON.stringify(this.micFailMode)};`;
    if (this.micFailMode) {
      const added = await this.cdp
        .send("Page.addScriptToEvaluateOnNewDocument", { source, runImmediately: true }, sessionId)
        .catch(() => null);
      if (added?.identifier) this.flagScripts.set(sessionId, added.identifier);
    }
    await this.cdp.send("Runtime.evaluate", { expression: source }, sessionId).catch(() => {});
  }

  /** Kill the client outright (no graceful quit), wait, relaunch, reopen the call's chat. */
  async restart(downMs: number) {
    clearInterval(this.chatTimer);
    if (this.callLive) this.rec.callEnded();
    this.callLive = false;
    this.micSession = undefined;
    this.realtimeSockets.clear();
    this.cdp?.close();
    this.stopApp(true);
    await Bun.sleep(downMs);
    await this.launch();
    await this.attach();
    await this.selectBot(this.home);
    this.chatTimer = setInterval(() => this.pollChat().catch(() => {}), 1000);
  }

  private async typeHere(text: string) {
    await this.eval(
      this.main!,
      `(() => { const box = document.querySelector('[role=textbox][aria-label="Prompt"]'); if (!box) throw new Error("no composer"); box.focus(); })()`
    );
    await this.cdp.send("Input.insertText", { text }, this.main);
    await Bun.sleep(150);
    for (const type of ["keyDown", "keyUp"] as const) {
      await this.cdp.send(
        "Input.dispatchKeyEvent",
        {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          ...(type === "keyDown" ? { text: "\r" } : {}),
        },
        this.main
      );
    }
  }

  async offline(on: boolean) {
    const conditions = { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    for (const [, t] of this.targets)
      await this.cdp
        .send("Network.emulateNetworkConditions", conditions, t.sessionId)
        .catch(() => {});
    if (on && this.micSession) {
      const dropped = await this.eval<number>(
        this.micSession,
        "window.__evalMic.dropRealtime()"
      ).catch(() => 0);
      if (!dropped) this.rec.errors.push("offline: no realtime socket to drop");
    }
  }

  async hangUp() {
    const pattern = `/^(hang up|end call)$/i`; // the reference client 1.11.3: button[aria-label="Hang up"] in the main window dock
    for (const session of this.sessions()) {
      const clicked = await this.eval<boolean>(
        session,
        `(() => { const b = [...document.querySelectorAll("button")].find((b) => ${pattern}.test((b.getAttribute("aria-label") || b.textContent || "").trim())); if (!b) return false; b.click(); return true; })()`
      ).catch(() => false);
      if (clicked) {
        if (this.rec.callEndedMs === null) this.rec.endedBy = "caller";
        for (let i = 0; i < 50 && this.realtimeSockets.size; i++) await Bun.sleep(100);
        this.rec.callEnded();
        this.callLive = false;
        return;
      }
    }
    // The assistant may have ended the call itself (end_call) before the socket close was noticed.
    if (this.rec.endedBy === "assistant" || !this.realtimeSockets.size) {
      this.rec.callEnded();
      this.callLive = false;
      return;
    }
    throw new Error("no hang-up control found");
  }

  private sessions() {
    return [
      this.main!,
      ...[...this.targets.values()].map((t) => t.sessionId).filter((s) => s !== this.main),
    ];
  }

  /** Text of any alert, toast or dialog in the main window (a failed call start should say why). */
  private async visibleError(): Promise<string | undefined> {
    await Bun.sleep(1000);
    // Prefer real alerts; live regions also hold the call transcript, so they are only a fallback.
    const text = await this.eval<string>(
      this.main!,
      `(() => {
      const read = (sel) => [...document.querySelectorAll(sel)].map((e) => e.innerText.trim().replace(/\\s+/g, " ")).filter(Boolean);
      const alerts = read('[role=alert],[role=alertdialog]');
      return (alerts.length ? alerts : read('[role=dialog],[role=status]')).join(" | ").slice(0, 300);
    })()`
    ).catch(() => "");
    return text || undefined;
  }

  private async dismissError() {
    await this.eval(
      this.main!,
      `(() => { const b = [...document.querySelectorAll('[role=alert] button,[role=alertdialog] button,[role=dialog] button,[role=status] button')].find((b) => /dismiss|close|ok|got it|cancel/i.test((b.getAttribute("aria-label") || b.textContent || "").trim())); if (b) b.click(); })()`
    ).catch(() => {});
    await this.cdp
      .send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        this.main
      )
      .catch(() => {});
    await this.cdp
      .send(
        "Input.dispatchKeyEvent",
        { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        this.main
      )
      .catch(() => {});
  }

  isLive() {
    return this.callLive && this.rec.callEndedMs === null;
  }

  /** Keep scraping chat after the call so landed posts and the call journal are captured. */
  async settle(ms: number) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      await this.pollChat().catch(() => {});
      await Bun.sleep(1000);
    }
  }

  async close() {
    clearInterval(this.chatTimer);
    await this.offline(false).catch(() => {});
    this.cdp?.close();
  }

  // ----- internals -----

  private async portUp() {
    try {
      await fetch(`http://127.0.0.1:${this.port}/json/version`);
      return true;
    } catch {
      return false;
    }
  }

  private stopApp(force: boolean) {
    // Match the exact bundle path. Pass it as data, never as a script or process regex.
    const script = `
      ObjC.import("AppKit");
      function run(argv) {
        const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
        for (let i = 0; i < apps.count; i++) {
          const app = apps.objectAtIndex(i);
          if (app.bundleURL && ObjC.unwrap(app.bundleURL.path) === argv[0]) {
            if (argv[1] === "force") app.forceTerminate;
            else app.terminate;
            for (let j = 0; j < 40 && !app.terminated; j++) delay(0.25);
            if (!app.terminated) throw new Error("Client did not quit");
          }
        }
      }`;
    const result = Bun.spawnSync([
      "osascript", "-l", "JavaScript", "-e", script, this.app, force ? "force" : "quit",
    ]);
    if (!result.success) throw new Error(result.stderr.toString());
  }

  private async launch() {
    this.stopApp(false);
    Bun.spawnSync([
      "open",
      "-a",
      this.app,
      "--args",
      `--remote-debugging-port=${this.port}`,
      `--remote-allow-origins=http://127.0.0.1:${this.port}`,
      "--autoplay-policy=no-user-gesture-required",
    ]);
    await Bun.sleep(6000);
  }

  private async onCdp(event: CdpEvent) {
    const p = event.params;
    if (event.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo, waitingForDebugger } = p;
      if (!["page", "iframe"].includes(targetInfo.type)) {
        if (waitingForDebugger)
          await this.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
        return;
      }
      this.targets.set(targetInfo.targetId, {
        sessionId,
        url: targetInfo.url,
        type: targetInfo.type,
      });
      // Queue setup, then resume: commands on one session run in order, so the mic script is registered
      // before the page's own scripts. Awaiting them first would deadlock on a target paused at start.
      const setup = [
        this.cdp.send("Page.enable", {}, sessionId), // Electron ignores new-document scripts without it
        ...(this.micFailMode
          ? [
              this.cdp
                .send(
                  "Page.addScriptToEvaluateOnNewDocument",
                  {
                    source: `window.__evalMicFail = ${JSON.stringify(this.micFailMode)};`,
                    runImmediately: true,
                  },
                  sessionId
                )
                .then((r) => {
                  if (r?.identifier) this.flagScripts.set(sessionId, r.identifier);
                }),
            ]
          : []),
        this.cdp.send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: MIC_SCRIPT, runImmediately: true },
          sessionId
        ),
        this.cdp.send("Network.enable", {}, sessionId),
        this.cdp.send(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          sessionId
        ),
        waitingForDebugger
          ? this.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId)
          : this.cdp.send("Runtime.evaluate", { expression: MIC_SCRIPT }, sessionId),
      ];
      await Promise.allSettled(setup);
      if (process.env.EVAL_DEBUG)
        console.error(
          `  attached ${targetInfo.type} ${targetInfo.url.slice(-50)} waiting=${waitingForDebugger}`
        );
      return;
    }
    if (event.method === "Target.detachedFromTarget") {
      for (const [id, t] of this.targets) if (t.sessionId === p.sessionId) this.targets.delete(id);
      if (p.sessionId === this.micSession) this.callLive = false;
      return;
    }
    if (event.method === "Target.targetInfoChanged") {
      const t = this.targets.get(p.targetInfo.targetId);
      if (t) t.url = p.targetInfo.url;
      return;
    }
    if (event.method === "Network.webSocketCreated" && /\/v1\/realtime/.test(p.url)) {
      this.realtimeSockets.add(p.requestId);
      this.rec.socketOpened(p.requestId);
      return;
    }
    if (event.method === "Network.webSocketClosed" && this.realtimeSockets.has(p.requestId)) {
      this.realtimeSockets.delete(p.requestId);
      // A reconnect opens a new socket within the dial window; only call it ended if none comes back.
      setTimeout(() => {
        if (this.realtimeSockets.size === 0 && this.callLive) {
          this.rec.socketClosed(p.requestId);
          this.callLive = false;
        }
      }, 20_000);
      return;
    }
    if (
      (event.method === "Network.webSocketFrameReceived" ||
        event.method === "Network.webSocketFrameSent") &&
      this.realtimeSockets.has(p.requestId)
    ) {
      let body: any;
      try {
        body = JSON.parse(p.response?.payloadData ?? "");
      } catch {
        return;
      }
      this.rec.frame(event.method.endsWith("Sent") ? "out" : "in", body);
    }
  }

  private async findMainWindow(): Promise<string> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      for (const [, t] of this.targets) {
        if (!t.url.includes("renderer/index.html") || t.type !== "page") continue;
        const ok = await this.eval<boolean>(
          t.sessionId,
          `!!document.querySelector('button[aria-label="Start voice chat"]') && !!document.querySelector('[role=region][aria-label="Bot list"]')`
        ).catch(() => false);
        if (ok) return t.sessionId;
      }
      await Bun.sleep(500);
    }
    throw new Error("The reference client main window not found");
  }

  private async rows(): Promise<{ key: string; text: string }[]> {
    return this.eval(
      this.main!,
      `[...document.querySelectorAll("[role=log] [data-row-key]")].map((r) => ({ key: r.dataset.rowKey, text: r.innerText }))`
    );
  }

  /** Row → author and body. Bot posts: "<bot name>"; typed input: "You"; bot-to-bot: "→ X" sent, "← X" received. */
  private parseRow(row: { key: string; text: string }) {
    const lines = row.text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const time = (l: string) => /^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(l);
    let author = lines[0] ?? "?";
    let body = lines
      .slice(1)
      .filter((l) => !time(l))
      .join("\n");
    if (row.key.startsWith("agent-outbound")) [author, body] = [`→ ${lines[1] ?? "?"}`, ""];
    else if (row.key.endsWith(":agent-comm")) [author, body] = [`← ${lines[1] ?? "?"}`, ""];
    else if (row.key.startsWith("nonce:")) author = "You";
    return { author, body, line: `${author}: ${body}` };
  }

  private async pollChat() {
    if (!this.main || this.navigating || !this.viewing) return;
    const conv = this.viewing;
    const known = this.preexisting.get(conv) ?? new Set();
    for (const row of await this.rows()) {
      if (this.navigating || this.viewing !== conv) return;
      if (
        known.has(row.key) ||
        /^(voice-call|sand-typing|plane-inset)/.test(row.key) ||
        row.key.endsWith(":timestamp")
      )
        continue;
      const { author, body } = this.parseRow(row);
      this.rec.addChat(conv, row.key, author, body);
    }
  }

  private async eval<T = unknown>(
    sessionId: string,
    expression: string,
    timeoutMs = 5000
  ): Promise<T> {
    return Promise.race([
      this.cdp.evaluate<T>(sessionId, expression),
      Bun.sleep(timeoutMs).then(() => {
        throw new Error(`evaluate timed out: ${expression.slice(0, 60)}`);
      }),
    ]);
  }

  private async waitFor(sessionId: string, expression: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.eval<boolean>(sessionId, expression).catch(() => false)) return;
      await Bun.sleep(250);
    }
    throw new Error(`timed out waiting for ${expression.slice(0, 80)}`);
  }
}
