'use strict';
// The assistant panel: the conversation, composer, engine and account
// pickers, playbooks, approval and question cards, low-risk agreements,
// attachments, usage-limit holds, past conversations and working notes.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ------------------------------------------------------------------ assistant

let asstOpen = false;
// Whether the chat follows new output, for the conversation on screen. Kept
// behind scrollLog (see there); nothing else reads or sets these.
let logPinned = true;
let logMissed = false; // output arrived while not following
let logLastTop = 0; // where the last scroll left the log, to tell up from down
// Each profile+engine pair is its own retained, independently-updating conversation.
// convos: `${profileId}:${engine}` -> { el, curBubble, busy, loaded, attention }
const convos = new Map();
// Find in this conversation (see the find bar, further down). Declared here,
// before anything can call showConvo or resetConvo, which clear it.
const FIND_MAX = 1000; // marks drawn at most, so a two-letter query stays cheap
const find = { query: '', hits: [], cur: -1, el: null, timer: null, refresh: null, fromSearch: false };
let activePid = null;
let activeEngine = 'claude';
let assistantEngineChosen = false;

function currentEngine() {
  const el = $('asst-engine');
  return engineOr(el && el.value);
}

// Every assistant setting is PER PROFILE, not app-wide: the engine, the model
// for each engine, effort, mode and the signed-in accounts. An operator is
// routinely on Sonnet in one tenant and Opus in another, or Auto-run on a build
// and Read-only on production, and one global choice made changing either
// profile silently change the other. Main holds each profile's silo and pushes
// the one for the profile on screen as state.assistantSettings (the Dashboard,
// the Centers and Mailboxes share one workspace silo). This page only shows
// that and reports changes; it keeps no copy of its own, so the popout and the
// dock always show the same values and a run uses exactly what was shown.
function shownSettings(pid = state && state.profile ? state.profile.id : null) {
  const s = state && state.assistantSettings;
  return s && pid && s.profileId === pid ? s : null;
}
function storedEngine(pid) {
  const s = shownSettings(pid);
  return s ? engineOr(s.engine, null) : null;
}
function rememberEngine(pid, provider) {
  if (pid && window.cockpit.assistantSettingsSet) window.cockpit.assistantSettingsSet(pid, { engine: provider });
}
function settingsSet(patch) {
  const pid = state && state.profile ? state.profile.id : null;
  if (pid && window.cockpit.assistantSettingsSet) window.cockpit.assistantSettingsSet(pid, patch);
}

// Adopt the shown profile's engine WITHOUT running the sign-in flow: that
// belongs to an explicit user choice, not to walking between tenants. Runs on
// every push, before the profile-switch showConvo/loadHistory below, which read
// the select, so the right transcript loads on the first paint. Returns true
// when the engine on screen changed.
//
// An engine the operator has just chosen is HELD until main's push shows it.
// The choice goes to main with a one-way send, so a push main built before it
// handled that send (one already on its way, or any push in between) still
// names the old engine. Following that push put the select back on Claude, and
// everything that read the select in that moment - the account list, a Sign in
// button, the onboarding - acted on Claude although the operator had picked
// Codex. The hold ends when a push for that profile shows the chosen engine,
// when the profile on screen changes, or after PENDING_ENGINE_MS if main never
// confirms (it refuses only a profile that no longer exists); main's value is
// then followed as usual.
const PENDING_ENGINE_MS = 5000;
let pendingEngine = null; // { pid, engine, timer }
function holdEngine(pid, engine) {
  if (pendingEngine) clearTimeout(pendingEngine.timer);
  pendingEngine = null;
  if (!pid) return;
  const hold = { pid, engine, timer: null };
  hold.timer = setTimeout(() => {
    if (pendingEngine !== hold) return;
    pendingEngine = null;
    followProfileEngine();
  }, PENDING_ENGINE_MS);
  pendingEngine = hold;
}
function applyProfileEngine(pid) {
  const el = $('asst-engine');
  if (!el || !pid || !shownSettings(pid)) return false;
  const want = storedEngine(pid);
  if (pendingEngine && (pendingEngine.pid !== pid || pendingEngine.engine === want)) {
    clearTimeout(pendingEngine.timer);
    pendingEngine = null;
  }
  const held = pendingEngine ? pendingEngine.engine : null;
  assistantEngineChosen = !!(held || want);
  const next = held || want || 'claude';
  if (el.value === next) { renderAssistantOnboarding(); return false; }
  el.value = next;
  renderModelSelect();
  renderAccountSelect();
  renderAssistantOnboarding();
  accountPopFollow();
  return true;
}
// Main's engine for the shown profile once a hold lapses without a push after
// it, drawn the way a push that moved the engine draws it.
function followProfileEngine() {
  if (!state || !state.profile) return;
  const pid = state.profile.id;
  if (!applyProfileEngine(pid)) return;
  if (asstOpen && activePid === pid) {
    showConvo(pid);
    loadHistory(pid);
    renderAsstWelcome();
  }
  renderLowrisk();
}

function convoKey(pid, engine) {
  return `${pid || ''}:${engineOr(engine)}`;
}

function getConvo(pid, engine = currentEngine()) {
  const provider = engineOr(engine);
  const key = convoKey(pid, provider);
  let c = convos.get(key);
  if (c) return c;
  const el = document.createElement('div');
  el.className = 'asst-convo';
  el.dataset.pid = pid;
  el.dataset.engine = provider;
  el.hidden = pid !== activePid || provider !== activeEngine;
  $('asst-log').appendChild(el);
  // queue: messages typed while a run is busy; they fire in order as runs finish.
  // draft: what is half-typed in the composer for THIS profile+engine, parked here
  // while another profile is on screen. See showConvo. draftDictated says that
  // draft came from voice, so it still goes out in Approve mode when it returns.
  c = { el, profileId: pid, engine: provider, curBubble: null, busy: false, loaded: false, attention: false, queue: [], inflight: null, draft: '', draftDictated: false };
  convos.set(key, c);
  return c;
}
function showConvo(pid, engine = currentEngine()) {
  const provider = engineOr(engine);
  // The composer is ONE textarea shared by every profile, so a half-written
  // message for one tenant was still sitting in the box after switching to
  // another - the wrong client's words in front of the wrong client's agent,
  // one Enter away from being sent. Clearing it instead would be safe but
  // throws away work every time you glance at another tenant. So the draft
  // travels with the conversation it belongs to.
  const input = $('asst-input');
  const switching = activePid !== pid || activeEngine !== provider;
  if (switching && activePid) {
    const prev = convos.get(convoKey(activePid, activeEngine));
    // The dictated mark travels with the words. Left behind, a dictated draft
    // would come back looking typed and could go out in Auto-run.
    if (prev) { prev.draft = input.value; prev.draftDictated = composerDictated; }
  }
  activePid = pid;
  activeEngine = provider;
  const c = getConvo(pid, provider);
  // Only on an actual switch: showConvo is also called for the profile already
  // on screen (opening the panel, a state push), and restoring there would
  // overwrite whatever is being typed right now.
  if (switching) {
    input.value = c.draft || '';
    composerDictated = !!c.draftDictated && !!input.value.trim();
    voiceComposerChanged(true); // the dictation line described the other draft
  }
  // The marks and the count belong to the conversation being left.
  if (switching) closeFind();
  c.attention = false;
  for (const [id, cc] of convos) cc.el.hidden = id !== convoKey(pid, provider);
  $('asst-empty').hidden = c.el.children.length > 0;
  applyBusyUI(pid, provider);
  renderUsage(pid, provider);
  renderSuggestion();
  updateAttention();
  // Land at the newest messages, not the top - switching tenants should not
  // require scrolling back down a long conversation.
  scrollLog(true);
}
function applyBusyUI(pid, engine = activeEngine) {
  const c = convos.get(convoKey(pid, engine));
  const b = !!(c && c.busy);
  // Send stays enabled while busy: sending then QUEUES the message (like Claude
  // Code), and queued messages fire in order as each run finishes.
  $('asst-stop').hidden = !b;
  $('asst-compact').disabled = b;
  $('asst-status').textContent = ''; // the thinking indicator lives in the chat now
}

// Context meter: how full this session's context window is (usage, not cost).
// Shown from this percentage up; see renderUsage.
const USAGE_SHOW_AT_PCT = 50;
function renderUsage(pid, engine = activeEngine) {
  const c = convos.get(convoKey(pid, engine));
  const u = c && c.usage;
  const el = $('asst-usage');
  const btn = $('asst-compact');
  // Clear the meter before bailing. `hidden` alone was not enough: .asst-usage
  // sets display:flex in author CSS, which beat the user-agent [hidden] rule,
  // so the element stayed on screen still painted with the PREVIOUS profile's
  // width, percentage, red .high class and tooltip. Selecting the Ticket
  // Center, which has never been run, showed another tenant's 81%.
  // The stylesheet now has a #asst-usage[hidden] rule as well; this reset means
  // no future display rule can resurrect a stale number either.
  // The meter only matters once the window is getting full, so below
  // USAGE_SHOW_AT_PCT it stays off the row. Compact does not follow it: shrinking
  // a conversation before a big task is useful at any fill, and the failure
  // messages in assistant.js point at it. The percentage is worked out first;
  // the stale-state reset below still runs whenever the meter is hidden.
  const rawPct = u && u.window
    ? Math.max(0, Math.min(100, u.pct != null ? u.pct : Math.round((u.used / u.window) * 100)))
    : 0;
  const known = !!(u && u.window);
  btn.hidden = !known || c.engine === 'codex';
  if (!known || rawPct < USAGE_SHOW_AT_PCT) {
    el.hidden = true;
    el.querySelector('.usage-fill').style.width = '0%';
    el.querySelector('.usage-pct').textContent = '';
    el.classList.remove('high');
    el.title = '';
    return;
  }
  el.hidden = false;
  const pct = rawPct;
  el.querySelector('.usage-fill').style.width = pct + '%';
  el.querySelector('.usage-pct').textContent = pct + '%';
  el.classList.toggle('high', pct >= 80);
  el.title = `Session context used: ${pct}% (about ${Math.round((u.used || 0) / 1000)}k of ${Math.round(u.window / 1000)}k tokens). Compact to shrink it.`;
}
function addCompactMarker(pid, engine = activeEngine) {
  const c = getConvo(pid, engine);
  const d = document.createElement('div');
  d.className = 'compact-mark';
  d.textContent = 'Context compacted';
  c.el.appendChild(d);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}
function setBusy(pid, b, engine = activeEngine) {
  const c = getConvo(pid, engine);
  c.busy = b;
  c.mainBusy = false;
  // A run starting makes the last guess stale, whoever started it.
  if (b) c.suggestion = '';
  if (pid === activePid && c.engine === activeEngine) { applyBusyUI(pid, c.engine); renderSuggestion(); }
  profileRunRender();
}
// Busy with a run this window did not start: main reported one (a Hand-to, a
// background ticket run, a run started in the other window) or refused a send
// because one is going. No done may ever reach this window for such a run - a
// background run reports to no page at all - so mainBusy is cleared by main
// saying it has let go of the profile, by the run's own done or error when it
// does report here, and by Stop.
function setMainBusy(pid, engine) {
  setBusy(pid, true, engine);
  getConvo(pid, engine).mainBusy = true;
}
// Main publishes every time a run takes or lets go of a profile, whoever
// started it. Without this the page only knew about its own sends, so a
// message typed during any other run went out, was refused as busy, and was
// sent straight back, and Stop stayed hidden for the whole run.
function mainBusyEvent(pid, engine, busy) {
  if (busy) {
    const c = getConvo(pid, engine);
    if (c.busy) return; // this window's own run, or one it already knows about
    setMainBusy(pid, engine);
    // Not into a conversation whose history has not been drawn yet: the
    // indicator would sit above the messages. loadHistory starts it instead.
    if (c.loaded) startThinking(pid, undefined, engine);
    return;
  }
  // The guard is per profile in main, so a refused send on another engine of
  // this profile was waiting on this same release.
  for (const c of convos.values()) {
    if (c.profileId !== pid || !c.mainBusy) continue;
    stopThinking(pid, c.engine);
    setBusy(pid, false, c.engine);
    drainQueue(pid, c.engine);
  }
}

// Rotating "thinking" indicator shown in the chat while the model reasons
// (before it streams text and between tool calls), in the spirit of Claude Code.
const THINK_WORDS = [
  'Thinking', 'Pondering', 'Ruminating', 'Cogitating', 'Deliberating', 'Percolating',
  'Analyzing', 'Reasoning', 'Synthesizing', 'Considering', 'Noodling', 'Churning',
  'Untangling', 'Puzzling', 'Mulling', 'Computing', 'Processing', 'Working',
];
// Words shown while the conversation is being compacted (same dot+word style as
// the thinking indicator, so compacting reads as an active loading state).
const COMPACT_WORDS = ['Compacting', 'Condensing', 'Summarizing', 'Trimming', 'Compacting'];
function startThinking(pid, words, engine = activeEngine) {
  const c = getConvo(pid, engine);
  if (c.thinkEl) return;
  const list = words && words.length ? words : THINK_WORDS;
  const el = document.createElement('div');
  el.className = 'think';
  const dot = document.createElement('span');
  dot.className = 'think-dot';
  const word = document.createElement('span');
  word.className = 'think-word';
  el.append(dot, word);
  let i = words ? 0 : Math.floor(Math.random() * list.length);
  const tick = () => { word.textContent = list[i % list.length]; i++; };
  tick();
  c.thinkTimer = setInterval(tick, 1900);
  c.thinkEl = el;
  c.el.appendChild(el);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}
function stopThinking(pid, engine = activeEngine) {
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  if (c.thinkTimer) { clearInterval(c.thinkTimer); c.thinkTimer = null; }
  if (c.thinkEl) { c.thinkEl.remove(); c.thinkEl = null; }
}
function updateAttention() {
  let any = false;
  const active = convoKey(activePid, activeEngine);
  // With the docked panel closed (and the assistant not in its own window),
  // the conversation on screen is not actually visible, so its approval
  // waiting counts too. Skipping it left a hands-free operator with no badge
  // and a card that could expire with the run.
  const panelHidden = !POPOUT && !asstOpen && !(state && state.assistantPoppedOut);
  for (const [id, c] of convos) if ((panelHidden || id !== active) && c.attention) any = true;
  if (lowriskWaitingIds().length) any = true;
  $('assistant-toggle').classList.toggle('attn', any);
  profileRunRender();
}

// Markdown rendering lives in markdown.js (loaded before this script): it
// provides the escHtml/mdInline/mdToHtml globals.

// The last segment of a file path, for a short label.
function baseName(p) { return p.split(/[\\/]/).filter(Boolean).pop() || p; }

function asstScopeText() {
  if (state.playbookMode) return 'Playbook Center - Author agent';
  // The hub is cloud-neutral and has no tenant access at all, so reading it as
  // "Commercial . Ticket Center" would name a tenant it cannot touch.
  if (state.ticketMode) return 'Ticket Center - Orchestrator';
  // Without this it read "Commercial - Dashboard", naming a cloud and implying a
  // tenant agent on a blade that has no tenant access at all.
  if (state.dashboardMode) return 'Dashboard - No tenant access';
  const cloud = state.clouds.find((c) => c.id === state.activeCloud);
  return `${cloud.name} \u00B7 ${state.profile.name}` + (state.profile.tenant ? ` \u00B7 ${state.profile.tenant}` : '');
}

// The composer's own placeholder, naming the agent. A suggested next message
// takes its place while there is one; see renderSuggestion.
let composerPlaceholder = 'Ask this tenant...'; // as index.html starts it
function setComposerPlaceholder(text) {
  composerPlaceholder = text;
  renderSuggestion();
}

// THE ENGINE'S GUESS AT THE NEXT MESSAGE, SHOWN AS THE PLACEHOLDER.
//
// After a turn the Claude engine can suggest what the operator might send
// next (see src/prompt-suggestion.js). It is shown greyed out in the empty
// box, and Tab or Right arrow puts it in the box to edit or send. It is never
// sent on its own: the guess is written from a conversation that holds text
// the agent read from outside, so the operator reads it in the box and sends
// it themselves, and it then goes through every gate typed words do.
//
// It belongs to the conversation it came from and to the moment after that
// turn, so it is dropped when a run starts and when the conversation is
// replaced, and the box shows the agent's own placeholder again.
function renderSuggestion() {
  const input = $('asst-input');
  const c = convos.get(convoKey(activePid, activeEngine));
  const s = c && !c.busy && c.suggestion ? c.suggestion : '';
  input.placeholder = s ? s + '   (Tab to use)' : composerPlaceholder;
  input.classList.toggle('suggested', !!s);
}
// Puts the suggestion on screen in the box, if there is one and the box is
// empty. True when it did, so the key that asked for it does nothing else.
function acceptSuggestion() {
  const input = $('asst-input');
  const c = convos.get(convoKey(activePid, activeEngine));
  if (!c || c.busy || !c.suggestion || input.value) return false;
  input.value = c.suggestion;
  c.suggestion = '';
  composerDictated = false; // the box holds the engine's words, not dictation
  input.setSelectionRange(input.value.length, input.value.length);
  renderSuggestion();
  return true;
}

// The empty-state welcome and the input placeholder describe WHICH agent this
// is: the tenant admin agent, the Mailboxes agent, or the Center's author agent.
function renderAsstWelcome() {
  paintAssistantMode();
  if (renderAssistantOnboarding()) return;
  const empty = $('asst-empty');
  empty.textContent = '';
  const p = (cls, text) => {
    const el = document.createElement('p');
    if (cls) el.className = cls;
    el.textContent = text;
    empty.appendChild(el);
  };
  if (state && state.playbookMode) {
    p('', 'This is the playbook author agent: a purpose-built agent that brainstorms, creates, and updates the playbooks in your library. It is grounded in Microsoft Learn and Azure best-practice tooling, so every playbook it writes is rooted in current, cited guidance.');
    p('asst-eg', 'Try: "Create a playbook for onboarding a new customer tenant" or "Update the Sentinel playbook with the newest connector guidance" or "Review the CMMC suite and tighten the phase ordering"');
    p('asst-note', 'It writes playbook.md guides and IaC into your Playbooks repo. It has no access to any tenant. In Approve mode every file and shell change waits for you; Auto-run writes without asking.');
    setComposerPlaceholder('Ask the author agent...');
  } else if (state && state.ticketMode) {
    p('', 'This is the orchestrator: the hub of the ticket tracker. It mints tickets, routes them to the project whose profile can actually do the work, and tells you what is outstanding.');
    p('asst-eg', 'Try: "What is outstanding across every project?" or "Open a project for the Contoso migration" or "Move FD-12 to the Acme project"');
    p('asst-note', 'It has no tenant access: no Graph, no Azure, no PowerShell, no portal automation, and no shell or file edits. It routes work; the tenant agents do it.');
    setComposerPlaceholder('Ask the orchestrator...');
  } else if (state && state.dashboardMode) {
    p('', 'This is the Dashboard assistant. It reads your tickets across every project, so it can tell you what is outstanding. It changes nothing itself: re-rank tickets from the Priorities column, and switch to a tenant\'s profile for tenant work.');
    p('asst-eg', 'Try: "What is outstanding across my projects?" or "Which tickets are blocked?"');
    p('asst-note', 'It has no tenant access: no Graph, no Azure, no PowerShell, no portal automation, and no shell, file edits or web. It reads tickets and nothing else.');
    setComposerPlaceholder('Ask about your day...');
  } else if (state && state.emailMode) {
    p('', 'This is the Mailboxes agent: read-only search and reading across every mailbox you have connected, kept separate from the tenant admin agents.');
    p('asst-eg', 'Try: "Any emails about the Contoso renewal this week?" or "Search the Fabrikam mailbox for the marketplace thread"');
    p('asst-note', 'Read-only: it can never send, delete, or change anything.');
    setComposerPlaceholder('Ask across your mailboxes...');
  } else {
    p('', 'Ask this tenant to look things up or make changes, in plain language.');
    p('asst-eg', 'Try: "Which groups is bob@contoso in?" or "Remove Bob from Finance-Admins and add him to Finance-ReadOnly" or "Show sign-in failures for jane in the last 24 hours"');
    p('asst-note', 'Lookups run on their own. What a change needs depends on the mode beside Send; Approve changes asks first.');
    // Names the profile and cloud the message will go to, so the box itself says
    // where a change would land. A tenant hop is the one moment a message can
    // reach the wrong client, and the scope line in the panel header is easy to
    // miss. A long name is cut to 24 characters so the cloud, which tells two
    // profiles of the same name apart, is never what a narrow box clips.
    const cloud = state && state.clouds ? state.clouds.find((c) => c.id === state.activeCloud) : null;
    const pname = state && state.profile && state.profile.name ? String(state.profile.name) : '';
    const shortName = pname.length > 24 ? pname.slice(0, 23).trimEnd() + '...' : pname;
    const where = shortName
      ? shortName + (cloud && cloud.name ? ' (' + cloud.name + ')' : '')
      : 'this tenant';
    setComposerPlaceholder('Ask ' + where + '...');
  }
}

function toggleAssistant() {
  if (POPOUT) return; // the assistant IS this window; it never closes
  asstOpen = !asstOpen;
  // A drag of its edge cannot outlive the panel.
  if (!asstOpen) chatEndDrag();
  $('assistant').hidden = !asstOpen;
  $('assistant-toggle').classList.toggle('on', asstOpen);
  window.cockpit.assistantPanel(asstOpen);
  if (asstOpen && state) {
    $('asst-scope').textContent = asstScopeText();
    renderAsstWelcome();
    showConvo(state.profile.id);
    loadHistory(state.profile.id);
    loadContext();
    $('asst-input').focus();
  }
}

async function loadContext() {
  const dirs = await window.cockpit.assistantContext(activePid);
  renderContext(dirs || []);
}
function renderContext(dirs) {
  const bar = $('asst-context');
  bar.textContent = '';
  for (const d of dirs) {
    const chip = document.createElement('span');
    chip.className = 'ctx-chip';
    chip.title = d;
    const nm = document.createElement('span');
    nm.className = 'cx-name';
    nm.textContent = '\u{1F4C1} ' + baseName(d);
    const x = document.createElement('button');
    x.className = 'cx-x';
    x.type = 'button';
    x.textContent = '\u00D7';
    x.title = 'Remove this folder';
    x.setAttribute('aria-label', 'Remove ' + baseName(d));
    // Render from what the removal returns: reading the list back separately
    // raced the write and could restore the chip that was just dismissed.
    x.addEventListener('click', async (e) => {
      e.stopPropagation();
      x.disabled = true;
      const left = await askMain('Removing the folder', () => window.cockpit.assistantRemoveContext(d));
      if (left && left.error) { x.disabled = false; $('asst-status').textContent = left.error; return; }
      renderContext(left || []);
      // The Files panel lists the folder and any file named in it; redraw it
      // so neither shows as reachable after the folder is gone.
      if (typeof filesOpen !== 'undefined' && filesOpen) loadFilesPanel();
    });
    chip.append(nm, x);
    bar.appendChild(chip);
  }
  const add = document.createElement('button');
  add.className = 'ctx-add';
  add.textContent = '+ Add context';
  add.title = 'Add a folder (e.g. a Terraform repo) the assistant can read and edit';
  add.addEventListener('click', async () => renderContext((await window.cockpit.assistantAddContext()) || []));
  bar.appendChild(add);
}

// ---- Assistant engine/accounts ----
const ENGINE_LABELS = { claude: 'Claude', codex: 'Codex', custom: 'Custom API' };
// The same ids, in the same order, as silos.js MODEL_CHOICES, which is what
// main accepts; tests/unit/invariants.test.js fails if they drift.
const ENGINE_MODELS = {
  claude: [
    // Explicit, versioned model IDs, never the CLI's aliases. "opus" and "sonnet"
    // are resolved by whichever Claude CLI the Agent SDK happens to bundle, so the
    // model that actually ran depended on how old the SDK was, and the label named
    // no version at all. An explicit ID runs exactly what the label says.
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-opus-5', 'Opus 5'],
    ['claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-sonnet-5', 'Sonnet 5'],
    ['claude-fable-5-1', 'Fable 5.1'],
    ['claude-haiku-4-5', 'Haiku 4.5'],
    // Leaves the choice to the signed-in Claude account, which is all "Default"
    // ever did. Kept because not every plan can run every model, but it is no
    // longer where someone lands when they have never picked.
    ['default', 'Account default'],
  ],
  codex: [
    ['gpt-6-astra', 'GPT-6 Astra'],
    ['gpt-5.6-sol', 'GPT-5.6 Sol'],
    ['gpt-5.6-terra', 'GPT-5.6 Terra'],
    ['gpt-5.6-luna', 'GPT-5.6 Luna'],
    ['default', 'Account default'],
  ],
};

