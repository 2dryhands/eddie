'use strict';
// selectorFor (lib/sdk.js) names the element a note sits on. The agent gets it
// with the snippet; when cards or headings repeat, the selector is all that
// tells them apart, so it must match exactly one element: the clicked one.
const assert = require('assert');
const { artifactSdkJs } = require('../lib/sdk');
const { renderMarkdown } = require('../lib/markdown');
const { SKIP, launchChrome, closeChrome, Cdp, evaluate } = require('./cdp');

// The real selectorFor, cut out of the SDK source (the SDK itself only runs inside the canvas iframe).
const sdk = artifactSdkJs();
const helpers = sdk.slice(sdk.indexOf('  const esc = '), sdk.indexOf('  function snippetFor('));

const card = i => '<section><div><div><div><div><div><div><div><p>Card ' + i + ' text</p></div></div></div></div></div></div></div></section>';
const page = '<main>' + card(1) + card(2) + '</main>' +
  '<div id="dup"><span>a</span></div><div id="dup"><span>b</span></div>' +
  renderMarkdown('## Steps\nfirst\n## Steps\nsecond');

let failed = false;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed = true; console.log(`  ✗ ${name}\n    ${err.stack}`); }
}

(async () => {
  console.log('\n=== note selector ===\n');
  if (SKIP) { console.log(`  ↷ skipped: ${SKIP}`); process.exit(0); }
  const { child, wsUrl, dir } = await launchChrome();
  try {
    const cdp = await Cdp.connect(wsUrl);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await evaluate(cdp, sessionId, `document.body.innerHTML = ${JSON.stringify(page)}; ${helpers}; window.selectorFor = selectorFor; true`, 10000);
    // Every element the reviewer could click: its selector matches it and only it.
    const check = pick => evaluate(cdp, sessionId, `(() => {
      const el = ${pick};
      const sel = selectorFor(el);
      const hits = document.querySelectorAll(sel);
      return { sel, n: hits.length, same: hits[0] === el };
    })()`, 10000);

    await test('second of two identical cards nested 8 deep → its own selector', async () => {
      const r = await check(`document.querySelectorAll('p')[1]`);
      assert.deepStrictEqual([r.n, r.same], [1, true], r.sel);
    });
    await test('second of two elements sharing an id → not the first one', async () => {
      const r = await check(`document.querySelectorAll('[id="dup"] span')[1]`);
      assert.deepStrictEqual([r.n, r.same], [1, true], r.sel);
    });
    await test('second "## Steps" heading → not the first one', async () => {
      const r = await check(`document.querySelectorAll('h2')[1]`);
      assert.deepStrictEqual([r.n, r.same], [1, true], r.sel);
    });
    await test('a unique id is still used as the anchor', async () => {
      await evaluate(cdp, sessionId, `document.body.insertAdjacentHTML('beforeend', '<div id="solo"><b>x</b></div>')`);
      const r = await check(`document.querySelector('#solo b')`);
      assert.strictEqual(r.sel, '#solo > b:nth-of-type(1)');
    });
  } finally {
    await closeChrome(child, dir);
  }
  process.exit(failed ? 1 : 0);
})();
