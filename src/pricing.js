// Turning licence positions into money.
//
// The fleet sweep already reads /subscribedSkus and already finds two kinds of
// waste: seats paid for and never assigned, and seats assigned to accounts that
// are disabled. Both are reported as counts, and a count does not start a
// conversation with a client. A dollar figure does.
//
// THE PRICE TABLE SHIPS EMPTY, DELIBERATELY. This module will never invent a
// price. An MSP buying through CSP does not pay list, GCC High pricing differs
// from Commercial, and a fabricated number in front of a client is worse than
// no number at all - it is a number they will act on. So seats are always
// reported, dollars are reported only for SKUs the operator has priced, and
// every unpriced SKU is named so the gap is visible rather than silent.
//
// Pure apart from loadPrices and writeTemplate (the price file's read and its
// first-run template): no clock, no app state. Facts in,
// findings out, in the same shape as baseline.js.
'use strict';
const fs = require('fs');
const path = require('path');

const PRICES_FILE = 'prices.json';

// The shape written for an operator to fill in. Keys are SKU part numbers as
// Graph reports them (SPE_E3, SPE_E5, EMS, ...), values are the MONTHLY cost
// per seat in the currency named by `currency`. Cost, not list price: the
// number that matters is what this partner actually pays or bills.
const TEMPLATE = {
  _comment: [
    'Monthly cost per seat, keyed by the skuPartNumber Graph reports.',
    'Use YOUR cost or YOUR client bill rate, not Microsoft list price.',
    'GCC High pricing differs from Commercial. A SKU with no entry here is',
    'reported by seat count only and never converted to a dollar figure.',
  ],
  currency: 'USD',
  monthlyPerSeat: {},
  // Per-profile overrides for a tenant on special pricing. Keyed by profile id,
  // then by SKU part number. Falls back to monthlyPerSeat when absent.
  byProfile: {},
};

function pricesPath(repoDir) {
  return repoDir ? path.join(repoDir, PRICES_FILE) : null;
}

// Read the operator's price table. A missing file is the normal first-run
// state, not an error: the caller still gets seat counts.
function loadPrices(repoDir) {
  const file = pricesPath(repoDir);
  if (!file) return { prices: TEMPLATE, error: null, exists: false };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { prices: TEMPLATE, error: null, exists: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return {
      prices: {
        currency: typeof parsed.currency === 'string' ? parsed.currency : 'USD',
        monthlyPerSeat: isMap(parsed.monthlyPerSeat) ? parsed.monthlyPerSeat : {},
        byProfile: isMap(parsed.byProfile) ? parsed.byProfile : {},
      },
      error: null,
      exists: true,
    };
  } catch (err) {
    // A malformed price file must not take down the sweep, and must not be
    // silently treated as empty either: a typo that zeroes every price would
    // otherwise report a fleet with no waste.
    return { prices: TEMPLATE, error: `${PRICES_FILE} could not be parsed: ${err.message}`, exists: true };
  }
}

function writeTemplate(repoDir) {
  const file = pricesPath(repoDir);
  if (!file) return null;
  if (fs.existsSync(file)) return file;
  fs.writeFileSync(file, JSON.stringify(TEMPLATE, null, 2) + '\n');
  return file;
}

const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
const round2 = (n) => Math.round(n * 100) / 100;

// The price for one SKU on one profile: per-profile override first, then the
// fleet table. Returns null when unpriced, which is different from zero.
function priceFor(prices, profileId, part) {
  const byProfile = (prices && prices.byProfile) || {};
  const scoped = profileId && isMap(byProfile[profileId]) ? byProfile[profileId] : null;
  if (scoped && typeof scoped[part] === 'number' && isFinite(scoped[part])) return scoped[part];
  const fleet = (prices && prices.monthlyPerSeat) || {};
  if (typeof fleet[part] === 'number' && isFinite(fleet[part])) return fleet[part];
  return null;
}