// Values an earlier version saved, carried forward to the model each one meant,
// so nobody's stored choice silently falls back to a default after the upgrade.
const LEGACY_MODEL_IDS = {
  opus: 'claude-opus-5',
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-4-5',
  'claude-fable-5': 'claude-fable-5-1',
};

// What each engine starts on when the operator has never picked a model.
const ENGINE_DEFAULT_MODEL = { claude: 'claude-opus-5-5', codex: 'default' };
const EFFORT_OPTIONS = [
  ['default', 'Provider default'],
  ['none', 'None'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Xhigh'],
  ['max', 'Max'],
];
const CODEX_MODEL_EFFORTS = {
  'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-sol': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};
// The reasoning effort levels a Custom API connection may list, in the one
// order they are ever shown, and the three a connection with no list is on.
// custom-apis.js owns the shape and validates what is saved; these are the same
// two lists (tests/unit/invariants.test.js holds them equal), so the page never offers a level main
// would drop.
const CUSTOM_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const CUSTOM_EFFORT_DEFAULT = ['low', 'medium', 'high'];
// DeepSeek's documented set, offered as the starting point for a connection
// whose host is exactly api.deepseek.com. The operator can change it.
const CUSTOM_EFFORT_DEEPSEEK = ['none', 'low', 'high', 'max'];
// On a Custom API connection "none" and "max" are not self-explanatory: on
// DeepSeek "none" turns thinking off and "max" is the most reasoning there is.
const CUSTOM_EFFORT_LABELS = { none: 'None (thinking off)', max: 'Max (maximum reasoning)' };

// The same fail-closed reading as custom-apis.js effortLevels: known levels
// only, once each, in order, and the old three when there is no list at all.
function customEffortLevels(value) {
  if (!Array.isArray(value)) return CUSTOM_EFFORT_DEFAULT.slice();
  return CUSTOM_EFFORT_LEVELS.filter((level) => value.includes(level));
}

// The preset for a base URL. The HOST must be exactly api.deepseek.com: a
// lookalike such as api.deepseek.com.example.test is not DeepSeek, and a list
// with "max" in it sent to a provider that has never heard of it is a 400.
function customEffortPreset(baseUrl) {
  return (customApiHost(baseUrl) === 'api.deepseek.com' ? CUSTOM_EFFORT_DEEPSEEK : CUSTOM_EFFORT_DEFAULT).slice();
}

// The host of a base URL as typed, lower-cased, or '' while it is not a URL
// yet. One reading for the preset and for the form's memory below, so the two
// can never disagree about which host the operator is on.
function customApiHost(baseUrl) {
  try { return new URL(String(baseUrl || '').trim()).host.toLowerCase(); } catch { return ''; }
}

// What the level boxes showed on each host the connection form has been on
// since it was last filled, the host it is on now, and the preset in force.
// The preset used to follow the host on every keystroke, so a backspace and a
// retype of the last letter of api.deepseek.com passed through a host that is
// not DeepSeek and back, and a list the operator had saved on purpose came
// back as the preset - which Save then stored over it. A host the form has
// already been on gets back exactly what it showed when the operator left it,
// saved list and unsaved ticks alike; only a host it has not been on is offered
// a preset, and only when that preset differs from the one in force.
let customLevelsForm = { host: '', preset: '', byHost: new Map() };
// What the Custom API form is showing: null while it simply mirrors the
// connection in use, '' for a new connection started with New, or the id of the
// one being edited. A refresh redraws the list whenever the window regains
// focus, and it used to refill the form with the connection in use every time,
// hidden id included. Pressing New, leaving to copy a key and coming back
// therefore turned the new connection into an edit of the current one, and
// Save overwrote it: no third connection could ever be added that way. Only a
// form that is mirroring (null) is redrawn now.
let customFormTarget = null;

function effortOptions(engine, model) {
  if (engine === 'codex' && CODEX_MODEL_EFFORTS[model]) {
    return EFFORT_OPTIONS.filter(([value]) => value === 'default' || CODEX_MODEL_EFFORTS[model].includes(value));
  }
  // reasoning_effort is not part of every OpenAI-compatible API, and the
  // providers that have it do not agree on the levels. A connection must opt
  // in before the control promises that Flightdeck will send anything, and
  // then it offers exactly the levels that connection lists, in order - the
  // same list the turn loop checks the effort against before it sends it.
  if (engine === 'custom') {
    const c = state && state.customApi;
    const levels = c && c.reasoningEffort ? customEffortLevels(c.effortLevels) : [];
    const labelOf = (level) => CUSTOM_EFFORT_LABELS[level] || (EFFORT_OPTIONS.find(([value]) => value === level) || [level, level])[1];
    return [EFFORT_OPTIONS[0], ...levels.map((level) => [level, labelOf(level)])];
  }
  return EFFORT_OPTIONS.filter(([value]) => value !== 'none');
}

function renderEffortSelect(engine = currentEngine(), model = $('asst-model').value) {
  const sel = $('asst-effort');
  if (!sel) return;
  const list = effortOptions(engine, model);
  // On a Custom API connection with nothing it may be sent - reasoning effort
  // off, or every level unticked - Provider default is the only answer, so
  // the control does not pretend there is a choice.
  sel.disabled = engine === 'custom' && list.length <= 1;
  const shown = shownSettings();
  const stored = shown && typeof shown.effort === 'string' ? shown.effort : sel.value;
  const has = (value) => list.some(([value]) => value === stored);
  const fallback = engine === 'codex' && CODEX_MODEL_EFFORTS[model] ? 'medium' : 'default';
  sel.textContent = '';
  for (const [value, label] of list) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = has(stored) ? stored : fallback;
}

function engineState(engine = currentEngine()) {
  if (!state) return null;
  if (engine === 'custom') return state.customApi || { active: '', accounts: [] };
  return engine === 'codex' ? state.codex : state.claude;
}

function engineApi(engine = currentEngine()) {
  if (engine === 'custom') {
    return {
      state: async (pid) => {
        const c = await window.cockpit.customApiState(pid);
        if (state) state.customApi = c;
        return engineState('custom');
      },
      select: window.cockpit.customApiSelect,
      add: null,
      signin: null,
      signout: null,
      remove: window.cockpit.customApiRemove,
    };
  }
  return engine === 'codex'
    ? {
        state: window.cockpit.codexState,
        select: window.cockpit.codexSelect,
        add: window.cockpit.codexAdd,
        signin: window.cockpit.codexSignin,
        signout: window.cockpit.codexSignout,
        remove: window.cockpit.codexRemove,
        rename: null,
      }
    : {
        state: window.cockpit.claudeState,
        select: window.cockpit.claudeSelect,
        add: window.cockpit.claudeAdd,
        signin: window.cockpit.claudeSignin,
        signout: window.cockpit.claudeSignout,
        remove: window.cockpit.claudeRemove,
        rename: window.cockpit.claudeRename,
      };
}

function activeEngineAccount(engine) {
  const data = engineState(engine);
  return data && data.accounts.find((a) => a.id === data.active);
}

function renderAssistantOnboarding() {
  const onboarding = $('asst-onboarding');
  if (!onboarding) return false;
  const show = !assistantEngineChosen;
  $('assistant').classList.toggle('onboarding', show);
  onboarding.hidden = !show;
  if (!show) return false;

  for (const button of onboarding.querySelectorAll('.asst-engine-choice')) {
    const engine = engineOr(button.dataset.engine);
    const account = activeEngineAccount(engine);
    const label = ENGINE_LABELS[engine];
    const status = button.querySelector('.asst-engine-status');
    const action = button.querySelector('.asst-engine-action');
    if (status) {
      status.textContent = account
        ? `${account.name} - ${account.signedIn ? 'signed in' : 'sign-in required'}`
        : 'No account configured';
    }
    if (action) action.textContent = account && account.signedIn ? `Use ${label}` : `Sign in with ${label}`;
  }
  return true;
}

async function setAssistantEngine(engine, { signInIfNeeded = false } = {}) {
  const provider = engineOr(engine);
  const pid = state && state.profile ? state.profile.id : null;
  $('asst-engine').value = provider;
  assistantEngineChosen = true;
  holdEngine(pid, provider);
  rememberEngine(pid, provider);

  renderModelSelect();
  renderAccountSelect();
  renderAssistantOnboarding();
  accountPopFollow();
  if (state && state.profile) {
    showConvo(state.profile.id, provider);
    loadHistory(state.profile.id, provider);
    renderAsstWelcome();
    drainQueue(state.profile.id, provider);
  }
  renderLowrisk();

  await refreshAccounts(provider);
  const account = activeEngineAccount(provider);
  if (signInIfNeeded && account && !account.signedIn) {
    if (provider === 'custom') {
      openClaudePop();
      $('asst-status').textContent = 'Add the API connection details, then save.';
    } else {
      engineApi(provider).signin(account.id);
      $('asst-status').textContent = `Signing in to ${ENGINE_LABELS[provider]}. Finish in the console window, then return here.`;
    }
  } else if (state && state.profile) {
    $('asst-input').focus();
  }
}

function renderModelSelect() {
  const engine = currentEngine();
  const sel = $('asst-model');
  sel.disabled = engine === 'custom'; // Custom API's model belongs to its connection.
  if (engine === 'custom') {
    const model = String((state && state.customApi && state.customApi.model) || '').trim();
    sel.textContent = '';
    const option = document.createElement('option');
    option.value = model;
    option.textContent = model || 'Configure connection';
    sel.appendChild(option);
    sel.dataset.engine = engine;
    sel.value = model;
    renderEffortSelect(engine, model);
    return;
  }
  const list = ENGINE_MODELS[engine] || ENGINE_MODELS.claude;
  const has = (v) => list.some(([value]) => value === v);
  const fallback = ENGINE_DEFAULT_MODEL[engine] || 'default';

  // The shown profile's model for this engine, from main. Main migrates legacy
  // ids in every silo; the map here only covers a push from before that.
  const shown = shownSettings();
  let stored = shown && shown.model && typeof shown.model[engine] === 'string' ? shown.model[engine] : null;
  if (stored && LEGACY_MODEL_IDS[stored]) stored = LEGACY_MODEL_IDS[stored];

  // The select's own value only counts when it was last rendered for THIS engine.
  // Otherwise a value carried across an engine switch, and since "default" exists
  // in both lists, a Claude user who had never picked could land on the account
  // default instead of the current model just by toggling engines. It still
  // counts on a same-engine re-render when main has sent no settings.
  const sameEngine = sel.dataset.engine === engine;
  // When main sent settings for this profile the select shows exactly that
  // model (main only holds ids the picker offers), never a value left over
  // from the previous profile.
  const current = stored && has(stored) ? stored : !shown && sameEngine && has(sel.value) ? sel.value : fallback;

  sel.textContent = '';
  for (const [value, label] of list) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
  }
  sel.dataset.engine = engine;
  sel.value = has(current) ? current : fallback;
  renderEffortSelect(engine, sel.value);
}

// A call to main that may reject (a handler that threw, a window closing under
// it), as a result the caller can show: the value, or { error } with a plain
// sentence. Without it a rejected call left whatever it had disabled or opened
// stuck, and said nothing on screen; the fault itself still reaches the log
// through core.js's unhandledrejection reporter only when nothing catches it,
// so it is reported here explicitly.
async function askMain(what, call) {
  try {
    return await call();
  } catch (err) {
    const message = String((err && err.message) || err).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
    try { window.cockpit.logError({ where: 'assistant-panel', message: what + ': ' + message, stack: err && err.stack }); } catch {}
    return { error: what + ' did not work. See flightdeck-errors.log.', failed: true };
  }
}

// ---- subtask workers ----
// The models this profile may hand read-only tasks to. A worker receives tenant
// data, so the list starts empty and is the operator's to fill, one profile at a
// time. What is drawn is always what main kept: cancelling its warning puts a box
// back. Main answers the main window only, so the popped-out assistant has none.
let subtaskWorkersProfile = null;

function drawSubtaskWorkers(profileId, view) {
  const list = $('asst-workers-list');
  list.textContent = '';
  const boxes = [];
  for (const w of view.workers) {
    const label = document.createElement('label');
    label.className = 'check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = w.on === true;
    box.dataset.worker = w.id;
    box.addEventListener('change', async () => {
      const ids = boxes.filter((b) => b.checked).map((b) => b.dataset.worker);
      const kept = await askMain('Changing the subtask workers', () => window.cockpit.subtaskWorkersSet(profileId, ids));
      if (subtaskWorkersProfile !== profileId) return;
      // A failed change is redrawn from what main holds, so a box never shows
      // a worker off that is still on.
      if (kept && kept.error) { $('asst-status').textContent = kept.error; renderSubtaskWorkers(); return; }
      if (kept && kept.offered) drawSubtaskWorkers(profileId, kept);
    });
    boxes.push(box);
    label.append(box, ' ' + w.name + (w.company === 'this computer' ? ' - stays on this computer' : ' - sends tenant data to ' + w.company));
    list.append(label);
  }
}

async function renderSubtaskWorkers() {
  const section = $('asst-workers');
  if (!section) return;
  const profile = state && state.profile;
  if (POPOUT || !profile) { section.hidden = true; return; }
  subtaskWorkersProfile = profile.id;
  let view = null;
  try { view = await window.cockpit.subtaskWorkers(profile.id); } catch { view = null; }
  if (subtaskWorkersProfile !== profile.id) return; // the operator has moved on
  section.hidden = !(view && view.offered);
  if (!section.hidden) drawSubtaskWorkers(profile.id, view);
}
// ---- end subtask workers ----

// ---- plan usage ----
// The session and weekly allowances of the Claude account this profile uses,
// as the claude.ai meters show them (src/plan-usage.js). Asking starts the
// Claude CLI and takes some seconds, so nothing is asked while the section is
// closed; main caches the answer and spaces requests out. Only the newest
// request's answer is drawn, so a profile switch mid-request cannot draw the
// last profile's account under this one.
let planUsageSeq = 0;
let planUsageTimer = null;

// "1:09 PM" today, "Thu, Nov 19 at 1:59 PM" on any other day.
function planResetText(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return 'Resets at ' + time;
  return 'Resets ' + d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' at ' + time;
}

function planAgoText(at) {
  if (!Number.isFinite(at)) return '';
  const min = Math.floor((Date.now() - at) / 60000);
  return min < 1 ? 'Checked just now' : 'Checked ' + min + ' min ago';
}

function drawPlanUsage(view) {
  const rows = $('asst-plan-rows');
  rows.textContent = '';
  const head = $('asst-plan-head');
  if (!view || !view.available) {
    head.textContent = '';
    $('asst-plan-status').textContent = (view && view.reason) || 'Plan usage is not available.';
    return;
  }
  const add = (label, pct, sub) => {
    const row = document.createElement('div');
    row.className = 'asst-plan-row' + (pct >= 80 ? ' high' : '');
    const name = document.createElement('span');
    name.textContent = label;
    const num = document.createElement('span');
    num.className = 'asst-plan-pct';
    num.textContent = pct + '%';
    const bar = document.createElement('span');
    bar.className = 'asst-plan-bar';
    const fill = document.createElement('span');
    fill.className = 'asst-plan-fill';
    fill.style.width = pct + '%';
    bar.append(fill);
    row.append(name, num, bar);
    if (sub) {
      const r = document.createElement('span');
      r.className = 'asst-plan-reset';
      r.textContent = sub;
      row.append(r);
    }
    rows.append(row);
  };
  for (const r of view.rows) add(r.label, r.pct, planResetText(r.resetsAt));
  if (view.extra) {
    const money = (n) => n.toLocaleString([], { style: 'currency', currency: view.extra.currency });
    add('Extra usage this month', view.extra.pct, money(view.extra.used) + ' of ' + money(view.extra.limit));
  }
  // The closed section's summary carries the two numbers most looked for.
  const short = view.rows.filter((r) => r.key === 'five_hour' || r.key === 'seven_day')
    .map((r) => (r.key === 'five_hour' ? 'Session ' : 'Weekly ') + r.pct + '%');
  head.textContent = (view.plan ? view.plan + ' - ' : '') + short.join(', ');
  $('asst-plan-status').textContent = planAgoText(view.at) + (view.stale ? ' - a turn has run since then' : '');
}

async function renderPlanUsage({ refresh = false } = {}) {
  const section = $('asst-plan');
  if (!section) return;
  const profile = state && state.profile;
  const claude = currentEngine() === 'claude';
  section.hidden = !profile || !claude;
  if (section.hidden || !section.open) return;
  const seq = ++planUsageSeq;
  const button = $('asst-plan-refresh');
  button.disabled = true;
  // A cached answer comes back at once; only a real request, which starts the
  // CLI, says it is checking. Otherwise every state push would flash the line.
  const slow = setTimeout(() => { if (seq === planUsageSeq) $('asst-plan-status').textContent = 'Checking with Claude...'; }, 250);
  let view = null;
  try { view = await window.cockpit.assistantPlanUsage(profile.id, refresh); } catch { view = null; }
  clearTimeout(slow);
  if (seq !== planUsageSeq) return; // a newer request, or a switch, owns the section now
  button.disabled = false;
  drawPlanUsage(view);
}

// A Claude turn spent some of the allowance. main marks its answer stale as the
// turn's busy flag clears, which is just after this window hears done, so the
// look waits a moment; an open section then shows the new numbers.
function planUsageAfterTurn() {
  if (planUsageTimer) clearTimeout(planUsageTimer);
  planUsageTimer = setTimeout(() => { planUsageTimer = null; renderPlanUsage(); }, 3000);
}

$('asst-plan').addEventListener('toggle', () => { if ($('asst-plan').open) renderPlanUsage(); });
$('asst-plan-refresh').addEventListener('click', () => renderPlanUsage({ refresh: true }));
// ---- end plan usage ----

function renderAccountSelect() {
  const engine = currentEngine();
  renderModelSelect();
  renderLocalServer();
  renderSubtaskWorkers();
  renderPlanUsage();
  const data = engineState(engine);
  $('asst-account-label').textContent = ENGINE_LABELS[engine] || 'Assistant';
  $('asst-account-cog').title = 'Manage ' + (ENGINE_LABELS[engine] || 'assistant') + ' accounts';
  $('asst-account-cog').setAttribute('aria-label', $('asst-account-cog').title);
  const sel = $('asst-account');
  // The engine these options belong to: a change acts on it, not on whatever
  // the engine select says by the time the change lands.
  sel.dataset.engine = engine;
  sel.textContent = '';
  if (!data) return;
  for (const a of data.accounts) {
    const o = document.createElement('option');
    o.value = a.id;
    o.textContent = a.name + (a.signedIn ? '' : ' (sign in)');
    sel.appendChild(o);
  }
  sel.value = data.active;
  renderAzureCliControls();
}

// ---- a model server on this computer ----
//
// A Custom API connection to http://localhost with a start script gets a
// button beside the gear that starts or stops the server, labelled from what
// the server itself answers (src/local-server.js). The page names the
// connection and the action; main runs the script saved on that connection.
let localServerState = null; // 'running' | 'loading' | 'stopped' | 'unresponsive'
let localServerFor = null;   // the connection id the state was read for
let localServerBusy = null;  // 'start' | 'stop' while a script runs
let localServerTimer = null;

function localServerConnection() {
  if (currentEngine() !== 'custom') return null;
  const data = engineState('custom');
  const active = data && (data.accounts || []).find((a) => a.id === data.active);
  return active && active.local && active.startScript ? active : null;
}

function renderLocalServer() {
  const btn = $('asst-local-power');
  if (!btn) return;
  const conn = localServerConnection();
  btn.hidden = !conn;
  if (!conn) {
    if (localServerTimer) { clearInterval(localServerTimer); localServerTimer = null; }
    return;
  }
  if (localServerFor !== conn.id) {
    localServerFor = conn.id;
    localServerState = null;
    refreshLocalServer();
  }
  // Read every five seconds while the button is on screen, and not at all
  // otherwise, so a stopped server is never polled for nothing. "On screen"
  // includes the window itself: a minimized or covered window skips the read
  // (each one is an IPC round trip and a status check in main), and the
  // visibilitychange handler below reads once as soon as it is shown again.
  if (!localServerTimer) localServerTimer = setInterval(() => { if (!document.hidden) refreshLocalServer(); }, 5000);
  const s = localServerBusy === 'start' ? 'starting'
    : localServerBusy === 'stop' ? 'stopping' : localServerState || 'checking';
  const label = {
    running: 'Stop ' + conn.name, loading: conn.name + ' loading...', stopped: 'Start ' + conn.name,
    unresponsive: 'Stop ' + conn.name, starting: 'Starting ' + conn.name + '...',
    stopping: 'Stopping ' + conn.name + '...', checking: conn.name + '...',
  }[s];
  btn.textContent = label;
  btn.dataset.state = s;
  btn.disabled = !!localServerBusy || s === 'checking';
  btn.title = s === 'unresponsive'
    ? conn.name + ' is listening but not answering. Stop runs its stop script.'
    : s === 'running' || s === 'loading' ? conn.name + ' is running on this computer. Stop runs its stop script and frees its memory.'
    : conn.name + ' is not running. Start runs its start script.';
}

async function refreshLocalServer() {
  const conn = localServerConnection();
  if (!conn || localServerBusy) return renderLocalServer();
  const result = await window.cockpit.customApiServer(conn.id, 'status').catch(() => null);
  if (localServerFor !== conn.id) return;
  if (result && result.state) localServerState = result.state;
  renderLocalServer();
}

$('asst-local-power').addEventListener('click', async () => {
  const conn = localServerConnection();
  if (!conn || localServerBusy) return;
  const action = localServerState === 'stopped' ? 'start' : 'stop';
  if (action === 'stop' && !conn.stopScript) {
    $('asst-status').textContent = 'No stop script is set for ' + conn.name + '. Add one in the connection\'s settings.';
    return;
  }
  localServerBusy = action;
  renderLocalServer();
  $('asst-status').textContent = (action === 'start' ? 'Starting ' : 'Stopping ') + conn.name + '...';
  const result = await window.cockpit.customApiServer(conn.id, action).catch((err) => ({ ok: false, output: String((err && err.message) || err) }));
  localServerBusy = null;
  if (result && result.state) localServerState = result.state;
  renderLocalServer();
  if (result && result.error) { $('asst-status').textContent = result.error; return; }
  const up = localServerState === 'running' || localServerState === 'loading';
  $('asst-status').textContent = action === 'start'
    ? (up ? conn.name + ' is running.' : conn.name + ' did not start. ' + ((result && result.output) || ''))
    : (up ? conn.name + ' is still running. ' + ((result && result.output) || '') : conn.name + ' is stopped.');
});

