// The local speech engine: whisper-server.exe from whisper.cpp, run by main as
// a helper process on this PC.
//
// Audio goes from the page to main over IPC, then from main to this process on
// 127.0.0.1, and nowhere else. There is no cloud recognizer and no fallback to
// one, in any cloud. What this file guarantees, and why each one matters:
//
//   - Nothing on the machine can use the engine without the secret. The server
//     has no authentication option, answers every origin with CORS *, and a bad
//     /load request makes it exit. So every route sits behind a random request
//     path that exists only in this process and on the child's command line.
//   - Audio and transcripts never touch the disk. The server is never started
//     with --convert (the only mode that writes temporary audio), and requests
//     go out with Node http to 127.0.0.1, never Electron net, so no proxy or PAC
//     script can capture them.
//   - Transcript text never reaches a log or a file. The server may print what
//     it decoded, so stdout is drained and discarded (a full pipe would block
//     the child), and stderr is kept only until the engine first reports ready,
//     before any audio has been sent. Every exit reason and log line is built
//     from that capture, fixed strings and numbers, never from a response.
//   - What runs is what was pinned. The size and sha256 of every shipped file
//     are written in this file (PINS below), not only in manifest.json, which
//     sits in the same folder as the files and could be rewritten along with
//     them. A folder holding any file not on the list is refused too, because
//     ggml loads every ggml-*.dll it finds beside the exe. The check runs once
//     per launch, before the first start; it catches corruption, a partial
//     install and a stray or swapped file, but anything that can write the
//     install folder between that check and a later start (or rewrite this
//     file inside app.asar) is outside what it can guard.
//   - Before the secret request path is sent anywhere, the listening socket on
//     127.0.0.1:<port> is confirmed to belong to the child. Otherwise another
//     local program that grabbed the port first would receive the secret, the
//     audio and the tenant words in the prompt.
//
// main.js owns the lifecycle wiring; this module is the process manager plus
// the pure pieces the tests exercise directly.
'use strict';

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { voiceSupported } = require('./platform');

const ENGINE_EXE = 'whisper-server.exe';
// What voice input says on an OS with no pinned engine files (src/platform.js).
const UNSUPPORTED_OS = 'Voice input is not available on this operating system yet.';

// From whisper.cpp release b5130, whisper-bin-x64.zip. The PE import tables of
// whisper-server.exe and these DLLs name no other file from the zip: SDL2,
// llama and parakeet belong to the other tools. ggml picks one CPU variant at
// load time to match the processor, so all nine ship.
const ENGINE_DLLS = Object.freeze([
  'whisper.dll',
  'ggml.dll',
  'ggml-base.dll',
  'ggml-cpu-alderlake.dll',
  'ggml-cpu-cannonlake.dll',
  'ggml-cpu-cascadelake.dll',
  'ggml-cpu-haswell.dll',
  'ggml-cpu-icelake.dll',
  'ggml-cpu-sandybridge.dll',
  'ggml-cpu-skylakex.dll',
  'ggml-cpu-sse42.dll',
  'ggml-cpu-x64.dll',
]);

// The binaries above import these from the Microsoft Visual C++ runtime and the
// zip does not include them. A PC without the VC++ redistributable fails at
// load with 0xC0000135, and a developer machine always has it, so every local
// test would pass. They ship app-local, next to the exe, where the loader looks
// first.
const RUNTIME_DLLS = Object.freeze(['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll']);

// English base model, 5-bit quantised. Pinned by size and hash, which match
// https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.en-q5_1.bin
const MODEL = Object.freeze({
  name: 'ggml-base.en-q5_1.bin',
  size: 59721011,
  sha256: '4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f',
});

const MANIFEST = 'manifest.json';
const REQUIRED_FILES = Object.freeze([ENGINE_EXE, ...ENGINE_DLLS, ...RUNTIME_DLLS, MODEL.name]);

// The runtime DLL pins below were taken from Visual C++ redist 14.44.35211.0. A
// newer redist has different files, so its DLLs fail the pins until someone has
// checked their signatures and updated the four entries.

