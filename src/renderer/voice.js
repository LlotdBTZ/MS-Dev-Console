// Push-to-talk helpers for the renderer: turning what Whisper heard into a
// portal jump or dictated text, and recording the microphone.
//
// Voice may do exactly two things: open a portal from the active cloud's
// catalog, or put text into the assistant box for the operator to read and
// send. Nothing in this file reaches the preload bridge. It only decides and
// records; voice-controls.js acts on the result, and every
// action it may take is one a click on the palette or a keystroke in the box
// could already take.
//
// Loaded as a plain script (globals) by the renderer, and require()-able by
// the node test suite, like markdown.js. The recorder at the bottom touches
// browser APIs only inside its methods, so loading this under node is safe.
'use strict';

// ------------------------------------------------------------ text helpers

function voiceIsSpaceCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 11 || c === 12 || c === 13 || c === 160;
}

// Whisper returns ' Take me to Intune.' with a leading space, a capital and a
// full stop. Matching that raw finds nothing, which looks exactly like a
// mishearing, so every comparison goes through this first: lowercase, '&' read
// as 'and', anything that is not a-z or 0-9 becomes a space, spaces collapsed.
function normalizeSpoken(s) {
  const lower = String(s == null ? '' : s).toLowerCase().split('&').join(' and ');
  let out = '';
  for (let i = 0; i < lower.length; i++) {
    const c = lower.charCodeAt(i);
    out += (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ? lower[i] : ' ';
  }
  return out.split(' ').filter(Boolean).join(' ');
}

// The same text with every space removed, so 'In tune', 'Intune' and
// 'in-tune' all compare equal. Spoken names come back split in odd places.
function voiceCompact(s) {
  return normalizeSpoken(s).split(' ').join('');
}

// Drops every open...close span. An opener with no closer is kept as text.
function voiceDropSpans(s, open, close) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === open) {
      const j = s.indexOf(close, i + 1);
      if (j > i) {
        out += ' ';
        i = j + 1;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

// Whisper marks what it did not hear as words: [BLANK_AUDIO], (music),
// *laughs*. None of that is something the operator said, and a draft or a
// palette query made of it is noise, so the spans go and a result with no
// letter or digit left is empty.
function cleanTranscript(s) {
  let t = String(s == null ? '' : s);
  t = voiceDropSpans(t, '[', ']');
  t = voiceDropSpans(t, '(', ')');
  t = voiceDropSpans(t, '*', '*');
  let out = '';
  let gap = false;
  let word = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (voiceIsSpaceCode(c)) {
      gap = out.length > 0;
      continue;
    }
    if (gap) out += ' ';
    gap = false;
    out += t[i];
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57)) word = true;
  }
  return word ? out : '';
}

// Words people put around a portal name. Longer phrases come first so
// 'open up' is taken whole rather than leaving 'up' behind.
const VOICE_LEADS = ['take me to', 'navigate to', 'go to', 'jump to', 'switch to', 'bring up', 'open up', 'show me', 'please', 'open', 'launch'];
const VOICE_ARTICLES = ['the', 'my', 'an', 'a'];
const VOICE_TRAILERS = ['please', 'page', 'site', 'tab', 'now'];

// Strips the carrier words until nothing more comes off: ' Open the Intune
// admin center, please.' leaves 'intune admin center'. A lone letter after
// 'a' is kept, because 'a v d' is AVD spelled out, not an article.
function stripCarrier(q) {
  let s = normalizeSpoken(q);
  for (;;) {
    const before = s;
    for (const w of VOICE_LEADS) {
      if (s === w || s.startsWith(w + ' ')) {
        s = s.slice(w.length).trim();
        break;
      }
    }
    for (const w of VOICE_ARTICLES) {
      if (s === w) {
        s = '';
        break;
      }
      if (s.startsWith(w + ' ')) {
        const rest = s.slice(w.length + 1);
        if (w === 'a' && rest.split(' ')[0].length === 1) break;
        s = rest;
        break;
      }
    }
    for (const w of VOICE_TRAILERS) {
      if (s === w || s.endsWith(' ' + w)) {
        s = s.slice(0, s.length - w.length).trim();
        break;
      }
    }
    if (s === before) return s;
  }
}

// The palette filter. Every word of the query must appear somewhere in the
// entry's name, short label, category or id (dashes read as spaces), so
// 'intune admin' finds the admin center and 'endpoint devices' finds its
// category. An empty query shows everything, as the palette always has.
function paletteMatch(p, q) {
  const words = normalizeSpoken(q).split(' ').filter(Boolean);
  if (!words.length) return true;
  if (!p) return false;
  const hay = [p.name, p.short, p.category, String(p.id || '').split('-').join(' ')].map(normalizeSpoken).join(' ');
  return words.every((w) => hay.includes(w));
}

