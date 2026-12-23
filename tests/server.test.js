/**
 * Integration tests for the Eddie server (lib/).
 *
 * Spins up the real HTTP server in-process and drives it exactly like the
 * browser chrome (fetch + SSE) and the agent CLI (long-poll) do.
 *
 * Run with: node tests/server.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer, parseByteRange, resolveRatingsFile } = require('../lib/server');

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

function request(port, method, requestPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        agent: false,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers }
          : headers
      },
      res => {
        let data = '';
        res.on('data', chunk => {
          data += chunk;
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function jsonBody(res) {
  return JSON.parse(res.body.trim());
}

// Open an SSE stream and collect parsed events into `received`.
function openSse(port, key) {
  const received = [];
  let close = () => {};
  const ready = new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: `/events/${key}`, agent: false },
      res => {
        let buffer = '';
        res.on('data', chunk => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const eventMatch = frame.match(/^event: (.+)$/m);
            const dataMatch = frame.match(/^data: (.+)$/m);
            if (eventMatch && dataMatch) {
              received.push({ event: eventMatch[1], data: JSON.parse(dataMatch[1]) });
            }
          }
        });
        resolve();
      }
    );
    req.on('error', reject);
    close = () => req.destroy();
  });
  return { received, ready, close: () => close() };
}

function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('waitFor timed out'));
      }
    }, intervalMs);
  });
}

async function main() {
  console.log('\n=== Testing eddie server ===\n');

  let passed = 0;
  let failed = 0;

  // Golden-set for the Range parser: known headers → known byte windows.
  // The suffix form `bytes=-N` (last N bytes) is the one Safari uses to read a
  // trailing MP4 moov atom; a regression here silently breaks media playback.
  if (await test('parseByteRange golden-set: offset, open, and suffix ranges (size=10000)', async () => {
    const S = 10000;
    const cases = [
      ['bytes=0-',       { start: 0,    end: 9999 }], // whole file via open range
      ['bytes=0-499',    { start: 0,    end: 499  }], // first 500
      ['bytes=500-999',  { start: 500,  end: 999  }], // middle window
      ['bytes=500-',     { start: 500,  end: 9999 }], // offset to end
      ['bytes=9500-',    { start: 9500, end: 9999 }], // tail via open range
      ['bytes=-500',     { start: 9500, end: 9999 }], // suffix: LAST 500 bytes
      ['bytes=-6000',    { start: 4000, end: 9999 }], // suffix: LAST 6000 bytes
      ['bytes=-20000',   { start: 0,    end: 9999 }], // suffix larger than file → whole
      ['bytes=-0',       { unsatisfiable: true }],    // zero-length suffix
      ['bytes=10000-',   { unsatisfiable: true }],    // start past EOF
      ['bytes=-',        null],                        // malformed → serve whole (200)
      ['',               null],                        // no Range → serve whole (200)
    ];
    for (const [header, expected] of cases) {
      assert.deepStrictEqual(parseByteRange(header, S), expected, `Range "${header}"`);
    }
    // end clamps to the last byte even when the client over-asks
    assert.deepStrictEqual(parseByteRange('bytes=0-99999', S), { start: 0, end: 9999 });
    // a zero-size resource is never satisfiable via ranges
    assert.strictEqual(parseByteRange('bytes=0-10', 0), null);
  })) passed++; else failed++;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-server-'));
  process.once('exit', () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of ['eddie-outside.txt', 'eddie-outside.html']) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  });
  const artifact = path.join(tmp, 'demo.plan.md');
  fs.writeFileSync(artifact, '# Plan: Demo\n\n## Files to Change\n\n| File | Action |\n|---|---|\n| `a.js` | UPDATE |\n');
  const htmlArtifact = path.join(tmp, 'report.html');
  fs.writeFileSync(htmlArtifact, '<!DOCTYPE html><html><body><h1>Report</h1></body></html>');
  fs.writeFileSync(path.join(tmp, 'style.css'), 'body { color: red }');
  fs.writeFileSync(path.join(tmp, 'clip.mp4'), 'fake-mp4-bytes');
  fs.writeFileSync(path.join(tmp, 'case-study.html'), '<!DOCTYPE html><html><body><h1>Case study</h1></body></html>');
  fs.writeFileSync(path.join(os.tmpdir(), 'eddie-outside.html'), '<html><body>secret</body></html>');
  fs.writeFileSync(path.join(os.tmpdir(), 'eddie-outside.txt'), 'secret');

  const ratingsFile = path.join(tmp, 'taste', 'ratings.jsonl');
  process.env.EDDIE_RATINGS = ratingsFile; // the server's default picks this up
  const store = createSessionStore({ stateDir: path.join(tmp, 'state') });
  let idleFired = false;
  const canvas = createPlanCanvasServer({
    store,
    version: '9.9.9-test',
    heartbeatMs: 25,
    idleTimeoutMs: 0,
    staleNoteMs: 300,
    onIdleShutdown: () => {
      idleFired = true;
    }
  });
  const { port } = await canvas.listen(0);

  let key = null;
  let htmlKey = null;

  if (await test('GET /health identifies the app, version and live-stream ration', async () => {
    const res = await request(port, 'GET', '/health');
    const body = jsonBody(res);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.app, 'eddie');
    assert.strictEqual(body.version, '9.9.9-test');
    // The ration is part of the contract: it is how the CLI (and a human with
    // curl) sees whether canvases are competing for the browser's sockets.
    assert.strictEqual(body.streams, 0);
    assert.ok(Number.isInteger(body.streamBudget) && body.streamBudget > 0, 'streamBudget is a positive integer');
  })) passed++; else failed++;

  // A page that declares itself an app (<meta name="eddie:app">) gets a web app
  // manifest: Chrome installs it as its own window with its own Dock / Cmd+Tab icon.
  if (await test('eddie:app page serves a manifest with its own icons; a plain page has none', async () => {
    const appFile = path.join(tmp, 'pult-app.html');
    fs.writeFileSync(appFile, '<!DOCTYPE html><html><head><meta name="eddie:app" content="Пульт &amp; co">'
      + '<meta name="eddie:app-icon" content="icon.png"><meta name="eddie:app-icon-maskable" content="icon-m.png">'
      + '</head><body>x</body></html>');
    const k = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: appFile } })).key;
    const page = (await request(port, 'GET', `/canvas/${k}`)).body;
    assert.ok(page.includes(`<link rel="manifest" href="/manifest/${k}.webmanifest">`), 'manifest link');
    assert.ok(page.includes(`<link rel="icon" href="/artifact/${k}/icon.png">`), 'own favicon');
    const res = await request(port, 'GET', `/manifest/${k}.webmanifest`);
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.headers['content-type'], /manifest\+json/);
    const m = jsonBody(res);
    assert.strictEqual(m.name, 'Пульт & co');
    assert.strictEqual(m.start_url, `/canvas/${k}`);
    assert.strictEqual(m.id, `/canvas/${k}`);
    assert.strictEqual(m.display, 'standalone');
    assert.deepStrictEqual(m.icons.map(i => [i.src, i.purpose]),
      [[`/artifact/${k}/icon.png`, 'any'], [`/artifact/${k}/icon-m.png`, 'maskable']]);

    const plainKey = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: htmlArtifact } })).key;
    assert.ok(!(await request(port, 'GET', `/canvas/${plainKey}`)).body.includes('rel="manifest"'), 'plain page: no manifest');
    assert.strictEqual((await request(port, 'GET', `/manifest/${plainKey}.webmanifest`)).statusCode, 404);
  })) passed++; else failed++;

  if (await test('requests with a non-loopback Host header are rejected', async () => {
    const res = await request(port, 'GET', '/health', { headers: { host: 'evil.example.com' } });
    assert.strictEqual(res.statusCode, 403);
  })) passed++; else failed++;

  if (await test('requests with a cross-site Origin are rejected', async () => {
    const res = await request(port, 'POST', '/shutdown', { headers: { origin: 'https://evil.example.com' } });
    assert.strictEqual(res.statusCode, 403);
  })) passed++; else failed++;

  if (await test('POST /api/sessions opens a session for an existing artifact', async () => {
    const res = await request(port, 'POST', '/api/sessions', { body: { file: artifact } });
    assert.strictEqual(res.statusCode, 200);
    const body = jsonBody(res);
    assert.strictEqual(body.status, 'open');
    assert.match(body.key, /^[a-f0-9]{12}$/);
    key = body.key;
  })) passed++; else failed++;

  if (await test('POST /api/sessions 404s for a missing artifact', async () => {
    const res = await request(port, 'POST', '/api/sessions', { body: { file: path.join(tmp, 'nope.md') } });
    assert.strictEqual(res.statusCode, 404);
  })) passed++; else failed++;

  // The duplicate-tab guard: `open` must know whether a tab already shows this
  // page. A visible tab holds a stream; a background tab is parked (no stream)
  // and only pings — both count. A closed tab says goodbye and stops counting.
  if (await test('POST /api/sessions reports liveTab: stream or parked ping counts, a closed tab does not', async () => {
    const live = async () => jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: artifact } })).liveTab;
    assert.strictEqual(await live(), false, 'no tab yet');
    const sse = openSse(port, key);
    await sse.ready;
    assert.strictEqual(await live(), true, 'visible tab with a stream');
    sse.close();
    await waitFor(() => canvas.presenceFor(key) && !canvas.hasLiveTab(key));
    assert.strictEqual(await live(), false, 'stream dropped, no ping');
    assert.strictEqual((await request(port, 'GET', `/health?tab=${key}`)).statusCode, 200);
    assert.strictEqual(await live(), true, 'parked tab pinging');
    assert.strictEqual((await request(port, 'POST', `/api/session/${key}/gone`)).statusCode, 200);
    assert.strictEqual(await live(), false, 'tab closed');
  })) passed++; else failed++;

  if (await test('GET /canvas/:key serves the Eddie chrome with CSP', async () => {
    const res = await request(port, 'GET', `/canvas/${key}`);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.headers['content-security-policy'].includes("default-src 'self'"));
    assert.ok(res.body.includes('<title>demo.plan.md · Eddie</title>'), 'canvas title includes brand');
    assert.ok(res.body.includes('<span class="name">Eddie</span>'), 'brand name is Eddie');
    assert.ok(res.body.includes('pc-session'));
    assert.ok(res.body.includes('data-i18n="approve"'));
    assert.ok(!res.body.includes('id="changes"'), 'request-changes button removed from chrome UI');
    assert.ok(!res.body.includes('data-i18n="requestChanges"'), 'requestChanges i18n key no longer rendered');
    assert.ok(res.body.includes('sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"'));
    assert.ok(res.body.includes('id="tasks"'));
    assert.ok(res.body.includes('data-i18n="tasksHeader"'));
    assert.ok(res.body.includes('id="panelBtn"'), 'panel collapse toggle present in the header');
    assert.ok(res.body.includes('id="blankOverlay"'), 'blank-iframe recovery overlay present in the frame');
    assert.ok(res.body.includes('id="blankReload"'), 'blank-iframe recovery reload button present');
    assert.ok(res.body.includes('data-i18n="blankTitle"'), 'recovery overlay uses i18n title');
    assert.ok(res.body.includes('id="downloadBtn"'), 'live-edit download button present');
    assert.ok(res.body.includes('id="saveStatus"'), 'live-edit save status present');
    assert.ok(/"editable":\s*false/.test(res.body), 'markdown session is not editable in the bootstrap');
  })) passed++; else failed++;

  if (await test('markdown artifacts render in the Eddie plan template with the SDK', async () => {
    const res = await request(port, 'GET', `/artifact/${key}/`);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.includes('<h1 id="plan-demo">'));
    assert.ok(res.body.includes('<table>'));
    assert.ok(res.body.includes('<script src="/sdk.js">'));
    // The artifact's own inline scripts run; the header adds the clickjacking
    // guard and the iframe's sandbox (F16: a copy in its own tab stays sandboxed).
    assert.strictEqual(res.headers['content-security-policy'], "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'");
    // No diagram in this plan → no Mermaid loader shipped.
    assert.ok(!res.body.includes('mermaid.run'));
  })) passed++; else failed++;

  if (await test('frame-ancestors clickjacking guard is present on every HTML response', async () => {
    const canvasRes = await request(port, 'GET', `/canvas/${key}`);
    assert.ok(
      canvasRes.headers['content-security-policy'].includes("frame-ancestors 'self'"),
      '/canvas/:key (csp:true path) must include frame-ancestors'
    );
    const artifactRes = await request(port, 'GET', `/artifact/${key}/`);
    assert.strictEqual(
      artifactRes.headers['content-security-policy'],
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'",
      '/artifact/:key/ must send frame-ancestors and the sandbox'
    );
    const listRes = await request(port, 'GET', '/');
    assert.ok(
      listRes.headers['content-security-policy'].includes("frame-ancestors 'self'"),
      'GET / (session list, csp:true path) must include frame-ancestors'
    );
  })) passed++; else failed++;

  if (await test('a plan containing ```mermaid serves the themed Mermaid loader', async () => {
    const diagram = path.join(tmp, 'flow.plan.md');
    fs.writeFileSync(diagram, '# Flow\n\n```mermaid\nflowchart LR\n  A --> B\n```\n');
    const opened = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: diagram } }));
    const res = await request(port, 'GET', `/artifact/${opened.key}/`);
    assert.ok(res.body.includes('<pre class="mermaid">'), 'diagram container present');
    assert.ok(res.body.includes('mermaid.run'), 'loader injected');
    assert.ok(res.body.includes("securityLevel: 'strict'"), 'sanitizing config present');
    await request(port, 'POST', '/api/end', { body: { file: diagram } });
  })) passed++; else failed++;

  if (await test('HTML artifacts pass through with the SDK injected before </body>', async () => {
    const open = await request(port, 'POST', '/api/sessions', { body: { file: htmlArtifact } });
    htmlKey = jsonBody(open).key;
    const res = await request(port, 'GET', `/artifact/${htmlKey}/`);
    assert.ok(res.body.includes('<h1>Report</h1>'));
    assert.ok(res.body.includes('<script src="/sdk.js"></script>\n</body>'));
  })) passed++; else failed++;

  if (await test('POST /save writes edited HTML back to disk; markdown refused; empty body rejected', async () => {
    const edited = '<!DOCTYPE html><html><body><h1>Edited in canvas</h1><p>live edit saved</p></body></html>';
    const save = await request(port, 'POST', `/api/session/${htmlKey}/save`, { body: { html: edited } });
    assert.strictEqual(save.statusCode, 200, 'save returns 200');
    assert.strictEqual(fs.readFileSync(htmlArtifact, 'utf8'), edited, 'file on disk reflects the edit');
    const md = await request(port, 'POST', `/api/session/${key}/save`, { body: { html: '<h1>x</h1>' } });
    assert.strictEqual(md.statusCode, 409, 'markdown artifact save is refused (not round-trippable)');
    const bad = await request(port, 'POST', `/api/session/${htmlKey}/save`, { body: {} });
    assert.strictEqual(bad.statusCode, 400, 'missing html is rejected');
  })) passed++; else failed++;

  if (await test('sibling assets are served, traversal is blocked', async () => {
    const ok = await request(port, 'GET', `/artifact/${key}/style.css`);
    assert.strictEqual(ok.statusCode, 200);
    assert.ok(ok.body.includes('color: red'));
    const escape = await request(port, 'GET', `/artifact/${key}/..%2Feddie-outside.txt`);
    assert.strictEqual(escape.statusCode, 403);
  })) passed++; else failed++;

  if (await test('sibling video assets are served with a playable content-type', async () => {
    const res = await request(port, 'GET', `/artifact/${key}/clip.mp4`);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['content-type'], 'video/mp4');
    assert.strictEqual(res.headers['accept-ranges'], 'bytes', 'full responses advertise range support');
  })) passed++; else failed++;

  // A link inside the artifact (cases.html -> case-study.html) navigates the
  // iframe to a sibling page: it must get the same beacon + SDK as the root, or
  // annotations and the ready signal die on the nested page.
  if (await test('sibling .html pages get the beacon and SDK injected; traversal still 403', async () => {
    const res = await request(port, 'GET', `/artifact/${htmlKey}/case-study.html`);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(/text\/html/.test(res.headers['content-type']));
    assert.ok(res.body.includes('<h1>Case study</h1>'));
    assert.ok(res.body.includes('<script src="/sdk.js"></script>\n</body>'), 'sdk tag before </body>');
    assert.ok(res.body.includes('pc:alive'), 'early beacon present');
    assert.ok(/^\s*(<!doctype[^>]*>)?<script data-eddie="storage">\(\(\)=>\{const ok=n=>/i.test(res.body), 'storage stand-in comes before any script of the page');
    for (const pre of ['<!-- generated -->\n', '<?xml version="1.0"?>']) {
      const out = require('../lib/server').injectSdk(`${pre}<!DOCTYPE html><html><head><script>x()</script></head><body></body></html>`);
      assert.ok(out.startsWith(`${pre}<!DOCTYPE html><script data-eddie="storage">(()=>{const ok=`), `stand-in must stay after the doctype behind ${JSON.stringify(pre)}`);
    }
    const t0 = Date.now(); // a run of comments once backtracked for minutes
    require('../lib/server').injectSdk('<!--a-->\n<html><body>' + '<!--b-->'.repeat(2000) + '</body></html>');
    require('../lib/server').injectSdk('<!--a-->'.repeat(2000) + '<p>no doctype</p>');
    assert.ok(Date.now() - t0 < 500, `injectSdk took ${Date.now() - t0}ms on comment runs`);
    const escape = await request(port, 'GET', `/artifact/${htmlKey}/..%2Feddie-outside.html`);
    assert.strictEqual(escape.statusCode, 403, 'html outside the artifact dir stays forbidden');
    const css = await request(port, 'GET', `/artifact/${htmlKey}/style.css`);
    assert.ok(!css.body.includes('/sdk.js'), 'non-html assets are never injected');
  })) passed++; else failed++;

  // clip.mp4 body is the 14-byte string 'fake-mp4-bytes' (indices 0..13).
  if (await test('sibling media honours byte ranges: offset, open, and suffix all stream the right bytes', async () => {
    const head = await request(port, 'GET', `/artifact/${key}/clip.mp4`, { headers: { range: 'bytes=0-3' } });
    assert.strictEqual(head.statusCode, 206, 'a byte range yields 206 Partial Content');
    assert.strictEqual(head.headers['content-range'], 'bytes 0-3/14');
    assert.strictEqual(head.headers['content-length'], '4');
    assert.strictEqual(head.body, 'fake');

    const suffix = await request(port, 'GET', `/artifact/${key}/clip.mp4`, { headers: { range: 'bytes=-4' } });
    assert.strictEqual(suffix.statusCode, 206, 'suffix range (last N bytes) must not 416');
    assert.strictEqual(suffix.headers['content-range'], 'bytes 10-13/14');
    assert.strictEqual(suffix.body, 'ytes', 'suffix range returns the LAST 4 bytes, not a middle window');

    const open = await request(port, 'GET', `/artifact/${key}/clip.mp4`, { headers: { range: 'bytes=5-' } });
    assert.strictEqual(open.statusCode, 206);
    assert.strictEqual(open.headers['content-range'], 'bytes 5-13/14');
    assert.strictEqual(open.body, 'mp4-bytes');

    const bad = await request(port, 'GET', `/artifact/${key}/clip.mp4`, { headers: { range: 'bytes=99-200' } });
    assert.strictEqual(bad.statusCode, 416, 'a range starting past EOF is unsatisfiable');
    assert.strictEqual(bad.headers['content-range'], 'bytes */14');
  })) passed++; else failed++;

  // --- white-screen regression gate (round 4: systemic fix) -----------------
  // The reviewer-facing bug: heavy artifacts painted a bare WHITE frame for
  // seconds (or forever, when the engine wedged the sandboxed iframe) because
  // the iframe background was #fff and nothing signalled "still loading".
  // Gate 1: the canvas never paints white — iframe bg follows the theme.
  if (await test('canvas.css paints the frame with the theme surface, never bare white', async () => {
    const res = await request(port, 'GET', '/canvas.css');
    assert.strictEqual(res.statusCode, 200);
    assert.ok(
      !res.body.includes('.frame iframe{width:100%;height:100%;border:0;background:#fff}'),
      'iframe must not hardcode #fff (the white screen itself)'
    );
    assert.ok(
      res.body.includes('.frame iframe{width:100%;height:100%;border:0;background:var(--bg2)}'),
      'iframe background must follow the canvas surface color'
    );
    assert.ok(res.body.includes('#veilMeta'), 'loading veil meta (size / elapsed) styled');
    assert.ok(res.body.includes('.veil.show'), 'veil visibility state styled');
  })) passed++; else failed++;

  // Gate 2: the chrome ships a visible loading veil until the artifact signals ready.
  if (await test('canvas chrome shows a loading veil until pc:ready (no silent white)', async () => {
    const res = await request(port, 'GET', `/canvas/${key}`);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.includes('id="loadVeil"'), 'veil element present in the frame');
    assert.ok(/id="loadVeil"[^>]*class="[^"]*\bshow\b/.test(res.body), 'veil starts visible (covers the parse window)');
    assert.ok(res.body.includes('data-i18n="veilLoading"'), 'veil label is localized');
    const client = await request(port, 'GET', '/client.js');
    assert.ok(client.body.includes('function showVeil'), 'client can raise the veil');
    assert.ok(client.body.includes('function hideVeil'), 'client can drop the veil');
    assert.ok(
      /msg\.type === 'pc:ready'[\s\S]{0,500}?hideVeil\(\)/.test(client.body),
      'a ready signal from the artifact drops the veil'
    );
    assert.ok(
      /function reloadArtifact[\s\S]{0,300}?showVeil\(\)/.test(client.body),
      'every reload raises the veil again while the fresh iframe parses'
    );
    assert.ok(client.body.includes('drawVeilMeta'), 'veil meta renderer present');
    assert.ok(client.body.includes("secs >= 3"), 'veil shows a still-loading elapsed counter after 3 s');
  })) passed++; else failed++;

  // Gate 3: self-heal reloads revalidate instead of re-downloading megabytes.
  if (await test('artifact document supports ETag revalidation (304 on unchanged)', async () => {
    const first = await request(port, 'GET', `/artifact/${htmlKey}/`);
    assert.strictEqual(first.statusCode, 200);
    const etag = first.headers.etag;
    assert.ok(etag, 'first response carries an ETag');
    assert.strictEqual(first.headers['cache-control'], 'no-cache', 'stored-but-revalidated, not no-store');
    const again = await request(port, 'GET', `/artifact/${htmlKey}/`, { headers: { 'if-none-match': etag } });
    assert.strictEqual(again.statusCode, 304, 'unchanged artifact revalidates to 304');
    assert.strictEqual(again.body, '', '304 carries no body');
    // A real content change must produce a new ETag and a full 200.
    fs.appendFileSync(htmlArtifact, '<p>appended</p>');
    const changed = await request(port, 'GET', `/artifact/${htmlKey}/`, { headers: { 'if-none-match': etag } });
    assert.strictEqual(changed.statusCode, 200, 'changed artifact is served in full');
    assert.notStrictEqual(changed.headers.etag, etag, 'new content, new ETag');
    assert.ok(changed.body.includes('<p>appended</p>'));
  })) passed++; else failed++;

  // Gate 4: next time a browser whites out, the server log holds the trace
  // (per convention: every recurring complaint leaves an instrument behind).
  if (await test('artifact document GETs leave a timed access line in the server log', async () => {
    const lines = [];
    const logStore = createSessionStore({ stateDir: path.join(tmp, 'state-log') });
    const logged = createPlanCanvasServer({
      store: logStore,
      version: '9.9.9-test',
      idleTimeoutMs: 0,
      log: l => lines.push(l)
    });
    const { port: logPort } = await logged.listen(0);
    try {
      const opened = jsonBody(await request(logPort, 'POST', '/api/sessions', { body: { file: htmlArtifact } }));
      const restarted = await request(logPort, 'GET', `/artifact/${opened.key}/`);
      // Same file, same version, another server run: a fix shipped without a
      // version bump must not hide behind the browser's cached copy (304).
      const main = await request(port, 'GET', `/artifact/${htmlKey}/`);
      assert.notStrictEqual(restarted.headers.etag, main.headers.etag, 'a new server run must not reuse ETags');
      assert.ok(
        lines.some(l => l.includes('/artifact/') && l.includes(opened.key)),
        `expected an artifact access line, got: ${JSON.stringify(lines)}`
      );
      const hit = lines.find(l => l.includes(`/artifact/${opened.key}`));
      assert.ok(/\d+(\.\d+)?ms/.test(hit), 'access line includes duration');
      assert.ok(/\d+(\.\d+)?(KB|MB|B)\b/i.test(hit), 'access line includes payload size');
    } finally {
      await logged.close().catch(() => {});
    }
  })) passed++; else failed++;

  if (await test('static chrome assets are served', async () => {
    for (const asset of ['/canvas.css', '/client.js', '/sdk.js']) {
      const res = await request(port, 'GET', asset);
      assert.strictEqual(res.statusCode, 200, `${asset} should be 200`);
    }
  })) passed++; else failed++;

  if (await test('change-highlighting protocol is wired into the served SDK and chrome client', async () => {
    const sdk = await request(port, 'GET', '/sdk.js');
    assert.ok(sdk.body.includes('pc:collect-blocks'), 'sdk.js should handle pc:collect-blocks');
    assert.ok(sdk.body.includes('pc:set-baseline'), 'sdk.js should handle pc:set-baseline');
    assert.ok(sdk.body.includes('pc-changed'), 'sdk.js should define the pc-changed highlight class');
    assert.ok(sdk.body.includes('pc:toggle-panel'), 'sdk.js should forward Cmd/Ctrl+B as pc:toggle-panel');
    const client = await request(port, 'GET', '/client.js');
    assert.ok(client.body.includes('eddie:baseline:'), 'client.js should key the baseline snapshot in sessionStorage');
  })) passed++; else failed++;

  if (await test('client.js blank-iframe recovery: visible overlay, fresh-iframe reload, coalesced reloads', async () => {
    const client = await request(port, 'GET', '/client.js');
    assert.ok(client.body.includes('showBlankOverlay'), 'watchdog give-up must surface a visible recovery overlay, not just a console warning');
    assert.ok(client.body.includes("createElement('iframe')"), 'reloadArtifact must recreate the iframe element (Safari wedges a src-swapped sandboxed frame blank)');
    assert.ok(client.body.includes('replaceWith'), 'reload must swap in the fresh iframe node');
    assert.ok(client.body.includes('requestReload'), 'reload triggers must be coalesced to avoid src churn wedging the frame');
  })) passed++; else failed++;

  if (await test('live-edit wiring present in client.js and sdk.js', async () => {
    const client = await request(port, 'GET', '/client.js');
    assert.ok(client.body.includes("'pc:set-editable'"), 'chrome must tell the iframe when it is editable');
    assert.ok(client.body.includes('scheduleSave'), 'chrome must debounce edits into a save');
    assert.ok(client.body.includes("/save'") || client.body.includes("/save',") || client.body.includes("+ '/save'"), 'chrome must POST edits to the /save endpoint');
    assert.ok(client.body.includes('downloadClean'), 'chrome must offer a clean download');
    const sdk = await request(port, 'GET', '/sdk.js');
    assert.ok(sdk.body.includes('enableEditing'), 'sdk must make blocks editable');
    assert.ok(sdk.body.includes("'pc:save'"), 'sdk must post edits back to the chrome');
    assert.ok(sdk.body.includes('cleanHtml'), 'sdk must serialise a clean copy (Eddie markup stripped)');
    assert.ok(sdk.body.includes("removeAttribute('contenteditable')"), 'clean copy must drop the editing attributes');
  })) passed++; else failed++;

  if (await test('client.js rejects iframe-sourced verdict items (anti-spoofing guard)', async () => {
    const client = await request(port, 'GET', '/client.js');
    assert.ok(
      client.body.includes("QUEUEABLE_KINDS = new Set(['annotation', 'edit', 'chat'])"),
      'client.js should only accept annotation/edit/chat items from the iframe, never verdict'
    );
    assert.ok(!client.body.includes("item.kind === 'verdict'"), 'renderQueue must not special-case verdict pills anymore');
  })) passed++; else failed++;

  if (await test('await with timeoutMs returns waiting when idle', async () => {
    const res = await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=50`);
    assert.strictEqual(jsonBody(res).status, 'waiting');
  })) passed++; else failed++;

  if (await test('await returns missing for files without a session', async () => {
    const res = await request(port, 'GET', `/api/await?file=${encodeURIComponent(path.join(tmp, 'other.md'))}`);
    assert.strictEqual(jsonBody(res).status, 'missing');
  })) passed++; else failed++;

  if (await test('browser feedback wakes a blocking await; presence transitions', async () => {
    const sse = openSse(port, key);
    await sse.ready;
    const awaitPromise = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    await waitFor(() => sse.received.some(e => e.event === 'presence' && e.data.state === 'listening'));

    const post = await request(port, 'POST', `/api/session/${key}/feedback`, {
      body: {
        items: [
          { kind: 'annotation', text: 'tighten this', anchor: { selector: 'h2:nth-of-type(1)', tag: 'h2', snippet: 'Files to Change' } },
          { kind: 'verdict', verdict: 'request-changes' }
        ]
      }
    });
    assert.strictEqual(jsonBody(post).accepted, 2);

    const result = jsonBody(await awaitPromise);
    assert.strictEqual(result.status, 'feedback');
    assert.strictEqual(result.items.length, 2);
    assert.strictEqual(result.items[0].anchor.selector, 'h2:nth-of-type(1)');
    assert.strictEqual(result.items[1].verdict, 'request-changes');

    await waitFor(() => sse.received.some(e => e.event === 'presence' && e.data.state === 'working'));
    await waitFor(() => sse.received.some(e => e.event === 'chat-sync' && e.data.chat.length === 2));

    // A one-shot handler (launchd, timeoutMs=0) never long-polls again: closing the last task must end "working",
    // or the page says "agent thinking…" forever (17.11, stray-notes page).
    const res = await request(port, 'POST', `/api/session/${key}/resolve`,
      { body: { resolutions: [{ id: result.items[0].id, status: 'done' }] } });
    assert.strictEqual(jsonBody(res).updated, 1);
    await waitFor(() => sse.received.filter(e => e.event === 'presence').pop().data.state === 'waiting');
    sse.close();
  })) passed++; else failed++;

  if (await test('courier pulse: no agent on the page, but a fresh courier file says notes get delivered', async () => {
    // 18.11, owner: "why is no agent on duty on this page?" — one was, the chip just did not know
    const pulse = path.join(tmp, 'courier');
    const solo = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0, courierFile: pulse });
    assert.strictEqual(solo.presenceFor(key), 'waiting'); // no pulse file
    fs.writeFileSync(pulse, '');
    assert.strictEqual(solo.presenceFor(key), 'courier');
    const old = (Date.now() - 11 * 60000) / 1000;
    fs.utimesSync(pulse, old, old);
    assert.strictEqual(solo.presenceFor(key), 'waiting'); // no pulse for 10 min: courier is down, say so
  })) passed++; else failed++;

  if (await test('note trail: presence carries the count of untaken notes, taking them zeroes it', async () => {
    // 18.11, owner: "don't post 'seen it, will carry' in chat — a status bar": the strip reads this count
    const solo = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
    store.takeFeedback(key);
    assert.strictEqual(solo.presencePayload(key).pending, 0);
    store.queueFeedback(key, [{ kind: 'chat', text: 'trail' }]);
    assert.strictEqual(solo.presencePayload(key).pending, 1);
    store.takeFeedback(key);
    assert.strictEqual(solo.presencePayload(key).pending, 0);
  })) passed++; else failed++;

  if (await test('agent took notes and vanished: new untaken notes turn "thinking" into "not connected"', async () => {
    // 16.11, post-editor page: chip said "agent thinking…", the agent was long gone, fresh notes sat 10 minutes
    await request(port, 'POST', `/api/session/${key}/feedback`, { body: { items: [{ kind: 'chat', text: 'one' }] } });
    // one-shot taker that never comes back and never resolves
    const ones = await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=0`);
    assert.strictEqual(jsonBody(ones).status, 'feedback');
    assert.strictEqual(canvas.presenceFor(key), 'working');
    const sse = openSse(port, key);
    await sse.ready;
    await request(port, 'POST', `/api/session/${key}/feedback`, { body: { items: [{ kind: 'chat', text: 'two' }] } });
    assert.strictEqual(canvas.presenceFor(key), 'working'); // fresh note: the agent may still pick it up
    await waitFor(() => sse.received.filter(e => e.event === 'presence').pop()?.data.state === 'waiting');
    assert.strictEqual(canvas.presenceFor(key), 'waiting');
    const back = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=0`));
    assert.strictEqual(back.status, 'feedback'); // the agent came back after all: it's working again
    assert.strictEqual(canvas.presenceFor(key), 'working');
    sse.close();
  })) passed++; else failed++;

  if (await test('annotation from a nested page carries anchor.page through to await', async () => {
    const awaitPromise = request(port, 'GET', `/api/await?file=${encodeURIComponent(htmlArtifact)}`);
    const post = await request(port, 'POST', `/api/session/${htmlKey}/feedback`, {
      body: { items: [
        { kind: 'annotation', text: 'fix this', anchor: { selector: 'h1', tag: 'h1', snippet: 'Case study', page: 'case-study.html' } },
        { kind: 'edit', text: '', edit: { before: 'a', after: 'b' }, anchor: { selector: 'h1', tag: 'text', snippet: 'a', page: 'case-study.html' } },
        { kind: 'annotation', text: 'root page', anchor: { selector: 'h1', tag: 'h1', snippet: 'Report' } }
      ] }
    });
    assert.strictEqual(jsonBody(post).accepted, 3);
    const result = jsonBody(await awaitPromise);
    assert.strictEqual(result.items[0].anchor.page, 'case-study.html');
    assert.strictEqual(result.items[1].anchor.page, 'case-study.html');
    assert.ok(!('page' in result.items[2].anchor), 'root page annotations carry no page field');
    const sdk = await request(port, 'GET', '/sdk.js');
    assert.ok(sdk.body.includes('location.pathname'), 'sdk derives the page from its own URL');
    // A nested page must never save over the root file or reuse the root's change baseline.
    assert.ok(sdk.body.includes('editable = Boolean(msg.editable) && !page'), 'live edit is off on a nested page');
    assert.ok(/'pc:set-baseline' && !page/.test(sdk.body), 'root baseline is not applied to a nested page');
    assert.ok(/'pc:collect-blocks' && !page/.test(sdk.body), 'nested page never overwrites the root baseline');
  })) passed++; else failed++;

  if (await test('rating: delivered via await, journaled to EDDIE_RATINGS, read back per subject', async () => {
    const awaitPromise = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    const post = await request(port, 'POST', `/api/session/${key}/feedback`, {
      body: { items: [
        { kind: 'rating', score: 8, subject: 'brutalism', text: 'сильная типографика' },
        { kind: 'rating', score: 3, text: '' }
      ] }
    });
    assert.strictEqual(post.statusCode, 200);
    assert.strictEqual(jsonBody(post).accepted, 2);

    const result = jsonBody(await awaitPromise);
    assert.strictEqual(result.status, 'feedback');
    const [r1, r2] = result.items;
    assert.strictEqual(r1.kind, 'rating');
    assert.strictEqual(r1.score, 8);
    assert.strictEqual(r1.subject, 'brutalism');
    assert.strictEqual(r1.comment, 'сильная типографика');
    assert.strictEqual(r1.file, fs.realpathSync(artifact));
    assert.ok(r1.ts, 'rating carries ts');
    assert.strictEqual(r2.subject, 'demo.plan.md', 'no subject → the open file');
    assert.ok(!store.get(key).tasks.some(t => t.kind === 'rating'), 'ratings are not tasks to --resolve');

    const lines = fs.readFileSync(ratingsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(lines.length, 2);
    assert.deepStrictEqual(Object.keys(lines[0]).sort(), ['comment', 'file', 'prompt', 'score', 'skill', 'subject', 'ts']);
    assert.strictEqual(lines[0].skill, null, 'no declared skill → honest null in the journal');
    assert.strictEqual(lines[0].score, 8);
    assert.strictEqual(lines[1].subject, 'demo.plan.md');

    // re-rate: latest wins in the read-back
    await request(port, 'POST', `/api/session/${key}/feedback`, { body: { items: [{ kind: 'rating', score: 10, subject: 'brutalism' }] } });
    const back = jsonBody(await request(port, 'GET', `/api/session/${key}/ratings`));
    assert.strictEqual(back.ratings.brutalism.score, 10);
    assert.strictEqual(back.ratings['demo.plan.md'].score, 3);
    assert.strictEqual(fs.readFileSync(ratingsFile, 'utf8').trim().split('\n').length, 3, 'journal is append-only');
    await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=0`); // drain
  })) passed++; else failed++;

  if (await test('rating: declared design skill + prompt ride along to the agent and the journal', async () => {
    const awaitPromise = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    const prompt = 'Скилл: bolder\nКомпозиция: один гигантский KPI на весь экран';
    await request(port, 'POST', `/api/session/${key}/feedback`, {
      body: { items: [{ kind: 'rating', score: 6, subject: 'v2', skill: '  bolder ', prompt, text: '' }] }
    });
    const [item] = jsonBody(await awaitPromise).items;
    assert.strictEqual(item.skill, 'bolder');
    assert.strictEqual(item.prompt, prompt);
    const last = JSON.parse(fs.readFileSync(ratingsFile, 'utf8').trim().split('\n').pop());
    assert.strictEqual(last.skill, 'bolder');
    assert.strictEqual(last.prompt, prompt);
    assert.strictEqual(last.subject, 'v2');
  })) passed++; else failed++;

  if (await test('rating: score outside integer 1-10 is a 400 and never journaled', async () => {
    const before = fs.readFileSync(ratingsFile, 'utf8');
    for (const score of [0, 11, 7.5, '8', null, undefined, -1]) {
      const res = await request(port, 'POST', `/api/session/${key}/feedback`, {
        body: { items: [{ kind: 'chat', text: 'rides along' }, { kind: 'rating', score, subject: 'x' }] }
      });
      assert.strictEqual(res.statusCode, 400, `score ${JSON.stringify(score)}`);
    }
    assert.strictEqual(fs.readFileSync(ratingsFile, 'utf8'), before);
    const idle = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=0`));
    assert.strictEqual(idle.status, 'waiting', 'rejected batch queued nothing');
  })) passed++; else failed++;

  if (await test('rating bar is wired: strip above the document, SDK reports data-eddie-subject', async () => {
    const canvasPage = await request(port, 'GET', `/canvas/${key}`);
    assert.ok(canvasPage.body.indexOf('id="rateBar"') < canvasPage.body.indexOf('class="layout"'), 'strip sits above the layout, outside the panel');
    assert.strictEqual((canvasPage.body.match(/class="rb-score"/g) || []).length, 10);
    const sdk = await request(port, 'GET', '/sdk.js');
    assert.ok(sdk.body.includes("attributeFilter: ['data-eddie-subject', 'data-eddie-skill', 'data-eddie-prompt']"));
    assert.ok(sdk.body.includes('eddie:design-skill') && sdk.body.includes('eddie:design-prompt'), 'SDK reads the declared design meta');
    assert.ok(canvasPage.body.indexOf('id="rateDesign"') > canvasPage.body.indexOf('id="rateBar"'), 'skill chip lives in the strip');
    assert.ok(canvasPage.body.includes('id="ratePrompt"'), 'prompt drawer present');
    assert.ok(sdk.body.includes("type: 'pc:subject'"));
    const client = await request(port, 'GET', '/client.js');
    assert.ok(client.body.includes("msg.type === 'pc:subject'"));
  })) passed++; else failed++;

  if (await test('long-poll heartbeat whitespace arrives before the payload', async () => {
    const chunks = [];
    const done = new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: `/api/await?file=${encodeURIComponent(artifact)}`, agent: false },
        res => {
          res.on('data', chunk => chunks.push(chunk.toString()));
          res.on('end', resolve);
        }
      );
      req.on('error', reject);
    });
    // Heartbeats tick every 25ms in this test server; wait for a few first.
    await waitFor(() => chunks.join('').length >= 3);
    assert.ok(/^\s+$/.test(chunks.join('')), 'expected only whitespace before payload');
    await request(port, 'POST', `/api/session/${key}/feedback`, { body: { items: [{ kind: 'chat', text: 'wake up' }] } });
    await done;
    const full = chunks.join('');
    assert.strictEqual(JSON.parse(full.trim()).status, 'feedback');
  })) passed++; else failed++;

  if (await test('agent reply lands in the chat via SSE chat-sync', async () => {
    const sse = openSse(port, key);
    await sse.ready;
    const res = await request(port, 'POST', `/api/session/${key}/reply`, { body: { text: 'reworked, please re-check' } });
    assert.strictEqual(jsonBody(res).status, 'sent');
    await waitFor(() =>
      sse.received.some(
        e => e.event === 'chat-sync' && e.data.chat.some(m => m.role === 'agent' && m.text.includes('reworked'))
      )
    );
    sse.close();
  })) passed++; else failed++;

  if (await test('live reload: editing the artifact emits an SSE reload event', async () => {
    const sse = openSse(port, key);
    await sse.ready;
    fs.appendFileSync(artifact, '\n## Addendum\n');
    await waitFor(() => sse.received.some(e => e.event === 'reload'), { timeoutMs: 4000 });
    sse.close();
  })) passed++; else failed++;

  // Live feed (spec 2026-11-18, E1): X.feed.json beside X.html is a stream of
  // card updates for the open page — an SSE `feed`, never a reload.
  const feedPage = path.join(tmp, 'pult.html');
  const feedFile = path.join(tmp, 'pult.feed.json');
  fs.writeFileSync(feedPage, '<!DOCTYPE html><html><body><h1>Pult</h1></body></html>');
  const feedKey = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: feedPage } })).key;
  await new Promise(r => setTimeout(r, 500)); // macOS replays the page's own creation to a fresh watcher

  if (await test('feed: writing X.feed.json emits SSE feed with its content and no reload', async () => {
    const sse = openSse(port, feedKey);
    await sse.ready;
    fs.writeFileSync(feedFile, JSON.stringify({ base: 'b1', posts: [{ id: 'A|-' }] }));
    await waitFor(() => sse.received.some(e => e.event === 'feed'), { timeoutMs: 4000 });
    await new Promise(r => setTimeout(r, 400)); // a reload would have landed by now
    assert.deepStrictEqual(sse.received.find(e => e.event === 'feed').data, { base: 'b1', posts: [{ id: 'A|-' }] });
    assert.ok(!sse.received.some(e => e.event === 'reload'), 'feed write must not reload the page');
    sse.close();
  })) passed++; else failed++;

  if (await test('feed: broken JSON is skipped, writing X.html still reloads', async () => {
    const sse = openSse(port, feedKey);
    await sse.ready;
    await waitFor(() => sse.received.some(e => e.event === 'feed')); // current feed on connect
    const before = sse.received.length;
    fs.writeFileSync(feedFile, '{"base": "b2", "posts": [');
    await new Promise(r => setTimeout(r, 500));
    assert.deepStrictEqual(sse.received.slice(before).map(e => e.event), [], 'broken feed must not reach the page');
    fs.appendFileSync(feedPage, '\n<!-- rebuilt -->');
    await waitFor(() => sse.received.some(e => e.event === 'reload'), { timeoutMs: 4000 });
    sse.close();
  })) passed++; else failed++;

  if (await test('feed: a new stream gets the current feed on connect', async () => {
    fs.writeFileSync(feedFile, JSON.stringify({ base: 'b3', posts: [] }));
    await new Promise(r => setTimeout(r, 300));
    const sse = openSse(port, feedKey);
    await sse.ready;
    await waitFor(() => sse.received.some(e => e.event === 'feed'));
    assert.strictEqual(sse.received.find(e => e.event === 'feed').data.base, 'b3');
    sse.close();
  })) passed++; else failed++;

  // E2: page storage survives the iframe being recreated — the server writes
  // what the page saved straight into the stand-in it serves.
  if (await test('storage: saved values are seeded into the stand-in, per page, capped at 64 KB', async () => {
    const save = (k, body) => request(port, 'POST', `/api/session/${k}/storage`, { body });
    const ok = await save(feedKey, { localStorage: { theme: 'dark' }, sessionStorage: { 'filt:/p': 'harness' } });
    assert.strictEqual(ok.statusCode, 200);
    const page = (await request(port, 'GET', `/artifact/${feedKey}/`)).body;
    const shim = page.slice(0, page.indexOf('</script>'));
    assert.ok(shim.includes('"filt:/p":"harness"') && shim.includes('"theme":"dark"'), 'saved values are not in the stand-in');
    const other = (await request(port, 'GET', `/artifact/${htmlKey}/`)).body;
    assert.ok(!other.includes('filt:/p'), 'another page sees this page storage');
    const sibling = (await request(port, 'GET', `/artifact/${feedKey}/case-study.html`)).body;
    assert.ok(!sibling.includes('filt:/p'), 'a sibling page sees the root page storage');
    const big = await save(feedKey, { localStorage: { x: 'y'.repeat(70 * 1024) } });
    assert.strictEqual(big.statusCode, 413);
    const bad = await save(feedKey, { localStorage: { x: 1 } });
    assert.strictEqual(bad.statusCode, 400, 'non-string values are refused');
    const evil = await save(feedKey, { localStorage: { x: '</script><script>alert(1)</script>' } });
    assert.strictEqual(evil.statusCode, 200);
    const served = (await request(port, 'GET', `/artifact/${feedKey}/`)).body;
    assert.ok(!served.slice(0, served.indexOf('<h1>')).includes('alert(1)</script>'), 'stored value broke out of the stand-in script');
    // the seed is part of the document: a cached copy must not bring old values back
    const etag = (await request(port, 'GET', `/artifact/${feedKey}/`)).headers.etag;
    await save(feedKey, { localStorage: {} });
    const again = await request(port, 'GET', `/artifact/${feedKey}/`, { headers: { 'if-none-match': etag } });
    assert.strictEqual(again.statusCode, 200, 'storage changed but the page revalidated as 304');
    assert.ok(again.body.includes('"filt:/p":"harness"') && !again.body.includes('alert(1)'), 'sessionStorage kept, localStorage replaced');
    // the same values again must not touch sessions.json: it is watched, a rewrite wakes the pult (loop, review 18.11)
    const file = path.join(tmp, 'state', 'sessions.json');
    const before = fs.statSync(file).mtimeMs;
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual((await save(feedKey, { localStorage: {} })).statusCode, 200);
    assert.strictEqual(fs.statSync(file).mtimeMs, before, 'unchanged storage rewrote sessions.json');
  })) passed++; else failed++;

  if (await test('send-and-end delivers the final batch and ends the session', async () => {
    const awaitPromise = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    await waitFor(() => canvas.presenceFor(key) === 'listening');
    await request(port, 'POST', `/api/session/${key}/feedback`, {
      body: { items: [{ kind: 'chat', text: 'looks good, wrapping up' }], endSession: true }
    });
    const result = jsonBody(await awaitPromise);
    assert.strictEqual(result.status, 'feedback');
    assert.strictEqual(result.sessionEnded, true);
    assert.strictEqual(result.endedBy, 'user');
    const after = await request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}&timeoutMs=0`);
    assert.strictEqual(jsonBody(after).status, 'ended');
  })) passed++; else failed++;

  if (await test('user-ended sessions return 409 on plain reopen, open with reopen:true', async () => {
    const refused = await request(port, 'POST', '/api/sessions', { body: { file: artifact } });
    assert.strictEqual(refused.statusCode, 409);
    assert.strictEqual(jsonBody(refused).status, 'user-ended');
    const forced = await request(port, 'POST', '/api/sessions', { body: { file: artifact, reopen: true } });
    assert.strictEqual(forced.statusCode, 200);
  })) passed++; else failed++;

  if (await test('agent end via POST /api/end allows plain reopen', async () => {
    const res = await request(port, 'POST', '/api/end', { body: { file: artifact } });
    assert.strictEqual(jsonBody(res).endedBy, 'agent');
    const reopened = await request(port, 'POST', '/api/sessions', { body: { file: artifact } });
    assert.strictEqual(reopened.statusCode, 200);
  })) passed++; else failed++;

  if (await test('feedback on an agent-ended page reopens it and reaches await', async () => {
    await request(port, 'POST', `/api/end`, { body: { file: htmlArtifact } });
    const ended = await request(port, 'GET', `/api/await?file=${encodeURIComponent(htmlArtifact)}&timeoutMs=0`);
    assert.strictEqual(jsonBody(ended).status, 'ended', 'the closing agent still hears ended');
    const res = await request(port, 'POST', `/api/session/${htmlKey}/feedback`, {
      body: { items: [{ kind: 'annotation', text: 'not too late', anchor: { selector: 'h1' } }] }
    });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(jsonBody(res).reopened, true);
    const listed = jsonBody(await request(port, 'GET', '/api/sessions')).sessions.find(s => s.key === htmlKey);
    assert.notStrictEqual(listed.status, 'ended');
    assert.strictEqual(listed.pending, 1);
    const taken = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(htmlArtifact)}&timeoutMs=0`));
    assert.strictEqual(taken.status, 'feedback');
    assert.strictEqual(taken.items[0].text, 'not too late');
    assert.strictEqual(taken.sessionEnded, undefined);
  })) passed++; else failed++;

  if (await test('feedback on a user-ended page is refused with a reopen hint; reopen lets it through', async () => {
    await request(port, 'POST', `/api/session/${htmlKey}/end`);
    const res = await request(port, 'POST', `/api/session/${htmlKey}/feedback`, {
      body: { items: [{ kind: 'chat', text: 'after hand-off' }] }
    });
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(jsonBody(res).status, 'user-ended');
    const reopen = await request(port, 'POST', `/api/session/${htmlKey}/reopen`);
    assert.strictEqual(reopen.statusCode, 200);
    assert.strictEqual(jsonBody(reopen).status, 'open');
    const retry = await request(port, 'POST', `/api/session/${htmlKey}/feedback`, {
      body: { items: [{ kind: 'chat', text: 'after hand-off' }] }
    });
    assert.strictEqual(retry.statusCode, 200);
    const taken = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(htmlArtifact)}&timeoutMs=0`));
    assert.strictEqual(taken.items[0].text, 'after hand-off');
  })) passed++; else failed++;

  if (await test('GET / lists sessions in the Eddie shell', async () => {
    const res = await request(port, 'GET', '/');
    assert.ok(res.body.includes('Eddie'), 'session list mentions Eddie');
    assert.ok(res.body.includes('demo.plan.md'));
  })) passed++; else failed++;

  if (await test('POST /shutdown triggers the shutdown callback', async () => {
    const res = await request(port, 'POST', '/shutdown');
    assert.strictEqual(jsonBody(res).status, 'stopping');
    await waitFor(() => idleFired);
  })) passed++; else failed++;

  if (await test('resolve marks a task done and broadcasts task-sync', async () => {
    const resolveArtifact = path.join(tmp, 'resolve.plan.md');
    fs.writeFileSync(resolveArtifact, '# Resolve me\n');
    const opened = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: resolveArtifact } }));
    const resolveKey = opened.key;
    await request(port, 'POST', `/api/session/${resolveKey}/feedback`, { body: { items: [{ kind: 'chat', text: 'q' }] } });
    const awaited = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(resolveArtifact)}`));
    assert.strictEqual(awaited.status, 'feedback');
    const fbId = awaited.items[0].id;

    const res = await request(port, 'POST', `/api/session/${resolveKey}/resolve`, {
      body: { resolutions: [{ id: fbId, status: 'done', note: 'ok' }] }
    });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(jsonBody(res), { status: 'resolved', updated: 1 });

    const sessions = await request(port, 'GET', '/api/sessions');
    assert.strictEqual(sessions.statusCode, 200);

    const again = await request(port, 'GET', `/api/await?file=${encodeURIComponent(resolveArtifact)}&timeoutMs=100`);
    assert.strictEqual(jsonBody(again).status, 'waiting');

    await request(port, 'POST', '/api/end', { body: { file: resolveArtifact } });
  })) passed++; else failed++;

  if (await test('task-sync SSE: initial frame on connect, after drain, after resolve', async () => {
    const syncArtifact = path.join(tmp, 'tasksync.plan.md');
    fs.writeFileSync(syncArtifact, '# Task sync\n');
    const opened = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: syncArtifact } }));
    const syncKey = opened.key;

    const sse = openSse(port, syncKey);
    await sse.ready;
    // (a) initial frame arrives on connect, before any tasks exist.
    await waitFor(() => sse.received.some(e => e.event === 'task-sync'));
    assert.deepStrictEqual(sse.received.find(e => e.event === 'task-sync').data.tasks, []);

    // (b) draining feedback via await broadcasts the new task with status 'sent'.
    await request(port, 'POST', `/api/session/${syncKey}/feedback`, { body: { items: [{ kind: 'chat', text: 'do it' }] } });
    const awaited = jsonBody(await request(port, 'GET', `/api/await?file=${encodeURIComponent(syncArtifact)}`));
    assert.strictEqual(awaited.status, 'feedback');
    const taskId = awaited.items[0].id;
    await waitFor(() =>
      sse.received.some(e => e.event === 'task-sync' && e.data.tasks.some(t => t.id === taskId && t.status === 'sent'))
    );

    // (c) resolving broadcasts the task with its new status and note.
    await request(port, 'POST', `/api/session/${syncKey}/resolve`, {
      body: { resolutions: [{ id: taskId, status: 'done', note: 'готово' }] }
    });
    await waitFor(() =>
      sse.received.some(
        e => e.event === 'task-sync' && e.data.tasks.some(t => t.id === taskId && t.status === 'done' && t.note === 'готово')
      )
    );

    sse.close();
    await request(port, 'POST', '/api/end', { body: { file: syncArtifact } });
  })) passed++; else failed++;

  if (await test('CLI parseResolveArgs keeps colons in notes and skips malformed values', async () => {
    const { parseResolveArgs } = require('../eddie.js');
    const warnings = [];
    const parsed = parseResolveArgs(
      [
        '--resolve', 'fb-1:done:см. 10:30, faq:',
        '--resolve', 'no-colons-here',
        '--resolve', 'fb-2:maybe:nope',
        '--resolve', 'fb-3:answered:'
      ],
      msg => warnings.push(msg)
    );
    assert.deepStrictEqual(parsed, [
      { id: 'fb-1', status: 'done', note: 'см. 10:30, faq:' },
      { id: 'fb-3', status: 'answered', note: '' }
    ]);
    assert.strictEqual(warnings.length, 2);
    assert.ok(warnings[0].includes('no-colons-here'));
    assert.ok(warnings[1].includes('fb-2:maybe:nope'));
  })) passed++; else failed++;

  if (await test('a link to a sibling folder serves its index.html (or 404) and never kills the server', async () => {
    const site = path.join(tmp, 'site');
    fs.mkdirSync(path.join(site, 'demo'), { recursive: true });
    fs.mkdirSync(path.join(site, 'empty'));
    fs.writeFileSync(path.join(site, 'index.html'), '<html><body><a href="demo/">demo</a></body></html>');
    fs.writeFileSync(path.join(site, 'demo', 'index.html'), '<html><body>demo page</body></html>');
    const key = jsonBody(await request(port, 'POST', '/api/sessions', { body: { file: path.join(site, 'index.html') } })).key;
    const demo = await request(port, 'GET', `/artifact/${key}/demo/`);
    assert.strictEqual(demo.statusCode, 200);
    assert.ok(demo.body.includes('demo page'));
    assert.strictEqual((await request(port, 'GET', `/artifact/${key}/empty/`)).statusCode, 404);
    assert.strictEqual((await request(port, 'GET', '/health')).statusCode, 200);
  })) passed++; else failed++;

  if (await test('a malformed request URL gets 400 and the server lives', async () => {
    const reply = await new Promise((resolve, reject) => {
      const sock = require('net').connect(port, '127.0.0.1', () =>
        sock.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      let got = '';
      sock.on('data', d => { got += d; });
      sock.on('close', () => resolve(got));
      sock.on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 400/);
    assert.strictEqual((await request(port, 'GET', '/health')).statusCode, 200);
  })) passed++; else failed++;

  if (await test('close() finishes though a busy socket outlives it; a closed server opens no new live feed', async () => {
    const pause = ms => new Promise(r => setTimeout(r, ms));
    const store2 = createSessionStore({ stateDir: path.join(tmp, 'state-close') });
    const canvas2 = createPlanCanvasServer({ store: store2, version: '9.9.9-test', idleTimeoutMs: 0 });
    const { port: port2 } = await canvas2.listen(0);
    const key = store2.open(htmlArtifact).session.key;
    const sock = require('net').connect(port2, '127.0.0.1');
    await new Promise(r => sock.once('connect', r));
    let got = '';
    sock.on('data', d => { got += d; });
    sock.on('error', () => {});
    sock.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port2}\r\n`); // half a request: busy when close() sweeps
    await pause(50);
    let done = false;
    const closing = canvas2.close().then(() => { done = true; });
    await pause(50);
    sock.write('\r\n');
    await pause(200);
    if (!sock.destroyed) sock.write(`GET /events/${key} HTTP/1.1\r\nHost: 127.0.0.1:${port2}\r\n\r\n`); // the tab's reconnect
    await Promise.race([closing, pause(3000)]);
    const resolved = done;
    sock.destroy();
    await closing;
    assert.ok(!/text\/event-stream/.test(got), 'no live feed on a closed server');
    assert.ok(resolved, 'close() resolved within 3 s');
  })) passed++; else failed++;

  if (await test('close() settles a held long-poll instead of hanging', async () => {
    await request(port, 'POST', '/api/sessions', { body: { file: artifact, reopen: true } });
    const held = request(port, 'GET', `/api/await?file=${encodeURIComponent(artifact)}`);
    await waitFor(() => canvas.presenceFor(store.findByFile(artifact).key) === 'listening');
    await canvas.close();
    const result = jsonBody(await held);
    assert.strictEqual(result.status, 'waiting');
    assert.ok(result.note.includes('shutting down'));
  })) passed++; else failed++;

  if (await test('ratings journal defaults to ~/.eddie, EDDIE_RATINGS overrides', async () => {
    assert.strictEqual(resolveRatingsFile({}), path.join(os.homedir(), '.eddie', 'ratings.jsonl'));
    assert.strictEqual(resolveRatingsFile({ EDDIE_RATINGS: '/x/r.jsonl' }), path.resolve('/x/r.jsonl'));
  })) passed++; else failed++;

  // 22.12: from an agent sandbox `open -a` failed, the CLI never read the exit
  // code and printed "opened" — nobody saw a tab. Now the server (a service,
  // outside the sandbox) shows the page, and "opened" means a tab connected.
  // Sanity rule S-TAB-1: `browser: "opened"` only with a tab connected to the page.
  if (await test('open: the server shows the page; "opened" only when a tab connects, a live tab is fronted, failures say why', async () => {
    const { cmdOpen } = require('../eddie');
    const stateDir = path.join(tmp, 'cli-state');
    const launched = [];
    const focused = [];
    const tabs = [];
    let mode = 'connect'; // connect | silent | fail
    let focusOk = true;
    let real;
    const browser = {
      launch: async url => {
        launched.push(url);
        if (mode === 'fail') return { ok: false, error: 'LSOpenURLsWithRole() failed: procNotFound (-600)' };
        if (mode === 'connect') setTimeout(() => tabs.push(openSse(real.server.address().port, url.split('/').pop())), 50);
        return { ok: true };
      },
      focus: async url => focused.push(url) > 0 && focusOk
    };
    real = createPlanCanvasServer({
      store: createSessionStore({ stateDir }), version: require('../package.json').version,
      idleTimeoutMs: 0, browser, tabWaitMs: 500
    });
    const ctx = { stateDir, port: (await real.listen(0)).port };
    const liveTab = async key => jsonBody(await request(ctx.port, 'GET', '/api/sessions')).sessions.find(x => x.key === key).liveTab;
    const checkOpened = async result => { // S-TAB-1
      if (result.browser === 'opened') assert.ok(await liveTab(result.url.split('/').pop()), '"opened" printed without a connected tab');
      return result;
    };
    try {
      const first = await checkOpened(await cmdOpen(artifact, [], ctx));
      assert.strictEqual(first.browser, 'opened');
      assert.deepStrictEqual(launched, [first.url]);
      assert.ok(first.url.startsWith(`http://127.0.0.1:${ctx.port}/canvas/`));
      const second = await cmdOpen(artifact, [], ctx);
      assert.strictEqual(second.browser, 'already open');
      assert.strictEqual(launched.length, 1, 'a live tab is fronted, not duplicated');
      assert.deepStrictEqual(focused, [first.url]);
      assert.strictEqual((await checkOpened(await cmdOpen(artifact, ['--new-tab'], ctx))).browser, 'opened');
      assert.strictEqual(launched.length, 2, '--new-tab forces a launch');
      assert.strictEqual((await checkOpened(await cmdOpen(artifact, ['--reopen'], ctx))).browser, 'opened');
      assert.strictEqual(launched.length, 3, '--reopen keeps launching');
      focusOk = false;
      assert.strictEqual((await checkOpened(await cmdOpen(artifact, [], ctx))).browser, 'opened', 'could not front the tab → launch');
      assert.strictEqual(launched.length, 4);
      const quiet = await cmdOpen(artifact, ['--no-open'], ctx);
      assert.strictEqual(quiet.browser, 'not opened');
      assert.strictEqual(launched.length, 4, '--no-open launches nothing');
      tabs.forEach(t => t.close());
      await waitFor(() => !real.hasLiveTab(first.url.split('/').pop()));
      mode = 'silent';
      const startedAt = Date.now();
      const silent = await cmdOpen(artifact, [], ctx);
      assert.strictEqual(silent.browser, 'not opened', 'launch "succeeded" but no tab came: never "opened"');
      assert.match(silent.browserError, /no tab/);
      assert.ok(Date.now() - startedAt >= 450, 'waited for the tab before giving up');
      mode = 'fail';
      const failed = await cmdOpen(artifact, [], ctx);
      assert.strictEqual(failed.browser, 'not opened');
      assert.match(failed.browserError, /procNotFound/);
      assert.strictEqual(launched.length, 6);
    } finally {
      tabs.forEach(t => t.close());
      await real.close();
    }
  })) passed++; else failed++;

  if (await test('show builds the address itself: a foreign url in the body is ignored, an unknown page opens nothing', async () => {
    const launched = [];
    const showStore = createSessionStore({ stateDir: path.join(tmp, 'show-state') });
    const srv = createPlanCanvasServer({
      store: showStore, idleTimeoutMs: 0, tabWaitMs: 50,
      browser: { launch: async url => launched.push(url) && { ok: true }, focus: async () => false }
    });
    const p = (await srv.listen(0)).port;
    try {
      const key = jsonBody(await request(p, 'POST', '/api/sessions', { body: { file: artifact } })).key;
      const res = await request(p, 'POST', '/api/show', { body: { key, url: 'https://evil.example/' } });
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(launched, [`http://127.0.0.1:${p}/canvas/${key}`]);
      assert.strictEqual((await request(p, 'POST', '/api/show', { body: { key: '000000000000' } })).statusCode, 404);
      assert.strictEqual((await request(p, 'POST', '/api/show', { body: { url: 'https://evil.example/' } })).statusCode, 404);
      assert.strictEqual(launched.length, 1);
    } finally {
      await srv.close();
    }
  })) passed++; else failed++;

  // 23.12: Chrome put background tabs to sleep, their pings stopped, and every
  // `open` added a copy — 18 pages sat in 2–3 tabs each.
  if (await test('show: a fresh tab closes the older copies of its page, and only once it is up', async () => {
    const chrome = []; // [{ id, url }] — the fake browser's tab strip
    const streams = [];
    let nextId = 1;
    let connect = true;
    let srv;
    const browser = {
      launch: async url => {
        chrome.push({ id: nextId++, url });
        if (connect) setTimeout(() => streams.push(openSse(srv.server.address().port, url.split('/').pop())), 30);
        return { ok: true };
      },
      focus: async () => false, // asleep: the server can't see it, focus can't find it — the case that piled up tabs
      tabIds: async url => chrome.filter(t => t.url === url).map(t => t.id),
      closeTabs: async ids => { for (const id of ids) chrome.splice(chrome.findIndex(t => t.id === id), 1); }
    };
    srv = createPlanCanvasServer({ store: createSessionStore({ stateDir: path.join(tmp, 'dedup-state') }), idleTimeoutMs: 0, browser, tabWaitMs: 400 });
    const p = (await srv.listen(0)).port;
    const show = async (key, newTab) => jsonBody(await request(p, 'POST', '/api/show', { body: { key, newTab } }));
    try {
      const key = jsonBody(await request(p, 'POST', '/api/sessions', { body: { file: artifact } })).key;
      const other = jsonBody(await request(p, 'POST', '/api/sessions', { body: { file: path.join(__dirname, '..', 'README.md') } })).key;
      const url = `http://127.0.0.1:${p}/canvas/${key}`;
      chrome.push({ id: 900, url: `http://127.0.0.1:${p}/canvas/${other}` }); // another page: never touched
      assert.strictEqual((await show(key)).browser, 'opened');
      assert.deepStrictEqual(chrome.map(t => t.id), [900, 1]);
      assert.strictEqual((await show(key, true)).browser, 'opened');
      assert.deepStrictEqual(chrome.map(t => t.id), [900, 2], 'the new tab replaced the old copy');
      connect = false;
      streams.forEach(s => s.close());
      await waitFor(() => !srv.hasLiveTab(key));
      assert.strictEqual((await show(key)).browser, 'not opened');
      assert.deepStrictEqual(chrome.map(t => t.id), [900, 2, 3], 'no new tab came up: the old one stays, nobody is left without the page');
      assert.ok(chrome.every(t => t.id === 900 || t.url === url));
    } finally {
      streams.forEach(s => s.close());
      await srv.close();
    }
  })) passed++; else failed++;

  if (await test('show: a fresh tab in a hidden window (ping only) counts as opened; an old parked tab never passes for a new one', async () => {
    let onLaunch = () => {};
    const pingStore = createSessionStore({ stateDir: path.join(tmp, 'ping-state') });
    const srv = createPlanCanvasServer({
      store: pingStore, idleTimeoutMs: 0, tabWaitMs: 400,
      browser: { launch: async () => { setTimeout(onLaunch, 50); return { ok: true }; }, focus: async () => false }
    });
    const p = (await srv.listen(0)).port;
    try {
      const key = jsonBody(await request(p, 'POST', '/api/sessions', { body: { file: artifact } })).key;
      const ping = () => request(p, 'GET', `/health?tab=${key}`);
      onLaunch = ping; // the new tab parked at once and pinged
      assert.strictEqual(jsonBody(await request(p, 'POST', '/api/show', { body: { key } })).browser, 'opened');
      // now an old parked tab is live; a launch whose tab never shows up must not borrow its pings
      onLaunch = ping;
      const res = jsonBody(await request(p, 'POST', '/api/show', { body: { key, newTab: true } }));
      assert.strictEqual(res.browser, 'not opened');
      assert.match(res.reason, /no tab/);
    } finally {
      await srv.close();
    }
  })) passed++; else failed++;

  if (await test('show: a launcher that never returns (xdg-open holding the browser) still answers within the tab wait', async () => {
    const hangStore = createSessionStore({ stateDir: path.join(tmp, 'hang-state') });
    const srv = createPlanCanvasServer({
      store: hangStore, idleTimeoutMs: 0, tabWaitMs: 400,
      browser: { launch: () => new Promise(() => {}), focus: async () => false }
    });
    const p = (await srv.listen(0)).port;
    try {
      const key = jsonBody(await request(p, 'POST', '/api/sessions', { body: { file: artifact } })).key;
      const startedAt = Date.now();
      const res = jsonBody(await request(p, 'POST', '/api/show', { body: { key } }));
      assert.strictEqual(res.browser, 'not opened');
      assert.ok(Date.now() - startedAt < 2000, 'bounded by tabWaitMs');
    } finally {
      await srv.close();
    }
  })) passed++; else failed++;

  // The trap: a version bump made the CLI shut the server down and start its
  // own — from a sandbox that copy can't open a browser, and it holds the port
  // before the service gets back. With <stateDir>/managed the CLI waits instead.
  if (await test('managed server: the CLI never starts its own, it waits for the service to come back', async () => {
    const { ensureServer, healthCheck } = require('../eddie');
    const VERSION = require('../package.json').version;
    const stateDir = path.join(tmp, 'managed-state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'managed'), '');
    const probe = http.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const freePort = probe.address().port;
    await new Promise(r => probe.close(r));
    const service = version => {
      const srv = createPlanCanvasServer({
        store: createSessionStore({ stateDir: path.join(tmp, `svc-${version}`) }), version, idleTimeoutMs: 0,
        onIdleShutdown: () => srv.close().then(() => setTimeout(() => { current = service(VERSION); current.listen(freePort); }, 300))
      });
      return srv;
    };
    let current = null;

    // 1) nothing on the port: the service comes up later, the CLI waits for it
    const waiting = ensureServer({ stateDir, port: freePort, managedWaitMs: 5000 });
    await new Promise(r => setTimeout(r, 300));
    current = service(VERSION);
    await current.listen(freePort);
    assert.strictEqual(await waiting, freePort);
    await current.close();
    assert.strictEqual(await healthCheck(freePort), null, 'no CLI-started server left on the port');

    // 2) an old-version service: the CLI asks it to stop, the service restarts with the new version
    current = service('0.0.1');
    await current.listen(freePort);
    assert.strictEqual(await ensureServer({ stateDir, port: freePort, managedWaitMs: 5000 }), freePort);
    assert.strictEqual((await healthCheck(freePort)).version, VERSION);
    await current.close();

    // 3) the service never comes: a clear error, and still nobody on the port
    await assert.rejects(ensureServer({ stateDir, port: freePort, managedWaitMs: 600 }), /managed/);
    await new Promise(r => setTimeout(r, 300));
    assert.strictEqual(await healthCheck(freePort), null);
  })) passed++; else failed++;

  console.log('\n' + '='.repeat(40));
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log('='.repeat(40));

  process.exit(failed > 0 ? 1 : 0);
}

// An await that never wakes must fail the file, not hang it (F59); exit still cleans up.
setTimeout(() => { console.log('  ✗ timed out'); process.exit(1); }, 240000).unref();
main().catch(err => {
  console.error(err);
  console.log('Passed: 0');
  console.log('Failed: 1');
  process.exit(1);
});
