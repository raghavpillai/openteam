// The version and model notices in the whole app (version-notice.tsx): what they say at each step,
// that they stay closed, step aside for dialogs and clear the composer, and how they move.
const fs = require("node:fs");
const path = require("node:path");

module.exports = async (fixture) => {
  const { open, js, click, load, pause, button, until, errors } = fixture;
  const reports = [];
  const assert = async (source, message) => {
    const value = await js(source);
    if (!value) throw new Error(`${message}\n${JSON.stringify(await card().catch(() => null))}`);
    reports.push(message);
  };
  const NOTICE = "document.querySelector('.notice')";
  const card = () =>
    js(`(()=>{const e=${NOTICE};return e&&{text:e.textContent,buttons:[...e.querySelectorAll('button')].map(b=>b.textContent.trim()||b.ariaLabel),height:e.offsetHeight}})()`);
  const inNotice = (text) =>
    `[...document.querySelectorAll('.notice button')].find(b=>(b.textContent.trim()||b.ariaLabel)===${JSON.stringify(text)})`;
  const says = (text) => `${NOTICE}?.textContent.includes(${JSON.stringify(text)})`;
  const shown = `(()=>{const e=${NOTICE}?.closest('li');return !!e&&getComputedStyle(e).visibility==='visible'&&getComputedStyle(e).opacity==='1'})()`;
  const shot = async (name) => {
    if (!process.env.NOTICE_SHOTS) return;
    fs.mkdirSync(process.env.NOTICE_SHOTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.NOTICE_SHOTS, `${name}.png`), (await fixture.win.webContents.capturePage()).toPNG());
  };
  const start = async (query = "", ready = "Update") => {
    await load(query);
    await until(`!!${NOTICE} && ${says(ready)}`);
    await pause(600);
  };
  /** Each frame of the notice while `action` runs: its card's box and its content's opacity. */
  const film = (action, ms = 600) =>
    js(`new Promise((done)=>{
      const frames=[]; const began=performance.now(); let acted=false;
      const step=()=>{
        const e=${NOTICE}, li=e?.closest('li');
        const box=e?.getBoundingClientRect();
        frames.push(e?{t:performance.now()-began,h:box.height,top:box.top,bottom:box.bottom,o:+getComputedStyle(li).opacity,c:+getComputedStyle(e.firstElementChild).opacity,title:e.querySelector('p').textContent}:{t:performance.now()-began,gone:true});
        if(!acted){acted=true;${action}}
        if(performance.now()-began<${ms})requestAnimationFrame(step);else done(frames);
      };
      requestAnimationFrame(step);
    })`);
  /** The card must travel from one height to the other without a jump, a bounce or a moving foot. */
  const checkResize = (frames, title, message) => {
    const from = frames[0].h;
    const to = frames.at(-1).h;
    const travel = Math.abs(to - from);
    const moving = frames.filter((f) => !f.gone);
    const detail = () => `${message}: ${from} → ${to}: ${moving.map((f) => Math.round(f.h)).join(" ")}`;
    if (travel < 5) throw new Error(`Expected a height change. ${detail()}`);
    const swapped = moving.findIndex((f) => f.title === title);
    if (swapped < 1) throw new Error(`Never reached ${title}. ${detail()}`);
    // The first frame with new content still has (nearly) the old height.
    if (Math.abs(moving[swapped].h - from) > travel * 0.6) throw new Error(`Jumped at the start. ${detail()}`);
    const between = moving.filter((f) => Math.abs(f.h - from) > 1 && Math.abs(f.h - to) > 1).length;
    if (between < 4) throw new Error(`Only ${between} in-between frames. ${detail()}`);
    const sign = Math.sign(to - from);
    for (let i = 1; i < moving.length; i++)
      if ((moving[i].h - moving[i - 1].h) * sign < -0.6) throw new Error(`Went backwards. ${detail()}`);
    if (moving.some((f) => Math.abs(f.bottom - moving[0].bottom) > 1)) throw new Error(`The bottom edge moved. ${detail()}`);
    if (moving[swapped].c > 0.6 || moving.at(-1).c !== 1) throw new Error(`Content didn't fade in. ${detail()}`);
    reports.push(message);
  };
  const media = async (value) => {
    const { debugger: devtools } = fixture.win.webContents;
    if (!devtools.isAttached()) devtools.attach();
    await devtools.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
  };
  const key = async (name, code, modifiers = 0) => {
    const { debugger: devtools } = fixture.win.webContents;
    if (!devtools.isAttached()) devtools.attach();
    for (const type of ["keyDown", "keyUp"])
      await devtools.sendCommand("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code, modifiers, text: name === "Enter" ? "\r" : "" });
  };

  open({ width: 1200, height: 760 });

  // ── What it says, and staying put ──
  await start();
  await shot("outdated");
  await assert(`${says("This app is on 0.0.22, but your server is on 0.1.0.")} && document.querySelectorAll('[data-sonner-toast]').length===1`, "an outdated app gets one notice naming both versions");
  await assert(`[...document.querySelectorAll('.notice p')].every(p=>p.scrollWidth<=p.clientWidth) && document.querySelectorAll('.notice p')[1].clientHeight<20`, "the version sentence fits on one line");
  await assert(`(()=>{const n=${NOTICE}.getBoundingClientRect(),c=[...document.querySelectorAll('[data-prompt-surface]')].find(e=>e.offsetParent).getBoundingClientRect();return Math.abs(c.top-n.bottom-16)<1.5&&n.right<innerWidth-20})()`, "the notice rests 16px above the composer");
  await js(`window.kept=${NOTICE}; window.changes=0; new MutationObserver(m=>changes+=m.length).observe(kept,{subtree:true,childList:true,attributes:true,characterData:true})`);
  const polls = await js("fixture.polls");
  for (let i = 0; i < 4; i++) { await js("window.dispatchEvent(new Event('focus'))"); await pause(80); }
  await assert(`fixture.polls>${polls} && ${NOTICE}===kept && changes===0`, "status refreshes that change nothing leave the notice untouched");
  await click(inNotice("Dismiss"));
  await pause(300);
  await assert(`!${NOTICE}`, "× closes it");
  for (let i = 0; i < 3; i++) { await js("window.dispatchEvent(new Event('focus'))"); await pause(80); }
  await js("fixture.emit({status:'downloading',progress:10})");
  await pause(400);
  await assert(`!${NOTICE}`, "refreshes and update progress don't bring a closed notice back");
  await js("fixture.emit({status:'available',progress:null}); fixture.server({currentVersion:'0.2.0'})");
  await until(says("your server is on 0.2.0"), "A new mismatch never showed");
  reports.push("a different mismatch shows again after a dismissal");
  await js("fixture.server({currentVersion:'0.0.22'})");
  await until(`!${NOTICE}`, "Matching versions left the notice up");
  reports.push("matching versions close it");

  // ── Update, download, restart ──
  await start();
  await js("fixture.emit({status:'idle'}); fixture.checkDelay=500");
  await click(inNotice("Update"));
  await assert(`!!${inNotice("Checking…")}?.disabled && ${inNotice("Checking…")}.ariaBusy==='true'`, "Update shows it is working while it checks");
  await until(says("Downloading update"));
  await assert(`fixture.checks===1 && fixture.downloads===1 && !${NOTICE}.textContent.includes('Details')`, "one press checks once and downloads once");
  await js("window.kept=document.querySelector('.notice [role=progressbar]'); fixture.emit({progress:37.4})");
  await pause(400);
  await assert(`kept.isConnected && kept.ariaValueNow==='37' && ${says("37%")} && Math.abs(kept.firstElementChild.getBoundingClientRect().width/kept.clientWidth-.37)<.02`, "progress moves the same bar");
  await assert(`!!kept.nextElementSibling.closest('[aria-hidden=true]')`, "percentages aren't read out on every tick");
  await shot("downloading");
  await js("fixture.emit({progress:null})");
  await pause(100);
  await assert(`!kept.hasAttribute('aria-valuenow') && !!kept.querySelector('[data-indeterminate]')`, "an unknown amount shows a moving bar");
  await js("fixture.emit({status:'downloaded',progress:100})");
  await until("!!document.querySelector('[role=alertdialog]')");
  await pause(250);
  await assert(`!(${shown}) && ${says("Restart to finish updating")}`, "the notice steps aside for the restart dialog");
  await click(button("Not now"));
  await pause(350);
  await assert(shown, "it comes back when the dialog closes");
  await assert(`!!${inNotice("Restart")} && !${inNotice("Restart")}.disabled`, "a downloaded update offers Restart, not Update");
  await shot("ready");
  await click(inNotice("Restart"));
  await assert("!!document.querySelector('[role=alertdialog]') && fixture.installs===0", "Restart asks before restarting");
  await click(button("Restart to update"));
  await pause(250);
  await assert(`fixture.installs===1 && ${says("Restarting OpenTeam")}`, "confirming restarts once");

  // Restart works at once, though the download call is still settling.
  await start();
  await click(inNotice("Update"));
  await js("fixture.emit({status:'downloaded',progress:100})");
  await until("!!document.querySelector('[role=alertdialog]')");
  await js(`${button("Not now")}.click()`);
  await until(shown);
  await js(`${inNotice("Restart")}.click()`);
  await until("!!document.querySelector('[role=alertdialog]')", "Restart was ignored while the download call settled");
  reports.push("Restart works as soon as the download finishes");

  // ── Failures ──
  await start();
  await click(inNotice("Update"));
  await js("fixture.emit({status:'error',failureKind:'download-failed',message:'The update could not be downloaded. Try again.'})");
  await until(says("Couldn’t update OpenTeam"));
  await assert(`${says("The update could not be downloaded. Try again.")} && !${says("remote method")} && !!${inNotice("Try again")}`, "a failed download says why, without internals");
  await pause(350);
  await shot("failed");
  await click(inNotice("Try again"));
  await until(says("Downloading update"));
  await assert("fixture.downloads===2", "Try again downloads again");
  await start();
  await js("fixture.browserDownload=true");
  await click(inNotice("Update"));
  await until(says("The download opened in your browser"));
  await assert(`!!${inNotice("Update")} && !${inNotice("Update")}.disabled`, "a build that can't update itself says where the download went");

  // ── The server is behind ──
  await start("&app=0.1.0&server=0.0.22&theme=dark");
  await shot("server-dark");
  await assert(says("Your server is on 0.0.22, but this app is on 0.1.0."), "an outdated server is named as the one to update");
  await js("fixture.failServer='Orion is still working. Nothing changed; try again when it\\'s done.'");
  await click(inNotice("Update server"));
  await until(says("Orion is still working"));
  await assert(`${says("Couldn’t update your server")} && !!${inNotice("Try again")}`, "a refused server update shows the server's reason");
  await js("fixture.failServer=null");
  await click(inNotice("Try again"));
  await until(says("Updating your server"));
  await assert(`JSON.stringify(fixture.serverUpdates)==='["0.1.0","0.1.0"]' && ${says("This keeps going if you close the app.")} && !!document.querySelector('.notice [data-indeterminate]')`, "a server update targets this app's version and shows it running");
  await pause(300);
  await shot("server-updating-dark");
  await js("fixture.server({status:'updated',phase:'complete',currentVersion:'0.1.0'})");
  await until(`!${NOTICE}`);
  reports.push("the notice closes once the server matches");
  await start("&app=0.1.0&server=0.0.22&manual");
  await click(inNotice("Copy command"));
  await assert(`fixture.copied[0]==='openteam update --version 0.1.0' && !!${inNotice("Copied")}`, "without an updater it copies the command and says so");
  await until(`!!${inNotice("Copy command")}`);
  reports.push("the copy button resets");

  // ── Dialogs ──
  await start();
  await click(inNotice("Details"));
  await until("!!document.querySelector('[role=dialog]')");
  await until("document.querySelector('[role=dialog]').innerText.includes('Desktop app 0.0.22')");
  await until(`!(${shown})`);
  await assert(`!(${shown}) && document.querySelector('[role=dialog]').innerText.includes('Desktop app 0.0.22')`, "Details opens Updates with the notice out of the way");
  await js("fixture.toast.success('Copied')");
  await pause(600);
  await assert(`(()=>{const t=document.querySelector('[data-type=success]');return getComputedStyle(t).opacity==='1'&&getComputedStyle(t).visibility==='visible'})()`, "other toasts still show over a dialog");
  await key("Escape", 27);
  await until(`!document.querySelector('[role=dialog]')`);
  await pause(300);
  await assert(`!!${NOTICE}`, "closing Settings keeps the notice");

  // ── Stacking ──
  const stack = `[...document.querySelectorAll('[data-sonner-toast]')]`;
  await start("&no-model", "Update OpenTeam");
  await until("document.querySelectorAll('.notice').length===2");
  await pause(600);
  await shot("stacked");
  await assert(`(()=>{const [front,back]=[...document.querySelectorAll('.notice')].sort((a,b)=>a.closest('li').dataset.index-b.closest('li').dataset.index);const f=front.getBoundingClientRect(),b=back.getBoundingClientRect();return b.top<f.top&&f.top-b.top<24&&Math.abs((b.left+b.right)-(f.left+f.right))<1&&[...back.children].every(c=>getComputedStyle(c).opacity==='0')})()`, "two notices stack as a card and an edge, with no text showing through");
  const point = await js(`(()=>{const b=${NOTICE}.getBoundingClientRect();return {x:Math.round(b.x+60),y:Math.round(b.bottom-12)}})()`);
  fixture.win.webContents.sendInputEvent({ type: "mouseMove", ...point });
  await pause(700);
  await shot("stacked-open");
  await assert(`(()=>{const b=[...document.querySelectorAll('.notice')].map(e=>e.getBoundingClientRect()).sort((a,b)=>a.top-b.top);return b[1].top-b[0].bottom>10&&b[1].top-b[0].bottom<18&&[...document.querySelectorAll('.notice > *')].every(c=>getComputedStyle(c).opacity==='1')})()`, "hovering spreads them out, both readable");
  await js("fixture.emit({status:'downloading',progress:5})");
  await pause(700);
  await assert(`(()=>{const b=[...document.querySelectorAll('.notice')].map(e=>e.getBoundingClientRect()).sort((a,b)=>a.top-b.top);return b[1].top-b[0].bottom>10&&b[1].top-b[0].bottom<18})()`, "the gap holds when a spread-out notice changes height");
  fixture.win.webContents.sendInputEvent({ type: "mouseMove", x: 600, y: 300 });
  await pause(500);
  await js("fixture.inference('ready')");
  await until("document.querySelectorAll('.notice').length===1");
  reports.push("the model notice closes on recovery and leaves the other");

  // ── Room for the composer, a call, the details panel and small windows ──
  await start();
  const gap = `(()=>{const n=${NOTICE}.getBoundingClientRect(),c=[...document.querySelectorAll('[data-prompt-surface]')].find(e=>e.offsetParent).getBoundingClientRect();return c.top-n.bottom})()`;
  const editor = "document.querySelector('[data-prompt-editor] [contenteditable=true]')";
  const composerTop = await js(`[...document.querySelectorAll('[data-prompt-surface]')].find(e=>e.offsetParent).getBoundingClientRect().top`);
  await js(`${editor}.focus(); document.execCommand('insertText',false,'one\\ntwo\\nthree\\nfour\\nfive\\nsix')`);
  // Sampled after each frame is laid out: the composer's size is reported between a frame's
  // callbacks and its paint, so a callback would see the composer grown and the notice not yet moved.
  const gaps = await js(`new Promise(done=>{const all=[];const s=performance.now();const f=()=>{const painted=new MessageChannel();painted.port1.onmessage=()=>all.push(${gap});painted.port2.postMessage(0);performance.now()-s<700?requestAnimationFrame(f):setTimeout(()=>done(all))};requestAnimationFrame(f)})`);
  await assert(`[...document.querySelectorAll('[data-prompt-surface]')].find(e=>e.offsetParent).getBoundingClientRect().top<${composerTop}-40 && Math.abs(${gap}-16)<1.5`, "a longer draft lifts the notice with the composer");
  if (Math.min(...gaps) < 0) throw new Error(`The growing composer ran under the notice: ${gaps.map(Math.round)}`);
  reports.push("the notice never overlaps the composer while it grows");
  await shot("long-draft");
  await js("fixture.setToastInset('call',48)");
  await assert(`Math.abs(${gap}-64)<1.5`, "a call's bar gets its own room");
  await js("fixture.setToastInset('call',null)");
  fixture.win.setContentSize(512, 520);
  await pause(500);
  await assert(`(()=>{const n=${NOTICE}.getBoundingClientRect();return n.width===324&&Math.abs(innerWidth-n.right-16)<1&&n.top>=0&&document.documentElement.scrollWidth<=innerWidth&&Math.abs(${gap}-16)<1.5&&[...document.querySelectorAll('.notice button')].every(b=>{const r=b.getBoundingClientRect();return r.right<=n.right&&r.bottom<=n.bottom})})()`, "it fits the smallest window");
  await shot("smallest");
  fixture.win.setContentSize(1200, 760);

  await start();
  const rights = await js(`new Promise(done=>{const all=[];const s=performance.now();const f=()=>{all.push(${NOTICE}.getBoundingClientRect().right);performance.now()-s<700?requestAnimationFrame(f):done(all)};f();[...document.querySelectorAll('header button')].find(b=>b.textContent.includes('Research')).click()})`);
  const panel = `document.querySelector('[aria-label="Conversation details"][aria-hidden="false"]')`;
  await assert(`!!${panel} && ${NOTICE}.getBoundingClientRect().right<=${panel}.getBoundingClientRect().left`, "the details panel doesn't cover it");
  if (new Set(rights.map(Math.round)).size < 5 || rights.some((r, i) => i && r > rights[i - 1] + 0.6)) throw new Error(`Jumped aside: ${rights.map(Math.round)}`);
  reports.push("it slides aside with the details panel");
  await shot("details-panel");

  // ── Pointer and keyboard ──
  await start();
  await click(`${inNotice("Dismiss")}.querySelector('svg')`);
  await pause(300);
  await assert(`!${NOTICE}`, "a press on the × icon itself closes it");
  await start();
  const grip = await js(`(()=>{const b=${NOTICE}.getBoundingClientRect();return {x:Math.round(b.x+40),y:Math.round(b.y+14)}})()`);
  const mouse = (type, dx) => fixture.win.webContents.sendInputEvent({ type, button: "left", clickCount: 1, modifiers: type === "mouseMove" ? ["leftButtonDown"] : [], x: grip.x + dx, y: grip.y });
  mouse("mouseDown", 0);
  for (const dx of [6, 20, 45, 80]) { mouse("mouseMove", dx); await pause(25); }
  mouse("mouseUp", 80);
  await until(`!${NOTICE}`, "Swiping didn't close the notice");
  await js("window.dispatchEvent(new Event('focus'))");
  await pause(300);
  await assert(`!${NOTICE}`, "a swipe closes it for good");
  await start();
  await key("t", 84, 1);
  await js("document.querySelector('[data-sonner-toaster]').focus()");
  const stops = [];
  for (let i = 0; i < 4; i++) { await key("Tab", 9); stops.push(await js("document.activeElement.textContent.trim().slice(0,12)||document.activeElement.ariaLabel")); }
  if (stops.slice(1).join("|") !== "Details|Update|Dismiss") throw new Error(`Tab order: ${stops}`);
  reports.push("Tab reaches Details, Update, then Dismiss");
  await key("Enter", 13);
  await until(`!${NOTICE}`);
  reports.push("Enter on Dismiss closes it");

  // ── Motion, frame by frame ──
  await start();
  checkResize(await film("fixture.emit({status:'downloading',progress:20})"), "Downloading update", "shrinking to the progress bar is smooth");
  await js("fixture.emit({status:'available',progress:null})");
  await pause(500);
  await js("fixture.emit({status:'downloading',progress:20})");
  await pause(500);
  checkResize(await film("fixture.emit({status:'available',progress:null})"), "Update OpenTeam", "growing back is smooth");
  // Two steps in quick succession: the second takes over from wherever the first had got to.
  const rushed = await film("fixture.emit({status:'downloading',progress:1});setTimeout(()=>fixture.emit({status:'available',progress:null}),90)", 800);
  const steps = rushed.slice(1).map((f, i) => Math.abs(f.h - rushed[i].h));
  if (Math.max(...steps) > 14 || rushed.at(-1).h !== rushed[0].h) throw new Error(`Interrupted resize jumped: ${rushed.map((f) => Math.round(f.h)).join(" ")}`);
  reports.push("an interrupted resize carries on from where it was");
  const exit = await film(`${inNotice("Dismiss")}.click()`, 500);
  const last = exit.filter((f) => !f.gone).at(-1);
  if (!exit.at(-1).gone || last.o > 0.15) throw new Error(`Exit cut off at opacity ${last.o}: ${exit.map((f) => (f.gone ? "-" : f.o.toFixed(2))).join(" ")}`);
  reports.push("it has faded out before it is removed");
  await js("fixture.server({currentVersion:'0.3.0'})");
  await until(`!!${NOTICE}`);
  const entry = await film("", 700);
  if (entry.some((f, i) => i && !f.gone && !entry[i - 1].gone && (f.o < entry[i - 1].o - 0.01 || f.top > entry[i - 1].top + 0.6)))
    throw new Error(`Entrance flickered: ${entry.map((f) => `${f.o.toFixed(2)}@${Math.round(f.top)}`).join(" ")}`);
  reports.push("it rises and fades in without a flicker");

  // A step that arrives while the app is in the background is there when you return.
  await start();
  await js("setWindowActive(false)");
  await js("fixture.emit({status:'downloading',progress:50})");
  await pause(500);
  await assert(`document.documentElement.hasAttribute('data-window-inactive') && getComputedStyle(${NOTICE}.firstElementChild).opacity==='1' && ${says("50%")}`, "changes in the background don't leave the card blank");
  await js("setWindowActive(true)");

  await media("reduce");
  await start();
  const still = await film("fixture.emit({status:'downloading',progress:20})", 300);
  const heights = new Set(still.map((f) => f.h));
  if (heights.size !== 2 || still.some((f) => f.c !== 1)) throw new Error(`Moved under reduced motion: ${[...heights]}`);
  await assert(`getComputedStyle(${NOTICE}.closest('li')).transitionProperty==='none'`, "reduced motion swaps content without moving");
  await media("no-preference");

  if (errors.length) throw new Error(errors.join("\n"));
  return { reports };
};