// True when the phrase appears in the word list as whole words, spacing
// ignored: 'gcc high' is found in 'open g c c high intune' as well as in
// 'open gcchigh intune', but never inside a longer word.
function voicePhraseIn(words, phrase) {
  const key = voiceCompact(phrase);
  if (!key) return false;
  for (let i = 0; i < words.length; i++) {
    let run = '';
    for (let j = i; j < words.length; j++) {
      run += words[j];
      if (run === key) return true;
      if (run.length >= key.length || !key.startsWith(run)) break;
    }
  }
  return false;
}

// Names in the spoken words that point outside the binding made when the key
// went down: another cloud, or another saved profile. Voice never switches
// either, so a jump that names one is refused and dictation that names one
// shows a warning.
//
// ctx: { clouds: [{ id, name }], cloud, profiles: [{ id, name }], profileId,
// catalog }. profiles is state.ticketProfiles, every tenant profile in every
// cloud. A profile name only counts at 4 or more letters and digits and when
// it is not 'default', or ordinary speech would trip it constantly. A name
// that is also the bound profile's own name, or part of the portal vocabulary
// (a profile called 'Azure' or 'Admin'), cannot be told apart from what the
// operator meant here, so it is not used to refuse.
function scopeMentions(q, ctx) {
  const c = ctx || {};
  const words = normalizeSpoken(q).split(' ').filter(Boolean);
  const found = [];
  if (!words.length) return found;

  for (const cloud of Array.isArray(c.clouds) ? c.clouds : []) {
    if (!cloud || cloud.id === c.cloud || !cloud.name) continue;
    if (voicePhraseIn(words, cloud.name)) found.push({ kind: 'cloud', id: cloud.id, name: cloud.name });
  }

  const profiles = Array.isArray(c.profiles) ? c.profiles : [];
  const own = profiles.find((p) => p && p.id === c.profileId);
  const ownKey = own ? voiceCompact(own.name) : '';
  const vocab = [];
  for (const p of Array.isArray(c.catalog) ? c.catalog : []) {
    if (!p) continue;
    for (const v of [p.name, p.short, String(p.id || '').split('-').join(' ')]) {
      const w = normalizeSpoken(v).split(' ').filter(Boolean);
      if (w.length) vocab.push(w);
    }
  }
  for (const p of profiles) {
    if (!p || p.id === c.profileId) continue;
    const key = voiceCompact(p.name);
    if (key.length < 4 || key === 'default' || key === ownKey) continue;
    if (vocab.some((w) => voicePhraseIn(w, p.name))) continue;
    if (voicePhraseIn(words, p.name)) found.push({ kind: 'profile', id: p.id, name: p.name });
  }
  return found;
}

// What a spoken portal request resolves to:
//   { kind: 'open', portal }        exactly one entry's id, short label or name
//                                   equals the words, spaces removed
//   { kind: 'choose', query }       anything else with words in it: the
//                                   palette opens filtered and waits
//   { kind: 'refuse', reason, name } the words name another cloud or profile
//   { kind: 'none' }                nothing was said
// A category word never opens anything: 'security' is not an entry, so it
// lands in the palette. Exact equality is the whole safety of auto-open,
// because the palette filter finds two rows for 'intune' in both clouds.
function resolvePortal(transcript, catalog, ctx) {
  const spoken = normalizeSpoken(cleanTranscript(transcript));
  if (!spoken) return { kind: 'none' };
  const list = Array.isArray(catalog) ? catalog : [];

  const mentions = scopeMentions(spoken, { ...(ctx || {}), catalog: list });
  const cloud = mentions.find((m) => m.kind === 'cloud');
  if (cloud) return { kind: 'refuse', reason: 'Voice does not switch clouds', name: cloud.name };
  const profile = mentions.find((m) => m.kind === 'profile');
  if (profile) return { kind: 'refuse', reason: 'Voice does not switch profiles', name: profile.name };

  const query = stripCarrier(spoken);
  if (!query) return { kind: 'none' };
  const key = query.split(' ').join('');
  const hits = list.filter((p) => p && [String(p.id || '').split('-').join(' '), p.short, p.name].some((v) => v && voiceCompact(v) === key));
  if (hits.length === 1) return { kind: 'open', portal: hits[0] };
  return { kind: 'choose', query };
}

