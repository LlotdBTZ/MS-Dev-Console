// Signed-in smoke test: drives a Flightdeck that is ALREADY RUNNING, signed in
// to a TEST tenant and a Claude account, over its DevTools port. Run with
// `npm run smoke:signed-in` after starting the app with a debug port, e.g.
//   electron . --remote-debugging-port=9223
// (see DEVELOPMENT.md). It does not launch, restart or sign in to anything.
//
// It runs real agent turns against the profile on screen, so it refuses to
// start unless:
//   - SMOKE_TEST_TENANT=1 is set: the operator's statement that the profile on
//     screen is a test tenant, not a client's (the read below reaches Graph);
//   - the profile on screen is a tenant profile and the assistant is in
//     Approve mode (never Auto-run, where a change would not stop for a card).
//
// What it checks, in this order:
//   1. a turn with no tools completes, with the exact reply asked for;
//   2. a read-only graph_read runs with no approval card, and returns a count
//      (only the count is printed);
//   3. request_approval raises a card, pressing No records Rejected, and the
//      run ends with nothing pending: no change is made;
//   4. the popped-out assistant shows the conversation, a message sent from it
//      is answered, and the main window shows that turn after popping in;
//   5. the bundled claude.exe is still in place (Claude Code's updater must
//      not have renamed it), and neither window logged an error.
//
// Alongside, and never failing the run: after each turn it notes whether a
// suggested next message showed in the composer (src/prompt-suggestion.js)
// and how long the run went on after its reply was on screen. The SDK sends
// the suggestion after the turn's result, so that tail is what it costs.
// Only presence and length are printed: the suggestion is written from the
// conversation and can name things in the tenant.
//
// Every turn it sends is added to the profile's conversation history.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sleep, targets, findPage, attach, checker, isMain, isPopout } = require('./cdp');

const PORT = Number(process.env.SMOKE_PORT) || 9223;
const REPO = path.resolve(__dirname, '..', '..');
const SHOTS = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-signed-in-'));
const { check, failed, summary } = checker();

