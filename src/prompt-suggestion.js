// The Claude engine's guess at the operator's next message, shaped for the
// composer's placeholder.
//
// The SDK writes this guess from the whole conversation, and the conversation
// holds text the agent read from outside: emails, sign-in logs, web pages,
// ticket bodies. So a suggestion is untrusted text that only LOOKS like
// something the operator wrote. It is shown greyed out as a placeholder, and
// it goes nowhere until the operator puts it in the box with Tab and then
// sends it themselves, after which every gate applies to it exactly as it
// would to typed words. This module only keeps it short and on one line, so
// it fits the box and cannot hide a second paragraph below the fold.
'use strict';

// Longer than this is not a quick next step, and a placeholder cut off midway
// would show the operator one thing and put another in the box. Such a
// suggestion is dropped rather than shortened.
const MAX_SUGGESTION = 200;

/**
 * Returns the suggestion as one trimmed line, or '' when there is nothing
 * usable: not a string, empty, or longer than MAX_SUGGESTION once tidied.
 * Control characters (newlines included) become spaces before the length is
 * measured, so a multi-line suggestion is judged by what would be shown.
 */
function promptSuggestion(raw) {
  if (typeof raw !== 'string') return '';
  // \s in the second replace also covers the Unicode line and paragraph
  // separators, so they need no place in the first.
  const one = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!one || one.length > MAX_SUGGESTION) return '';
  return one;
}

module.exports = { promptSuggestion, MAX_SUGGESTION };
