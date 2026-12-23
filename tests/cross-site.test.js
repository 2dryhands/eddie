/**
 * Cross-site requests: another page in the same browser (a foreign site, a dev
 * server on another localhost port) must not drive Eddie's API.
 *
 * Gates:
 *   F12/F19/F54  /api/* and /shutdown with Sec-Fetch-Site other than same-origin → 403;
 *                /api/await with any Sec-Fetch-Mode → 403, the notes stay queued.
 *                Navigation to /canvas/* is untouched; the CLI (no Sec-Fetch-*) still works.
 *   F18          a loopback Origin must match Host to the port; JSON bodies need
 *                content-type application/json.
 *   F20          a symlink inside the artifact folder doesn't serve files outside it.
 *   F21          the "Artifact missing" page escapes the path and ships the default CSP.
 *
 * Run with: node tests/cross-site.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { buildAllowedHostnames, isAllowedOrigin } = require('../lib/loopback-guard');
const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');

const results = [];
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); results.push(true); }
  catch (err) { console.log(`  ✗ ${name}`); console.log(`    Error: ${err.stack || err.message}`); results.push(false); }
}

// body: object → JSON (content-type application/json unless headers override); string → raw.
function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: {
      ...(data !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

const IMG = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };

async function main() {
  console.log('\n=== Testing cross-site request guards ===\n');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-xsite-')));
  const art = path.join(tmp, 'art');
  fs.mkdirSync(art);
  const plan = path.join(art, 'plan.md');
  fs.writeFileSync(plan, '# Plan\n\n## Step\n');
  const page = path.join(art, 'page.html');
  const pageHtml = '<!DOCTYPE html><html><body><h1>Page</h1></body></html>';
  fs.writeFileSync(page, pageHtml);
  fs.writeFileSync(path.join(art, 'style.css'), 'body { color: red }');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SSH-PRIVATE-KEY-LOOKALIKE');
  fs.symlinkSync(tmp, path.join(art, 'link'));

  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  let stopped = 0;
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0, onIdleShutdown: () => { stopped++; } });
  const { port } = await canvas.listen(0);
  const own = `http://127.0.0.1:${port}`;
  const open = async file => JSON.parse((await request(port, 'POST', '/api/sessions', { body: { file } })).body).key;
  const planKey = await open(plan);
  const pageKey = await open(page);
  const note = text => request(port, 'POST', `/api/session/${planKey}/feedback`, { body: { items: [{ kind: 'chat', text }] } });
  const awaitPath = `/api/await?file=${encodeURIComponent(plan)}&timeoutMs=0`;

  await test('F19: a cross-site <img> on /api/await is 403 and the note stays queued', async () => {
    await note('важная пометка');
    for (const site of ['cross-site', 'same-site']) {
      const res = await request(port, 'GET', awaitPath, { headers: { ...IMG, 'sec-fetch-site': site } });
      assert.strictEqual(res.statusCode, 403, `${site}: ${res.body}`);
    }
    assert.strictEqual(store.get(planKey).pendingFeedback.length, 1);
  });

  await test('F19: /api/await from any browser fetch (Sec-Fetch-Mode, even same-origin) is 403', async () => {
    const res = await request(port, 'GET', awaitPath, { headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } });
    assert.strictEqual(res.statusCode, 403, res.body);
    assert.strictEqual(store.get(planKey).pendingFeedback.length, 1);
  });

  await test('F19: the CLI await (no Sec-Fetch-*) still takes the note', async () => {
    const res = await request(port, 'GET', awaitPath);
    assert.strictEqual(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.status, 'feedback');
    assert.strictEqual(body.items[0].text, 'важная пометка');
  });

  await test('F12: cross-site POST to /api/* and /shutdown is 403', async () => {
    const res = await request(port, 'POST', `/api/session/${planKey}/feedback`, {
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }, body: { items: [{ kind: 'chat', text: 'x' }] } });
    assert.strictEqual(res.statusCode, 403, res.body);
    assert.strictEqual(store.get(planKey).pendingFeedback.length, 0);
    const stop = await request(port, 'POST', '/shutdown', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } });
    assert.strictEqual(stop.statusCode, 403, stop.body);
    assert.strictEqual(stopped, 0);
  });

  await test('F12: the canvas own same-origin fetch and cross-site navigation still work', async () => {
    const res = await request(port, 'POST', `/api/session/${planKey}/feedback`, {
      headers: { origin: own, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }, body: { items: [{ kind: 'chat', text: 'своя' }] } });
    assert.strictEqual(res.statusCode, 200, res.body);
    store.takeFeedback?.(planKey);
    const nav = await request(port, 'GET', `/canvas/${planKey}`, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    assert.strictEqual(nav.statusCode, 200);
    const art = await request(port, 'GET', `/artifact/${pageKey}/`, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } });
    assert.strictEqual(art.statusCode, 200);
  });

  await test('F18: isAllowedOrigin matches a loopback Origin to Host including the port', async () => {
    const allowed = buildAllowedHostnames('127.0.0.1', ['tunnel.example']);
    assert.strictEqual(isAllowedOrigin('http://127.0.0.1:4519', allowed, '127.0.0.1:4519'), true);
    assert.strictEqual(isAllowedOrigin('http://localhost:4519', allowed, 'localhost:4519'), true);
    assert.strictEqual(isAllowedOrigin('http://localhost:3000', allowed, '127.0.0.1:4519'), false);
    assert.strictEqual(isAllowedOrigin('http://127.0.0.1:8888', allowed, '127.0.0.1:4519'), false);
    assert.strictEqual(isAllowedOrigin('https://tunnel.example', allowed, 'tunnel.example'), true);
    assert.strictEqual(isAllowedOrigin('https://evil.example', allowed, 'evil.example'), false);
    assert.strictEqual(isAllowedOrigin(undefined, allowed, '127.0.0.1:4519'), true);
  });

  await test('F18: a cross-port no-cors save / shutdown is 403 and the file is untouched', async () => {
    const evil = { origin: `http://localhost:${port + 1}`, 'content-type': 'text/plain' };
    const save = await request(port, 'POST', `/api/session/${pageKey}/save`, { headers: evil, body: JSON.stringify({ html: '<h1>pwned</h1>' }) });
    assert.strictEqual(save.statusCode, 403, save.body);
    assert.strictEqual(fs.readFileSync(page, 'utf8'), pageHtml);
    const stop = await request(port, 'POST', '/shutdown', { headers: { origin: `http://127.0.0.1:${port + 1}` } });
    assert.strictEqual(stop.statusCode, 403, stop.body);
    assert.strictEqual(stopped, 0);
  });

  await test('F18: a JSON body without content-type application/json is refused', async () => {
    const res = await request(port, 'POST', `/api/session/${pageKey}/save`, { headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ html: '<h1>pwned</h1>' }) });
    assert.ok(res.statusCode >= 400, `${res.statusCode} ${res.body}`);
    assert.strictEqual(fs.readFileSync(page, 'utf8'), pageHtml);
    const ok = await request(port, 'POST', `/api/session/${pageKey}/save`, { headers: { origin: own }, body: { html: pageHtml + '<!-- ok -->' } });
    assert.strictEqual(ok.statusCode, 200, ok.body);
    fs.writeFileSync(page, pageHtml);
  });

  await test('F20: a symlink out of the artifact folder is 403, a plain sibling is 200', async () => {
    const out = await request(port, 'GET', `/artifact/${planKey}/link/secret.txt`);
    assert.strictEqual(out.statusCode, 403, out.body);
    assert.ok(!out.body.includes('SSH-PRIVATE'));
    assert.strictEqual((await request(port, 'GET', `/artifact/${planKey}/style.css`)).statusCode, 200);
  });

  await test('F21: "Artifact missing" escapes the path and ships the default CSP', async () => {
    const evilFile = path.join(art, '<b>x<i>.html');
    fs.writeFileSync(evilFile, '<p>hi</p>');
    const key = await open(evilFile);
    fs.rmSync(evilFile);
    const res = await request(port, 'GET', `/artifact/${key}/`);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(!res.body.includes('<b>x<i>'), res.body);
    assert.ok(res.body.includes('&lt;b&gt;'), res.body);
    assert.ok(res.headers['content-security-policy'].includes("default-src 'self'"), res.headers['content-security-policy']);
  });

  await canvas.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = results.filter(r => !r).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
