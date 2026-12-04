'use strict';
// When the assistant panel suggests starting a new conversation.
//
// A conversation that runs for weeks is held badly by every engine: older
// turns are compacted away, and when its session cannot be resumed (another
// Claude account, a session Claude Code removed) only a bounded brief of the
// record is carried into the new one. A 400-message conversation carried that
// way lost the exchange the operator's next message was about, and the model
// went looking in other conversations on the profile. Work that is kept in a
// ticket, the ledger or a tracker survives all of that, so past a length the
// panel suggests writing where the work stands there and starting afresh.
//
// The count is of saved messages, one per operator message and one per reply,
// as the conversation record keeps them.

// The first suggestion. Most conversations end well before this (the median
// is around ten messages), so it only reaches work that has run on for days.
const LONG_CONVERSATION_AT = 150;
// After "Not now", the suggestion comes back this many messages later rather
// than after every turn.
const LONG_CONVERSATION_AGAIN = 100;

/**
 * Whether the suggestion is due for a conversation of `count` messages, given
 * the count at which the operator last set it aside (null or undefined when
 * they have not).
 */
function longConversationDue(count, dismissedAt) {
  if (!Number.isFinite(count) || count < LONG_CONVERSATION_AT) return false;
  if (!Number.isFinite(dismissedAt)) return true;
  return count >= dismissedAt + LONG_CONVERSATION_AGAIN;
}

// The message "Write a wrap-up first" puts in the composer. It is put there,
// not sent: the operator reads it, can change it, and sends it the usual way,
// so the mode, the approval cards and the dictation rules all still apply.
const WRAP_UP_PROMPT =
  'This conversation is getting long and I am about to start a new one. Before I do, write where this work stands - '
  + 'what is done, what is still open, decisions we made and the next step - into the open ticket for it, '
  + 'and update the tenant ledger or the project tracker it belongs to if those are where it is tracked. '
  + 'Only record what is in this conversation or the tenant; do not add anything from other conversations. '
  + 'Then tell me what you wrote and where.';

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { LONG_CONVERSATION_AT, LONG_CONVERSATION_AGAIN, longConversationDue, WRAP_UP_PROMPT };
}
