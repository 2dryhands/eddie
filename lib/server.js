'use strict';

/**
 * Eddie loopback server.
 *
 * One detached process serves every open review session: the browser chrome,
 * the rendered artifact, an SSE stream for live updates, and the long-poll
 * endpoint agents block on. Sessions are keyed by canonical artifact path
 * (see sessions.js).
 */

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { buildAllowedHostnames, isAllowedHostHeader, isAllowedOrigin, resolveTrustedHosts } = require('./loopback-guard');
const { escapeHtml, renderMarkdown } = require('./markdown');
const { artifactSdkJs } = require('./sdk');
const { askOptionsProblem } = require('./sessions');
const {
  appMeta,
  canvasCss,
  canvasClientJs,
  renderCanvasHtml,
  renderMarkdownArtifactHtml,
  renderSessionListHtml
} = require('./ui');

const DEFAULT_PORT = 4519;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
// A browser hands out ~6 sockets per origin over HTTP/1.1, shared by every tab
// it has open on that origin. Live event streams are rationed well inside that
// so a newly opened canvas always has room to load; the surplus canvas pauses
// its live feed and says so, instead of the new one silently never opening.
const DEFAULT_MAX_STREAMS = 4;
// A background tab holds no stream, it pings once a minute (PARK_PING_MS in
// lib/ui.js); Chrome may stretch a hidden tab's timer to about two minutes.
const PARKED_TAB_TTL_MS = 150000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const STORAGE_LIMIT_BYTES = 64 * 1024; // a page's saved localStorage + sessionStorage
// "Agent thinking" only holds while the agent still takes notes: one left untaken this long means it is gone
// (16.11: a dead agent kept "thinking" while fresh notes sat 10 minutes). Same 2 minutes as an external auto-router would use.
const STALE_NOTE_MS = 120000;
const COURIER_FRESH_MS = 600000; // courier ticks every minute, but a pass writing a brief holds its lock for minutes

const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// Parse a single-range HTTP Range header against a known resource size.
// Returns null when there's no usable byte range (caller streams the whole
// file with 200), { unsatisfiable: true } for a 416, or { start, end }
// (inclusive) for a 206. The two forms must NOT be conflated:
//   `bytes=N-`  -> from offset N to the end
//   `bytes=-N`  -> the LAST N bytes (suffix). N is a length, not an offset.
// Safari asks for the trailing MP4 `moov` atom with the suffix form, so
// mishandling it (a stray 416 or the wrong window) wedges playback — which is
// exactly the Safari media breakage this Range support exists to fix.
function parseByteRange(rangeHeader, size) {
  if (!rangeHeader || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!m) return null;
  const hasStart = m[1] !== '';
  const hasEnd = m[2] !== '';
  if (!hasStart && !hasEnd) return null; // "bytes=-" is malformed → serve whole
  let start;
  let end;
  if (!hasStart) {
    const suffix = parseInt(m[2], 10);
    if (suffix === 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = hasEnd ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
  }
  if (start > end || start >= size) return { unsatisfiable: true };
  return { start, end };
}

function resolvePort(env = process.env) {
  const value = Number.parseInt(env.EDDIE_PORT || '', 10);
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : DEFAULT_PORT;
}

// Append-only taste journal: every design rating lands here the moment it is
// given, whether or not an agent is listening. Agents read it to learn taste.
function resolveRatingsFile(env = process.env) {
  const override = String(env.EDDIE_RATINGS || '').trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.eddie', 'ratings.jsonl');
}

// Latest rating per subject for one artifact, read back from the journal.
// ponytail: full scan of the jsonl per call; index it if the journal ever gets big.
function latestRatings(ratingsFile, file) {
  let text;
  try { text = fs.readFileSync(ratingsFile, 'utf8'); } catch { return {}; }
  const out = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.file === file && typeof r.subject === 'string') out[r.subject] = { score: r.score, comment: r.comment, ts: r.ts };
    } catch { /* a torn line never hides the rest */ }
  }
  return out;
}

function resolveMaxStreams(env = process.env) {
  const value = Number.parseInt(String(env.EDDIE_MAX_STREAMS || '').trim(), 10);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_STREAMS;
}

function resolveIdleTimeoutMs(env = process.env) {
  const raw = String(env.EDDIE_IDLE_MS || '').trim().toLowerCase();
  if (raw === '0' || raw === 'off') return 0;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_IDLE_TIMEOUT_MS;
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const buf = await readBody(req, maxBytes);
  if (buf.length === 0) return {};
  // A page can send text/plain cross-origin without a CORS preflight; JSON can't.
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    throw new Error('content-type must be application/json');
  }
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('invalid JSON body');
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

// frame-ancestors 'self' blocks clickjacking (embedding an Eddie page inside
// a third-party site's iframe) while still allowing the one legitimate case:
// the canvas chrome framing the reviewed artifact from the same origin.
// Applied to every HTML response, csp:true or not, so the reviewed-artifact
// pages (which need csp:false to keep their own inline scripts working)
// still ship this one header.
// csp:'artifact' — the reviewed page and its siblings. The header repeats the
// iframe's sandbox, so a copy opened in its own tab (allow-popups-to-escape-
// sandbox) still has an opaque origin: its /api calls go out as Origin: null
// and get 403 instead of setting the verdict for the human (F16).
const ARTIFACT_CSP = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'";
function sendHtml(res, statusCode, html, { csp = true, extraHeaders = {} } = {}) {
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders };
  headers['content-security-policy'] = csp === 'artifact' ? ARTIFACT_CSP
    : csp ? "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; frame-ancestors 'self'"
      : "frame-ancestors 'self'";
  res.writeHead(statusCode, headers);
  res.end(html);
}

// The path is the reviewer's file name: text, never markup.
function sendArtifactMissing(res, file) {
  return sendHtml(res, 404, `<h1>Artifact missing</h1><p>${escapeHtml(file)} no longer exists.</p>`);
}