// Size and sha256 of every file that ships in vendor/whisper. The thirteen
// whisper.cpp files are fixed by the pinned release zip (whisper.cpp b5130,
// whisper-bin-x64.zip, sha256 f9ec6c52...6f3c); the runtime DLLs are the
// Microsoft-signed copies from that Visual C++ redist; the model
// matches MODEL. Both verifies (the build gate and the app at launch) compare
// every file to these, so a manifest rewritten beside a changed file does not
// pass.
const PINS = Object.freeze({
  'whisper-server.exe': Object.freeze({ size: 726016, sha256: '74c13bcb83b944412b971886d37893611fb31846780c3a78db3847b3132306bc' }),
  'whisper.dll': Object.freeze({ size: 1368576, sha256: 'b7bb4ba92bd36b8afe0c00059ca6a0f69c6767193bfb5f0761e9ed27b1087803' }),
  'ggml.dll': Object.freeze({ size: 62464, sha256: 'c6e88687d6aa0238f2e834a87958f38d2dc96075a6a7bf6fb8b9cd728a0faed2' }),
  'ggml-base.dll': Object.freeze({ size: 689664, sha256: 'a5241b52206f61c9dfd6f0f53a8ef19076f9528ead2db1e039a66d7e03817bfc' }),
  'ggml-cpu-alderlake.dll': Object.freeze({ size: 864256, sha256: '5a5b11dcd38e321b13f85c95414940db9eab1132be3da6342f03dfb1d8e51bd5' }),
  'ggml-cpu-cannonlake.dll': Object.freeze({ size: 908288, sha256: '2c858781450b52eda95c381232cc65c9e19cbf621cc7b254d8c44fdbab77791e' }),
  'ggml-cpu-cascadelake.dll': Object.freeze({ size: 904704, sha256: 'ddf49bb749b34800afcb3d6224544966a05c5d00f1d0b6565bee9f3b010dd53c' }),
  'ggml-cpu-haswell.dll': Object.freeze({ size: 866304, sha256: '6b772e094b8976e22b4c043be86a1a8deda4b50511dc803a693b652c51b24944' }),
  'ggml-cpu-icelake.dll': Object.freeze({ size: 904704, sha256: 'bbd87ea5920edc401054848071ad2ef8c96bbf8007c4e4cd0ea82ba9b9e3bd10' }),
  'ggml-cpu-sandybridge.dll': Object.freeze({ size: 860672, sha256: 'de2ad5f84c7dfa557d515b3678d6452ce0216590268b2ca79cc537fe87cf239d' }),
  'ggml-cpu-skylakex.dll': Object.freeze({ size: 908288, sha256: '9fa3f9d984ca42d568181dd345072299db2978b328800343218c2c7f000b7152' }),
  'ggml-cpu-sse42.dll': Object.freeze({ size: 846848, sha256: '740fc769ef433985dfdb24a609a42d5acf188abda52287a4d89b89b567507c19' }),
  'ggml-cpu-x64.dll': Object.freeze({ size: 850432, sha256: '43ccf32b9b70aa4c47d0a12ac2ed3c241e0045571acdad565ecd9d1f99ffc08b' }),
  'msvcp140.dll': Object.freeze({ size: 557728, sha256: '0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9' }),
  'vcruntime140.dll': Object.freeze({ size: 124544, sha256: 'd5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066' }),
  'vcruntime140_1.dll': Object.freeze({ size: 49792, sha256: '1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f' }),
  'vcomp140.dll': Object.freeze({ size: 193152, sha256: '55aba23cdcd6484fbb06f4155b8ca75adfce7a881f10afd0c49457165e677164' }),
  [MODEL.name]: Object.freeze({ size: MODEL.size, sha256: MODEL.sha256 }),
});

// IMAGE_FILE_MACHINE_AMD64. A DLL for another architecture fails to load with
// 0xC000007B and no useful message, so it is refused before anything runs.
const X64 = 0x8664;

const HEALTH_POLL_MS = 100;
const START_TIMEOUT_MS = 20000;
const REQUEST_TIMEOUT_MS = 20000;
const IDLE_STOP_MS = 10 * 60 * 1000;
const STDERR_LINES = 20;
const PROMPT_MAX = 600;
const RESPONSE_MAX = 1024 * 1024;

const STOPPED = 'voice input was turned off';

// Windows exit codes, in both the unsigned and signed forms Node can report.
const DLL_NOT_FOUND = [3221225781, -1073741515]; // 0xC0000135
const ILLEGAL_INSTRUCTION = [3221225501, -1073741795]; // 0xC000001D
const BAD_IMAGE = [3221225595, -1073741701]; // 0xC000007B

// ------------------------------------------------------------ pure helpers

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function isHex(s, len) {
  if (typeof s !== 'string' || s.length !== len) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

// A line fit for a log or the settings pane: printable ASCII only, spaces
// collapsed, capped. Paths and messages from the engine pass; control
// characters and anything that could be a terminal escape do not.
function safeLine(s, max = 200) {
  const t = String(s == null ? '' : s);
  let out = '';
  let space = false;
  for (let i = 0; i < t.length && out.length < max; i++) {
    const c = t.charCodeAt(i);
    if (c === 9 || c === 32) {
      space = out.length > 0;
      continue;
    }
    if (c < 33 || c > 126) continue;
    if (space) out += ' ';
    space = false;
    out += t[i];
  }
  return out.slice(0, max);
}

// The machine field of a PE image, or null for anything that is not one:
// 'MZ', then e_lfanew at 0x3C pointing at 'PE' and two zero bytes, then the
// machine as a little-endian 16-bit value.
function peMachine(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) return null;
  const at = buf.readUInt32LE(0x3c);
  if (at + 6 > buf.length) return null;
  if (buf[at] !== 0x50 || buf[at + 1] !== 0x45 || buf[at + 2] !== 0 || buf[at + 3] !== 0) return null;
  return buf.readUInt16LE(at + 4);
}

function isBinaryName(name) {
  const n = String(name).toLowerCase();
  return n.endsWith('.exe') || n.endsWith('.dll');
}

// A manifest entry is joined onto the engine folder, so it must be a bare file
// name: no separators, no drive, no dot segments, no control characters.
function isPlainName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || name === MANIFEST) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 32 || c === 47 || c === 92 || c === 58 || c === 127) return false;
  }
  return true;
}

// The names a verify walks: exactly the required files, in a fixed order so
// the first problem reported is always the same one. Throws if the manifest has
// no file map, or lists anything that is not on the pinned list, since a file
// the manifest vouches for but the pins do not is exactly what must not ship.
function manifestNames(manifest) {
  const files = manifest && typeof manifest === 'object' ? manifest.files : null;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('voice engine manifest lists no files');
  const extra = Object.keys(files).filter((n) => !REQUIRED_FILES.includes(n)).sort();
  if (extra.length) throw new Error('voice engine manifest lists a file that is not pinned: ' + safeLine(extra[0], 80));
  return [...REQUIRED_FILES];
}

// What is wrong with the folder listing, or null. Anything besides the pinned
// files and manifest.json is refused, directories included: ggml loads every
// ggml-*.dll beside the exe, and build.files would otherwise ship it.
function folderProblem(entries) {
  const allowed = new Set([...REQUIRED_FILES, MANIFEST].map((n) => n.toLowerCase()));
  const extra = (Array.isArray(entries) ? entries : []).filter((n) => !allowed.has(String(n).toLowerCase())).sort();
  return extra.length ? 'voice engine folder has a file that is not pinned: ' + safeLine(extra[0], 80) : null;
}