// A dictated draft sent while Auto-run is selected runs in Approve mode: the
// operator reading the box is the only check on a mishearing, and Auto-run
// would let a misheard instruction change the tenant with no card. Any truthy
// flag downgrades, because a malformed flag should cost a card, not skip one.
function modeForSend(mode, dictated) {
  return dictated && mode === 'auto' ? 'approve' : mode;
}

// Inserts dictated text at the cursor without replacing anything: a selection
// is kept and the text goes after it, because writing the whole value (as the
// playbook picker does) would wipe a half-typed message. A space is added on
// either side where the neighbouring text needs one. Returns the new value and
// where the cursor belongs.
function insertAtCaret(value, start, end, text) {
  const v = String(value == null ? '' : value);
  const t = voiceTrimEdges(text);
  const pick = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(v.length, Math.floor(n))) : null);
  const s = pick(start);
  const e = pick(end);
  const at = s === null && e === null ? v.length : Math.max(s === null ? 0 : s, e === null ? 0 : e);
  if (!t) return { value: v, caret: at };
  const before = v.slice(0, at);
  const after = v.slice(at);
  const lead = before && !voiceIsSpaceCode(before.charCodeAt(before.length - 1)) ? ' ' : '';
  const trail = after && !voiceIsSpaceCode(after.charCodeAt(0)) ? ' ' : '';
  const head = before + lead + t;
  return { value: head + trail + after, caret: head.length };
}

// Trims the edges of inserted text; the middle is the operator's words.
function voiceTrimEdges(text) {
  const t = String(text == null ? '' : text);
  let a = 0;
  let b = t.length;
  while (a < b && voiceIsSpaceCode(t.charCodeAt(a))) a++;
  while (b > a && voiceIsSpaceCode(t.charCodeAt(b - 1))) b--;
  return t.slice(a, b);
}

// ------------------------------------------------------------ audio helpers

// Channels averaged into one. Each channel is a Float32Array of equal length.
function voiceMixDown(channels) {
  const list = Array.isArray(channels) ? channels.filter(Boolean) : [];
  if (!list.length) return new Float32Array(0);
  const n = Math.min(...list.map((c) => c.length));
  const out = new Float32Array(n);
  for (const ch of list) {
    for (let i = 0; i < n; i++) out[i] += ch[i] / list.length;
  }
  return out;
}

// Float samples in -1..1 to 16-bit PCM, clamped, so a clipped peak cannot
// wrap around into a click at the opposite extreme.
function voicePcm16(samples) {
  const src = samples || new Float32Array(0);
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    let x = src[i];
    if (Number.isNaN(x)) x = 0;
    x = Math.max(-1, Math.min(1, x));
    out[i] = x < 0 ? Math.round(x * 32768) : Math.round(x * 32767);
  }
  return out;
}

// Root mean square of a block, 0 for an empty one. Used for the level bar and
// for the silence gate that keeps a muted microphone from being transcribed.
function voiceRms(samples) {
  const src = samples || [];
  if (!src.length) return 0;
  let sum = 0;
  for (let i = 0; i < src.length; i++) sum += src[i] * src[i];
  return Math.sqrt(sum / src.length);
}

// ------------------------------------------------------------ recorder

// Records one push-to-talk utterance. Browser only.
//
// start() resolves once the recorder is really running, so 'Listening' is
// never shown while the first syllable is still being lost. stop() returns
// { pcm16, durationMs, peakRms, deviceLabel } with pcm16 as 16 kHz mono
// Int16Array samples. cancel() discards everything.
//
// The microphone must never be left open. The cap is armed before
// getUserMedia resolves, so a slow device or a lost key release still closes
// it; when the cap fires the recording is kept and onCap is called so the page
// can go on to transcribe. Every path stops all tracks and closes the audio
// context, whether it ends in stop(), cancel(), the cap or an exception.
class VoiceCapture {
  constructor({ onLevel, onCap, maxMs } = {}) {
    this.onLevel = typeof onLevel === 'function' ? onLevel : null;
    this.onCap = typeof onCap === 'function' ? onCap : null;
    this.maxMs = typeof maxMs === 'number' && maxMs > 0 ? maxMs : 15000;
    this.stream = null;
    this.recorder = null;
    this.ctx = null;
    this.source = null;
    this.analyser = null;
    this.chunks = [];
    this.peakRms = 0;
    this.deviceLabel = '';
    this.stopped = null;
    this.started = false;
    this.capTimer = null;
    this.meterTimer = null;
    this.cancelled = false;
    this.released = false;
  }