// Strong ETag for the artifact document: version + server-run seed (the
// injected beacon/shim/SDK markup changes with the code, and a fix shipped
// without a version bump must not hide behind a cached 304) + size + mtime. Lets the browser
// revalidate self-heal reloads with If-None-Match instead of re-downloading
// a multi-megabyte dashboard every time the watchdog retries.
const sha1 = data => crypto.createHash('sha1').update(data).digest('hex');

function etagFor(stat, seed) {
  return `"eddie-${seed}-${stat.size}-${Math.round(stat.mtimeMs).toString(36)}"`;
}

// Shared by the root document and sibling .html pages the reviewer navigates
// to inside the iframe (cases.html -> case-x.html): both need the SDK.
// `storage` (root document only): what the page saved last time, written into
// the stand-in below so even a synchronous <head> script reads it back.
function injectSdk(content, storage = null) {
  // Two injections, deliberately at opposite ends of the document.
  //
  // The beacon goes in FIRST, right after <body>, and fires the moment the
  // parser reaches it — long before fonts, images and the SDK are done.
  // The SDK's 'pc:ready' only arrives after the whole document is parsed
  // and decoded, which on a heavy artifact (embedded fonts, dozens of
  // data-URI logos) can take many seconds in Safari. Without an early
  // signal the chrome cannot tell "still parsing" from "wedged blank", so
  // it used to reload a perfectly healthy load and guarantee it never
  // finished. The beacon makes that distinction possible.
  const beacon = '<script data-eddie="beacon">try{parent.postMessage({type:"pc:alive"},"*")}catch(e){}</script>'; // aislop-ignore-line ai-slop/swallowed-exception -- page-side beacon: no chrome to tell
  const sdkTag = '<script src="/sdk.js"></script>';
  // The sandbox (no allow-same-origin) makes merely touching localStorage /
  // sessionStorage throw, so a page that keeps state there died on its first
  // line with every button dead. Give it an in-memory stand-in, first thing in
  // the document — before any script of the page's own, <head> included.
  // On the root document every change goes to the chrome (pc:storage), which
  // saves it on the server, so the values outlive the iframe (spec 2026-11-18,
  // E2). ponytail: sibling pages stay in-memory; key the storage by page if one needs it.
  const seed = JSON.stringify(storage || {}).replace(/</g, '\\u003c');
  // Both carry data-eddie so the SDK's cleanHtml drops them from a live-edit save.
  const storageShim = '<script data-eddie="storage">(()=>{const ok=n=>{try{return window[n],true}catch(e){return false}};' +
    `const seed=${seed},sync=${storage ? 1 : 0},areas={};let t=0;` +
    'const put=()=>{if(!sync||t)return;t=setTimeout(()=>{t=0;const d={type:"pc:storage"};' +
    'for(const a in areas)d[a]=Object.fromEntries(areas[a]);try{parent.postMessage(d,"*")}catch(e){}},0)};' + // aislop-ignore-line ai-slop/swallowed-exception -- page-side shim: the chrome may already be gone, nothing to report to
    'for(const n of["localStorage","sessionStorage"]){if(ok(n))continue;' +
    'const m=areas[n]=new Map(Object.entries(seed[n]||{})),s={getItem:k=>m.has(k=String(k))?m.get(k):null,setItem:(k,v)=>{m.set(String(k),String(v));put()},' +
    'removeItem:k=>{m.delete(String(k));put()},clear:()=>{m.clear();put()},key:i=>[...m.keys()][i]??null,get length(){return m.size}};' +
    'try{Object.defineProperty(window,n,{value:s,configurable:true})}catch(e){console.warn("eddie: no "+n+" stand-in",e)}}})()</script>';
  // After the doctype (and any comment / <?xml?> before it): a script ahead
  // of the doctype would flip the page into quirks mode. Token by token with
  // sticky regexes — one alternation under a * backtracked exponentially on
  // a run of comments.
  const lead = /\s+|<!--[\s\S]*?-->|<\?[^>]*>/y;
  let at = 0;
  for (let m; (lead.lastIndex = at, m = lead.exec(content)); ) at = lead.lastIndex;
  const doctype = /<!doctype[^>]*>/iy;
  doctype.lastIndex = at;
  at = doctype.test(content) ? doctype.lastIndex : 0;
  content = content.slice(0, at) + storageShim + content.slice(at);
  let injected = /<body\b[^>]*>/i.test(content)
    ? content.replace(/<body\b[^>]*>/i, m => `${m}\n${beacon}`)
    : `${beacon}\n${content}`;
  injected = injected.includes('</body>')
    ? injected.replace('</body>', `${sdkTag}\n</body>`)
    : `${injected}\n${sdkTag}`;
  return injected;
}

