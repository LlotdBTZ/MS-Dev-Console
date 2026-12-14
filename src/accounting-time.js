'use strict';

const fs = require('fs');
const { writeFileAtomicSync } = require('./atomic-write');
const path = require('path');
const crypto = require('crypto');

const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

function easternDay(instant) {
  const parts = eastern.formatToParts(new Date(instant));
  const value = (kind) => parts.find((p) => p.type === kind).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function splitEasternDays(start, end) {
  const out = [];
  let cursor = start;
  while (cursor < end) {
    const day = easternDay(cursor);
    if (easternDay(end - 1) === day) {
      out.push({ day, start: cursor, end });
      break;
    }
    let lo = cursor + 1;
    let hi = Math.min(end, cursor + 36 * 60 * 60 * 1000);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (easternDay(mid) === day) lo = mid + 1;
      else hi = mid;
    }
    out.push({ day, start: cursor, end: lo });
    cursor = lo;
  }
  return out;
}

// A run's active time, attributed to the ticket it is working. The time a run
// spends before it first touches a ticket - reading the tenant, the scheduler
// having checked the ticket out before the agent opens it - is work on that
// first ticket, so it is held and charged to it on the first touch. A run that
// never touches a ticket charges nothing. Time waiting on an approval card is
// never charged, before or after.
class RunClock {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.lastAt = now();
    this.current = null;
    this.pauses = 0;
    this.segments = [];
    this.unattributed = [];
  }

  _advance(at = this.now()) {
    if (this.pauses === 0 && at > this.lastAt) {
      if (this.current) this.segments.push({ ...this.current, start: this.lastAt, end: at });
      else this.unattributed.push({ start: this.lastAt, end: at });
    }
    this.lastAt = at;
  }

  touch(ticket, at = this.now()) {
    this._advance(at);
    if (!this.current && this.unattributed.length) {
      for (const span of this.unattributed) this.segments.push({ ...ticket, ...span });
      this.unattributed = [];
    }
    this.current = ticket;
  }

  pause(at = this.now()) {
    this._advance(at);
    this.pauses += 1;
  }

  resume(at = this.now()) {
    this._advance(at);
    this.pauses = Math.max(0, this.pauses - 1);
  }

  finish(at = this.now()) {
    this._advance(at);
    this.current = null;
    this.unattributed = [];
    return this.segments;
  }
}

class TimeLedger {
  constructor(file) {
    this.file = file;
    try { this.buckets = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { this.buckets = {}; }
    if (!this.buckets || typeof this.buckets !== 'object' || Array.isArray(this.buckets)) this.buckets = {};
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomicSync(this.file, JSON.stringify(this.buckets), { mode: 0o600 });
  }

  record(profileId, segments) {
    let changed = false;
    for (const segment of segments) {
      if (!segment || !segment.ticketRef || !segment.clientId || !segment.engagementId) continue;
      for (const piece of splitEasternDays(segment.start, segment.end)) {
        const meta = {
          profileId, clientId: segment.clientId, engagementId: segment.engagementId,
          ticketSystem: segment.ticketSystem, ticketRef: segment.ticketRef,
          billingClass: segment.billingClass || 'retainer', authority: segment.authority || null,
          workedOn: piece.day,
        };
        const key = [profileId, meta.clientId, meta.engagementId, meta.ticketSystem,
          meta.ticketRef, piece.day, meta.billingClass, meta.authority || ''].join('|');
        const bucket = this.buckets[key] || { ...meta, activeMs: 0, reportedMs: 0,
          reportedMinutes: 0, firstAt: piece.start, lastAt: piece.end, reportedAt: null, pending: null };
        bucket.activeMs += piece.end - piece.start;
        bucket.lastAt = Math.max(bucket.lastAt, piece.end);
        this.buckets[key] = bucket;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  next(profileId, exclude = new Set()) {
    for (const [key, bucket] of Object.entries(this.buckets)) {
      if (bucket.profileId !== profileId || exclude.has(key)) continue;
      if (bucket.pending) return { key, payload: bucket.pending.payload };
      const unapprovedProject = ['project', 'out_of_scope'].includes(bucket.billingClass) && !bucket.authority;
      const target = Math.floor((bucket.activeMs + 450000) / 900000) * 15;
      const minutes = target - bucket.reportedMinutes;
      const measuredSeconds = Math.floor((bucket.activeMs - bucket.reportedMs) / 1000);
      if (minutes < 15 || measuredSeconds <= 0) continue;
      const payload = {
        client_id: bucket.clientId, engagement_id: bucket.engagementId,
        ticket_system: bucket.ticketSystem, ticket_ref: bucket.ticketRef,
        worked_on: bucket.workedOn, minutes,
        billing_class: unapprovedProject ? 'non_billable' : bucket.billingClass,
        note: unapprovedProject
          ? `Measured ${bucket.billingClass} work without written billing authority on ${bucket.ticketSystem}:${bucket.ticketRef}; owner classification required`
          : `Measured agent work on ${bucket.ticketSystem}:${bucket.ticketRef}`,
        ...(!unapprovedProject && bucket.authority ? { authority: bucket.authority } : {}),
        measured_seconds: measuredSeconds,
        run_ref: `fd:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}:${target}`,
        started_at: new Date(bucket.reportedAt || bucket.firstAt).toISOString(),
        ended_at: new Date(bucket.lastAt).toISOString(),
      };
      bucket.pending = { payload, throughMs: bucket.activeMs, throughMinutes: target,
        throughAt: bucket.lastAt };
      this.save();
      return { key, payload };
    }
    return null;
  }

  posted(key, runRef) {
    const bucket = this.buckets[key];
    if (!bucket || !bucket.pending || bucket.pending.payload.run_ref !== runRef) return;
    bucket.reportedMs = bucket.pending.throughMs;
    bucket.reportedMinutes = bucket.pending.throughMinutes;
    bucket.reportedAt = bucket.pending.throughAt;
    bucket.pending = null;
    bucket.error = null;
    this.save();
  }

  failed(key, message) {
    if (!this.buckets[key]) return;
    this.buckets[key].error = String(message || 'Accounting did not accept the entry').slice(0, 300);
    this.save();
  }

  summary(profileId, ticketSystem, ticketRef) {
    const rows = Object.values(this.buckets).filter((b) => b.profileId === profileId &&
      b.ticketSystem === ticketSystem && b.ticketRef === ticketRef);
    return {
      unpostedMinutes: rows.reduce((sum, b) => sum +
        Math.max(0, Math.floor((b.activeMs + 450000) / 900000) * 15 - b.reportedMinutes), 0),
      unroundedSeconds: rows.reduce((sum, b) => sum + Math.floor((b.activeMs - b.reportedMs) / 1000), 0),
      errors: rows.map((b) => b.error).filter(Boolean),
    };
  }
}

module.exports = { easternDay, splitEasternDays, RunClock, TimeLedger };