// What is wrong with a manifest entry before anything is read from disk, or
// null. An unsafe name is refused here so it is never joined onto the folder,
// and a manifest whose hash disagrees with the pin is stale or rewritten.
function entryProblem(name, entry, pins = PINS) {
  if (!isPlainName(name)) return 'voice engine manifest names an unsafe path';
  const pin = pins[name];
  if (!pin) return 'voice engine file is not pinned: ' + name;
  if (!entry || !isHex(entry.sha256, 64)) return 'voice engine manifest does not list ' + name;
  if (entry.sha256 !== pin.sha256) return 'voice engine manifest does not match the pinned hash for ' + name;
  return null;
}

// What is wrong with one file, or null. actual is { size, sha256, machine }
// as measured from disk, or null when the file is not there. The file is
// compared to the pin, never only to the manifest.
function fileProblem(name, entry, actual, pins = PINS) {
  const listed = entryProblem(name, entry, pins);
  if (listed) return listed;
  if (!actual) return 'voice engine file missing: ' + name;
  const pin = pins[name];
  if (actual.size !== pin.size || actual.sha256 !== pin.sha256) return 'voice engine file does not match its pinned hash: ' + name;
  if (isBinaryName(name) && actual.machine !== X64) return 'voice engine file is not an x64 binary: ' + name;
  return null;
}

// The pids listening on 127.0.0.1:<port>, from `netstat -a -n -o -p TCP`.
// A listening socket is the row whose foreign address is 0.0.0.0:0; the state
// column is not read because Windows translates it. Rows for connections to
// the port (a real foreign address) are not listeners and are skipped.
function listenerPids(output, port) {
  const want = '127.0.0.1:' + port;
  const pids = [];
  for (const raw of String(output || '').split('\n')) {
    const cols = raw.trim().split(' ').filter(Boolean);
    if (cols.length < 4 || cols[0].toUpperCase() !== 'TCP') continue;
    if (cols[1] !== want || cols[2] !== '0.0.0.0:0') continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid >= 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

// Exit code to the reason the settings pane shows after 'Voice engine
// unavailable: '. lastLine is the last stderr line from before the engine was
// ready, and only the caller decides whether there is one.
function exitReason(code, signal, lastLine) {
  if (DLL_NOT_FOUND.includes(code)) return 'a required Microsoft Visual C++ runtime DLL is missing';
  if (ILLEGAL_INSTRUCTION.includes(code)) return 'this CPU is not supported';
  if (BAD_IMAGE.includes(code)) return 'a voice engine file is built for a different processor type';
  let what;
  if (typeof code === 'number') {
    const unsigned = code < 0 ? code + 4294967296 : code;
    what = 'the voice engine exited with code ' + code + (unsigned > 65535 ? ' (0x' + unsigned.toString(16).toUpperCase() + ')' : '');
  } else if (signal) {
    what = 'the voice engine was stopped (' + safeLine(signal, 20) + ')';
  } else {
    what = 'the voice engine stopped';
  }
  const tail = safeLine(lastLine);
  return tail ? what + ': ' + tail : what;
}

// Exits that another attempt cannot fix, so the automatic restart is not spent
// on them.
function isPermanentExit(code) {
  return DLL_NOT_FOUND.includes(code) || ILLEGAL_INSTRUCTION.includes(code) || BAD_IMAGE.includes(code);
}

// The PCM from the page as a Buffer view, without copying.
function pcmBuffer(pcm16) {
  if (Buffer.isBuffer(pcm16)) return pcm16;
  if (pcm16 instanceof ArrayBuffer) return Buffer.from(pcm16);
  if (ArrayBuffer.isView(pcm16)) return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  throw new TypeError('PCM audio must be a Buffer, an ArrayBuffer or a typed array');
}

// A 16-bit mono PCM WAV file in memory. The server decodes a body that starts
// with RIFF from memory; anything else it would try to open as a file name.
function buildWav(pcm16, sampleRate = 16000) {
  const data = pcmBuffer(pcm16);
  if (data.length % 2) throw new RangeError('16-bit PCM must have an even number of bytes');
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function isHeaderSafe(s) {
  if (typeof s !== 'string' || !s) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34 || c === 10 || c === 13 || c === 0) return false;
  }
  return true;
}

function countIn(buf, needle) {
  let n = 0;
  let at = buf.indexOf(needle);
  while (at >= 0) {
    n++;
    at = buf.indexOf(needle, at + needle.length);
  }
  return n;
}

// multipart/form-data with text fields and one file. fields is a list of
// [name, value]; file is { name, filename, type, data }. The boundary is
// random, and the body is rebuilt with a new one in the vanishingly unlikely
// case that it occurs inside the audio or the prompt. A fixed boundary (for
// tests) that occurs in the data is an error rather than a corrupt request.
function buildMultipart(fields, file, boundary) {
  const CRLF = '\r\n';
  const list = Array.isArray(fields) ? fields : [];
  for (const [name] of list) if (!isHeaderSafe(name)) throw new TypeError('bad multipart field name');
  if (file && (!isHeaderSafe(file.name) || !isHeaderSafe(file.filename) || !isHeaderSafe(file.type))) {
    throw new TypeError('bad multipart file header');
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const b = boundary || 'flightdeck' + crypto.randomBytes(16).toString('hex');
    const parts = [];
    for (const [name, value] of list) {
      parts.push(Buffer.from('--' + b + CRLF + 'Content-Disposition: form-data; name="' + name + '"' + CRLF + CRLF, 'utf8'));
      parts.push(Buffer.from(String(value == null ? '' : value), 'utf8'));
      parts.push(Buffer.from(CRLF, 'utf8'));
    }
    if (file) {
      parts.push(Buffer.from('--' + b + CRLF + 'Content-Disposition: form-data; name="' + file.name + '"; filename="' + file.filename + '"' + CRLF + 'Content-Type: ' + file.type + CRLF + CRLF, 'utf8'));
      parts.push(pcmBuffer(file.data));
      parts.push(Buffer.from(CRLF, 'utf8'));
    }
    parts.push(Buffer.from('--' + b + '--' + CRLF, 'utf8'));
    const body = Buffer.concat(parts);
    if (countIn(body, Buffer.from('--' + b, 'utf8')) === list.length + (file ? 1 : 0) + 1) {
      return { body, contentType: 'multipart/form-data; boundary=' + b, boundary: b };
    }
    if (boundary) throw new Error('the multipart boundary occurs inside the data');
  }
  throw new Error('could not choose a multipart boundary');
}

// The child's command line. Only loopback, only behind the secret path, and
// never --convert. No option is passed about decoder context between requests:
// whisper-server b5130 has no no-context flag or form field (its --help and the
// strings in the exe show only --max-context, which also bounds the initial
// prompt), and a probe found that one request's words do not carry into the
// next (silence decoded identically before and after other requests, while a
// prompt did change it). Threads: half the logical processors, at least 2 and at
// most 8, so a transcription does not starve the app or an assistant run.
function engineArgs({ model, port, secret, cpus } = {}) {
  if (typeof model !== 'string' || !model) throw new TypeError('engineArgs needs the model path');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('engineArgs needs a TCP port');
  if (!isHex(secret, 32)) throw new TypeError('engineArgs needs a secret of 32 lowercase hex characters');
  const n = Number.isInteger(cpus) && cpus > 0 ? cpus : os.cpus().length || 4;
  const threads = Math.max(2, Math.min(8, Math.floor(n / 2)));
  return ['-m', model, '-t', String(threads), '-l', 'en', '-sns', '--host', '127.0.0.1', '--port', String(port), '--request-path', '/' + secret];
}

// One prompt field: control characters and commas become spaces, so the
// prompt's commas always separate whole items (isPromptEcho relies on it).
function promptItem(v) {
  const t = String(v == null ? '' : v);
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    out += c < 32 || c === 127 || c === 44 ? ' ' : t[i];
  }
  return out.split(' ').filter(Boolean).join(' ');
}

