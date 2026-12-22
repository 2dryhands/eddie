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

async function launch(url) {
  const platform = process.platform;
  let first = null;
  if (platform === 'darwin' && fs.existsSync(CHROME_APP_PATH)) {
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
function focus(url) {
  if (process.platform !== 'darwin' || !fs.existsSync(CHROME_APP_PATH)) return Promise.resolve(true);
  const script = `if application "Google Chrome" is running then
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        if URL of t starts with "${url}" then
          set active tab index of w to i
          set minimized of w to false
          set index of w to 1
          activate
          return "found"
        end if
      end repeat
    end repeat
  end tell
end if
return "missing"`;
  return new Promise(resolve => {
    execFile('osascript', ['-e', script], { encoding: 'utf8', timeout: 3000 }, (error, stdout, stderr) => {
      // e.g. "Not authorized to send Apple events" (-1743): the server has no Automation permission for Chrome
      if (error) process.stderr.write(`[eddie] could not front the tab: ${(stderr || error.message).trim()}\n`);
      resolve(!error && stdout.trim() === 'found');
    });
  });
}

module.exports = { launch, focus };
