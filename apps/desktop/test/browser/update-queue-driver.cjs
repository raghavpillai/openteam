// Drive the real update controls through the shared Electron fixture.
module.exports = async (fixture) => {
  const { open, js, pause, errors, button } = fixture;
  const reports = [];
  const assert = async (code, message) => {
    await fixture.check(code, message);
    reports.push(message);
  };
  const wait = async (code, message) => {
    await fixture.until(code, message, 10_000);
    reports.push(message);
  };
  const load = async (query = "") => {
    await fixture.load(query);
    await fixture.until("!!document.querySelector('[data-update-state]:not([data-update-state=loading])')");
  };
  const click = async (label) => {
    const target = button(label);
    await fixture.check(`!!(${target}) && !(${target}).disabled`, `Missing or disabled button: ${label}`);
    await fixture.click(target);
  };

  open({ width: 1100, height: 800 });
  await load();
  await assert("document.body.innerText.includes('Update to 0.0.19') && document.body.innerText.includes('Update desktop')", "matching old versions offer independent updates");
  await click("Update"); await click("Click Again to Confirm");
  await wait("updateDemo.posts.length===1", "server update submitted");
  await assert("updateDemo.posts[0]==='0.0.19' && updateDemo.downloads===0 && updateDemo.installs===0", "server-only action does not touch desktop");

  await load("&scenario=desktop");
  await click("Update desktop");
  await wait("updateDemo.state().desktop.status==='downloaded'", "desktop-only download");
  await assert("updateDemo.posts.length===0 && updateDemo.installs===0", "desktop-only action does not touch server or auto restart");
  await click("Not now");

  await load();
  await js("localStorage.setItem('openteam:update-queue:https://demo-server.example:0.0.18',JSON.stringify({targetVersion:'0.0.19',status:'running',step:'server',serverComplete:false,serverRequested:false,message:'Interrupted preflight'}))");
  await load("&resume");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='error'", "restored unaccepted plan requires fresh consent");
  await assert("updateDemo.posts.length===0 && updateDemo.downloads===0", "a saved checkpoint cannot authorize a new server mutation");
  await js("localStorage.setItem('openteam:update-queue:https://demo-server.example:0.0.18',JSON.stringify({targetVersion:'0.0.19',status:'running',step:'server',serverComplete:false,serverRequested:true,message:'Accepted host job'}))");
  await load("&resume=accepted");
  await assert("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='running' && updateDemo.posts.length===0", "restored accepted job remains observation-only");
  await js("updateDemo.server({status:'updated',phase:'complete',currentVersion:'0.0.19'})");
  await wait("updateDemo.downloads===1", "accepted job can finish without new mutation consent");
  await js("updateDemo.emit({status:'downloaded',progress:100})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='complete'", "restored accepted queue completes");
  await assert("updateDemo.posts.length===0 && updateDemo.installs===0", "restored progress never resubmits maintenance or installs");
  await click("Not now");

  await load();
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('No bots are working')", "confirmation checks bots");
  await assert("updateDemo.posts.length===0 && updateDemo.downloads===0", "review is read-only");
  await click("Cancel");
  await assert("updateDemo.posts.length===0", "cancel leaves everything unchanged");
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('No bots are working')", "reopened confirmation");
  await click("Update both");
  await wait("document.querySelector('[data-update-queue]')?.textContent.includes('Queued') && updateDemo.posts.length===1", "server starts and desktop queues");
  await assert("updateDemo.downloads===0", "desktop waits for server");
  await js("updateDemo.offline=true");
  await pause(1700);
  await assert("updateDemo.downloads===0 && document.querySelector('[data-update-queue]').dataset.updateQueue==='running'", "server restart does not advance the queue");
  await js("updateDemo.emit({status:'downloaded',progress:100})");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('The server is updating first')", "predownloaded desktop still waits for server");
  await assert("[...document.querySelectorAll('[role=alertdialog] button')].find(b=>b.textContent.trim()==='Restart to update').disabled && updateDemo.installs===0", "restart is blocked while server is unverified");
  await click("Not now");
  await js("updateDemo.emit({status:'available',progress:null})");
  await js("updateDemo.offline=false;updateDemo.events.push('server-verified');updateDemo.server({status:'updated',phase:'complete',currentVersion:'0.0.19'})");
  await wait("updateDemo.downloads===1", "desktop starts after verified server reconnect");
  await assert("JSON.stringify(updateDemo.downloadTargets)==='[\"0.0.19\"]'", "queued download passes the reviewed version to the native bridge");
  await assert("JSON.stringify(updateDemo.events)==='[\"server-start\",\"server-verified\",\"desktop-download\"]'", "server and desktop execute in order");
  await js("updateDemo.emit({status:'downloaded',progress:100})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='complete'", "queue finishes at ready-to-restart");
  await assert("updateDemo.installs===0", "queue never auto restarts");
  // The predownloaded-version prompt was already dismissed; the app notifies once per version.
  if (!await js("document.querySelector('[role=alertdialog]')")) await click("Restart to update");
  await click("Not now");

  await load();
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('No bots are working')", "failure review ready");
  await click("Update both");
  await wait("updateDemo.posts.length===1", "failure server started");
  await js("updateDemo.server({status:'error',message:'Server signature verification failed'})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='error'", "queue pauses on server error");
  await assert("updateDemo.downloads===0 && document.body.innerText.includes('Server signature verification failed')", "failure blocks desktop and reports cause");
  await js("updateDemo.server({status:'updated',phase:'complete',currentVersion:'0.0.19'})");
  await pause(150);
  await click("Retry queue");
  await wait("updateDemo.downloads===1", "retry continues to desktop");
  await assert("updateDemo.posts.length===1", "retry does not reinstall the updated server");
  await js("updateDemo.emit({status:'downloaded'})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='complete'", "retry completes");
  await click("Not now");

  await load();
  await js("updateDemo.hangDownload=true");
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('No bots are working')", "stalled-download review ready");
  await click("Update both");
  await wait("updateDemo.posts.length===1", "stalled-download server started");
  await js("updateDemo.server({status:'updated',phase:'complete',currentVersion:'0.0.19'})");
  await wait("updateDemo.downloads===1 && updateDemo.state().desktop.status==='downloading'", "native download is in progress");
  await js("updateDemo.clockOffset+=31*60*1000;updateDemo.server({updaterAvailable:false})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='error'", "a hanging native download reaches its deadline");
  await assert("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Retry queue')?.disabled===false", "retry is available while desktop download is stalled and the host updater is unavailable");
  await click("Retry queue");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='running' && document.querySelector('[data-update-queue]')?.textContent.includes('Downloading')", "retry resumes watching the native download");
  await assert("updateDemo.downloads===1 && updateDemo.posts.length===1", "retry does not submit duplicate server or desktop downloads");
  await js("updateDemo.emit({status:'downloaded',progress:100})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='complete'", "retried native download completes");
  await click("Not now");

  await load();
  await js("updateDemo.signIn('A')");
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('No bots are working')", "account A review ready");
  await js("updateDemo.holdBusy=true");
  await click("Update both");
  await wait("updateDemo.busyHeld", "account A preflight paused before submission");
  await js("updateDemo.signOut().then(()=>updateDemo.signIn('B'))");
  await js("updateDemo.releaseBusy()");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='error'", "account change pauses the old plan");
  await assert("updateDemo.posts.length===0 && updateDemo.downloads===0 && document.body.innerText.includes('Review the update again')", "A plan cannot mutate the server using B credentials");
  await click("Retry queue");
  await wait("updateDemo.posts.length===1", "B can explicitly authorize a fresh retry");
  await js("updateDemo.server({status:'updated',phase:'complete',currentVersion:'0.0.19'})");
  await wait("updateDemo.downloads===1", "explicitly retried plan continues normally");
  await js("updateDemo.emit({status:'downloaded',progress:100})");
  await wait("document.querySelector('[data-update-queue]')?.dataset.updateQueue==='complete'", "authorized retry completes");
  await click("Not now");

  await load();
  await js("updateDemo.busy=true");
  await click("Update both…");
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('1 bot is still working')", "confirmation reports busy bots");
  await assert("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Update both').disabled && updateDemo.posts.length===0", "busy bots block update confirmation");
  await click("Cancel");
  if (errors.length) throw new Error(errors.join("\n"));
  return { reports };
};
