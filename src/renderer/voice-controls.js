'use strict';
// Push-to-talk and spoken cues: the controls around the speech engine in
// voice.js.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ---- voice (begin)
// Push-to-talk. Voice does exactly two things: open a portal from the active
// cloud's catalog, and put dictated words into the assistant box for the
// operator to read and send. voice.js decides what the words mean and records
// the microphone; this section wires that to the page.
//
// The only things this section may reach (upstream's voice test checked this
// list; keep it accurate): the bridge calls voiceTranscribe, voiceWarm,
// voiceSetEnabled, onVoicePtt, onVoiceCueHold and openPortal; the page's openPalette, renderPalette and closePalette; and
// speechSynthesis for three fixed cues. A misheard word must never be able to
// send a message, answer an approval card, switch tenant or cloud, or type
// into a portal, so nothing that does any of those is reachable from here.
//
// What was heard is never written to the console, to an error or to the
// error log. Page faults are forwarded to a file beside the store, and a
// transcript is the operator's words about a tenant.

// The longest recording. 15 s of 16 kHz samples is 480,000 bytes, under the
// 512,000 main accepts, with room for the few milliseconds decoding adds.
const VOICE_CAP_MS = 15000;
// Recording carries on this long after the keys come up, so releasing them
// does not clip the last syllable.
const VOICE_TAIL_MS = 250;
// Anything shorter is a tap on the keys, not a phrase.
const VOICE_MIN_MS = 400;
// main gives up on the engine after 20 s. This covers the request itself never
// settling, so the page cannot sit on 'Transcribing' for good with Send held.
const VOICE_GIVE_UP_MS = 25000;
// A recording started from a button ends after this long below the silence
// gate, once speech has been heard.
const VOICE_QUIET_STOP_MS = 2000;
// main refuses more than 512,000 bytes, which is 256,000 samples.
const VOICE_MAX_SAMPLES = 256000;

// The silence gate, applied to VoiceCapture's peakRms: the loudest 21 ms block
// its level meter saw, with samples running from -1 to 1. Whisper turns
// silence into words (a silent clip came back as " You"), so a recording that
// never reached speech level is not sent to be transcribed at all.
//
// 0.01 is -40 dBFS, and it sits between these:
// - Silence reads 0: a muted headset, a microphone switched off in Windows, or
//   a meeting app's virtual device with nothing playing into it.
// - Faint room noise (a fan, air conditioning) at a laptop microphone is
//   usually -60 to -50 dBFS, 0.001 to 0.003, after Chromium's noise
//   suppression: three times under the gate or more.
// - Speech through this capture path measured 0.22 to 0.41 (SAPI voices played
//   through Chromium's fake microphone), and the same recordings read straight
//   from their files peak at 0.16 to 0.27: about 24 dB or more over the gate.
//   Soft speech runs about 10 to 15 dB under a normal voice, so it still clears
//   the gate with room to spare, before automatic gain control lifts it.
// A peak rather than an average, because the pauses between words drag an
// average down, and one loud block is enough to show that speech-level sound
// reached the microphone.
const VOICE_SILENCE_GATE = 0.01;
// The level must also stay at the gate for a while, not touch it once. The
// meter reads every 50 ms, and a key-release click lasts a few milliseconds,
// so it lands in one reading at most, while even a one-syllable word such as
// "Entra" runs 250 ms or more and fills five readings or more. Three readings
// (150 ms) sits between them. It is counted from the level readings the page
// already gets, so nothing leaves the page to decide it.
const VOICE_MIN_LOUD_READINGS = 3;

// Spoken cues use only these local Windows voices, pinned by their exact
// names. speechSynthesis in this build goes to Windows speech, which lists its
// OneCore voices under these names; they ship with English Windows and run on
// the PC. A third-party speech adapter can put an online voice behind a
// local-looking name, so nothing else is used, and with none of these
// installed the cues stay silent and the setting says so.
const VOICE_CUE_VOICES = [
  'Microsoft David - English (United States)',
  'Microsoft Mark - English (United States)',
  'Microsoft Zira - English (United States)',
];
// The only three things voice ever says.
const VOICE_CUE_APPROVAL = 'Approval needed';
const VOICE_CUE_FINISHED = 'Finished';
const VOICE_CUE_ERROR = 'The assistant stopped with an error';

const VOICE_MOVED = 'Discarded: the profile, cloud or conversation changed after you started speaking. Try again.';
// Unticking and re-ticking Voice input stops the engine, checks its files again
// and starts it fresh, which is the only retry there is, so a failed engine says
// how.
const VOICE_RETRY = 'Turn Voice input off and on in Assistant settings to try again.';
// How long a refusal stays in the banner notice.
const VOICE_NOTICE_MS = 8000;
const VOICE_GAVE_UP = 'Transcription did not finish within 25 s, so it was abandoned. Try again.';
// What the give-up timer settles with, told apart from any real answer.
const VOICE_TIMED_OUT = { timedOut: true };

