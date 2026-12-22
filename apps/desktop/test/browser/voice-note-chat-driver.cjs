const { ipcMain, protocol } = require("electron");
const assert = require("node:assert/strict");
const { mkdir, readdir, readFile, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

module.exports = async (fixture) => {
  const { directory, open, load, js, until, check, pause, click } = fixture;
  const { stageDeliveryFile, readDeliveryFile, discardDeliveryFiles } = require(
    join(directory, "staging.cjs")
  );
  const { DurableSendJournalStore } = require(join(directory, "journal.cjs"));
  const journal = new DurableSendJournalStore(join(directory, "journal"));
  const stageDirectory = join(directory, "staged-files");
  // Scenarios can make the next stage fail, or hold every stage until released.
  let failNextStage = false;
  let stageGate = null;
  ipcMain.handle("openteam:files:stage-delivery", async (_, request) => {
    if (failNextStage) {
      failNextStage = false;
      throw new Error("The disk is full.");
    }
    if (stageGate) await stageGate.promise;
    return stageDeliveryFile(stageDirectory, request);
  });
  ipcMain.handle("openteam:files:read-delivery-stage", (_, id) =>
    readDeliveryFile(stageDirectory, id)
  );
  ipcMain.handle("openteam:files:discard-delivery-stages", (_, ids) =>
    discardDeliveryFiles(stageDirectory, ids)
  );
  ipcMain.handle("openteam:delivery-journal:read", (_, scope) => journal.read(scope));
  ipcMain.handle("openteam:delivery-journal:write", (_, { scope, journal: value }) =>
    journal.write(scope, value)
  );
  ipcMain.handle("openteam:shortcuts:get", () => ({ bindings: {} }));
  protocol.handle("openteam-staged", async (request) => {
    try {
      const url = new URL(request.url);
      const bytes = await readDeliveryFile(stageDirectory, url.pathname.slice(1));
      return new Response(bytes, {
        headers: { "content-type": url.searchParams.get("mime"), "cache-control": "no-store" },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  const win = open({ width: 620, height: 560, preload: join(directory, "preload.cjs") });
  const evidence = process.env.OPENTEAM_VOICE_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });
  const shot = async (name) => {
    if (!evidence) return;
    await pause(260);
    await writeFile(join(evidence, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  const speech = await readFile(join(directory, "speech.wav")).catch(() => null);
  const boot = async (query = "") => {
    await load(query);
    if (speech) await js(`window.fixture.setSpeech(${JSON.stringify(speech.toString("base64"))})`);
  };
  await boot();
  const stageCount = async () => (await readdir(stageDirectory).catch(() => [])).length;
  const state = () => js("JSON.parse(JSON.stringify(window.fixture.state))");
  const pill = "document.querySelector('[data-voice-note-pill]')";
  const reports = [];

  async function begin(options) {
    await js(`void window.fixture.begin(${JSON.stringify(options)})`);
    await until(
      "document.querySelector('[data-voice-scenario]')?.dataset.voiceScenario === window.fixture.scenarioId && !!document.querySelector('[data-prompt-editor] [contenteditable=true]')",
      "Composer did not mount"
    );
  }

  /** Records about a second and a half from the synthetic microphone, then presses Send. */
  async function recordAndSend({ draft = false } = {}) {
    // With a draft the mic sits beside Send; wait until staging the draft's files frees it.
    const selector = draft ? ".composer-dictation-action" : ".composer-primary-action";
    await until(
      `!!document.querySelector('${selector}:not([disabled])')`,
      "The microphone button never became available"
    );
    // The mic slides in beside Send as a draft appears; click where it comes to rest.
    await js(
      "Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined)))"
    );
    await pause(150);
    await click(`document.querySelector('${selector}')`);
    await until(
      "[...document.querySelectorAll('[role=status]')].some(s => s.textContent.startsWith('Recording voice note'))",
      "Recording never started"
    );
    await pause(1600);
    await click("document.querySelector('[aria-label=\"Send voice note\"]')");
  }

  async function composerFreed() {
    await until(
      `window.fixture.composerText().trim() === "" && !document.querySelector('[data-voice-memo]') && !document.querySelector('[data-prompt-surface] img')`,
      "The composer did not clear right after sending the voice note",
      3_000
    );
  }

  // 1. Typed text, a pasted photo and a voice note go out as one message.
  {
    await begin({ draft: "Note:", attachImage: true, partialUpload: 0.4 });
    await js("window.fixture.prepareDraft()");
    await until(
      "document.querySelectorAll('[data-prompt-surface] img').length === 1 && window.fixture.composerText().includes('Note:')",
      "The draft did not take the photo and text"
    );
    await recordAndSend({ draft: true });
    const sentAt = Date.now();
    await composerFreed();
    await until(`!!${pill}`, "The pending row did not show the voice note");
    await check(
      `${pill}.textContent.includes('Voice note') && /\\d:\\d\\d/.test(${pill}.textContent)`,
      "The voice note pill lacks its label or duration"
    );
    await check(
      "[...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.includes('Note:'))",
      "The typed text is missing from the pending row"
    );
    await shot("1-pending-voice-note");
    assert.equal(await stageCount(), 2, "the photo and the recording are both staged on disk");
    await until(
      "window.fixture.state.uploads.some(u => u.voiceNote)",
      "The recording never started uploading"
    );
    const upload = (await state()).uploads.find((item) => item.voiceNote);
    assert.equal(upload.fileName, "voice-note.weba");
    assert.match(upload.mimeType, /^audio\/webm/);
    await until(
      `(() => { const bar = document.querySelector('[data-send-progress][role="progressbar"]');
        const value = Number(bar?.getAttribute('aria-valuenow'));
        return value > 0 && value < 100; })()`,
      "Upload progress never showed on the voice note",
      6_000
    );
    await shot("2-uploading");
    await js("window.fixture.releaseUpload()");
    await until(
      "document.querySelector('[data-send-progress][data-transcribing]')?.getAttribute('aria-label') === 'Transcribing…'",
      "The bar did not switch to transcribing after the upload"
    );
    await shot("3-transcribing");
    await until("window.fixture.state.sends.length === 1", "The voice note was never submitted");
    const [sent] = (await state()).sends;
    assert.equal(sent.content, "Note:");
    assert.equal(sent.attachments.length, 1, "only the photo is an attachment");
    assert.equal(sent.attachments[0].fileName, "receipt.png");
    assert.equal(sent.voiceNote?.fileName, "voice-note.weba");
    assert.equal(sent.voiceNote?.assetId, upload.hash);
    assert.equal(sent.richText, undefined, "a voice note's message is plain text");
    await js("window.fixture.releaseSend()");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.includes('Note: pick up oat milk on the way home'))`,
      "The transcript did not replace the pending voice note"
    );
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0, "staged files are cleaned up after delivery");
    assert.equal((await state()).sends.length, 1);
    await until("!document.querySelector('[data-send-progress]')", "The sending bar stayed up");
    await shot("4-delivered");
    reports.push(
      `typed text + photo + voice note sent as one message (composer free in ${Date.now() - sentAt < 3_000 ? "<3s" : "late"}), upload progress then transcribing, transcript replaced the pill`
    );
  }

  // 2. Recorded offline: queued with its caption, sent on reconnect.
  {
    await begin({ offline: true });
    await recordAndSend();
    await composerFreed();
    await until(`!!${pill}`, "The offline voice note did not show");
    await until(
      "document.querySelector('[data-sent-while-offline]')?.textContent.startsWith('Sent while offline · ')",
      "The offline voice note did not say when it was recorded"
    );
    await pause(2_300);
    await check("!document.querySelector('[data-send-progress]')", "An offline voice note showed progress");
    assert.equal((await state()).uploads.length, 0);
    assert.equal(await stageCount(), 1);
    await shot("5-offline");
    await js("window.fixture.reconnect()");
    await until("window.fixture.state.uploads.length === 1", "Reconnecting did not upload the recording");
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.trim().includes('pick up oat milk on the way home'))`,
      "The offline voice note was not delivered after reconnecting"
    );
    const { sends } = await state();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].content, "");
    reports.push("recorded offline: queued with 'Sent while offline', no upload until reconnect, then delivered");
  }

  // 2b. Cancelling a queued voice note returns its text to the draft and drops the recording.
  {
    await begin({ offline: true, draft: "Call the plumber" });
    await js("window.fixture.prepareDraft()");
    await until("window.fixture.composerText().includes('Call the plumber')", "The draft text did not land");
    await recordAndSend({ draft: true });
    await composerFreed();
    await until("!!document.querySelector('.delivery-queued-cancel')", "The queued voice note offered no Cancel");
    assert.equal(await stageCount(), 1);
    // Cancel only shows while the row is hovered; press it directly.
    await js("document.querySelector('.delivery-queued-cancel').click()");
    try {
      await until(
        `!${pill} && window.fixture.composerText().includes('Call the plumber')`,
        "Cancel did not return the text to the draft"
      );
    } catch (error) {
      const seen = await js(`({ text: window.fixture.composerText(), pill: !!${pill}, cancel: !!document.querySelector('.delivery-queued-cancel'), rows: document.querySelectorAll('[data-role=user]').length })`);
      throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
    }
    await check(
      "!document.querySelector('[data-prompt-surface] [data-staged-attachment], [data-prompt-surface] img') && ![...document.querySelectorAll('[data-prompt-surface] *')].some(el => el.textContent === 'voice-note.weba')",
      "The cancelled recording came back as a draft attachment"
    );
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0, "the cancelled recording is deleted");
    assert.equal((await state()).uploads.length, 0);
    reports.push("cancelling a queued voice note returns its text to the draft and deletes the recording");
  }

  // 2c. The server pruned the uploaded recording (it drops uploads no message uses after a day):
  // the copy kept on disk uploads again and the note is delivered once.
  {
    await begin({ prunedRecording: true });
    await recordAndSend();
    await composerFreed();
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.trim().includes('pick up oat milk on the way home'))`,
      "The note whose upload was pruned was not delivered",
      15_000
    );
    const seen = await state();
    const voiceUploads = seen.uploads.filter((upload) => upload.voiceNote);
    assert.equal(voiceUploads.length, 2, "the kept recording was uploaded again");
    assert.equal(voiceUploads[0].hash, voiceUploads[1].hash, "the same recording");
    assert.equal(seen.sends.length, 2, "submitted, refused for the missing recording, submitted again");
    await check("!document.body.textContent.includes('Attachment is missing')",
      "The pruned recording surfaced as a failure");
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0, "the kept recording is removed once the note is delivered");
    reports.push("a recording the server pruned is uploaded again from disk and delivered once");
  }

  // 3. No speech: the failure stays in the timeline with Retry; the draft is not refilled.
  {
    await begin({ noSpeech: true });
    await recordAndSend();
    await composerFreed();
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until(
      "document.querySelector('[data-failed-send-actions]')?.textContent.includes('Not delivered')",
      "No speech did not fail the voice note"
    );
    await check(`!!${pill}`, "The failed voice note lost its pill");
    await check("window.fixture.composerText().trim() === ''", "The failed voice note was pushed back into the draft");
    assert.equal(await stageCount(), 1, "the uploaded recording is kept until the note is delivered");
    await shot("6-failed-no-speech");
    await js("window.fixture.speakAgain()");
    // The failed row may still be settling into place; click where it comes to rest.
    await js(
      "Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined)))"
    );
    await click("[...document.querySelectorAll('[data-failed-send-actions] button')].find(b => b.textContent.trim() === 'Retry')");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.includes('pick up oat milk'))`,
      "Retry did not deliver the voice note"
    );
    const { sends, uploads } = await state();
    assert.equal(sends.length, 2, "Retry submitted again");
    assert.equal(uploads.length, 1, "Retry reused the uploaded recording");
    assert.equal(sends[1].voiceNote.assetId, sends[0].voiceNote.assetId);
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0, "the kept recording is removed once the note is delivered");
    reports.push("no speech: failed row with Retry (draft untouched); Retry resubmits the same upload");
  }

  // 4. Delete a failed voice note.
  {
    await begin({ noSpeech: true });
    await recordAndSend();
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until("!!document.querySelector('[data-failed-send-actions]')", "The voice note did not fail");
    await js(`document.querySelector('[aria-label="Message delivery details"]').dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }))`);
    await until("[...document.querySelectorAll('[role=menuitem]')].some(i => i.textContent.trim() === 'Delete message')", "Delete was not offered");
    await js("[...document.querySelectorAll('[role=menuitem]')].find(i => i.textContent.trim() === 'Delete message').click()");
    await until(`!${pill} && !document.querySelector('[data-failed-send-actions]')`, "Delete did not remove the voice note");
    await check("window.fixture.composerText().trim() === ''", "Delete pushed the voice note into the draft");
    for (let attempt = 0; (await stageCount()) > 0 && attempt < 40; attempt++) await pause(25);
    assert.equal(await stageCount(), 0, "deleting the failed note removes its kept recording");
    reports.push("failed voice note can be deleted, recording and all");
  }

  // 5. Recorded offline, then the app restarts: the journal and staged recording survive.
  {
    await begin({ id: "voice-restart", offline: true });
    await recordAndSend();
    await until(`!!${pill}`, "The queued voice note did not show");
    const staged = await stageCount();
    assert.equal(staged, 1);
    await boot();
    await begin({ id: "voice-restart" });
    await until(`!!${pill}`, "The restored voice note did not show after restart", 8_000);
    await until(
      "window.fixture.state.uploads.length === 1 && window.fixture.state.uploads[0].voiceNote",
      "The restored recording did not upload as a voice note"
    );
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.includes('pick up oat milk'))`,
      "The restored voice note was not delivered"
    );
    assert.ok((await state()).sends[0].voiceNote, "restored send carried its voice note");
    reports.push("queued voice note survives a restart (journal + staged recording) and is delivered");
  }

  // 6. A server without voice-note messages: transcribe first, then send text.
  {
    await begin({ legacy: true });
    await recordAndSend();
    await until("window.fixture.state.sends.length === 1", "The legacy flow never sent");
    const { sends, uploads, transcriptions } = await state();
    assert.equal(transcriptions, 1);
    assert.equal(uploads.length, 0);
    assert.equal(sends[0].content, "pick up oat milk on the way home");
    assert.equal(sends[0].voiceNote, undefined);
    reports.push("older server: falls back to transcribe-then-send");
  }

  // 7. A recording that reaches the length limit stops itself and ends the way it began:
  // one made to send goes out as a voice note, dictation still lands in the draft.
  {
    const MAX_VOICE_NOTE_MS = 300_000;
    await begin({});
    await until("!!document.querySelector('.composer-primary-action:not([disabled])')", "The microphone button never became available");
    await click("document.querySelector('.composer-primary-action')");
    await until(
      "[...document.querySelectorAll('[role=status]')].some(s => s.textContent.startsWith('Recording voice note'))",
      "Recording never started"
    );
    await pause(1600);
    await js(`window.fixture.skipAhead(${MAX_VOICE_NOTE_MS})`);
    await until(`!!${pill}`, "A voice note at the length limit was not sent as a voice note", 5_000);
    await check(`${pill}.textContent.includes('5:00')`, "The voice note at the limit lacks its full length");
    await until("window.fixture.state.uploads.some(u => u.voiceNote)", "The recording at the limit never uploaded as a voice note");
    await js("window.fixture.releaseUpload(); window.fixture.releaseSend()");
    await until(
      `!${pill} && [...document.querySelectorAll('[data-role=user]')].some(row => row.textContent.includes('pick up oat milk'))`,
      "The voice note at the limit was not delivered"
    );
    let seen = await state();
    assert.equal(seen.transcriptions, 0, "the limit did not fall back to dictation");
    assert.equal(seen.sends.length, 1);
    assert.ok(seen.sends[0].voiceNote, "the send carried the voice note");
    await check("window.fixture.composerText().trim() === ''", "The voice note at the limit was put in the draft");

    // Held Dictate shortcut (⌘D / Ctrl+D): the same limit transcribes into the draft.
    await begin({});
    const key = (type) =>
      `document.querySelector('[data-prompt-editor] [contenteditable=true]').dispatchEvent(new KeyboardEvent('${type}', { key: 'd', code: 'KeyD', metaKey: navigator.platform.includes('Mac'), ctrlKey: !navigator.platform.includes('Mac'), bubbles: true, cancelable: true }))`;
    await js("document.querySelector('[data-prompt-editor] [contenteditable=true]').focus()");
    await js(key("keydown"));
    await until(
      "[...document.querySelectorAll('[role=status]')].some(s => s.textContent.startsWith('Recording voice note'))",
      "Dictation never started"
    );
    await pause(1600);
    await js(`window.fixture.skipAhead(${MAX_VOICE_NOTE_MS})`);
    await until("window.fixture.composerText().includes('pick up oat milk')", "Dictation at the limit did not reach the draft", 5_000);
    await js(key("keyup"));
    seen = await state();
    assert.equal(seen.transcriptions, 1, "dictation at the limit was transcribed");
    assert.equal(seen.uploads.length, 0, "dictation at the limit uploaded nothing");
    assert.equal(seen.sends.length, 0, "dictation at the limit sent nothing");
    await check(`!${pill}`, "Dictation at the limit showed a voice note");
    reports.push("recording at the length limit: a voice note is sent as one; dictation lands in the draft");
  }

  // 7b. A voice note that can't be queued keeps its recording: Retry transcribes it into the draft.
  {
    await begin({ draft: "Ask the landlord" });
    await js("window.fixture.prepareDraft()");
    await until("window.fixture.composerText().includes('Ask the landlord')", "The draft text did not land");
    failNextStage = true;
    await recordAndSend({ draft: true });
    await until(
      "document.body.textContent.includes('Voice note not sent') && window.fixture.composerText().includes('Ask the landlord')",
      "A voice note that could not be queued did not come back with the draft"
    );
    await until("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Retry transcription')", "No Retry for the recording");
    await js("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Retry transcription').click()");
    await until(
      "window.fixture.composerText().includes('Ask the landlord') && window.fixture.composerText().includes('pick up oat milk')",
      "Retry did not add the transcript to the draft"
    );
    const seen = await state();
    assert.equal(seen.transcriptions, 1);
    assert.equal(seen.sends.length, 0, "nothing was sent");
    assert.equal(seen.uploads.length, 0, "nothing was uploaded");
    assert.equal(await stageCount(), 0, "no recording left staged");
    reports.push("a voice note that can't be queued keeps its recording; Retry transcribes it into the draft");
  }

  // 7c. Cancel while a finished voice note waits for the composer (a pasted file still staging).
  {
    await begin({ attachImage: true });
    await until("!!document.querySelector('.composer-primary-action:not([disabled])')", "The microphone button never became available");
    await click("document.querySelector('.composer-primary-action')");
    await until(
      "[...document.querySelectorAll('[role=status]')].some(s => s.textContent.startsWith('Recording voice note'))",
      "Recording never started"
    );
    stageGate = Promise.withResolvers();
    await js("window.fixture.prepareDraft()");
    await pause(1600);
    await click("document.querySelector('[aria-label=\"Send voice note\"]')");
    await until("!!document.querySelector('[aria-label=\"Cancel voice note\"]')", "The finished voice note did not wait for the composer");
    await js("document.querySelector('[aria-label=\"Cancel voice note\"]').click()");
    await until("!document.querySelector('[data-voice-memo]')", "Cancel did not dismiss the waiting voice note");
    stageGate.resolve();
    stageGate = null;
    await until("!!document.querySelector('[data-prompt-surface] img')", "The pasted photo never finished staging");
    await pause(500);
    const seen = await state();
    assert.equal(seen.sends.length, 0, "the cancelled voice note was sent");
    assert.equal(seen.uploads.filter((upload) => upload.voiceNote).length, 0, "the cancelled voice note was uploaded");
    await check(`!${pill}`, "The cancelled voice note shows in the timeline");
    reports.push("cancelling a voice note waiting for the composer drops it");
  }

  // 8. What the recorder writes for speech, at MediaRecorder's default rate and at ours.
  {
    const measured = await js("window.fixture.measureBitrate(6)");
    const perMinute = (bytes) => Math.round((bytes / measured.seconds) * 60 / 1024);
    reports.push(
      `recording size: default ${perMinute(measured.defaultBytes)} KB/min, voice notes ${perMinute(measured.voiceNoteBytes)} KB/min${speech ? " (synthesized speech)" : " (tone)"}`
    );
    assert.ok(measured.voiceNoteBytes < measured.defaultBytes, "the voice-note rate is smaller");
  }
  const errors = fixture.errors.filter((error) => !/Download the React DevTools/.test(error));
  assert.deepEqual(errors, [], "renderer reported errors");
  return { reports };
};
