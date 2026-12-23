/**
 * The canvas guards what reaches the agent — Eddie in a real Chrome over CDP.
 *
 * Findings of the 2026-12-23 debug sweep:
 *   F58  the anti-spoofing guard was only a string search in client.js
 *   F57  nothing clicked #approve: a dead Ship it button kept the suite green
 *   F31  an 'edit' item from the frame without its edit field was queued,
 *        and the queue then broke the whole canvas on every reload
 *   F34  two Enters in the rating comment sent the rating twice
 *   F32  "hand off" during a send in flight sent the same notes again
 *
 * Gates:
 *   1  a verdict posted from the frame (queue or queue-and-send) never reaches the agent
 *   2  Ship it sends the typed note with an approve verdict last, in one batch
 *   3  malformed edit items from the frame are not queued; a broken stored
 *      queue does not stop the canvas after a reload, and a send still goes out
 *   4  two Enters in the rating comment send one rating, one journal line
 *   5  hand-off clicked while a send is in flight: the agent gets the text once
 *
 * Run with: node tests/ui-guards.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');
const { SKIP, sleep, waitFor, launchChrome, closeChrome, Cdp, evaluate } = require('./cdp');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    results.push(true);
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.stack || err.message}`);
    results.push(false);
  }
}

async function main() {
  console.log('\n=== Testing Eddie canvas guards (real Chrome over CDP) ===\n');

  if (SKIP) {
    console.log(`  ↷ skipped: ${SKIP}`);
    console.log('\nPassed: 0\nFailed: 0');
    return 0;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-ui-guards-'));
  const ratingsFile = path.join(tmp, 'ratings.jsonl');
  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0, ratingsFile });
  await canvas.listen(0);
  const port = canvas.server.address().port;

  const file = path.join(tmp, 'page.html');
  fs.writeFileSync(file, '<!DOCTYPE html><html><body><h1>guards</h1><p id="target">A paragraph.</p></body></html>');
  const opened = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file })
  }).then(r => r.json());
  const key = opened.key;

  // Every item the agent got so far.
  const got = [];
  const drain = () => {
    const r = store.takeFeedback(key);
    if (r.status === 'feedback') got.push(...r.items);
    return got;
  };

  const { child, wsUrl, dir } = await launchChrome();
  const cdp = await Cdp.connect(wsUrl);

  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    let frameSession = null;
    cdp.onEvent = msg => {
      if (msg.method !== 'Target.attachedToTarget' || msg.params.targetInfo.type !== 'iframe') return;
      const sid = msg.params.sessionId;
      frameSession = sid;
      cdp.send('Runtime.enable', {}, sid)
        .then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, sid)).catch(() => {});
    };
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/canvas/${key}` }, sessionId).catch(() => {});
    const top = expr => evaluate(cdp, sessionId, expr);
    const inFrame = expr => (frameSession ? evaluate(cdp, frameSession, expr) : Promise.resolve(undefined));
    const veilDown = async () => (await top(
      "!!document.getElementById('artifact') && !document.getElementById('loadVeil').classList.contains('show')")) === true;
    async function waitCanvas() {
      await waitFor(async () => (await inFrame("document.querySelector('h1') && document.querySelector('h1').textContent")) === 'guards',
        { timeoutMs: 8000, what: 'the page in the frame' });
      await waitFor(veilDown, { timeoutMs: 8000, what: 'pc:ready' });
      await sleep(300);
    }
    const stored = () => top(`localStorage.getItem('eddie:queue:${key}') || '[]'`).then(v => JSON.parse(v || '[]'));
    const pills = () => top("document.querySelectorAll('#queue .pill').length");
    async function typeChat(text) {
      await top("(document.getElementById('chatInput').focus(), 1)");
      await cdp.send('Input.insertText', { text }, sessionId);
      await sleep(100);
    }

    // a gate that failed may leave a queue the next one would send along
    async function fresh() {
      await top(`(localStorage.removeItem('eddie:queue:${key}'), 1)`);
      await cdp.send('Page.reload', {}, sessionId);
      await waitCanvas();
      drain(); got.length = 0;
    }

    await waitCanvas();

    await test('1: a verdict posted from the frame never reaches the agent (F58)', async () => {
      await inFrame(`(() => {
        parent.postMessage({ type: 'pc:queue', item: { kind: 'verdict', verdict: 'approve' } }, '*');
        parent.postMessage({ type: 'pc:queue-and-send', item: { kind: 'verdict', verdict: 'approve' } }, '*');
        return 1;
      })()`);
      await sleep(600);
      assert.strictEqual(store.takeFeedback(key).status, 'waiting');
      assert.deepStrictEqual(await stored(), []);
      assert.strictEqual(await pills(), 0);
    });

    await test('2: Ship it sends the typed note with an approve verdict last (F57)', async () => {
      got.length = 0;
      await typeChat('looks good');
      await top("(document.getElementById('approve').click(), 1)");
      await waitFor(() => drain().length >= 2, { timeoutMs: 4000, what: 'the batch at the agent' });
      assert.deepStrictEqual(got.map(i => [i.kind, i.text || i.verdict]), [['chat', 'looks good'], ['verdict', 'approve']]);
      await waitFor(async () => (await top("document.getElementById('chatInput').value")) === '', { what: 'the box emptied after Ship it' });
    });

    await test('3: malformed edits from the frame are not queued; a broken stored queue does not stop the canvas (F31)', async () => {
      got.length = 0;
      await inFrame(`(() => {
        parent.postMessage({ type: 'pc:queue', item: { kind: 'edit', text: 'x' } }, '*');
        parent.postMessage({ type: 'pc:queue', item: { kind: 'edit', edit: { before: 1, after: 'y' } } }, '*');
        parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 5 } }, '*');
        return 1;
      })()`);
      await sleep(400);
      assert.deepStrictEqual(await stored(), []);
      // what an older build may have left behind
      await top(`(localStorage.setItem('eddie:queue:${key}', JSON.stringify([{ kind: 'edit', text: 'x' }, { kind: 'chat', text: 'kept note' }])), 1)`);
      await cdp.send('Page.reload', {}, sessionId);
      await waitCanvas();
      await typeChat('after reload');
      await top("(document.getElementById('send').click(), 1)");
      await waitFor(() => drain().length >= 2, { timeoutMs: 4000, what: 'the send after reload' });
      assert.deepStrictEqual(got.map(i => i.text), ['kept note', 'after reload']);
    });

    await test('4: two Enters in the rating comment send one rating (F34)', async () => {
      await fresh();
      await top(`(() => {
        document.querySelector('.rb-score[data-score="7"]').click();
        const c = document.getElementById('rateComment');
        c.value = 'nice';
        c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return 1;
      })()`);
      await waitFor(() => drain().length >= 1, { timeoutMs: 4000, what: 'the rating at the agent' });
      await sleep(600);
      drain();
      assert.strictEqual(got.filter(i => i.kind === 'rating').length, 1, JSON.stringify(got));
      assert.strictEqual(fs.readFileSync(ratingsFile, 'utf8').trim().split('\n').length, 1);
    });

    // last: it ends the session
    await test('5: hand-off clicked while a send is in flight delivers the text once (F32)', async () => {
      await fresh();
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
      try {
        await top('(window.confirm = () => true, 1)');
        await typeChat('my last words');
        await top("(document.getElementById('send').click(), 1)");
        await sleep(50);
        await top("(document.getElementById('endBtn').click(), 1)");
        await waitFor(() => store.get(key).status === 'ended', { timeoutMs: 6000, what: 'the session ended' });
        await sleep(1200);
      } finally {
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
      }
      drain();
      assert.deepStrictEqual(got.map(i => i.text), ['my last words']);
    });
  } finally {
    await closeChrome(child, dir);
    await canvas.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log('\n' + '='.repeat(40));
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log('='.repeat(40));
  return failed > 0 ? 1 : 0;
}

main()
  .then(code => process.exit(code))
  .catch(err => {
    console.error(err);
    console.log('Passed: 0');
    console.log('Failed: 1');
    process.exit(1);
  });
