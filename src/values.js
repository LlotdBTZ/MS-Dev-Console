// Small checks and shapers that several modules used to carry their own
// copies of.
'use strict';

// A plain data object: what JSON.parse or an object literal gives, or one made
// with Object.create(null). Not an array, a class instance, a Date or a Map.
//
// The prototype check is the point. IPC is a structured clone, which carries a
// Map, a Set, a Date or a RegExp across whole; each is an object that is not a
// list, and Object.keys of any of them is empty. Without the check a Map sent
// as the profile menu's hidden set would pass as a set with nothing in it and
// quietly unhide every profile, its values never looked at.
function plainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// Text on one line, whitespace collapsed, cut to at most `max` characters with
// "..." when it was longer. For log lines, briefs and summaries.
function clip(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 3) + '...' : t;
}

// An MCP tool result holding one block of text: what every cockpit tool
// returns. isError marks a failure the model should read as one; the MCP
// clients treat an absent isError and false the same.
function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: text == null ? '' : String(text) }], isError: !!isError };
}

module.exports = { plainObject, clip, textResult };