function renderAzureCliControls() {
  const group = $('asst-azure-controls');
  const azure = state && state.azureCli;
  const visible = !!(azure && azure.available === true && state && state.profile && !state.profile.kind);
  group.hidden = !visible;
  // The result line belongs to the profile that produced it (setAzureCliStatus),
  // so it goes as soon as that profile is no longer the one these controls are
  // drawn for, or the controls are hidden.
  if (!visible || state.profile.id !== azureStatusProfile) {
    $('asst-azure-status').textContent = '';
    azureStatusProfile = null;
  }
  if (!visible) return;
  const target = azure.target;
  const capture = $('asst-azure-capture');
  capture.title = target
    ? `Bind this profile to the tenant and subscription currently selected in its isolated Azure CLI, replacing ${target.subscriptionName || target.subscriptionId}. This does not sign anything in.`
    : 'Bind this profile to the tenant and subscription currently selected in its isolated Azure CLI. This does not sign anything in.';
  capture.setAttribute('aria-label', capture.title);

  // The sign-in state of the credential these controls own, drawn on every
  // push rather than only when a button is clicked. An expired Azure CLI
  // sign-in used to be discovered by a failed Terraform run an hour later, and
  // then mistaken for the portal sign-in; this is the line that says which one
  // it is, and when the live one runs out. main decides the words (azure-cli.js
  // signInLabel), because "unknown" must never be dressed up as "expired".
  const line = $('asst-azure-signin');
  const signIn = azure.signIn;
  const label = signIn && signIn.label ? String(signIn.label) : '';
  line.textContent = label;
  line.hidden = !label;
  line.title = (signIn && signIn.detail) ? String(signIn.detail) : '';
  line.className = 'asst-azure-signin'
    + (signIn && signIn.state ? ' state-' + signIn.state : '')
    + (signIn && signIn.tone ? ' ' + signIn.tone : '');

  // The Azure Storage token is a separate answer on its own line, and main
  // sends it only for a profile with an Azure target bound. The line above is
  // the tenant sign-in (Graph), which a Microsoft 365 tenant with no Azure
  // subscription has too, so a Storage refusal must never be drawn into it.
  const storageLine = $('asst-azure-storage');
  const storage = signIn && signIn.storage;
  const storageLabel = storage && storage.label ? String(storage.label) : '';
  storageLine.textContent = storageLabel;
  storageLine.hidden = !storageLabel;
  storageLine.title = (storage && storage.detail) ? String(storage.detail) : '';
  storageLine.className = 'asst-azure-signin asst-azure-storage'
    + (storage && storage.state ? ' state-' + storage.state : '')
    + (storage && storage.tone ? ' ' + storage.tone : '');
}

// The sign-in window is a separate console and a bind changes nothing about the
// token, so neither tells the page anything on its own. Ask main to re-check
// once the operator is back, instead of leaving a stale "expired" on screen.
async function recheckAzureSignIn(profileId) {
  try {
    await window.cockpit.azureCliSignInCheck(profileId);
  } catch { /* the strip keeps whatever it last knew */ }
}

// The Azure result line sits inside the per-profile Azure controls, so it
// belongs to the profile the button was pressed for. Left alone it survived a
// profile switch, and an answer that arrived after one landed in the next
// profile's controls, so that profile read as bound to another's subscription.
// A result for a profile no longer on screen is dropped, and the line is
// cleared when the profile changes (renderAzureCliControls).
let azureStatusProfile = null;
function setAzureCliStatus(profileId, message) {
  if (!state || !state.profile || state.profile.id !== profileId) return;
  const text = String(message || '');
  $('asst-azure-status').textContent = text;
  $('asst-status').textContent = text;
  azureStatusProfile = profileId;
}

// Every account action names its engine: the one it was clicked or drawn for.
// Re-reading the engine select at the moment of the action is how a Codex
// Sign in once opened Claude: the select can move between the drawing and
// the click (a push, the other window).
async function refreshAccounts(engine = currentEngine()) {
  const provider = engineOr(engine);
  const api = engineApi(provider);
  if (!api.state) return;
  const pid = state && state.profile ? state.profile.id : null;
  const c = await api.state(pid);
  // The answer is for the profile it was asked for; a switch meanwhile keeps
  // the newer profile's accounts from the push.
  if (state && (!state.profile || state.profile.id === pid)) state[provider] = c;
  renderAccountSelect();
  renderAssistantOnboarding();
  if (!$('claude-pop').hidden && provider === accountPopEngine) renderAccountList();
}

// The engine the accounts popover is showing. Set when it opens and moved only
// when the engine on screen really changes (accountPopFollow), so a row drawn
// for Codex signs in, switches, signs out and removes Codex accounts.
let accountPopEngine = 'claude';
let accountPopOpening = false;
// The account being renamed in the popover, or null: { engine, id, value,
// error, busy }. What is typed lives here rather than in the box, so a refresh
// of the list (one runs whenever the window regains focus) draws the box again
// with it, the lesson of the Custom API form that a refresh used to refill.
let accountRename = null;
function accountPopFollow() {
  if ($('claude-pop').hidden && !accountPopOpening) return;
  const engine = currentEngine();
  if (engine === accountPopEngine) return;
  accountPopEngine = engine;
  if (!$('claude-pop').hidden) renderAccountList();
  refreshAccounts(engine).catch(() => {});
}

function renderAccountList(engine = accountPopEngine) {
  engine = engineOr(engine);
  const data = engineState(engine);
  const api = engineApi(engine);
  $('assistant-account-title').textContent = (ENGINE_LABELS[engine] || 'Assistant') + ' accounts';
  $('claude-pop').dataset.engine = engine;
  const list = $('claude-list');
  const form = $('custom-api-form');
  const addRow = $('claude-add').parentElement;
  form.hidden = engine !== 'custom';
  addRow.hidden = engine === 'custom';
  if (engine === 'custom') {
    const c = (state && state.customApi) || {};
    $('assistant-account-title').textContent = 'Custom API connections';
    list.textContent = '';
    for (const connection of c.accounts || []) {
      const row = document.createElement('div');
      row.className = 'acct-row' + (connection.id === c.active ? ' active' : '');
      const radio = document.createElement('span');
      radio.className = 'acct-radio';
      const name = document.createElement('span');
      name.className = 'acct-name';
      name.textContent = connection.name + ' - ' + connection.model;
      name.title = 'Use this API connection for this profile';
      name.addEventListener('click', async () => {
        const pid = state && state.profile ? state.profile.id : null;
        const result = await api.select(connection.id, pid);
        if (!state || !state.profile || state.profile.id !== pid) return;
        if (result && result.error) { $('asst-status').textContent = result.error; return; }
        if (state) state.customApi = result;
        closeClaudePop();
        renderAccountSelect();
        await resyncHistory(pid, 'custom');
      });
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'acct-btn';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => { fillCustomApiForm(connection); customFormTarget = connection.id; });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'acct-btn danger';
      remove.textContent = 'Remove';
      remove.addEventListener('click', async () => {
        const pid = state && state.profile ? state.profile.id : null;
        const result = await api.remove(connection.id, pid);
        if (!state || !state.profile || state.profile.id !== pid) return;
        state.customApi = result;
        // Other profiles that had chosen this connection are now on another
        // one, possibly another provider in another cloud, and main says which,
        // or why nothing was removed.
        if (result && (result.error || result.moved)) $('asst-status').textContent = result.error || result.moved;
        renderAccountList('custom');
        renderAccountSelect();
        if (!state.customApi.error) await resyncHistory(pid, 'custom');
      });
      row.append(radio, name, edit, remove);
      list.appendChild(row);
    }
    if (!(c.accounts || []).length) list.textContent = 'No API connections saved.';
    const active = (c.accounts || []).find((x) => x.id === c.active) || null;
    // A form in use keeps what the operator put in it. It goes back to
    // mirroring only when the connection it was editing no longer exists.
    const kept = customFormTarget === '' || (c.accounts || []).some((x) => x.id === customFormTarget);
    if (customFormTarget === null || !kept) {
      customFormTarget = null;
      fillCustomApiForm(active);
    }
    return;
  }
  list.textContent = '';
  // Redraw only while the popover still shows this engine.
  const redraw = () => { if (engine === accountPopEngine) renderAccountList(engine); };
  if (!data) return;
  // A rename in progress is for one account of one engine. Another engine on
  // screen, or the account gone, drops it.
  if (accountRename && (accountRename.engine !== engine || !data.accounts.some((a) => a.id === accountRename.id))) accountRename = null;
  for (const a of data.accounts) {
    if (accountRename && accountRename.id === a.id) {
      const row = accountRenameRow(engine, a, data.active);
      list.appendChild(row);
      // The box is the one thing being worked on, so it has the caret, also
      // after a refresh drew it again.
      row.querySelector('.acct-rename').focus();
      continue;
    }
    const row = document.createElement('div');
    row.className = 'acct-row' + (a.id === data.active ? ' active' : '');
    const radio = document.createElement('span');
    radio.className = 'acct-radio';
    row.appendChild(radio);
    const name = document.createElement('span');
    name.className = 'acct-name';
    name.textContent = a.name;
    name.title = 'Switch to this account';
    name.addEventListener('click', () => { api.select(a.id, state && state.profile ? state.profile.id : null); closeClaudePop(); });
    row.appendChild(name);
    const badge = document.createElement('span');
    badge.className = 'acct-badge' + (a.signedIn ? '' : ' out');
    badge.textContent = a.signedIn ? 'Signed in' : 'Not signed in';
    row.appendChild(badge);
    if (api.rename) {
      const rn = document.createElement('button');
      rn.className = 'acct-btn';
      rn.textContent = 'Rename';
      rn.addEventListener('click', () => {
        accountRename = { engine, id: a.id, value: a.name, error: '', busy: false };
        redraw();
      });
      row.appendChild(rn);
    }
    if (!a.signedIn) {
      const si = document.createElement('button');
      si.className = 'acct-btn';
      si.textContent = 'Sign in';
      si.addEventListener('click', () => { api.signin(a.id); si.textContent = 'Opened'; });
      row.appendChild(si);
    } else if (a.canSignOut) {
      const so = document.createElement('button');
      so.className = 'acct-btn';
      so.textContent = 'Sign out';
      so.addEventListener('click', async () => { state[engine] = await api.signout(a.id); redraw(); renderAccountSelect(); });
      row.appendChild(so);
    }
    if (a.canRemove) {
      const rm = document.createElement('button');
      rm.className = 'acct-btn danger';
      rm.textContent = 'Remove';
      rm.addEventListener('click', async () => {
        const r = await api.remove(a.id, state && state.profile ? state.profile.id : null);
        state[engine] = r;
        // Profiles that were on the removed account moved to the default one,
        // and main says which, or why nothing was removed.
        if (r && (r.error || r.moved)) $('asst-status').textContent = r.error || r.moved;
        redraw();
        renderAccountSelect();
      });
      row.appendChild(rm);
    }
    list.appendChild(row);
  }
}

// The row of an account being renamed: a box holding the name, then Save and
// Cancel. Enter saves and Escape cancels, inside the box only, so Escape here
// never closes the popover. Main checks the name (src/account-dirs.js), and a
// refusal is said in the row with the box kept, so nothing typed is lost.
function accountRenameRow(engine, account, active) {
  const api = engineApi(engine);
  const pending = accountRename;
  const row = document.createElement('div');
  row.className = 'acct-row renaming' + (account.id === active ? ' active' : '');
  const radio = document.createElement('span');
  radio.className = 'acct-radio';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'acct-rename';
  input.maxLength = 60;
  input.spellcheck = false;
  input.value = pending.value;
  input.setAttribute('aria-label', 'New name for ' + account.name);
  input.addEventListener('input', () => { pending.value = input.value; });
  const close = () => {
    if (accountRename === pending) accountRename = null;
    if (engine === accountPopEngine) renderAccountList(engine);
    // The box is gone, so the caret goes back to the popover, not to the page.
    if (!$('claude-pop').hidden) $('claude-pop').focus();
  };
  const save = async () => {
    if (pending.busy) return;
    const name = pending.value.trim();
    if (name === account.name) { close(); return; }
    pending.busy = true;
    const pid = state && state.profile ? state.profile.id : null;
    let r;
    try {
      r = await api.rename(account.id, name, pid);
    } catch {
      r = null;
    }
    pending.busy = false;
    // Closed, or another rename started, while main answered.
    if (accountRename !== pending) return;
    if (!r || r.error) {
      pending.error = (r && r.error) || 'The name was not saved.';
      if (engine === accountPopEngine) renderAccountList(engine);
      return;
    }
    if (state && (!state.profile || state.profile.id === pid)) state[engine] = r;
    close();
    renderAccountSelect();
    renderAssistantOnboarding();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Enter') save();
    else close();
  });
  const saveBtn = document.createElement('button');
  saveBtn.className = 'acct-btn';
  saveBtn.textContent = 'Save';
  saveBtn.addEventListener('click', () => save());
  const cancel = document.createElement('button');
  cancel.className = 'acct-btn';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', close);
  row.append(radio, input, saveBtn, cancel);
  if (pending.error) {
    const note = document.createElement('span');
    note.className = 'acct-rename-note';
    note.textContent = pending.error;
    row.appendChild(note);
  }
  return row;
}

function fillCustomApiForm(connection) {
  const c = connection || {};
  $('custom-api-id').value = c.id || '';
  $('custom-api-name').value = c.name || '';
  $('custom-api-url').value = c.baseUrl || '';
  $('custom-api-model').value = c.model || '';
  $('custom-api-key').value = '';
  // A blank key keeps the saved one only while the address stays on the same
  // host. Main refuses a host change without a new key, so the hint says so.
  $('custom-api-key').placeholder = c.id ? 'Leave blank to keep saved key (same address only)' : 'API key';
  $('custom-api-reasoning').checked = c.reasoningEffort === true;
  // The levels. A list the operator saved is shown exactly as saved. A
  // connection that never had one - a new one, or one saved before levels
  // existed - is offered the preset for its host instead: DeepSeek's four for
  // api.deepseek.com, the old three for anything else. Nothing is saved until
  // the operator presses Save, so the preset is a suggestion they can see and
  // change, not something applied behind them.
  setCustomEffortLevels(c.effortLevelsSaved === true ? c.effortLevels : customEffortPreset(c.baseUrl));
  customLevelsForm = { host: customApiHost(c.baseUrl), preset: customEffortPreset(c.baseUrl).join(','), byHost: new Map() };
  syncCustomEffortLevels();
  $('custom-api-vision').checked = c.vision === true;
  $('custom-api-parallel').checked = c.parallelToolCalls === true;
  // The window. Blank means "whatever the provider says", and the placeholder
  // shows what it actually said so the operator can see the probe worked
  // without typing anything. A figure typed here outranks the provider.
  $('custom-api-window').value = c.contextWindow ? String(c.contextWindow) : '';
  $('custom-api-start').value = c.startScript || '';
  $('custom-api-stop').value = c.stopScript || '';
  $('custom-api-window').placeholder = c.contextDiscovered
    ? c.contextDiscovered.toLocaleString() + ' reported by the provider'
    : 'Leave blank - read from the provider';
}

// The level checkboxes in the connection form, one per level, in order.
function customEffortBoxes() {
  return [...$('custom-api-levels').querySelectorAll('input')];
}

function setCustomEffortLevels(levels) {
  const want = customEffortLevels(levels);
  for (const box of customEffortBoxes()) box.checked = want.includes(box.dataset.level);
}

// The levels are live only while "Send reasoning effort" is ticked: with it
// off nothing is sent at all, and live boxes would suggest otherwise. They keep
// their ticks either way, so turning reasoning back on does not lose the
// operator's choice. Each box is disabled itself rather than through the
// fieldset, so what the page reports is what the operator can actually click.
function syncCustomEffortLevels() {
  const on = $('custom-api-reasoning').checked;
  for (const box of customEffortBoxes()) box.disabled = !on;
  $('custom-api-levels').classList.toggle('off', !on);
}

async function openClaudePop() {
  accountPopEngine = currentEngine();
  accountRename = null;
  accountPopOpening = true;
  try {
    await refreshAccounts(accountPopEngine);
  } finally {
    accountPopOpening = false;
  }
  renderAccountList();
  const r = $('asst-account-cog').getBoundingClientRect();
  const pop = $('claude-pop');
  pop.hidden = false;
  pop.style.right = '16px';
  pop.style.left = 'auto';
  pop.style.top = Math.round(r.bottom + 6) + 'px';
  $('claude-backdrop').hidden = false;
  // Focus goes to the dialog itself rather than its first button, which can
  // be Sign out or Remove, so a stray Enter cannot act on an account.
  pop.focus();
}
function closeClaudePop() {
  const wasOpen = !$('claude-pop').hidden;
  // A rename that was never saved is dropped with the popover.
  accountRename = null;
  $('claude-pop').hidden = true;
  $('claude-backdrop').hidden = true;
  // Back to the button that opened it, and only when it was open, so an
  // Escape meant for another layer does not move focus here.
  if (wasOpen) $('asst-account-cog').focus();
}

// ---- Playbooks (curated routines; they fill the input, you review then send) ----
let pendingPlaybookId = null;

// Suite steps follow the Library's rule (pbcStepListed in app.js, the same
// "Show suite steps" switch): a step of a suite that owns its members is left
// out of the categories unless searched for, because picking it here would run
// one step of a build out of order. Picking the suite runs them all in order.
// app.js loads after this file, which is fine: these run when the popover opens.
function renderPlaybookList(filter) {
  const list = $('pb-list');
  list.textContent = '';
  const groups = (state && state.playbooks) || [];
  const suites = (state && state.playbookCollections) || [];
  const q = (filter || '').toLowerCase();
  let shown = 0;
  let hiddenAsSteps = 0;
  const matchingSuites = suites.filter((s) => !q || pbMatch(q, s.title, s.summary || '', s.tags || '', s.id));
  if (matchingSuites.length) {
    const head = document.createElement('div');
    head.className = 'pb-cat-head';
    head.textContent = 'suites';
    list.appendChild(head);
    for (const s of matchingSuites) {
      const b = document.createElement('button');
      b.className = 'pop-action';
      const name = document.createElement('span');
      name.textContent = s.title + ' (' + s.members.length + (s.ownsMembers ? ' steps)' : ' playbooks)') + (s.missing && s.missing.length ? ' - ' + s.missing.length + ' missing' : '');
      const sum = document.createElement('span');
      sum.className = 'pb-sum';
      sum.textContent = s.summary || '';
      b.append(name, sum);
      b.addEventListener('click', () => selectSuite(s));
      list.appendChild(b);
      shown++;
    }
  }
  for (const g of groups) {
    const items = g.items.filter((it) => {
      if (q && !pbMatch(q, it.title, it.summary || '', it.tags || '', it.id, g.category)) return false;
      if (!pbcStepListed(it, q)) { hiddenAsSteps++; return false; }
      return true;
    });
    if (!items.length) continue;
    const head = document.createElement('div');
    head.className = 'pb-cat-head';
    head.textContent = g.category;
    list.appendChild(head);
    for (const it of items) {
      const b = document.createElement('button');
      b.className = 'pop-action';
      const name = document.createElement('span');
      // Say which build a step belongs to, so running it alone is a choice.
      const step = pbcStepOf(it);
      name.textContent = it.title + (step ? ' - step in ' + step.title : '');
      const sum = document.createElement('span');
      sum.className = 'pb-sum';
      sum.textContent = it.summary || '';
      b.append(name, sum);
      b.addEventListener('click', () => selectPlaybook(it));
      list.appendChild(b);
      shown++;
    }
  }
  if (!shown) {
    const e = document.createElement('div');
    e.className = 'tree-empty';
    e.textContent = 'No playbooks match.';
    list.appendChild(e);
  }
  // Say where the steps went, so a missing step playbook does not read as gone.
  if (hiddenAsSteps) {
    const n = document.createElement('div');
    n.className = 'pb-note';
    n.textContent = hiddenAsSteps === 1
      ? '1 suite step is listed inside its suite. Search to find it.'
      : hiddenAsSteps + ' suite steps are listed inside their suite. Search to find one.';
    list.appendChild(n);
  }
}

function selectPlaybook(it) {
  pendingPlaybookId = it.id;
  const params = (it.params || '').trim();
  const directive = params && params !== 'none'
    ? `Run the "${it.title}" playbook. ${params.split(',').map((p) => p.trim() + '=<' + p.trim() + '>').join(', ')}. Follow the guide and show every change for approval.`
    : `Run the "${it.title}" playbook. Follow the guide and show every change for approval.`;
  const input = $('asst-input');
  input.value = directive;
  composerDictated = false; // the box now holds the picker's words, not dictation
  renderPlaybookChip('Playbook: ' + it.title);
  closePlaybooks();
  input.focus();
  const i = directive.indexOf('<');
  if (i >= 0) { const j = directive.indexOf('>', i); input.setSelectionRange(i, j >= 0 ? j + 1 : i); }
}

function selectSuite(s) {
  pendingPlaybookId = s.id;
  const directive = `Run the "${s.title}" playbook suite: execute its ${s.members.length} member playbooks in order, completing and verifying each with my approval before starting the next, and finish with the full documentation package.`;
  const input = $('asst-input');
  input.value = directive;
  composerDictated = false; // the box now holds the picker's words, not dictation
  renderPlaybookChip('Suite: ' + s.title);
  closePlaybooks();
  input.focus();
}

function renderPlaybookChip(title) {
  const chip = $('pb-chip');
  chip.textContent = '';
  if (!title) { chip.hidden = true; return; }
  const label = document.createElement('span');
  label.textContent = title;
  const x = document.createElement('span');
  x.className = 'pbx';
  x.textContent = 'clear';
  x.title = 'Clear the selected playbook';
  x.addEventListener('click', clearPlaybook);
  chip.append(label, x);
  chip.hidden = false;
}

function clearPlaybook() {
  pendingPlaybookId = null;
  renderPlaybookChip(null);
}

function openPlaybooks() {
  renderPlaybookList('');
  const r = $('asst-playbooks').getBoundingClientRect();
  const pop = $('pb-pop');
  pop.hidden = false;
  pop.style.left = 'auto';
  pop.style.right = '16px';
  pop.style.top = 'auto';
  pop.style.bottom = Math.round(window.innerHeight - r.top + 6) + 'px';
  $('pb-backdrop').hidden = false;
  const search = $('pb-search');
  if (search) { search.value = ''; search.focus(); }
}

function closePlaybooks() {
  const wasOpen = !$('pb-pop').hidden;
  $('pb-pop').hidden = true;
  $('pb-backdrop').hidden = true;
  // Picking a playbook focuses the composer right after this, which wins.
  if (wasOpen) $('asst-playbooks').focus();
}

function resetConvo(pid, engine = activeEngine) {
  stopThinking(pid, engine); // clear any running indicator/timer before wiping the DOM
  clearQueue(pid, engine); // a new chat must not resurrect messages queued for the old one
  const c = getConvo(pid, engine);
  // Its marks go with the wiped log; the bar stays open for a new search.
  if (find.el === c.el) { find.hits = []; find.cur = -1; find.el = null; renderFindCount(); }
  c.el.textContent = '';
  c.curBubble = null;
  c.loaded = true;
  c.attention = false;
  c.usage = null;
  c.sawText = false;
  c.held = null;
  c.msgCount = 0;
  c.longDismissedAt = null;
  c.suggestion = ''; // a guess about the conversation that was just replaced
  // Forced: an operator who had scrolled up would otherwise keep the pill over
  // an empty log.
  if (pid === activePid && c.engine === activeEngine) { $('asst-empty').hidden = false; renderUsage(pid, c.engine); renderSuggestion(); updateAttention(); scrollLog(true); }
}

