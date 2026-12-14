// A streamed chat completion, read into the shape a non-streamed one returns.
//
// WHY STREAM. The Custom API engine used to send stream: false and give each
// request one deadline for the whole answer. A deadline on the whole answer is
// a cap on its LENGTH, and on a slow model a short one: the local model writes
// 6 to 7 tokens a second, so 180 seconds was about 1,150 tokens, and in the
// 3.1.0 eval 25 of 159 requests were cut off at exactly that point while they
// were still writing - then sent again, to be cut off again. Streamed, the
// provider shows it is alive with every token, so a request is bounded by
// SILENCE instead: how long before the answer begins, how long it may pause
// once it has, and a generous cap on the whole.
//
// This module owns the wire and nothing else: the fetch, those three limits,
// the server-sent events, and the assembly of their deltas into the one
// message a non-streamed completion carries ({ choices: [{ message,
// finish_reason }], usage, timings }), so everything downstream reads the shape
// it always read. What a failure MEANS - retried or not, handed to the model or
// not, what the operator is told - stays with the caller (the request loop in
// Assistant._runCustomTurn), where the rest of those rules live.
'use strict';

// A provider that refuses the streamed form says so with a 400 or a 422 whose
// message names the field it did not accept. "upstream" is not "stream": the
// word has to stand on its own (stream, streaming, stream_options).
const STREAM_REFUSAL = /(^|[^a-z])stream(ing)?([^a-z]|$)|include_usage/i;
function refusesStreaming(status, detail) {
  return (status === 400 || status === 422) && STREAM_REFUSAL.test(String(detail || ''));
}

// What a provider SAID about a request it rejected, for refusesStreaming: its
// message and, for a validation error in the FastAPI shape (vLLM and others),
// the field path and message of each item. Never the item's `input`, nor the
// input_value pydantic quotes in its own text: those echo the request back,
// and every streamed request has "stream" in it, so a rejection of anything
// at all would read as a refusal to stream.
function refusalText(data) {
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') parts.push(data.error.message);
  else if (typeof data.error === 'string') parts.push(data.error);
  if (typeof data.message === 'string') parts.push(data.message);
  const detail = data.detail;
  if (typeof detail === 'string') parts.push(detail);
  for (const item of Array.isArray(detail) ? detail : detail && typeof detail === 'object' ? [detail] : []) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.loc)) parts.push(item.loc.join('.'));
    if (typeof item.msg === 'string') parts.push(item.msg);
  }
  return parts.join('\n').replace(/input_value=.*?(?=, input_type=|$)/gm, '');
}

// THE RUNTIME'S OWN LIMIT. Node's fetch (undici, in Electron's main process as
// in Node) ends a connection that has been wholly silent for 300 seconds: no
// headers yet (UND_ERR_HEADERS_TIMEOUT, from fetch) or no byte of the body
// for that long (UND_ERR_BODY_TIMEOUT, from a read). Either one is the
// provider saying nothing, and is reported as the limit here that covers
// silence, with the time it really took - never as a dropped connection,
// which is retried at every effort, where each retry of a request that was
// thinking can be billed as a full generation. A keep-alive is a byte, so a
// provider that sends them is held only to the limits here.
function runtimeTimeout(err) {
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 4; e = e.cause, depth++) {
    if (e.code === 'UND_ERR_HEADERS_TIMEOUT' || e.code === 'UND_ERR_BODY_TIMEOUT') return e.code;
  }
  return null;
}

// How long the rest of a stream may take once its finish reason has come.
// Only the usage and [DONE] follow it, and providers send those at once. A
// server that holds the connection open after its last word must not cost a
// whole pause limit on every step, and the answer it already sent is kept.
const FINISH_TAIL_MS = 15000;

// An answer that turns out not to be an event stream is kept to be read whole,
// as the plain request read it, up to this much. The largest plain answer is
// a small fraction of it.
const WHOLE_BODY_MAX = 16 * 1024 * 1024;

