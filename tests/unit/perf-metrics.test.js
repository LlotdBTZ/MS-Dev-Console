// The performance log's pure half (src/perf-metrics.js): labelling Electron
// processes, finding the processes the app spawned, and the lines written.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const perf = require('../../src/perf-metrics');

test('startup marks read as ms since launch, in order', () => {
  let t = 0;
  const marks = perf.createStartupMarks(() => t);
  t = 812.4; marks.mark('modules');
  t = 950.6; marks.mark('ready');
  assert.equal(marks.line(), 'perf startup: modules 812 ms, ready 951 ms');
});

test('electron rows use private bytes, label pages by pid, and sort biggest first', () => {
  const metrics = [
    { pid: 1, type: 'Browser', memory: { privateBytes: 102400, workingSetSize: 999999 }, cpu: { percentCPUUsage: 1.26 } },
    { pid: 2, type: 'GPU', memory: { workingSetSize: 51200 }, cpu: { percentCPUUsage: 0 } },
    { pid: 3, type: 'Tab', memory: { privateBytes: 204800 }, cpu: { percentCPUUsage: 3 } },
    { pid: 4, type: 'Utility', serviceName: 'network.mojom.NetworkService', memory: { privateBytes: 10240 } },
    { pid: 5, type: 'Tab', memory: { privateBytes: 20480 } },
  ];
  const labels = new Map([[3, ['tab: profile 1 / entra', 'tab: profile 1 / intune']]]);
  const rows = perf.electronRows(metrics, labels);
  assert.deepEqual(rows.map((r) => r.label), [
    'tab: profile 1 / entra, tab: profile 1 / intune', 'main process', 'GPU', 'tab', 'utility (network.mojom.NetworkService)',
  ]);
  assert.equal(rows[1].mb, 100, 'private bytes win over the working set');
  assert.equal(rows[2].mb, 50, 'the working set when private bytes are missing');
  assert.equal(rows[1].cpu, 1.3);
});

test('spawned processes: descendants only, Electron and pruned subtrees left out, grouped by name', () => {
  const MB = 1048576;
  const rows = [
    { ProcessId: 100, ParentProcessId: 1, Name: 'Flightdeck.exe', PrivatePageCount: 50 * MB }, // main
    { ProcessId: 101, ParentProcessId: 100, Name: 'Flightdeck.exe', PrivatePageCount: 80 * MB }, // a renderer
    { ProcessId: 102, ParentProcessId: 100, Name: 'claude.exe', PrivatePageCount: 120 * MB },
    { ProcessId: 103, ParentProcessId: 100, Name: 'Claude.exe', PrivatePageCount: 100 * MB },
    { ProcessId: 104, ParentProcessId: 102, Name: 'pwsh.exe', PrivatePageCount: 60 * MB }, // grandchild
    { ProcessId: 105, ParentProcessId: 100, Name: 'powershell.exe', PrivatePageCount: 40 * MB }, // the listing itself
    { ProcessId: 106, ParentProcessId: 105, Name: 'conhost.exe', PrivatePageCount: 5 * MB },
    { ProcessId: 200, ParentProcessId: 1, Name: 'explorer.exe', PrivatePageCount: 90 * MB }, // not ours
  ];
  const got = perf.childRows(rows, 100, new Set([100, 101]), new Set([105]));
  assert.deepEqual(got, [
    { label: 'claude.exe', count: 2, mb: 220 },
    { label: 'pwsh.exe', count: 1, mb: 60 },
  ]);
});

test('a pid loop in the listing does not hang the walk', () => {
  const rows = [
    { ProcessId: 2, ParentProcessId: 1, Name: 'a.exe', PrivatePageCount: 0 },
    { ProcessId: 1, ParentProcessId: 2, Name: 'b.exe', PrivatePageCount: 0 },
  ];
  assert.deepEqual(perf.childRows(rows, 1, new Set()).map((r) => r.label), ['a.exe']);
});

test('snapshot lines total both halves, and say when the spawned list is missing', () => {
  const e = [{ label: 'main process', mb: 100, cpu: 1 }, { label: 'GPU', mb: 50, cpu: 0 }];
  const lines = perf.snapshotLines(e, [{ label: 'claude.exe', count: 2, mb: 220 }], '3 portal tabs live');
  assert.equal(lines[0], 'perf snapshot: 370 MB total (app 150 MB in 2 processes, spawned 220 MB); 3 portal tabs live');
  assert.match(lines[3], /220 MB {2}spawned {2}claude\.exe x2$/);
  const none = perf.snapshotLines(e, null);
  assert.match(none[0], /spawned processes not listed\)$/);
  assert.equal(none.length, 3);
});