// True while the words in the box came, at least in part, from dictation. It
// travels with the draft (showConvo parks it beside the text) and sends the
// message in Approve mode even when Auto-run is selected.
let composerDictated = false;

// Spoken cues are off at every launch and never saved, like the Dashboard's
// meeting subjects: sound is something to turn on for the session at hand.
let voiceCues = false;

// Contract K-CUE. While the main window's talk key is held, main tells the
// popout, which then says no cue: the popout speaks, the main window records,
// and a cue said into a spoken portal name would be transcribed with it. A
// release lost on the way (a crash, a closed window) must not silence cues for
// the rest of the session, so a hold lapses on its own after 20 s, longer than
// the 15 s recording cap.
const VOICE_CUE_HOLD_MS = 20000;
let voiceCueHeldUntil = 0;

// The recording in progress. gen goes up on every start, finish and cancel,
// and each await compares it afterwards, so a result that arrives after an
// Escape, a switch or a newer recording is dropped rather than acted on.
const voiceUi = {
  phase: 'idle', // 'idle' | 'listening' | 'transcribing'
  target: null, // 'jump' | 'dictation', fixed when the recording starts
  source: null, // 'key' | 'button'
  bound: null, // the profile, cloud and conversation it belongs to
  capture: null, // the VoiceCapture recording it
  capTimer: null,
  ticker: null,
  started: null, // settles once the microphone has opened, or failed to
  gen: 0,
  live: false, // the recorder is really running
  stopping: false,
  capped: false,
  startedAt: 0,
  device: '',
  heardAt: 0, // when the level last reached the silence gate
  loudReadings: 0, // how many level readings reached it in this recording
  note: '', // a line shown under the recording, such as why Send waited
  fill: null,
  time: null,
};

// The Voice input checkbox while its request is out, and what came back if it
// failed. seq keeps a slow answer from overwriting a later click.
const voiceToggle = { pending: false, want: false, error: '', seq: 0 };

// The popout's talk-key latch. In the main window, main holds the key.
let voiceKeyHeld = false;

// What the last voice jump heard, kept for the Mic button's tooltip while that
// profile and cloud are still the ones on screen.
let voiceLastHeard = null;

// Hides the banner notice a refusal left.
let voiceNoticeTimer = null;

// The popout's Space latch: after the talk key, Space stays claimed until it
// comes up, so releasing Ctrl first does not type repeats into the box while
// the recording finishes. main does the same for the main window.
let voiceSpaceHeld = false;

// Where a recording belongs: the profile, cloud and conversation on screen
// when it started. The message box is one textarea shared by every profile,
// so a result that arrives after any of these changed would land in another
// tenant's draft, or open a portal in another profile.
function voiceBinding() {
  return {
    profileId: state && state.profile ? state.profile.id : null,
    cloud: state ? state.activeCloud : null,
    pid: activePid,
    engine: activeEngine,
  };
}

function voiceBindingHolds(bound) {
  const now = voiceBinding();
  return !!bound && now.profileId === bound.profileId && now.cloud === bound.cloud && now.pid === bound.pid && now.engine === bound.engine;
}

// Which job the talk key does, decided when it goes down. The popout has no
// portals, so there it always dictates. In the main window it dictates only
// while the message box has the focus, and the page must hold the window's
// focus too: while a portal has the keyboard, the box still looks focused to
// this page.
function voiceKeyTarget() {
  if (POPOUT) return 'dictation';
  return !$('assistant').hidden && document.activeElement === $('asst-input') && document.hasFocus() ? 'dictation' : 'jump';
}

// Why a recording cannot start, or '' when it can. Checked before the
// microphone opens.
function voiceRefusal(target) {
  const v = state && state.voice;
  if (!v || !v.enabled) return 'Voice input is off. Turn it on in Assistant settings.';
  if (v.state === 'failed') return 'Voice engine unavailable: ' + (v.error || 'it did not start') + '. ' + VOICE_RETRY;
  if (v.micAccess === 'denied') return 'Windows is blocking microphone access for desktop apps. Turn it on in Settings > Privacy & security > Microphone, then try again.';
  if (v.micAccess === 'restricted') return 'Microphone access is restricted on this PC.';
  if (target === 'jump') {
    if (POPOUT) return 'Portal jumps work in the main window. Here, voice fills the message box.';
    // A Center sends an empty catalog, so every name would miss.
    if (!(state.catalog || []).length) return 'There are no portals to open here. To dictate a message instead, click in the message box first.';
  }
  for (const name of openOverlays) if (name !== 'palette') return 'Close the open dialog first, then try again.';
  return '';
}

