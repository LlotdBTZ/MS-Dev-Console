// The operator's calendar date, 'YYYY-MM-DD', in local time.
//
// new Date().toISOString().slice(0, 10) is the UTC date, so for an operator in
// the Americas anything written in the evening was dated tomorrow: a ticket
// opened at 8 pm Eastern on the 12th said "opened 2026-11-13", and its log line
// and the ledger entry beside it agreed. Every date written for a person to
// read (tickets, the ledger, a document's Date line, an "updated" readout) uses
// this instead. Dates that are keys or protocol values, where UTC is chosen on
// purpose, keep toISOString (scheduler.js accountingPeriods, for one).
'use strict';

const pad = (n) => String(n).padStart(2, '0');

function localDate(d) {
  const t = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

module.exports = { localDate };
