'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cockpit', {
  // Renderer faults, forwarded so they land somewhere durable. The renderer had
  // no error surface at all, so an exception mid-render left the UI half-drawn
  // and silently unresponsive with nowhere to look afterwards.
  logError: (entry) => ipcRenderer.send('renderer-error', entry),
  chromeMetrics: (m) => ipcRenderer.send('chrome-metrics', m),
  updateCheck: () => ipcRenderer.send('update-check'),
  updateRestart: () => ipcRenderer.send('update-restart'),
  updateDismiss: () => ipcRenderer.send('update-dismiss'),
  // Patch notes. patchNotes is the bundled CHANGELOG.md, asked for when a
  // notes view opens rather than pushed with every state. patchNotesRemote is
  // the optional releases-feed top-up: it resolves to an empty list offline
  // and never rejects. patchNotesSeen records that the first-open card was
  // read, so it never appears twice for the same build.
  patchNotes: () => ipcRenderer.invoke('patch-notes'),
  patchNotesRemote: () => ipcRenderer.invoke('patch-notes-remote'),
  patchNotesSeen: () => ipcRenderer.send('patch-notes-seen'),
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (cb) => ipcRenderer.on('state', (_e, state) => cb(state)),
  onNeedTenant: (cb) => ipcRenderer.on('need-tenant', (_e, info) => cb(info)),
  onCommandPalette: (cb) => ipcRenderer.on('command-palette', () => cb()),
  onProfileQuickSwitch: (cb) => ipcRenderer.on('profile-quick-switch', () => cb()),
  onPanelRefresh: (cb) => ipcRenderer.on('panel-refresh', () => cb()),
  selectCloud: (cloudId) => ipcRenderer.send('select-cloud', cloudId),
  selectProfile: (profileId) => ipcRenderer.send('select-profile', profileId),
  deleteProfile: (profileId) => ipcRenderer.send('delete-profile', profileId),
  openMailboxes: () => ipcRenderer.send('open-mailboxes'),
  mailboxConnect: (args) => ipcRenderer.invoke('mailbox-connect', args),
  mailboxRemove: (id) => ipcRenderer.send('mailbox-remove', id),
  mailboxDrafting: (id, on) => ipcRenderer.invoke('mailbox-drafting', { id, on }),
  mailboxCalendar: (id, on) => ipcRenderer.invoke('mailbox-calendar', { id, on }),
  mailboxCalendarEdit: (id, on) => ipcRenderer.invoke('mailbox-calendar-edit', { id, on }),
  // Microsoft sign-in, per connection. id is a tenant profile's id or a
  // mailbox's 'mbx-<id>'; main refuses any id that names no live connection and
  // answers the main window only. signInStatus never signs anything in.
  signInStatus: (id) => ipcRenderer.invoke('signin-status', id),
  signInSignOut: (id) => ipcRenderer.invoke('signin-signout', id),
  signInSwitch: (id) => ipcRenderer.invoke('signin-switch', id),
  // AWS Identity Center sign-in for an AWS profile (main window only, in main).
  awsSignIn: (id) => ipcRenderer.invoke('aws-signin', id),
  awsSignOut: (id) => ipcRenderer.invoke('aws-signout', id),
  // Google Cloud sign-in for a Google Cloud profile (main window only, in main).
  gcpSignIn: (id) => ipcRenderer.invoke('gcp-signin', id),
  gcpSignOut: (id) => ipcRenderer.invoke('gcp-signout', id),
  // The profile menu's arrangement, sent whole: { order: [profileId, ...],
  // hidden: { [profileId]: true or false } }. One record for the whole app, not
  // per profile. main checks every id and flag, answers the main window only,
  // and resolves { ok: true } or { ok: false, error }.
  setProfileMenu: (arrangement) => ipcRenderer.invoke('profile-menu-set', arrangement),
  // The cloud's blade favorites, one list per cloud for every tenant profile in
  // it: { cloud, name, url } to add, { cloud, id, name, url } to change one,
  // { cloud, id } to remove one (its open tabs close with it), and
  // { cloud, order: [id, ...] } for the whole list in its new order. main checks
  // every field, answers the main window only, and resolves { ok: true } or
  // { ok: false, error }. onFavoritesEdit is main's menus asking the page to
  // open the editor: { cloud, prefill?: { name, url }, manage? }.
  favoritesAdd: (fav) => ipcRenderer.invoke('favorites-add', fav),
  favoritesUpdate: (fav) => ipcRenderer.invoke('favorites-update', fav),
  favoritesRemove: (fav) => ipcRenderer.invoke('favorites-remove', fav),
  favoritesOrder: (arg) => ipcRenderer.invoke('favorites-order', arg),
  onFavoritesEdit: (cb) => ipcRenderer.on('favorites-edit', (_e, req) => cb(req)),
  // Profile terminals (src/terminals.js). The page asks for a kind of shell,
  // 'powershell' or 'bash', never a program or a command line: main picks the
  // executable from the shells it found. main answers the main window only and
  // holds every call to the profile on screen. terminalOpen names the profile
  // the page shows, and is refused when that is not the one on screen.
  // terminalAttach resolves to what the shell printed so far and the number of
  // its last chunk; onTerminalData's chunks carry the same numbering.
  terminalShells: () => ipcRenderer.invoke('terminal-shells'),
  terminalOpen: (profileId, kind) => ipcRenderer.invoke('terminal-open', { profileId, kind }),
  terminalAttach: (id) => ipcRenderer.invoke('terminal-attach', id),
  terminalClose: (id) => ipcRenderer.invoke('terminal-close', id),
  terminalInput: (id, data) => ipcRenderer.send('terminal-input', { id, data }),
  terminalResize: (id, cols, rows) => ipcRenderer.send('terminal-resize', { id, cols, rows }),
  terminalFocus: (on) => ipcRenderer.send('terminal-focus', on === true),
  // A link a shell printed and the operator clicked: main opens an http or
  // https address in their own browser and refuses anything else.
  terminalLink: (url) => ipcRenderer.invoke('terminal-link', url),
  // The panel's view preference, sent whole: { open, height, noticeSeen }.
  terminalPanelSet: (prefs) => ipcRenderer.invoke('terminal-panel-set', prefs),
  assistantWidthSet: (width) => ipcRenderer.invoke('assistant-width-set', { width }),
  onTerminalData: (cb) => ipcRenderer.on('terminal-data', (_e, ev) => cb(ev)),
  onTerminalExit: (cb) => ipcRenderer.on('terminal-exit', (_e, ev) => cb(ev)),
  onTerminalEnded: (cb) => ipcRenderer.on('terminal-ended', (_e, ev) => cb(ev)),
  onTerminalToggle: (cb) => ipcRenderer.on('terminal-toggle', () => cb()),
  openDashboard: () => ipcRenderer.send('open-dashboard'),
  // The operator's task tracker (TASKS.md) on the Dashboard. See src/tasks.js.
  tasksView: () => ipcRenderer.invoke('tasks-view'),
  tasksChoose: () => ipcRenderer.invoke('tasks-choose'),
  tasksForget: () => ipcRenderer.invoke('tasks-forget'),
  // req is { op: 'subtask' | 'complete', hash, line, subLine?, checked? }
  // or { op: 'edit', line, blockHash, fields }.
  tasksAct: (req) => ipcRenderer.invoke('tasks-act', req),
  tasksOpen: () => ipcRenderer.invoke('tasks-open'),
  onTasksChanged: (cb) => ipcRenderer.on('tasks-changed', () => cb()),
  // opts is { start: 'YYYY-MM-DD' or null for today, days: 1 to 14 }.
  calendarRead: (opts) => ipcRenderer.invoke('calendar-read', opts || {}),
  // The Dashboard's appointment editor. Every call is checked again in main.
  calendarDraftId: () => ipcRenderer.invoke('calendar-draft-id'),
  calendarEventGet: (mailboxId, eventId) => ipcRenderer.invoke('calendar-event-get', { mailboxId, eventId }),
  calendarWrite: (req) => ipcRenderer.invoke('calendar-write', req),
  openPlaybookCenter: () => ipcRenderer.send('open-playbook-center'),
  playbookRead: (id) => ipcRenderer.invoke('playbook-read', id),
  collectionRead: (id) => ipcRenderer.invoke('collection-read', id),
  playbooksHeldBack: () => ipcRenderer.invoke('playbooks-held-back'),
  playbookHeldDiff: (rel) => ipcRenderer.invoke('playbook-held-diff', rel),
  playbookTakeShipped: (rel) => ipcRenderer.invoke('playbook-take-shipped', rel),
  playbookKeepMine: (rel) => ipcRenderer.invoke('playbook-keep-mine', rel),
  playbookMergedDiff: (rel) => ipcRenderer.invoke('playbook-merged-diff', rel),
  playbookMergeDismiss: (rel) => ipcRenderer.invoke('playbook-merge-dismiss', rel),
  playbookMergeRevert: (rel) => ipcRenderer.invoke('playbook-merge-revert', rel),
  openTicketCenter: () => ipcRenderer.send('open-ticket-center'),
  ticketRead: (id) => ipcRenderer.invoke('ticket-read', id),
  ticketTime: (id) => ipcRenderer.invoke('ticket-time', id),
  ticketUpdate: (id, patch) => ipcRenderer.invoke('ticket-update', { id, patch }),
  schedulerEnable: (on) => ipcRenderer.send('scheduler-enable', on),
  driftRun: () => ipcRenderer.invoke('drift-run'),
  driftLatest: () => ipcRenderer.invoke('drift-latest'),
  // Microsoft 365 service health for the GCC High profile on screen (src/service-health.js). { refresh } skips the 5-minute cache.
  serviceHealth: (opts) => ipcRenderer.invoke('service-health', opts || {}),
  openPortal: (portalId) => ipcRenderer.send('open-portal', portalId),
  // An operator-private site with its own top-bar button. It always opens
  // under the profile it is bound to; main switches profile first if it has
  // to, and asks before doing so when that would cost something.
  openLocalNav: (id) => ipcRenderer.send('open-local-nav', id),
  catMenu: (cat, x, y) => ipcRenderer.send('cat-menu', { cat, x, y }),
  selectTab: (tid) => ipcRenderer.send('select-tab', tid),
  closeTab: (tid) => ipcRenderer.send('close-tab', tid),
  nav: (action) => ipcRenderer.send('nav', action),
  copyUrl: () => ipcRenderer.send('copy-url'),
  copyText: (text) => ipcRenderer.send('copy-text', text),
  openExternal: () => ipcRenderer.send('open-external'),
  browserNavigate: (v) => ipcRenderer.send('browser-navigate', v),
  fillSignin: () => ipcRenderer.send('fill-signin'),
  openWorkspace: () => ipcRenderer.send('open-workspace'),

  // file explorer
  filesPanel: (open) => ipcRenderer.send('files-panel', open),
  fsRoots: () => ipcRenderer.invoke('fs-roots'),
  fsList: (dir) => ipcRenderer.invoke('fs-list', dir),
  fsRead: (p) => ipcRenderer.invoke('fs-read', p),
  fsReveal: (p) => ipcRenderer.send('fs-reveal', p),
  fsOpen: (p) => ipcRenderer.invoke('fs-open', p),
  popupMenu: (opts) => ipcRenderer.send('popup-menu', opts),
  modal: (open) => ipcRenderer.send('modal', open),
  profileSave: (profile) => ipcRenderer.send('profile-save', profile),

  // assistant
  assistantHistory: (pid, engine) => ipcRenderer.invoke('assistant-history', { profileId: pid, engine }),
  assistantSend: (payload) => ipcRenderer.send('assistant-send', payload),
  // note: what the operator typed beside No on a request_approval card.
  assistantApproval: (id, approved, note) => ipcRenderer.invoke('assistant-approval', { id, approved, note }),
  // A question card's answer: { questionText: 'label' | ['label', ...] }.
  assistantQuestion: (id, answers) => ipcRenderer.invoke('assistant-question', { id, answers }),
  assistantPendingApprovals: (pid, engine) => ipcRenderer.invoke('assistant-pending-approvals', { profileId: pid, engine }),
  // Per-profile assistant settings (src/silos.js): the page names the profile it
  // shows, and only that profile's silo changes.
  assistantSettingsSet: (pid, patch) => ipcRenderer.send('assistant-settings-set', { profileId: pid, patch }),
  assistantSettingsSeed: (legacy) => ipcRenderer.send('assistant-settings-seed', legacy),
  assistantStop: (pid, engine) => ipcRenderer.send('assistant-stop', { profileId: pid, engine }),
  assistantReset: (pid, engine) => ipcRenderer.invoke('assistant-reset', { profileId: pid, engine }),
  assistantPlanUsage: (pid, refresh) => ipcRenderer.invoke('assistant-plan-usage', { profileId: pid, refresh: !!refresh }),
  assistantConversations: (pid, engine) => ipcRenderer.invoke('assistant-conversations', { profileId: pid, engine }),
  assistantSearchConversations: (query, pid, engine) => ipcRenderer.invoke('assistant-search-conversations', { query, profileId: pid, engine }),
  assistantLoadConversation: (name, pid, engine) => ipcRenderer.invoke('assistant-load-conversation', { name, profileId: pid, engine }),
  assistantCompact: (pid, engine) => ipcRenderer.send('assistant-compact', { profileId: pid, engine }),
  // A profile's working notes (src/notes.js): read, and saved whole against
  // the version that was read. Main answers the main window only.
  assistantNotesRead: (pid) => ipcRenderer.invoke('assistant-notes-read', { profileId: pid }),
  assistantNotesSave: (pid, notes) => ipcRenderer.invoke('assistant-notes-save', {
    profileId: pid,
    preferences: notes && notes.preferences,
    lessons: notes && notes.lessons,
    version: notes && notes.version,
  }),
  assistantPanel: (open) => ipcRenderer.send('assistant-panel', open),
  projectFiles: () => ipcRenderer.invoke('project-files'),
  projectFilesAdd: (arg) => ipcRenderer.invoke('project-files-add', arg),
  projectFilesRemove: (p) => ipcRenderer.invoke('project-files-remove', p),
  assistantContext: (pid) => ipcRenderer.invoke('assistant-context', pid),
  assistantAddContext: () => ipcRenderer.invoke('assistant-add-context'),
  assistantRemoveContext: (dir) => ipcRenderer.invoke('assistant-remove-context', dir),
  assistantAttach: () => ipcRenderer.invoke('assistant-attach'),
  assistantPopout: () => ipcRenderer.send('assistant-popout'),
  assistantPopin: () => ipcRenderer.send('assistant-popin'),
  onAssistantEvent: (cb) => ipcRenderer.on('assistant-event', (_e, ev) => cb(ev)),
  // Waiting out a usage limit, and the offered engine switch. Resume and
  // cancel act on a hold main already holds; the switch is a request main
  // validates and answers, never something the page performs by itself.
  assistantHoldResume: (pid, engine) => ipcRenderer.send('assistant-hold-resume', { profileId: pid, engine }),
  assistantHoldCancel: (pid, engine) => ipcRenderer.send('assistant-hold-cancel', { profileId: pid, engine }),
  assistantLimitWait: (minutes) => ipcRenderer.send('assistant-limit-wait', minutes),
  assistantSwitchEngine: (payload) => ipcRenderer.invoke('assistant-switch-engine', payload),
  onAssistantHold: (cb) => ipcRenderer.on('assistant-hold', (_e, ev) => cb(ev)),
  // Low-risk agreements. Approve and decline answer only a pending proposal card.
  // Approve resolves to { ok } | { voided: reason } | { error }.
  assistantLowriskApprove: (id) => ipcRenderer.invoke('assistant-lowrisk-approve', id),
  assistantLowriskDecline: (id) => ipcRenderer.send('assistant-lowrisk-decline', id),
  assistantLowriskEnd: (pid) => ipcRenderer.invoke('assistant-lowrisk-end', pid),
  assistantLowriskAcknowledge: (pid, agreementId) => ipcRenderer.invoke('assistant-lowrisk-acknowledge', { profileId: pid, agreementId }),
  assistantLowriskState: (pid) => ipcRenderer.invoke('assistant-lowrisk-state', pid),
  assistantLowriskMode: (pid, mode) => ipcRenderer.send('assistant-lowrisk-mode', { profileId: pid, mode }),
  onAssistantLowrisk: (cb) => ipcRenderer.on('assistant-lowrisk', (_e, ev) => cb(ev)),
  // Phone control (src/phone.js): the Phone switch on a Claude conversation.
  // phoneState only reads; phoneSet turns the link on or off and resolves
  // { ok } or { error }. onPhoneEvent carries the link's state, a message typed
  // on the phone, a Stop pressed there and a card answered there. phoneAck
  // says the page took a phone message (or could not, with the error's class).
  phoneState: (pid) => ipcRenderer.invoke('phone-state', pid),
  phoneSet: (pid, on) => ipcRenderer.invoke('phone-set', { profileId: pid, on: on === true }),
  phoneAck: (pid, id, ok, error) => ipcRenderer.send('phone-ack', { profileId: pid, id, ok: ok === true, error: typeof error === 'string' ? error : '' }),
  onPhoneEvent: (cb) => ipcRenderer.on('phone-event', (_e, ev) => cb(ev)),

  // Push-to-talk voice, and nothing else for it. The engine's state arrives in
  // the ordinary state push. voiceTranscribe takes { pcm, sampleRate, profileId }
  // with pcm as 16 kHz mono Int16 samples; main checks all of it again.
  voiceSetEnabled: (on) => ipcRenderer.invoke('voice-set-enabled', !!on),
  voiceWarm: () => ipcRenderer.send('voice-warm'),
  voiceTranscribe: (req) => ipcRenderer.invoke('voice-transcribe', req),
  onVoicePtt: (cb) => ipcRenderer.on('voice-ptt', (_e, phase) => cb(phase)),
  // The popout's cue hold while the main window's talk key is down (K-CUE).
  onVoiceCueHold: (cb) => ipcRenderer.on('voice-cue-hold', (_e, on) => cb(on === true)),

  // Claude accounts
  claudeState: (pid) => ipcRenderer.invoke('claude-state', pid),
  claudeSelect: (id, pid) => ipcRenderer.send('claude-select', { id, profileId: pid }),
  claudeAdd: (name, pid) => ipcRenderer.invoke('claude-add', { name, profileId: pid }),
  claudeSignin: (id) => ipcRenderer.send('claude-signin', id),
  claudeSignout: (id) => ipcRenderer.invoke('claude-signout', id),
  claudeRename: (id, name, pid) => ipcRenderer.invoke('claude-rename', { id, name, profileId: pid }),
  claudeRemove: (id, pid) => ipcRenderer.invoke('claude-remove', { id, profileId: pid }),

  // Codex accounts
  codexState: (pid) => ipcRenderer.invoke('codex-state', pid),
  codexSelect: (id, pid) => ipcRenderer.send('codex-select', { id, profileId: pid }),
  codexAdd: (name, pid) => ipcRenderer.invoke('codex-add', { name, profileId: pid }),
  codexSignin: (id) => ipcRenderer.send('codex-signin', id),
  codexSignout: (id) => ipcRenderer.invoke('codex-signout', id),
  codexRemove: (id, pid) => ipcRenderer.invoke('codex-remove', { id, profileId: pid }),
  customApiState: (pid) => ipcRenderer.invoke('custom-api-state', pid),
  subtaskWorkers: (profileId) => ipcRenderer.invoke('subtask-workers-state', profileId),
  subtaskWorkersSet: (profileId, ids) => ipcRenderer.invoke('subtask-workers-set', { profileId, ids }),
  customApiSelect: (id, pid) => ipcRenderer.invoke('custom-api-select', { id, profileId: pid }),
  customApiSave: (input, pid) => ipcRenderer.invoke('custom-api-save', { input, profileId: pid }),
  customApiRemove: (id, pid) => ipcRenderer.invoke('custom-api-remove', { id, profileId: pid }),
  customApiServer: (id, action) => ipcRenderer.invoke('custom-api-server', { id, action }),
  azureCliLogin: (profileId) => ipcRenderer.invoke('azure-cli-login', profileId),
  azureCliCaptureTarget: (profileId) => ipcRenderer.invoke('azure-cli-capture-target', profileId),
  azureCliSignInCheck: (profileId) => ipcRenderer.invoke('azure-cli-signin-check', profileId),
});