function voiceRefuse(target, message) {
  // A refused jump never opens the palette: that hides the portal the operator
  // is working in. It reports in the palette only when the palette is already
  // open, and otherwise in a notice above everything, dialogs included, that
  // stays for a few seconds and that state pushes do not overwrite.
  if (target === 'jump' && $('palette-backdrop').hidden) {
    voiceNotice(message);
    return;
  }
  voiceShow(target, [message], true);
}

function voiceNotice(message) {
  const el = $('voice-notice');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(voiceNoticeTimer);
  voiceNoticeTimer = setTimeout(() => { el.hidden = true; }, VOICE_NOTICE_MS);
}

// Starts a recording from the talk key or a button, for a portal jump or for
// dictation.
function voiceStart(source, target) {
  // A cue still playing would be recorded along with the operator.
  voiceCancelSpeech();
  if (voiceUi.phase === 'transcribing') {
    voiceUi.note = 'Still transcribing the last recording. Wait for it, or press Escape to cancel it.';
    voicePaint();
    return;
  }
  if (voiceUi.phase !== 'idle') return; // a second press while listening is not a second recording
  // Windows' microphone switch is read by main only on a state push. A warm
  // makes main read it again, so after the operator fixes the setting the next
  // push lets the next press through instead of refusing on a stale answer.
  const v = state && state.voice;
  if (v && v.enabled && (v.micAccess === 'denied' || v.micAccess === 'restricted')) window.cockpit.voiceWarm();
  const refusal = voiceRefusal(target);
  if (refusal) {
    voiceRefuse(target, refusal);
    return;
  }
  const gen = ++voiceUi.gen;
  Object.assign(voiceUi, {
    phase: 'listening', target, source, bound: voiceBinding(), live: false, stopping: false, capped: false,
    startedAt: Date.now(), device: '', heardAt: 0, loudReadings: 0, note: '', fill: null, time: null,
  });
  // The palette hides the portal and keeps the catalog in view, which is the
  // vocabulary being listened for. One already open keeps what was typed in it.
  if (target === 'jump') {
    // Reopened when it is up as the profile switch: the rows and what Enter does are
    // profiles there, and a portal name spoken into it would match nothing.
    if ($('palette-backdrop').hidden || paletteMode !== 'portals') openPalette();
    else $('palette-input').focus();
  }
  // Armed before the microphone is even granted, so a lost key release or a
  // slow device still ends the recording. A microphone that has not opened by
  // then never will in any useful time (a hung driver, a headset switching
  // profile), and waiting on it would hold Send until Escape.
  const cap = () => {
    if (voiceUi.gen !== gen) return;
    if (!voiceUi.live) voiceFinish(['The microphone did not open within 15 s. Check the device, then try again.'], true);
    else voiceStop(true);
  };
  voiceUi.capTimer = setTimeout(cap, VOICE_CAP_MS);
  voiceUi.ticker = setInterval(() => voiceTick(gen), 250);
  // The engine can take a few seconds to start, so it starts while the
  // operator is still speaking.
  window.cockpit.voiceWarm();
  const capture = new VoiceCapture({
    maxMs: VOICE_CAP_MS,
    onLevel: (level) => voiceLevel(gen, level),
    onCap: cap,
  });
  voiceUi.capture = capture;
  voicePaint();
  voiceButtons();
  voiceUi.started = capture.start().then(
    (info) => {
      if (voiceUi.gen !== gen) return;
      // 'Listening' only now. Shown earlier, the first syllable would be lost
      // while the microphone was still opening.
      voiceUi.live = true;
      voiceUi.startedAt = Date.now();
      voiceUi.device = (info && info.deviceLabel) || '';
      voicePaint();
    },
    (err) => {
      if (voiceUi.gen === gen) voiceFinish([voiceOpenError(err)], true);
    }
  );
}

