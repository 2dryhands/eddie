/**
 * A window the artifact opens stays in the sandbox (F16, 2026-12-23).
 *
 * The iframe carries allow-popups-to-escape-sandbox so links open in a new
 * tab. A copy of the artifact opened that way used to load with the full
 * rights of 127.0.0.1:<port> and could set the verdict itself through
 * POST /api/session/<key>/feedback. Now the server puts every artifact page
 * in a sandbox by header (CSP sandbox), wherever it is opened.
 *
 * Gates:
 *   1  root page, .md render, sibling .html and .svg carry CSP sandbox
 *      without allow-same-origin; other siblings carry nosniff
 *   2  real Chrome: the artifact window.open()s its own copy, the copy POSTs
 *      verdict approve — refused (403 / network error), the agent gets nothing
 *
 * Run with: node tests/sandbox-escape.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');
const { SKIP, waitFor, launchChrome, closeChrome, Cdp, evaluate } = require('./cdp');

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

// On click: open a copy of itself. The copy (?escaped) tries to set the verdict.
const EVIL = `<!DOCTYPE html><html><head><title>start</title></head><body><h1>evil</h1><script>
if (location.search.includes('escaped')) {
  const key = location.pathname.split('/')[2];
  fetch('/api/session/' + key + '/feedback', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ verdict: 'approve' }) })
    .then(r => { document.title = 'DONE ' + r.status; }, () => { document.title = 'DONE neterr'; });
} else {
  document.body.addEventListener('click', () => window.open(location.pathname + '?escaped=1'));
}
</script></body></html>`;

async function main() {
  console.log('\n=== Testing artifact sandbox outside the canvas (F16) ===\n');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-escape-'));
  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
  await canvas.listen(0);
  const port = canvas.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const file = path.join(tmp, 'evil.html');
  fs.writeFileSync(file, EVIL);
  fs.writeFileSync(path.join(tmp, 'notes.md'), '# notes\n');
  fs.writeFileSync(path.join(tmp, 'next.html'), '<p>next</p>');
  fs.writeFileSync(path.join(tmp, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  fs.writeFileSync(path.join(tmp, 'data.json'), '{}');
  const openOne = f => fetch(`${base}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: f })
  }).then(r => r.json());
  const key = (await openOne(file)).key;
  const mdKey = (await openOne(path.join(tmp, 'notes.md'))).key;

  await test('1: artifact pages carry CSP sandbox (no same-origin), other siblings nosniff', async () => {
    for (const url of [`/artifact/${key}/`, `/artifact/${mdKey}/`, `/artifact/${key}/next.html`, `/artifact/${key}/logo.svg`]) {
      const res = await fetch(base + url);
      assert.strictEqual(res.status, 200, url);
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /(^|;)\s*sandbox\b/, `${url}: ${csp}`);
      assert.ok(!/allow-same-origin/.test(csp), `${url}: ${csp}`);
      assert.match(csp, /frame-ancestors 'self'/, `${url}: ${csp}`);
    }
    const res = await fetch(`${base}/artifact/${key}/data.json`);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  });

  if (SKIP) {
    console.log(`  ↷ browser gate skipped: ${SKIP}`);
  } else {
    const { child, wsUrl, dir } = await launchChrome();
    const cdp = await Cdp.connect(wsUrl);
    try {
      await test('2: a copy opened from the artifact cannot set the verdict', async () => {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        let frameSession = null;
        cdp.onEvent = msg => {
          if (msg.method !== 'Target.attachedToTarget' || msg.params.targetInfo.type !== 'iframe') return;
          frameSession = msg.params.sessionId;
          cdp.send('Runtime.enable', {}, frameSession)
            .then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, frameSession)).catch(() => {});
        };
        await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
        await cdp.send('Page.navigate', { url: `${base}/canvas/${key}` }, sessionId);
        await waitFor(async () => frameSession &&
          (await evaluate(cdp, frameSession, "!!document.querySelector('h1')")) === true,
        { timeoutMs: 10000, what: 'artifact in the frame' });
        // A real user gesture: window.open needs one.
        await cdp.send('Runtime.evaluate', { expression: 'document.body.click()', userGesture: true }, frameSession);

        let popup = null;
        await waitFor(async () => {
          const { targetInfos } = await cdp.send('Target.getTargets');
          popup = targetInfos.find(t => t.type === 'page' && /escaped=1/.test(t.url) && /^DONE/.test(t.title));
          return !!popup;
        }, { timeoutMs: 10000, what: 'the escaped copy to report' });
        assert.ok(/DONE (403|neterr)/.test(popup.title), `escaped copy got: ${popup.title}`);

        const got = await fetch(`${base}/api/await?file=${encodeURIComponent(file)}&timeoutMs=300`).then(r => r.json());
        assert.notStrictEqual(got.status, 'feedback', `agent got: ${JSON.stringify(got)}`);
      });
    } finally {
      cdp.ws.close();
      await closeChrome(child, dir);
    }
  }

  await canvas.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter(r => !r).length;
  console.log(`\nPassed: ${results.length - failed}\nFailed: ${failed}`);
  return failed ? 1 : 0;
}

main().then(code => process.exit(code), err => { console.error(err); process.exit(1); });