// The initial prompt biases Whisper toward the words this operator is likely
// to say: it is what turns 'entry' back into 'Entra'. It holds the bound
// profile's own name and tenant, then that cloud's short labels, then the full
// names, and nothing from any other tenant. Capped at 600 characters by
// dropping whole items that do not fit, never by cutting one in half.
function buildPrompt(catalog, profile) {
  const seen = new Set();
  const items = [];
  const add = (v) => {
    const s = promptItem(v);
    const k = s.toLowerCase();
    if (!s || seen.has(k)) return;
    seen.add(k);
    items.push(s);
  };
  if (profile && typeof profile === 'object') {
    add(profile.name);
    add(profile.tenant);
  }
  const list = Array.isArray(catalog) ? catalog.filter(Boolean) : [];
  for (const p of list) add(p.short);
  for (const p of list) add(p.name);
  let out = '';
  for (const item of items) {
    const next = out ? out + ', ' + item : item;
    if (next.length <= PROMPT_MAX) out = next;
  }
  return out;
}

function words(s) {
  const t = String(s == null ? '' : s).toLowerCase();
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    out += (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ? t[i] : ' ';
  }
  return out.split(' ').filter(Boolean);
}

// On unclear audio Whisper can hand back its own prompt, which would drop
// portal and tenant names into the draft as if the operator had said them. An
// output counts as an echo when all of it appears in the prompt as a run that
// crosses from one prompt item into the next. A single item is not an echo:
// saying just 'Intune' is a real command, and it is also in the prompt.
function isPromptEcho(text, prompt) {
  const said = words(text);
  if (!said.length || typeof prompt !== 'string' || !prompt) return false;
  const stream = [];
  prompt.split(',').forEach((item, idx) => {
    for (const w of words(item)) stream.push({ w, idx });
  });
  for (let i = 0; i + said.length <= stream.length; i++) {
    let j = 0;
    while (j < said.length && stream[i + j].w === said[j]) j++;
    if (j === said.length && stream[i].idx !== stream[i + said.length - 1].idx) return true;
  }
  return false;
}

// The server's answer to an inference request, as { ok, text } or
// { ok: false, error }. Error strings are fixed text and a status code: a body
// is never quoted, so nothing the engine returns can reach a log.
function inferenceResult(status, body, prompt) {
  if (status !== 200) return { ok: false, error: 'the voice engine answered HTTP ' + status };
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
  } catch {
    return { ok: false, error: 'the voice engine sent an answer that could not be read' };
  }
  if (!parsed || typeof parsed.text !== 'string') return { ok: false, error: 'the voice engine could not transcribe the recording' };
  return { ok: true, text: isPromptEcho(parsed.text, prompt) ? '' : parsed.text };
}

function requestError(e) {
  const code = e && e.code;
  if (code === 'ETIMEDOUT') return 'the voice engine did not answer within 20 s';
  if (code === 'ECONNREFUSED') return 'the voice engine is not accepting requests';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'the voice engine stopped during transcription';
  return 'the voice engine request failed' + (code ? ' (' + safeLine(code, 40) + ')' : '');
}