// Ends the recording and acts on what was said. fromCap skips the release
// tail, since the recorder has already stopped.
async function voiceStop(fromCap) {
  if (voiceUi.phase !== 'listening' || voiceUi.stopping) return;
  voiceUi.stopping = true;
  const gen = voiceUi.gen;
  let giveUp = null;
  let giveUpTimer = null;
  try {
    await voiceUi.started;
    if (voiceUi.gen !== gen) return;
    if (fromCap) {
      voiceUi.capped = true;
    } else if (voiceUi.source === 'key') {
      await new Promise((resolve) => setTimeout(resolve, VOICE_TAIL_MS));
      if (voiceUi.gen !== gen) return;
    }
    clearTimeout(voiceUi.capTimer);
    voiceUi.capTimer = null;
    voiceUi.phase = 'transcribing';
    voiceUi.startedAt = Date.now();
    if (voiceUi.capped) voiceUi.note = 'Recording stopped at the 15 s limit.';
    voicePaint();
    voiceButtons();
    // One budget from the release on, covering the decode and the request, so
    // nothing after the release can leave 'Transcribing' up with Send held.
    giveUp = new Promise((resolve) => { giveUpTimer = setTimeout(() => resolve(VOICE_TIMED_OUT), VOICE_GIVE_UP_MS); });

    let rec;
    try {
      rec = await Promise.race([voiceUi.capture.stop(), giveUp]);
    } catch (err) {
      if (voiceUi.gen === gen) voiceFinish([voiceStopError(err)], true);
      return;
    }
    if (voiceUi.gen !== gen) return;
    if (rec === VOICE_TIMED_OUT) {
      voiceFinish([VOICE_GAVE_UP], true);
      return;
    }
    if (!(rec.durationMs >= VOICE_MIN_MS)) {
      voiceFinish([voiceUi.source === 'key' ? 'Too short. Hold Ctrl+Shift+Space for the whole phrase.' : 'Too short. Speak, then stop.'], true);
      return;
    }
    if (!(rec.peakRms >= VOICE_SILENCE_GATE) || voiceUi.loudReadings < VOICE_MIN_LOUD_READINGS) {
      voiceFinish(['No speech heard from ' + (rec.deviceLabel || voiceUi.device || 'the microphone') + '. Check that it is not muted, then try again.'], true);
      return;
    }
    if (!voiceBindingHolds(voiceUi.bound)) {
      voiceFinish([VOICE_MOVED], true);
      return;
    }

    const samples = rec.pcm16.length > VOICE_MAX_SAMPLES ? rec.pcm16.slice(0, VOICE_MAX_SAMPLES) : rec.pcm16;
    // Exactly the samples, with nothing either side of them in the buffer.
    const pcm = samples.byteOffset === 0 && samples.buffer.byteLength === samples.byteLength ? samples.buffer : samples.slice().buffer;
    let r;
    try {
      r = await Promise.race([
        window.cockpit.voiceTranscribe({ pcm, sampleRate: 16000, profileId: voiceUi.bound.profileId }),
        giveUp,
      ]);
    } catch {
      r = { ok: false, error: 'the request to the voice engine failed' };
    }
    if (voiceUi.gen !== gen) return;
    if (r === VOICE_TIMED_OUT) {
      voiceFinish([VOICE_GAVE_UP], true);
      return;
    }
    if (!r || r.ok !== true) {
      voiceFinish([voiceSentence('Could not transcribe: ' + ((r && r.error) || 'the voice engine did not answer'))], true);
      return;
    }
    // Checked again after the request, which takes a second or more: time
    // enough to switch profile, engine or conversation.
    if (!voiceBindingHolds(voiceUi.bound)) {
      voiceFinish([VOICE_MOVED], true);
      return;
    }
    const text = cleanTranscript(r.text);
    if (voiceUi.target === 'dictation') voiceDictate(text);
    else voiceJump(r.text, text);
  } catch {
    // Reported without the fault's own text, which could quote what was heard.
    if (voiceUi.gen === gen) voiceFinish(['Voice stopped because of a fault in Microsoft Dev Console. Try again.'], true);
  } finally {
    clearTimeout(giveUpTimer);
  }
}

// Puts dictated words into the message box at the cursor, and sends nothing:
// the operator reads the box and presses Enter, the one step that catches a
// mishearing.
function voiceDictate(text) {
  if (!text) {
    voiceFinish(['No words were recognized, so nothing was added. Try again, closer to the microphone.'], true);
    return;
  }
  const bound = voiceUi.bound;
  const input = $('asst-input');
  // At the cursor and never over the draft: writing the whole value would
  // wipe a half-typed message.
  const put = insertAtCaret(input.value, input.selectionStart, input.selectionEnd, text);
  input.value = put.value;
  composerDictated = true;
  input.focus();
  input.setSelectionRange(put.caret, put.caret);
  const lines = ['Inserted from voice. Read it, then press Enter. Nothing is sent until you do.'];
  // Words naming another cloud or profile stay in the box, since nothing has
  // gone anywhere, but they are worth a second look before sending.
  const outside = scopeMentions(text, { clouds: state.clouds, cloud: bound.cloud, profiles: state.ticketProfiles, profileId: bound.profileId, catalog: state.catalog });
  const names = [...new Set(outside.map((m) => m.name))];
  if (names.length) lines.push('Check before sending: it names ' + names.join(' and ') + ', and this box is for ' + $('asst-scope').textContent + '.');
  voiceFinish(lines, names.length > 0);
}

