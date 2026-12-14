'use strict';
// Phone control: pairing, status and the remote's events.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ---- phone control (begin)
// The Phone switch on a Claude conversation (src/phone.js holds the link). It
// is drawn for the profile on screen when its engine is Claude, and for no
// other engine: Codex and the Custom API get no switch, except that a link
// still on stays visible, so it can always be turned off. When the profile's
// Claude account cannot open a Remote Control session, the line under the
// header says why instead of the switch quietly going missing.
//
// What the phone sends arrives on phone-event in the ONE window that shows the
// assistant, and takes the same path as a message typed here: drawn in the
// chat (tagged as from the phone), then sent, or queued behind a busy run.
let phoneSeq = 0;
let phoneShown = null; // { pid, status } the switch shows now
let phoneChain = Promise.resolve(); // messages from the phone, one at a time, in order

function phoneTip(v) {
  const base = 'Continue this conversation from the Claude mobile app (Code tab, Remote Control). While Phone is on, this conversation, tool results included, is stored in your claude.ai account.';
  return v && v.gov ? base + ' Tenant data in this conversation, including tool results and the context Microsoft Dev Console adds to each message, is stored there too.' : base;
}

async function phoneRender() {
  const btn = $('asst-phone');
  const line = $('asst-phone-line');
  if (!btn || !line) return;
  const pid = state && state.profile ? state.profile.id : null;
  const seq = ++phoneSeq;
  const hide = () => { btn.hidden = true; line.hidden = true; phoneShown = null; };
  if (!pid) return hide();
  let v = null;
  try { v = await window.cockpit.phoneState(pid); } catch { v = null; }
  if (seq !== phoneSeq) return; // a newer draw is on its way
  if (!v || v.profileId !== pid) return hide();
  // Off, the switch is for Claude conversations only. On, it shows whatever
  // the engine, so a link is never left running with no way to end it.
  if (currentEngine() !== 'claude' && v.status !== 'on' && v.status !== 'connecting') return hide();
  const status = v.status === 'on' || v.status === 'connecting' ? v.status : 'off';
  btn.hidden = false;
  btn.classList.toggle('on', status === 'on');
  btn.classList.toggle('connecting', status === 'connecting');
  btn.setAttribute('aria-pressed', status === 'off' ? 'false' : 'true');
  btn.disabled = status === 'off' && v.available === false;
  btn.title = phoneTip(v);
  const text = status === 'on' ? 'Phone on: continue in the Claude app, Code tab, session "' + String(v.title || 'this conversation') + '".'
    : status === 'connecting' ? 'Phone: connecting to claude.ai...'
    : v.available === false ? String(v.why || 'Phone is not available for this Claude account.')
    : String(v.reason || '');
  line.textContent = text;
  line.hidden = !text;
  phoneShown = { pid, status };
}

// A line in the chat about the link (on, off, lost). Only in a conversation
// already drawn: one that is not is read from main when it is shown.
function phoneMark(pid, text) {
  const c = convos.get(convoKey(pid, 'claude'));
  if (!c || !c.loaded || c.resyncing) return;
  const d = document.createElement('div');
  d.className = 'phone-mark';
  d.textContent = text;
  c.el.appendChild(d);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}

// A message typed on the phone, sent the way sendAsst sends one. The payload
// carries no model, effort or mode, so main runs it on the profile's own silo
// (silos.sendSettings), queued or not, and phoneMsg is the id main checks
// before it marks the turn as from the phone.
async function phoneSend(ev) {
  const pid = ev.profileId;
  const engine = 'claude';
  const c = getConvo(pid, engine);
  // Drawn below the conversation so far, never above it: a conversation not
  // drawn yet is read first, as showing it would.
  while (c.resyncing) await c.resyncDone;
  if (!c.loaded || c.stale) { try { await loadHistory(pid, engine); } catch {} }
  const attachments = Array.isArray(ev.attachments) ? ev.attachments : [];
  const text = String(ev.text || '');
  const payload = { profileId: pid, engine, text: text || 'Take a look at what I attached.', phoneMsg: String(ev.id || ''), attachments };
  const attachNote = attachments.length ? '\n\n' + attachments.map((a) => '[attached: ' + a.name + ']').join('\n') : '';
  const onScreen = pid === activePid && engine === activeEngine;
  const wrap = addMsg(pid, 'user', text + attachNote, engine).parentElement;
  markDictated(wrap, 'from the phone');
  // Behind anything already queued, as a typed message would be: a phone
  // message never overtakes one typed at the PC.
  if (c.busy || c.queue.length) {
    payload.queued = true;
    const item = { payload, wrap };
    markQueued(pid, c, item);
    c.queue.push(item);
    if (onScreen) scrollLog();
    // Nothing is running, so no run's end will drain this queue: drain it now.
    // A typed message left waiting ahead goes first, in the order typed, and
    // this one follows when that run is done (see drainQueue).
    if (!c.busy) drainQueue(pid, engine);
    return;
  }
  c.inflight = { payload, wrap };
  c.curBubble = null;
  c.sawText = false;
  setBusy(pid, true, engine);
  startThinking(pid, undefined, engine);
  if (onScreen) scrollLog();
  window.cockpit.assistantSend(payload);
}

