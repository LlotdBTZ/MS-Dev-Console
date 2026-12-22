// The release gate for `npm run smoke:signed-in` (docs/DECISIONS.md, 2026-12-17
// smoke:signed-in gates every release).
//
// That test needs a signed-in TEST tenant and a Claude account, so it runs on
// the operator's machine, never in CI. What carries its result to a release is
// a GitHub commit status named CONTEXT on the commit it ran against: the test
// posts one when it finishes (success or failure), and scripts/release.js
// refuses to publish a commit whose newest CONTEXT status is not a success. A
// later failure on the same commit therefore blocks a release again until the
// test passes. The status says only how many checks passed: the test runs
// against a tenant, and nothing about it goes to GitHub.
'use strict';
const { execFileSync } = require('child_process');

const GH_REPO = 'LlotdBTZ/MS-Dev-Console';
const CONTEXT = 'smoke:signed-in';

// The newest status with CONTEXT, or null. GitHub lists a commit's statuses
// newest first, so the first match is the latest result.
function latest(statuses) {
  return (Array.isArray(statuses) ? statuses : []).find((s) => s && s.context === CONTEXT) || null;
}

// Whether the latest CONTEXT status is a success.
function passed(statuses) {
  const s = latest(statuses);
  return !!s && s.state === 'success';
}

// The sentence release.js prints when the gate is closed.
function refusal(statuses, sha) {
  const s = latest(statuses);
  const short = String(sha).slice(0, 7);
  const how = 'check that commit out with a clean tree and run npm run smoke:release (docs/SIGNED-IN-CHECKLIST.md)';
  if (!s) return CONTEXT + ' has not been run on ' + short + '. To release it, ' + how + '.';
  return 'the latest ' + CONTEXT + ' on ' + short + ' did not pass (' + (s.description || s.state) + '). Fix it, then ' + how + '.';
}

// The owner's gh token, as scripts/release.js and scripts/vendor.js get it:
// the operator has several gh accounts and the active one may not see the
// private repo. Null when there is none.
function ownerToken() {
  try {
    const t = execFileSync('gh', ['auth', 'token', '--user', GH_REPO.split('/')[0]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return /^[A-Za-z0-9_]{20,255}$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

// The statuses on one commit, newest first.
function readStatuses(sha, env) {
  return JSON.parse(execFileSync('gh', ['api', 'repos/' + GH_REPO + '/commits/' + sha + '/statuses?per_page=100'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }));
}

// Posts one CONTEXT status on sha: 'pending' when a run starts (so a run that
// is killed or hangs leaves the gate closed, not an earlier success standing),
// then 'success' or 'failure'. description is only a count of checks.
const STATES = Object.freeze(['pending', 'success', 'failure']);
function record(sha, state, description, env) {
  if (!STATES.includes(state)) throw new Error('not a status state: ' + state);
  execFileSync('gh', ['api', '-X', 'POST', 'repos/' + GH_REPO + '/statuses/' + sha,
    '-f', 'state=' + state, '-f', 'context=' + CONTEXT, '-f', 'description=' + description],
  { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

module.exports = { GH_REPO, CONTEXT, latest, passed, refusal, ownerToken, readStatuses, record };