// Waste for one tenant.
//
// `skus` is baseline.js's normalized shape: {skuId, part, enabled, consumed,
// status, plans}. `disabledUsers` is the raw Graph projection carrying
// assignedLicenses. Both may be null when the read was refused, and a null read
// yields null findings rather than a confident zero. disabledTruncated says the
// disabled-account read stopped at its page cap: the seats it found are real,
// and the rest of the tenant may hold more.
function evaluate({ skus, disabledUsers, disabledTruncated = false, profileId, prices } = {}) {
  const p = prices || TEMPLATE;
  const currency = p.currency || 'USD';

  const unassigned = [];
  const unpriced = new Set();
  let unassignedSeats = 0;
  let unassignedMonthly = 0;
  let unassignedPriced = true;

  if (Array.isArray(skus)) {
    for (const s of skus) {
      // A cancelled or zero-seat subscription is not money being spent.
      if (!s || s.enabled <= 0) continue;
      if (s.status && s.status !== 'enabled' && s.status !== 'warning') continue;
      const spare = s.enabled - s.consumed;
      if (spare <= 0) continue;
      const unit = priceFor(p, profileId, s.part);
      if (unit === null) { unpriced.add(s.part); unassignedPriced = false; }
      const monthly = unit === null ? null : round2(unit * spare);
      if (monthly !== null) unassignedMonthly += monthly;
      unassignedSeats += spare;
      unassigned.push({ part: s.part, enabled: s.enabled, consumed: s.consumed, spare, unit, monthly });
    }
    unassigned.sort((a, b) => (b.monthly || 0) - (a.monthly || 0) || b.spare - a.spare || a.part.localeCompare(b.part));
  }

  // Licences held by accounts that are switched off. baseline.js already refuses
  // to conclude anything when the projection is missing; the same rule applies
  // here, because counting zero would report a clean tenant off a question that
  // was never asked.
  let disabled = null;
  let disabledSeats = 0;
  let disabledMonthly = 0;
  let disabledPriced = true;
  if (Array.isArray(disabledUsers) && Array.isArray(skus)) {
    const projected = disabledUsers.some(
      (u) => isMap(u) && Object.prototype.hasOwnProperty.call(u, 'assignedLicenses')
    );
    if (!disabledUsers.length || projected) {
      const partById = new Map(skus.map((s) => [s.skuId, s.part]));
      const bySku = new Map();
      for (const u of disabledUsers) {
        const licences = Array.isArray(u && u.assignedLicenses) ? u.assignedLicenses : [];
        for (const l of licences) {
          const part = partById.get(String((l && l.skuId) || '').toLowerCase()) || '(unknown sku)';
          bySku.set(part, (bySku.get(part) || 0) + 1);
        }
      }
      disabled = [];
      for (const [part, count] of bySku) {
        const unit = priceFor(p, profileId, part);
        if (unit === null) { unpriced.add(part); disabledPriced = false; }
        const monthly = unit === null ? null : round2(unit * count);
        if (monthly !== null) disabledMonthly += monthly;
        disabledSeats += count;
        disabled.push({ part, count, unit, monthly });
      }
      disabled.sort((a, b) => (b.monthly || 0) - (a.monthly || 0) || b.count - a.count || a.part.localeCompare(b.part));
    }
  }

  const monthly = round2(unassignedMonthly + disabledMonthly);
  return {
    currency,
    unassigned: Array.isArray(skus) ? unassigned : null,
    disabled,
    seats: { unassigned: unassignedSeats, disabled: disabledSeats, total: unassignedSeats + disabledSeats },
    monthly,
    annual: round2(monthly * 12),
    // Partial means some waste was found on SKUs with no price, or the disabled
    // accounts were only read in part, so the dollar figure is a FLOOR, not the
    // answer. Reporting it as the answer is the one way this module could
    // mislead, so the flag travels with the number.
    partial: !(unassignedPriced && disabledPriced) || (disabled !== null && disabledTruncated === true),
    unpriced: [...unpriced].sort(),
  };
}

// Roll per-tenant results into the fleet view. Same discipline: dollars only
// where priced, and the unpriced SKU list is unioned so one edit fixes it
// everywhere.
function summarize(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.money);
  const unpriced = new Set();
  let monthly = 0;
  let seats = 0;
  let partial = false;
  const byProfile = [];
  for (const r of list) {
    const m = r.money;
    monthly += num(m.monthly);
    seats += num(m.seats && m.seats.total);
    if (m.partial) partial = true;
    for (const u of m.unpriced || []) unpriced.add(u);
    byProfile.push({
      profileId: r.profileId || null,
      profile: r.profile || '',
      monthly: num(m.monthly),
      seats: num(m.seats && m.seats.total),
      partial: !!m.partial,
    });
  }
  byProfile.sort((a, b) => b.monthly - a.monthly || b.seats - a.seats || String(a.profile).localeCompare(String(b.profile)));
  const currency = (list[0] && list[0].money && list[0].money.currency) || 'USD';
  return {
    currency,
    monthly: round2(monthly),
    annual: round2(monthly * 12),
    seats,
    partial,
    unpriced: [...unpriced].sort(),
    byProfile,
  };
}

module.exports = { PRICES_FILE, TEMPLATE, pricesPath, loadPrices, writeTemplate, priceFor, evaluate, summarize };
