/**
 * Trusted external hosts: answering from a phone through a tunnel (e.g. bb connect
 * expose → dryhands--4519.getbb.app) while DNS-rebinding protection stays for the rest.
 *
 * Gates:
 *   1  resolveTrustedHosts: empty by default; env (comma/space) + file (lines, # comments)
 *      are unioned; scheme, port and path are stripped; duplicates dropped
 *   2  server with no trusted hosts: tunnel Host and tunnel Origin → 403 (default unchanged)
 *   3  server trusting the tunnel: a note posted with the tunnel Host + Origin reaches await
 *   4  same server: a foreign Origin and a foreign Host are still 403
 *
 * Run with: node tests/trusted-hosts.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { resolveTrustedHosts } = require('../lib/loopback-guard');
const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');

const TUNNEL = 'dryhands--4519.getbb.app';
const results = [];
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); results.push(true); }
  catch (err) { console.log(`  ✗ ${name}`); console.log(`    Error: ${err.stack || err.message}`); results.push(false); }
}

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: {
      ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: text }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function startServer(tmp, trustedHosts) {
  const store = createSessionStore({ stateDir: path.join(tmp, `state-${trustedHosts.length}`) });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0, trustedHosts });
  const { port } = await canvas.listen(0);
  return { canvas, port };
}

async function main() {
  console.log('\n=== Testing trusted external hosts ===\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-trusted-'));
  process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
  const artifact = path.join(tmp, 'plan.md');
  fs.writeFileSync(artifact, '# Plan\n\n## Step\n');
  const tunnel = { host: TUNNEL, origin: `https://${TUNNEL}` };

  await test('resolveTrustedHosts: empty by default, env + file unioned and normalised', async () => {
    const missing = path.join(tmp, 'nope');
    assert.deepStrictEqual(resolveTrustedHosts({}, missing), []);
    const file = path.join(tmp, 'trusted-hosts');
    fs.writeFileSync(file, `# phone tunnel\nhttps://${TUNNEL.toUpperCase()}/canvas/x\n\nother.example:8443 # comment\n`);
    assert.deepStrictEqual(resolveTrustedHosts({ EDDIE_TRUSTED_HOSTS: `a.test, ${TUNNEL}` }, file),
      ['a.test', TUNNEL, 'other.example']);
  });

  const plain = await startServer(tmp, []);
  await test('no trusted hosts: tunnel Host and tunnel Origin are 403', async () => {
    assert.strictEqual((await request(plain.port, 'GET', '/health', { headers: { host: TUNNEL } })).statusCode, 403);
    assert.strictEqual((await request(plain.port, 'POST', '/api/sessions', { headers: { origin: tunnel.origin }, body: { file: artifact } })).statusCode, 403);
  });
  await plain.canvas.close();

  const { canvas, port } = await startServer(tmp, [TUNNEL]);
  await test('trusted tunnel: a note from the phone reaches the agent', async () => {
    const open = await request(port, 'POST', '/api/sessions', { headers: tunnel, body: { file: artifact } });
    assert.strictEqual(open.statusCode, 200, open.body);
    const { key } = JSON.parse(open.body);
    const waiting = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    await new Promise(r => setTimeout(r, 100));
    const post = await request(port, 'POST', `/api/session/${key}/feedback`, {
      headers: tunnel, body: { items: [{ kind: 'chat', text: 'с телефона' }] }
    });
    assert.strictEqual(post.statusCode, 200, post.body);
    const result = JSON.parse((await waiting).body);
    assert.strictEqual(result.status, 'feedback');
    assert.strictEqual(result.items[0].text, 'с телефона');
  });

  await test('trusted tunnel: foreign Origin and foreign Host are still 403', async () => {
    assert.strictEqual((await request(port, 'POST', '/shutdown', { headers: { host: TUNNEL, origin: 'https://evil.example.com' } })).statusCode, 403);
    assert.strictEqual((await request(port, 'GET', '/health', { headers: { host: 'evil.example.com' } })).statusCode, 403);
    assert.strictEqual((await request(port, 'GET', '/health', { headers: { host: `${TUNNEL}.evil.example.com` } })).statusCode, 403);
  });
  await canvas.close();

  const failed = results.filter(r => !r).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