// Acts on a portal request. Only an exact name opens anything; everything
// else waits in the palette for Enter or a click, the palette's own path.
function voiceJump(raw, text) {
  if (!text) {
    voiceFinish(['No words were recognized. Say a portal name, or type one.'], true);
    return;
  }
  const bound = voiceUi.bound;
  const heard = 'Heard: ' + text;
  const res = resolvePortal(raw, state.catalog, { clouds: state.clouds, cloud: bound.cloud, profiles: state.ticketProfiles, profileId: bound.profileId });
  if (res.kind === 'open') {
    voiceLastHeard = { text, profileId: bound.profileId, cloud: bound.cloud };
    voiceRelease();
    voiceUi.gen++;
    // The call a click on that palette row makes: an id from this cloud's
    // catalog, which main resolves again and which reuses an open tab.
    window.cockpit.openPortal(res.portal.id);
    closePalette();
    voiceButtons();
    return;
  }
  if (res.kind === 'refuse') {
    voiceFinish([heard, res.reason + '. Switch to ' + res.name + ' yourself, then try again.'], true);
    return;
  }
  const query = res.kind === 'choose' ? res.query : '';
  const input = $('palette-input');
  input.value = query;
  renderPalette(query);
  input.focus();
  const rows = $('palette-list').children.length;
  voiceFinish([heard, res.kind === 'none'
    ? 'That did not name a portal. Say or type one, or press Escape.'
    : rows
      ? 'No portal is named exactly that. Pick one below and press Enter, or press Escape.'
      : 'No portal matches that. Type a name, or press Escape.'], true);
}

// Ends the recording, whatever it had reached, and leaves lines where it was
// reporting. warn marks lines that need the operator's attention.
function voiceFinish(lines, warn) {
  const target = voiceUi.target;
  voiceUi.gen++;
  voiceRelease();
  voiceShow(target, lines, warn);
  voiceButtons();
}

// Cancels a recording or a transcription in progress and throws the audio
// away. Returns false when there was nothing to cancel.
function voiceCancel(message) {
  if (voiceUi.phase === 'idle') return false;
  voiceFinish(message ? [message] : [], false);
  return true;
}

// Lets go of everything a recording holds. The capture stops its tracks and
// closes its audio context on every path, including this one.
function voiceRelease() {
  clearTimeout(voiceUi.capTimer);
  clearInterval(voiceUi.ticker);
  const capture = voiceUi.capture;
  Object.assign(voiceUi, { phase: 'idle', capture: null, capTimer: null, ticker: null, live: false, stopping: false, note: '', fill: null, time: null });
  if (capture) {
    try { capture.cancel(); } catch { /* already released */ }
  }
}

// A portal jump reports in the palette; dictation in the line above Send,
// which nothing else writes to.
function voiceSurface(target) {
  return $(target === 'jump' ? 'palette-voice' : 'asst-voice');
}

// Redrawing a surface removes whatever is in it, the palette's Stop button
// included. Focus on a removed button falls to the page body, where the
// palette's arrows, Enter and typing do nothing, so it goes back to the palette
// input first.
function voiceKeepFocus(el) {
  if (el.id === 'palette-voice' && el.contains(document.activeElement) && !$('palette-backdrop').hidden) $('palette-input').focus();
}

// Replaces what a surface says. No lines hides it.
function voiceShow(target, lines, warn) {
  const el = voiceSurface(target);
  if (!el) return;
  voiceKeepFocus(el);
  el.textContent = '';
  for (const line of lines) {
    const span = document.createElement('span');
    span.className = 'v-line';
    span.textContent = line;
    el.appendChild(span);
  }
  el.classList.toggle('v-warn', !!warn);
  el.hidden = !lines.length;
}

// Draws the recording in progress: what it listens for and whose it is, the
// device, a live level and how long it has run. The scope is on screen because
// it is what the words will be bound to.
function voicePaint() {
  if (voiceUi.phase === 'idle') return;
  const el = voiceSurface(voiceUi.target);
  if (!el) return;
  voiceKeepFocus(el);
  el.textContent = '';
  el.classList.remove('v-warn');
  el.hidden = false;
  const add = (cls, text) => {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    el.appendChild(span);
    return span;
  };
  voiceUi.fill = null;
  voiceUi.time = null;
  if (voiceUi.phase === 'transcribing') {
    add('v-line', 'Transcribing on this PC...');
    voiceUi.time = add('v-time', '');
  } else if (!voiceUi.live) {
    add('v-line', 'Opening the microphone...');
  } else {
    add('v-line', (voiceUi.target === 'jump' ? 'Listening for a portal name - ' : 'Listening for dictation - ') + voiceScope());
    add('v-dev', 'Microphone: ' + (voiceUi.device || 'no name reported'));
    const bar = add('v-level', '');
    bar.setAttribute('aria-hidden', 'true');
    voiceUi.fill = document.createElement('span');
    voiceUi.fill.className = 'v-level-fill';
    bar.appendChild(voiceUi.fill);
    voiceUi.time = add('v-time', '');
    if (voiceUi.target === 'jump' && voiceUi.source === 'button') {
      // The palette covers the Mic button, so the second click lives here.
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'btn-ghost v-stop';
      stop.textContent = 'Stop';
      stop.addEventListener('click', () => voiceStop());
      el.appendChild(stop);
    }
  }
  // The counters change every quarter second; announcing each would drown out
  // the lines that matter.
  if (voiceUi.time) voiceUi.time.setAttribute('aria-hidden', 'true');
  if (voiceUi.note) add('v-line v-note', voiceUi.note);
  voiceTick(voiceUi.gen);
}