function createPlanCanvasServer({
  store,
  host = DEFAULT_HOST,
  version = '0.0.0',
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxStreams = DEFAULT_MAX_STREAMS,
  heartbeatMs = 15000,
  staleNoteMs = STALE_NOTE_MS,
  ratingsFile = resolveRatingsFile(),
  trustedHosts = resolveTrustedHosts(),
  courierFile = null, // a background deliverer touches it each pass; fresh → no agent here, but notes still get carried
  browser = require('./browser'), // { launch(url) → {ok, error}, focus(url) → bool }; tests pass a fake
  tabWaitMs = 15000, // after a launch (a cold Chrome with a heavy page takes seconds), how long a tab has to connect before `show` says "not opened"
  onIdleShutdown = null,
  log = () => {}
} = {}) {
  if (!store) throw new Error('createPlanCanvasServer requires a session store');
  const etagSeed = `${version}-${crypto.randomBytes(4).toString('hex')}`; // new per server run

  const allowedHostnames = buildAllowedHostnames(host, trustedHosts);
  const wake = new EventEmitter();
  wake.setMaxListeners(0);
  const sseClients = new Map(); // key -> Set<res>
  const streamOrder = []; // live streams, oldest connection first — the ration queue
  const awaitCounts = new Map(); // key -> active long-poll count
  const workingKeys = new Set(); // keys whose agent took feedback and is off working
  const watchers = new Map(); // key -> fs.FSWatcher
  const selfWrites = new Map(); // key -> sha1 of what our last /save wrote (the watcher skips only that content)
  // ponytail: one timestamp per page, not per tab — with two tabs on one page,
  // closing one forgets the other until its next ping (≤1 min); per-tab ids if that bites.
  const parkedTabs = new Map(); // key -> ts of the last ping from a parked (background) tab
  const tabSeenAt = new Map(); // key -> ts a tab last opened a live stream: `show` waits for one newer than its launch
  // (a parked tab's ping doesn't count — an old background tab must not pass for the new one)
  let idleTimer = null;
  let closed = false;

  // --- presence + SSE ---------------------------------------------------

  function presenceFor(key) {
    const session = store.get(key);
    if (!session || session.status === 'ended') return 'ended';
    if ((awaitCounts.get(key) || 0) > 0) return 'listening';
    const oldest = (session.pendingFeedback || [])[0];
    if (workingKeys.has(key) && !(oldest && Date.now() - Date.parse(oldest.at) >= staleNoteMs)) return 'working';
    return courierAlive() ? 'courier' : 'waiting';
  }

  // 18.11: the chip said "agent not connected" while a courier carried every note within minutes — a lie by omission.
  // ponytail: chip re-reads the pulse only on presence events; a courier dying mid-view shows on the next one.
  function courierAlive() {
    try { return Date.now() - fs.statSync(courierFile).mtimeMs < COURIER_FRESH_MS; } catch { return false; }
  }

  function broadcast(key, event, payload) {
    const clients = sseClients.get(key);
    if (!clients) return;
    const frameText = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) client.write(frameText);
  }

  // Does a browser tab already show this page? `open` reuses it instead of
  // launching a duplicate: a visible tab holds a stream, a parked one pings.
  function hasLiveTab(key) {
    return sseClients.has(key) || Date.now() - (parkedTabs.get(key) || 0) < PARKED_TAB_TTL_MS;
  }

  // Show a page in the browser. The address is always our own canvas URL —
  // never one from the caller — so this can't be used to open other sites.
  // S-TAB-1: "opened" only once a tab for this page has connected after the launch.
  async function showPage(key, { newTab = false } = {}) {
    const url = `http://${DEFAULT_HOST}:${server.address().port}/canvas/${key}`;
    if (!newTab && hasLiveTab(key) && (await browser.focus(url))) return { browser: 'already open' };
    // A fresh tab in a hidden window parks at once and only pings. Count the ping
    // only if no tab showed this page before the launch — else an old parked tab
    // could pass for the new one.
    // ponytail: one timestamp per page; per-tab ids if a parked new tab next to an old one must count too.
    const pingCounts = !hasLiveTab(key);
    // Tabs already on this page — asleep in the background (Chrome stops their
    // pings, so the server forgot them) or left by --reopen/--new-tab. Closed
    // once the fresh tab is up; unsent notes live in localStorage, not with them.
    const oldTabs = browser.tabIds ? await browser.tabIds(url) : [];
    const launchedAt = Date.now();
    // Bounded: xdg-open may not return while the browser it started runs; the tab wait still decides.
    const res = await Promise.race([
      browser.launch(url),
      new Promise(resolve => setTimeout(() => resolve({ ok: true }), tabWaitMs).unref())
    ]);
    if (!res || !res.ok) {
      return { browser: 'not opened', reason: `the browser did not start: ${(res && res.error) || 'unknown error'}` };
    }
    const tabCame = () => (tabSeenAt.get(key) || 0) >= launchedAt || (pingCounts && (parkedTabs.get(key) || 0) >= launchedAt);
    while (!tabCame() && Date.now() - launchedAt < tabWaitMs) await new Promise(resolve => setTimeout(resolve, 100));
    if (tabCame()) {
      if (oldTabs.length) browser.closeTabs(oldTabs); // not awaited: reload-then-close takes seconds, `open` answers now
      return { browser: 'opened' };
    }
    return {
      browser: 'not opened',
      reason: `the browser was asked to open the page, but no tab connected within ${Math.round(tabWaitMs / 1000)}s`
    };
  }

  // pending: notes on the server nobody took yet — the page's "note trail" strip shows "carrying to author" while it's > 0
  function presencePayload(key) {
    return { state: presenceFor(key), pending: ((store.get(key) || {}).pendingFeedback || []).length };
  }

  function broadcastPresence(key) {
    broadcast(key, 'presence', presencePayload(key));
  }

  function connectionCount() {
    let total = 0;
    for (const clients of sseClients.values()) total += clients.size;
    for (const count of awaitCounts.values()) total += count;
    return total;
  }

  function armIdleTimer() {
    if (!idleTimeoutMs || closed) return;
    if (connectionCount() > 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (connectionCount() === 0 && !closed) {
        log('[eddie] idle timeout reached, shutting down');
        if (onIdleShutdown) onIdleShutdown();
      }
    }, idleTimeoutMs);
    if (idleTimer.unref) idleTimer.unref();
  }

  function noteConnectionOpened() {
    clearTimeout(idleTimer);
  }

  function noteConnectionClosed() {
    armIdleTimer();
  }

  // --- artifact watching --------------------------------------------------

  // X.html -> X.feed.json beside it: live card updates for the open page
  // (spec 2026-11-18, E1). null when there is none or it is mid-write/broken.
  function feedFileOf(file) {
    return path.join(path.dirname(file), path.basename(file, path.extname(file)) + '.feed.json');
  }
  function readFeed(session) {
    let text;
    try { text = fs.readFileSync(feedFileOf(session.file), 'utf8'); } catch { return null; }
    try { return JSON.parse(text); } catch (err) {
      console.warn(`[eddie] skipped broken feed ${feedFileOf(session.file)}: ${err.message}`);
      return null;
    }
  }

  // The saved page storage is baked into the document: part of its identity.
  function docSeedOf(session) {
    return `${etagSeed}-${sha1(JSON.stringify(session.storage || {})).slice(0, 8)}`;
  }

  function watchSession(session) {
    if (watchers.has(session.key)) return;
    const dir = path.dirname(session.file);
    const base = path.basename(session.file);
    const feedBase = path.basename(feedFileOf(session.file));
    let debounce = null;
    let feedDebounce = null;
    try {
      const watcher = fs.watch(dir, (eventType, filename) => {
        if (filename === feedBase) {
          clearTimeout(feedDebounce);
          feedDebounce = setTimeout(() => {
            const feed = readFeed(session);
            if (feed !== null) broadcast(session.key, 'feed', feed);
          }, 100);
          return;
        }
        if (filename && filename !== base) return;
        // Skip our own live-edit save: reloading the iframe here would blow
        // away the reviewer's cursor and in-flight typing mid-edit.
        // Only while the file still holds exactly what we wrote: an agent
        // rewrite right after a save must still reload.
        const own = selfWrites.get(session.key);
        if (own) {
          let now = null;
          try { now = sha1(fs.readFileSync(session.file)); } catch { /* gone: reload below shows it */ }
          if (now === own) return;
          selfWrites.delete(session.key);
        }
        clearTimeout(debounce);
        debounce = setTimeout(() => broadcast(session.key, 'reload', {}), 150);
      });
      watcher.on('error', () => watchers.delete(session.key));
      watchers.set(session.key, watcher);
    } catch {
      // Watching is best-effort; manual reload still works.
    }
  }

  function unwatchSession(key) {
    const watcher = watchers.get(key);
    if (watcher) {
      watcher.close();
      watchers.delete(key);
    }
  }

  // --- session actions ------------------------------------------------------

  function endSession(key, endedBy) {
    const session = store.end(key, endedBy);
    if (!session) return null;
    wake.emit(`wake:${key}`);
    broadcast(key, 'ended', { endedBy: session.endedBy });
    broadcastPresence(key);
    unwatchSession(key);
    return session;
  }

  // --- request handlers -------------------------------------------------------

  async function handleApi(req, res, url) {
    const { pathname } = url;

    if (req.method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      if (!body.file || typeof body.file !== 'string') {
        return sendJson(res, 400, { error: 'file is required' });
      }
      const stat = fs.statSync(path.resolve(body.file), { throwIfNoEntry: false });
      if (!stat) return sendJson(res, 404, { error: `artifact not found: ${body.file}` });
      if (!stat.isFile()) return sendJson(res, 400, { error: `artifact is not a file: ${body.file}` });
      const { session, refused } = store.open(body.file, { reopen: Boolean(body.reopen) });
      if (refused) {
        return sendJson(res, 409, {
          status: 'user-ended',
          key: session.key,
          next_step: 'The user ended this review from the browser. Do not reopen it unless they ask; pass reopen:true when they do.'
        });
      }
      watchSession(session);
      broadcastPresence(session.key);
      return sendJson(res, 200, {
        status: 'open',
        key: session.key,
        file: session.file,
        url: `/canvas/${session.key}`,
        liveTab: hasLiveTab(session.key),
        ...(streamOrder.length >= maxStreams
          ? { note: `${streamOrder.length} canvases are holding the live feed (budget ${maxStreams}); the one you looked at longest ago pauses its live updates. Close canvas tabs you no longer need.` }
          : {})
      });
    }

    if (req.method === 'POST' && pathname === '/api/show') {
      const body = await readJsonBody(req);
      const key = typeof body.key === 'string' && /^[a-f0-9]{12}$/.test(body.key) ? body.key : null;
      if (!key || !store.get(key)) return sendJson(res, 404, { error: 'unknown session' });
      return sendJson(res, 200, await showPage(key, { newTab: Boolean(body.newTab) }));
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      return sendJson(res, 200, { sessions: store.list().map(x => ({ ...x, liveTab: hasLiveTab(x.key) })) });
    }

    if (req.method === 'GET' && pathname === '/api/await') {
      const file = url.searchParams.get('file');
      if (!file) return sendJson(res, 400, { error: 'file query parameter is required' });
      const session = store.findByFile(file);
      if (!session) return sendJson(res, 200, { status: 'missing' });
      const key = session.key;
      const timeoutRaw = url.searchParams.get('timeoutMs');
      const timeoutMs = timeoutRaw === null ? null : Math.max(0, Number.parseInt(timeoutRaw, 10) || 0);

      const first = store.takeFeedback(key);
      if (first.status !== 'waiting') {
        if (first.status === 'feedback') {
          workingKeys.add(key);
          broadcast(key, 'task-sync', { tasks: store.get(key).tasks || [] });
        }
        broadcastPresence(key);
        return sendJson(res, 200, first);
      }

      // Long poll: hold the request open until feedback or session end.
      noteConnectionOpened();
      awaitCounts.set(key, (awaitCounts.get(key) || 0) + 1);
      workingKeys.delete(key);
      broadcastPresence(key);

      let settled = false;
      let heartbeat = null;
      let waitTimer = null;
      const finish = payload => {
        if (settled) return;
        settled = true;
        cleanup();
        if (payload) {
          if (payload.status === 'feedback') {
            workingKeys.add(key);
            broadcast(key, 'task-sync', { tasks: store.get(key).tasks || [] });
          }
          res.end(JSON.stringify(payload));
        }
        broadcastPresence(key);
        noteConnectionClosed();
      };
      const onWake = () => {
        const result = store.takeFeedback(key);
        if (result.status !== 'waiting') finish(result);
      };
      // Settle held polls on shutdown so server.close() can complete; the
      // CLI tells agents to simply re-run await.
      const onServerClose = () =>
        finish({ status: 'waiting', note: 'canvas server is shutting down; re-run await' });
      const cleanup = () => {
        wake.removeListener(`wake:${key}`, onWake);
        wake.removeListener('server-close', onServerClose);
        clearInterval(heartbeat);
        clearTimeout(waitTimer);
        awaitCounts.set(key, Math.max(0, (awaitCounts.get(key) || 1) - 1));
      };

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      // Leading whitespace keeps the connection visibly alive without
      // corrupting the JSON payload written at the end.
      res.write(' ');
      heartbeat = setInterval(() => {
        if (!settled) res.write(' ');
      }, heartbeatMs);
      if (timeoutMs !== null) {
        waitTimer = setTimeout(() => finish({ status: 'waiting' }), timeoutMs);
      }
      wake.on(`wake:${key}`, onWake);
      wake.once('server-close', onServerClose);
      req.on('close', () => finish(null));
      return undefined;
    }

    if (req.method === 'POST' && pathname === '/api/end') {
      const body = await readJsonBody(req);
      if (!body.file || typeof body.file !== 'string') {
        return sendJson(res, 400, { error: 'file is required' });
      }
      const session = store.findByFile(body.file);
      if (!session) return sendJson(res, 404, { error: 'no session for that file' });
      // Notes nobody took go back to the agent, not into a closed session (F14/F22).
      const left = store.takeFeedback(session.key);
      endSession(session.key, 'agent');
      if (left.status !== 'feedback') return sendJson(res, 200, { status: 'ended', endedBy: 'agent' });
      broadcast(session.key, 'task-sync', { tasks: store.get(session.key).tasks || [] });
      return sendJson(res, 200, { status: 'ended', endedBy: 'agent', undelivered: left.items,
        next_step: 'The human left notes you never took: address these notes before stopping, then report in chat.' });
    }

    const ratingsMatch = pathname.match(/^\/api\/session\/([a-f0-9]{12})\/ratings$/);
    if (ratingsMatch && req.method === 'GET') {
      const session = store.get(ratingsMatch[1]);
      if (!session) return sendJson(res, 404, { error: 'unknown session' });
      return sendJson(res, 200, { ratings: latestRatings(ratingsFile, session.file) });
    }

    const sessionMatch = pathname.match(/^\/api\/session\/([a-f0-9]{12})\/(feedback|end|reopen|reply|resolve|save|gone|storage|image|file)$/);
    if (sessionMatch && req.method === 'POST') {
      const [, key, action] = sessionMatch;
      const session = store.get(key);
      if (!session) return sendJson(res, 404, { error: 'unknown session' });

      if (action === 'gone') { // the tab's goodbye beacon on close
        parkedTabs.delete(key);
        return sendJson(res, 200, { status: 'gone' });
      }

      if (action === 'feedback') {
        const body = await readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const result = store.queueFeedback(key, items, { endSession: Boolean(body.endSession) });
        if (!result) {
          return sendJson(res, 409, {
            status: 'user-ended',
            error: 'you closed this page; reopen it to send (POST /api/session/<key>/reopen)'
          });
        }
        if (result.rejected) return sendJson(res, 400, { error: 'rejected', rejected: result.rejected });
        const reopened = result.reopened && !body.endSession; // hand-off closes it again in the same call
        if (workingKeys.has(key)) setTimeout(() => broadcastPresence(key), staleNoteMs + 50).unref(); // chip goes honest on its own
        if (reopened) watchSession(result.session);
        const ratings = result.accepted.filter(it => it.kind === 'rating');
        let journalError = null; // the rating is already queued: wake the agent anyway, so no retry duplicates it (F11)
        if (ratings.length) {
          const lines = ratings.map(r => JSON.stringify({ file: r.file, subject: r.subject, score: r.score, comment: r.comment, skill: r.skill, prompt: r.prompt, ts: r.ts }) + '\n');
          try {
            fs.mkdirSync(path.dirname(ratingsFile), { recursive: true });
            fs.appendFileSync(ratingsFile, lines.join(''));
          } catch (err) {
            log(`[eddie] ratings journal write failed: ${err.message}`);
            journalError = err.message;
          }
        }
        wake.emit(`wake:${key}`);
        broadcast(key, 'chat-sync', { chat: store.get(key).chat });
        if (body.endSession) {
          broadcast(key, 'ended', { endedBy: 'user' });
          unwatchSession(key); // same tail as endSession() (F15)
        }
        broadcastPresence(key);
        return sendJson(res, 200, { status: 'queued', accepted: result.accepted.length, pending: result.pending,
          ...(reopened ? { reopened: true } : {}), ...(journalError ? { journalError } : {}) });
      }

      if (action === 'image') { // a picture for a note or a chat message; the item carries its name
        let buf;
        try {
          buf = await readBody(req, MAX_IMAGE_BYTES);
        } catch (err) {
          if (err.status !== 413) throw err;
          res.setHeader('connection', 'close');
          return sendJson(res, 413, { error: `image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB` });
        }
        const image = store.saveImage(buf);
        if (!image) return sendJson(res, 415, { error: 'not a PNG, JPEG, GIF or WebP image' });
        return sendJson(res, 200, { image });
      }

      if (action === 'file') { // any file (PDF, a spreadsheet) for a note or a chat message
        let buf;
        try {
          buf = await readBody(req, MAX_IMAGE_BYTES);
        } catch (err) {
          if (err.status !== 413) throw err;
          res.setHeader('connection', 'close');
          return sendJson(res, 413, { error: `file is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB` });
        }
        const saved = store.saveFile(buf, { name: url.searchParams.get('name'), type: req.headers['content-type'] });
        if (!saved) return sendJson(res, 400, { error: 'empty file' });
        return sendJson(res, 200, { file: saved });
      }

      if (action === 'reopen') {
        store.open(session.file, { reopen: true });
        watchSession(session);
        broadcastPresence(key);
        return sendJson(res, 200, { status: 'open' });
      }

      if (action === 'end') {
        endSession(key, 'user');
        return sendJson(res, 200, { status: 'ended', endedBy: 'user' });
      }

      if (action === 'reply') {
        const body = await readJsonBody(req);
        if (!body.text || typeof body.text !== 'string') {
          return sendJson(res, 400, { error: 'text is required' });
        }
        const problem = body.options === undefined ? null : askOptionsProblem(body.options);
        if (problem) return sendJson(res, 400, { error: problem });
        const entry = store.addAgentReply(key, body.text, body.options || null);
        broadcast(key, 'chat-sync', { chat: store.get(key).chat });
        return sendJson(res, 200, { status: 'sent', at: entry.at });
      }

      if (action === 'storage') { // the page's localStorage/sessionStorage, relayed by the chrome
        const body = await readJsonBody(req);
        const next = { ...(session.storage || {}) };
        for (const area of ['localStorage', 'sessionStorage']) {
          const vals = body[area];
          if (vals === undefined) continue;
          if (!vals || typeof vals !== 'object' || Array.isArray(vals) || Object.values(vals).some(v => typeof v !== 'string')) {
            return sendJson(res, 400, { error: `${area} must be an object of strings` });
          }
          next[area] = vals;
        }
        if (Buffer.byteLength(JSON.stringify(next)) > STORAGE_LIMIT_BYTES) {
          return sendJson(res, 413, { error: `page storage is over ${STORAGE_LIMIT_BYTES / 1024} KB` });
        }
        store.setStorage(key, next);
        return sendJson(res, 200, { status: 'saved' });
      }

      if (action === 'resolve') {
        const body = await readJsonBody(req);
        const result = store.resolveTasks(key, body.resolutions);
        if (!result) return sendJson(res, 404, { error: 'unknown session' });
        broadcast(key, 'task-sync', { tasks: store.get(key).tasks || [] });
        // Last open task closed — the agent is done, even if it never long-polls again (one-shot handlers).
        if (!(store.get(key).tasks || []).some(t => t.status === 'sent') && workingKeys.delete(key)) broadcastPresence(key);
        return sendJson(res, 200, { status: 'resolved', updated: result.updated });
      }

      if (action === 'save') {
        // Live-edit write-back. Only HTML artifacts round-trip: a markdown
        // artifact is served as rendered HTML that can't be turned back into
        // its source, so its edits stay agent-mediated. Bigger cap than the
        // default — a full standalone HTML page can exceed 1 MB.
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        if (typeof body.html !== 'string' || !body.html) {
          return sendJson(res, 400, { error: 'html is required' });
        }
        const ext = path.extname(session.file).toLowerCase();
        if (ext !== '.html' && ext !== '.htm') {
          return sendJson(res, 409, { error: 'artifact is not directly editable (only .html/.htm write back to disk)' });
        }
        // base = the ETag of the version the reviewer edited. Only the file
        // part counts: the page saving its storage, or a server restart,
        // changes the seed, not the file. No base (older chrome) = no check.
        // ponytail: size+mtime, a same-size rewrite in the same ms slips past; sha1 the file if that ever bites.
        let etag;
        try {
          if (typeof body.base === 'string' && body.base) {
            const tail = etagFor(fs.statSync(session.file), '').replace(/^"eddie-/, '');
            if (!body.base.endsWith(tail)) {
              return sendJson(res, 409, { error: 'the file changed since this page was loaded', conflict: true });
            }
          }
          selfWrites.set(key, sha1(body.html)); // suppress the watcher reload for this write
          fs.writeFileSync(session.file, body.html);
          etag = etagFor(fs.statSync(session.file), docSeedOf(session));
        } catch (err) {
          return sendJson(res, 500, { error: 'save failed: ' + err.message });
        }
        return sendJson(res, 200, { status: 'saved', bytes: Buffer.byteLength(body.html), etag });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  // Ration the live streams. The oldest connection yields — the canvas you
  // looked at longest ago — because the one you just opened is the one you are
  // waiting on. A yielded canvas keeps working (feedback still posts, the
  // document still renders); only its live feed pauses, and it says so.
  function enforceStreamBudget(incoming = 0) {
    while (streamOrder.length + incoming > maxStreams) {
      const oldest = streamOrder.shift();
      const clients = sseClients.get(oldest.key);
      if (clients) {
        clients.delete(oldest.res);
        if (clients.size === 0) sseClients.delete(oldest.key);
      }
      try {
        oldest.res.write(`event: yielded\ndata: ${JSON.stringify({ live: streamOrder.length, budget: maxStreams })}\n\n`);
        oldest.res.end();
      } catch {
        // already gone; the close handler has cleaned up after it
      }
      log(`[eddie] stream budget ${maxStreams} reached — ${oldest.key} yielded its live feed`);
    }
  }

  function handleEvents(req, res, key) {
    const session = store.get(key);
    if (!session) return sendJson(res, 404, { error: 'unknown session' });
    noteConnectionOpened();
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive'
    });
    res.write(`event: chat-sync\ndata: ${JSON.stringify({ chat: session.chat })}\n\n`);
    res.write(`event: presence\ndata: ${JSON.stringify(presencePayload(key))}\n\n`);
    res.write(`event: task-sync\ndata: ${JSON.stringify({ tasks: session.tasks || [] })}\n\n`);
    const feed = readFeed(session);
    if (feed !== null) res.write(`event: feed\ndata: ${JSON.stringify(feed)}\n\n`);
    if (!sseClients.has(key)) sseClients.set(key, new Set());
    sseClients.get(key).add(res);
    tabSeenAt.set(key, Date.now());
    enforceStreamBudget(1); // free a slot before taking one, not after
    streamOrder.push({ key, res });
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    if (ping.unref) ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      const clients = sseClients.get(key);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) sseClients.delete(key);
      }
      const at = streamOrder.findIndex(entry => entry.res === res);
      if (at !== -1) streamOrder.splice(at, 1);
      noteConnectionClosed();
    });
  }

  function serveArtifact(req, res, key, assetPath) {
    const session = store.get(key);
    if (!session) return sendHtml(res, 404, '<h1>Unknown session</h1>');

    if (!assetPath) {
      const startedAt = Date.now();
      let stat;
      try {
        stat = fs.statSync(session.file);
      } catch {
        return sendArtifactMissing(res, session.file);
      }
      const docSeed = docSeedOf(session);
      const etag = etagFor(stat, docSeed);
      if (req && req.headers['if-none-match'] === etag) {
        log(`[eddie] GET /artifact/${key}/ 304 revalidated ${session.file}`);
        res.writeHead(304, { etag, 'cache-control': 'no-cache' });
        return res.end();
      }
      // HEAD asks one question: did the file change while the tab was parked?
      // The ETag answers it — never read (or render) a megabyte to say "no".
      if (req && req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag, 'cache-control': 'no-cache' });
        return res.end();
      }
      let content;
      try {
        content = fs.readFileSync(session.file, 'utf8');
      } catch {
        return sendArtifactMissing(res, session.file);
      }
      // The agent may still be mid-write when the watcher fires: if the file
      // changed between stat and read, re-stat and re-read once so we never
      // serve (or ETag) a truncated document.
      const after = fs.statSync(session.file);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        stat = after;
        content = fs.readFileSync(session.file, 'utf8');
      }
      const finalEtag = etagFor(stat, docSeed);
      const ext = path.extname(session.file).toLowerCase();
      let html;
      if (ext === '.md' || ext === '.markdown') {
        html = renderMarkdownArtifactHtml(renderMarkdown(content), {
          title: path.basename(session.file),
          sdkSrc: '/sdk.js'
        });
      } else {
        html = injectSdk(content, session.storage || {});
      }
      log(
        `[eddie] GET /artifact/${key}/ 200 ${(Buffer.byteLength(html) / 1024).toFixed(1)}KB ` +
        `${(Date.now() - startedAt).toFixed(1)}ms ${session.file}`
      );
      return sendHtml(res, 200, html, { csp: 'artifact', extraHeaders: { etag: finalEtag, 'cache-control': 'no-cache' } });
    }

    // Sibling assets resolve relative to the artifact's directory and must
    // stay confined to it.
    const baseDir = path.dirname(session.file);
    let resolved = path.resolve(baseDir, assetPath);
    if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
      return sendJson(res, 403, { error: 'asset path escapes artifact directory' });
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
      // A link to a sibling folder ("demo/") means its index page. Reading the
      // folder itself as a file used to kill the whole server (EISDIR).
      // ponytail: "demo" without the slash gets the page but its relative links break; add a redirect if it bites.
      if (stat.isDirectory()) {
        resolved = path.join(resolved, 'index.html');
        stat = fs.statSync(resolved);
      }
    } catch {
      return sendJson(res, 404, { error: 'asset not found' });
    }
    if (!stat.isFile()) return sendJson(res, 404, { error: 'asset not found' });
    // A symlink inside the folder may point anywhere: confine the real target too.
    // baseDir is canonical already (session.file went through realpath).
    try { resolved = fs.realpathSync(resolved); } catch { return sendJson(res, 404, { error: 'asset not found' }); }
    if (!resolved.startsWith(baseDir + path.sep)) {
      return sendJson(res, 403, { error: 'asset path escapes artifact directory' });
    }
    // A file can vanish or turn unreadable between stat and read: drop that response, not the server.
    const dropOnError = () => res.destroy();
    const ext = path.extname(resolved).toLowerCase();
    if ((ext === '.html' || ext === '.htm') && stat.isFile()) {
      let content;
      try { content = fs.readFileSync(resolved, 'utf8'); } catch { return sendJson(res, 404, { error: 'asset not found' }); }
      return sendHtml(res, 200, injectSdk(content), { csp: 'artifact', extraHeaders: { 'cache-control': 'no-store' } });
    }
    const type = CONTENT_TYPES[ext] || 'application/octet-stream';
    // An .svg runs its own scripts when opened directly: same sandbox as a page.
    const guard = ext === '.svg' ? { 'content-security-policy': ARTIFACT_CSP } : { 'x-content-type-options': 'nosniff' };
    // Range support so <video>/<audio> can stream and seek (Safari требует 206,
    // иначе media вообще не проигрывается). Без Range-заголовка отдаём файл целиком.
    const parsed = parseByteRange(req && req.headers && req.headers.range, stat.size);
    if (parsed && parsed.unsatisfiable) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}`, 'accept-ranges': 'bytes' });
      return res.end();
    }
    if (parsed) {
      const { start, end } = parsed;
      res.writeHead(206, {
        ...guard, 'content-type': type, 'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': String(end - start + 1), 'cache-control': 'no-store'
      });
      return fs.createReadStream(resolved, { start, end }).on('error', dropOnError).pipe(res);
    }
    res.writeHead(200, {
      ...guard, 'content-type': type, 'accept-ranges': 'bytes',
      'content-length': String(stat.size), 'cache-control': 'no-store'
    });
    return fs.createReadStream(resolved).on('error', dropOnError).pipe(res);
  }

  const server = http.createServer((req, res) => {
    // close() stops new connections, not new requests on sockets that outlived
    // it: answer those with a goodbye so the socket goes too.
    if (closed) {
      // A live feed answered with an error status never reconnects (the browser
      // gives up for good); a dropped socket does, and finds the next server.
      if (req.url.startsWith('/events/')) return void req.socket.destroy();
      res.writeHead(503, { connection: 'close' });
      return res.end();
    }
    // Any traffic counts as life, not just held sockets. A parked canvas tab
    // (hidden: it handed its event-stream socket back) lives on cheap pings
    // alone, and must still keep its server up — otherwise the reviewer
    // switches back to a canvas whose server idled out from under it.
    noteConnectionOpened();
    res.on('close', noteConnectionClosed);
    if (!isAllowedHostHeader(req.headers.host, allowedHostnames)) {
      return sendJson(res, 403, { error: 'forbidden host header' });
    }
    if (!isAllowedOrigin(req.headers.origin, allowedHostnames, req.headers.host, trustedHosts)) {
      return sendJson(res, 403, { error: 'forbidden origin' });
    }
    // A foreign page's <img>/no-cors request carries no Origin, but a browser
    // always says where it comes from in Sec-Fetch-Site. The CLI sends none of
    // these; the canvas calls the API same-origin. Only the CLI awaits, so any
    // browser request there (Sec-Fetch-Mode) is foreign. Navigation to
    // /canvas/* and /artifact/* stays open.
    const reqPath = req.url.split('?')[0];
    if (reqPath.startsWith('/api/') || reqPath === '/shutdown') {
      const site = req.headers['sec-fetch-site'];
      if ((site && site !== 'same-origin') || (reqPath === '/api/await' && req.headers['sec-fetch-mode'])) {
        return sendJson(res, 403, { error: 'forbidden cross-site request' });
      }
    }
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host}`);
    } catch {
      return sendJson(res, 400, { error: 'bad request url' }); // thrown here, it took the whole server down
    }
    const { pathname } = url;

    Promise.resolve()
      .then(() => {
        if (req.method === 'GET' && pathname === '/health') {
          const tab = url.searchParams.get('tab'); // a parked canvas saying it is still open
          if (tab && store.get(tab)) parkedTabs.set(tab, Date.now());
          return sendJson(res, 200, {
            ok: true, app: 'eddie', version,
            streams: streamOrder.length, streamBudget: maxStreams
          });
        }
        if (req.method === 'POST' && pathname === '/shutdown') {
          sendJson(res, 200, { status: 'stopping' });
          setImmediate(() => {
            if (onIdleShutdown) onIdleShutdown();
          });
          return undefined;
        }
        if (req.method === 'GET' && pathname === '/') {
          return sendHtml(res, 200, renderSessionListHtml(store.list()));
        }
        if (req.method === 'GET' && pathname === '/canvas.css') {
          res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(canvasCss());
        }
        if (req.method === 'GET' && pathname === '/client.js') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(canvasClientJs());
        }
        if (req.method === 'GET' && pathname === '/sdk.js') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(artifactSdkJs());
        }
        const canvasMatch = pathname.match(/^\/canvas\/([a-f0-9]{12})$/);
        if (req.method === 'GET' && canvasMatch) {
          const session = store.get(canvasMatch[1]);
          if (!session) return sendHtml(res, 404, '<h1>Unknown session</h1>');
          return sendHtml(res, 200, renderCanvasHtml(session, { version }));
        }
        const manifestMatch = pathname.match(/^\/manifest\/([a-f0-9]{12})\.webmanifest$/);
        if (req.method === 'GET' && manifestMatch) {
          const session = store.get(manifestMatch[1]);
          const app = session && appMeta(session.file);
          if (!app) return sendHtml(res, 404, '<h1>Not an app page</h1>');
          const base = `/artifact/${session.key}/`;
          const start = `/canvas/${session.key}`;
          const icons = [[app.icon, 'any'], [app.maskable, 'maskable']].filter(([src]) => src)
            .map(([src, purpose]) => ({ src: base + src, sizes: '512x512', type: 'image/png', purpose }));
          res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' });
          return res.end(JSON.stringify({ id: start, name: app.name, short_name: app.name, start_url: start, scope: start, display: 'standalone', icons }));
        }
        const eventsMatch = pathname.match(/^\/events\/([a-f0-9]{12})$/);
        if (req.method === 'GET' && eventsMatch) {
          return handleEvents(req, res, eventsMatch[1]);
        }
        const artifactMatch = pathname.match(/^\/artifact\/([a-f0-9]{12})\/(.*)$/);
        if ((req.method === 'GET' || req.method === 'HEAD') && artifactMatch) {
          const assetPath = decodeURIComponent(artifactMatch[2]);
          return serveArtifact(req, res, artifactMatch[1], assetPath || null);
        }
        if (pathname.startsWith('/api/')) {
          return handleApi(req, res, url);
        }
        return sendJson(res, 404, { error: 'not found' });
      })
      .catch(error => {
        if (!res.headersSent) sendJson(res, 400, { error: error.message });
        else res.end();
      });
  });

  function close() {
    closed = true;
    clearTimeout(idleTimer);
    for (const key of watchers.keys()) unwatchSession(key);
    for (const clients of sseClients.values()) {
      for (const client of clients) client.end();
    }
    sseClients.clear();
    wake.emit('server-close');
    return new Promise((resolve, reject) => {
      // Browser keep-alive sockets would otherwise hold close() open. A socket
      // busy at this instant goes idle a moment later, so keep sweeping; one
      // stuck mid-request is cut after 2 s. Without this a tab's reconnect over
      // a surviving socket kept a "closed" server alive forever.
      const sweep = setInterval(() => server.closeIdleConnections?.(), 50);
      const force = setTimeout(() => server.closeAllConnections?.(), 2000);
      server.close(error => {
        clearInterval(sweep);
        clearTimeout(force);
        error ? reject(error) : resolve();
      });
      server.closeIdleConnections?.();
    });
  }

  function listen(port = resolvePort()) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        armIdleTimer();
        resolve({ port: server.address().port, host });
      });
    });
  }

  return { server, listen, close, presenceFor, presencePayload, hasLiveTab, watchSession };
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  createPlanCanvasServer,
  injectSdk,
  parseByteRange,
  resolveIdleTimeoutMs,
  resolveMaxStreams,
  resolvePort,
  resolveRatingsFile
};
