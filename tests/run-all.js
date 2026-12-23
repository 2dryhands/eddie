'use strict';
// # verify: timeout=420 — the full set runs ~4 min, longer under load; the 180 s default cut it off
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
// HEAVY: live CLI processes and a real Chrome — ~90% of the wall time, balloons under load.
// `--quick` (smoke.py / quick verify) skips them; plain `npm test` (verify --full) runs everything.
const HEAVY = ['e2e.test.js', 'socket-budget.test.js', 'drafts.test.js', 'closed-page.test.js', 'live-feed.test.js', 'mobile.test.js', 'site.test.js', 'plan-hook.test.js', 'images.test.js', 'files.test.js', 'ask.test.js', 'cli.test.js', 'save-overwrite.test.js', 'input-loss.test.js', 'sandbox-escape.test.js', 'ui-guards.test.js', 'selector.test.js'];
const quick = process.argv.includes('--quick');
const files = ['i18n.test.js', 'plugin.test.js', 'sessions.test.js', 'retention.test.js', 'markdown.test.js', 'server.test.js', 'server-feedback-edges.test.js', 'trusted-hosts.test.js', 'feedback-loss.test.js', 'cross-site.test.js', 'cdp.test.js', ...(quick ? [] : HEAVY)];
// A hung file must fail loudly, not hang the gate: closed-page.test.js once sat here for 9 minutes.
const FILE_TIMEOUT_MS = 300000;
let failed = false;
for (const file of files) {
  console.log(`\n== ${file} ==`);
  // Each file gets its own temp dir: whatever it leaves there is a leak (F62).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-run-'));
  const res = spawnSync(process.execPath, [path.join(__dirname, file)], { encoding: 'utf8', timeout: FILE_TIMEOUT_MS, env: { ...process.env, TMPDIR: tmp } });
  process.stdout.write(res.stdout || '');
  process.stderr.write(res.stderr || '');
  if (res.error || res.signal) console.log(`  ✗ ${file} killed: ${res.signal || res.error.code} (limit ${FILE_TIMEOUT_MS / 1000}s per file)`);
  if (res.status !== 0 || /✗/.test(res.stdout)) failed = true;
  // Chrome profiles are excused: closeChrome already logs one it couldn't drop.
  const left = fs.readdirSync(tmp).filter(n => n.startsWith('eddie-') && !n.startsWith('eddie-cdp-'));
  if (left.length) { failed = true; console.log(`  ✗ ${file} left in temp: ${left.join(', ')}`); }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(failed ? 1 : 0);
