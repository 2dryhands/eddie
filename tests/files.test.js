/**
 * Files of any type (PDF, a spreadsheet…) from the page reach the agent as file paths.
 *
 * Gates:
 *   1  a PDF and an xlsx upload land on disk byte for byte, named sha256 + extension
 *      from the file name (or the type); the same file twice is one file
 *   2  a crafted name can't steer the extension; empty → 400; over 10 MB → 413
 *   3  an item's `files: [name]` reaches the agent as absolute paths; crafted and
 *      unknown names are dropped; a file alone is a message
 *   4  real Chrome: the page posts `files` as data URLs (bare or { name, data }) →
 *      the agent gets a .pdf and an .xlsx path, byte for byte; pictures in `images`
 *      on the same item still arrive as before
 *   5  real Chrome: a file over 10 MB is refused in the status line, the rest still goes
 *
 * Run with: node tests/files.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionStore } = require('../lib/sessions');
const { createPlanCanvasServer } = require('../lib/server');
const { SKIP, waitFor, launchChrome, closeChrome, Cdp, evaluate } = require('./cdp');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    results.push(true);
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.stack || err.message}`);
    results.push(false);
  }
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const XLSX = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('xl/workbook.xml fake sheet bytes')]);
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');

async function main() {
  console.log('\n=== Testing files from the page ===\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eddie-files-'));
  process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const filesDir = path.join(stateDir, 'files');
  const store = createSessionStore({ stateDir });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test', idleTimeoutMs: 0 });
  await canvas.listen(0);
  const port = canvas.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const file = path.join(tmp, 'pult.html');
  fs.writeFileSync(file, '<!DOCTYPE html><html><body><h1>Pult</h1><p id="target">Card</p></body></html>');
  const { key } = await fetch(`${base}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file })
  }).then(r => r.json());
  const upload = (body, type, name) => fetch(`${base}/api/session/${key}/file${name ? '?name=' + encodeURIComponent(name) : ''}`,
    { method: 'POST', headers: { 'content-type': type || 'application/octet-stream' }, body });
  const feedback = items => fetch(`${base}/api/session/${key}/feedback`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items })
  }).then(r => r.json());

  let pdfName, xlsxName;
  try {
    await test('1: a PDF and an xlsx land on disk byte for byte; the same file twice is one file', async () => {
      let res = await upload(PDF, 'application/pdf', 'отчёт Q3.pdf');
      assert.strictEqual(res.status, 200);
      pdfName = (await res.json()).file;
      assert.match(pdfName, /^[a-f0-9]{16}\.pdf$/);
      assert.deepStrictEqual(fs.readFileSync(path.join(filesDir, pdfName)), PDF);
      res = await upload(XLSX, XLSX_TYPE); // no name: the extension comes from the type
      xlsxName = (await res.json()).file;
      assert.match(xlsxName, /^[a-f0-9]{16}\.xlsx$/);
      assert.deepStrictEqual(fs.readFileSync(path.join(filesDir, xlsxName)), XLSX);
      assert.strictEqual((await (await upload(PDF, 'application/pdf', 'again.PDF')).json()).file, pdfName);
      assert.strictEqual(fs.readdirSync(filesDir).length, 2);
    });

    await test('2: a crafted name can not steer the extension; empty → 400; over 10 MB → 413', async () => {
      const odd = (await (await upload(Buffer.from('x'), 'application/x-whatever', '../../evil.sh/../..')).json()).file;
      assert.match(odd, /^[a-f0-9]{16}\.bin$/);
      const long = (await (await upload(Buffer.from('y'), '', 'a.verylongextension')).json()).file;
      assert.match(long, /^[a-f0-9]{16}\.bin$/);
      assert.strictEqual((await upload(Buffer.alloc(0), 'application/pdf', 'a.pdf')).status, 400);
      const big = Buffer.alloc(10 * 1024 * 1024 + 1);
      const res = await upload(big, 'application/pdf', 'big.pdf').catch(() => ({ status: 413 })); // the socket may be cut mid-upload
      assert.strictEqual(res.status, 413);
      assert.ok(!fs.readdirSync(filesDir).some(n => n.endsWith('.sh')));
    });

    await test('3: files reach the agent as absolute paths; crafted and unknown names are dropped', async () => {
      const r = await feedback([
        { kind: 'chat', text: '', files: [pdfName, xlsxName, '../sessions.json', 'ffffffffffffffff.pdf', 42] },
        { kind: 'annotation', text: 'see the sheet', anchor: { selector: '#target' }, files: [xlsxName] }
      ]);
      assert.strictEqual(r.accepted, 2);
      assert.deepStrictEqual((await feedback([{ kind: 'chat', text: '', files: ['nope.pdf'] }])).rejected.map(x => x.index), [0]);
      const { items } = store.takeFeedback(key);
      assert.deepStrictEqual(items[0].files, [path.join(filesDir, pdfName), path.join(filesDir, xlsxName)]);
      assert.deepStrictEqual(items[1].files, [path.join(filesDir, xlsxName)]);
      assert.strictEqual(items[0].images, undefined);
      assert.match(store.get(key).chat.slice(-2)[0].text, /📎 2/, 'the chat line does not mark the files');
    });

    if (SKIP) {
      console.log(`  ↷ browser gates skipped: ${SKIP}`);
      return finish();
    }

    const { child, wsUrl, dir } = await launchChrome();
    const cdp = await Cdp.connect(wsUrl);
    try {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sessionId);
      let frameSession = null;
      cdp.onEvent = msg => {
        if (msg.method !== 'Target.attachedToTarget' || msg.params.targetInfo.type !== 'iframe') return;
        frameSession = msg.params.sessionId;
        cdp.send('Runtime.enable', {}, frameSession)
          .then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, frameSession)).catch(() => {});
      };
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      cdp.send('Page.navigate', { url: `${base}/canvas/${key}` }, sessionId).catch(() => {});
      const top = expr => evaluate(cdp, sessionId, expr);
      const inFrame = expr => (frameSession ? evaluate(cdp, frameSession, expr) : Promise.resolve(undefined));
      await waitFor(async () => (await top("!!document.getElementById('loadVeil') && !document.getElementById('loadVeil').classList.contains('show')")) === true,
        { timeoutMs: 10000, what: 'pc:ready' });
      await waitFor(async () => (await inFrame('1')) === 1, { timeoutMs: 5000, what: 'the page frame' });
      const take = async what => {
        let got;
        await waitFor(() => { got = store.takeFeedback(key); return got.status === 'feedback'; }, { timeoutMs: 6000, what });
        return got.items;
      };

      await test('4: the page sends a PDF and an xlsx as data URLs — the agent gets their paths; pictures still arrive', async () => {
        await inFrame(`(parent.postMessage({ type: 'pc:queue-and-send', item: { kind: 'chat', silent: true, text: 'pult:answer T1',
          images: ['data:image/png;base64,${PNG_B64}'],
          files: [{ name: 'report.pdf', data: 'data:application/pdf;base64,${PDF.toString('base64')}' },
                  'data:${XLSX_TYPE};base64,${XLSX.toString('base64')}'] } }, '*'), 1)`);
        const items = await take('the item with files at the agent');
        assert.strictEqual(items.length, 1);
        const [pdf, xlsx] = items[0].files;
        assert.match(pdf, /\.pdf$/);
        assert.match(xlsx, /\.xlsx$/);
        assert.ok(path.isAbsolute(pdf) && path.isAbsolute(xlsx));
        assert.deepStrictEqual(fs.readFileSync(pdf), PDF);
        assert.deepStrictEqual(fs.readFileSync(xlsx), XLSX);
        assert.strictEqual(items[0].images.length, 1);
        assert.deepStrictEqual(fs.readFileSync(items[0].images[0]), PNG);
      });

      await test('5: a file over 10 MB is refused in the status line, the rest still goes', async () => {
        await inFrame(`(() => {
          const big = 'data:application/pdf;base64,' + btoa('A'.repeat(10 * 1024 * 1024 + 3));
          parent.postMessage({ type: 'pc:queue-and-send', item: { kind: 'chat', text: 'two files',
            files: [big, { name: 'notes.csv', data: 'data:text/csv,a%2Cb%0A1%2C2' }] } }, '*');
          return 1;
        })()`);
        const items = await take('the item with the small file');
        assert.strictEqual(items[0].files.length, 1);
        assert.match(items[0].files[0], /\.csv$/);
        assert.strictEqual(fs.readFileSync(items[0].files[0], 'utf8'), 'a,b\n1,2');
        assert.match(await top("document.getElementById('sendStatus').textContent"), /10 MB/);
      });
    } finally {
      cdp.ws.close();
      await closeChrome(child, dir);
    }
  } finally {
    canvas.server.close();
  }
  return finish();
}

function finish() {
  const passed = results.filter(Boolean).length;
  console.log(`\nPassed: ${passed}\nFailed: ${results.length - passed}`);
  return results.length - passed;
}

main().then(failed => process.exit(failed ? 1 : 0), err => { console.error(err); process.exit(1); });