// Re-read the conversation from the record main keeps, replacing what is on
// screen.
//
// Both windows draw the SAME conversation, but a user's own message is rendered
// locally and never broadcast to the other one. So the instant you type in the
// popout, the docked panel's transcript is missing that message - and missing
// it permanently, because loadHistory no-ops once a conversation has loaded.
// Popping back in is where that surfaces: the prompt you just sent is absent
// from the window you just switched to, while the run it started is plainly
// still going.
//
// Main holds the authoritative record and appends the user turn when the run
// STARTS, so re-reading it recovers the message. Three things live only in this
// DOM and are carried across by hand rather than lost:
//   - the partial text of a reply still streaming (main appends an assistant
//     turn when it ENDS, so a half-finished one is in no record yet)
//   - messages queued behind the running turn (not sent, so in no record)
//   - the in-flight message's wrapper, which the busy-rejection path re-queues
//     through; left pointing at a detached element it would re-queue a message
//     that renders nowhere
//
// A run can still be going while this waits on main, and its events keep
// arriving. Handled as they come they would land in a log that is half rebuilt:
// text above the reloaded history, and a done that follows a saved reply with
// the partial again. So they are held in c.resyncing and replayed once the log
// is whole. If one of them ends the run, main saved the reply before sending
// it, so the record is read once more and the partial is not re-added.
async function resyncHistory(pid, engine = activeEngine) {
  const c = getConvo(pid, engine);
  while (c.resyncing) await c.resyncDone;
  c.stale = false;
  const partial = c.curBubble ? (c.curBubble.dataset.raw || '') : null;
  const queued = c.queue.map((it) => it.payload);
  c.queue.length = 0;
  // The indicator lives in the log about to be wiped. Left set, it points at a
  // detached element and startThinking refuses to draw another.
  stopThinking(pid, c.engine);
  c.resyncing = [];
  let finish;
  c.resyncDone = new Promise((resolve) => { finish = resolve; });
  // Index of the last held event that ended the run; the record read after it
  // already holds everything that came before it.
  let settled = -1;
  const lastEnd = () => {
    for (let i = c.resyncing.length - 1; i >= 0; i--) {
      const ev = c.resyncing[i];
      if (ev.type === 'done' || (ev.type === 'error' && !ev.busy)) return i;
    }
    return -1;
  };
  try {
    c.el.textContent = '';
    c.curBubble = null;
    c.loaded = false;
    await loadHistory(pid, c.engine);
    while (lastEnd() > settled) {
      settled = lastEnd();
      c.el.textContent = '';
      c.curBubble = null;
      c.loaded = false;
      await loadHistory(pid, c.engine);
    }

    // Re-point the in-flight wrapper BEFORE re-adding the queue, so it lands on
    // the run's own user message rather than on a queued one behind it.
    if (c.inflight) {
      const users = c.el.querySelectorAll('.msg.user');
      c.inflight.wrap = users.length
        ? users[users.length - 1]
        : addMsg(pid, 'user', c.inflight.payload.text, c.engine).parentElement;
    }
    for (const payload of queued) {
      const item = { payload, wrap: addMsg(pid, 'user', payload.text, c.engine).parentElement };
      markQueued(pid, c, item);
      c.queue.push(item);
    }
    if (partial !== null && settled < 0) c.curBubble = addMsg(pid, 'assistant', partial, c.engine);
  } finally {
    const held = c.resyncing;
    c.resyncing = null;
    if (c.busy) startThinking(pid, undefined, c.engine);
    held.forEach((ev, i) => {
      // Up to the end of the run, its text is in the record just read, tool
      // chips are not kept in any record, and any card still waiting was
      // drawn from main. A card drawn from main is never drawn twice.
      if (i <= settled && (ev.type === 'text' || ev.type === 'tool' || ev.type === 'approval')) return;
      if (ev.type === 'approval' && ev.descriptor && findApprovalCard(c, ev.descriptor.id)) return;
      handleAssistantEvent(ev);
    });
    finish();
  }
  if (pid === activePid && c.engine === activeEngine) { $('asst-empty').hidden = c.el.children.length > 0; scrollLog(true); }
}

// A stored message as the panel shows it. A Custom API reply keeps the
// harness's own lines (the step meter, INCOMPLETE, CONTEXT FULL) in `notice`,
// apart from the model's words, so they are never replayed to the model; the
// operator still reads them under the reply, as they did when it streamed.
// A reply whose notices came between the model's words (a provider failure
// it recovered from) also keeps where each came (`notices`, offsets into the
// text), and is rebuilt in that order, as it streamed.
function transcriptText(m) {
  if (!m || !m.notice) return m ? m.text : '';
  if (Array.isArray(m.notices) && m.notices.length) {
    const text = String(m.text || '');
    let out = '';
    let pos = 0;
    for (const n of m.notices) {
      const at = Math.max(pos, Math.min(text.length, Number(n && n.at) || 0));
      out += text.slice(pos, at) + String((n && n.text) || '');
      pos = at;
    }
    return (out + text.slice(pos)).replace(/\n{3,}/g, '\n\n').trim();
  }
  return (m.text ? m.text + '\n\n' : '') + m.notice;
}

async function loadHistory(pid, engine = activeEngine) {
  const c = getConvo(pid, engine);
  // Marked on pop-in: what is drawn here may be missing prompts typed in the
  // popout, so it is re-read, keeping anything still streaming or queued. Not
  // from inside a resync already under way: that one would wait on itself.
  if (c.stale && !c.resyncing) return resyncHistory(pid, c.engine);
  if (c.loaded) return;
  c.loaded = true;
  let h;
  try {
    h = await window.cockpit.assistantHistory(pid, c.engine); // asks for THIS profile and engine, not whichever is active now
  } catch (err) {
    // A failed read must not strand the conversation as loaded-and-empty
    // until a restart: roll the flag back so the next render tries again, and
    // let the error reach the window's rejection reporter (top of this file).
    c.loaded = false;
    throw err;
  }
  // The IPC now takes the profile id, so a mismatch should be impossible. Kept
  // as a belt: if one ever comes back, the load is abandoned AND `loaded` is
  // rolled back. It was set before the await and never reset, which stranded
  // the profile with an empty log and no usage until New Chat or a restart.
  if (h.profileId && h.profileId !== pid) {
    c.loaded = false;
    return;
  }
  if (h.engine && h.engine !== c.engine) {
    c.loaded = false;
    return;
  }
  // A run already going on this conversation, started before this window was
  // (a popout opened mid-run) or in the other window, sends this window no
  // done of its own. main names it here, so Stop shows and Send queues.
  if (h.busyEngine && h.busyEngine === c.engine && !c.busy) setMainBusy(pid, c.engine);
  for (const m of h.messages || []) {
    const bubble = addMsg(pid, m.role === 'user' ? 'user' : 'assistant', transcriptText(m), c.engine);
    if (m.via === 'phone' && bubble && bubble.parentElement) markDictated(bubble.parentElement, 'from the phone');
  }
  c.msgCount = (h.messages || []).length;
  renderLongCard(pid, c.engine);
  if (c.mainBusy) startThinking(pid, undefined, c.engine);
  if (h.usage) c.usage = h.usage;
  await drawPendingApprovals(pid, c.engine);
  if (pid === activePid && c.engine === activeEngine) { $('asst-empty').hidden = c.el.children.length > 0; renderUsage(pid, c.engine); scrollLog(true); }
}

// Approval cards main still holds for this conversation. A card raised before
// the assistant was popped out, or before it was popped back in (which redraws
// the log), was on no screen, and the run would wait on it until Stop. Main
// keeps every waiting card, so the window that now shows the conversation
// draws any it does not already have.
async function drawPendingApprovals(pid, engine) {
  let res;
  try { res = await window.cockpit.assistantPendingApprovals(pid, engine); } catch { return; }
  if (!res || res.profileId !== pid || !Array.isArray(res.approvals)) return;
  const c = getConvo(pid, engine);
  for (const d of res.approvals) {
    if (!d || d.id == null || findApprovalCard(c, d.id)) continue;
    addApproval(pid, d, c.engine);
  }
}
function findApprovalCard(c, id) {
  return Array.from(c.el.children).find((el) => el.classList.contains('approval') && el.dataset.id === String(id)) || null;
}

// The chat follows new output only while the operator is at the end of it.
// This used to set scrollTop to the end on every event, so each new block,
// tool chip or thinking row pulled an operator reading further up back down,
// often two or three times for one event.
// Following is decided by the operator's own scrolling (the listeners below),
// never measured here: every caller has already appended its element, which by
// itself puts the old end out of reach, so a measurement here would stop the
// chat following an operator sitting at the end.
// force: the operator sent a message, opened, switched or started a
// conversation, or clicked the pill. Everything else only follows.
const LOG_FOLLOW_PX = 48;
// Everything in the log is in view, so the view is at its end however it was
// scrolled. A closed panel reports no height at all, which says nothing.
function logFits(log) {
  return log.clientHeight > 0 && log.scrollHeight <= log.clientHeight;
}
function scrollLog(force) {
  const log = $('asst-log');
  // The one measurement here can only start following, never stop it: output
  // that still fits with everything else is in view wherever the view was.
  if (force || logPinned || logFits(log)) {
    log.scrollTop = log.scrollHeight;
    logLastTop = log.scrollTop;
    logPinned = true;
    logMissed = false;
  } else {
    logMissed = true;
  }
  renderLogJump();
}
function renderLogJump() {
  const b = $('asst-jump');
  if (!b) return;
  b.hidden = logPinned;
  b.classList.toggle('new', logMissed);
  b.textContent = logMissed ? 'New output below' : 'Jump to latest';
}
{
  const log = $('asst-log');
  log.addEventListener('scroll', () => {
    // A closed panel reports 0 with no layout behind it, which is not a place
    // the operator scrolled to.
    if (!log.clientHeight) return;
    const gap = log.scrollHeight - log.scrollTop - log.clientHeight;
    const up = log.scrollTop < logLastTop;
    logLastTop = log.scrollTop;
    // A move up that leaves the end lets go. Removing the thinking row also
    // moves the view up, but leaves it AT the end, so it does not. On the way
    // back down, coming within LOG_FOLLOW_PX of the end follows again.
    if (up && gap > 2) logPinned = false;
    else if (gap <= LOG_FOLLOW_PX) { logPinned = true; logMissed = false; }
    renderLogJump();
  });
  // An upward wheel turn is known before the smooth scroll it starts reports a
  // position, and its first frames are still within LOG_FOLLOW_PX of the end.
  // Output landing in that gap would cancel the scroll and pull the view back.
  log.addEventListener('wheel', (e) => {
    if (e.deltaY >= 0 || e.ctrlKey || log.scrollHeight <= log.clientHeight) return;
    // A box inside a card that scrolls on its own (a long request body) takes
    // the turn while it can still move up, and the log does not move.
    for (let n = e.target; n && n !== log; n = n.parentElement) {
      if (n.scrollTop > 0 && n.scrollHeight > n.clientHeight) return;
    }
    logPinned = false;
    renderLogJump();
  }, { passive: true });
  // Rows going away while the view sat at the very top (Stop taking the queue
  // and the thinking row), or the panel growing, can bring everything into
  // view with no scroll reported, as the position did not change. The pill
  // would stay over a log with nothing to scroll, and the next output would
  // not be followed. So the sizes are watched: the log's own box, and each
  // conversation in it, which is made when its profile is first shown.
  if (typeof ResizeObserver === 'function') {
    const sized = new ResizeObserver(() => {
      if (logPinned || !logFits(log)) return;
      logPinned = true;
      logMissed = false;
      renderLogJump();
    });
    sized.observe(log);
    for (const el of log.children) sized.observe(el);
    if (typeof MutationObserver === 'function') {
      new MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) sized.observe(n);
      }).observe(log, { childList: true });
    }
  }
  const jump = $('asst-jump');
  // A pressed button takes the keyboard, and the pill hides itself as it is
  // clicked, which would leave the keyboard with nothing and a draft being
  // typed without its caret. So a mouse press leaves the keyboard where it
  // was, and a press from the keyboard hands it to the composer.
  jump.addEventListener('mousedown', (e) => e.preventDefault());
  jump.addEventListener('click', () => {
    const had = document.activeElement === jump;
    scrollLog(true);
    if (had) $('asst-input').focus();
  });
  // The pill lies over the log without being inside it, so a wheel turn over
  // it would scroll nothing. It is passed on to the log.
  jump.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) log.scrollTop += e.deltaY;
  }, { passive: true });
}

function addMsg(pid, role, text, engine = activeEngine) {
  const c = getConvo(pid, engine);
  if (pid === activePid && c.engine === activeEngine) $('asst-empty').hidden = true;
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + role;
  const who = document.createElement('div');
  who.className = 'who';
  const whoName = document.createElement('span');
  whoName.className = 'who-name';
  whoName.textContent = role === 'user' ? 'You' : role === 'error' ? 'Error' : 'Assistant';
  const whoTime = document.createElement('span');
  whoTime.className = 'msg-time';
  whoTime.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  who.append(whoName, whoTime);
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (role === 'assistant') {
    bubble.dataset.raw = text || '';
    bubble.innerHTML = mdToHtml(text || '');
  } else {
    bubble.textContent = text || '';
  }
  wrap.append(who, bubble);
  if (role === 'assistant') {
    const copy = document.createElement('button');
    copy.className = 'msg-copy';
    copy.textContent = 'Copy';
    copy.addEventListener('click', () => {
      window.cockpit.copyText(bubble.dataset.raw || bubble.textContent || '');
      copy.textContent = 'Copied';
      copy.classList.add('done');
      setTimeout(() => { copy.textContent = 'Copy'; copy.classList.remove('done'); }, 1400);
    });
    wrap.appendChild(copy);
  }
  c.el.appendChild(wrap);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
  findConversationChanged(c); // an open find bar counts the new message too
  return bubble;
}

// ---- subtask row ----
// A subtask sends tenant data to the company running the worker. A card says so
// in Approve and Read-only, and in Auto-run only the first time, so this row is
// what shows it every time: who, how it went, and it opens to the task, the tools
// used and the report. Live only, as tool chips are: the audit log and the
// worker's transcript are the record.
function addSubtaskRow(pid, s, engine = activeEngine) {
  if (!s || !s.id) return;
  const c = getConvo(pid, engine);
  if (!c.subtasks) c.subtasks = new Map();
  let row = c.subtasks.get(s.id);
  if (!row) {
    const el = document.createElement('details');
    el.className = 'subtask-row';
    const summary = document.createElement('summary');
    const body = document.createElement('div');
    body.className = 'subtask-body';
    el.append(summary, body);
    c.el.appendChild(el);
    row = { summary, body };
    c.subtasks.set(s.id, row);
  }
  row.summary.textContent = 'Subtask to ' + s.worker + ': ' + s.status;
  row.body.textContent = '';
  const block = (title, text) => {
    const head = document.createElement('div');
    head.className = 'subtask-head';
    head.textContent = title;
    const value = document.createElement('pre');
    value.textContent = text;
    row.body.append(head, value);
  };
  block('Sent to', String(s.company || ''));
  block('Task', String(s.task || ''));
  if (Array.isArray(s.tools) && s.tools.length) block('Tools used', s.tools.join(', '));
  if (s.report) block('Report', String(s.report));
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}
// ---- end subtask row ----

function addToolChip(pid, tool, engine = activeEngine) {
  const name = tool.name || '';
  if (name.endsWith('graph_write')) return; // shown by the approval card
  if (name.endsWith('subtask_run')) return; // has its own row
  const chip = document.createElement('div');
  chip.className = 'toolchip';
  const dot = document.createElement('span');
  dot.className = 'tc-dot';
  chip.appendChild(dot);
  const label = document.createElement('span');
  if (name.endsWith('graph_read')) {
    const p = (tool.input && tool.input.path) || '';
    label.textContent = 'Reading ' + (p.length > 46 ? p.slice(0, 46) + '...' : p);
  } else if (name.endsWith('web_fetch')) {
    // An outbound request to an address the MODEL chose, and the only cockpit
    // tool that leaves the tenant's own services. It raises no approval card -
    // its safety is the address rules, not the operator reading a URL - so the
    // chip saying where it went is the whole visibility. Host only, never the
    // query: a query string can carry a token, a session id, or a search naming
    // a client, which is the same reason the diagnostic line drops it.
    let host = '';
    try { host = new URL(String((tool.input && tool.input.url) || '')).host; } catch { host = ''; }
    label.textContent = host ? 'Fetching ' + host : 'Fetching a page';
  } else {
    label.textContent = 'Using ' + name.replace(/^mcp__[^_]+__/, '');
  }
  chip.appendChild(label);
  const c = getConvo(pid, engine);
  c.el.appendChild(chip);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}

function addApproval(pid, d, engine = activeEngine) {
  // A low-risk proposal is answered through its own bridge methods, which main
  // refuses for any other card, so it never shares the generic Approve wiring.
  if (d && d.kind === 'lowrisk') return addLowriskProposal(pid, d, engine);
  // A structured question from the assistant. Same card list, same id, same
  // redraw - but its answer is what was chosen or typed, not Approve/Reject,
  // so it has its own bridge method too (main refuses the wrong one for either).
  if (d && d.kind === 'question') return addQuestion(pid, d, engine);
  const c = getConvo(pid, engine);
  const card = document.createElement('div');
  card.className = 'approval';
  card.dataset.id = String(d.id);

  const label = document.createElement('div');
  label.className = 'ap-label';
  label.textContent = d.kind === 'graph_write' || d.kind === 'app_write' ? 'Approve change' : d.kind === 'confirm' ? 'The assistant is asking' : d.kind === 'draft' ? 'Approve this email' : 'Approve action';
  // A catalog operation carries its own heading, built in main from the class
  // the application gave it. One that moves money or deletes is marked so the
  // heading reads differently at a glance, not only in its words.
  if (d.kind === 'app_action') {
    label.textContent = String(d.heading || 'Approve a change');
    if (d.class === 'destructive' || d.class === 'money') label.classList.add('ap-label-danger');
  }
  card.appendChild(label);

  const summary = document.createElement('div');
  summary.className = 'ap-summary';
  summary.textContent = d.summary;
  card.appendChild(summary);
  // Raised while a low-risk agreement is active: this one is not on it.
  if (d.lowrisk && typeof d.lowrisk === 'object') {
    const out = document.createElement('div');
    out.className = 'ap-lowrisk-out';
    out.textContent = String(d.lowrisk.note || 'Not covered by the low-risk agreement: it waits for you.');
    card.appendChild(out);
  }

  // Every change to a tenant is tracked in a ticket, so the card shows the work
  // this change is PART OF, not just the request. Approving "PATCH /policies/1"
  // with no idea what it belongs to, what was proposed, how many changes have
  // already gone in under it, or how to undo it, is how a change gets waved
  // through. The ticket line is the context; the request below is the detail.
  if (d.ticket) {
    const ctx = document.createElement('div');
    ctx.className = 'ap-ticket';

    const head = document.createElement('div');
    head.className = 'ap-tk-head';
    const chip = document.createElement('span');
    chip.className = 'ap-tk-id';
    chip.textContent = d.ticket;
    head.appendChild(chip);
    const title = document.createElement('span');
    title.className = 'ap-tk-title';
    title.textContent = d.ticketTitle || '';
    head.appendChild(title);
    if (d.changeNo) {
      const no = document.createElement('span');
      no.className = 'ap-tk-no';
      no.textContent = 'change ' + d.changeNo;
      head.appendChild(no);
    }
    ctx.appendChild(head);

    if (d.ticketProposal) {
      const prop = document.createElement('div');
      prop.className = 'ap-tk-line';
      const k = document.createElement('span');
      k.className = 'ap-tk-key';
      k.textContent = 'Proposed';
      prop.appendChild(k);
      prop.appendChild(document.createTextNode(d.ticketProposal));
      ctx.appendChild(prop);
    }
    if (d.rollback) {
      const rb = document.createElement('div');
      rb.className = 'ap-tk-line';
      const k = document.createElement('span');
      k.className = 'ap-tk-key';
      k.textContent = 'Rollback';
      rb.appendChild(k);
      rb.appendChild(document.createTextNode(d.rollback));
      ctx.appendChild(rb);
    }
    card.appendChild(ctx);
  }

  const details = document.createElement('details');
  details.className = 'ap-req';
  // A confirm card exists to be read before answering, so it opens expanded.
  // A confirm card and a draft both exist to be READ before answering. The
  // draft especially: the operator is approving this exact message, so making
  // them expand it first is how an unread email gets approved.
  // A catalog operation opens expanded too: the exact values ARE the decision,
  // an amount or a record id, and a folded request is how one gets approved
  // unread.
  if (d.kind === 'confirm' || d.kind === 'draft' || d.kind === 'app_action') details.open = true;
  const sm = document.createElement('summary');
  sm.textContent = d.kind === 'confirm' ? 'What will run' : d.kind === 'draft' ? 'The email' : d.kind === 'app_action' ? 'What will be sent' : 'Show request';
  details.appendChild(sm);
  const pre = document.createElement('pre');
  if (d.kind === 'confirm') {
    pre.textContent = d.details || '(no further detail given)';
  } else if (d.kind === 'draft') {
    // The whole email, as an email: the operator is agreeing to this text
    // landing in their Drafts under their name, so it is shown the way they
    // will read it rather than as a JSON request body.
    const head = [
      `Mailbox: ${d.mailbox}`,
      d.reply ? 'Reply in the existing thread. Recipients and subject come from the original message.' : `To:      ${(d.to || []).join(', ')}`,
      (d.cc || []).length ? `Cc:      ${d.cc.join(', ')}` : '',
      d.reply ? '' : `Subject: ${d.subject}`,
    ].filter(Boolean).join('\n');
    pre.textContent = `${head}\n\n${d.body}\n\nThis creates a DRAFT. It is not sent; you send it yourself.`;
  } else if (d.kind === 'graph_write') {
    pre.textContent = `${d.method} ${d.path}` + (d.body != null ? '\n\n' + JSON.stringify(d.body, null, 2) : '');
  } else if (d.kind === 'app_write') {
    // One of the operator's OWN applications, not Microsoft. The effect line
    // leads, because two of these send mail to a client and the request line
    // on its own does not say so.
    pre.textContent =
      (d.effect ? d.effect + '\n\n' : '') +
      d.method + ' ' + d.path + (d.body != null ? '\n\n' + JSON.stringify(d.body, null, 2) : '');
  } else if (d.kind === 'app_action') {
    // The application's own effect sentence leads, then which operation and
    // what kind of act it is, then the exact parameters and the exact request.
    // Every value here came from the one resolution main will send.
    const params = d.params && Object.keys(d.params).length ? JSON.stringify(d.params) : '(none)';
    pre.textContent =
      (d.effect ? d.effect + '\n\n' : '') +
      `Application: ${d.app || ''}\n` +
      `Operation:   ${d.title || ''} (${d.operation || ''})\n` +
      `Class:       ${d.class || ''}\n` +
      `Params:      ${params}\n\n` +
      d.method + ' ' + d.path + (d.body != null ? '\n\n' + JSON.stringify(d.body, null, 2) : '\n\n(no body)');
  } else if (d.kind === 'bash' || d.kind === 'pwsh') {
    pre.textContent = d.command || JSON.stringify(d.input, null, 2);
  } else if (d.kind === 'portal') {
    // A pointer action (portal_click_at, portal_type_at) names a point on a
    // screenshot instead of a ref, and may press one key after typing.
    const where = d.point
      ? `at ${d.point.x}, ${d.point.y} on screenshot ${d.point.shot}`
      : `(ref ${d.ref})`;
    pre.textContent =
      (d.action === 'type' ? 'Type into element ' : 'Click element ') + where + ' in the portal' +
      // What the page has under the point when the card was raised, so the
      // operator approves the real control and not only the agent's label.
      (d.point ? '\n\nUnder that point: ' + (d.target
        ? `${d.target.tag || ''} "${d.target.label || ''}"` + (d.target.frame ? ` in frame ${d.target.frame}` : '')
        : 'not checked') : '') +
      (d.action === 'type' && d.text != null ? `\n\nText: ${d.text}` : '') +
      (d.key ? `\nThen press: ${d.key}` : '');
  } else if (d.kind === 'file') {
    const i = d.input || {};
    const content = i.content ?? i.new_string ?? i.new_str ?? '';
    pre.textContent = `${i.file_path || i.notebook_path || ''}\n\n` + (typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  } else {
    pre.textContent = `${d.tool || ''}\n\n` + JSON.stringify(d.input, null, 2);
  }
  details.appendChild(pre);
  card.appendChild(details);

  // A request_approval card is the agent's recommendation, and the operator
  // reaches an alternative by saying No. A bare No tells the agent only that
  // it was wrong, so it guesses again or falls back to a menu in prose; the
  // note says what instead and goes back with the No. Only a card main marked
  // for it has one: a card for a real change is approved or rejected as is.
  //
  // The field sits inside a label with a caption that stays visible while the
  // operator types. The placeholder alone was the only hint that the note
  // goes with No, and it disappears with the first character typed.
  let note = null;
  if (d.declineNote === true) {
    const noteBox = document.createElement('label');
    noteBox.className = 'ap-note-box';
    const cap = document.createElement('span');
    cap.className = 'ap-note-cap';
    cap.textContent = 'Note for the assistant, sent only with No: what should it do instead?';
    note = document.createElement('input');
    note.type = 'text';
    note.className = 'ap-note';
    note.maxLength = 1000;
    note.placeholder = 'Optional, e.g. use a different address';
    noteBox.append(cap, note);
    card.appendChild(noteBox);
  }

  const actions = document.createElement('div');
  actions.className = 'ap-actions';
  const reject = document.createElement('button');
  reject.className = 'btn-ghost';
  reject.textContent = d.kind === 'confirm' ? 'No' : 'Reject';
  const approve = document.createElement('button');
  approve.className = 'btn-primary';
  approve.textContent = d.kind === 'confirm' ? 'Yes, proceed' : 'Approve';
  actions.append(reject, approve);
  card.appendChild(actions);

  // A note typed on the card means the answer is No. The card is worded as a
  // bundle ("I will do A, send alerts to B, and add C"), so the natural reply
  // is a qualified yes, "yes, but alerts to steven@", and a Yes sends no note:
  // the agent would apply the recommendation without the change, and in
  // Auto-run nothing after this card stops the writes that follow. So while
  // there is text, Yes is off and No says it sends the note.
  const noteTyped = () => !!(note && String(note.value || '').trim());
  const noLabel = reject.textContent;
  const syncNote = () => {
    if (!note || card.classList.contains('resolved')) return;
    const typed = noteTyped();
    approve.disabled = typed;
    reject.textContent = typed ? 'No, send note' : noLabel;
  };
  if (note) {
    note.addEventListener('input', syncNote);
    // Enter sends the No with the note, as a one-line reply box would. Not
    // while an input method is composing, and not with the field empty: an
    // empty field is not a decision.
    note.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || !noteTyped()) return;
      e.preventDefault();
      decide(false);
    });
  }

  const decide = (ok) => {
    if (card.classList.contains('resolved')) return;
    // A Yes with a note on the card is not sent, whatever enabled the button
    // (a value set without an input event, say). Sending it would drop the
    // note, and the card would read "Approved" over it. The buttons are put
    // right instead, so the card shows why nothing happened.
    if (ok && noteTyped()) { syncNote(); return; }
    // Only a No carries the note, and an empty one sends the plain call.
    const said = !ok && note ? String(note.value || '').trim() : '';
    let answer;
    try { answer = said ? window.cockpit.assistantApproval(d.id, ok, said) : window.cockpit.assistantApproval(d.id, ok); } catch { answer = undefined; }
    card.classList.add('resolved');
    if (note) note.disabled = true;
    const v = document.createElement('div');
    v.className = 'ap-verdict ' + (ok ? 'approved' : 'rejected');
    // Said back on the card, as text: the note is now the only record of what
    // the operator asked for instead.
    v.textContent = ok ? 'Approved' : said ? 'Rejected, with your note: ' + said : 'Rejected';
    card.appendChild(v);
    // Main refuses an approval while a low-risk summary holds the profile (the
    // agreement ended while this card was up), so the card must not read
    // "Approved".
    // And main answers { error } when the card is no longer waiting at all
    // (its run ended before the click reached it). Nothing was sent then,
    // whichever button was pressed, so the card must not read as a decision.
    const notSent = (why) => {
      v.className = 'ap-verdict rejected';
      v.textContent = 'Not sent: ' + String(why);
    };
    Promise.resolve(answer).then((r) => {
      if (ok && r && r.refused) {
        v.className = 'ap-verdict rejected';
        v.textContent = 'Refused: the low-risk agreement ended';
      } else if (r && r.error) {
        notSent(r.error);
      }
    }, (e) => notSent((e && e.message) || 'The answer could not be sent.'));
    // The verdict puts the model straight back to work (running the tool, then
    // often minutes of generating the next step). Without the indicator the
    // chat sits dead silent after Approve and reads as a hang.
    if (getConvo(pid, c.engine).busy) startThinking(pid, undefined, c.engine);
  };
  approve.addEventListener('click', () => decide(true));
  reject.addEventListener('click', () => decide(false));

  c.el.appendChild(card);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}