  async start() {
    this.capTimer = setTimeout(() => this._cap(), this.maxMs);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.stream = stream;
      if (this.released) throw new Error('The recording was cancelled before the microphone opened.');
      const track = stream.getAudioTracks()[0];
      this.deviceLabel = (track && track.label) || '';

      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      // Push-to-talk starts from an IPC message, not a gesture in this page. A
      // context that starts suspended would feed the meter silence and the
      // silence gate would then refuse every utterance, so ask it to run. Not
      // awaited: under a stricter autoplay policy the promise may never settle.
      if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') this.ctx.resume().catch(() => {});
      this.source = this.ctx.createMediaStreamSource(stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.source.connect(this.analyser);
      const block = new Float32Array(this.analyser.fftSize);
      this.meterTimer = setInterval(() => {
        if (!this.analyser) return;
        this.analyser.getFloatTimeDomainData(block);
        const level = voiceRms(block);
        if (level > this.peakRms) this.peakRms = level;
        if (this.onLevel) {
          try { this.onLevel(level); } catch { /* a meter fault must not end the recording */ }
        }
      }, 50);

      const type = 'audio/webm;codecs=opus';
      const rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(type) ? { mimeType: type } : undefined);
      this.recorder = rec;
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size) this.chunks.push(e.data);
      };
      this.stopped = new Promise((resolve) => {
        rec.onstop = () => resolve();
      });
      await new Promise((resolve, reject) => {
        rec.onstart = () => {
          this.started = true;
          resolve();
        };
        rec.onerror = (e) => reject((e && e.error) || new Error('The recorder failed to start.'));
        this.stopped.then(() => reject(new Error('The recorder stopped before it started.')));
        rec.start(250);
      });
      if (this.released) throw new Error('The recording was cancelled before the microphone opened.');
      return { deviceLabel: this.deviceLabel };
    } catch (e) {
      this._release();
      throw e;
    }
  }

  async stop() {
    try {
      if (this.cancelled) throw new Error('The recording was cancelled.');
      // A recorder that never started never fires stop, so waiting on it would
      // leave the page on 'Transcribing' for good.
      if (!this.recorder || !this.stopped || !this.started) throw new Error('Nothing was recorded.');
      if (this.recorder.state !== 'inactive') this.recorder.stop();
      await this.stopped;
      this._release();
      const blob = new Blob(this.chunks, { type: this.recorder.mimeType || 'audio/webm' });
      const data = await blob.arrayBuffer();
      if (!data.byteLength) throw new Error('Nothing was recorded.');
      // An OfflineAudioContext at 16 kHz resamples while it decodes.
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const audio = await new Offline(1, 1, 16000).decodeAudioData(data);
      const channels = [];
      for (let c = 0; c < audio.numberOfChannels; c++) channels.push(audio.getChannelData(c));
      const pcm16 = voicePcm16(voiceMixDown(channels));
      return { pcm16, durationMs: Math.round(pcm16.length / 16), peakRms: this.peakRms, deviceLabel: this.deviceLabel };
    } finally {
      this.chunks = [];
      this._release();
    }
  }

  cancel() {
    this.cancelled = true;
    this.chunks = [];
    this._release();
  }

  _cap() {
    if (this.released) return;
    this._release();
    if (this.onCap && !this.cancelled) {
      try { this.onCap(); } catch { /* the page's handler failing must not reopen anything */ }
    }
  }

  // Safe to call any number of times, and it releases whatever is held at the
  // moment of the call. That matters when a cancel lands while getUserMedia is
  // still pending: the stream that arrives afterwards must be stopped by the
  // next call, not skipped because an earlier call already ran. Stopping the
  // recorder here still delivers its last chunk and resolves this.stopped, so
  // a capped recording can be collected afterwards.
  _release() {
    this.released = true;
    clearTimeout(this.capTimer);
    this.capTimer = null;
    clearInterval(this.meterTimer);
    this.meterTimer = null;
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } catch { /* already stopping */ }
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch { /* already ended */ }
      }
    }
    const source = this.source;
    this.source = null;
    try {
      if (source) source.disconnect();
    } catch { /* already disconnected */ }
    this.analyser = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeSpoken,
    cleanTranscript,
    stripCarrier,
    paletteMatch,
    scopeMentions,
    resolvePortal,
    modeForSend,
    insertAtCaret,
    voiceMixDown,
    voicePcm16,
    voiceRms,
    VoiceCapture,
  };
}