function voiceScope() {
  if (voiceUi.target === 'dictation') return $('asst-scope').textContent;
  const bound = voiceUi.bound;
  const cloud = state.clouds.find((c) => c.id === bound.cloud);
  return (cloud ? cloud.name : bound.cloud) + ' / ' + state.profile.name;
}

function voiceTick(gen) {
  if (voiceUi.gen !== gen || !voiceUi.time) return;
  const secs = Math.floor((Date.now() - voiceUi.startedAt) / 1000);
  const text = voiceUi.phase === 'transcribing' ? secs + ' s' : secs + ' s of ' + VOICE_CAP_MS / 1000 + ' s';
  if (voiceUi.time.textContent !== text) voiceUi.time.textContent = text;
}

function voiceLevel(gen, level) {
  if (voiceUi.gen !== gen || voiceUi.phase !== 'listening') return;
  const loud = level >= VOICE_SILENCE_GATE;
  if (voiceUi.fill) {
    // Decibels from -60 dBFS to full scale, which is how loudness is heard; a
    // linear bar sits near empty for ordinary speech.
    const db = level > 0 ? 20 * Math.log10(level) : -60;
    voiceUi.fill.style.width = Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100))) + '%';
    voiceUi.fill.classList.toggle('heard', loud);
  }
  if (loud) {
    voiceUi.heardAt = Date.now();
    voiceUi.loudReadings++;
  }
  else if (voiceUi.source === 'button' && voiceUi.heardAt && Date.now() - voiceUi.heardAt >= VOICE_QUIET_STOP_MS) voiceStop();
}

function voiceButtons() {
  const dictating = voiceUi.target === 'dictation' && voiceUi.phase !== 'idle';
  const mic = $('asst-mic');
  // An icon button: a microphone, and a stop square while listening. The words
  // are kept in the label and tooltip, because "Stop" alone beside the run's own
  // Stop button would not say which one ends the recording.
  const listening = dictating && voiceUi.phase === 'listening';
  // While the recording is being turned into text the button is disabled, and an
  // idle-looking microphone there would read as broken, so it says so.
  const transcribing = dictating && voiceUi.phase === 'transcribing';
  const label = listening ? 'Stop dictating' : transcribing ? 'Transcribing' : 'Dictate';
  mic.textContent = listening ? '\u25A0' : transcribing ? '\u2026' : '\u{1F3A4}';
  mic.setAttribute('aria-label', label);
  mic.title = listening
    ? 'Stop dictating. Nothing is sent until you press Send.'
    : transcribing
      ? 'Transcribing what you said...'
      : 'Dictate into this box. Nothing is sent until you press Send.';
  mic.disabled = dictating && voiceUi.phase === 'transcribing';
  mic.classList.toggle('listening', dictating && voiceUi.phase === 'listening');
  const nav = $('voice-nav');
  const portals = !!(state && state.catalog && state.catalog.length);
  const heard = voiceLastHeard && state && state.profile && voiceLastHeard.profileId === state.profile.id && voiceLastHeard.cloud === state.activeCloud;
  nav.disabled = !portals;
  nav.title = !portals
    ? 'No portals to open here. To dictate a message, use the microphone button in the assistant panel.'
    : heard
      ? 'Last heard: "' + voiceLastHeard.text + '". Hold Ctrl+Shift+Space to say a portal name.'
      : 'Say a portal name (hold Ctrl+Shift+Space)';
  nav.classList.toggle('listening', voiceUi.target === 'jump' && voiceUi.phase !== 'idle');
}

// Runs on every render: the Mic and dictation (microphone) buttons, the settings row, and a
// recording that no longer belongs on screen.
function voiceRenderControls() {
  const v = (state && state.voice) || null;
  const on = !!(v && v.enabled);
  if (voiceUi.phase !== 'idle') {
    if (!on) voiceCancel('Voice input was turned off. Nothing was kept.');
    else if (!voiceBindingHolds(voiceUi.bound)) voiceCancel(VOICE_MOVED);
  }
  $('voice-nav').hidden = !on || POPOUT;
  $('asst-mic').hidden = !on;
  if (v && (v.state === 'ready' || v.state === 'starting' || !v.enabled)) voiceToggle.error = '';
  $('asst-voice-on').checked = voiceToggle.pending ? voiceToggle.want : on;
  // Written only when it changes: the line is a live region, and renders come
  // many times a second, so rewriting the same words had some screen readers
  // announce them again and again.
  const stateText = voiceStateText(v);
  if ($('asst-voice-state').textContent !== stateText) $('asst-voice-state').textContent = stateText;
  voiceButtons();
  voiceRenderCues();
}

