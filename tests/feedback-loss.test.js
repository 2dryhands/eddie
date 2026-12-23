/**
 * Human feedback is never lost or cut on its way to the agent
 * (debug sweep 2026-12-23: F10, F50, F43, F48, F23, F14, F22).
 *
 * Run with: node tests/feedback-loss.test.js
 */

const assert = require('assert');
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createSessionStore, normalizeFeedbackItem } = require('../lib/sessions');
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

function fixture(root, name) {
  const artifact = path.join(root, `${name}.md`);
  fs.writeFileSync(artifact, `# ${name}\n`);
  return artifact;
}

async function run() {
  console.log('\n=== Feedback is never lost or cut ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-feedback-loss-'));
  const stateDir = path.join(root, 'state');
  const store = createSessionStore({ stateDir });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
  const { port } = await canvas.listen(0);
  let passed = 0;
  let failed = 0;
  const count = ok => { if (ok) passed++; else failed++; };

  count(await test('F10/F50: a long chat message reaches the agent whole', async () => {
    const item = normalizeFeedbackItem({ kind: 'chat', text: 'a'.repeat(6000) + 'END' }, 1);
    assert.ok(item.text.endsWith('END'), `chat cut to ${item.text.length} chars`);
  }));

  count(await test('F10/F43/F48: an edit over 2000 chars keeps before/after whole and replaces cleanly', async () => {
    const before = 'A'.repeat(100) + 'УДАЛИТЬ' + 'B'.repeat(1990) + 'ХВОСТ';
    const after = 'A'.repeat(100) + 'B'.repeat(1990) + 'ХВОСТ_НОВЫЙ';
    const item = normalizeFeedbackItem({ kind: 'edit', anchor: { selector: 'p' }, edit: { before, after } }, 1);
    assert.ok(item, 'long edit dropped');
    assert.strictEqual(item.edit.before, before);
    assert.strictEqual(item.edit.after, after);
    const doc = 'start\n' + before + '\nend';
    assert.strictEqual(doc.replace(item.edit.before, item.edit.after), 'start\n' + after + '\nend');
    // The tail-only change (beyond char 2000) must not collapse to before === after.
    const tail = normalizeFeedbackItem({ kind: 'edit', anchor: { selector: 'p' },
      edit: { before: 'C'.repeat(2100) + 'x', after: 'C'.repeat(2100) + 'y' } }, 2);
    assert.ok(tail && tail.edit.before.length === 2101, 'tail edit lost');
  }));

  const artifact = fixture(root, 'doc');
  const { session } = store.open(artifact);
  const key = session.key;

  count(await test('contract: one bad item rejects the whole POST with 400 and queues nothing', async () => {
    const res = await request(port, 'POST', `/api/session/${key}/feedback`, { items: [
      { kind: 'chat', text: 'good' },
      { kind: 'bogus' },
      { kind: 'edit', anchor: { selector: 'p' }, edit: { before: 'same', after: 'same' } }
    ] });
    assert.strictEqual(res.statusCode, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, 'rejected');
    assert.deepStrictEqual(res.body.rejected.map(r => r.index), [1, 2]);
    assert.ok(res.body.rejected.every(r => typeof r.reason === 'string' && r.reason));
    assert.strictEqual(store.get(key).pendingFeedback.length, 0, 'the good item was queued anyway');
    assert.strictEqual(store.get(key).chat.length, 0, 'chat mirrored a rejected batch');
    const ok = await request(port, 'POST', `/api/session/${key}/feedback`, { items: [{ kind: 'chat', text: 'good' }] });
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(ok.body.accepted, 1);
    store.takeFeedback(key);
  }));

  count(await test('F14/F22: eddie end hands over notes nobody took instead of burying them', async () => {
    store.queueFeedback(key, [{ kind: 'chat', text: 'late' }]);
    const res = await request(port, 'POST', '/api/end', { file: artifact });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.status, 'ended');
    assert.ok(Array.isArray(res.body.undelivered), JSON.stringify(res.body));
    assert.strictEqual(res.body.undelivered[0].text, 'late');
    assert.match(res.body.next_step, /address these notes before stopping/);
    assert.strictEqual(store.get(key).pendingFeedback.length, 0);
    const empty = await request(port, 'POST', '/api/end', { file: artifact });
    assert.ok(!('undelivered' in empty.body), 'empty queue reports undelivered');
  }));

  count(await test('F14: await after an agent end does not say "the user ended"', async () => {
    const file = fixture(root, 'agent-ended');
    const k = store.open(file).session.key;
    store.queueFeedback(k, [{ kind: 'chat', text: 'note' }]);
    store.end(k, 'agent');
    const out = await new Promise((resolve, reject) => execFile(process.execPath,
      [path.join(__dirname, '..', 'eddie.js'), 'await', file, '--timeout-ms', '0'],
      { env: { ...process.env, EDDIE_PORT: String(port), EDDIE_STATE_DIR: stateDir }, timeout: 20000 },
      (err, stdout) => (err && !stdout ? reject(err) : resolve(JSON.parse(stdout)))));
    assert.strictEqual(out.sessionEnded, true, JSON.stringify(out));
    assert.strictEqual(out.endedBy, 'agent');
    assert.doesNotMatch(out.next_step, /user .*ended/i);
  }));

  const rootUser = typeof process.getuid === 'function' && process.getuid() === 0;
  count(await test('F23: a failed disk write keeps the notes in memory (take and queue)', async () => {
    if (rootUser) return console.log('    ↷ skipped: root ignores chmod');
    const file = fixture(root, 'disk');
    const k = store.open(file).session.key;
    store.queueFeedback(k, [{ kind: 'chat', text: 'keep me' }]);
    fs.chmodSync(stateDir, 0o555);
    try {
      assert.throws(() => store.takeFeedback(k));
      assert.throws(() => store.queueFeedback(k, [{ kind: 'chat', text: 'second' }]));
    } finally {
      fs.chmodSync(stateDir, 0o755);
    }
    const s = store.get(k);
    assert.strictEqual(s.pendingFeedback.length, 1, 'queue kept a note that never reached disk');
    assert.strictEqual(s.chat.length, 1);
    assert.strictEqual(s.tasks.length, 0);
    const took = store.takeFeedback(k);
    assert.strictEqual(took.status, 'feedback');
    assert.strictEqual(took.items[0].text, 'keep me');
  }));

  await canvas.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
