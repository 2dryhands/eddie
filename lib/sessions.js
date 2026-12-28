'use strict';

/**
 * Eddie session store.
 *
 * Sessions are keyed by the canonical artifact file path so agents never
 * juggle opaque ids. State is persisted as JSON in the Eddie state
 * dir so queued human feedback survives a server restart.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FEEDBACK_KINDS = new Set(['chat', 'annotation', 'verdict', 'edit', 'rating', 'answer']);
const MAX_ASK_OPTIONS = 6;
const MAX_TEXT = 100000;
const MAX_EDIT = 50000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// A question with answer buttons: 2-6 non-empty labels. null = fine, else why not.
function askOptionsProblem(options) {
  if (!Array.isArray(options) || options.length < 2 || options.length > MAX_ASK_OPTIONS) return `give 2-${MAX_ASK_OPTIONS} options`;
  if (options.some(o => typeof o !== 'string' || !o.trim())) return 'an option is empty';
  return null;
}
const VERDICTS = new Set(['approve', 'request-changes']);
const TASK_STATUSES = new Set(['done', 'answered', 'declined']);

function resolveStateDir(env = process.env) {
  const override = env.EDDIE_STATE_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(os.homedir(), '.eddie');
}

// Canonicalize so `./plan.md`, symlinks, and absolute paths all land on the
// same session. The native realpath returns the name as it is on disk, so
// `Plan.md`/`plan.md` and NFC/NFD «й» on APFS are one key; a deleted file
// resolves its folder, so /tmp/x.md keeps the key it had as /private/tmp/x.md
// (sweep 23.12, F4/F6/F24/F51/F52).
function canonicalizeArtifactPath(filePath) {
  const absolute = path.resolve(filePath);
  let real;
  try {
    real = fs.realpathSync.native(absolute);
  } catch {
    try {
      real = path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
    } catch {
      real = absolute;
    }
  }
  return real.normalize('NFC');
}

// The key sessions got before the native realpath: kept so a session saved
// then is still found by its path.
function legacySessionKeyFor(filePath) {
  const absolute = path.resolve(filePath);
  try {
    return sessionKeyFor(fs.realpathSync(absolute));
  } catch {
    return sessionKeyFor(absolute);
  }
}

function sessionKeyFor(canonicalPath) {
  return crypto.createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12);
}

function nowIso() {
  return new Date().toISOString();
}

function sanitizeText(value, maxLength = 4000) {
  if (typeof value !== 'string') return '';
  return value.slice(0, maxLength);
}

// Pictures attached to a note or a chat message. The type comes from the
// file's first bytes, never from the client; SVG is a script, not a picture.
const IMAGE_NAME = /^[a-f0-9]{16}\.(png|jpg|gif|webp)$/;
const MAX_IMAGES_PER_ITEM = 10;
// Any other file (a PDF, a spreadsheet) for the agent to read. Never served back
// over HTTP, so the type only picks the extension: the name's, else the type's, else .bin.
const FILE_NAME = /^[a-f0-9]{16}\.[a-z0-9]{1,8}$/;
const EXT_BY_TYPE = {
  'application/pdf': 'pdf', 'text/csv': 'csv', 'text/plain': 'txt', 'text/markdown': 'md', 'text/html': 'html',
  'application/json': 'json', 'application/zip': 'zip', 'application/msword': 'doc', 'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp'
};
function fileExtFor(name, type) {
  const m = /\.([a-z0-9]{1,8})$/.exec(String(name || '').toLowerCase());
  return m ? m[1] : EXT_BY_TYPE[String(type || '').split(';')[0].trim().toLowerCase()] || 'bin';
}
// Names only from the client; the server builds the path and checks the file is ours.
function ownPaths(names, pattern, dir) {
  return Array.isArray(names)
    ? [...new Set(names.filter(n => typeof n === 'string' && pattern.test(n)))]
      .map(n => path.join(dir, n)).filter(p => fs.existsSync(p)).slice(0, MAX_IMAGES_PER_ITEM)
    : [];
}
function imageExtFor(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.slice(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function isValidScore(score) {
  return Number.isInteger(score) && score >= 1 && score <= 10;
}

// Normalize one browser-submitted feedback item into the shape delivered to
// the agent. Returns null for unusable input rather than throwing so a
// malformed item can never wedge the queue.
function normalizeFeedbackItem(raw, counter, imagesDir = null, filesDir = null) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = FEEDBACK_KINDS.has(raw.kind) ? raw.kind : null;
  if (!kind) return null;
  const item = {
    id: `fb-${counter}`,
    kind,
    // Not cut to a short limit: the request body is already capped (MAX_BODY_BYTES),
    // and a silently cut note or edit is worse than a big one (sweep 23.12, F10/F43).
    text: sanitizeText(raw.text, MAX_TEXT),
    at: nowIso()
  };
  const attachable = kind === 'annotation' || kind === 'chat';
  const images = imagesDir && attachable ? ownPaths(raw.images, IMAGE_NAME, imagesDir) : [];
  const files = filesDir && attachable ? ownPaths(raw.files, FILE_NAME, filesDir) : [];
  if (images.length) item.images = images;
  if (files.length) item.files = files;
  const attached = images.length + files.length;
  if (kind === 'verdict') {
    if (!VERDICTS.has(raw.verdict)) return null;
    item.verdict = raw.verdict;
  }
  if (kind === 'annotation') {
    const anchor = raw.anchor && typeof raw.anchor === 'object' ? raw.anchor : null;
    if (!anchor || typeof anchor.selector !== 'string') return null;
    item.anchor = {
      selector: sanitizeText(anchor.selector, 4000), // full path to body (F40), several joined on multi-pick
      tag: sanitizeText(anchor.tag, 60),
      snippet: sanitizeText(anchor.snippet, 400)
    };
    // Sibling page the note came from (cases.html -> case-x.html); absent = the root file.
    if (anchor.page && typeof anchor.page === 'string') item.anchor.page = sanitizeText(anchor.page, 300);
    if (anchor.textRange && typeof anchor.textRange === 'object') {
      item.anchor.textRange = {
        text: sanitizeText(anchor.textRange.text, 1000)
      };
    }
    if (!item.text && !attached) return null;
  }
  if (kind === 'edit') {
    const anchor = raw.anchor && typeof raw.anchor === 'object' ? raw.anchor : null;
    const edit = raw.edit && typeof raw.edit === 'object' ? raw.edit : null;
    if (!anchor || typeof anchor.selector !== 'string' || !edit) return null;
    const before = sanitizeText(edit.before, MAX_EDIT);
    const after = sanitizeText(edit.after, MAX_EDIT);
    if (!before || !after || before === after) return null;
    item.anchor = {
      selector: sanitizeText(anchor.selector, 4000), // full path to body (F40), several joined on multi-pick
      tag: sanitizeText(anchor.tag, 60),
      snippet: sanitizeText(anchor.snippet, 400)
    };
    // Sibling page the note came from (cases.html -> case-x.html); absent = the root file.
    if (anchor.page && typeof anchor.page === 'string') item.anchor.page = sanitizeText(anchor.page, 300);
    item.edit = { before, after };
  }
  if (kind === 'rating') {
    // Design score 1-10 (10 = top). `subject` is the variant on screen, as the
    // artifact names it via data-eddie-subject; the server fills file + default.
    if (!isValidScore(raw.score)) return null;
    item.score = raw.score;
    item.subject = sanitizeText(raw.subject, 200);
    item.comment = item.text;
    // What was being rated: the design skill + prompt the page declared
    // (<meta name="eddie:design-skill|design-prompt">). null = not declared.
    item.skill = sanitizeText(raw.skill, 120).trim() || null;
    item.prompt = sanitizeText(raw.prompt, 8000).trim() || null;
  }
  if (kind === 'answer') {
    // Only the pointer comes from the client; queueFeedback fills question/answer from the ask.
    if (typeof raw.askId !== 'string' || !Number.isInteger(raw.index)) return null;
    item.askId = raw.askId;
    item.index = raw.index;
  }
  if (kind === 'chat' && !item.text && !attached) return null;
  // A page button's machine command (pult:show …) is for the agent only — the owner
  // shouldn't see it in the chat log or the task list (18.11, «техническое сообщение смущает»).
  if (kind === 'chat' && raw.silent === true) item.silent = true;
  return item;
}

function createSessionStore({ stateDir = resolveStateDir() } = {}) {
  const stateFile = path.join(stateDir, 'sessions.json');
  const imagesDir = path.join(stateDir, 'images');
  const filesDir = path.join(stateDir, 'files');
  let state = { sessions: {}, feedbackCounter: 0 };

  // A hand-edited or partially-written sessions.json can be missing fields
  // on individual sessions (chat/pendingFeedback/tasks) even when the file
  // as a whole parses as valid JSON. Every code path below assumes these are
  // arrays (.length, .push, .find, .filter) — normalize once on load so one
  // malformed session can never throw and brick the whole API.
  function normalizeSession(session) {
    if (!session || typeof session !== 'object') return session;
    if (!Array.isArray(session.chat)) session.chat = [];
    if (!Array.isArray(session.pendingFeedback)) session.pendingFeedback = [];
    if (!Array.isArray(session.tasks)) session.tasks = [];
    return session;
  }

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.sessions) {
        const sessions = {};
        for (const [key, session] of Object.entries(parsed.sessions)) {
          // F27: a null or file-less record would throw in list() and prune().
          if (session && typeof session === 'object' && typeof session.file === 'string') {
            sessions[key] = normalizeSession(session);
          }
        }
        state = {
          sessions,
          feedbackCounter: Number(parsed.feedbackCounter) || 0
        };
      }
    } catch (err) {
      // Missing or corrupt state starts fresh; queued feedback loss on a
      // corrupt file beats refusing to start at all. An unreadable file is
      // moved aside first so the next write does not destroy it (F26).
      if (err.code !== 'ENOENT') {
        try {
          fs.renameSync(stateFile, `${stateFile}.corrupt-${Date.now()}`);
        } catch {
          // nothing to keep aside
        }
      }
    }
  }

  // Sweep 23.12, F25: sessions.json grew forever. On start drop a session idle for
  // 30 days that is ended or whose file is gone, never one with feedback waiting;
  // then pictures and files no kept session names. The mtime limit spares an upload
  // the page still holds in an unsent draft, which the server does not know about.
  function prune() {
    const cutoff = Date.now() - RETENTION_MS;
    let dropped = false;
    for (const [key, s] of Object.entries(state.sessions)) {
      if (!s || s.pendingFeedback.length || !(Date.parse(s.updatedAt) < cutoff)) continue;
      if (s.status === 'ended' || !fs.existsSync(s.file)) {
        delete state.sessions[key];
        dropped = true;
      }
    }
    // ponytail: names are 16 random hex chars, so a substring match over the JSON is exact enough.
    const used = JSON.stringify(state.sessions);
    for (const dir of [imagesDir, filesDir]) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const p = path.join(dir, name);
        try {
          if (!used.includes(name) && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
        } catch {
          // a file we cannot stat or remove waits for the next start
        }
      }
    }
    if (dropped) persist();
  }

  function persist() {
    fs.mkdirSync(stateDir, { recursive: true });
    const tmpFile = `${stateFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state));
    fs.renameSync(tmpFile, stateFile);
  }

  load();
  prune();

  // Change one session in memory, then write. A failed write puts memory back as it
  // was and rethrows, so a note is never gone from both memory and disk (F23).
  function snapshot(session) {
    const json = JSON.stringify(session);
    const counter = state.feedbackCounter;
    return () => {
      for (const k of Object.keys(session)) delete session[k];
      Object.assign(session, JSON.parse(json));
      state.feedbackCounter = counter;
    };
  }
  function persistOr(restore) {
    try {
      persist();
    } catch (err) {
      restore();
      throw err;
    }
  }

  function get(key) {
    return state.sessions[key] || null;
  }

  function findByFile(filePath) {
    const canonical = canonicalizeArtifactPath(filePath);
    return get(sessionKeyFor(canonical)) || get(legacySessionKeyFor(filePath));
  }

  // Open (or resume) a session. A session the *user* ended from the browser
  // is sticky: it refuses a plain reopen so agents do not pop the browser
  // back up uninvited. Pass reopen:true only when the human asked.
  function open(filePath, { reopen = false } = {}) {
    const canonical = canonicalizeArtifactPath(filePath);
    const existing = findByFile(filePath);
    const key = existing ? existing.key : sessionKeyFor(canonical);
    if (existing && existing.status === 'ended' && existing.endedBy === 'user' && !reopen) {
      return { session: existing, refused: true };
    }
    const session = existing || {
      key,
      file: canonical,
      chat: [],
      pendingFeedback: [],
      tasks: [],
      createdAt: nowIso()
    };
    if (!session.tasks) session.tasks = [];
    session.status = 'open';
    delete session.endedBy;
    session.updatedAt = nowIso();
    state.sessions[key] = session;
    persist();
    return { session, refused: false };
  }

  // Queue feedback from the browser. Chat-shaped items are mirrored into the
  // session transcript immediately so the conversation panel stays coherent
  // across reloads.
  // A page the *agent* closed still looks alive in the reviewer's tab, so a
  // note sent there reopens it instead of bouncing (114 of 115 closed pages
  // were agent-closed). A page the reviewer closed stays shut until they
  // reopen it themselves.
  function queueFeedback(key, rawItems, { endSession = false } = {}) {
    const session = get(key);
    if (!session) return null;
    if (session.status === 'ended' && session.endedBy === 'user') return null;
    const restore = snapshot(session);
    const reopened = session.status === 'ended';
    if (reopened) {
      session.status = 'open';
      delete session.endedBy;
    }
    const accepted = [];
    const rejected = [];
    for (const [index, raw] of (Array.isArray(rawItems) ? rawItems : []).entries()) {
      state.feedbackCounter += 1;
      const item = normalizeFeedbackItem(raw, state.feedbackCounter, imagesDir, filesDir);
      if (!item) {
        rejected.push({ index, reason: raw && FEEDBACK_KINDS.has(raw.kind) ? `invalid ${raw.kind} item` : 'unknown kind' });
        continue;
      }
      if (item.kind === 'answer') {
        // One answer per question; the label comes from what the agent asked, not the client.
        const ask = session.chat.find(m => m.kind === 'ask' && m.askId === item.askId);
        if (!ask || ask.answered !== undefined || !(item.index >= 0 && item.index < ask.options.length)) {
          rejected.push({ index, reason: 'unknown question, already answered, or no such option' });
          continue;
        }
        ask.answered = item.index;
        Object.assign(item, { text: ask.options[item.index], question: ask.text, answer: ask.options[item.index],
          index: item.index, askId: item.askId });
      }
      if (item.kind === 'rating') {
        item.file = session.file;
        item.subject = item.subject || path.basename(session.file);
        item.ts = item.at;
      }
      accepted.push(item);
    }
    // All or nothing: the page keeps what it sent and says why, instead of half of it vanishing.
    if (rejected.length) {
      restore();
      return { rejected, accepted: [], pending: session.pendingFeedback.length, session, reopened: false };
    }
    session.pendingFeedback.push(...accepted);
    for (const item of accepted.filter(i => !i.silent)) {
      // `text` stays the chatLineFor() rendering (English label baked in) for
      // backward compat with legacy sessions and any agent-facing reading of
      // chat. Verdict entries additionally carry `verdict` (approve /
      // request-changes, so the client can localize the label) and `vtext`
      // (the raw user comment, if any, so the client doesn't have to parse
      // it back out of `text`).
      const entry = { role: 'user', kind: item.kind, text: chatLineFor(item), at: item.at };
      if (item.kind === 'verdict') {
        entry.verdict = item.verdict;
        entry.vtext = item.text;
      }
      session.chat.push(entry);
    }
    if (endSession) {
      session.status = 'ended';
      session.endedBy = 'user';
    } else if (accepted.length > 0) {
      session.status = 'feedback';
    }
    session.updatedAt = nowIso();
    persistOr(restore);
    return { accepted, pending: session.pendingFeedback.length, session, reopened };
  }

  // Deliver-and-drain: feedback is handed to exactly one await call, after
  // which the session flips back to open. An ended session keeps reporting
  // ended (with attribution) so agents know to stop polling.
  function takeFeedback(key) {
    const session = get(key);
    if (!session) return { status: 'missing' };
    if (session.pendingFeedback.length > 0) {
      const restore = snapshot(session);
      const items = session.pendingFeedback;
      session.pendingFeedback = [];
      for (const item of items) {
        if (item.kind === 'verdict' || item.kind === 'rating' || item.kind === 'answer' || item.silent) continue;
        session.tasks.push({ id: item.id, kind: item.kind, text: item.text, anchor: item.anchor,
          edit: item.edit, images: item.images, files: item.files, at: item.at, status: 'sent' });
      }
      const result = { status: 'feedback', items };
      if (session.status === 'ended') {
        result.sessionEnded = true;
        result.endedBy = session.endedBy;
      } else {
        session.status = 'open';
      }
      session.updatedAt = nowIso();
      persistOr(restore);
      return result;
    }
    if (session.status === 'ended') {
      return { status: 'ended', endedBy: session.endedBy };
    }
    return { status: 'waiting' };
  }

  // Content-addressed: the same picture pasted twice is one file. null = not a picture.
  function saveImage(buf) {
    const ext = imageExtFor(buf);
    if (!ext) return null;
    const name = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) + '.' + ext;
    const file = path.join(imagesDir, name);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(imagesDir, { recursive: true });
      fs.writeFileSync(file, buf);
    }
    return name;
  }

  // Same, for any file; null = empty.
  function saveFile(buf, { name, type } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
    const out = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) + '.' + fileExtFor(name, type);
    const file = path.join(filesDir, out);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(filesDir, { recursive: true });
      fs.writeFileSync(file, buf);
    }
    return out;
  }

  function addAgentReply(key, text, options = null) {
    const session = get(key);
    if (!session) return null;
    const entry = { role: 'agent', kind: 'chat', text: sanitizeText(text), at: nowIso() };
    if (options) {
      state.feedbackCounter += 1;
      Object.assign(entry, { kind: 'ask', askId: `ask-${state.feedbackCounter}`, options: options.map(o => sanitizeText(o, 200).trim()) });
    }
    session.chat.push(entry);
    session.updatedAt = nowIso();
    persist();
    return entry;
  }

  // The page's own localStorage/sessionStorage, so it outlives the iframe.
  function setStorage(key, storage) {
    const session = get(key);
    // Same values: no write. sessions.json is watched (the pult's launchd job) — a page re-saving
    // its unchanged filter on every feed event would wake that watcher in a loop (review 18.11).
    if (!session || JSON.stringify(session.storage || {}) === JSON.stringify(storage)) return;
    session.storage = storage;
    persist();
  }

  function end(key, endedBy) {
    const session = get(key);
    if (!session) return null;
    session.status = 'ended';
    session.endedBy = endedBy === 'user' ? 'user' : 'agent';
    session.updatedAt = nowIso();
    persist();
    return session;
  }

  function list() {
    return Object.values(state.sessions).map(session => ({
      key: session.key,
      file: session.file,
      status: session.status,
      endedBy: session.endedBy,
      pending: session.pendingFeedback.length,
      updatedAt: session.updatedAt
    }));
  }

  function hasOpenSessions() {
    return Object.values(state.sessions).some(session => session.status !== 'ended');
  }

  function resolveTasks(key, resolutions) {
    const session = get(key);
    if (!session) return null;
    let updated = 0;
    for (const r of Array.isArray(resolutions) ? resolutions : []) {
      if (!r || !TASK_STATUSES.has(r.status)) continue;
      const task = (session.tasks || []).find(t => t.id === r.id);
      if (!task) continue;
      task.status = r.status;
      task.note = sanitizeText(r.note || '', 1000);
      task.resolvedAt = nowIso();
      updated += 1;
    }
    if (updated) { session.updatedAt = nowIso(); persist(); }
    return { updated };
  }

  return {
    stateDir,
    stateFile,
    open,
    get,
    findByFile,
    queueFeedback,
    saveImage,
    saveFile,
    takeFeedback,
    addAgentReply,
    setStorage,
    end,
    list,
    hasOpenSessions,
    resolveTasks
  };
}

// One-line rendering of a feedback item for the conversation transcript.
function chatLineFor(item) {
  const pics = item.images && item.images.length ? ' 🖼 ' + item.images.length : '';
  const files = item.files && item.files.length ? ' 📎 ' + item.files.length : '';
  return (chatLineCore(item) + pics + files).trim();
}
function chatLineCore(item) {
  if (item.kind === 'verdict') {
    const label = item.verdict === 'approve' ? 'Approved the plan' : 'Requested changes';
    return item.text ? `${label}: ${item.text}` : label;
  }
  if (item.kind === 'annotation') {
    const where = item.anchor.snippet || item.anchor.selector;
    return `[${where}] ${item.text}`;
  }
  if (item.kind === 'rating') {
    return `★ ${item.score}/10 · ${item.subject}` + (item.comment ? ` — ${item.comment}` : '');
  }
  if (item.kind === 'answer') return `→ ${item.answer}`;
  if (item.kind === 'edit') {
    return '✏️ «' + item.edit.before.slice(0, 80) + '» → «' + item.edit.after.slice(0, 80) + '»';
  }
  return item.text;
}

module.exports = {
  askOptionsProblem,
  canonicalizeArtifactPath,
  legacySessionKeyFor,
  chatLineFor,
  createSessionStore,
  isValidScore,
  normalizeFeedbackItem,
  resolveStateDir,
  sessionKeyFor
};
