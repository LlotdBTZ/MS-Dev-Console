// Where the app's memory and CPU go, written to flightdeck-perf.log.
//
// WHY THIS EXISTS. "Can the app be lighter?" has two very different answers
// depending on where the weight is: the portal renderers (one Chromium process
// per open tab, reclaimed by src/viewreaper.js), the app's own window, or the
// agent processes the assistant spawns (Claude Code, Codex, PowerShell,
// terminals), which Electron's own metrics do not see at all. This module turns
// one sample of each into a few readable lines, so the decision is made from a
// measurement rather than a guess.
//
// WHAT IT NEVER WRITES. Profile names are tenant (client) names, and this log is
// meant to be pasted into a support request or a chat. Tabs are therefore named
// by the profile's position in the list and the portal's id ("profile 2 /
// entra"), never by profile name, tenant or URL.
//
// Everything here is pure so a node test can hold it without loading Electron;
// main.js gathers the inputs (app.getAppMetrics, the window and view map, the
// Win32_Process listing) and writes the lines.
'use strict';

/** Megabytes, rounded, from kilobytes (Electron's unit) or bytes (Windows'). */
const mbFromKb = (kb) => Math.round((Number(kb) || 0) / 1024);
const mbFromBytes = (b) => Math.round((Number(b) || 0) / 1048576);

/**
 * Startup timing marks. performance.now() in the main process counts from the
 * process start, so each mark is "ms since launch" without any setup.
 * line() gives one log line, e.g. "perf startup: modules 812 ms, ready 950 ms".
 */
function createStartupMarks(now) {
  const marks = [];
  return {
    mark(name) { marks.push([name, Math.round(now())]); },
    line() { return 'perf startup: ' + marks.map(([n, ms]) => `${n} ${ms} ms`).join(', '); },
  };
}

/**
 * One row per Electron process, labelled, biggest first.
 *
 * metrics is app.getAppMetrics(). labels maps an OS pid to the names of the
 * pages it renders (several tabs can share a renderer). Memory is private
 * bytes where Windows reports it - what the process alone commits, and what
 * runs the machine out of commit - falling back to the working set.
 */
function electronRows(metrics, labels) {
  return (metrics || []).map((m) => {
    const mem = m.memory || {};
    const names = labels.get(m.pid);
    let label;
    if (names && names.length) label = names.join(', ');
    else if (m.type === 'Browser') label = 'main process';
    else if (m.type === 'GPU') label = 'GPU';
    else if (m.type === 'Utility') label = 'utility' + (m.serviceName ? ' (' + m.serviceName + ')' : '');
    else label = String(m.type || 'process').toLowerCase();
    return {
      label,
      mb: mbFromKb(mem.privateBytes != null ? mem.privateBytes : mem.workingSetSize),
      cpu: Math.round(((m.cpu && m.cpu.percentCPUUsage) || 0) * 10) / 10,
    };
  }).sort((a, b) => b.mb - a.mb);
}

/**
 * The processes the app spawned that Electron does not count: every
 * descendant of rootPid in a Win32_Process listing, minus the Electron
 * processes already in electronRows. Grouped by executable, biggest first, so
 * three claude.exe agents read as one row with a count.
 *
 * rows: [{ ProcessId, ParentProcessId, Name, PrivatePageCount }] as
 * Get-CimInstance Win32_Process returns them (PrivatePageCount is bytes).
 * prunePids are left out together with everything under them: the
 * PowerShell that took the listing is the app's child too, and it and its
 * console host are the measurement, not the app.
 */
function childRows(rows, rootPid, electronPids, prunePids = new Set()) {
  const kids = new Map();
  for (const r of rows || []) {
    const list = kids.get(r.ParentProcessId) || [];
    list.push(r);
    kids.set(r.ParentProcessId, list);
  }
  const groups = new Map();
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const r of kids.get(queue.shift()) || []) {
      // A recycled pid can make the tree loop; each process is walked once.
      if (seen.has(r.ProcessId) || prunePids.has(r.ProcessId)) continue;
      seen.add(r.ProcessId);
      queue.push(r.ProcessId);
      if (electronPids.has(r.ProcessId)) continue;
      const name = String(r.Name || 'unknown').toLowerCase();
      const g = groups.get(name) || { label: name, count: 0, mb: 0 };
      g.count += 1;
      g.mb += mbFromBytes(r.PrivatePageCount);
      groups.set(name, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.mb - a.mb);
}

/**
 * The snapshot as log lines: a total, then each Electron process, then the
 * spawned processes. childList is null when the listing could not be taken,
 * which is said rather than shown as "no agents running".
 */
function snapshotLines(eRows, childList, extra) {
  const eTotal = eRows.reduce((s, r) => s + r.mb, 0);
  const cTotal = (childList || []).reduce((s, r) => s + r.mb, 0);
  const lines = [
    `perf snapshot: ${eTotal + cTotal} MB total (app ${eTotal} MB in ${eRows.length} processes, ` +
      (childList ? `spawned ${cTotal} MB` : 'spawned processes not listed') + ')' + (extra ? '; ' + extra : ''),
  ];
  // CPU is Electron's average since the previous sample (so 0 on the first).
  for (const r of eRows) lines.push(`  ${String(r.mb).padStart(5)} MB  ${String(r.cpu).padStart(5)}% cpu  ${r.label}`);
  for (const r of childList || []) lines.push(`  ${String(r.mb).padStart(5)} MB  spawned  ${r.label}${r.count > 1 ? ' x' + r.count : ''}`);
  return lines;
}

module.exports = { createStartupMarks, electronRows, childRows, snapshotLines, mbFromKb, mbFromBytes };
