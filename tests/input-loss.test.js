/**
 * Nothing the reviewer typed goes missing — Eddie in a real Chrome over CDP.
 *
 * Findings of the 2026-12-23 debug sweep, each a silent loss of input:
 *   F28  send() wiped the whole queue, the chat box and the pictures after the
 *        POST, so whatever arrived while it was in flight was gone; a second
 *        pc:queue-and-send during a send was queued and then wiped unsent
 *   F29/F35  an agent write recreated the iframe while a note card was open
 *        with text in it: card and text gone
 *   F30  any frame reload reset the picked score and the rating comment
 *   F33  the chat box text did not survive a tab reload
 *
 * Gates:
 *   1  two pc:queue-and-send back to back: the agent gets both
 *   2  text typed and a note queued while a send is in flight stay put
 *   3  a 400 "rejected" answer keeps the queue and the chat box, says why
 *   4  a 200 that accepted fewer items than sent keeps them, says so
 *   5  an open note card with text holds the reload; closing it lets it in
 *   6  a rebuild with the same subject keeps the score and the comment
 *   7  the chat box text is back after a tab reload; gone after a send
 *   8  "hand off" answered 400: queue and box kept, error shown, page open
 *   9  a note whose only picture failed to upload is not queued empty
 *  10  a rejected page command (silent, no pill to remove) leaves the queue;
 *      a rejected visible note stays and is named in the error
 *
 * Run with: node tests/input-loss.test.js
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

function page(build, subject) {
  const attr = subject ? ` data-eddie-subject="${subject}"` : '';
  return `<!DOCTYPE html><html${attr}><body><h1>build ${build}</h1><p id="target">A paragraph to note on.</p></body></html>`;
}

async function main() {
  console.log('\n=== Testing Eddie input-loss fixes (real Chrome over CDP) ===\n');

  if (SKIP) {
    console.log(`  ↷ skipped: ${SKIP}`);
    console.log('\nPassed: 0\nFailed: 0');
    return 0;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-input-loss-'));
  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
  await canvas.listen(0);
  const port = canvas.server.address().port;

  const file = path.join(tmp, 'page.html');
  let build = 1;
  fs.writeFileSync(file, page(build));
  const opened = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file })
  }).then(r => r.json());
  const key = opened.key;
  const rebuild = subject => fs.writeFileSync(file, page(++build, subject));

  // Everything the agent got so far, as "kind:text".
  const got = [];
  const drain = () => {
    const r = store.takeFeedback(key);
    if (r.status === 'feedback') r.items.forEach(i => got.push(`${i.kind}:${i.text || ''}`));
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
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);

    let frameSession = null;
    let onPaused = null; // Fetch.requestPaused handler while a gate fakes the server
    cdp.onEvent = msg => {
      if (msg.method === 'Fetch.requestPaused' && onPaused) return onPaused(msg.params);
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
    async function waitBuild(n) {
      await waitFor(async () => (await inFrame("document.querySelector('h1') && document.querySelector('h1').textContent")) === `build ${n}`,
        { timeoutMs: 8000, what: `build ${n} in the frame` });
      await waitFor(veilDown, { timeoutMs: 8000, what: `pc:ready for build ${n}` });
      await sleep(300);
    }
    const visible = () => top(`(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      return document.visibilityState;
    })()`);
    const chatValue = () => top("document.getElementById('chatInput').value");
    const queueTexts = () => top("JSON.stringify(JSON.parse(sessionStorage.getItem('eddie:queue:' + location.pathname.split('/').pop()) || '[]').map(i => i.text))")
      .then(v => JSON.parse(v || 'null'));
    const statusText = () => top("document.getElementById('sendStatus').textContent");
    async function typeChat(text) {
      await top("(document.getElementById('chatInput').focus(), 1)");
      await cdp.send('Input.insertText', { text }, sessionId);
      await sleep(100);
    }
    // Start each gate with an empty queue and box: whatever an earlier gate
    // left goes out for real and is thrown away here.
    async function clearAll() {
      if ((await queueTexts()).length || await chatValue()) {
        await top("(document.getElementById('send').click(), 1)");
        await waitFor(async () => !(await queueTexts()).length && !(await chatValue()), { timeoutMs: 4000, what: 'a clean slate' });
        await sleep(200);
      }
      drain(); got.length = 0;
    }
    // Answer every POST /feedback with `status` + `body` instead of the server.
    async function fakeFeedback(status, body, urlPattern = '*/feedback') {
      onPaused = p => cdp.send('Fetch.fulfillRequest', {
        requestId: p.requestId, responseCode: status,
        responseHeaders: [{ name: 'content-type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify(body)).toString('base64')
      }, sessionId).catch(() => {});
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern }] }, sessionId);
    }
    async function realFeedback() { await cdp.send('Fetch.disable', {}, sessionId); onPaused = null; }

    await waitBuild(1);
    assert.strictEqual(await visible(), 'visible');
    await sleep(300);

    await test('1: two pc:queue-and-send back to back both reach the agent', async () => {
      await clearAll();
      await inFrame(`(() => {
        parent.postMessage({ type: 'pc:queue-and-send', item: { kind: 'chat', text: 'pult:answer A' } }, '*');
        parent.postMessage({ type: 'pc:queue-and-send', item: { kind: 'chat', text: 'pult:answer B' } }, '*');
        return 1;
      })()`);
      await waitFor(() => drain().length >= 2, { timeoutMs: 4000, what: 'both answers at the agent' }).catch(() => {});
      await sleep(300);
      assert.deepStrictEqual(drain().slice().sort(), ['chat:pult:answer A', 'chat:pult:answer B']);
      assert.deepStrictEqual(await queueTexts(), [], 'queue not empty after both went out');
    });

    await test('2: text typed and a note queued during a slow send stay in the box and the queue', async () => {
      await clearAll();
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
      try {
        await typeChat('first');
        await top("(document.getElementById('send').click(), 1)");
        await sleep(100);
        await top("(document.getElementById('chatInput').value = 'second, typed during the flight', 1)");
        await inFrame("(parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 'note made during send', anchor: { selector: '#target' } } }, '*'), 1)");
        await waitFor(async () => drain().length >= 1, { timeoutMs: 4000, what: 'the first message at the agent' });
        await waitFor(async () => !(await top("document.getElementById('send').disabled")), { timeoutMs: 4000, what: 'send settled' });
      } finally {
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
      }
      assert.deepStrictEqual(got, ['chat:first']);
      assert.strictEqual(await chatValue(), 'second, typed during the flight');
      assert.deepStrictEqual(await queueTexts(), ['note made during send']);
    });

    await test('3: a 400 "rejected" keeps the queue and the chat box and shows an error', async () => {
      await clearAll();
      await inFrame("(parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 'kept note', anchor: { selector: '#target' } } }, '*'), 1)");
      await typeChat('kept text');
      await fakeFeedback(400, { error: 'rejected', rejected: [{ index: 0, reason: 'text too long' }] });
      try {
        await top("(document.getElementById('send').click(), 1)");
        await sleep(500);
      } finally { await realFeedback(); }
      assert.deepStrictEqual(await queueTexts(), ['kept note']);
      assert.strictEqual(await chatValue(), 'kept text');
      const st = await statusText();
      assert.ok(/text too long/.test(st), `status: ${st}`);
    });

    await test('4: a 200 that accepted fewer items than sent keeps them and shows an error', async () => {
      await clearAll();
      await inFrame("(parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 'note 1', anchor: { selector: '#target' } } }, '*'), 1)");
      await typeChat('text 2');
      await fakeFeedback(200, { status: 'queued', accepted: 1, pending: 1 });
      try {
        await top("(document.getElementById('send').click(), 1)");
        await sleep(500);
      } finally { await realFeedback(); }
      assert.deepStrictEqual(await queueTexts(), ['note 1']);
      assert.strictEqual(await chatValue(), 'text 2');
      const st = await statusText();
      assert.ok(/1\/2|1 of 2|1 из 2/.test(st), `status: ${st}`);
    });

    await test('5: an open note card with text holds the reload; closing it lets the new build in', async () => {
      await clearAll();
      const cardRoot = "document.querySelector('[data-eddie=ui]').shadowRoot";
      await waitFor(async () => {
        await inFrame("document.getElementById('target').click(), 1");
        await sleep(150);
        return (await inFrame(`getComputedStyle(${cardRoot}.querySelector('.card')).display`)) === 'block';
      }, { timeoutMs: 6000, intervalMs: 200, what: 'the note card' });
      await cdp.send('Input.insertText', { text: 'half-typed important note' }, sessionId);
      await sleep(150);
      const before = build;
      rebuild();
      await sleep(1500);
      assert.strictEqual(await inFrame("document.querySelector('h1').textContent"), `build ${before}`, 'frame reloaded under an open card');
      assert.strictEqual(await inFrame(`${cardRoot}.querySelector('.click-text').value`), 'half-typed important note');
      await inFrame(`(${cardRoot}.querySelector('.click-text').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 1)`);
      await waitBuild(build);
    });

    await test('6: a rebuild with the same subject keeps the picked score and the comment', async () => {
      rebuild('variant-A');
      await waitBuild(build);
      await waitFor(async () => /variant-A/.test(await top("document.getElementById('rateSubject').textContent")), { what: 'subject variant-A' });
      await top("(document.querySelector('.rb-score[data-score=\"8\"]').click(), document.getElementById('rateComment').value = 'colors too loud', 1)");
      rebuild('variant-A');
      await waitBuild(build);
      assert.strictEqual(await top("(document.querySelector('.rb-score.picked') || {}).textContent || 'no score'"), '8');
      assert.strictEqual(await top("document.getElementById('rateComment').value"), 'colors too loud');
      rebuild('variant-B'); // a different variant starts clean
      await waitBuild(build);
      await waitFor(async () => /variant-B/.test(await top("document.getElementById('rateSubject').textContent")), { what: 'subject variant-B' });
      assert.strictEqual(await top("document.querySelectorAll('.rb-score.picked').length"), 0);
      assert.strictEqual(await top("document.getElementById('rateComment').value"), '');
    });

    await test('8: a hand-off answered 400 keeps the queue and the box, shows why, the page stays open', async () => {
      await clearAll();
      await inFrame("(parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 'handoff note', anchor: { selector: '#target' } } }, '*'), 1)");
      await typeChat('handoff text');
      await top('(window.confirm = () => true, 1)');
      await fakeFeedback(400, { error: 'rejected', rejected: [{ index: 0, reason: 'invalid annotation item' }] });
      try {
        await top("(document.getElementById('endBtn').click(), 1)");
        await sleep(500);
      } finally { await realFeedback(); }
      assert.deepStrictEqual(await queueTexts(), ['handoff note']);
      assert.strictEqual(await chatValue(), 'handoff text');
      assert.strictEqual(await top("sessionStorage.getItem('eddie:composer:' + location.pathname.split('/').pop()) !== null"), true, 'composer draft dropped');
      const st = await statusText();
      assert.ok(/invalid annotation item/.test(st), `status: ${st}`);
      assert.strictEqual(await top("document.getElementById('send').disabled"), false, 'the page closed itself');
      assert.notStrictEqual(store.get(key).status, 'ended');
    });

    await test('9: a note whose only picture failed to upload is not queued empty, the failure is said', async () => {
      await clearAll();
      await fakeFeedback(500, { error: 'disk full' }, '*/image');
      try {
        await inFrame(`(parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: '', anchor: { selector: '#target' },
          images: ['data:image/png;base64,iVBORw0KGgo='] } }, '*'), 1)`);
        await sleep(600);
      } finally { await realFeedback(); }
      assert.deepStrictEqual(await queueTexts(), [], 'an empty note sits in the queue');
      const st = await statusText();
      assert.ok(/disk full/.test(st), `status: ${st}`);
    });

    await test('10: a rejected silent page command leaves the queue; a rejected visible note stays and is named', async () => {
      await clearAll();
      await inFrame(`(() => {
        parent.postMessage({ type: 'pc:queue', item: { kind: 'chat', text: 'page command', silent: true } }, '*');
        parent.postMessage({ type: 'pc:queue', item: { kind: 'annotation', text: 'visible note', anchor: { selector: '#target' } } }, '*');
        return 1;
      })()`);
      await sleep(200);
      await fakeFeedback(400, { error: 'rejected', rejected: [{ index: 0, reason: 'invalid chat item' }, { index: 1, reason: 'invalid annotation item' }] });
      try {
        await top("(document.getElementById('send').click(), 1)");
        await sleep(500);
      } finally { await realFeedback(); }
      assert.deepStrictEqual(await queueTexts(), ['visible note']);
      const st = await statusText();
      assert.ok(/visible note/.test(st) && /invalid annotation item/.test(st), `status: ${st}`);
    });

    await test('7: the chat box text is back after a tab reload, and gone after a send', async () => {
      await clearAll();
      await typeChat('long unsent message');
      await cdp.send('Page.reload', {}, sessionId);
      await waitBuild(build);
      assert.strictEqual(await chatValue(), 'long unsent message');
      await top("(document.getElementById('send').click(), 1)");
      await waitFor(() => drain().length >= 1, { timeoutMs: 4000, what: 'the message at the agent' });
      await sleep(200);
      await cdp.send('Page.reload', {}, sessionId);
      await waitBuild(build);
      assert.strictEqual(await chatValue(), '');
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