// tasklist /FO CSV /NH output: true when it shows whisper-server.exe with this
// pid. Any other image name is some unrelated process that reused the pid.
function isEngineTask(output, pid) {
  for (const raw of String(output || '').split('\n')) {
    const line = raw.trim();
    const fields = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === ',') {
        fields.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    fields.push(cur);
    if (fields.length >= 2 && fields[0].toLowerCase() === ENGINE_EXE && Number(fields[1]) === pid) return true;
  }
  return false;
}

// The last few stderr lines of an engine that is starting, and nothing once it
// is ready. Before ready the server has only loaded its model, so no audio has
// been sent and there is no transcript it could print. After freeze() the
// stream is still drained by the caller, but every chunk is dropped unread.
class StderrTail {
  constructor(max = STDERR_LINES) {
    this.max = max;
    this.lines = [];
    this.partial = '';
    this.frozen = false;
  }

  push(chunk) {
    if (this.frozen) return;
    this.partial += String(chunk);
    if (this.partial.length > 8192) this.partial = this.partial.slice(-8192);
    let i = this.partial.indexOf('\n');
    while (i >= 0) {
      this._keep(this.partial.slice(0, i));
      this.partial = this.partial.slice(i + 1);
      i = this.partial.indexOf('\n');
    }
  }

  flush() {
    if (!this.frozen && this.partial) this._keep(this.partial);
    this.partial = '';
  }

  freeze() {
    this.frozen = true;
    this.partial = '';
  }

  last() {
    return this.lines.length ? this.lines[this.lines.length - 1] : '';
  }

  _keep(raw) {
    const line = safeLine(raw);
    if (!line) return;
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.shift();
  }
}

// ------------------------------------------------------------ file checks

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const s = fs.createReadStream(file);
    s.on('data', (c) => {
      size += c.length;
      hash.update(c);
    });
    s.on('error', reject);
    s.on('end', () => resolve({ size, sha256: hash.digest('hex') }));
  });
}

// Measures one file for fileProblem. The model is hashed as a stream so the
// main process is not blocked on 60 MB at once; the binaries are small.
async function measure(dir, name) {
  const file = path.join(dir, name);
  try {
    if (name === MODEL.name) return { ...(await hashFile(file)), machine: null };
    const data = await fs.promises.readFile(file);
    return { size: data.length, sha256: sha256Hex(data), machine: peMachine(data) };
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw new Error('voice engine file could not be read: ' + name, { cause: e });
  }
}

async function verifyEngineDir(dir, pins = PINS) {
  if (typeof dir !== 'string' || !dir) throw new Error('no voice engine folder was given');
  let entries;
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    throw new Error('voice engine folder is missing');
  }
  const stray = folderProblem(entries);
  if (stray) throw new Error(stray);
  let manifest;
  try {
    manifest = JSON.parse(await fs.promises.readFile(path.join(dir, MANIFEST), 'utf8'));
  } catch (e) {
    throw new Error(e && e.code === 'ENOENT' ? 'voice engine file missing: ' + MANIFEST : 'voice engine manifest could not be read', { cause: e });
  }
  const names = manifestNames(manifest);
  for (const name of names) {
    const entry = manifest.files[name];
    const listed = entryProblem(name, entry, pins);
    if (listed) throw new Error(listed);
    const problem = fileProblem(name, entry, await measure(dir, name), pins);
    if (problem) throw new Error(problem);
  }
  return names.length;
}