function voiceStateText(v) {
  if (voiceToggle.pending) return voiceToggle.want ? 'Starting the voice engine...' : 'Turning voice input off...';
  if (v && v.enabled && v.state === 'failed') return 'Voice engine unavailable: ' + (v.error || 'it did not start') + '. ' + VOICE_RETRY;
  if (voiceToggle.error) return 'Voice engine unavailable: ' + voiceToggle.error;
  if (!v || !v.enabled) return '';
  if (v.state === 'starting') return 'Starting the voice engine...';
  if (v.micAccess === 'denied') return 'Windows is blocking microphone access for desktop apps. Turn it on in Settings > Privacy & security > Microphone.';
  if (v.micAccess === 'restricted') return 'Microphone access is restricted on this PC.';
  return 'Hold Ctrl+Shift+Space to speak.';
}

// The Voice input checkbox. Turning voice on starts the engine and transcribes
// nothing; state.voice then says whether it is ready.
async function voiceToggleInput(on) {
  const seq = ++voiceToggle.seq;
  Object.assign(voiceToggle, { pending: true, want: on, error: '' });
  // Off means off now, not when main answers.
  if (!on) voiceCancel('Voice input was turned off. Nothing was kept.');
  voiceRenderControls();
  let r;
  try {
    r = await window.cockpit.voiceSetEnabled(on);
  } catch {
    r = { ok: false, error: 'the request did not reach the voice engine' };
  }
  if (seq !== voiceToggle.seq) return;
  voiceToggle.pending = false;
  voiceToggle.error = r && r.ok === true ? '' : (r && r.error) || 'it did not answer';
  voiceRenderControls();
}

// Send waits while dictation is still on its way: the words would land in the
// box after this message had gone. Returns true when it held Send back.
function voiceBlocksSend() {
  if (voiceUi.target !== 'dictation' || voiceUi.phase === 'idle') return false;
  voiceUi.note = 'Wait for the transcript before sending, or press Escape to cancel it.';
  voicePaint();
  return true;
}

// The draft has gone, so the line asking the operator to read it goes too.
function voiceDraftSent() {
  voiceShow('dictation', [], false);
}

// The line above Send describes the draft in the box, and names the tenant it
// is for. When the box switches to another conversation, or is emptied, that is
// no longer true, so the line goes. A dictation still recording belongs to the
// conversation left behind and is discarded now, saying so; that line names no
// tenant and stays.
function voiceComposerChanged(switched) {
  if (voiceUi.phase !== 'idle' && voiceUi.target === 'dictation') {
    if (switched) voiceCancel(VOICE_MOVED);
    return;
  }
  if ($('asst-voice').textContent === VOICE_MOVED) return;
  voiceShow('dictation', [], false);
}

// The palette closed, so a portal jump still in progress goes with it: the
// operator has left the place it reports to.
function voicePaletteClosed() {
  if (voiceUi.target === 'jump') voiceCancel('');
  voiceShow('jump', [], false);
}

function voiceEscape() {
  voiceCancel(voiceUi.target === 'jump' ? '' : 'Cancelled. Nothing was added to the box.');
}

// Plain words for the ways the microphone fails to open. The browser's own
// message is written for developers.
function voiceOpenError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The microphone was not allowed. Check that voice input is on and that Windows lets desktop apps use the microphone.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found. Connect one, then try again.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The microphone could not be read. Another app may be holding it; close that app, then try again.';
  return 'The microphone could not be opened. Try again.';
}

function voiceStopError(err) {
  const message = err && err.message;
  if (message === 'Nothing was recorded.') return 'Nothing was recorded. Try again.';
  if (message === 'The recording was cancelled.') return 'Recording cancelled. Nothing was kept.';
  return 'Could not decode the recording. Try again.';
}

// Ends a message with a full stop unless it already has one.
function voiceSentence(s) {
  const last = s.charCodeAt(s.length - 1);
  return last === 46 || last === 33 || last === 63 ? s : s + '.';
}

function voiceLocalVoice() {
  const synth = window.speechSynthesis;
  if (!synth) return null;
  const voices = synth.getVoices() || [];
  for (const name of VOICE_CUE_VOICES) {
    const found = voices.find((v) => v && v.name === name && v.localService === true);
    if (found) return found;
  }
  return null;
}

function voiceRenderCues() {
  $('asst-cues-on').checked = voiceCues;
  $('asst-cues-state').textContent = voiceCues && !voiceLocalVoice() ? 'no local voice' : '';
}

function voiceCancelSpeech() {
  const synth = window.speechSynthesis;
  if (synth) synth.cancel();
}