// ---- structured questions (begin)
// The assistant can ask the operator a question with options instead of
// guessing. Before this it could ask and never be heard: the question went out
// as a tool call, nothing here drew it, and the run sat waiting on an answer
// that could not come while the operator sat waiting on a blade that was never
// drawn.
//
// The card is built here and nowhere else, taking only the descriptor and the
// callback that carries the answer away, so it can be driven straight from a
// test. Every string on it came from the model, so all of it is set as text.
function buildQuestionCard(d, send) {
  const qEl = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
  };
  const questions = Array.isArray(d.questions) ? d.questions : [];
  const card = qEl('div', 'approval question-card');
  card.dataset.id = String(d.id);
  card.appendChild(qEl('div', 'ap-label', 'The assistant is asking'));
  const title = typeof d.title === 'string' ? d.title.trim() : '';
  // With one untitled question the summary would just say the question again,
  // and the question is right below it.
  if (title) card.appendChild(qEl('div', 'ap-summary', title));
  else if (questions.length > 1) card.appendChild(qEl('div', 'ap-summary', questions.length + ' questions before it goes on'));

  const blocks = [];
  for (const q of questions) {
    const multi = q && q.multiSelect === true;
    const options = q && Array.isArray(q.options) ? q.options : [];
    const box = qEl('div', 'qa-q');
    const head = qEl('div', 'qa-head');
    if (q && q.header) head.appendChild(qEl('span', 'qa-chip', q.header));
    head.appendChild(qEl('span', 'qa-hint', multi ? 'Pick any that apply' : 'Pick one'));
    box.appendChild(head);
    box.appendChild(qEl('div', 'qa-text', (q && q.question) || ''));

    const opts = qEl('div', 'qa-opts');
    const buttons = [];
    const other = qEl('input', 'qa-other');
    other.type = 'text';
    other.placeholder = options.length ? 'Something else (type your own answer)' : 'Type your answer';
    for (const o of options) {
      const b = qEl('button', 'qa-opt');
      b.type = 'button';
      b.appendChild(qEl('span', 'qa-opt-label', (o && o.label) || ''));
      if (o && o.description) b.appendChild(qEl('span', 'qa-opt-desc', o.description));
      b.dataset.label = (o && o.label) || '';
      b.addEventListener('click', () => {
        if (card.classList.contains('resolved')) return;
        const on = !b.classList.contains('picked');
        // One answer per question unless the tool asked for several: picking
        // one clears the others, and clears a typed answer that would
        // otherwise silently win over it.
        if (!multi) {
          for (const x of buttons) x.classList.remove('picked');
          if (on) other.value = '';
        }
        b.classList.toggle('picked', on);
      });
      buttons.push(b);
      opts.appendChild(b);
    }
    if (buttons.length) box.appendChild(opts);
    // THE OPERATOR IS NEVER FORCED INTO AN OPTION THAT DOES NOT FIT. What is
    // typed here is the answer to this question; for a multi-select it joins
    // what was ticked.
    other.addEventListener('input', () => {
      if (card.classList.contains('resolved')) return;
      if (!multi && other.value.trim()) for (const x of buttons) x.classList.remove('picked');
    });
    box.appendChild(other);
    card.appendChild(box);
    blocks.push({ question: (q && q.question) || '', multi, buttons, other, max: options.length + 1 });
  }

  const collect = () => {
    const answers = {};
    for (const b of blocks) {
      if (!b.question) continue;
      const typed = String(b.other.value || '').trim();
      const picked = b.buttons.filter((x) => x.classList.contains('picked')).map((x) => x.dataset.label);
      if (b.multi) {
        const list = picked.concat(typed ? [typed] : []).slice(0, b.max);
        if (list.length) answers[b.question] = list;
      } else {
        const one = typed || picked[0] || '';
        if (one) answers[b.question] = one;
      }
    }
    return answers;
  };

  const actions = qEl('div', 'ap-actions');
  const skip = qEl('button', 'btn-ghost qa-skip', 'Skip');
  skip.type = 'button';
  const answer = qEl('button', 'btn-primary qa-send', 'Send answer');
  answer.type = 'button';
  actions.append(skip, answer);
  card.appendChild(actions);

  const settle = (answers) => {
    if (card.classList.contains('resolved')) return;
    card.classList.add('resolved');
    const said = Object.keys(answers).map((k) => {
      const v = answers[k];
      return (Array.isArray(v) ? v.join(', ') : v);
    });
    // Said back on the card, because the answer is now the only record of what
    // the operator chose: the question itself scrolls away behind the work.
    const v = qEl('div', 'ap-verdict ' + (said.length ? 'approved' : 'rejected'), said.length ? 'Answered: ' + said.join(' | ') : 'Skipped: no answer given');
    card.appendChild(v);
    try { send({ answers }); } catch {}
  };
  answer.addEventListener('click', () => settle(collect()));
  skip.addEventListener('click', () => settle({}));
  return card;
}

function addQuestion(pid, d, engine = activeEngine) {
  const c = getConvo(pid, engine);
  const card = buildQuestionCard(d, (payload) => {
    // The card already reads "Answered" or "Skipped". Main answers { error }
    // when the question is no longer waiting (its run ended first), and then
    // nothing received the answer, so the card says that instead.
    const notSent = (why) => {
      const v = card.querySelector('.ap-verdict');
      if (!v) return;
      v.className = 'ap-verdict rejected';
      v.textContent = 'Not sent: ' + String(why);
    };
    let answer;
    try { answer = window.cockpit.assistantQuestion(d.id, payload.answers); } catch (e) { answer = { error: (e && e.message) || 'The answer could not be sent.' }; }
    Promise.resolve(answer).then((r) => {
      if (r && r.error) notSent(r.error);
    }, (e) => notSent((e && e.message) || 'The answer could not be sent.'));
    // The answer puts the model straight back to work, often for minutes.
    // Without the indicator the panel sits silent and reads as a hang.
    if (getConvo(pid, c.engine).busy) startThinking(pid, undefined, c.engine);
  });
  c.el.appendChild(card);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}
// ---- structured questions (end)

// ---- low-risk agreements (begin)
// The operator and the agent can agree that one ticket's task is low risk, so
// its listed changes run without a card each. Main owns the agreement and
// enforces every rule; this page only draws three things from what main sends:
// the proposal card, the chip while an agreement runs, and the summary card
// once it ends. Every name, task and request on them came from the agent or
// the tenant, so all of it is set as text, never as markup.

// profileId -> the agreement main last sent (null when there is none).
const lowriskState = new Map();
// profileId -> how many pushes have arrived. A state query that set out before
// a push lands after it would otherwise draw the older agreement over the newer.
const lowriskPushes = new Map();
// What the panel was last built from, so a push that changes nothing does not
// rebuild the summary under the operator's cursor.
let lowriskDrawn = null;
let lowriskChipLeft = null;

// The page's own list, not the agent's: what still stops is the same for every
// agreement and must be on the card whatever the proposal carried. Every line
// is enforced by main's gate while the agreement is active in the conversation
// that proposed it: each waits for its own approval card before it runs.
const LOWRISK_STILL_STOPS = [
  'Every change not on the list above: users, licences, roles, Conditional Access, apps, policies, Exchange and Intune',
  'Any delete of a group, site, list, item or page',
  'PowerShell, shell commands, file edits and portal clicks',
  'Graph permission consent, mail drafts and playbook overwrites',
  'Batch requests, and any group or site not named here or created under this agreement',
];
// Only a Claude conversation can reach this card: the gate refuses a proposal
// from Codex and from a Custom API conversation, so the note names Claude
// rather than the engine the card arrived on.
const LOWRISK_SCOPE_NOTE =
  'The agreement and these stops apply to this Claude conversation only. Another conversation on this profile keeps its usual gates, and Codex and Custom API conversations cannot make an agreement.';
const LOWRISK_END_TEXT = {
  ticket_done: 'The ticket was closed.',
  cap_changes: 'It reached its change limit.',
  cap_time: 'It reached its time limit.',
  failed: 'A change failed.',
  operator: 'You ended it.',
  stop: 'You pressed Stop.',
  mode: 'Auto-run was switched off.',
  dictated: 'A dictated message was sent, which runs in Approve mode.',
  profile: 'A different tenant profile was selected.',
  conversation: 'The conversation was switched or cleared.',
  account: 'The Claude account was switched.',
  ticket_changed: 'The agent made a change under a different ticket.',
  record_failed: 'A change could not be written to the ticket.',
};

// Time left as main words it: Xh Ym, Ym under an hour, and 0m once past, never
// a negative number.
function lowriskLeft(ms) {
  const m = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}
function lowriskChipText(a) {
  const n = Math.max(0, Number(a.changeCount) || 0);
  const max = Math.max(0, Number(a.maxChanges) || 50);
  return `Low-risk: ${n} of ${max} changes, ${lowriskLeft(Number(a.deadline) - Date.now())} left`;
}
function lowriskLimitText(limits) {
  const l = limits || {};
  const changes = Number(l.maxChanges) || 50;
  const mins = Number(l.maxMinutes) || 120;
  const time = mins % 60 === 0 ? `${mins / 60} hour${mins === 60 ? '' : 's'}` : `${mins} minutes`;
  return `At most ${changes} changes and ${time}, whichever comes first.`;
}

// A labelled line in the style of the ticket context on approval cards.
function lrLine(key, text) {
  const line = elem('div', 'ap-tk-line lr-line');
  line.appendChild(elem('span', 'ap-tk-key', key));
  line.appendChild(document.createTextNode(text == null ? '' : String(text)));
  return line;
}
function lrList(title, items, empty) {
  const sec = elem('div', 'lr-sec');
  sec.appendChild(elem('div', 'lr-sec-title', title));
  if (!items.length) { sec.appendChild(elem('div', 'lr-empty', empty)); return sec; }
  const ul = elem('ul', 'lr-list');
  for (const it of items) ul.appendChild(elem('li', '', it));
  sec.appendChild(ul);
  return sec;
}
const lrArr = (v) => (Array.isArray(v) ? v : []);

function addLowriskProposal(pid, d, engine = activeEngine) {
  const c = getConvo(pid, engine);
  const card = elem('div', 'approval lowrisk-proposal');
  card.dataset.id = String(d.id);
  card.appendChild(elem('div', 'ap-label', 'Low-risk agreement'));
  card.appendChild(elem('div', 'ap-summary', d.summary || ''));

  const ctx = elem('div', 'ap-ticket');
  const head = elem('div', 'ap-tk-head');
  head.appendChild(elem('span', 'ap-tk-id', d.ticket || ''));
  head.appendChild(elem('span', 'ap-tk-title', d.ticketTitle || ''));
  if (d.ticketStatus) head.appendChild(elem('span', 'ap-tk-no', d.ticketStatus));
  ctx.appendChild(head);
  ctx.appendChild(lrLine('Task', d.task || ''));
  if (d.reason) ctx.appendChild(lrLine('Reason', d.reason));
  ctx.appendChild(lrLine('Cloud', d.cloudLabel || d.cloud || ''));
  card.appendChild(ctx);

  card.appendChild(lrList('Operations it may use', lrArr(d.operations).map((o) => (o && (o.label || o.id)) || ''), 'None'));
  card.appendChild(lrList('Groups', lrArr(d.groups).map((g) => `${(g && g.displayName) || '(no name)'} (${(g && g.id) || ''})`), 'None named. Only groups created under this agreement.'));
  card.appendChild(lrList('Sites', lrArr(d.sites).map((s) => [s && s.displayName, s && s.webUrl, s && s.id].filter(Boolean).join(' - ')), 'None named. Only sites created under this agreement.'));
  card.appendChild(lrList('Limits', [lowriskLimitText(d.limits)], ''));
  if (d.howItWorks) card.appendChild(elem('p', 'lr-note', d.howItWorks));
  if (lrArr(d.endsWhen).length) card.appendChild(lrList('It ends when', lrArr(d.endsWhen).map(String), ''));
  card.appendChild(lrList('Still waits for your approval before it runs, or is refused', LOWRISK_STILL_STOPS, ''));
  card.appendChild(elem('p', 'lr-note lr-scope', LOWRISK_SCOPE_NOTE));

  const actions = elem('div', 'ap-actions');
  const decline = elem('button', 'btn-ghost lr-decline', 'Decline');
  decline.type = 'button';
  const approve = elem('button', 'btn-primary lr-approve', 'Approve agreement');
  approve.type = 'button';
  actions.append(decline, approve);
  card.appendChild(actions);

  const decide = (ok) => {
    if (card.classList.contains('resolved')) return;
    let answer;
    try {
      answer = ok ? window.cockpit.assistantLowriskApprove(d.id) : window.cockpit.assistantLowriskDecline(d.id);
    } catch (e) {
      answer = ok ? { error: (e && e.message) || 'The approval could not be sent.' } : undefined;
    }
    card.classList.add('resolved');
    const verdict = elem('div', 'ap-verdict ' + (ok ? 'approved' : 'rejected'), ok ? 'Agreement approved' : 'Declined');
    card.appendChild(verdict);
    // Main says when nothing started: an end condition (Stop, a mode change,
    // a profile or conversation switch, the ticket closing) voided the
    // proposal while this card was up. The card must not read as approved.
    const notStarted = (why) => {
      verdict.className = 'ap-verdict rejected';
      verdict.textContent = 'Not started: ' + String(why);
    };
    if (ok) {
      Promise.resolve(answer).then((r) => {
        if (r && r.voided) notStarted(r.voided);
        else if (r && r.error) notStarted(r.error);
      }, (e) => notStarted((e && e.message) || 'The approval could not be sent.'));
    } else {
      // A Decline that never reached main still reads as declined, which is
      // the safe reading (nothing was approved), but the rejection is caught
      // so it is not an unhandled one, and the card says it was not sent.
      Promise.resolve(answer).catch(() => {
        verdict.textContent = 'Declined here, but it could not be sent. Nothing was approved.';
      });
    }
    if (getConvo(pid, c.engine).busy) startThinking(pid, undefined, c.engine);
  };
  approve.addEventListener('click', () => decide(true));
  decline.addEventListener('click', () => decide(false));
  // Relaxing the gate for a whole task takes a deliberate press. Enter on a
  // focused Approve (landed on by tabbing, or a stray Enter meant for the
  // message box) does nothing; a click or Space does.
  approve.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); }
  });

  c.el.appendChild(card);
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}

function lrChangeState(ch) {
  if (ch.result === 'failed') return { cls: 'bad', text: 'Failed' + (ch.status ? ` (HTTP ${ch.status})` : '') };
  if (ch.result === 'pending') return { cls: 'warn', text: 'No result' };
  return { cls: 'good', text: 'Applied' + (ch.status ? ` (HTTP ${ch.status})` : '') };
}

function buildLowriskChip(pid, a) {
  const chip = elem('div', 'lr-chip');
  chip.setAttribute('role', 'status');
  const text = elem('span', 'lr-chip-text', lowriskChipText(a));
  lowriskChipLeft = text;
  const end = elem('button', 'btn-ghost lr-end', 'End');
  end.type = 'button';
  end.title = 'End the low-risk agreement now';
  const err = elem('div', 'lr-err');
  err.hidden = true;
  end.addEventListener('click', async () => {
    end.disabled = true;
    err.hidden = true;
    let res;
    try { res = await window.cockpit.assistantLowriskEnd(pid); } catch (e) { res = { error: (e && e.message) || 'Could not end the agreement.' }; }
    if (res && res.error) { err.textContent = String(res.error); err.hidden = false; end.disabled = false; }
  });
  chip.append(text, end);
  const pending = lrArr(a.created && a.created.pendingSites);
  const box = elem('div', 'lr-chip-wrap');
  box.appendChild(chip);
  if (pending.length) box.appendChild(elem('div', 'lr-chip-note', 'New site not yet confirmed, so not yet usable: ' + pending.join(', ')));
  box.appendChild(err);
  return box;
}

function buildLowriskSummary(pid, a) {
  const card = elem('div', 'approval lowrisk-summary');
  card.setAttribute('role', 'region');
  card.setAttribute('aria-label', 'Low-risk agreement summary');
  card.appendChild(elem('div', 'ap-label', 'Low-risk agreement ended'));
  card.appendChild(elem('div', 'ap-summary lr-reason', a.endReasonText || LOWRISK_END_TEXT[a.endReason] || 'The agreement ended.'));

  const ctx = elem('div', 'ap-ticket');
  const head = elem('div', 'ap-tk-head');
  head.appendChild(elem('span', 'ap-tk-id', a.ticket || ''));
  head.appendChild(elem('span', 'ap-tk-title', a.ticketTitle || ''));
  ctx.appendChild(head);
  ctx.appendChild(lrLine('Task', a.task || ''));
  card.appendChild(ctx);

  const changes = lrArr(a.changes);
  const bad = changes.filter((ch) => lrChangeState(ch).cls === 'bad').length;
  card.appendChild(elem('div', 'lr-count' + (bad ? ' bad' : ''),
    `${changes.length} change${changes.length === 1 ? '' : 's'} made` + (bad ? `, ${bad} failed` : '')));
  if (changes.length) {
    const ol = elem('ol', 'lr-changes');
    for (const ch of changes) {
      const st = lrChangeState(ch);
      const li = elem('li', 'lr-change ' + st.cls);
      const top = elem('div', 'lr-ch-head');
      top.appendChild(elem('span', 'lr-ch-n', '#' + (ch.n != null ? ch.n : '')));
      top.appendChild(elem('span', 'lr-ch-op', ch.opLabel || ch.op || ''));
      top.appendChild(elem('span', 'lr-ch-state ' + st.cls, st.text));
      li.appendChild(top);
      if (ch.summary) li.appendChild(elem('div', 'lr-ch-sum', ch.summary));
      li.appendChild(lrLine('Request', ch.operation || ''));
      if (ch.target) li.appendChild(lrLine('Target', ch.target));
      ol.appendChild(li);
    }
    card.appendChild(ol);
  }
  card.appendChild(elem('p', 'lr-note', 'Nothing else runs on this profile until you acknowledge this summary: every tool call is refused, lookups included, and a Codex run on this profile is stopped and cannot start.'));

  const err = elem('div', 'lr-err');
  err.hidden = true;
  const actions = elem('div', 'ap-actions');
  const ack = elem('button', 'btn-primary lr-ack', 'Acknowledge');
  ack.type = 'button';
  ack.addEventListener('click', async () => {
    ack.disabled = true;
    err.hidden = true;
    let res;
    try { res = await window.cockpit.assistantLowriskAcknowledge(pid, a.id); } catch (e) { res = { error: (e && e.message) || 'Could not acknowledge the summary.' }; }
    if (res && res.error) { err.textContent = String(res.error); err.hidden = false; ack.disabled = false; return; }
    // Main pushes agreement: null after this; reading it back as well means a
    // lost push cannot leave the card standing.
    lowriskFetch(pid);
  });
  actions.appendChild(ack);
  card.append(err, actions);
  return card;
}

// Draws the chip, the summary and the note by Send for the profile on screen.
function renderLowrisk() {
  const box = $('asst-lowrisk');
  const hold = $('asst-lowrisk-hold');
  if (!box || !hold) return;
  const pid = state && state.profile ? state.profile.id : null;
  const a = (pid && lowriskState.get(pid)) || null;
  // The agreement and its chip belong to the conversation that made it, a
  // Claude one. On the other engine's tab the chip would claim stops that do
  // not apply there, so it is not shown. The summary is profile-wide (it holds
  // every call on the profile), so it shows on both.
  const engine = currentEngine();
  const chipHere = !!(a && a.status === 'active' && (a.engine || 'claude') === engine);
  const sig = JSON.stringify([pid, engine, a]);
  if (sig !== lowriskDrawn) {
    lowriskDrawn = sig;
    box.textContent = '';
    lowriskChipLeft = null;
    if (chipHere) box.appendChild(buildLowriskChip(pid, a));
    else if (a && a.status === 'ended') box.appendChild(buildLowriskSummary(pid, a));
    box.hidden = !(chipHere || (a && a.status === 'ended'));
    const held = !!(a && a.status === 'ended');
    hold.hidden = !held;
    hold.textContent = held ? 'Acknowledge the low-risk summary above: the agent can do nothing until you do.' : '';
  }
  // The question by Send was about the draft of the conversation it was asked
  // in, and only while an agreement is active there.
  const where = pid + '|' + engine;
  if (where !== lowriskDictatedWhere || !(a && a.status === 'active')) lowriskDictatedHide();
  lowriskDictatedWhere = where;
  lowriskTick();
  lowriskRenderAttention();
}
// Tenant profiles, other than the one on screen, whose summary waits.
function lowriskWaitingIds() {
  const cur = state && state.profile ? state.profile.id : null;
  const out = [];
  try {
    for (const [pid, a] of lowriskState) if (pid !== cur && a && a.status === 'ended') out.push(pid);
  } catch { return []; }
  return out;
}
// A profile's name for a sentence about it, or a neutral phrase when it is not in the
// list. Shared by the low-risk note and the profile chip's tooltip.
function profileNameById(pid) {
  const list = (state && Array.isArray(state.profiles)) ? state.profiles : [];
  const p = list.find((x) => x && x.id === pid);
  return p && p.name ? p.name : 'a tenant profile';
}
function lowriskWaitingNames() {
  return lowriskWaitingIds().map(profileNameById);
}
let lowriskAttnSig = null;
function lowriskRenderAttention() {
  const sig = JSON.stringify(lowriskWaitingIds());
  if (sig === lowriskAttnSig) return;
  lowriskAttnSig = sig;
  if (state && state.profile && $('profile-chip')) renderProfileChip();
  if ($('assistant-toggle')) updateAttention();
}

