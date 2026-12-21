// Map over a list with at most `limit` calls running at once, keeping the
// results in the list's order. Promise.all over a whole list starts every call
// together, which is how the drift sweep asked Graph for every directory
// role's members at the same moment and ran into the tenant's throttle.
//
// No Electron; tests/unit/throttle-retry.test.js drives it.
'use strict';

/**
 * Like Promise.all(items.map(fn)), with at most `limit` fn calls in flight.
 * A rejection rejects the whole call, and no further fn call is started after
 * it (the ones already running finish on their own).
 */
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = Math.max(1, Math.floor(Number(limit) || 1));
  const out = new Array(list.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < list.length) {
      const i = next++;
      try {
        out[i] = await fn(list[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker));
  return out;
}

module.exports = { mapLimit };