// The bundled Claude Code binary the Agent SDK runs.
function bundledClaude() {
  const dir = path.join(REPO, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`);
  return path.join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
}

// Send one message through the composer, as the operator would, and wait for
// the run to finish. Returns the text of the conversation after `marker` (the
// tail of what was sent), so the reply can be read without the prompt in it.
async function turn(page, text, marker, { timeoutMs = 120000, onWait } = {}) {
  await page.evaluate(`(() => {
    const i = document.getElementById('asst-input');
    i.value = ${JSON.stringify(text)};
    i.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('asst-send').click();
  })()`);
  // Finished means: the run was seen going (Stop showing, or the thinking
  // indicator up) and is now neither, with a reply after the prompt. Waiting
  // for "started" matters: right after Send the page can show the thinking
  // word ("Mulling") before Stop appears, and reading the log then returned
  // the previous turn's reply as this one's.
  const end = Date.now() + timeoutMs;
  let started = false;
  // When the reply was first on screen while the run was still going. Polled,
  // so the tail measured from it is accurate to about one poll (1.5 s).
  let repliedAt = 0;
  while (Date.now() < end) {
    await sleep(1500);
    if (onWait) await onWait();
    const r = await page.evaluate(`(() => {
      const c = document.querySelector('#asst-log .asst-convo');
      const t = ((c && c.innerText) || '').replace(/\\s+/g, ' ');
      const at = t.lastIndexOf(${JSON.stringify(marker)});
      const stop = document.getElementById('asst-stop');
      const going = !!(stop && stop.getBoundingClientRect().width) || !!document.querySelector('#asst-log .think');
      const tail = at >= 0 ? t.slice(at + ${marker.length}).trim() : '';
      return { going, sent: at >= 0, replied: /ASSISTANT/i.test(tail), tail };
    })()`);
    if (r.going) started = true;
    if (started && r.sent && r.going && r.replied && !repliedAt) repliedAt = Date.now();
    if (started && r.sent && !r.going && r.replied) {
      turn.tailMs = repliedAt ? Date.now() - repliedAt : 0;
      return r.tail;
    }
  }
  return null;
}

// Prints whether the composer is showing a suggested next message after the
// turn just finished, and how long the run kept going after its reply showed.
// Information only: the SDK skips the first turn of a conversation and any
// account near its limit, so an absent suggestion is not a failure.
async function noteSuggestion(page, label) {
  const s = await page.evaluate(`(() => {
    const i = document.getElementById('asst-input');
    const c = typeof getConvo === 'function' ? getConvo(activePid, activeEngine) : null;
    return { shown: i.classList.contains('suggested'), length: c && c.suggestion ? c.suggestion.length : 0 };
  })()`);
  const tail = turn.tailMs ? (turn.tailMs / 1000).toFixed(1) + ' s' : 'not measured';
  console.log(`INFO suggestion after ${label}: ${s.shown ? 'shown, ' + s.length + ' chars' : 'none'}; run went on ${tail} after the reply showed`);
}

const cardsNow = (page) => page.evaluate("document.querySelectorAll('#asst-log .approval').length");

(async () => {
  if (process.env.SMOKE_TEST_TENANT !== '1') {
    console.error('Refusing to run: set SMOKE_TEST_TENANT=1 to confirm the profile on screen is a TEST tenant. This test reads from it with Graph.');
    process.exit(2);
  }
  if (!(await targets(PORT))) {
    console.error(`No running Flightdeck on DevTools port ${PORT}. Start it with --remote-debugging-port=${PORT} (DEVELOPMENT.md), or set SMOKE_PORT.`);
    process.exit(2);
  }
  const mainTarget = await findPage(PORT, isMain, 5000);
  if (!mainTarget) { console.error('The main window was not found on that port.'); process.exit(2); }
  const main = await attach(mainTarget, 'main', SHOTS);
  let pop = null;
  try {
    await main.ready();
    const s = await main.evaluate('window.cockpit.getState()');
    const settings = s.assistantSettings || {};
    if (!s.profile || s.profile.kind) throw new Error('the profile on screen is not a tenant profile; open the test tenant first');
    if (settings.mode !== 'approve') throw new Error(`the assistant is in ${settings.mode || 'an unknown'} mode; switch it to Approve first`);
    if (settings.engine !== 'claude') throw new Error(`the engine is ${settings.engine || 'not chosen'}; this test drives Claude`);
    if (s.assistantPoppedOut) throw new Error('the assistant is popped out; pop it back in first');
    check('bundled claude.exe present before', fs.existsSync(bundledClaude()));

    // 1. No tools.
    const r1 = await turn(main, 'Automated Flightdeck smoke test. Do not use any tools. Reply with the token SMOKE then OK joined by a hyphen, and nothing else.', 'and nothing else.');
    check('a turn with no tools completes with the reply asked for', r1 !== null && /SMOKE-OK/.test(r1), r1 === null ? 'timed out' : r1.slice(0, 80));
    if (r1 !== null) await noteSuggestion(main, 'turn 1');

    // 2. A read, with no card in Approve mode.
    const cards0 = await cardsNow(main);
    const r2 = await turn(main, "Automated Flightdeck smoke test, read only. Use graph_read once on /organization to get this tenant's verifiedDomains count. Reply with only: DOMAINS=<number>. No other tools.", 'No other tools.');
    const domains = r2 && (r2.match(/DOMAINS=(\d+)/) || [])[1];
    check('a read-only graph_read answers', !!domains, r2 === null ? 'timed out' : 'count ' + (domains || 'missing: ' + r2.slice(0, 80)));
    check('the read raised no approval card in Approve mode', (await cardsNow(main)) === cards0);
    if (r2 !== null) await noteSuggestion(main, 'turn 2');

    // 3. An approval card, declined.
    const cards1 = await cardsNow(main);
    let declined = false;
    const pressNo = async () => {
      if (declined) return;
      declined = await main.evaluate(`(() => {
        const live = [...document.querySelectorAll('#asst-log .approval')].slice(${cards1}).find((c) => !c.querySelector('.ap-verdict'));
        const no = live && [...live.querySelectorAll('.ap-actions button')].find((b) => b.textContent === 'No');
        if (!no) return false;
        no.click();
        return true;
      })()`);
    };
    const r3 = await turn(main, 'Automated Flightdeck smoke test of the approval card. Call request_approval exactly once, asking me to approve a no-op test action named FD-SMOKE-CARD. Make no other change and call no other tool. If I decline, reply only: DECLINED.', 'reply only: DECLINED.', { onWait: pressNo });
    const verdict = await main.evaluate(`(() => { const c = [...document.querySelectorAll('#asst-log .approval')].slice(${cards1}).pop(); const v = c && c.querySelector('.ap-verdict'); return v ? v.className : ''; })()`);
    check('request_approval raised a card', declined);
    check('pressing No recorded the card as rejected', /rejected/.test(verdict), verdict || 'no verdict');
    check('the agent stopped after the decline', r3 !== null && /DECLINED/.test(r3), r3 === null ? 'timed out' : r3.slice(0, 80));
    if (r3 !== null) await noteSuggestion(main, 'turn 3');
    check('nothing is left waiting for approval', ((await main.evaluate('window.cockpit.getState()')).assistantPendingApprovals || []).length === 0);

    // 4. The popout.
    await main.evaluate('window.cockpit.assistantPopout()');
    const popTarget = await findPage(PORT, isPopout, 15000);
    check('the assistant pops out', !!popTarget);
    if (popTarget) {
      pop = await attach(popTarget, 'popout', SHOTS);
      await pop.ready();
      await sleep(2500);
      check('the popout shows the conversation so far', await pop.evaluate("(document.querySelector('#asst-log .asst-convo') || {}).innerText.includes('FD-SMOKE-CARD')"));
      const r4 = await turn(pop, 'Automated Flightdeck smoke test from the popped-out window. No tools. Reply only: POPOUT-OK', 'Reply only: POPOUT-OK');
      check('a message sent from the popout is answered', r4 !== null && /POPOUT-OK/.test(r4), r4 === null ? 'timed out' : r4.slice(0, 80));
      if (r4 !== null) await noteSuggestion(pop, 'turn 4 (popout)');
      await main.evaluate('window.cockpit.assistantPopin()');
      await sleep(3000);
      check('after popping in, the main window shows the popout turn', await main.evaluate("(document.querySelector('#asst-log .asst-convo') || {}).innerText.includes('POPOUT-OK')"));
    }

    // 5. Afterwards.
    check('bundled claude.exe still present after', fs.existsSync(bundledClaude()));
  } catch (err) {
    check('signed-in smoke run completed', false, err.message);
  } finally {
    await sleep(500);
    for (const page of [main, pop]) if (page) check(`${page.label}: no console errors or exceptions`, page.errors.length === 0, page.errors.slice(0, 5).join(' | '));
    for (const page of [main, pop]) if (page) page.close();
    console.log('\n' + summary());
    fs.rmSync(SHOTS, { recursive: true, force: true });
    process.exit(failed() ? 1 : 0);
  }
})();
