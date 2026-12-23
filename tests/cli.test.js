/**
 * CLI robustness (eddie.js): a stuck, newer, stale or vanished server must
 * never hang the CLI, never get killed by an older CLI, and never fake a
 * success. Each test was red before its fix (debug sweep 2026-12-23: F1, F2,
 * F3/F53, F5/F55, F7, F8, F49).
 *
 * Run with: node tests/cli.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');
const { ensureServer, healthCheck } = require('../eddie');

const CLI = path.join(__dirname, '..', 'eddie.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-cli-'));
const artifact = path.join(tmp, 'plan.md');
fs.writeFileSync(artifact, '# plan\n');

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

function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Async on purpose: spawnSync would freeze the fake servers living in this process.
function runCli(args, env, timeoutMs = 15000) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', c => (stdout += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout });
    });
  });
}

function within(promise, ms, what) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: still hanging after ${ms} ms`)), ms))]);
}

// A fake Eddie: answers /health with the given version, counts /shutdown.
function fakeEddie(version) {
  const state = { shutdowns: 0 };
  state.server = http.createServer((req, res) => {
    if (req.url.startsWith('/health')) return res.end(JSON.stringify({ app: 'eddie', version }));
    if (req.url === '/shutdown') state.shutdowns++;
    res.end('{}');
  });
  return state;
}

async function run() {
  let passed = 0;
  let failed = 0;

  if (await test('F2: an older CLI leaves a newer server alone (with and without the managed marker)', async () => {
    for (const managed of [false, true]) {
      const stateDir = path.join(tmp, `newer-${managed}`);
      fs.mkdirSync(stateDir, { recursive: true });
      if (managed) fs.writeFileSync(path.join(stateDir, 'managed'), '');
      const fake = fakeEddie('999.0.0');
      const port = await listen(fake.server);
      try {
        assert.strictEqual(await within(ensureServer({ stateDir, port, managedWaitMs: 2000 }), 4000, 'ensureServer'), port);
        assert.strictEqual(fake.shutdowns, 0, `managed=${managed}: newer server got /shutdown`);
      } finally {
        await new Promise(r => fake.server.close(r));
      }
    }
  })) passed++; else failed++;

  if (await test('F2: a server older by semver (0.1.9 < 0.1.16) is still restarted, not taken as newer by string order', async () => {
    const stateDir = path.join(tmp, 'older');
    fs.mkdirSync(path.join(stateDir), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'managed'), '');
    const fake = fakeEddie('0.1.9');
    const port = await listen(fake.server);
    try {
      await assert.rejects(ensureServer({ stateDir, port, managedWaitMs: 600 }), /managed/);
      assert.ok(fake.shutdowns > 0, 'older server must be asked to stop');
    } finally {
      await new Promise(r => fake.server.close(r));
    }
  })) passed++; else failed++;

  if (await test('F1: a port that accepts but never answers does not hang healthCheck or the status command', async () => {
    const sockets = [];
    const mute = net.createServer(s => sockets.push(s));
    const port = await listen(mute);
    try {
      assert.strictEqual(await within(healthCheck(port), 5000, 'healthCheck'), null);
      const res = await runCli([], { EDDIE_STATE_DIR: path.join(tmp, 'mute-state'), EDDIE_PORT: String(port) }, 10000);
      assert.strictEqual(res.signal, null, 'status was killed by the test timeout: it hung');
      assert.match(res.stdout, /not running/);
    } finally {
      sockets.forEach(s => s.destroy());
      await new Promise(r => mute.close(r));
    }
  })) passed++; else failed++;

  if (await test('F3/F53: a stale server.json (dead pid) does not override EDDIE_PORT', async () => {
    const stateDir = path.join(tmp, 'stale-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const foreign = http.createServer((req, res) => res.end('not eddie'));
    const stalePort = await listen(foreign);
    fs.writeFileSync(path.join(stateDir, 'server.json'), JSON.stringify({ pid: 999999, port: stalePort }));
    const port = await freePort();
    const env = { EDDIE_STATE_DIR: stateDir, EDDIE_PORT: String(port) };
    try {
      const res = await runCli(['open', '--no-open', artifact], env);
      assert.strictEqual(res.code, 0, res.stdout);
      assert.ok(res.stdout.includes(`127.0.0.1:${port}/`), res.stdout);
    } finally {
      await runCli(['stop'], env);
      await new Promise(r => foreign.close(r));
    }
  })) passed++; else failed++;

  if (await test('F5/F55: a folder is refused as an artifact (CLI exit 1, API 400)', async () => {
    const dir = path.join(tmp, 'a dir');
    fs.mkdirSync(dir, { recursive: true });
    const env = { EDDIE_STATE_DIR: path.join(tmp, 'dir-state'), EDDIE_PORT: String(await freePort()) };
    const res = await runCli(['open', '--no-open', dir], env);
    if (res.code !== 1) await runCli(['stop'], env); // red run: the old code started a server for the folder
    assert.strictEqual(res.code, 1, res.stdout);
    assert.match(res.stdout, /not a file/);
    const srv = createPlanCanvasServer({ store: createSessionStore({ stateDir: path.join(tmp, 'dir-api') }), idleTimeoutMs: 0 });
    const port = (await srv.listen(0)).port;
    try {
      const status = await new Promise((resolve, reject) => {
        const body = JSON.stringify({ file: dir });
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/sessions', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, r => {
          r.resume();
          r.on('end', () => resolve(r.statusCode));
        });
        req.on('error', reject);
        req.end(body);
      });
      assert.strictEqual(status, 400);
    } finally {
      await srv.close();
    }
  })) passed++; else failed++;

  if (await test('F7: "-h" as the value of --reply is a value, not a help request', async () => {
    const res = await runCli(['await', artifact, '--reply', '-h', '--timeout-ms', '50'], { EDDIE_STATE_DIR: path.join(tmp, 'h-state'), EDDIE_PORT: String(await freePort()) });
    assert.doesNotMatch(res.stdout, /Usage:/);
    assert.strictEqual(JSON.parse(res.stdout).status, 'no-server');
  })) passed++; else failed++;

  if (await test('F8: end on a file with no session exits 1', async () => {
    const srv = createPlanCanvasServer({ store: createSessionStore({ stateDir: path.join(tmp, 'end-store') }), idleTimeoutMs: 0, version: require('../package.json').version });
    const port = (await srv.listen(0)).port;
    try {
      const res = await runCli(['end', path.join(tmp, 'nope.md')], { EDDIE_STATE_DIR: path.join(tmp, 'end-state'), EDDIE_PORT: String(port) });
      assert.strictEqual(res.code, 1, res.stdout);
      assert.match(res.stdout, /no session/);
    } finally {
      await srv.close();
    }
  })) passed++; else failed++;

  if (await test('F49: the server dying mid-await gives exit 1 and a JSON error, not exit 0 with nothing', async () => {
    const dying = http.createServer((req, res) => {
      if (req.url.startsWith('/health')) return res.end(JSON.stringify({ app: 'eddie', version: '0.0.0' }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(' ');
      setTimeout(() => req.socket.destroy(), 200);
    });
    const port = await listen(dying);
    try {
      const res = await runCli(['await', artifact], { EDDIE_STATE_DIR: path.join(tmp, 'die-state'), EDDIE_PORT: String(port) });
      assert.strictEqual(res.code, 1, `exit ${res.code}, stdout ${JSON.stringify(res.stdout)}`);
      assert.match(JSON.parse(res.stdout).error, /re-run await/);
    } finally {
      await new Promise(r => dying.close(r));
    }
  })) passed++; else failed++;

  if (await test('F24/F51: --reply, --ask and --resolve reach a session stored under the old-scheme key', async () => {
    const { canonicalizeArtifactPath, legacySessionKeyFor, sessionKeyFor } = require('../lib/sessions');
    const nfd = path.join(tmp, 'отчёт-й.md'.normalize('NFD'));
    fs.writeFileSync(nfd, '# r\n');
    const legacy = legacySessionKeyFor(nfd);
    assert.notStrictEqual(sessionKeyFor(canonicalizeArtifactPath(nfd)), legacy, 'precondition: old and new keys differ for an NFD path');
    const hits = [];
    const fake = http.createServer((req, res) => {
      if (req.url.startsWith('/health')) return res.end(JSON.stringify({ app: 'eddie', version: '0.0.0' }));
      if (req.url.startsWith('/api/await')) return res.end(JSON.stringify({ status: 'ended', endedBy: 'agent' }));
      const m = req.url.match(/^\/api\/session\/([a-f0-9]{12})\/(reply|resolve)$/);
      req.resume();
      if (m && m[1] === legacy) { hits.push(m[2]); return res.end(JSON.stringify({ ok: true, updated: 1 })); }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unknown session' }));
    });
    const port = await listen(fake);
    try {
      const env = { EDDIE_STATE_DIR: path.join(tmp, 'legacy-state'), EDDIE_PORT: String(port) };
      const res = await runCli(['await', nfd, '--reply', 'done', '--ask', 'ok?', '--option', 'yes', '--option', 'no', '--resolve', 't1:done:fixed'], env);
      assert.strictEqual(res.code, 0, res.stdout);
      assert.deepStrictEqual(hits, ['reply', 'reply', 'resolve']);
    } finally {
      await new Promise(r => fake.close(r));
    }
  })) passed++; else failed++;

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n' + '='.repeat(40));
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed ? 1 : 0);
}

run();
