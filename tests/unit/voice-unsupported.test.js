// Voice input on an OS with no pinned engine files: the engine says so and
// starts nothing, and a leftover process record is dropped without touching
// tasklist (which only Windows has).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { VoiceEngine } = require('../../src/voice-engine');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-voice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const platform of ['darwin', 'linux']) {
  test(`${platform}: verify fails with a readable reason and ensureStarted starts nothing`, async (t) => {
    const dir = scratch(t);
    let spawned = 0;
    const engine = new VoiceEngine({ dir: path.join(dir, 'whisper'), platform, system: { spawn: () => { spawned++; throw new Error('must not spawn'); } } });
    const r = await engine.ensureStarted();
    assert.equal(r.ok, false);
    assert.match(r.error, /not available on this operating system/);
    assert.equal(engine.snapshot().state, 'failed');
    assert.equal(spawned, 0);
  });

  test(`${platform}: a leftover record is removed and tasklist is never run`, async (t) => {
    const dir = scratch(t);
    const stateFile = path.join(dir, 'voice-engine.json');
    fs.writeFileSync(stateFile, JSON.stringify({ pid: 4242 }));
    let ran = 0;
    const engine = new VoiceEngine({ dir, stateFile, platform, system: { execFile: () => { ran++; }, killPid: () => { ran++; } } });
    const r = await engine.reapOrphan();
    assert.equal(r.reaped, false);
    assert.equal(ran, 0);
    assert.equal(fs.existsSync(stateFile), false);
  });
}