// Stop pressed on the phone: what the Stop button does, for that conversation.
function phoneStop(pid, engine) {
  stopThinking(pid, engine);
  clearQueue(pid, engine);
  const c = convos.get(convoKey(pid, engine));
  if (c && c.mainBusy) setBusy(pid, false, engine);
  window.cockpit.assistantStop(pid, engine);
}

// A card answered on the phone closes here, saying so. main answered it through
// the same call a click makes; a click arriving later finds it resolved.
function phoneAnswered(ev) {
  const engine = ev.engine || 'claude';
  const c = convos.get(convoKey(ev.profileId, engine));
  if (!c) return;
  const card = findApprovalCard(c, ev.id);
  if (!card || card.classList.contains('resolved')) return;
  card.classList.add('resolved');
  const actions = card.querySelector('.ap-actions');
  if (actions) actions.remove();
  for (const el of card.querySelectorAll('textarea, input')) el.disabled = true;
  const ok = ev.approved === true && !ev.refused;
  const v = document.createElement('div');
  v.className = 'ap-verdict ' + (ok ? 'approved' : 'rejected');
  v.textContent = ev.refused ? 'Refused: the low-risk agreement ended' : ok ? 'Approved on the phone' : 'Rejected on the phone';
  card.appendChild(v);
  // The card may belong to a profile that is not on screen, whose row in the
  // profile switcher said it was waiting.
  profileRunRender();
  if (c.busy) startThinking(ev.profileId, undefined, engine);
}

window.cockpit.onPhoneEvent((ev) => {
  if (!ev || !ev.profileId) return;
  if (ev.type === 'state') {
    if (ev.said) phoneMark(ev.profileId, String(ev.said));
    if (state && state.profile && state.profile.id === ev.profileId) phoneRender();
  } else if (ev.type === 'message') {
    // The page says it took the message, or why not by the error's class;
    // phone control tells the phone either way.
    const ack = (ok, err) => { try { window.cockpit.phoneAck(ev.profileId, String(ev.id || ''), ok, ok ? '' : String((err && err.name) || 'Error')); } catch {} };
    phoneChain = phoneChain.then(() => phoneSend(ev)).then(() => ack(true), (err) => ack(false, err));
  } else if (ev.type === 'stop') {
    phoneStop(ev.profileId, ev.engine || 'claude');
  } else if (ev.type === 'approval') {
    phoneAnswered(ev);
  }
});
// After the page's own state handler, which sets the engine select, so the
// switch follows a profile or engine change. And once at load, for a popout
// whose first push came before it was listening.
window.cockpit.onState(() => setTimeout(phoneRender, 0));
window.cockpit.getState().then(() => setTimeout(phoneRender, 50)).catch(() => {});
$('asst-phone').addEventListener('click', async () => {
  const btn = $('asst-phone');
  const shown = phoneShown;
  // Turning it on is for a Claude conversation; turning it off always works.
  if (!shown || btn.disabled || (shown.status === 'off' && currentEngine() !== 'claude')) return;
  btn.disabled = true;
  // phoneSet resolves { error } when main refuses (another window, a profile
  // gone, a Codex conversation) or the link cannot start. That used to be
  // dropped, so the switch simply did nothing; it is shown now.
  let res = null;
  try { res = await window.cockpit.phoneSet(shown.pid, shown.status === 'off'); } catch (err) {
    res = { error: (err && err.message) || 'Phone could not be switched.' };
  }
  btn.disabled = false;
  if (res && res.error) $('asst-status').textContent = res.error;
  phoneRender();
});
// ---- phone control (end)