// What a tenant profile's assistant is doing while another profile is on
// screen, for the profile switcher and the profile chip. A sweep in one tenant
// can run while the operator works in another, but a run in Approve mode stops
// at its card and waits, and nothing said so outside that profile, so the
// operator either sat watching it or came back much later to a run that had
// been waiting the whole time.
//   'approval' - a card (approval, question or low-risk proposal) is waiting
//   'working'  - a run is going
//   'done' / 'error' - a run ended while this profile was not on screen and
//                its conversation has not been looked at since
// null for the profile on screen and for one with nothing to say. Read only
// from this window's own conversations, so it never reaches into a tenant's
// data: it is the same busy, card and attention state the assistant button's
// dot already uses, grouped by profile.
function profileRunStatus(pid) {
  const cur = state && state.profile ? state.profile.id : null;
  if (!pid || pid === cur) return null;
  let working = false;
  let ended = null;
  try {
    for (const c of convos.values()) {
      if (c.profileId !== pid) continue;
      // Only cards that carry an id wait for an answer: the usage-limit and
      // long-conversation cards share the .approval class but hold no run.
      if (c.el.querySelector(':scope > .approval[data-id]:not(.resolved)')) return 'approval';
      if (c.busy) working = true;
      else if (c.attention) ended = ended === 'error' || c.lastEnd === 'error' ? 'error' : 'done';
    }
  } catch { return null; }
  return working ? 'working' : ended;
}
// Tenant profiles with a status, as [id, status] pairs, for a cheap change test.
function profileRunStatuses() {
  const list = (state && Array.isArray(state.profiles)) ? state.profiles : [];
  const out = [];
  for (const p of list) {
    if (!p || p.kind) continue;
    const s = profileRunStatus(p.id);
    if (s) out.push([p.id, s]);
  }
  return out;
}
// Redraws the chip and an open profile menu when any profile's status changed.
// Called from every place that changes busy, a card or attention. The popped-out
// assistant has no chip or menu, so the redraws are skipped there.
let profileRunSig = null;
function profileRunRender() {
  if (POPOUT) return;
  const sig = JSON.stringify(profileRunStatuses());
  if (sig === profileRunSig) return;
  profileRunSig = sig;
  if (state && state.profile && $('profile-chip') && typeof renderProfileChip === 'function') renderProfileChip();
  if ($('profile-pop') && !$('profile-pop').hidden && typeof ppRedraw === 'function') ppRedraw();
}
// Sending a dictated message ends an active agreement (it runs in Approve
// mode), so Send first asks, by the Send button.
let lowriskDictatedOk = false;
let lowriskDictatedWhere = null;
function lowriskDictatedShow() {
  const n = $('asst-lowrisk-dictated');
  if (n) n.hidden = false;
}
function lowriskDictatedHide() {
  lowriskDictatedOk = false;
  const n = $('asst-lowrisk-dictated');
  if (n) n.hidden = true;
}
// The countdown is worked out here from the deadline: main does not push on a
// clock tick.
// Redraws the chip's "time left" text. Skipped while the window is hidden;
// the visibilitychange handler redraws it when the window is shown again.
function lowriskTick() {
  if (document.hidden) return;
  const pid = state && state.profile ? state.profile.id : null;
  const a = (pid && lowriskState.get(pid)) || null;
  if (lowriskChipLeft && a && a.status === 'active') lowriskChipLeft.textContent = lowriskChipText(a);
}
async function lowriskFetch(pid) {
  if (!pid) return;
  const seen = lowriskPushes.get(pid) || 0;
  let res;
  try { res = await window.cockpit.assistantLowriskState(pid); } catch { return; }
  if (!res || res.profileId !== pid) return;
  if ((lowriskPushes.get(pid) || 0) !== seen) return;
  lowriskState.set(pid, res.agreement || null);
  renderLowrisk();
}
window.cockpit.onAssistantLowrisk((ev) => {
  if (!ev || !ev.profileId) return;
  lowriskPushes.set(ev.profileId, (lowriskPushes.get(ev.profileId) || 0) + 1);
  lowriskState.set(ev.profileId, ev.agreement || null);
  renderLowrisk();
});
// Leaving Auto-run ends the agreement at once, so the summary shows now rather
// than on the agent's next tool call.
// How long to wait out a usage limit on an engine that gives no reset time.
// Decision 5: the operator sets it; Flightdeck never reads a duration out of a
// provider's message, because a regex over prose a provider is free to reword
// produces a resume into a window that is still shut.
$('asst-limit-wait').addEventListener('change', () => {
  window.cockpit.assistantLimitWait(Number($('asst-limit-wait').value));
});
$('asst-mode').addEventListener('change', () => {
  const pid = state && state.profile ? state.profile.id : null;
  // Main holds the mode in this profile's silo, so the other window follows on
  // the next push and no other profile changes.
  settingsSet({ mode: $('asst-mode').value });
  if (pid && window.cockpit.assistantLowriskMode) window.cockpit.assistantLowriskMode(pid, $('asst-mode').value);
  paintAssistantMode();
});
// Mirrors the picker's value onto the panel so the stylesheet can draw Auto-run
// loudly (see .asst-mode-pick in style.css). Called wherever the value changes.
// The Dashboard, Ticket Center and Mailboxes agents can change nothing, so the
// cue is left off there: a warning box on an agent that cannot act would say
// something untrue. The Playbook Center's author agent does write files, so it
// keeps the cue. renderAsstWelcome calls this on every view change.
function paintAssistantMode() {
  const panel = $('assistant');
  if (!panel) return;
  const readOnlyView = !!(state && (state.ticketMode || state.dashboardMode || state.emailMode));
  if (readOnlyView) delete panel.dataset.mode;
  else panel.dataset.mode = $('asst-mode').value;
}
paintAssistantMode();
// The effort and mode controls show the shown profile's silo on every push.
// Called at the top of every state push, so a profile switch changes every
// control in the same paint as the profile itself.
function applyAssistantSettings(s) {
  if (!s) return;
  const shown = s.assistantSettings && s.profile && s.assistantSettings.profileId === s.profile.id ? s.assistantSettings : null;
  if (shown) {
    const mode = $('asst-mode');
    if (mode && ['approve', 'auto', 'read'].includes(shown.mode) && mode.value !== shown.mode) mode.value = shown.mode;
    paintAssistantMode();
    const effort = $('asst-effort');
    if (effort && typeof shown.effort === 'string' && [...effort.options].some((o) => o.value === shown.effort) && effort.value !== shown.effort) effort.value = shown.effort;
  }
  const wait = $('asst-limit-wait');
  if (wait && Number.isFinite(Number(s.assistantLimitWaitMinutes))) {
    const v = String(Number(s.assistantLimitWaitMinutes) || 0);
    if ([...wait.options].some((o) => o.value === v) && wait.value !== v) wait.value = v;
  }
  assistantSettingsSeed(s);
}
// Once, on the first launch after settings moved into main: report what this
// page's localStorage held, so every profile starts on the values in use
// before. Main applies it once and ignores any later report; localStorage is
// never read for settings again.
let assistantSeedSent = false;
function assistantSettingsSeed(s) {
  if (assistantSeedSent || !s || s.assistantSeedPending !== true) return;
  assistantSeedSent = true;
  const legacy = { engines: {}, model: {} };
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const engineOk = (v) => v === 'claude' || v === 'codex' || v === 'custom';
  const PREFIX = 'cc-asst-engine:';
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (typeof k === 'string' && k.startsWith(PREFIX) && engineOk(read(k))) legacy.engines[k.slice(PREFIX.length)] = read(k);
    }
  } catch {}
  for (const pid of Object.keys(s.assistantSilos || {})) {
    if (!legacy.engines[pid] && engineOk(read(PREFIX + pid))) legacy.engines[pid] = read(PREFIX + pid);
  }
  if (engineOk(read('cc-asst-engine'))) legacy.engine = read('cc-asst-engine');
  for (const engine of ENGINES) {
    const v = read('cc-asst-model-' + engine);
    if (v) legacy.model[engine] = v;
  }
  const effort = read('cc-asst-effort');
  if (effort) legacy.effort = effort;
  const mode = read('cc-asst-mode');
  if (mode) legacy.mode = mode;
  window.cockpit.assistantSettingsSeed(legacy);
}
$('asst-lowrisk-dictated-send').addEventListener('click', () => {
  lowriskDictatedHide();
  lowriskDictatedOk = true;
  sendAsst();
});
$('asst-lowrisk-dictated-cancel').addEventListener('click', () => {
  lowriskDictatedHide();
  $('asst-input').focus();
});
setInterval(lowriskTick, 20000);
// ---- low-risk agreements (end)

// The panel's timers above skip their work while this window is hidden
// (minimized, or fully covered). Shown again, each catches up at once rather
// than at its next tick: the local server's state is read, and the low-risk
// chip and usage-limit countdowns are redrawn. Each window (main and popout)
// tracks its own visibility, so a popout left open still updates while the
// main window is minimized.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (localServerTimer) refreshLocalServer();
  lowriskTick();
  if (limitTimer) limitTick();
});

// ---- per-message attachments: pasted screenshots and picked files ----
// Pending until the message is sent; main copies them into the workspace then.
let pendingAttach = [];

function fmtAttachSize(n) {
  if (!n) return '';
  return n > 1048576 ? ` ${(n / 1048576).toFixed(1)} MB` : ` ${Math.max(1, Math.ceil(n / 1024))} KB`;
}

function renderAttachments() {
  const bar = $('asst-attachments');
  bar.textContent = '';
  bar.hidden = !pendingAttach.length;
  pendingAttach.forEach((a, i) => {
    const chip = document.createElement('span');
    chip.className = 'att-chip';
    chip.title = a.path || a.name;
    const nm = document.createElement('span');
    nm.className = 'att-name';
    nm.textContent = (a.base64 ? '\u{1F5BC} ' : '\u{1F4CE} ') + a.name + fmtAttachSize(a.size);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'att-x';
    x.textContent = '\u00D7';
    x.title = 'Remove this attachment';
    x.setAttribute('aria-label', 'Remove ' + a.name);
    x.addEventListener('click', () => { pendingAttach.splice(i, 1); renderAttachments(); });
    chip.append(nm, x);
    bar.appendChild(chip);
  });
}

function addAttachments(items) {
  for (const it of items || []) pendingAttach.push(it);
  renderAttachments();
}

// Give a already-rendered message the queued look: dimmed, tagged, removable.
// Used both when queueing behind a running turn and when a message comes back
// from main because it arrived a moment too early.
function markQueued(pid, c, item) {
  const { wrap } = item;
  wrap.classList.add('queued');
  const who = wrap.querySelector('.who');
  if (!who || who.querySelector('.q-tag')) return;
  const tag = document.createElement('span');
  tag.className = 'q-tag';
  tag.textContent = 'queued';
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'q-x';
  x.textContent = 'x';
  x.title = 'Remove from the queue';
  x.addEventListener('click', () => {
    const i = c.queue.indexOf(item);
    if (i >= 0) c.queue.splice(i, 1);
    wrap.remove();
  });
  who.append(tag, x);
}

// Tags a message whose words came from dictation. When Auto-run was selected
// the tag also says it went out in Approve mode, because the card that then
// appears is otherwise a surprise.
function markDictated(wrap, text) {
  const who = wrap.querySelector('.who');
  if (!who || who.querySelector('.v-tag')) return;
  const tag = document.createElement('span');
  tag.className = 'v-tag';
  tag.textContent = text;
  who.appendChild(tag);
}

function sendAsst() {
  // Dictation still on its way would land in the box after this message had
  // gone, so Send waits for it.
  if (voiceBlocksSend()) return;
  const input = $('asst-input');
  const text = input.value.trim();
  const pid = state && state.profile.id;
  const engine = currentEngine();
  // An attachment on its own is a valid message: pasting a screenshot and
  // hitting send should work without typing anything.
  if ((!text && !pendingAttach.length) || !pid) return;
  const c = getConvo(pid, engine);
  // Reading the box is the only check on a misheard word, and Auto-run would
  // let a misheard instruction change the tenant with no card. So a dictated
  // draft goes out in Approve mode (modeForSend, in voice.js), and main
  // applies the same downgrade again.
  const dictated = composerDictated;
  const confirmed = lowriskDictatedOk;
  lowriskDictatedOk = false;
  const lr = lowriskState.get(pid);
  if (dictated && lr && lr.status === 'active' && !confirmed) {
    lowriskDictatedShow();
    return;
  }
  const chosenMode = $('asst-mode').value;
  const payload = {
    // Names the profile this message belongs to. The payload can sit in a queue
    // and be sent later, so binding it here rather than letting main resolve
    // "whichever profile is active on arrival" is what keeps a queued message
    // from being delivered to a different tenant's agent after a switch.
    profileId: pid,
    engine,
    text: text || 'Take a look at what I attached.',
    model: $('asst-model').value,
    effort: $('asst-effort').value,
    mode: modeForSend(chosenMode, dictated),
    dictated,
    playbookId: pendingPlaybookId,
    attachments: pendingAttach,
  };
  const dictatedTag = !dictated ? '' : chosenMode === 'auto' ? 'dictated - sent in Approve mode' : 'dictated';
  const attachNote = pendingAttach.length ? '\n\n' + pendingAttach.map((a) => '[attached: ' + a.name + ']').join('\n') : '';
  pendingAttach = [];
  renderAttachments();
  input.value = '';
  c.draft = ''; // sent, so there is no longer a draft parked for this profile
  c.draftDictated = false;
  composerDictated = false;
  voiceDraftSent();
  if (pendingPlaybookId) clearPlaybook();
  if (c.busy) {
    // A queued message keeps the model and effort shown when it was queued,
    // and main never runs it in a looser mode than it was typed under or than
    // the profile holds when it fires (silos.sendSettings): a switch to
    // Auto-run while it waits does not widen it, and a switch to Read-only
    // still brakes it.
    payload.queued = true;
    // Busy: queue the message. It renders immediately (dimmed, tagged "queued",
    // removable) and fires automatically when the current run finishes.
    // addMsg returns the bubble; the queued styling and tag live on its wrapper.
    const item = { payload, wrap: addMsg(pid, 'user', text + attachNote, engine).parentElement };
    if (dictatedTag) markDictated(item.wrap, dictatedTag);
    markQueued(pid, c, item);
    c.queue.push(item);
    // The operator's own message brings the view to the end, wherever they
    // had scrolled to.
    if (pid === activePid && engine === activeEngine) scrollLog(true);
    return;
  }
  // Remember what is in flight so it can be re-queued rather than lost if main
  // turns out to still be finishing the previous turn.
  c.inflight = { payload, wrap: addMsg(pid, 'user', text + attachNote, engine).parentElement };
  if (dictatedTag) markDictated(c.inflight.wrap, dictatedTag);
  c.curBubble = null;
  c.sawText = false;
  setBusy(pid, true, engine);
  startThinking(pid, undefined, engine);
  if (pid === activePid && engine === activeEngine) scrollLog(true);
  window.cockpit.assistantSend(payload);
}

// ---- a usage limit: hold the queue, and show what can be done about it ----
//
// THE CASCADE THIS REPLACES. Both the done branch and the error branch called
// drainQueue unconditionally, so every message the operator typed while the run
// was going fired straight into the window that had just closed - one after
// another, each producing its own error bubble, its own unanswered user message
// in the transcript and its own turn record. A usage limit did not stop the
// queue, it fed it. Now the queue is HELD and the page says so.
//
// A hold is per conversation. The card carries the three answers the operator
// actually has - wait, hand it to another engine, or stop waiting - and it
// never takes any of them by itself.
const LIMIT_TICK_MS = 30000;
let limitTimer = null;

function limitCardOf(c) {
  return c && c.el ? c.el.querySelector('.limit-card') : null;
}

function removeLimitCard(pid, engine) {
  const c = convos.get(convoKey(pid, engine));
  const card = limitCardOf(c);
  if (card) card.remove();
}

// Queued messages stay exactly where they are, visibly held, with the reason.
function holdQueue(pid, engine, why) {
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  c.held = why || 'held';
  for (const item of c.queue) {
    item.wrap.classList.add('held');
    const tag = item.wrap.querySelector('.q-tag');
    if (tag) tag.textContent = 'held';
  }
}

function releaseQueue(pid, engine) {
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  c.held = null;
  for (const item of c.queue) {
    item.wrap.classList.remove('held');
    const tag = item.wrap.querySelector('.q-tag');
    if (tag) tag.textContent = 'queued';
  }
  drainQueue(pid, engine);
}

function untilText(until) {
  const ms = Number(until) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'now';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'in under a minute';
  if (mins < 60) return 'in ' + mins + ' min';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return 'in ' + h + ' h' + (m ? ' ' + m + ' min' : '');
}

// Redraws each usage-limit card's countdown, and stops its own timer once no
// card has one. Skipped while the window is hidden (the timer is then kept,
// and stopped on the first tick after it is shown); the visibilitychange
// handler redraws at once on return so no countdown is shown stale.
function limitTick() {
  if (document.hidden) return;
  let any = false;
  for (const c of convos.values()) {
    const card = limitCardOf(c);
    if (!card || !card.dataset.until) continue;
    any = true;
    const line = card.querySelector('.limit-countdown');
    if (line) line.textContent = 'Picking this up again ' + untilText(Number(card.dataset.until)) + ', in Approve mode.';
  }
  if (!any && limitTimer) { clearInterval(limitTimer); limitTimer = null; }
}

// One card, replacing any card already on this conversation: two limits in a
// row are one situation, not two.
function addLimitCard(pid, engine, offer, hold) {
  const c = convos.get(convoKey(pid, engine));
  if (!c || !offer) return;
  removeLimitCard(pid, engine);
  const label = { claude: 'Claude', codex: 'Codex', custom: 'the Custom API provider' };
  const card = document.createElement('div');
  card.className = 'approval limit-card';
  if (hold && hold.until) card.dataset.until = String(hold.until);

  const head = document.createElement('div');
  head.className = 'ap-label';
  head.textContent = 'Usage limit - ' + (label[offer.engine] || offer.engine);
  card.appendChild(head);

  const sum = document.createElement('div');
  sum.className = 'ap-summary';
  sum.textContent = offer.describe || 'That engine has reached its usage limit, so the turn did not run. Nothing is wrong with the work.';
  card.appendChild(sum);

  if (hold && hold.until) {
    const cd = document.createElement('div');
    cd.className = 'limit-countdown';
    cd.textContent = 'Picking this up again ' + untilText(Number(hold.until)) + ', in Approve mode.';
    card.appendChild(cd);
    if (!limitTimer) limitTimer = setInterval(limitTick, LIMIT_TICK_MS);
  } else if (Array.isArray(offer.blockers) && offer.blockers.length) {
    // The operator is told WHY it will not pick itself up. These are the
    // conditions they signed off, said back to them in their own terms.
    const why = document.createElement('div');
    why.className = 'limit-why';
    why.textContent = 'Microsoft Dev Console will not pick this up on its own: ' + offer.blockers.join('; ') + '. Deal with that first, or send it again yourself.';
    card.appendChild(why);
  } else if (offer.overCap) {
    const why = document.createElement('div');
    why.className = 'limit-why';
    why.textContent = 'The window reopens further away than Microsoft Dev Console will wait (two hours), so nothing is scheduled. Send it again later, or hand it to another engine.';
    card.appendChild(why);
  } else if (offer.needsFixedWait) {
    const why = document.createElement('div');
    why.className = 'limit-why';
    why.textContent = (label[offer.engine] || offer.engine) + ' reports no reset time, so Microsoft Dev Console has nothing to wait by. Set a wait for it in Assistant settings, or hand this to another engine.';
    card.appendChild(why);
  }

  if (offer.agreementAtRisk) {
    const lr = document.createElement('div');
    lr.className = 'limit-why';
    lr.textContent = 'A low-risk agreement is running on this profile. Handing the work to another engine ends it: an agreement belongs to one conversation on one engine and cannot be remade on the other two.';
    card.appendChild(lr);
  }

  const actions = document.createElement('div');
  actions.className = 'ap-actions';
  if (hold && hold.until) {
    const now = document.createElement('button');
    now.type = 'button';
    now.className = 'btn-primary';
    now.textContent = 'Try now';
    now.addEventListener('click', () => window.cockpit.assistantHoldResume(pid, engine));
    actions.appendChild(now);
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'btn-ghost';
    stop.textContent = 'Stop waiting';
    stop.addEventListener('click', () => window.cockpit.assistantHoldCancel(pid, engine));
    actions.appendChild(stop);
  }
  // THE SWITCH IS A BUTTON AND NOTHING ELSE. Nothing on this page, and nothing
  // in main, moves the work to another engine without this being pressed: a
  // silent failover would put a different model on a live tenant without the
  // operator knowing which one made which change.
  for (const to of Array.isArray(offer.switchTo) ? offer.switchTo : []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-ghost';
    btn.textContent = 'Hand to ' + (label[to] || to);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const res = await askMain('Handing the work over', () => window.cockpit.assistantSwitchEngine({
        profileId: pid,
        from: offer.engine,
        to,
        text: offer.text || '',
        reason: 'usage limit',
      }));
      if (res && res.error) {
        btn.disabled = false;
        const err = card.querySelector('.limit-error') || document.createElement('div');
        err.className = 'limit-error';
        err.textContent = res.error;
        card.appendChild(err);
        return;
      }
      removeLimitCard(pid, engine);
      // Anything queued behind the limit belongs to the engine that ran out, so
      // it stays held rather than following the work across. Say so: a queue
      // that is silently stranded is worse than one that is explained.
      if (c.queue.length) {
        addMsg(pid, 'error', c.queue.length + ' message' + (c.queue.length === 1 ? '' : 's') + ' queued here stay held on ' + (label[offer.engine] || offer.engine) + '. They were not sent to ' + (label[to] || to) + ': send them from this engine when its window reopens, or remove them.', engine);
      }
    });
    actions.appendChild(btn);
  }
  if (c.queue.length) {
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'btn-ghost';
    send.textContent = 'Send the ' + c.queue.length + ' held message' + (c.queue.length === 1 ? '' : 's');
    send.addEventListener('click', () => { releaseQueue(pid, engine); removeLimitCard(pid, engine); });
    actions.appendChild(send);
  }
  card.appendChild(actions);
  if (c.queue.length) {
    const q = document.createElement('div');
    q.className = 'limit-why';
    q.textContent = c.queue.length + ' message' + (c.queue.length === 1 ? ' is' : 's are') + ' held behind this instead of being sent into the closed window.';
    card.appendChild(q);
  }
  c.el.appendChild(card);
  if (pid === activePid && engine === activeEngine) scrollLog();
}

