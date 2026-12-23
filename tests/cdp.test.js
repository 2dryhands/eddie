'use strict';
// launchChrome when Chrome never says "DevTools listening": the stand-in
// browser must be killed and its profile dropped, not left behind (F63).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-cdptest-'));
const fake = path.join(work, 'chrome.sh');
fs.writeFileSync(fake, `#!/bin/sh\nexec sleep 600\n`, { mode: 0o755 });
process.env.EDDIE_TEST_CHROME = fake;
process.env.TMPDIR = path.join(work, 'tmp'); // launchChrome's profile lands here
fs.mkdirSync(process.env.TMPDIR);
const { launchChrome } = require('./cdp');

(async () => {
  console.log('\n=== cdp: Chrome launch timeout ===\n');
  let failed = false;
  try {
    const err = await launchChrome({ timeoutMs: 500 }).then(() => null, e => e);
    assert.ok(err && /no DevTools endpoint/.test(err.message), `expected a launch timeout, got ${err}`);
    assert.strictEqual(err.child.signalCode, 'SIGKILL', 'stand-in Chrome still running');
    assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR), [], 'Chrome profile left behind');
    console.log('  ✓ launch timeout kills Chrome and drops its profile');
  } catch (err) {
    failed = true;
    console.log(`  ✗ launch timeout kills Chrome and drops its profile\n    ${err.stack}`);
  }
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