// THE EVENT STREAM, as providers actually send it: "data:" lines, events
// separated by a blank line, ":" comments as keep-alives (DeepSeek sends them
// while a request waits). Two departures from the letter of the format, both
// from real servers. llama.cpp reports a failure after the stream has begun on
// a line of its own ("error: {...}"), a field the standard would ignore, so it
// is read as an error event. And an event whose closing blank line never came
// is still read at the end, because a server that closes straight after its
// last line has still sent that line. A line that is not a field at all but
// starts like a JSON object is handed to `onStray`: some gateways write a
// failure into the stream as a bare JSON error, with no "data:" before it.
function sseParser(onEvent, onStray = null) {
  let buf = '';
  let data = [];
  let type = '';
  let pending = false;
  const dispatch = () => {
    if (pending) onEvent({ type: type || 'message', data: data.join('\n') });
    data = [];
    type = '';
    pending = false;
  };
  const line = (text) => {
    if (text === '') { dispatch(); return; }
    if (text[0] === ':') return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (field === 'data') { data.push(value); pending = true; }
    else if (field === 'event') type = value;
    else if (field === 'error') { data.push(value); pending = true; type = 'error'; }
    else if (onStray && text[0] === '{') onStray(text);
  };
  return {
    push(text) {
      buf += text;
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buf);
        if (!m) break;
        // A lone \r at the very end may be the first half of a \r\n split
        // across two network reads; the next piece decides.
        if (m[0] === '\r' && m.index === buf.length - 1) break;
        line(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    },
    end() {
      if (buf) line(buf.replace(/\r$/, ''));
      buf = '';
      dispatch();
    },
  };
}

// THE DELTAS, assembled into one message.
//
// Text, and the provider's reasoning (reasoning_content: DeepSeek, llama.cpp),
// are concatenated in order. Tool calls arrive in pieces keyed by `index`: the
// first piece of a call carries its id and name, the rest carry more of the
// arguments string, and several calls interleave by index. A provider that
// sends no index (some gateways send each call whole) is read by id: a new id
// is a new call, and a piece with no id continues the last one. The id and the
// name are taken once, from the first piece that has them, because some
// servers repeat the name on every piece and concatenating it would call a
// tool that does not exist.
//
// The index and the order are not trusted over what a piece plainly says,
// because gateways that re-number calls exist and a merge is silent: the
// second call's name is lost and its arguments run into the first's as JSON
// nothing can parse. So a piece whose id differs from the call it would join
// starts a new call, whatever its index; and a piece with no id that names a
// tool starts one when the call it would join has a name already and either
// names another tool or has whole arguments and is being given more. A server
// that repeats the name on every piece of ONE call does neither: the name is
// the same, and the arguments are not whole until its last piece.
//
// Only reasoning_content is carried back on the message, as the non-streamed
// reader did: it is the field DeepSeek requires back whole while tools are in
// play. A provider's `reasoning` field still counts as the answer having
// begun, because it is the model visibly working.
function assembler() {
  let content = '';
  let reasoning = '';
  const calls = [];
  const byIndex = new Map();
  let finish = null;
  let usage = null;
  let timings = null;
  let head = null;
  let sawChoice = false;
  const whole = (text) => { try { JSON.parse(text); return true; } catch { return false; } };
  const addCalls = (pieces) => {
    for (const d of pieces) {
      if (!d || typeof d !== 'object') continue;
      const index = Number.isInteger(d.index) ? d.index : null;
      const id = typeof d.id === 'string' ? d.id : '';
      const fn = d.function && typeof d.function === 'object' ? d.function : null;
      const name = fn && typeof fn.name === 'string' ? fn.name : '';
      const more = !!fn && (typeof fn.arguments === 'string' ? fn.arguments.trim() !== '' : !!fn.arguments && typeof fn.arguments === 'object');
      let call = index !== null ? byIndex.get(index) : calls[calls.length - 1];
      if (call && id && call.id && id !== call.id) call = null;
      else if (call && !id && name && call.name && (name !== call.name || (more && whole(call.args)))) call = null;
      if (!call) {
        call = { id: '', type: 'function', name: '', args: '' };
        calls.push(call);
        if (index !== null) byIndex.set(index, call);
      }
      if (id && !call.id) call.id = id;
      if (typeof d.type === 'string' && d.type) call.type = d.type;
      if (fn) {
        if (name && !call.name) call.name = name;
        if (typeof fn.arguments === 'string') call.args += fn.arguments;
        else if (fn.arguments && typeof fn.arguments === 'object') call.args += JSON.stringify(fn.arguments);
      }
    }
  };
  return {
    // Whether this chunk carried any of the answer itself - text, reasoning, a
    // tool call or the finish - as against a bare role line or the usage.
    add(chunk) {
      if (!chunk || typeof chunk !== 'object') return false;
      if (!head) head = chunk;
      if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
      if (chunk.timings && typeof chunk.timings === 'object') timings = chunk.timings;
      let answer = false;
      for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
        if (!choice || typeof choice !== 'object') continue;
        if (choice.index != null && choice.index !== 0) continue;
        sawChoice = true;
        const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
        if (typeof delta.content === 'string' && delta.content) { content += delta.content; answer = true; }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) { reasoning += delta.reasoning_content; answer = true; }
        if (typeof delta.reasoning === 'string' && delta.reasoning) answer = true;
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) { addCalls(delta.tool_calls); answer = true; }
        if (choice.finish_reason) { finish = choice.finish_reason; answer = true; }
      }
      return answer;
    },
    finished() { return finish !== null; },
    result() {
      const message = { role: 'assistant', content: content || null };
      if (reasoning) message.reasoning_content = reasoning;
      if (calls.length) {
        message.tool_calls = calls.map((c) => ({ ...(c.id ? { id: c.id } : {}), type: c.type, function: { name: c.name, arguments: c.args } }));
      }
      const data = {
        id: head && head.id, object: 'chat.completion', created: head && head.created, model: head && head.model,
        // No choice at all is what a non-streamed answer with an empty choices
        // array looked like, and it keeps its old ending: no assistant message.
        choices: sawChoice ? [{ index: 0, message, finish_reason: finish }] : [],
      };
      if (usage) data.usage = usage;
      if (timings) data.timings = timings;
      return data;
    },
  };
}