// Fire the next queued message for a conversation whose run just finished.
function drainQueue(pid, engine = activeEngine) {
  const c = convos.get(convoKey(pid, engine));
  if (!c || !c.queue.length || c.busy) return;
  // Held: a usage limit closed the window this queue was waiting on. Draining
  // now is the cascade this feature exists to stop.
  if (c.held) return;
  // A message from the phone goes out whichever profile is on screen: its
  // payload names its profile and engine, and the operator is not at the PC to
  // bring that profile back. A typed message queued ahead of it goes first, in
  // the order typed: it is the operator's own, and it would otherwise hold the
  // phone's message behind it until the PC came back to this profile.
  const fromPhone = c.queue.some((it) => it && it.payload && it.payload.phoneMsg);
  if (!fromPhone && (pid !== (state && state.profile.id) || c.engine !== currentEngine())) return; // main sends to the ACTIVE profile+engine only
  const item = c.queue.shift();
  item.wrap.classList.remove('queued');
  const tag = item.wrap.querySelector('.q-tag');
  const x = item.wrap.querySelector('.q-x');
  if (tag) tag.remove();
  if (x) x.remove();
  c.inflight = item; // re-queued intact if main is not free yet
  c.curBubble = null;
  c.sawText = false;
  setBusy(pid, true, c.engine);
  startThinking(pid, undefined, c.engine);
  window.cockpit.assistantSend(item.payload);
}

// Stop means stop everything: the running turn AND anything waiting behind it.
function clearQueue(pid, engine = activeEngine) {
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  for (const item of c.queue) item.wrap.remove();
  c.queue = [];
  c.inflight = null; // Stop means stop: nothing gets re-queued behind it either
  // Stop ends a usage-limit hold too. Leaving one armed would mean a run the
  // operator cancelled firing itself again hours later.
  c.held = null;
  window.cockpit.assistantHoldCancel(pid, engine);
  removeLimitCard(pid, engine);
}

// While the assistant lives in its own window, the banner button raises that
// window instead of opening a second, divergent copy in the dock.
$('assistant-toggle').addEventListener('click', () => {
  if (state && state.assistantPoppedOut) return window.cockpit.assistantPopout();
  toggleAssistant();
});
$('asst-close').addEventListener('click', toggleAssistant);
$('asst-new').addEventListener('click', () => newConversation(activePid, activeEngine));

// Archives the current conversation, then starts fresh. Main refuses when the
// current one could not be read or archived, and keeps it; the panel then
// keeps showing it rather than drawing an empty conversation over it.
async function newConversation(pid, engine) {
  let res;
  try {
    res = await window.cockpit.assistantReset(pid, engine);
  } catch (err) {
    res = { error: 'A new conversation could not be started (' + String((err && err.message) || err) + ').' };
  }
  if (!pid) return;
  if (res && res.error) { addMsg(pid, 'error', res.error, engine); return; }
  resetConvo(pid, engine);
}

// ---- A long conversation: suggest writing where the work stands to the
// ticket and starting a new one (src/renderer/long-conversation.js says why
// and when). One card per conversation, kept at the end of the log while it
// is due; it never acts by itself.
function longCardOf(c) {
  return c && c.el ? c.el.querySelector('.long-card') : null;
}

function renderLongCard(pid, engine) {
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  const old = longCardOf(c);
  if (!longConversationDue(c.msgCount, c.longDismissedAt)) {
    if (old) old.remove();
    return;
  }
  const card = old || buildLongCard(pid, c.engine);
  card.querySelector('.ap-label').textContent = 'Long conversation - about ' + c.msgCount + ' messages';
  c.el.appendChild(card); // moves an existing card to the end
  if (pid === activePid && c.engine === activeEngine) scrollLog();
}

function buildLongCard(pid, engine) {
  const card = document.createElement('div');
  card.className = 'approval long-card';
  const head = document.createElement('div');
  head.className = 'ap-label';
  card.appendChild(head);
  const sum = document.createElement('div');
  sum.className = 'ap-summary';
  sum.textContent = 'The assistant holds a long conversation less well: older turns get compacted, and if its session has to start again only part of the record is carried over. '
    + 'When this piece of work is done, have the assistant write where it stands to the ticket, then start a new conversation. The old one stays in Past conversations.';
  card.appendChild(sum);
  const note = document.createElement('div');
  note.className = 'limit-why';
  note.hidden = true;
  card.appendChild(note);

  const actions = document.createElement('div');
  actions.className = 'ap-actions';
  const wrap = document.createElement('button');
  wrap.type = 'button';
  wrap.className = 'btn-primary';
  wrap.textContent = 'Write a wrap-up first';
  wrap.title = 'Puts a message in the box asking the assistant to record where this work stands. Nothing is sent until you press Send.';
  wrap.addEventListener('click', () => {
    // The composer is shared by every conversation, so only the one on
    // screen fills it, and never over something the operator has typed.
    if (pid !== activePid || engine !== activeEngine) return;
    const input = $('asst-input');
    if (input.value.trim()) {
      note.textContent = 'The message box already has text in it. Send or clear that first.';
      note.hidden = false;
      return;
    }
    note.hidden = true;
    // Typed by the app, not dictated, so it goes out in the mode on screen
    // like any typed message.
    composerDictated = false;
    voiceComposerChanged(false);
    lowriskDictatedHide();
    input.value = WRAP_UP_PROMPT;
    input.focus();
  });
  const fresh = document.createElement('button');
  fresh.type = 'button';
  fresh.className = 'btn-ghost';
  fresh.textContent = 'New conversation';
  fresh.addEventListener('click', () => newConversation(pid, engine));
  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'btn-ghost';
  later.textContent = 'Not now';
  later.addEventListener('click', () => {
    const c = convos.get(convoKey(pid, engine));
    if (c) c.longDismissedAt = c.msgCount;
    card.remove();
  });
  actions.append(wrap, fresh, later);
  card.appendChild(actions);
  return card;
}

// ---- Past conversations: every New conversation archives the old one; the
// history picker reloads any of them (and resumes its session where possible).
async function openHistory() {
  $('hist-search').value = '';
  histSearchSeq++;
  $('hist-list').textContent = '';
  const got = await askMain('Listing past conversations', () => window.cockpit.assistantConversations(activePid, activeEngine));
  histItems = Array.isArray(got) ? got : [];
  histEmptyText = got && got.error ? got.error : 'No past conversations for this profile yet. New conversation (+) archives the current one here.';
  renderHistList(histItems, histEmptyText);
  const r = $('asst-history').getBoundingClientRect();
  const pop = $('hist-pop');
  pop.hidden = false;
  pop.style.left = 'auto';
  pop.style.right = '16px';
  pop.style.top = Math.round(r.bottom + 6) + 'px';
  pop.style.bottom = 'auto';
  $('hist-backdrop').hidden = false;
  // Into the search box, so typing searches at once; Down or Enter moves on
  // into the list, and Tab and Enter work on the conversations rather than on
  // the controls behind the backdrop.
  $('hist-search').focus();
}
function closeHistory() {
  const wasOpen = !$('hist-pop').hidden;
  histSearchSeq++; // an answer still on its way is for a picker that is gone
  clearTimeout(histTimer);
  $('hist-pop').hidden = true;
  $('hist-backdrop').hidden = true;
  if (wasOpen) $('asst-history').focus();
}
// `findQuery`: the words a search found it by, for the find bar to open on.
async function loadPastConversation(name, findQuery) {
  closeHistory();
  const pid = state && state.profile.id;
  if (!pid) return;
  const engine = activeEngine;
  const c = getConvo(pid, engine);
  if (c.busy) { addMsg(pid, 'error', 'The assistant is busy; stop it before loading another conversation.', engine); return; }
  const h = await askMain('Loading that conversation', () => window.cockpit.assistantLoadConversation(name, activePid, engine));
  if (!h || h.error) { addMsg(pid, 'error', (h && h.error) || 'Could not load that conversation.', engine); return; }
  resetConvo(pid, engine); // clears the visible log only; main already swapped the files
  c.loaded = true;
  for (const m of h.messages || []) addMsg(pid, m.role === 'user' ? 'user' : 'assistant', transcriptText(m), engine);
  c.msgCount = (h.messages || []).length;
  renderLongCard(pid, engine);
  c.usage = h.usage || null;
  if (pid === activePid && engine === activeEngine) {
    $('asst-empty').hidden = c.el.children.length > 0;
    renderUsage(pid, engine);
    scrollLog(true);
    if (findQuery) openFind(findQuery, { fromSearch: true });
  }
}
$('asst-history').addEventListener('click', openHistory);
$('hist-backdrop').addEventListener('click', closeHistory);

// ---- Find in this conversation (Ctrl+F, or the magnifier in the header).
// Marks every match in the messages on screen and steps through them. What
// counts as a match is src/renderer/find-text.js, the rule the search of past
// conversations uses too, so a conversation that search lists opens with its
// words found here. It searches the bubbles only, so the who-line, Copy
// buttons, tool chips and approval cards never match. A bubble's text is read
// across its formatting (a phrase half in bold is still one match), with a
// line break between blocks so words of two paragraphs never run together; a
// match that crosses formatting is marked piece by piece, and unwrapping puts
// the text back exactly.
// (FIND_MAX and the find state are declared at the top of the file.)

// Elements that start a new line of text, so the words either side of them
// are never read as one word.
const FIND_BREAK = new Set(['P', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TD', 'TH', 'TR', 'DIV', 'UL', 'OL', 'TABLE', 'BR', 'HR']);

function findConvoEl() {
  const c = activePid ? convos.get(convoKey(activePid, activeEngine)) : null;
  return c ? c.el : null;
}
// Put the conversation's text back as it was before marking.
function clearFindMarks() {
  const parents = new Set();
  for (const hit of find.hits) {
    for (const m of hit) {
      const parent = m.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parents.add(parent);
    }
  }
  for (const p of parents) p.normalize();
  find.hits = [];
  find.cur = -1;
  find.el = null;
}
// One bubble's text as the find rule reads it, and where each text node sits
// in it. A code block's Copy button is left out.
function bubbleText(bubble) {
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n.nodeName === 'BUTTON' ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let text = '';
  const segs = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      segs.push({ node: n, start: text.length, end: text.length + n.data.length });
      text += n.data;
    } else if (FIND_BREAK.has(n.nodeName)) {
      text += '\n';
    }
  }
  return { text, segs };
}
// Wrap characters [s, e) of a text node in a mark; returns the mark.
function wrapFindRange(node, s, e) {
  const mid = s > 0 ? node.splitText(s) : node;
  if (e - s < mid.data.length) mid.splitText(e - s);
  const mark = document.createElement('mark');
  mark.className = 'find-hit';
  mid.parentNode.replaceChild(mark, mid);
  mark.appendChild(mid);
  return mark;
}
// Every match in the conversation, in reading order, each as the marks that
// draw it (more than one when it crosses formatting).
function markFindMatches(root, query) {
  const hits = [];
  for (const bubble of root.querySelectorAll('.msg .bubble')) {
    if (hits.length >= FIND_MAX) break;
    const { text, segs } = bubbleText(bubble);
    const found = findMatches(text, query, FIND_MAX - hits.length);
    const bubbleHits = [];
    // From the last match back: splitText keeps the start of a node in the
    // same node, so the offsets of earlier matches stay right.
    for (let i = found.length - 1; i >= 0; i--) {
      const [a, b] = found[i];
      const marks = [];
      for (let k = segs.length - 1; k >= 0; k--) {
        const seg = segs[k];
        if (seg.end <= a || seg.start >= b) continue;
        marks.unshift(wrapFindRange(seg.node, Math.max(a, seg.start) - seg.start, Math.min(b, seg.end) - seg.start));
      }
      if (marks.length) bubbleHits.unshift(marks);
    }
    hits.push(...bubbleHits);
  }
  return hits;
}
function renderFindCount() {
  const count = $('asst-find-count');
  const n = find.hits.length;
  count.classList.toggle('none', !!find.query && !n);
  count.title = '';
  if (!find.query) count.textContent = '';
  else if (n) count.textContent = (find.cur + 1) + ' of ' + n + (n >= FIND_MAX ? '+' : '');
  else if (find.fromSearch) {
    // The search of past conversations read the saved words; the page draws
    // them through markdown, which can still differ (a word inside a link's
    // address, a table's markup).
    count.textContent = 'Not on screen';
    count.title = 'The search found these words in the saved conversation, but not in the text shown here. They may be inside a link address or other formatting.';
  } else count.textContent = 'No matches';
}
// Run the query against the conversation on screen. `keepPlace` keeps the
// current match where it was (a re-run after new output) instead of starting
// at the newest match; `scroll` false leaves the chat where it is.
function runFind(keepPlace, scroll = true) {
  const prev = find.cur;
  clearFindMarks();
  find.query = normalizeFindQuery($('asst-find-input').value, 1);
  const root = findConvoEl();
  if (find.query && root) {
    find.el = root;
    find.hits = markFindMatches(root, find.query);
    // Newest first, as a chat is read from the bottom up.
    if (find.hits.length) find.cur = keepPlace && prev >= 0 ? Math.min(prev, find.hits.length - 1) : find.hits.length - 1;
  }
  showFindCurrent(scroll);
}
function showFindCurrent(scroll = true) {
  find.hits.forEach((hit, i) => { for (const m of hit) m.classList.toggle('cur', i === find.cur); });
  const hit = find.hits[find.cur];
  if (hit && scroll) hit[0].scrollIntoView({ block: 'center' });
  renderFindCount();
}
function stepFind(dir) {
  // A streamed reply redraws its bubble, which drops the marks in it; marks
  // that are no longer in the page mean the list is stale, so search again.
  if (find.hits.some((hit) => !hit[0].isConnected) || find.el !== findConvoEl()) runFind(true);
  if (!find.hits.length) return;
  find.cur = (find.cur + dir + find.hits.length) % find.hits.length;
  showFindCurrent();
}
// A message was added to the conversation on screen (a reply, a loaded
// history): count and mark it too, once the burst is over, without moving the
// chat. Messages drawn one by one when a conversation loads come as one burst.
function findConversationChanged(c) {
  if (!find.query || $('asst-find').hidden || !c || c.el !== findConvoEl()) return;
  clearTimeout(find.refresh);
  find.refresh = setTimeout(() => {
    if (find.query && !$('asst-find').hidden) runFind(true, false);
  }, 300);
}
// `opts.fromSearch`: opened on the words the search of past conversations
// found, so No matches is worded for that (renderFindCount).
function openFind(query, opts = {}) {
  const bar = $('asst-find');
  const input = $('asst-find-input');
  bar.hidden = false;
  if (typeof query === 'string') input.value = query;
  find.fromSearch = !!opts.fromSearch;
  input.focus();
  input.select();
  if (input.value.trim()) runFind();
}
function closeFind() {
  clearFindMarks();
  find.query = '';
  find.fromSearch = false;
  clearTimeout(find.timer);
  clearTimeout(find.refresh);
  const bar = $('asst-find');
  if (bar.hidden) return;
  const hadFocus = bar.contains(document.activeElement);
  bar.hidden = true;
  renderFindCount();
  if (hadFocus) $('asst-input').focus();
}
$('asst-find-open').addEventListener('click', () => ($('asst-find').hidden ? openFind() : closeFind()));
$('asst-find-close').addEventListener('click', closeFind);
$('asst-find-next').addEventListener('click', () => stepFind(1));
$('asst-find-prev').addEventListener('click', () => stepFind(-1));
$('asst-find-input').addEventListener('input', () => {
  find.fromSearch = false; // the words are the operator's own now
  clearTimeout(find.timer);
  find.timer = setTimeout(() => runFind(), 150);
});
$('asst-find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(find.timer);
    // Enter right after typing runs the search that is still waiting; its
    // first match is the step.
    if (normalizeFindQuery($('asst-find-input').value, 1) !== find.query) runFind();
    else stepFind(e.shiftKey ? 1 : -1); // Enter walks up the chat, to earlier messages
  } else if (e.key === 'Escape') {
    // preventDefault tells the document's Escape handler (app.js) that a
    // layer was closed, so it does not also fold away the Files panel.
    e.preventDefault();
    closeFind();
  }
});
// Ctrl+F opens the find bar while the assistant is on screen and the keyboard
// is in it or nowhere in particular; a Ctrl+F typed into another field of the
// app is left to that field.
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f') return;
  const panel = $('assistant');
  if (!panel || panel.hidden) return;
  const a = document.activeElement;
  if (a && a !== document.body && !panel.contains(a)) return;
  e.preventDefault();
  openFind();
});

// ---- Search past conversations: the box at the top of the history picker.
// main reads this profile's archives (src/conversation-search.js) and answers
// with the conversations that match and a few snippets; choosing one loads it
// as the list does and opens the find bar on the same words.
let histItems = []; // the plain list, redrawn when the search box is emptied
let histEmptyText = ''; // and what it said when it was empty, an error included
let histTimer = null; // a search waiting for typing to pause
let histSearchSeq = 0;

function histEntry(it, onPick) {
  const b = document.createElement('button');
  b.className = 'pop-action';
  const t = document.createElement('span');
  t.textContent = new Date(it.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' - ' + it.count + ' messages' + (it.resumable ? '' : ' (view only)');
  const s = document.createElement('span');
  s.className = 'pb-sum';
  s.textContent = it.title;
  b.append(t, s);
  b.addEventListener('click', onPick);
  return b;
}
function renderHistList(items, emptyText) {
  const list = $('hist-list');
  list.textContent = '';
  $('hist-status').hidden = true;
  $('hist-head').textContent = 'Past conversations';
  if (!items.length) {
    const e = document.createElement('p');
    e.className = 'mbx-empty';
    e.textContent = emptyText;
    list.appendChild(e);
  }
  for (const it of items) list.appendChild(histEntry(it, () => loadPastConversation(it.name)));
}
function renderHistResults(got, query) {
  const list = $('hist-list');
  list.textContent = '';
  const results = Array.isArray(got.results) ? got.results : [];
  const status = $('hist-status');
  // Stopped early (the result cap or the time limit) means older
  // conversations were never read, so an empty answer is not "none mention it".
  if (got.error) {
    $('hist-head').textContent = 'Search failed';
    status.textContent = got.error;
  } else if (!results.length && got.truncated) {
    $('hist-head').textContent = 'No matches so far';
    status.textContent = 'The search stopped before reading every past conversation, and none of the newer ones mentions "' + query + '". Older conversations were not searched.';
  } else if (!results.length) {
    $('hist-head').textContent = 'No matches';
    status.textContent = 'No past conversation on this profile mentions "' + query + '". The conversation on screen is searched with Find (Ctrl+F).';
  } else {
    $('hist-head').textContent = 'Matching conversations';
    status.textContent = got.truncated ? 'Showing the newest ' + results.length + ' matches; older conversations were not searched. Add words to narrow the search.' : '';
  }
  status.hidden = !status.textContent;
  for (const it of results) {
    const b = histEntry(it, () => loadPastConversation(it.name, query));
    const first = b.firstChild;
    first.textContent += ' - ' + it.hits + (it.hits === 1 ? ' match' : ' matches');
    for (const sn of it.snippets || []) {
      const line = document.createElement('span');
      line.className = 'hist-snip';
      const mark = document.createElement('mark');
      mark.textContent = sn.match;
      line.append((sn.role === 'user' ? 'You: ' : 'Assistant: ') + sn.before, mark, sn.after);
      b.appendChild(line);
    }
    list.appendChild(b);
  }
}
async function runHistSearch() {
  histTimer = null;
  const query = $('hist-search').value.replace(/\s+/g, ' ').trim();
  const seq = ++histSearchSeq;
  if (query.length < 2) {
    renderHistList(histItems, histEmptyText);
    return;
  }
  $('hist-status').hidden = false;
  $('hist-status').textContent = 'Searching...';
  let got;
  try {
    got = await window.cockpit.assistantSearchConversations(query, activePid, activeEngine);
  } catch (err) {
    got = { results: [], error: 'The search failed: ' + ((err && err.message) || err) };
  }
  // A later search, or the picker closing, made this answer stale.
  if (seq !== histSearchSeq || $('hist-pop').hidden) return;
  if (got && got.cancelled) return;
  renderHistResults(got || { results: [] }, query);
}
$('hist-search').addEventListener('input', () => {
  clearTimeout(histTimer);
  histTimer = setTimeout(runHistSearch, 250);
});
$('hist-search').addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeHistory(); return; }
  // Down or Enter moves into the list, so the keyboard alone can pick one.
  if (e.key !== 'ArrowDown' && e.key !== 'Enter') return;
  e.preventDefault();
  // Pressed before typing paused: the list on screen is still the old one,
  // and a second Enter would load a conversation that never matched. The
  // waiting search runs now, and focus moves once its results are drawn.
  if (histTimer) {
    clearTimeout(histTimer);
    await runHistSearch();
    if ($('hist-pop').hidden || document.activeElement !== $('hist-search')) return;
  }
  const first = $('hist-list').querySelector('button');
  if (first) first.focus();
});

// ---- Working notes: what the assistant keeps for itself about the profile on
// screen (src/notes.js), its Preferences and Lessons, read at the start of
// every conversation there. The operator can read and correct them here. main
// answers the main window only, because the notes become part of every later
// prompt and the popout renders agent-written text, so the popout does not
// offer the button. A save is checked in main by the same rules the agent's
// notes_update meets, and is held to the version that was opened, so a note
// the agent wrote meanwhile is never overwritten unseen.
let notesEditor = null; // { pid, version, entryMax, totalMax, entriesMax, saving, opener } while the dialog is up

// An entry as main will keep it, near enough for a live count: one line,
// single spaces, no list marker. main is the authority; this only warns early.
function notesLines(id) {
  return $(id).value.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim().replace(/^[-*]\s+/, '').trim()).filter(Boolean);
}
function notesCount() {
  const ed = notesEditor;
  if (!ed || !ed.totalMax) return;
  const all = notesLines('ne-preferences').concat(notesLines('ne-lessons'));
  const used = all.reduce((n, l) => n + l.length, 0);
  const long = all.filter((l) => l.length > ed.entryMax).length;
  const many = !!ed.entriesMax && all.length > ed.entriesMax;
  const el = $('ne-count');
  el.textContent = `${used} of ${ed.totalMax} characters, ${all.length} ${all.length === 1 ? 'entry' : 'entries'}`
    + (long ? `. ${long} ${long === 1 ? 'entry is' : 'entries are'} over ${ed.entryMax} characters` : '')
    + (many ? `. The notes keep at most ${ed.entriesMax} entries` : '') + '.';
  el.classList.toggle('over', used > ed.totalMax || long > 0 || many);
}
function notesProblem(text) {
  $('ne-error').textContent = text;
  $('ne-error').hidden = !text;
}
async function openNotesEditor() {
  if (POPOUT || notesEditor) return;
  const pid = state && state.profile ? state.profile.id : null;
  if (!pid) return;
  let r;
  try { r = await window.cockpit.assistantNotesRead(pid); } catch { r = null; }
  // Another click opened it, or the profile on screen changed, while main answered.
  if (notesEditor || !state || !state.profile || state.profile.id !== pid) return;
  const ok = !!(r && r.ok);
  notesEditor = { pid, version: ok ? r.version : null, entryMax: ok ? r.entryMax : 0, totalMax: ok ? r.totalMax : 0, entriesMax: ok ? r.entriesMax : 0, saving: false, opener: document.activeElement };
  $('ne-eyebrow').textContent = asstScopeText();
  $('ne-preferences').value = ok ? r.preferences || '' : '';
  $('ne-lessons').value = ok ? r.lessons || '' : '';
  // Notes that could not be read are shown as that, with nothing to save: an
  // empty editor saved over them would lose what the file holds.
  $('ne-preferences').disabled = $('ne-lessons').disabled = $('ne-save').disabled = !ok;
  $('ne-count').textContent = '';
  $('ne-count').classList.remove('over');
  notesProblem(ok ? '' : (r && r.error) || 'The working notes could not be opened.');
  notesCount();
  $('notes-editor-backdrop').hidden = false;
  setModal('notesEditor', true);
  (ok ? $('ne-preferences') : $('ne-cancel')).focus();
}
function closeNotesEditor() {
  const ed = notesEditor;
  if (!ed || ed.saving) return;
  notesEditor = null;
  $('notes-editor-backdrop').hidden = true;
  setModal('notesEditor', false);
  if (ed.opener && ed.opener.isConnected && typeof ed.opener.focus === 'function') ed.opener.focus();
}
// Put the line main refused under the cursor, so the operator lands on it.
function notesSelectLine(id, line) {
  const ta = $(id);
  const lines = ta.value.split('\n');
  let start = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) start += lines[i].length + 1;
  ta.focus();
  ta.setSelectionRange(start, start + (lines[line - 1] || '').length);
}
async function saveNotesEditor() {
  const ed = notesEditor;
  if (!ed || ed.saving || !ed.version) return;
  ed.saving = true;
  $('ne-save').disabled = true;
  notesProblem('');
  let r;
  try {
    r = await window.cockpit.assistantNotesSave(ed.pid, { preferences: $('ne-preferences').value, lessons: $('ne-lessons').value, version: ed.version });
  } catch {
    r = null;
  }
  ed.saving = false;
  $('ne-save').disabled = false;
  if (r && r.ok) { closeNotesEditor(); return; }
  notesProblem((r && r.error) || 'The working notes could not be saved.');
  if (r && r.line && (r.section === 'Preferences' || r.section === 'Lessons')) {
    notesSelectLine(r.section === 'Lessons' ? 'ne-lessons' : 'ne-preferences', r.line);
  }
}
$('asst-notes').addEventListener('click', openNotesEditor);
$('ne-cancel').addEventListener('click', closeNotesEditor);
$('ne-save').addEventListener('click', saveNotesEditor);
$('ne-preferences').addEventListener('input', notesCount);
$('ne-lessons').addEventListener('input', notesCount);
// Escape closes (unless a save is out) and Tab stays inside the dialog. In the
// capture phase and stopped there, so the press never reaches the document's
// general Escape handler, which would fold away the Files panel behind the
// dialog, or Tab onto the page the dialog covers. Enter is left alone: in a
// text area it is a new entry, and Save is a button.
document.addEventListener('keydown', (e) => {
  if (!notesEditor || (e.key !== 'Escape' && e.key !== 'Tab')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeNotesEditor();
    return;
  }
  const stops = [...$('notes-editor').querySelectorAll('textarea, button')].filter((c) => !c.disabled && !c.hidden);
  if (!stops.length) return;
  wrapTab(e, stops, { stop: true });
}, true);