// Runs `netstat -a -n -o -p TCP` from System32 and resolves its output, or
// null when it could not run. Never rejects.
function runNetstat(execFileFn) {
  const exe = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'NETSTAT.EXE');
  return new Promise((resolve) => {
    try {
      execFileFn(exe, ['-a', '-n', '-o', '-p', 'TCP'], { windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? null : String(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const a = srv.address();
      const port = a && typeof a === 'object' ? a.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ the engine

// States: 'off' (not started, or stopped on purpose), 'idle' (stopped after
// ten quiet minutes; the next use starts it again), 'starting', 'ready', and
// 'failed' with a readable error.
class VoiceEngine {
  // system replaces the operating-system calls, for tests only: spawn,
  // execFile (netstat and tasklist), killPid, freePort. pins replaces PINS, also
  // for tests only, so a folder of stand-in files can pass the file check.
  // main.js passes neither.
  constructor({ dir, stateFile, log, onChange, idleMs, system, pins, platform } = {}) {
    // The OS, for tests only: there are no pinned engine files for macOS or Linux
    // yet (src/platform.js voiceSupported), so voice reports that and starts nothing.
    this._platform = typeof platform === 'string' ? platform : process.platform;
    const sys = system && typeof system === 'object' ? system : {};
    this._pins = pins && typeof pins === 'object' ? pins : PINS;
    this._spawn = typeof sys.spawn === 'function' ? sys.spawn : spawn;
    this._execFile = typeof sys.execFile === 'function' ? sys.execFile : execFile;
    this._killPid = typeof sys.killPid === 'function' ? sys.killPid : (pid) => process.kill(pid);
    this._freePort = typeof sys.freePort === 'function' ? sys.freePort : freePort;
    this.dir = dir;
    this.stateFile = stateFile || null;
    this.idleMs = typeof idleMs === 'number' && idleMs > 0 ? idleMs : IDLE_STOP_MS;
    this._log = typeof log === 'function' ? log : () => {};
    this._onChange = typeof onChange === 'function' ? onChange : () => {};
    this.state = 'off';
    this.error = null;
    this.child = null;
    this.port = 0;
    this.secret = null;
    this._verify = null;
    this._verifyResult = null;
    this._starting = null;
    this._startingChild = null;
    this._gen = 0;
    this._autoRestarts = 1;
    this._queue = Promise.resolve();
    this._busy = 0;
    this._idleTimer = null;
    this._tail = null;
    this._intentional = new WeakSet();
    // A private agent: never keep-alive, and never the global agent, which a
    // proxy setting in the environment could otherwise reach.
    this._agent = new http.Agent({ keepAlive: false });
  }

  snapshot() {
    return { state: this.state, error: this.error };
  }

  _set(state, error = null) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    try {
      this._onChange(this.snapshot());
    } catch { /* a listener fault must not break the engine */ }
  }

  _say(line) {
    try {
      this._log(line);
    } catch { /* logging a fault must never raise one */ }
  }

  // Every file against its pin, the manifest against the pins, and no file in
  // the folder that is not pinned. A pass stands until the app restarts. A
  // failure stands until voice input is turned off (stop drops it), so a
  // push-to-talk press does not hash the files again, but turning voice off
  // and on checks them afresh.
  verify() {
    if (!this._verify && !voiceSupported(this._platform)) {
      this._verify = Promise.resolve({ ok: false, error: UNSUPPORTED_OS });
    }
    if (!this._verify) {
      this._verify = verifyEngineDir(this.dir, this._pins).then(
        (n) => {
          this._say('engine files verified (' + n + ' files)');
          return { ok: true };
        },
        (e) => {
          const error = safeLine(e && e.message) || 'the voice engine files could not be verified';
          this._say('engine files failed verification: ' + error);
          return { ok: false, error };
        }
      ).then((r) => {
        this._verifyResult = r;
        return r;
      });
    }
    return this._verify.then((r) => {
      if (!r.ok) this._set('failed', r.error);
      return r;
    });
  }

  // Starts the engine if it is not running. Concurrent callers share one
  // start. Never rejects: resolves { ok: true } or { ok: false, error }.
  ensureStarted() {
    if (this.state === 'ready' && this.child) {
      this._touch();
      return Promise.resolve({ ok: true });
    }
    if (!this._starting) {
      const p = this._start(this._gen);
      this._starting = p;
      p.then(() => {
        if (this._starting === p) this._starting = null;
      });
    }
    return this._starting;
  }

  async _start(gen) {
    // 'starting' covers the file check too, unless that check already failed
    // this launch, in which case the answer is known and nothing flickers.
    if (!(this._verifyResult && !this._verifyResult.ok)) this._set('starting', null);
    const v = await this.verify();
    if (gen !== this._gen) return { ok: false, error: STOPPED };
    if (!v.ok) return v;
    let r = await this._attempt(gen);
    // One automatic restart per launch, on a fresh port. A start that fails
    // before ready is most often the chosen port being taken between picking it
    // and the server binding it, whether the server exits or another program
    // is found holding the port.
    if (!r.ok && r.retry && gen === this._gen && this._autoRestarts > 0) {
      this._autoRestarts--;
      this._say('engine did not start; retrying once');
      r = await this._attempt(gen);
    }
    return { ok: r.ok, ...(r.ok ? {} : { error: r.error }) };
  }

  async _attempt(gen) {
    this._set('starting', null);
    const t0 = Date.now();
    let port;
    try {
      port = await this._freePort();
    } catch {
      return this._fail(gen, 'no free local port for the voice engine');
    }
    if (gen !== this._gen) return { ok: false, error: STOPPED };

    const secret = crypto.randomBytes(16).toString('hex');
    let child;
    try {
      child = this._spawn(path.join(this.dir, ENGINE_EXE), engineArgs({ model: path.join(this.dir, MODEL.name), port, secret }), {
        cwd: this.dir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return this._fail(gen, 'the voice engine could not be started (' + safeLine((e && e.code) || 'spawn failed', 40) + ')');
    }
    this._startingChild = child;
    const tail = new StderrTail();
    const exited = this._watch(child, tail);
    this._writeState(child.pid);

    const r = await this._waitReady(child, exited, port, secret, t0 + START_TIMEOUT_MS, gen);
    if (this._startingChild === child) this._startingChild = null;
    // A stop during the start wins over whatever the start saw, including the
    // exit that the stop itself caused.
    if (gen !== this._gen) {
      tail.freeze();
      this._kill(child);
      return { ok: false, error: STOPPED };
    }
    if (r.kind === 'ready') {
      tail.freeze();
      // Kept only so the retained lines can be inspected; frozen, so it holds
      // nothing written after the engine became ready.
      this._tail = tail;
      this.child = child;
      this.port = port;
      this.secret = secret;
      this._set('ready', null);
      this._say('engine ready in ' + (Date.now() - t0) + ' ms (pid ' + child.pid + ')');
      this._touch();
      return { ok: true };
    }
    tail.freeze();
    if (r.kind === 'timeout') {
      this._kill(child);
      return this._fail(gen, 'the voice engine did not become ready within 20 s');
    }
    if (r.kind === 'impostor') {
      // Another program holds the port. It never received the secret; the
      // child cannot bind, so it is stopped, and one retry picks a new port.
      this._kill(child);
      const out = this._fail(gen, 'another program is listening on the voice engine port');
      out.retry = true;
      return out;
    }
    if (r.kind === 'unconfirmed') {
      this._kill(child);
      return this._fail(gen, 'could not confirm that the voice engine owns its local port');
    }
    const x = r.exit;
    if (x.error) return this._fail(gen, 'the voice engine could not be started (' + safeLine(x.error.code || 'spawn failed', 40) + ')');
    const out = this._fail(gen, exitReason(x.code, x.signal, x.lastLine));
    out.retry = !isPermanentExit(x.code);
    return out;
  }

  _fail(gen, error) {
    if (gen === this._gen) {
      this._set('failed', error);
      this._say('engine failed: ' + error);
    }
    return { ok: false, error };
  }

  // Wires the child's pipes and resolves when it is gone. stdout is read and
  // thrown away; stderr goes to the tail, which stops keeping anything once the
  // engine is ready.
  _watch(child, tail) {
    if (child.stdout) {
      child.stdout.on('data', () => {});
      child.stdout.on('error', () => {});
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => tail.push(chunk));
      child.stderr.on('error', () => {});
    }
    const exited = new Promise((resolve) => {
      let settled = false;
      const finish = (code, signal, error) => {
        if (settled) return;
        settled = true;
        tail.flush();
        resolve({ code, signal, error, lastLine: tail.frozen ? '' : tail.last() });
      };
      child.on('error', (e) => finish(null, null, e));
      child.on('close', (code, signal) => finish(code, signal, null));
      // close waits for the pipes; if something held them open, exit still ends it.
      child.on('exit', (code, signal) => {
        const t = setTimeout(() => finish(code, signal, null), 2000);
        if (t.unref) t.unref();
      });
    });
    exited.then((x) => this._onExit(child, x));
    return exited;
  }

  // Resolves { kind: 'ready' | 'exit' | 'timeout' | 'stopped' | 'impostor' |
  // 'unconfirmed' }. No request carrying the secret is sent until netstat shows
  // the child's own pid as the only listener on 127.0.0.1:<port>.
  async _waitReady(child, exited, port, secret, deadline, gen) {
    let gone = null;
    exited.then((x) => {
      gone = x;
    });
    for (;;) {
      if (gen !== this._gen) return { kind: 'stopped' };
      if (gone) return { kind: 'exit', exit: gone };
      if (Date.now() >= deadline) return { kind: 'timeout' };
      const out = await runNetstat(this._execFile);
      if (gen !== this._gen) return { kind: 'stopped' };
      if (gone) return { kind: 'exit', exit: gone };
      if (out === null) return { kind: 'unconfirmed' };
      const pids = listenerPids(out, port);
      if (pids.some((p) => p !== child.pid)) return { kind: 'impostor' };
      if (pids.length) break;
      await Promise.race([sleep(HEALTH_POLL_MS), exited]);
    }
    for (;;) {
      if (gen !== this._gen) return { kind: 'stopped' };
      if (gone) return { kind: 'exit', exit: gone };
      if (Date.now() >= deadline) return { kind: 'timeout' };
      const status = await this._getStatus(port, '/' + secret + '/health', 1000);
      if (gen !== this._gen) return { kind: 'stopped' };
      if (gone) return { kind: 'exit', exit: gone };
      if (status === 200) return { kind: 'ready' };
      await Promise.race([sleep(HEALTH_POLL_MS), exited]);
    }
  }

  _onExit(child, x) {
    this._clearStateFile(child.pid);
    if (this._intentional.has(child) || child !== this.child) return;
    // The running engine died on its own.
    this.child = null;
    this.port = 0;
    this.secret = null;
    this._clearIdle();
    const reason = x.error
      ? 'the voice engine stopped (' + safeLine(x.error.code || 'error', 40) + ')'
      : exitReason(x.code, x.signal, '');
    this._set('failed', reason);
    this._say('engine exited: ' + reason);
    if (this._autoRestarts > 0 && !isPermanentExit(x.code)) {
      this._autoRestarts--;
      this._say('engine restarting once after an unexpected exit');
      this.ensureStarted();
    }
  }

  _kill(child) {
    this._intentional.add(child);
    try {
      child.kill();
    } catch { /* already gone */ }
  }

  // Transcribes one utterance. pcm16 is 16 kHz mono 16-bit PCM. Requests run
  // one at a time, and each has 20 s from the moment it is asked for, start-up
  // and queueing included. Resolves { ok: true, text } or { ok: false, error };
  // text is empty when the engine only echoed the prompt. Never rejects.
  transcribe(pcm16, { prompt } = {}) {
    const gen = this._gen;
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const run = () => this._transcribeNow(pcm16, typeof prompt === 'string' ? prompt : '', gen, deadline);
    const p = this._queue.then(run, run);
    this._queue = p.then(() => {}, () => {});
    return p;
  }

  async _transcribeNow(pcm16, prompt, gen, deadline) {
    let wav;
    try {
      wav = buildWav(pcm16, 16000);
    } catch {
      return { ok: false, error: 'the recording was not 16-bit PCM audio' };
    }
    if (gen !== this._gen) return { ok: false, error: STOPPED };
    this._busy++;
    let timer = null;
    try {
      const left = Math.max(0, deadline - Date.now());
      const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), left);
      });
      const started = await Promise.race([this.ensureStarted(), expired]);
      clearTimeout(timer);
      if (gen !== this._gen) return { ok: false, error: STOPPED };
      if (!started) return this._requestFailed({ code: 'ETIMEDOUT' });
      if (!started.ok) return { ok: false, error: started.error };
      // Taken together, now: if the engine died in between, there is no port
      // and no secret, and the request must fail rather than go anywhere else.
      const port = this.port;
      const secret = this.secret;
      if (!this.child || !port || !secret) return this._requestFailed({ code: 'ECONNRESET' });
      const { body, contentType } = buildMultipart(
        [['response_format', 'json'], ['temperature', '0.0'], ['prompt', prompt]],
        { name: 'file', filename: 'a.wav', type: 'audio/wav', data: wav }
      );
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this._requestFailed({ code: 'ETIMEDOUT' });
      const res = await this._post(port, '/' + secret + '/inference', body, contentType, remaining);
      const out = inferenceResult(res.status, res.body, prompt);
      if (!out.ok) this._say('transcription failed: ' + out.error);
      return out;
    } catch (e) {
      if (gen !== this._gen) return { ok: false, error: STOPPED };
      return this._requestFailed(e);
    } finally {
      clearTimeout(timer);
      this._busy--;
      if (this.child) this._touch();
    }
  }

  _requestFailed(e) {
    const error = requestError(e);
    this._say('transcription failed: ' + error);
    return { ok: false, error };
  }

  _getStatus(port, p, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const settle = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', agent: this._agent }, (res) => {
        res.resume();
        settle(res.statusCode || 0);
      });
      req.setTimeout(timeoutMs, () => req.destroy());
      req.on('error', () => settle(0));
      req.end();
    });
  }

  _post(port, p, body, contentType, timeoutMs) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: p,
          method: 'POST',
          agent: this._agent,
          headers: { 'Content-Type': contentType, 'Content-Length': body.length },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > RESPONSE_MAX) {
              req.destroy(Object.assign(new Error('response too large'), { code: 'ERESPONSE' }));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) });
          });
          res.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
        }
      );
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(body);
    });
  }

  _touch() {
    this._clearIdle();
    this._idleTimer = setTimeout(() => this._idleStop(), this.idleMs);
    if (this._idleTimer.unref) this._idleTimer.unref();
  }

  _clearIdle() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = null;
  }

  _idleStop() {
    this._idleTimer = null;
    if (this._busy > 0 || this._starting) {
      this._touch();
      return;
    }
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.port = 0;
    this.secret = null;
    this._kill(child);
    this._clearStateFile(child.pid);
    this._set('idle', null);
    const quiet = this.idleMs >= 60000 ? Math.round(this.idleMs / 60000) + ' idle minutes' : Math.round(this.idleMs / 1000) + ' idle seconds';
    this._say('engine stopped after ' + quiet);
  }

  // Stops the engine now and forgets its pid. Anything queued or starting gives
  // up. A failed file check still shows as failed, but its cached result is
  // dropped, so the next turn-on checks the files again: turning voice off and
  // on is the retry the settings line offers, and a DLL that antivirus
  // quarantined and then restored must not need a restart. Anything else
  // becomes 'off', and the next ensureStarted tries again.
  stop() {
    this._gen++;
    this._clearIdle();
    const children = [this.child, this._startingChild].filter(Boolean);
    this.child = null;
    this._startingChild = null;
    this._starting = null;
    this.port = 0;
    this.secret = null;
    for (const c of children) this._kill(c);
    this._removeStateFile();
    if (this._verifyResult && !this._verifyResult.ok) {
      this._set('failed', this._verifyResult.error);
      this._verify = null;
      this._verifyResult = null;
    } else this._set('off', null);
    if (children.length) this._say('engine stopped');
  }

  _writeState(pid) {
    if (!this.stateFile || !pid) return;
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify({ pid }));
    } catch (e) {
      this._say('could not record the engine pid (' + safeLine((e && e.code) || 'error', 40) + ')');
    }
  }

  _removeStateFile() {
    if (!this.stateFile) return;
    try {
      fs.unlinkSync(this.stateFile);
    } catch { /* not there */ }
  }

  // Removes the pid record only if it still names this pid, so an old child's
  // late exit cannot erase the record of the one that replaced it.
  _clearStateFile(pid) {
    if (!this.stateFile) return;
    try {
      const rec = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (rec && rec.pid === pid) fs.unlinkSync(this.stateFile);
    } catch { /* not there or unreadable */ }
  }

  // A whisper-server.exe left running by a crash or an unclean quit keeps its
  // exe and DLLs open, which can stop an update from replacing them. At start
  // the recorded pid is killed if, and only if, tasklist shows it is still
  // whisper-server.exe; a pid reused by any other process is left alone. The
  // record is removed either way. Resolves { reaped, pid }; never rejects.
  reapOrphan() {
    let pid = null;
    try {
      const rec = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      pid = rec ? rec.pid : null;
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) this._removeStateFile();
      return Promise.resolve({ reaped: false, pid: null });
    }
    const ours = () => [this.child, this._startingChild].some((c) => c && c.pid === pid);
    const finish = (reaped) => {
      if (!ours()) {
        if (Number.isInteger(pid)) this._clearStateFile(pid);
        else this._removeStateFile();
      }
      return { reaped, pid };
    };
    // No engine ever ran on an OS without one, and tasklist does not exist
    // there: the record is dropped, never acted on.
    if (!voiceSupported(this._platform)) return Promise.resolve(finish(false));
    if (!Number.isInteger(pid) || pid <= 0 || ours()) return Promise.resolve(finish(false));
    const tasklist = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tasklist.exe');
    return new Promise((resolve) => {
      this._execFile(tasklist, ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
        if (err || !isEngineTask(stdout, pid) || ours()) {
          resolve(finish(false));
          return;
        }
        try {
          this._killPid(pid);
          this._say('stopped a leftover voice engine (pid ' + pid + ')');
          resolve(finish(true));
        } catch (e) {
          this._say('could not stop a leftover voice engine (pid ' + pid + ', ' + safeLine((e && e.code) || 'error', 40) + ')');
          resolve(finish(false));
        }
      });
    });
  }
}

module.exports = {
  VoiceEngine,
  ENGINE_EXE,
  ENGINE_DLLS,
  RUNTIME_DLLS,
  MODEL,
  MANIFEST,
  REQUIRED_FILES,
  X64,
  buildWav,
  buildMultipart,
  engineArgs,
  exitReason,
  isPermanentExit,
  buildPrompt,
  isPromptEcho,
  inferenceResult,
  requestError,
  isEngineTask,
  StderrTail,
  peMachine,
  isPlainName,
  PINS,
  folderProblem,
  listenerPids,
  manifestNames,
  entryProblem,
  fileProblem,
  safeLine,
  sha256Hex,
  verifyEngineDir,
};