// A failure the provider reported inside the stream, as the status and the
// message a non-streamed error answer would have carried. A code that is an
// HTTP status is used as one (llama.cpp sends 400 for a prompt over its
// context); anything else is a server fault.
// An error event whose data is plain text rather than JSON is its own message.
function streamError(payload) {
  const inner = payload && typeof payload.error === 'object' && payload.error ? payload.error : payload && typeof payload === 'object' ? payload : {};
  const message = typeof inner.message === 'string' && inner.message ? inner.message
    : payload && typeof payload.error === 'string' ? payload.error
    : typeof payload === 'string' && payload.trim() ? payload.trim().slice(0, 500)
    : 'the provider reported an error partway through its answer';
  const code = Number(inner.code != null ? inner.code : inner.status);
  return { status: code >= 400 && code <= 599 ? code : 500, message };
}

function deadlineError(kind, ms) {
  const err = new Error(`the ${kind} deadline of ${ms} ms passed`);
  err.name = 'TimeoutError';
  err.deadline = kind;
  err.ms = ms;
  return err;
}

function cutError(cause) {
  const why = cause ? (cause.cause && cause.cause.message) || cause.message || String(cause) : '';
  const err = new Error(why || 'the stream closed early', cause ? { cause } : undefined);
  err.name = 'StreamCutError';
  err.cut = true;
  return err;
}

