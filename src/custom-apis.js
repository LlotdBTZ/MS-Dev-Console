'use strict';
const { diag } = require('./diag-log');

function text(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// WHERE A CONNECTION MAY SEND THE CONVERSATION
//
// HTTPS to any host, or plain HTTP to this computer's own loopback address and
// nowhere else. A local model server such as Ollama listens on
// http://localhost:11434, and traffic to loopback never leaves the machine, so
// there is nothing for TLS to protect. Over plain HTTP to any other host the key
// and every tenant detail in the conversation would cross the network in clear
// text, so that stays refused.
//
// PARSED, NOT PATTERN-MATCHED. A name that merely starts with "localhost" or
// "127.0.0.1" (localhost.example.com, 127.0.0.1.nip.io) resolves wherever its
// owner points it, so only the exact loopback hosts count. Credentials in the
// URL are refused on either scheme: they would be sent with every request and
// written wherever the URL is shown.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
function allowedBaseUrl(value) {
  let url;
  try { url = new URL(String(value == null ? '' : value)); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

// A connection to a server on this computer, over either scheme. Only these
// may carry a start and a stop script (src/local-server.js): starting a
// program is something done to this machine, never to a remote provider.
function isLoopbackUrl(value) {
  let url;
  try { url = new URL(String(value == null ? '' : value)); } catch { return false; }
  return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

// A start or stop script: the full path to a .ps1, .bat, .cmd or .exe on a
// drive, and nothing else. Returns the path, '' for none, or null for a value
// that is not one. Quotes and line breaks are refused outright rather than
// escaped, because the path becomes one argument on a command line.
const SCRIPT_EXT = /\.(ps1|bat|cmd|exe)$/i;
function serverScript(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.length > 500 || /["\r\n\t]/.test(raw)) return null;
  if (!/^[a-zA-Z]:\\/.test(raw) || !SCRIPT_EXT.test(raw)) return null;
  return raw;
}

// ---------------------------------------------------------------------------
// THE CONTEXT WINDOW A CONNECTION ACTUALLY HAS
//
// Flightdeck assumed 128,000 tokens for every OpenAI-compatible connection, and
// the comment beside the constant said the window "cannot be discovered: the
// responses carry usage, never the window". That is false for at least one
// provider in use. Measured live: Inception (https://api.inceptionlabs.ai/v1)
// answers GET /models with context_length 260000 and max_output_length 65536
// for mercury-2.5, so the assumption was under-reporting that connection by
// more than half. DeepSeek (https://api.deepseek.com) returned no usable length
// in the same probe, so discovery is BEST EFFORT and never required: a provider
// that offers nothing must behave exactly as it does today.
//
// Providers spell it differently, so a small set of spellings is accepted and
// the first sane one wins. Anything outside these bounds is not a window - a
// float, a zero, a string, a count of bytes - and is ignored rather than
// believed.
const WINDOW_MIN = 1024;
const WINDOW_MAX = 10000000;
const WINDOW_KEYS = [
  'context_length', 'contextLength',
  'context_window', 'contextWindow',
  'max_context_tokens', 'maxContextTokens',
  'max_input_tokens', 'maxInputTokens',
];
// The probe is a meter, not a gate, so it gets a short deadline: a provider
// that will not answer a model list in eight seconds simply does not get to
// tell us its window this time.
const PROBE_TIMEOUT_MS = 8000;

function saneWindow(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return 0;
  if (n < WINDOW_MIN || n > WINDOW_MAX) return 0;
  return n;
}

// Reads a context length out of ONE model entry. Returns 0 for anything it does
// not recognise, and 0 means "this provider offered nothing".
function readContextLength(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const nests = [entry, entry.meta, entry.capabilities, entry.limits].filter((x) => x && typeof x === 'object');
  for (const key of WINDOW_KEYS) {
    for (const nest of nests) {
      const found = saneWindow(nest[key]);
      if (found) return found;
    }
  }
  return 0;
}

// Finds the configured model in a /models payload. Exact id first, then a
// case-insensitive match, then a namespaced form ("models/mercury-2.5"), and
// only then - when the provider lists exactly one model - that one. Never a
// fuzzy match across a list: reading another model's window is worse than
// reading none, because the assumption at least announces itself as a guess.
function modelEntry(payload, model) {
  const list = Array.isArray(payload) ? payload
    : payload && Array.isArray(payload.data) ? payload.data
      : payload && Array.isArray(payload.models) ? payload.models
        : [];
  const wanted = String(model || '').trim();
  if (!list.length || !wanted) return null;
  const idOf = (x) => String((x && (x.id || x.name || x.model)) || '');
  const lower = wanted.toLowerCase();
  return list.find((x) => idOf(x) === wanted)
    || list.find((x) => idOf(x).toLowerCase() === lower)
    || list.find((x) => {
      const id = idOf(x).toLowerCase();
      return !!id && (id.endsWith('/' + lower) || lower.endsWith('/' + id));
    })
    || (list.length === 1 ? list[0] : null);
}

// The probe itself. SILENT AND BEST EFFORT: any failure, timeout, non-200,
// unparseable body or unrecognised shape returns 0, and 0 leaves the current
// behaviour exactly as it is. It never throws, and the key it is handed appears
// in one place only - the Authorization header - and is never returned, logged
// or put in an error.
async function probeContextWindow(conn, opts = {}) {
  const baseUrl = String((conn && conn.baseUrl) || '').replace(/\/$/, '');
  const apiKey = String((conn && conn.apiKey) || '');
  const model = String((conn && conn.model) || '');
  if (!allowedBaseUrl(baseUrl) || !apiKey || !model) return 0;
  const send = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  if (typeof send !== 'function') return 0;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PROBE_TIMEOUT_MS;
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await send(baseUrl + '/models', {
      method: 'GET',
      headers: { accept: 'application/json', authorization: 'Bearer ' + apiKey },
      signal,
    });
    if (!response || !response.ok) return 0;
    const payload = await response.json();
    return readContextLength(modelEntry(payload, model));
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// THE REASONING EFFORT LEVELS A CONNECTION MAY BE SENT
//
// reasoning_effort is not one field with one vocabulary. DeepSeek accepts
// "none", "low", "high" and "max" (and maps "medium" to "high" and "xhigh" to
// "max"); another OpenAI-compatible provider may accept low, medium and high
// and answer anything else with a 400 that ends the turn. So the levels belong
// to the connection, and the effort picker offers exactly those. The picker
// used to offer low, medium and high to every connection, which is why
// DeepSeek's "max" could never be chosen.
//
// FAIL-CLOSED. A list is rebuilt from EFFORT_LEVELS, so an unknown value is
// dropped rather than sent, a repeat is dropped, and the order is always this
// one whatever order it arrived in. A connection with NO list - every one saved
// before this existed - reads as low, medium and high, exactly what the picker
// offered it before, so no existing connection starts sending a value its
// provider may reject. An empty list is a real answer (the operator unticked
// every level) and stays empty: nothing is sent.
//
// The renderer holds the same two lists (CUSTOM_EFFORT_LEVELS and
// CUSTOM_EFFORT_DEFAULT in src/renderer/assistant-panel.js), and
// tests/unit/invariants.test.js holds them equal to these.
const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high'];

// Always a fresh array: a caller that pushes onto the default must not widen
// it for every other connection.
function effortLevels(value) {
  if (!Array.isArray(value)) return DEFAULT_EFFORT_LEVELS.slice();
  return EFFORT_LEVELS.filter((level) => value.includes(level));
}

function makeId(data) {
  const used = new Set((data.customApis || []).map((x) => x && x.id));
  let id;
  do { id = 'api-' + Math.random().toString(36).slice(2, 10); } while (used.has(id));
  return id;
}

function normalizeConnection(value, fallbackId) {
  if (!value || typeof value !== 'object') return null;
  const id = /^[a-zA-Z0-9_-]{3,80}$/.test(String(value.id || '')) ? String(value.id) : fallbackId;
  const baseUrl = text(value.baseUrl, 500).replace(/\/$/, '');
  const model = text(value.model, 120);
  if (!id || !allowedBaseUrl(baseUrl) || !model) return null;
  return {
    id,
    name: text(value.name, 80) || 'Custom API',
    baseUrl,
    model,
    apiKey: typeof value.apiKey === 'string' ? value.apiKey : '',
    reasoningEffort: value.reasoningEffort === true,
    vision: value.vision === true,
    // Whether this provider may put several tool calls in ONE assistant
    // message. Default OFF, including for every connection saved before this
    // field existed, because Flightdeck's gate is one-change-at-a-time and a
    // batch races it: the second write is refused only after the first has
    // already landed, and a read in the same batch can be dispatched before the
    // write it is supposed to be reading back. Opt in per connection for a
    // gateway that rejects the field outright.
    parallelToolCalls: value.parallelToolCalls === true,
    // The window, in tokens. `contextWindow` is the operator's own figure and
    // always wins; `contextDiscovered` is whatever the probe read back from the
    // provider; `contextProbedAt` records that a probe RAN, successful or not,
    // so a provider that offers nothing is not asked again on every send.
    contextWindow: saneWindow(value.contextWindow),
    contextDiscovered: saneWindow(value.contextDiscovered),
    contextProbedAt: Number.isFinite(Number(value.contextProbedAt)) && Number(value.contextProbedAt) > 0
      ? Math.floor(Number(value.contextProbedAt)) : 0,
    // Stored only once the operator has saved a list, and validated again on
    // every read, so a hand-edited store cannot put an unknown level on the
    // wire. A record without one is how the form knows this connection has
    // never had a list and may be offered its provider's preset.
    ...(Array.isArray(value.effortLevels) ? { effortLevels: effortLevels(value.effortLevels) } : {}),
    // Kept only on a connection to this computer, and only while valid.
    startScript: isLoopbackUrl(baseUrl) ? serverScript(value.startScript) || '' : '',
    stopScript: isLoopbackUrl(baseUrl) ? serverScript(value.stopScript) || '' : '',
  };
}

// The context window assumed for a connection that neither the operator nor
// the provider has given one for. assistant.js uses the same number as its
// CUSTOM_CONTEXT_WINDOW, so the two cannot drift apart.
const DEFAULT_CONTEXT_WINDOW = 128000;

// The fallback order, in one place: what the operator set by hand, then what
// the provider reported, then the assumption Flightdeck has always used.
// `source` exists because a number the operator typed, a number the provider
// gave and a guess are three different things and must never read the same in
// front of the operator.
function windowFor(rec, fallback) {
  const assumed = saneWindow(fallback) || DEFAULT_CONTEXT_WINDOW;
  const manual = saneWindow(rec && rec.contextWindow);
  if (manual) return { window: manual, source: 'set' };
  const found = saneWindow(rec && rec.contextDiscovered);
  if (found) return { window: found, source: 'reported' };
  return { window: assumed, source: 'assumed' };
}

// Whether a connection is due a probe. A connection that has never been probed
// always is; after that, once a day, because a provider can raise a model's
// window without the operator touching anything.
const PROBE_AGE_MS = 24 * 60 * 60 * 1000;
function probeDue(rec, now = Date.now()) {
  if (!rec) return false;
  if (!rec.contextProbedAt) return true;
  return now - rec.contextProbedAt > PROBE_AGE_MS;
}

// Caches a probe result on the connection. The timestamp is stamped on EVERY
// outcome, including a provider that reported nothing, so a silent provider is
// not re-probed on every send. Returns true only when something actually
// changed, so the caller can skip a disk write and a state push.
//
// `probed` is the address and model the probe actually asked about. A probe
// takes up to eight seconds, and the operator can re-save the connection with
// another model or address meanwhile. That answer describes the old settings,
// so it is dropped: written onto the moved connection it would show another
// model's window as "reported", and stamping it would stop the new settings
// being asked for a day. A caller that passes nothing keeps the old behaviour.
function recordProbe(data, id, window, probed) {
  const list = ensure(data);
  const rec = list.find((x) => x.id === id);
  if (!rec) return false;
  if (probed && (String(probed.baseUrl || '').replace(/\/$/, '') !== rec.baseUrl || String(probed.model || '') !== rec.model)) return false;
  const found = saneWindow(window);
  const changed = rec.contextDiscovered !== found;
  rec.contextDiscovered = found;
  rec.contextProbedAt = Date.now();
  return changed;
}

function ensure(data) {
  if (!data || typeof data !== 'object') return [];
  const old = data.customApi && typeof data.customApi === 'object' ? data.customApi : null;
  if (!Array.isArray(data.customApis) || (!data.customApis.length && old)) {
    const migrated = old ? normalizeConnection({
      ...old,
      id: 'default',
      reasoningEffort: old.reasoningEffort !== false && /inceptionlabs\.ai/i.test(String(old.baseUrl || '')),
    }, 'default') : null;
    data.customApis = migrated ? [migrated] : [];
  } else {
    const ids = new Set();
    data.customApis = data.customApis.map((x, i) => normalizeConnection(x, `api-${i + 1}`)).filter((x) => {
      if (!x || ids.has(x.id)) return false;
      ids.add(x.id);
      return true;
    });
  }
  if (old) delete data.customApi;
  if (!data.customApiSelection || typeof data.customApiSelection !== 'object' || Array.isArray(data.customApiSelection)) data.customApiSelection = {};
  return data.customApis;
}

function selected(data, key) {
  const list = ensure(data);
  const wanted = data.customApiSelection[String(key || '')];
  return list.find((x) => x.id === wanted) || list[0] || null;
}

function state(data, key) {
  const list = ensure(data);
  const active = selected(data, key);
  return {
    active: active ? active.id : '',
    accounts: list.map((x) => ({
      id: x.id, name: x.name, baseUrl: x.baseUrl, model: x.model,
      configured: !!x.apiKey, signedIn: !!x.apiKey, canSignOut: false, canRemove: true,
      reasoningEffort: x.reasoningEffort === true, vision: x.vision === true, parallelToolCalls: x.parallelToolCalls === true,
      contextWindow: x.contextWindow || 0, contextDiscovered: x.contextDiscovered || 0,
      // The list in force, and whether the operator ever saved one: the form
      // shows a saved list as it is, and offers a connection that never had
      // one the preset for its provider instead.
      effortLevels: effortLevels(x.effortLevels), effortLevelsSaved: Array.isArray(x.effortLevels),
      // A server on this computer, and the scripts that start and stop it.
      local: isLoopbackUrl(x.baseUrl), startScript: x.startScript || '', stopScript: x.stopScript || '',
    })),
    name: active ? active.name : 'Custom API',
    baseUrl: active ? active.baseUrl : '',
    model: active ? active.model : '',
    configured: !!(active && active.apiKey),
    reasoningEffort: !!(active && active.reasoningEffort),
    vision: !!(active && active.vision),
    parallelToolCalls: !!(active && active.parallelToolCalls),
    contextWindow: (active && active.contextWindow) || 0,
    contextDiscovered: (active && active.contextDiscovered) || 0,
    contextSource: windowFor(active).source,
    // What the effort picker offers for this profile. With no connection there
    // is nothing to send a level to.
    effortLevels: active ? effortLevels(active.effortLevels) : [],
  };
}

function select(data, key, id) {
  const list = ensure(data);
  if (!list.some((x) => x.id === id)) return { error: 'That Custom API connection no longer exists.' };
  data.customApiSelection[String(key || '')] = id;
  return { changed: true };
}

// The scheme, host and port a key is sent to. An address that does not parse
// compares as its whole text, so it can only ever match itself.
function originOf(baseUrl) {
  try { return new URL(String(baseUrl || '')).origin.toLowerCase(); }
  catch { return String(baseUrl || '').toLowerCase(); }
}

// The API key exactly as save() reads it from the form, so main can encrypt
// that same text before calling save (safeStorage encrypts asynchronously).
function keyText(input) {
  return text(input && typeof input === 'object' ? input.apiKey : '', 2000);
}

// encrypt(plain) returns the ciphertext synchronously or throws. Main encrypts
// keyText(input) first and hands in a function that returns the result.
function save(data, key, input, encrypt) {
  const list = ensure(data);
  const raw = input && typeof input === 'object' ? input : {};
  const existing = list.find((x) => x.id === raw.id) || null;
  const baseUrl = text(raw.baseUrl || (existing && existing.baseUrl), 500).replace(/\/$/, '');
  const name = text(raw.name || (existing && existing.name), 80) || 'Custom API';
  const model = text(raw.model || (existing && existing.model), 120);
  if (!allowedBaseUrl(baseUrl)) return { error: 'Use an HTTPS API base URL, or http://localhost for a model running on this computer.' };
  if (!model) return { error: 'Enter a model id.' };
  let apiKey = existing ? existing.apiKey : '';
  const plain = text(raw.apiKey, 2000);
  // A saved key belongs to the provider that issued it. A blank key on the
  // edit form means "keep it", which is right for a rename, a new model or a
  // path change on the same host, but carried across a host change it would
  // hand one provider's secret to another: saving probes the new address with
  // it at once, and every turn after sends it there too. So a new origin needs
  // a new key. The save is refused rather than the key cleared, so the
  // connection keeps working as it was until the operator supplies one.
  if (existing && existing.apiKey && !plain && originOf(existing.baseUrl) !== originOf(baseUrl)) {
    return { error: 'Enter the API key for the new address. The saved key belongs to the old one.' };
  }
  if (plain) {
    try { apiKey = encrypt(plain); }
    catch (err) { return { error: err.message || 'Secure credential storage is unavailable on this PC.' }; }
  }
  if (!apiKey) return { error: 'Enter an API key for the new connection.' };
  // The scripts. Absent from the input means unchanged, like the window; a
  // blank one clears it. A connection that is not to this computer keeps none.
  const scripts = {};
  for (const field of ['startScript', 'stopScript']) {
    const given = Object.prototype.hasOwnProperty.call(raw, field);
    const value = given ? serverScript(raw[field]) : (existing && existing[field]) || '';
    const label = field === 'startScript' ? 'Start' : 'Stop';
    if (value === null) return { error: `${label} script must be the full path to a .ps1, .bat, .cmd or .exe file, such as C:\\LocalAI\\start-server.ps1.` };
    if (value && !isLoopbackUrl(baseUrl)) {
      if (given) return { error: 'Start and stop scripts are only for a connection to a server on this computer (http://localhost).' };
      scripts[field] = '';
    } else scripts[field] = value;
  }
  // A connection that now points somewhere else, or at another model, has a
  // different window. The cached discovery is dropped rather than carried on to
  // a model it was never read from, and the next probe fills it in again.
  const moved = !!existing && (existing.baseUrl !== baseUrl || existing.model !== model);
  const keep = existing && !moved;
  const rec = {
    id: existing ? existing.id : makeId(data), name, baseUrl, model, apiKey,
    reasoningEffort: raw.reasoningEffort === true,
    vision: raw.vision === true,
    parallelToolCalls: raw.parallelToolCalls === true,
    // The operator's own figure. Absent from the input means "unchanged"; a
    // blank or nonsense figure means "no figure", which hands the decision back
    // to the probe and then to the assumption.
    contextWindow: Object.prototype.hasOwnProperty.call(raw, 'contextWindow')
      ? saneWindow(raw.contextWindow)
      : (existing ? existing.contextWindow || 0 : 0),
    contextDiscovered: keep ? existing.contextDiscovered || 0 : 0,
    contextProbedAt: keep ? existing.contextProbedAt || 0 : 0,
    ...scripts,
  };
  // The levels. A list in the input is validated here, so the store only ever
  // holds known levels in their one order. No list in the input means
  // unchanged, like the window: a rename must not reset what the operator
  // chose. A brand new connection with no list gets none, which reads as the
  // default; the DeepSeek preset is the form's starting point, shown to the
  // operator before they save, never something decided here behind them.
  if (Array.isArray(raw.effortLevels)) rec.effortLevels = effortLevels(raw.effortLevels);
  else if (existing && Array.isArray(existing.effortLevels)) rec.effortLevels = existing.effortLevels.slice();
  if (existing) Object.assign(existing, rec);
  else list.push(rec);
  data.customApiSelection[String(key || '')] = rec.id;
  return { id: rec.id };
}

function remove(data, id) {
  const list = ensure(data);
  const index = list.findIndex((x) => x.id === id);
  if (index < 0) return { error: 'That Custom API connection no longer exists.' };
  list.splice(index, 1);
  // Every profile that had chosen this connection is moved to whichever one is
  // now first, which may be another provider in another cloud. The keys are
  // returned so the operator is told which profiles changed and where they
  // went, the same way removing a Claude or Codex account says so, rather than
  // finding out from their next turn.
  const to = list[0] || null;
  const moved = [];
  for (const [key, value] of Object.entries(data.customApiSelection)) {
    if (value !== id) continue;
    data.customApiSelection[key] = to ? to.id : '';
    moved.push(key);
  }
  return { changed: true, moved, to: to ? to.id : '', toName: to ? to.name : '' };
}

// The credentials functions are async: decrypt is main's, and safeStorage
// decrypts asynchronously (src/secret-box.js). decrypt(ciphertext) resolves to
// the key or rejects.
async function credentials(data, key, decrypt) {
  return credentialsOf(selected(data, key), decrypt);
}

// One connection by its id, whichever one a profile has selected: a subtask
// worker is a connection other than the one the profile chats on.
async function credentialsById(data, id, decrypt) {
  return credentialsOf(ensure(data).find((x) => x.id === id) || null, decrypt);
}

async function credentialsOf(rec, decrypt) {
  if (!rec) return null;
  let apiKey = '';
  // A key that is stored but does not decrypt (saved under another Windows
  // user, or before an app rename moved the DPAPI key) is not the same as no
  // key, and the turn says which it is. Never the key or its ciphertext in
  // the log: only that it failed.
  let keyUnreadable = false;
  try { apiKey = rec.apiKey ? await decrypt(rec.apiKey) : ''; } catch (err) {
    keyUnreadable = true;
    diag('custom api key unreadable for a connection:', (err && err.message) || err);
  }
  if (rec.apiKey && !apiKey) keyUnreadable = true;
  return {
    id: rec.id, name: rec.name, baseUrl: rec.baseUrl, model: rec.model, apiKey, keyUnreadable,
    reasoningEffort: rec.reasoningEffort === true, vision: rec.vision === true, parallelToolCalls: rec.parallelToolCalls === true,
    // Carried to the turn loop so it can size the replay and label the meter.
    // Numbers only: nothing here is a key and nothing here is a secret.
    contextWindow: rec.contextWindow || 0,
    contextDiscovered: rec.contextDiscovered || 0,
    contextProbedAt: rec.contextProbedAt || 0,
    // The only levels the turn loop may send on this connection.
    effortLevels: effortLevels(rec.effortLevels),
  };
}

module.exports = {
  ensure, selected, state, select, save, keyText, remove, credentials, credentialsById,
  windowFor, probeDue, recordProbe, probeContextWindow, readContextLength, modelEntry,
  effortLevels, allowedBaseUrl, isLoopbackUrl, serverScript,
  PROBE_TIMEOUT_MS, PROBE_AGE_MS, EFFORT_LEVELS, DEFAULT_EFFORT_LEVELS, DEFAULT_CONTEXT_WINDOW,
};