// Engine, model, effort and mode belong to the profile on screen and live in
// main (see shownSettings). A change is reported for that profile only; the
// push that follows is what every window shows. Model is per engine so a
// Claude-only id is never sent to Codex.
renderModelSelect();
$('asst-effort').addEventListener('change', () => settingsSet({ effort: $('asst-effort').value }));
$('asst-model').addEventListener('change', () => {
  const priorEffort = $('asst-effort').value;
  renderEffortSelect(currentEngine(), $('asst-model').value);
  const patch = { model: { engine: currentEngine(), value: $('asst-model').value } };
  if ($('asst-effort').value !== priorEffort) patch.effort = $('asst-effort').value;
  settingsSet(patch);
});
$('asst-engine').addEventListener('change', () => {
  setAssistantEngine(currentEngine(), { signInIfNeeded: true }).catch((err) => {
    $('asst-status').textContent = err && err.message ? err.message : 'Could not switch assistant engine.';
  });
});
for (const button of $('asst-onboarding').querySelectorAll('.asst-engine-choice')) {
  button.addEventListener('click', () => {
    setAssistantEngine(button.dataset.engine, { signInIfNeeded: true }).catch((err) => {
      $('asst-status').textContent = err && err.message ? err.message : 'Could not start assistant sign-in.';
    });
  });
}

// Assistant account switch + management
$('asst-account').addEventListener('change', async () => {
  const engine = engineOr($('asst-account').dataset.engine);
  const api = engineApi(engine);
  const id = $('asst-account').value;
  const pid = state && state.profile ? state.profile.id : null;
  if (engine === 'custom') {
    const result = await api.select(id, pid);
    if (!state || !state.profile || state.profile.id !== pid) return;
    if (result && result.error) { $('asst-status').textContent = result.error; renderAccountSelect(); return; }
    if (state) state.customApi = result;
    renderAccountSelect();
    await resyncHistory(pid, 'custom');
    return;
  }
  api.select(id, pid);
  const data = engineState(engine);
  const acc = data && data.accounts.find((a) => a.id === id);
  if (acc && !acc.signedIn) {
    api.signin(id);
    $('asst-status').textContent = 'Signing in ' + acc.name + '. Finish in the console window, then return here.';
  }
});
// Settings blade: the model/effort/mode/account controls collapse behind the
// gear so the panel header stays compact.
$('asst-settings-toggle').addEventListener('click', () => {
  const c = $('asst-controls');
  const show = c.hidden;
  c.hidden = !show;
  $('asst-settings-toggle').classList.toggle('on', show);
  try { localStorage.setItem('cc-asst-settings', show ? '1' : '0'); } catch {}
});
try {
  if (localStorage.getItem('cc-asst-settings') === '1') {
    $('asst-controls').hidden = false;
    $('asst-settings-toggle').classList.add('on');
  }
} catch {}
$('asst-account-cog').addEventListener('click', openClaudePop);
$('asst-azure-login').addEventListener('click', async () => {
  const profile = state && state.profile;
  if (!profile) return;
  const button = $('asst-azure-login');
  button.disabled = true;
  button.textContent = 'Opening...';
  try {
    const result = await window.cockpit.azureCliLogin(profile.id);
    setAzureCliStatus(profile.id, result && result.error
      ? result.error
      : 'Tenant CLI sign-in opened for ' + profile.name + '. Complete the browser sign-in there. If this tenant has an Azure subscription for Terraform, select it there too, then choose Bind Azure target.');
  } catch (err) {
    setAzureCliStatus(profile.id, err && err.message ? err.message : 'Could not open Azure CLI.');
  } finally {
    button.disabled = false;
    button.textContent = 'Sign in tenant CLI';
    recheckAzureSignIn(profile.id);
  }
});
$('asst-azure-capture').addEventListener('click', async () => {
  const profile = state && state.profile;
  if (!profile) return;
  const button = $('asst-azure-capture');
  button.disabled = true;
  button.textContent = 'Checking...';
  try {
    const result = await window.cockpit.azureCliCaptureTarget(profile.id);
    if (result && result.error) {
      setAzureCliStatus(profile.id, result.error);
      return;
    }
    const target = result && result.target;
    setAzureCliStatus(profile.id, target
      ? 'Azure target bound: ' + (target.subscriptionName || target.subscriptionId) + '.'
      : 'Azure target bound.');
  } catch (err) {
    setAzureCliStatus(profile.id, err && err.message ? err.message : 'Could not read the Azure CLI target.');
  } finally {
    button.disabled = false;
    button.textContent = 'Bind Azure target';
    recheckAzureSignIn(profile.id);
  }
});
$('claude-backdrop').addEventListener('click', closeClaudePop);
$('asst-playbooks').addEventListener('click', openPlaybooks);
$('pb-backdrop').addEventListener('click', closePlaybooks);
$('pb-search').addEventListener('input', (e) => renderPlaybookList(e.target.value));
$('pbc-search').addEventListener('input', (e) => renderPlaybookLibrary(e.target.value));
$('pbc-cloud-chk').addEventListener('change', (e) => {
  pbcCloudOnly = !!e.target.checked;
  // The chip counts are cloud-aware, so they have to be rebuilt with the list.
  renderPlaybookPhaseFilter();
  renderPlaybookLibrary($('pbc-search').value);
});
// Suite steps switch: a per-viewer preference, so it is remembered in
// localStorage. Its box is set to the remembered value in app.js, beside the
// variable: this file loads first, so reading it here at load time throws.
$('pbc-steps-chk').addEventListener('change', (e) => {
  pbcShowSteps = !!e.target.checked;
  try { localStorage.setItem(PBC_STEPS_KEY, pbcShowSteps ? '1' : '0'); } catch {}
  renderPlaybookPhaseFilter();
  renderPlaybookLibrary($('pbc-search').value);
});
$('pbc-back').addEventListener('click', () => {
  if (pbcBackTo) { const t = pbcBackTo; pbcBackTo = null; openCollectionDetail(t); return; }
  closePlaybookDetail();
});

$('claude-add').addEventListener('click', async () => {
  // Added to the engine the popover is showing, which its title names. Custom
  // API connections are added through their own form, never here: mapping
  // that view to Claude would make a new, signed-out Claude account and switch
  // this profile's Claude silo to it.
  if (accountPopEngine === 'custom') return;
  const engine = accountPopEngine === 'codex' ? 'codex' : 'claude';
  const api = engineApi(engine);
  const name = $('claude-newname').value.trim();
  if (!name) return;
  const added = await api.add(name, state && state.profile ? state.profile.id : null);
  state[engine] = added;
  const redraw = () => { if (engine === accountPopEngine) renderAccountList(engine); renderAccountSelect(); };
  if (added && added.error) { $('asst-status').textContent = added.error; redraw(); return; }
  $('claude-newname').value = '';
  redraw();
  if (added && added.active) api.signin(added.active); // open sign-in for the new account
});
$('custom-api-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pid = state && state.profile ? state.profile.id : null;
  const result = await askMain('Saving the connection', () => window.cockpit.customApiSave({
    id: $('custom-api-id').value,
    name: $('custom-api-name').value,
    baseUrl: $('custom-api-url').value,
    model: $('custom-api-model').value,
    apiKey: $('custom-api-key').value,
    reasoningEffort: $('custom-api-reasoning').checked,
    vision: $('custom-api-vision').checked,
    parallelToolCalls: $('custom-api-parallel').checked,
    contextWindow: $('custom-api-window').value,
    startScript: $('custom-api-start').value,
    stopScript: $('custom-api-stop').value,
    // Always sent, ticked or not, so what is saved is what the form shows.
    // Main validates it (custom-apis.js) before it is stored.
    effortLevels: customEffortBoxes().filter((box) => box.checked).map((box) => box.dataset.level),
  }, pid));
  if (!state || !state.profile || state.profile.id !== pid) return;
  // askMain's own failure carries no connection list to store; main's answer
  // (even a refusal) always does.
  if (result && result.failed) {
    $('asst-status').textContent = result.error;
    return;
  }
  if (state) state.customApi = result;
  if (result && result.error) {
    $('asst-status').textContent = result.error;
    return;
  }
  $('asst-status').textContent = 'Custom API connection saved.';
  // Saved: the form goes back to mirroring, which now shows the saved one.
  customFormTarget = null;
  renderAccountList('custom');
  renderAccountSelect();
  renderAssistantOnboarding();
  await resyncHistory(pid, 'custom');
});
$('custom-api-new').addEventListener('click', () => { fillCustomApiForm(null); customFormTarget = ''; });
// Typing into a mirrored form makes it an edit of the connection it shows.
$('custom-api-form').addEventListener('input', () => {
  if (customFormTarget === null) customFormTarget = $('custom-api-id').value;
});
$('custom-api-reasoning').addEventListener('change', syncCustomEffortLevels);
// The preset follows the HOST, and only when the host changes what it would
// be: typing a path after api.deepseek.com keeps whatever the operator has
// ticked, while pointing the connection at another provider starts from what
// every provider could always be sent, rather than carrying "max" somewhere it
// may be refused. A host the form has already been on is not a new provider:
// it gets back what it showed (see customLevelsForm), so no edit of the address
// on its way to where it started can change the list. On 'input' rather than
// 'change', so the ticks always match the address shown - including when Enter
// saves the form without the field ever losing focus.
$('custom-api-url').addEventListener('input', () => {
  const url = $('custom-api-url').value;
  const host = customApiHost(url);
  const form = customLevelsForm;
  if (host === form.host) return;
  form.byHost.set(form.host, customEffortBoxes().filter((box) => box.checked).map((box) => box.dataset.level));
  form.host = host;
  const preset = customEffortPreset(url).join(',');
  if (form.byHost.has(host)) {
    form.preset = preset;
    setCustomEffortLevels(form.byHost.get(host));
    return;
  }
  if (form.preset === preset) return;
  form.preset = preset;
  setCustomEffortLevels(preset.split(','));
});
$('claude-newname').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('claude-add').click(); } });

$('asst-form').addEventListener('submit', (e) => { e.preventDefault(); sendAsst(); });
$('asst-stop').addEventListener('click', () => {
  if (activePid) {
    stopThinking(activePid, activeEngine);
    clearQueue(activePid, activeEngine);
    // A run this window did not start may never report its end here (a
    // background run has no page), so Stop does not leave the panel waiting
    // on a message that might not come. If main is in fact still busy, the
    // next send is refused and waits again; it does not loop.
    const c = convos.get(convoKey(activePid, activeEngine));
    if (c && c.mainBusy) setBusy(activePid, false, activeEngine);
  }
  window.cockpit.assistantStop(activePid, activeEngine);
});
$('asst-compact').addEventListener('click', () => {
  const pid = state && state.profile.id;
  if (!pid) return;
  const c = getConvo(pid, activeEngine);
  if (c.busy) return;
  setBusy(pid, true, activeEngine);
  startThinking(pid, COMPACT_WORDS, activeEngine);
  window.cockpit.assistantCompact(activePid, activeEngine);
});
$('asst-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAsst(); return; }
  // Tab and Right arrow only take the suggestion while the box is empty, so
  // Tab still moves focus and the arrow still moves the caret otherwise.
  if ((e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && acceptSuggestion()) e.preventDefault();
});
// Once the operator has cleared the box, whatever they type next is theirs.
$('asst-input').addEventListener('input', () => {
  if ($('asst-input').value.trim()) return;
  composerDictated = false;
  voiceComposerChanged(false);
  lowriskDictatedHide();
});

$('asst-attach').addEventListener('click', async () => {
  const picked = await askMain('Attaching files', () => window.cockpit.assistantAttach());
  if (picked && picked.error) { $('asst-status').textContent = picked.error; return; }
  addAttachments(picked);
});
$('asst-popout').addEventListener('click', () => window.cockpit.assistantPopout());
$('asst-popin').addEventListener('click', () => window.cockpit.assistantPopin());

// Paste a screenshot straight into the message. The clipboard hands us bytes
// with no path, so they travel as base64 and main writes them into the
// workspace; from there they behave like any other attachment.
$('asst-input').addEventListener('paste', (e) => {
  const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/'));
  if (!items.length) return; // ordinary text paste
  e.preventDefault();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  items.forEach((item, i) => {
    const file = item.getAsFile();
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result || '').split(',')[1];
      if (!base64) return;
      const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      addAttachments([{ name: `pasted-${stamp}${items.length > 1 ? '-' + (i + 1) : ''}.${ext}`, base64, size: file.size }]);
    };
    reader.readAsDataURL(file);
  });
});

window.cockpit.onAssistantEvent(handleAssistantEvent);
function handleAssistantEvent(ev) {
  const pid = ev.profileId;
  const engine = engineOr(ev.engine);
  // Handled before the line below on purpose: a run taking or releasing the
  // profile is not live output, and marking the conversation loaded here would
  // stop its history from ever being read when the operator switches to it.
  if (ev.type === 'busy') { mainBusyEvent(pid, engine, ev.busy === true); return; }
  const c = getConvo(pid, engine);
  // Held while resyncHistory rebuilds this log, and replayed by it once the
  // log is whole again. See resyncHistory.
  if (c.resyncing) { c.resyncing.push(ev); return; }
  c.loaded = true; // it is showing live output; do not later reload saved history over it
  const onScreen = () => pid === activePid && engine === activeEngine;
  // The conversation on screen is not seen while the docked panel is closed,
  // so it is flagged then too, the same test updateAttention makes.
  const flag = () => {
    const panelHidden = !POPOUT && !asstOpen && !(state && state.assistantPoppedOut);
    if (!onScreen() || panelHidden) { c.attention = true; updateAttention(); }
  };
  if (ev.type === 'text') {
    stopThinking(pid, engine);
    // Whether this turn said anything at all. The done branch needs it to tell
    // 'ended with no explanation' from 'already explained itself'.
    c.sawText = true;
    if (!c.curBubble) c.curBubble = addMsg(pid, 'assistant', '', engine);
    c.curBubble.dataset.raw = (c.curBubble.dataset.raw || '') + ev.text;
    c.curBubble.innerHTML = mdToHtml(c.curBubble.dataset.raw);
    // Text arrives as COMPLETE blocks, not deltas: once one lands the model is
    // already working on the next thing (possibly minutes of generating a big
    // tool call), so the indicator comes back below the bubble. done/error
    // stop it, so a trailing block never leaves a stray spinner.
    if (c.busy) startThinking(pid, undefined, engine);
    if (onScreen()) scrollLog();
  } else if (ev.type === 'subtask') {
    c.curBubble = null;
    addSubtaskRow(pid, ev.subtask, engine);
  } else if (ev.type === 'tool') {
    c.curBubble = null;
    addToolChip(pid, ev.tool, engine);
    if (c.busy) startThinking(pid, undefined, engine); // model reasons again after the tool result
  } else if (ev.type === 'approval') {
    stopThinking(pid, engine);
    c.curBubble = null;
    addApproval(pid, ev.descriptor, engine);
    flag();
  } else if (ev.type === 'approval-void') {
    const card = findApprovalCard(c, ev.id);
    if (card && !card.classList.contains('resolved')) {
      card.classList.add('resolved');
      const actions = card.querySelector('.ap-actions');
      if (actions) actions.remove();
      const v = document.createElement('div');
      v.className = 'ap-verdict rejected';
      // A question is not something that starts; it goes unanswered.
      const lead = card.classList.contains('question-card') ? 'Not answered: ' : 'Not started: ';
      v.textContent = lead + String(ev.reason || 'That card is no longer waiting for an answer.');
      card.appendChild(v);
      // A card voided in a profile that is not on screen was what its row in
      // the profile switcher said was waiting.
      profileRunRender();
    }
  } else if (ev.type === 'done') {
    // Before setBusy, which redraws the profile switcher: how the run ended is
    // what its row says once the run has stopped (profileRunStatus).
    c.lastEnd = ev.isError ? 'error' : 'done';
    // Set before setBusy, which draws it. Main sends one only after a turn
    // that finished well, and only from the Claude engine.
    c.suggestion = !ev.isError && typeof ev.suggestion === 'string' ? ev.suggestion : '';
    stopThinking(pid, engine);
    setBusy(pid, false, engine);
    c.curBubble = null;
    c.inflight = null; // the turn landed; nothing to re-queue
    if (ev.compacted) addCompactMarker(pid, engine);
    if (ev.usage) { c.usage = ev.usage; if (onScreen()) renderUsage(pid, engine); }
    if (engine === 'claude' && onScreen()) planUsageAfterTurn();
    // A NON-SUCCESS DONE IS NOT A SILENT ONE.
    //
    // The Claude CLI can end a turn with a result message carrying a
    // non-success subtype and the reason in ev.result - and this branch never
    // rendered ev.result, so that shape stopped the spinner and left NOTHING
    // in the transcript saying why. The only trace was a spoken cue, and only
    // if the operator had voice on. A usage limit is one of the ways a turn
    // ends like that, which is how a run could simply stop with no message.
    //
    // c.sawText guards the other half: the Custom API step cap already
    // streams its own INCOMPLETE notice, so a generic line here would be a
    // second, vaguer copy of something already said.
    if (ev.isError) {
      const why = String(ev.result || '').trim();
      if (why) addMsg(pid, 'error', why, engine);
      else if (!c.sawText) addMsg(pid, 'error', 'The run ended before it finished, and the engine gave no reason. Nothing was applied without approval, and the conversation is preserved - send your next message to carry on.', engine);
    }
    if (ev.limit && ev.limit.warning && ev.limitNote) addMsg(pid, 'error', ev.limitNote, engine);
    // A turn that landed added the operator's message and a reply to the
    // record. Near enough for a suggestion; the next load counts exactly.
    if (!ev.isError) {
      c.msgCount = (c.msgCount || 0) + 2;
      renderLongCard(pid, engine);
    }
    flag();
    drainQueue(pid, engine);
  } else if (ev.type === 'error' && ev.busy) {
    // main is running another turn on this profile: one this window did not
    // start (a Hand-to, a background ticket run, a run from the other window),
    // or one a moment from letting go. main answers only the window that sent,
    // so c.inflight here is the message it refused. Put it back at the FRONT
    // of the queue so order is preserved and nothing is lost. No error bubble:
    // the message simply returns to looking queued, which is what happened.
    //
    // It is NOT sent again from here. An immediate re-send was refused at once,
    // so page and main bounced it as fast as IPC allowed for as long as the
    // other run lasted, and Stop stayed hidden. The conversation stays busy
    // instead, so Send keeps queueing and Stop shows, and main saying it has
    // let go of the profile (or that run's own done or error) drains it.
    stopThinking(pid, engine);
    c.curBubble = null;
    if (c.inflight) {
      // Back on the queue: from here it keeps the settings it was sent with.
      c.inflight.payload.queued = true;
      c.queue.unshift(c.inflight);
      markQueued(pid, c, c.inflight);
      c.inflight = null;
    }
    setMainBusy(pid, engine);
  } else if (ev.type === 'error') {
    c.lastEnd = 'error'; // see the done branch
    stopThinking(pid, engine);
    setBusy(pid, false, engine);
    c.curBubble = null;
    c.inflight = null;
    addMsg(pid, 'error', ev.message, engine);
    // An error can correct the context meter (e.g. the session was lost, so the
    // window is empty again); null hides the meter and the Compact button.
    if ('usage' in ev) { c.usage = ev.usage; if (onScreen()) renderUsage(pid, engine); }
    flag();
    // A usage limit HOLDS the queue rather than draining it. main follows with
    // an assistant-hold event carrying the countdown, if there is going to be
    // one; the card is drawn here either way, because an offer the operator
    // never sees is not an offer.
    if (ev.offer) {
      holdQueue(pid, engine, 'usage limit');
      addLimitCard(pid, engine, ev.offer, null);
    } else {
      drainQueue(pid, engine);
    }
  }
  // Spoken cues, when the operator has turned them on for this session.
  voiceCue(ev, pid, engine);
}

// The wait main is keeping on this profile's behalf. main owns the timer, not
// the page: the assistant panel is closed, popped out and reopened all the
// time, and a countdown that died with the window would take the resume with
// it. The page only draws what main reports.
window.cockpit.onAssistantHold((ev) => {
  if (!ev || !ev.profileId) return;
  const pid = ev.profileId;
  const engine = engineOr(ev.engine);
  const c = convos.get(convoKey(pid, engine));
  if (!c) return;
  if (ev.phase === 'held') {
    holdQueue(pid, engine, 'usage limit');
    addLimitCard(pid, engine, ev.offer, { until: ev.until });
  } else if (ev.phase === 'offered') {
    holdQueue(pid, engine, 'usage limit');
    addLimitCard(pid, engine, ev.offer, null);
  } else if (ev.phase === 'resuming') {
    // main is re-sending the request that was never answered. Draw it as a
    // fresh user message and say plainly that Flightdeck sent it, and in which
    // mode - a message the operator did not type must never look like one
    // they did.
    removeLimitCard(pid, engine);
    const wrap = addMsg(pid, 'user', String(ev.text || ''), engine).parentElement;
    markDictated(wrap, 'resumed by Microsoft Dev Console - sent in Approve mode');
    c.curBubble = null;
    c.sawText = false;
    setBusy(pid, true, engine);
    // Cleared only once the profile is busy, or the release below would drain
    // the queue into the run that is about to start.
    c.held = null;
    startThinking(pid, undefined, engine);
  } else if (ev.phase === 'cancelled') {
    removeLimitCard(pid, engine);
    // 'superseded' means a second limit landed and a new card is already on its
    // way. Releasing here would drain the queue into the window that is still
    // shut, which is the cascade this whole hold exists to stop.
    if (ev.reason === 'superseded') return;
    addMsg(pid, 'error', 'The held run was not resumed: ' + ev.reason + '.', engine);
    // main says whether the window is believed open, rather than the page
    // reading it from the prose. It is when main re-checked it at the reset
    // time, and when the operator sent a new message. It is NOT after Stop
    // waiting or Hand to: that engine's limit is still in force, and draining
    // now sends the held messages into the window that is still shut, the
    // cascade this hold exists to stop.
    if (ev.release === true) releaseQueue(pid, engine);
    // Nothing is held, so nothing stays held: a hold with an empty queue would
    // only trap the next message queued behind a run.
    else if (!c.queue.length) c.held = null;
    // The card comes back without its countdown, so the held messages keep
    // their Send button instead of being stranded with no way to send them.
    else if (ev.offer) addLimitCard(pid, engine, ev.offer, null);
  }
});