// One request, streamed. Resolves with { ok, status, headers, data, streamed }
// - data is the assembled completion, or the parsed JSON of an answer that did
// not come as a stream (an error, or a provider that ignored stream: true) -
// or, for a 2xx body that is neither an event stream nor JSON, with
// `unreadable` set: the caller takes that as a refusal of the streamed form.
// Rejects with:
//   - whatever ended the caller's own `signal` (Stop, the run watchdog);
//   - a TimeoutError whose `deadline` is 'first-output' (the answer had not
//     begun within firstOutputMs of the request going out), 'idle' (it had
//     begun, then nothing of it arrived for idleMs) or 'total' (still
//     arriving after totalMs), with `ms` the limit that ran out - or, when the
//     runtime's own silence limit ended it first (see runtimeTimeout), the
//     time the silence really lasted;
//   - a StreamCutError (`cut`) when the connection dropped or closed before
//     the answer was complete;
//   - anything fetch itself throws before an answer arrives.
// `onBytes` is called for every piece read, keep-alives included: the caller
// keeps its own watchdog quiet with it.
async function requestStream(url, init, { signal = null, firstOutputMs, idleMs, totalMs, onBytes = () => {} } = {}) {
  const own = new AbortController();
  const sentAt = Date.now();
  let hit = null;
  let idleTimer = null;
  let begun = false;
  let lastAnswerAt = 0;
  const arm = (kind, ms) => {
    const t = setTimeout(() => {
      if (hit || own.signal.aborted) return;
      hit = deadlineError(kind, ms);
      own.abort(hit);
    }, ms);
    // Never what holds the process open, like AbortSignal.timeout and the
    // run watchdog: a request in flight has its socket for that.
    t.unref?.();
    return t;
  };
  // From the moment the request goes out, not from the first byte: a
  // keep-alive while the provider queues the request is not the answer, and
  // a provider that only ever sends keep-alives must still be given up on.
  const firstTimer = arm('first-output', firstOutputMs);
  const totalTimer = arm('total', totalMs);
  const both = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  // The runtime's silence limit, when it is what ended the request, as the
  // limit here that covers the same silence: the answer never began, or it
  // began and then nothing more of it came. Timed from what was really seen.
  const silence = (err) => {
    if (!runtimeTimeout(err)) return null;
    const quiet = begun ? deadlineError('idle', Date.now() - lastAnswerAt) : deadlineError('first-output', Date.now() - sentAt);
    quiet.cause = err;
    return quiet;
  };
  // The caller's own abort is the caller's to report, and a limit that ran out
  // is reported as that limit, whatever shape the abort took on the way out.
  const fail = (err) => (signal && signal.aborted ? err : hit || silence(err) || err);
  try {
    let response;
    try {
      response = await fetch(url, { ...init, signal: both });
    } catch (err) {
      throw fail(err);
    }
    if (!response.ok || !response.body || typeof response.body.getReader !== 'function') {
      // An error answer: read exactly as the non-streamed request read it.
      let data;
      try { data = await response.json(); } catch (err) {
        if (both.aborted) throw fail(err);
        data = {};
      }
      return { ok: !!response.ok, status: response.status, headers: response.headers, data, streamed: false };
    }
    // Every 2xx body is read as it arrives, whatever content type it came
    // with: a gateway that labels its event stream application/json, or
    // sends none, still streams, and a provider that ignored stream: true and
    // labelled its whole answer text/event-stream still answered whole. What
    // the body IS decides: events are a stream, and a body with none in it
    // is read whole at the end, as the plain request read it.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const asm = assembler();
    let done = false;
    let failure = null;
    let events = 0;
    let answered = 0;
    let whole = '';
    const failWith = (payload) => { if (!done && !failure) failure = streamError(payload); };
    const parser = sseParser((ev) => {
      events++;
      whole = null;
      if (done || failure) return;
      if (ev.data.trim() === '[DONE]') { done = true; return; }
      let chunk;
      // A line that is not JSON carries nothing this can read, and the stream
      // goes on (a stream that never completes is caught below) - unless it
      // was an error event, whose text is the provider's own account of it.
      try { chunk = JSON.parse(ev.data); } catch {
        if (ev.type === 'error') failWith(ev.data);
        return;
      }
      if (ev.type === 'error' || (chunk && chunk.error)) { failWith(chunk); return; }
      if (asm.add(chunk)) {
        answered++;
        lastAnswerAt = Date.now();
        if (!begun) { begun = true; clearTimeout(firstTimer); }
      }
    }, (line) => {
      let stray = null;
      try { stray = JSON.parse(line); } catch { return; }
      if (stray && typeof stray === 'object' && stray.error) failWith(stray);
    });
    const take = (text) => {
      if (whole !== null) whole = whole.length + text.length > WHOLE_BODY_MAX ? null : whole + text;
      parser.push(text);
    };
    // The answer was complete when one of the limits here ran out after it:
    // the finish reason had come, and the server held the connection open
    // instead of closing it or sending [DONE]. The answer is kept, not thrown
    // away and asked for again.
    const complete = () => !!hit && !(signal && signal.aborted) && !failure && asm.finished();
    // STOP IS PROMPT. Cancelling the reader settles a read in flight at once,
    // whatever the body is doing; fetch's own abort usually gets there too,
    // but this does not depend on it.
    const stopReading = () => { reader.cancel(both.reason).catch(() => {}); };
    both.addEventListener('abort', stopReading, { once: true });
    try {
      while (!done && !failure) {
        if (both.aborted) { if (complete()) break; throw fail(both.reason); }
        let piece;
        try {
          piece = await reader.read();
        } catch (err) {
          if (complete()) break;
          throw fail(both.aborted || runtimeTimeout(err) ? err : cutError(err));
        }
        if (both.aborted) { if (complete()) break; throw fail(both.reason); }
        if (piece.done) break;
        onBytes();
        const before = answered;
        take(typeof piece.value === 'string' ? piece.value : decoder.decode(piece.value, { stream: true }));
        // THE PAUSE LIMIT counts from the last piece OF THE ANSWER, not from
        // the last byte: a keep-alive after the answer has begun says the
        // connection is up, not that the answer is moving, and a stream that
        // stalled behind keep-alives would otherwise run on to the cap on the
        // whole and be reported as still arriving. Once the finish reason is
        // in, only the usage and [DONE] are left, and they get FINISH_TAIL_MS.
        if (answered !== before && !done && !failure) {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = arm('idle', asm.finished() ? Math.min(idleMs, FINISH_TAIL_MS) : idleMs);
        }
      }
      if (!done && !failure) {
        take(decoder.decode());
        parser.end();
      }
    } finally {
      both.removeEventListener('abort', stopReading);
    }
    // Whatever is left after [DONE] or an error is not read: a server that
    // holds the stream open past its own end must not hold the request too.
    if (done || failure || hit) reader.cancel().catch(() => {});
    if (failure) {
      return { ok: false, status: failure.status, headers: response.headers, data: { error: { message: failure.message } }, streamed: true };
    }
    if (!events) {
      // No event in the whole body: an answer sent whole, or a failure written
      // as a bare JSON error, read as the plain request would have read them.
      // Anything else - empty, a page of HTML, a line per chunk with no
      // "data:" - is not a form this reader can read, and the caller sends the
      // plain request instead.
      let body = null;
      try { body = JSON.parse(whole); } catch {}
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        if (body.error && !Array.isArray(body.choices)) {
          const e = streamError(body);
          return { ok: false, status: e.status, headers: response.headers, data: { error: { message: e.message } }, streamed: false };
        }
        return { ok: true, status: response.status, headers: response.headers, data: body, streamed: false };
      }
      return { ok: true, status: response.status, headers: response.headers, data: {}, streamed: true, unreadable: true };
    }
    // Complete means the provider said so: [DONE], or a finish reason. A stream
    // that simply stopped without either was cut off, even when the socket
    // closed cleanly, and half an answer must not be read as the whole one.
    if (!done && !asm.finished()) throw cutError(null);
    return { ok: true, status: response.status, headers: response.headers, data: asm.result(), streamed: true };
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

module.exports = { requestStream, refusesStreaming, refusalText, runtimeTimeout, sseParser, assembler, FINISH_TAIL_MS };