// Says one of three fixed cues about the conversation on screen. Never the
// reply, an approval's summary, an error's text, or a tenant, profile or cloud
// name: the room and any call hear it, and nobody can look away from sound.
function voiceCue(ev, pid, engine) {
  if (!voiceCues || !ev || !state || !state.profile) return;
  // Both windows receive every assistant event. Only the one that has the
  // assistant speaks, so a cue is heard once.
  if (POPOUT !== !!state.assistantPoppedOut) return;
  const shownValue = $('asst-engine').value;
  const shownEngine = engineOr(shownValue);
  if (pid !== state.profile.id || engine !== shownEngine) return;
  const kind = ev.type;
  let phrase = '';
  if (kind === 'approval') phrase = VOICE_CUE_APPROVAL;
  // A compaction is housekeeping, not a finished turn, and a turn that ended
  // in an error is not announced as finished.
  else if (kind === 'done' && !ev.compacted) phrase = ev.isError ? VOICE_CUE_ERROR : VOICE_CUE_FINISHED;
  // Not for a message put back in the queue, and not for the operator's own Stop.
  else if (kind === 'error' && !ev.busy && ev.message !== 'Stopped.') phrase = VOICE_CUE_ERROR;
  if (!phrase) return;
  // The microphone would record it, here or in the main window.
  if (voiceUi.phase === 'listening') return;
  if (Date.now() < voiceCueHeldUntil) return;
  const synth = window.speechSynthesis;
  const voice = voiceLocalVoice();
  if (!synth || !voice || typeof window.SpeechSynthesisUtterance !== 'function') {
    voiceRenderCues();
    return;
  }
  const utterance = new window.SpeechSynthesisUtterance(phrase);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  synth.speak(utterance);
}

// main holds the talk key in the main window: it sees the keys from this page
// and from every portal, ignores auto-repeat, and sends down, up and cancel
// here. No page key listener is added for it in this window, or one press
// would start two recordings.
if (!POPOUT) {
  window.cockpit.onVoicePtt((phase) => {
    if (phase === 'down') voiceStart('key', voiceKeyTarget());
    else if (phase === 'up') { if (voiceUi.source === 'key') voiceStop(); }
    else if (phase === 'cancel') voiceCancel('Recording cancelled. Nothing was kept.');
  });
}

// The popout has no main-process key hook, so it listens for the key itself.
if (POPOUT) {
  // K-CUE: main's word that the main window's talk key is held. A cue already
  // being said is cut off, since the recording has just begun.
  window.cockpit.onVoiceCueHold((on) => {
    if (on === true) {
      voiceCueHeldUntil = Date.now() + VOICE_CUE_HOLD_MS;
      voiceCancelSpeech();
    } else {
      voiceCueHeldUntil = 0;
    }
  });
  const isTalkKey = (e) => e.code === 'Space' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
  document.addEventListener('keydown', (e) => {
    // With voice off the key is not claimed at all: it reaches the box, or
    // whatever else has focus, untouched.
    const talk = isTalkKey(e) && !!(state && state.voice && state.voice.enabled);
    if (!talk) {
      // Space repeats after Ctrl came up first belong to the talk key still.
      if (voiceSpaceHeld && e.code === 'Space') e.preventDefault();
      return;
    }
    e.preventDefault(); // or a space lands in the box
    voiceSpaceHeld = true;
    if (e.repeat || voiceKeyHeld) return;
    voiceKeyHeld = true;
    voiceStart('key', 'dictation');
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space') voiceSpaceHeld = false;
    if (!voiceKeyHeld) return;
    if (e.code === 'Space' || e.key === 'Control' || e.key === 'Shift') {
      voiceKeyHeld = false;
      if (voiceUi.source === 'key') voiceStop();
    }
  });
}

// Leaving the window ends a recording and discards it. In the main window a
// held key is main's to cancel, so only a button recording ends here.
window.addEventListener('blur', () => {
  voiceKeyHeld = false;
  voiceSpaceHeld = false;
  if (voiceUi.phase === 'listening' && (POPOUT || voiceUi.source === 'button')) voiceCancel('Recording cancelled: the window lost focus. Nothing was kept.');
});

$('voice-nav').addEventListener('click', () => {
  if (voiceUi.phase === 'listening' && voiceUi.target === 'jump') voiceStop();
  else voiceStart('button', 'jump');
});
$('asst-mic').addEventListener('click', () => {
  if (voiceUi.phase === 'listening' && voiceUi.target === 'dictation') voiceStop();
  else voiceStart('button', 'dictation');
});
$('asst-voice-on').addEventListener('change', (e) => voiceToggleInput(!!e.target.checked));
$('asst-cues-on').addEventListener('change', (e) => {
  voiceCues = !!e.target.checked;
  voiceRenderCues();
});
// Installed voices arrive after the page loads, so 'no local voice' is checked
// again when they do.
if (window.speechSynthesis && typeof window.speechSynthesis.addEventListener === 'function') {
  window.speechSynthesis.addEventListener('voiceschanged', voiceRenderCues);
}
voiceRenderCues();
// ---- voice (end)
