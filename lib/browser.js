'use strict';

// Launch or front a browser tab. Runs inside the canvas server, not the CLI:
// an agent's sandbox may refuse to start apps, the server (often a login
// service) may not. Every result says whether it worked and, if not, why.

const fs = require('fs');
const { spawn, execFile } = require('child_process');

// macOS-only: Chrome's Blink parses a heavy sandboxed iframe (data-URI
// fonts/images, dozens of charts) far faster than Safari's WebKit, which can
// stall many seconds on the same artifact or wedge the iframe permanently
// blank — see the readiness-watchdog comments in lib/ui.js and fix commits
// b6825ca/be8653c/cb878c9. Routing around WebKit for the launch fixes the
// cause: use Chrome whenever it is installed, else the system default.
const CHROME_APP_PATH = '/Applications/Google Chrome.app';

function run(cmd, args) {
  return new Promise(resolve => {
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: error.message });
      return;
    }
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve({ ok: false, error: error.message }));
    child.on('close', code => resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `${cmd} exited with ${code}` }));
  });
}

const CHROME_BIN = CHROME_APP_PATH + '/Contents/MacOS/Google Chrome';
const hasChrome = () => process.platform === 'darwin' && fs.existsSync(CHROME_APP_PATH);

// The running Chrome copies. Tests and automation (headless, Playwright, CDP)
// start extra ones with their own profile dir, and macOS hands a URL or an
// Apple event to any of them — a page lands where nobody sees it. The user's
// Chrome is the one without those flags; everything here talks to it by pid.
function chromes() {
  return new Promise(resolve => {
    execFile('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }, (error, stdout) => {
      const procs = (error ? '' : stdout).split('\n').map(l => l.match(/^\s*(\d+)\s+(.*)$/))
        .filter(m => m && (m[2] === CHROME_BIN || m[2].startsWith(CHROME_BIN + ' ')));
      const mine = procs.find(m => !/--(user-data-dir|headless|remote-debugging)/.test(m[2]));
      resolve({ mine: mine ? mine[1] : null, count: procs.length });
    });
  });
}

// JavaScript for Automation; values go in as arguments, never into the script text.
function jxa(script, args, timeout = 3000) {
  return new Promise(resolve => {
    execFile('osascript', ['-l', 'JavaScript', '-e', script, ...args.map(String)], { encoding: 'utf8', timeout }, (error, stdout, stderr) => {
      // e.g. "Not authorized to send Apple events" (-1743): the server has no Automation permission for Chrome
      if (error) process.stderr.write(`[eddie] chrome: ${(stderr || error.message).trim()}\n`);
      resolve(error ? null : stdout.trim());
    });
  });
}

async function launch(url) {
  const platform = process.platform;
  let first = null;
  if (hasChrome()) {
    const { mine, count } = await chromes();
    // Another copy is up: `open -a` may give the page to it, so put the tab into the user's Chrome directly.
    // ponytail: user's Chrome closed while only automation copies run → `open -a` still picks one of them; `open -n` if that bites.
    if (mine && count > 1) {
      const out = await jxa(`function run([pid, url]) {
  const c = Application(Number(pid));
  const w = c.windows().find(x => x.mode() === 'normal') || c.Window().make(); // not an incognito one: it has its own storage
  w.tabs.push(c.Tab({ url }));
  w.activeTabIndex = w.tabs.length;
  c.activate();
  return 'ok';
}`, [mine, url]);
      if (out === 'ok') return { ok: true };
    }
    const res = await run('open', ['-a', 'Google Chrome', url]);
    if (res.ok) return res;
    first = res;
  }
  const res = platform === 'darwin' ? await run('open', [url])
    : platform === 'win32' ? await run('cmd', ['/c', 'start', '', url])
      : await run('xdg-open', [url]);
  return res.ok || !first ? res : first;
}

// The server thinks a tab shows this page: bring it to the front instead of
// launching a duplicate. True = fronted (or no way to check off macOS+Chrome:
// trust the server); false = no such tab, no Automation permission, or it
// hung — the caller launches a fresh tab, so nobody is left staring at nothing.
async function focus(url) {
  if (!hasChrome()) return true;
  const { mine } = await chromes();
  if (!mine) return false;
  return (await jxa(`function run([pid, url]) {
  const c = Application(Number(pid));
  const urls = c.windows.tabs.url();
  for (let w = 0; w < urls.length; w++) {
    const t = urls[w].findIndex(u => u.startsWith(url));
    if (t < 0) continue;
    const win = c.windows[w];
    win.activeTabIndex = t + 1;
    win.minimized = false;
    win.index = 1;
    c.activate();
    return 'found';
  }
  return 'missing';
}`, [mine, url])) === 'found';
}

// Ids of the Chrome tabs showing exactly this page (not its artifact-only
// /canvas/<key>/... copies). Taken before a launch, so the caller can close
// the old copies once the fresh tab is up: one tab per page, not a pile.
async function tabIds(url) {
  if (!hasChrome()) return [];
  const { mine } = await chromes();
  if (!mine) return [];
  const out = await jxa(`function run([pid, url]) {
  const c = Application(Number(pid));
  const urls = c.windows.tabs.url(), ids = c.windows.tabs.id(), hit = [];
  urls.forEach((row, w) => row.forEach((u, t) => { if (u === url || u.startsWith(url + '?') || u.startsWith(url + '#')) hit.push(ids[w][t]); }));
  return hit.join(',');
}`, [mine, url]);
  return out ? out.split(',').filter(id => /^\d+$/.test(id)) : [];
}

// Reload first, then close: a tab asleep since before the current build keeps
// unsent notes in its own sessionStorage, and the current page code moves them
// to localStorage on load — where the fresh tab picks them up.
async function closeTabs(ids) {
  if (!ids.length) return;
  const { mine } = await chromes();
  if (!mine) return;
  await jxa(`function run([pid, list]) {
  const c = Application(Number(pid));
  const want = new Set(list.split(','));
  const find = () => {
    const found = [];
    c.windows.tabs.id().forEach((row, w) => row.forEach((id, t) => { if (want.has(String(id))) found.push(c.windows[w].tabs[t]); }));
    return found;
  };
  // one at a time: two copies loading at once would each write their notes over the other's
  for (let n = 0; n < find().length; n++) {
    find()[n].reload();
    delay(0.5);
    for (let i = 0; i < 30 && find()[n].loading(); i++) delay(0.25);
  }
  find().reverse().forEach(t => t.close()); // last first: closing shifts the indexes after it
  return 'ok';
}`, [mine, ids.join(',')], 60000);
}

module.exports = { launch, focus, tabIds, closeTabs };
