// The data-residency boundary, in one place.
//
// A mailbox connected with "Regulated" checked is pinned to the Claude account
// that was active at connect time (connectMailbox stores it as requiredAccount).
// While a different account is active, that mailbox is unreachable, whatever its
// own toggles say.
//
// This rule used to live as a private method on Assistant, which quietly made it
// a rule about agent TOOLS rather than a rule about the mailbox. Every mail tool
// passed through it, so the boundary held - but only because every reader
// happened to be a tool. The Calendar pane reads Graph from the main process and
// passes through no tool at all, so it would have been the first Microsoft read
// path in the app with no residency check, and nothing in the codebase would
// have flagged that. One function, both callers, so there is no second copy to
// forget.
'use strict';
const silos = require('./silos');

// 'default' is the account id used when none has been chosen, and it is what
// connectMailbox writes for a regulated mailbox connected in that state. The
// fallback has to match on both sides or a pinned mailbox would never reopen.
//
// Which Claude account is active depends on WHERE the action runs: each tenant
// profile holds its own account (src/silos.js), and the Dashboard, Mailboxes and
// the Centers share the workspace silo. With no profile named, this is the
// workspace silo's account, which is right for every main-process mailbox and
// calendar path (they belong to the Dashboard and Mailboxes). A tenant run
// names its profile. Never a mix of the two.
function activeAccountOf(store, profile) {
  if (!store || !store.data) return 'default';
  return silos.accountOf(store, profile || silos.WORKSPACE, 'claude') || 'default';
}

// Unpinned mailboxes are reachable from any account. A missing mailbox is not
// reachable, rather than vacuously allowed.
//
// engine is the assistant engine that will receive what is read. The pin names
// a CLAUDE account, and its promise is that the pinned account is the only
// thing that processes the mail. Codex and a Custom API connection send a tool
// result to another provider whatever the profile's Claude account says, so
// only the Claude engine can satisfy a pin. Callers with no model in the path
// (the Calendar pane, main's drafting and calendar-edit toggles) pass no
// engine, which is the account rule exactly as it was.
function mailboxAccessible(mbx, activeAccount, engine = 'claude') {
  if (!mbx) return false;
  if (!mbx.requiredAccount) return true;
  if (engine !== 'claude') return false;
  return mbx.requiredAccount === (activeAccount || 'default');
}

// The display name of a Claude account, for anything the operator reads. The
// id is internal: a message naming "acct-7f3a" gives the operator nothing to
// look for in the account switcher, which lists names. null when no account has
// that id, which is what a mailbox pinned to a since-removed account points at.
function claudeAccountName(store, id) {
  const list = store && store.data && Array.isArray(store.data.claudeAccounts) ? store.data.claudeAccounts : [];
  const acct = typeof id === 'string' && id ? list.find((a) => a && a.id === id) : null;
  const name = acct && typeof acct.name === 'string' ? acct.name.trim() : '';
  return name || null;
}

// How a short line names the account a mailbox is pinned to. A pin to an
// account that has since been removed can never be satisfied by switching, so
// it is said plainly rather than printed as an empty name.
function pinnedAccountPhrase(name) {
  return name ? `the "${name}" Claude account` : 'a Claude account that is no longer set up in Microsoft Dev Console';
}

// The refusal the operator reads when residency stops something they asked
// for. action finishes "Switch to that account before ...". Every residency
// message main shows is built here, so none of them can fall back to the id.
function residencyRefusal(mbx, accountName, action) {
  const which = mbx && mbx.org ? `The ${mbx.org} mailbox` : 'This mailbox';
  if (!accountName) {
    return `${which} is restricted to ${pinnedAccountPhrase(null)}, for data residency, so it cannot be used. Remove it and connect it again under the account that should hold it.`;
  }
  return `${which} is restricted to ${pinnedAccountPhrase(accountName)} for data residency. Switch to that account before ${action}.`;
}

module.exports = { activeAccountOf, mailboxAccessible, claudeAccountName, pinnedAccountPhrase, residencyRefusal };
