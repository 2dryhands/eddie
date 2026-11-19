'use strict';
/**
 * Records docs/demo.gif — the README demo: the agent opens a plan, a human
 * comments on it in the browser and hits Send, the agent gets JSON back.
 * Everything on screen is real: the real CLI, the real canvas, the real await
 * output. Needs Chrome, Node 22+ and ffmpeg.
 *
 * Run with: node docs/demo/record.js   (writes docs/demo.gif)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { sleep, waitFor, launchChrome, closeChrome, Cdp, evaluate } = require('../../tests/cdp');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'docs', 'demo.gif');
const W = 1100, H = 640, FPS = 10;

const PLAN = `# Launch plan: new pricing page

**What to check in this update**

- New: annual plan with two months free
- Fixed: EUR prices in the currency switcher
- Check: the launch date below

## Timeline

Launch is planned for Q3, right after the billing migration.

## Plans

| Plan | Monthly | Annual |
|------|---------|--------|
| Starter | $9 | $90 |
| Team | $29 | $290 |
`;

const COMMENT = 'Move this to Q4: legal review lands in October.';

function cli(env, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'eddie.js'), ...args], { env });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`eddie ${args[0]} exited ${code}: ${out}`))));
  });
}

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function terminal(lines) {
  const body = lines.map(l => (l.startsWith('$ ')
    ? `<div><span class="p">$</span> <b>${esc(l.slice(2))}</b></div>`
    : `<div class="o">${esc(l) || '&nbsp;'}</div>`)).join('');
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:#0b0d12;height:100vh;display:flex;align-items:center;justify-content:center">
<div style="width:${W - 120}px;background:#101218;border:1px solid #272c3e;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.5);overflow:hidden">
<div style="padding:9px 12px;border-bottom:1px solid #1d2130;display:flex;gap:6px"><i style="width:11px;height:11px;border-radius:50%;background:#e5534b"></i><i style="width:11px;height:11px;border-radius:50%;background:#e0a33a"></i><i style="width:11px;height:11px;border-radius:50%;background:#3fb950"></i><span style="margin-left:10px;font:12px -apple-system,sans-serif;color:#80859a">agent</span></div>
<pre style="margin:0;padding:16px 20px;font:15px/1.5 'SF Mono',Menlo,monospace;color:#dfe2e9;white-space:pre-wrap">${body}</pre></div>
<style>.p{color:#4acbbe}b{font-weight:600}.o{color:#a9aec0}</style></body></html>`);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-demo-'));
  const frames = path.join(tmp, 'frames');
  fs.mkdirSync(frames);
  const file = path.join(tmp, 'plan.md');
  fs.writeFileSync(file, PLAN);
  const env = { ...process.env, EDDIE_STATE_DIR: path.join(tmp, 'state'), EDDIE_PORT: String(45000 + Math.floor(Math.random() * 1000)) };

  const { child, wsUrl, dir } = await launchChrome();
  const cdp = await Cdp.connect(wsUrl);
  let n = 0;
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    for (const d of ['Runtime', 'Page', 'DOM']) await cdp.send(`${d}.enable`, {}, s);
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false }, s);
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 EddieDemo', acceptLanguage: 'en-US,en' }, s);
    const ev = expr => evaluate(cdp, s, expr, 3000);

    async function shot(hold = 1) {
      const png = Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' }, s)).data, 'base64');
      for (let i = 0; i < hold; i++) fs.writeFileSync(path.join(frames, `f${String(n++).padStart(5, '0')}.png`), png);
    }
    const hold = sec => shot(Math.round(sec * FPS));
    async function show(url) { await cdp.send('Page.navigate', { url }, s); await sleep(300); }

    // 1. The agent opens the plan.
    const openCmd = '$ eddie open plan.md';
    await show(terminal([openCmd])); await hold(1);
    const openOut = await cli(env, ['open', '--no-open', file]);
    const opened = JSON.parse(openOut);
    await show(terminal([openCmd, JSON.stringify(opened).replace(/,"/g, ', "').replace(/":/g, '": '), '', '$ eddie await plan.md', '  waiting for the human…']));
    await hold(2);
    const awaiting = cli(env, ['await', file]);

    // 2. The human reviews it in the browser.
    await cdp.send('Page.navigate', { url: opened.url }, s);
    await waitFor(async () => (await ev("document.readyState === 'complete' && !!document.getElementById('send')")) === true, { timeoutMs: 8000, what: 'canvas' });
    await sleep(1200);
    await ev(`(() => { const c = document.createElement('div'); c.id = 'demoCursor';
      c.style.cssText = 'position:fixed;left:${W / 2}px;top:${H / 2}px;width:0;height:0;z-index:2147483647;pointer-events:none;transition:none';
      c.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M3 2l7 19 2.5-8L21 10z" fill="#fff" stroke="#000" stroke-width="1.5"/></svg>';
      document.body.appendChild(c); })()`);
    let cur = { x: W / 2, y: H / 2 };
    async function moveTo(x, y, steps = 8) {
      for (let i = 1; i <= steps; i++) {
        const px = cur.x + (x - cur.x) * i / steps, py = cur.y + (y - cur.y) * i / steps;
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py }, s);
        await ev(`(() => { const c = document.getElementById('demoCursor'); c.style.left = '${px}px'; c.style.top = '${py}px'; })()`);
        await shot();
      }
      cur = { x, y };
    }
    async function click() {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cur.x, y: cur.y, button: 'left', clickCount: 1 }, s);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cur.x, y: cur.y, button: 'left', clickCount: 1 }, s);
      await sleep(150);
    }
    // Boxes of elements inside the artifact iframe, in page coordinates. The
    // sandboxed iframe is its own target (OOPIF) or a context of this page.
    async function frameEval(expr) {
      const att = cdp.events.filter(e => e.method === 'Target.attachedToTarget' && e.params.targetInfo.type === 'iframe').pop();
      if (att) return evaluate(cdp, att.params.sessionId, expr, 3000);
      const ctx = cdp.events.filter(e => e.method === 'Runtime.executionContextCreated' && e.sessionId === s
        && e.params.context.auxData && e.params.context.auxData.isDefault).map(e => e.params.context.id);
      for (const id of ctx.reverse()) {
        const r = await cdp.send('Runtime.evaluate', { expression: `location.pathname.startsWith('/artifact/') ? (${expr}) : undefined`, contextId: id, returnByValue: true }, s).catch(() => null);
        if (r && r.result && r.result.value !== undefined) return r.result.value;
      }
      return undefined;
    }
    async function box(selector, textPart) {
      const inner = JSON.parse(await frameEval(`(() => { const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e => e.textContent.includes(${JSON.stringify(textPart)}));
        if (!el) return 'null'; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, w: r.width, h: r.height }); })()`) || 'null');
      if (!inner) throw new Error(`no ${selector} "${textPart}" in the artifact`);
      const f = JSON.parse(await ev("(() => { const r = document.getElementById('artifact').getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()"));
      return { x: f.x + inner.x, y: f.y + inner.y, w: inner.w, h: inner.h };
    }
    await hold(1.5);

    // tick the first item of the "what to check" list
    const li = await box('li', 'annual plan');
    await moveTo(li.x + 8, li.y + li.h / 2, 10); await click(); await shot(); await hold(1);

    // comment on the launch date
    const p = await box('p', 'Launch is planned');
    await moveTo(p.x + 120, p.y + p.h / 2, 10); await hold(0.6); await click(); await hold(0.6);
    for (const ch of COMMENT) {
      await cdp.send('Input.insertText', { text: ch }, s);
      if (ch === ' ' || Math.random() < 0.3) await shot();
    }
    await hold(1);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, s);
    await sleep(300); await hold(1.2);

    const send = JSON.parse(await ev(`(() => { const r = document.getElementById('send').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
    await moveTo(send.x, send.y, 12); await hold(0.5); await click(); await sleep(400); await hold(1.5);

    // 3. The agent gets one JSON answer.
    const result = JSON.parse(await awaiting);
    const items = result.items.map(({ id, kind, text, anchor }) => ({ id, kind, text, anchor: anchor && { snippet: anchor.snippet } }));
    const json = JSON.stringify({ status: result.status, items }, null, 2).split('\n');
    await show(terminal(['$ eddie await plan.md', ...json])); await hold(4.5);
    await cli(env, ['end', file]).catch(() => {});
    await cli(env, ['stop']).catch(() => {});
  } finally {
    await closeChrome(child, dir);
  }

  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frames, 'f%05d.png'),
    '-vf', `fps=${FPS},scale=${W}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
    OUT]);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${OUT}: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`);
}

main().catch(err => { console.error(err); process.exit(1); });
