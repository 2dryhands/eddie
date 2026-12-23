/**
 * Old sessions are dropped on start (sweep 23.12, F25): sessions.json grew forever.
 *
 * Run with: node tests/retention.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

const DAY = 24 * 60 * 60 * 1000;
const ago = days => new Date(Date.now() - days * DAY).toISOString();

function runTests() {
  console.log('\n=== Testing eddie session retention ===\n');

  let passed = 0;
  let failed = 0;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-retention-test-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir);
  const live = path.join(dir, 'live.md');
  fs.writeFileSync(live, '# Live\n');
  const gone = path.join(dir, 'gone.md');
  const session = (key, file, status, days, pending = []) =>
    ({ key, file, status, chat: [], pendingFeedback: pending, tasks: [], createdAt: ago(days), updatedAt: ago(days) });
  const sessions = {
    oldEnded: session('oldEnded', live, 'ended', 31),
    freshEnded: session('freshEnded', live, 'ended', 10),
    oldGone: session('oldGone', gone, 'open', 31),
    oldLive: session('oldLive', live, 'open', 90),
    oldEndedPending: session('oldEndedPending', live, 'ended', 31, [{ id: 'fb-1', kind: 'chat', text: 'hi', at: ago(31) }])
  };
  // Pictures and files: names are 16 hex chars, sessions keep full paths.
  const imagesDir = path.join(stateDir, 'images');
  const filesDir = path.join(stateDir, 'files');
  fs.mkdirSync(imagesDir);
  fs.mkdirSync(filesDir);
  const put = (d, name, days) => {
    const p = path.join(d, name);
    fs.writeFileSync(p, 'x');
    const t = new Date(Date.now() - days * DAY);
    fs.utimesSync(p, t, t);
    return p;
  };
  const oldOrphan = put(imagesDir, 'aaaaaaaaaaaaaaaa.png', 31);
  const freshOrphan = put(imagesDir, 'bbbbbbbbbbbbbbbb.png', 1);
  const oldUsed = put(imagesDir, 'cccccccccccccccc.png', 60);
  const oldOrphanFile = put(filesDir, 'dddddddddddddddd.pdf', 31);
  const oldUsedFile = put(filesDir, 'eeeeeeeeeeeeeeee.pdf', 60);
  const ofDropped = put(imagesDir, 'ffffffffffffffff.png', 31);
  sessions.oldLive.tasks.push({ id: 'fb-2', kind: 'annotation', text: 'see', images: [oldUsed], files: [oldUsedFile], status: 'sent' });
  sessions.oldEnded.chat.push({ role: 'human', text: 'pic', images: [ofDropped] });
  const stateFile = path.join(stateDir, 'sessions.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sessions, feedbackCounter: 1 }, null, 2));

  const store = createSessionStore({ stateDir });

  if (test('an ended session older than 30 days is dropped', () => {
    assert.strictEqual(store.get('oldEnded'), null);
  })) passed++; else failed++;

  if (test('an ended session 10 days old stays', () => {
    assert.ok(store.get('freshEnded'));
  })) passed++; else failed++;

  if (test('an open session whose file is gone, older than 30 days, is dropped', () => {
    assert.strictEqual(store.get('oldGone'), null);
  })) passed++; else failed++;

  if (test('an open session with a live file stays however old', () => {
    assert.ok(store.get('oldLive'));
  })) passed++; else failed++;

  if (test('a session with feedback waiting is never dropped', () => {
    assert.ok(store.get('oldEndedPending'));
  })) passed++; else failed++;

  if (test('the cleaned file is written on one line and keeps only survivors', () => {
    const text = fs.readFileSync(stateFile, 'utf8');
    assert.ok(!text.includes('\n'), 'file has line breaks');
    assert.deepStrictEqual(Object.keys(JSON.parse(text).sessions).sort(), ['freshEnded', 'oldEndedPending', 'oldLive']);
  })) passed++; else failed++;

  if (test('a picture or file no session uses, older than 30 days, is deleted', () => {
    assert.ok(!fs.existsSync(oldOrphan), 'old orphan picture kept');
    assert.ok(!fs.existsSync(oldOrphanFile), 'old orphan file kept');
    assert.ok(!fs.existsSync(ofDropped), 'picture of a dropped session kept');
  })) passed++; else failed++;

  if (test('a fresh orphan stays: the page may hold it in an unsent draft', () => {
    assert.ok(fs.existsSync(freshOrphan));
  })) passed++; else failed++;

  if (test('an old picture or file a kept session uses stays', () => {
    assert.ok(fs.existsSync(oldUsed), 'used picture deleted');
    assert.ok(fs.existsSync(oldUsedFile), 'used file deleted');
  })) passed++; else failed++;

  fs.rmSync(dir, { recursive: true, force: true });

  console.log('\n' + '='.repeat(40));
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log('='.repeat(40));

  process.exit(failed > 0 ? 1 : 0);
}

runTests();
