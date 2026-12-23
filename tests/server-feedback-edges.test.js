/**
 * /feedback edge paths (debug sweep 2026-12-23: F11, F15).
 *
 * Run with: node tests/server-feedback-edges.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.stack || err.message}`);
    return false;
  }
}

function request(port, method, requestPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: requestPath, agent: false,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data.trim() ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Collect SSE event names for a session.
function openSse(port, key) {
  const events = [];
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.get({ host: '127.0.0.1', port, path: `/events/${key}`, agent: false }, res => {
      let buffer = '';
      res.on('data', chunk => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const m = buffer.slice(0, idx).match(/^event: (.+)$/m);
          buffer = buffer.slice(idx + 2);
          if (m) events.push(m[1]);
        }
      });
      resolve();
    });
    req.on('error', reject);
  });
  return { events, ready, close: () => req && req.destroy() };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  console.log('\n=== /feedback edge paths ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-feedback-edges-'));
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'a file where the journal folder should be');
  const store = createSessionStore({ stateDir: path.join(root, 'state') });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0,
    ratingsFile: path.join(blocker, 'ratings.jsonl'), log: () => {} });
  const { port } = await canvas.listen(0);
  let passed = 0;
  let failed = 0;
  const count = ok => { if (ok) passed++; else failed++; };

  count(await test('F11: a broken ratings journal still wakes the agent and answers 200 with journalError', async () => {
    const artifact = path.join(root, 'rate.md');
    fs.writeFileSync(artifact, '# rate\n');
    const { key } = (await request(port, 'POST', '/api/sessions', { file: artifact })).body;
    const held = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=1500`);
    await sleep(100);
    const post = await request(port, 'POST', `/api/session/${key}/feedback`, { items: [{ kind: 'rating', score: 7 }] });
    assert.strictEqual(post.statusCode, 200, `feedback answered ${post.statusCode}: ${JSON.stringify(post.body)}`);
    assert.ok(post.body.journalError, 'journalError tells the canvas the journal failed');
    const got = (await held).body;
    assert.strictEqual(got.status, 'feedback', `held await got ${JSON.stringify(got)}`);
    assert.deepStrictEqual(got.items.map(it => `${it.kind}:${it.score}`), ['rating:7']);
  }));

  count(await test('F15: hand-off via /feedback endSession stops watching the file', async () => {
    const artifact = path.join(root, 'handoff.md');
    fs.writeFileSync(artifact, '# handoff\n');
    const { key } = (await request(port, 'POST', '/api/sessions', { file: artifact })).body;
    const sse = openSse(port, key);
    await sse.ready;
    const post = await request(port, 'POST', `/api/session/${key}/feedback`,
      { items: [{ kind: 'chat', text: 'передаю' }], endSession: true });
    assert.strictEqual(post.statusCode, 200);
    await sleep(100);
    fs.writeFileSync(artifact, '# handoff\n\nchanged after the hand-off\n');
    await sleep(800);
    sse.close();
    assert.ok(sse.events.includes('ended'), `no ended event: ${sse.events}`);
    assert.ok(!sse.events.includes('reload'), `closed session still reloads: ${sse.events}`);
    assert.strictEqual(sse.events.lastIndexOf('presence') > sse.events.indexOf('ended'), true,
      `presence not re-sent after the hand-off: ${sse.events}`);
  }));

  await canvas.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

run().catch(err => { console.error(err); process.exit(1); });
