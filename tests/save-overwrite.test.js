/**
 * Live edit never writes over the agent, and never writes Eddie into the file.
 *
 * The bugs (debug sweep 2026-12-23):
 *   F9   after a /save the watcher went deaf for 1.2 s to ANY change of the
 *        file, so an agent rewrite in that window never reloaded the tab
 *   F37  /save wrote whatever it got: the reviewer's next keystroke put the
 *        old page back over the agent's new one
 *   F36/F56  the beacon and the storage stand-in had no data-eddie mark, so
 *        cleanHtml kept them: every save added another pair to the file, with
 *        the page's localStorage baked in
 *
 * Gates:
 *   1  an agent write right after a live-edit save still reloads the tab
 *   2  a save based on an older version is refused (409), the agent's file stays
 *   3  a save based on the current version passes and hands back the new
 *      version, so the next save is not a false conflict
 *   4  the page saving its own storage is not a conflict
 *   5  the injected beacon and storage stand-in are marked data-eddie
 *   6  (Chrome) a live edit writes the edit and nothing of Eddie's, twice over
 *   7  (Chrome) the agent rewrites the file while the edit is on its way:
 *      the agent's version stays on disk and the frame shows it
 *
 * Run with: node tests/save-overwrite.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer, injectSdk } = require('../lib/server');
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

// SSE reload counter for one session, over plain http.
function watchReloads(port, key) {
  const http = require('http');
  const state = { reloads: 0, close: () => {} };
  state.ready = new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: `/events/${key}`, agent: false }, res => {
      res.on('data', chunk => { state.reloads += (String(chunk).match(/^event: reload$/gm) || []).length; });
      resolve();
    });
    req.on('error', () => {});
    state.close = () => req.destroy();
  });
  return state;
}

async function main() {
  console.log('\n=== Testing live-edit save: no overwrite, no Eddie in the file ===\n');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-save-'));
  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
  await canvas.listen(0);
  const port = canvas.server.address().port;
  const api = (p, init) => fetch(`http://127.0.0.1:${port}${p}`, init);
  const post = (p, body) => api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const open = async file => (await (await post('/api/sessions', { file })).json()).key;
  const head = async key => (await api(`/artifact/${key}/`, { method: 'HEAD' })).headers.get('etag');

  const file = path.join(tmp, 'page.html');
  fs.writeFileSync(file, '<p>v1</p>');
  const key = await open(file);

  try {
    await test('1: an agent write 300 ms after a live-edit save still reloads the tab', async () => {
      const sse = watchReloads(port, key);
      await sse.ready;
      assert.strictEqual((await post(`/api/session/${key}/save`, { html: '<p>v1 + human fix</p>', base: await head(key) })).status, 200);
      await sleep(300);
      fs.writeFileSync(file, '<p>AGENT v2</p>');
      await waitFor(() => sse.reloads > 0, { timeoutMs: 1500, what: 'reload after the agent write' });
      sse.close();
    });

    await test('2: a save based on an older version gets 409 and the agent version stays', async () => {
      fs.writeFileSync(file, '<p>v1</p>');
      await sleep(50);
      const loaded = await head(key);
      await sleep(20);
      fs.writeFileSync(file, '<p>AGENT REWRITE v2</p>');
      const res = await post(`/api/session/${key}/save`, { html: '<p>v1 world</p>', base: loaded });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '<p>AGENT REWRITE v2</p>');
    });

    await test('3: a save on the current version passes, and the next one is not a false 409', async () => {
      const first = await post(`/api/session/${key}/save`, { html: '<p>edit one</p>', base: await head(key) });
      assert.strictEqual(first.status, 200);
      const { etag } = await first.json();
      assert.strictEqual(etag, await head(key), 'save must hand back the version it wrote');
      const second = await post(`/api/session/${key}/save`, { html: '<p>edit two</p>', base: etag });
      assert.strictEqual(second.status, 200);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '<p>edit two</p>');
    });

    await test('4: the page saving its own storage is not a conflict', async () => {
      const loaded = await head(key);
      assert.strictEqual((await post(`/api/session/${key}/storage`, { localStorage: { k: 'v' } })).status, 200);
      assert.strictEqual((await post(`/api/session/${key}/save`, { html: '<p>edit three</p>', base: loaded })).status, 200);
    });

    await test('5: the injected beacon and storage stand-in are marked data-eddie', async () => {
      const out = injectSdk('<!DOCTYPE html><html><body><p>x</p></body></html>', { localStorage: { a: 'b' } });
      const scripts = out.match(/<script\b[^>]*>/g);
      assert.strictEqual(scripts.length, 3, out);
      for (const tag of scripts) assert.ok(/data-eddie|src="\/sdk\.js"/.test(tag), `unmarked injected script: ${tag}`);
    });

    if (SKIP) {
      console.log(`  ↷ browser gates skipped: ${SKIP}`);
      return;
    }

    const edit = path.join(tmp, 'edit.html');
    const original = '<!DOCTYPE html><html><head><title>t</title></head><body><p id="t">hello</p></body></html>';
    fs.writeFileSync(edit, original);
    const editKey = await open(edit);
    await post(`/api/session/${editKey}/storage`, { localStorage: { token: 'x-secret' } });

    const { child, wsUrl, dir } = await launchChrome();
    const cdp = await Cdp.connect(wsUrl);
    try {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
      let frameSession = null;
      cdp.onEvent = msg => {
        if (msg.method !== 'Target.attachedToTarget' || msg.params.targetInfo.type !== 'iframe') return;
        const sid = msg.params.sessionId;
        frameSession = sid;
        cdp.send('Runtime.enable', {}, sid).then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, sid)).catch(() => {});
      };
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      const inFrame = expression => (frameSession ? evaluate(cdp, frameSession, expression) : Promise.resolve(undefined));
      const frameText = () => inFrame("document.getElementById('t') && document.getElementById('t').textContent");

      // Open the canvas, notes off (that is live-edit), caret at the end of the paragraph.
      async function openEditing(expectText) {
        frameSession = null;
        cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/canvas/${editKey}` }, sessionId).catch(() => {});
        await waitFor(async () => (await frameText()) === expectText, { timeoutMs: 8000, what: `frame shows "${expectText}"` });
        await waitFor(async () => (await evaluate(cdp, sessionId,
          "!document.getElementById('loadVeil').classList.contains('show')")) === true, { timeoutMs: 8000, what: 'pc:ready' });
        await evaluate(cdp, sessionId, `(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
          document.dispatchEvent(new Event('visibilitychange'));
          const b = document.getElementById('annotate');
          if (b.getAttribute('aria-pressed') === 'true') b.click();
        })()`);
        await sleep(600); // the frame's own HEAD (its version) lands
        await waitFor(async () => (await inFrame("document.getElementById('t').getAttribute('contenteditable')")) === 'true',
          { timeoutMs: 3000, what: 'paragraph editable' });
        await inFrame(`(() => { const p = document.getElementById('t'); p.focus();
          const r = document.createRange(); r.selectNodeContents(p); r.collapse(false);
          const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
      }

      await test('6: a live edit writes the edit and nothing of Eddie\'s, round after round', async () => {
        const scriptsBefore = (original.match(/<script/g) || []).length;
        let text = 'hello';
        for (let round = 1; round <= 2; round++) {
          await openEditing(text);
          await cdp.send('Input.insertText', { text: '!' }, sessionId);
          text += '!';
          await waitFor(() => fs.readFileSync(edit, 'utf8').includes(`>${text}<`), { timeoutMs: 4000, what: `round ${round} saved` });
          const saved = fs.readFileSync(edit, 'utf8');
          for (const junk of ['pc:alive', 'const ok=n=>', 'x-secret', '/sdk.js']) {
            assert.ok(!saved.includes(junk), `round ${round}: "${junk}" leaked into the file:\n${saved}`);
          }
          assert.strictEqual((saved.match(/<script/g) || []).length, scriptsBefore, `round ${round}: script count grew`);
        }
      });

      await test('7: the agent rewrites the file while the edit is on its way: agent wins, frame shows it', async () => {
        fs.writeFileSync(edit, '<!DOCTYPE html><html><body><p id="t">v1</p></body></html>');
        await openEditing('v1');
        await cdp.send('Input.insertText', { text: ' world' }, sessionId);
        await sleep(800); // the SDK posted pc:save at ~650 ms, the chrome flushes at ~1000 ms
        const agent = '<!DOCTYPE html><html><body><p id="t">AGENT REWRITE v2</p></body></html>';
        fs.writeFileSync(edit, agent);
        // Wait for the event, not a fixed time: on a loaded machine the reload lands late, not never.
        await waitFor(async () => (await frameText()) === 'AGENT REWRITE v2', { timeoutMs: 8000, what: 'the frame shows the agent version' });
        await sleep(500); // the stale save, if it was still queued, has had its turn
        assert.strictEqual(fs.readFileSync(edit, 'utf8'), agent, 'the stale edit was written over the agent');
      });
    } finally {
      await closeChrome(child, dir);
    }
  } finally {
    await canvas.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main()
  .then(() => {
    const passed = results.filter(Boolean).length;
    const failed = results.length - passed;
    console.log('\n' + '='.repeat(40));
    console.log(`Passed: ${passed}`);
    console.log(`Failed: ${failed}`);
    console.log('='.repeat(40));
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch(err => {
    console.error(err);
    console.log('Passed: 0');
    console.log('Failed: 1');
    process.exit(1);
  });
