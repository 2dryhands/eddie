'use strict';

/**
 * Eddie browser chrome: the editor shell that frames an artifact,
 * plus the rendered-markdown artifact template.
 *
 * Visual language mirrors the ECC web dashboard (scripts/dashboard-web.js):
 * same design tokens, dark-first with a light theme, accent→pink brand
 * gradient. Everything is served inline, with one narrow exception: Mermaid
 * loads from a pinned CDN URL in the browser, and only when an artifact
 * actually contains a diagram — if that fetch fails (offline, air-gapped),
 * the diagram degrades gracefully to its source text instead of breaking.
 */

const fs = require('fs');
const path = require('path');

const { escapeHtml } = require('./markdown');
const { DICTS } = require('./i18n');

// Pinned Mermaid ESM build, loaded in the browser only when an artifact
// actually contains a diagram. Override with a local/vendored URL (e.g. an
// air-gapped mirror) via EDDIE_MERMAID_URL. If the fetch fails, the
// diagram source stays visible as a styled code block — nothing breaks.
const DEFAULT_MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';

function mermaidUrl(env = process.env) {
  const override = env.EDDIE_MERMAID_URL;
  return override && String(override).trim() ? String(override).trim() : DEFAULT_MERMAID_URL;
}

// Browser module that renders `<pre class="mermaid">` blocks, themed to match
// the Eddie canvas. Kept import-only so a CDN failure degrades gracefully.
function mermaidLoaderScript(url) {
  return `<script type="module">
  try {
    const mermaid = (await import(${JSON.stringify(url)})).default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'dark',
      fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      themeVariables: {
        primaryColor: '#13161e', primaryBorderColor: '#6885e8', primaryTextColor: '#dfe2e9',
        lineColor: '#80859a', secondaryColor: '#191d2a', tertiaryColor: '#101218',
        background: '#080a0e', mainBkg: '#13161e', clusterBkg: '#0d0f14'
      }
    });
    await mermaid.run({ querySelector: '.mermaid' });
  } catch (err) {
    document.querySelectorAll('.mermaid').forEach(el => el.classList.add('mermaid-unrendered'));
    console.warn('Mermaid render skipped:', err && err.message);
  }
</script>`;
}

// Design tokens shared by the chrome and the markdown artifact template.
const TOKENS_CSS = `
  :root{
    --bg:#080a0e; --bg2:#0d0f14; --bg3:#13161e; --bg4:#191d2a;
    --surface:#101218; --surface-hover:#171a24; --border:#1d2130; --border-light:#272c3e;
    --text:#dfe2e9; --text2:#80859a; --text3:#4c5168;
    --accent:#6885e8; --accent-glow:rgba(104,133,232,0.15); --accent-dim:#3d5ab8;
    --green:#4acb8a; --green-glow:rgba(74,203,138,0.15);
    --orange:#eca85a; --orange-glow:rgba(236,168,90,0.15);
    --pink:#e26a9e; --pink-glow:rgba(226,106,158,0.15);
    --red:#e86060; --red-glow:rgba(232,96,96,0.15);
    --teal:#4acbbe; --teal-glow:rgba(74,203,190,0.15);
    --purple:#a78bfa; --purple-glow:rgba(167,139,250,0.18); --dot-off:#2e3242;
    --radius:8px; --radius-sm:5px;
    --font:-apple-system,BlinkMacSystemFont,'SF Pro Display','Inter','Segoe UI',Roboto,sans-serif;
    --mono:'SF Mono','Fira Code','JetBrains Mono','Cascadia Code',monospace;
    --shadow:0 1px 2px rgba(0,0,0,0.4);
    --shadow-lg:0 8px 32px rgba(0,0,0,0.6);
  }
  [data-theme="light"]{
    --bg:#f4f5f7; --bg2:#ffffff; --bg3:#eaecef; --bg4:#dfe2e6;
    --surface:#ffffff; --surface-hover:#f4f5f7; --border:#cdd1d9; --border-light:#dde1e8;
    --text:#181b23; --text2:#585e6e; --text3:#9197a8;
    --accent:#4560d0; --accent-glow:rgba(69,96,208,0.08); --accent-dim:#2f44a0;
    --green:#16a34a; --green-glow:rgba(22,163,74,0.08);
    --orange:#d97706; --orange-glow:rgba(217,119,6,0.08);
    --pink:#c73877; --pink-glow:rgba(199,56,119,0.08);
    --red:#dc2626; --red-glow:rgba(220,38,38,0.08);
    --teal:#0d9488; --teal-glow:rgba(13,148,136,0.08);
    --purple:#7c3aed; --purple-glow:rgba(124,58,237,0.1); --dot-off:#5f6474;
    --shadow:0 1px 2px rgba(0,0,0,0.04);
    --shadow-lg:0 8px 32px rgba(0,0,0,0.08);
  }
`;

function canvasCss() {
  return `${TOKENS_CSS}
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{height:100%}
  body{font-family:var(--font);background:var(--bg);color:var(--text);-webkit-font-smoothing:antialiased;line-height:1.4;overflow:hidden;display:flex;flex-direction:column}
  ::selection{background:var(--accent);color:#fff}
  ::-webkit-scrollbar{width:8px;height:8px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:var(--border);border-radius:4px}
  button{font-family:var(--font)}

  .bar{flex:none;display:flex;align-items:center;gap:12px;height:52px;padding:0 16px;background:color-mix(in srgb,var(--bg2) 88%,transparent);border-bottom:1px solid var(--border);backdrop-filter:blur(16px)}
  .brand{display:flex;align-items:center;gap:9px;min-width:0}
  .brand .logo{width:26px;height:26px;flex:none;background:linear-gradient(135deg,var(--accent),var(--pink));border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:#fff}
  .brand .name{font-size:13.5px;font-weight:600;white-space:nowrap}
  .brand .file{font-size:11.5px;color:var(--text2);font-family:var(--mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34vw}
  .bar .spacer{flex:1}

  .presence{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:500;color:var(--text2);background:var(--bg3);border:1px solid var(--border);border-radius:99px;padding:3px 10px 3px 8px;white-space:nowrap}
  .presence .dot{width:7px;height:7px;border-radius:99px;background:var(--text3)}
  .presence[data-state="courier"] .dot{background:var(--green)}
  .presence[data-state="listening"] .dot{background:var(--green);box-shadow:0 0 0 3px var(--green-glow);animation:pulse 2s infinite}
  .presence[data-state="working"] .dot{background:var(--orange);box-shadow:0 0 0 3px var(--orange-glow)}
  .presence[data-state="paused"]{cursor:pointer;border-color:var(--orange)}
  .presence[data-state="paused"] .dot{background:var(--orange)}
  /* grey = no agent and no courier; dark grey = the page itself is gone (server down, closed); purple = the
     author finished on a note and the reviewer's eyes are needed */
  .presence[data-state="offline"] .dot,.presence[data-state="ended"] .dot{background:var(--dot-off)}
  .presence[data-state="check"]{cursor:pointer;border-color:var(--purple)}
  .presence[data-state="check"] .dot{background:var(--purple);box-shadow:0 0 0 3px var(--purple-glow)}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.45}}

  /* Note trail (18.11): where the reviewer's notes are — seen, carrying to author, author at work, your check. Replaces
     the courier's chat lines ("seen it, will carry in 2 min"). Hidden while nothing is in flight. */
  .trail{flex:none;display:none;align-items:center;gap:8px;padding:6px 16px;font-size:11.5px;color:var(--text3);background:var(--bg2);border-bottom:1px solid var(--border);white-space:nowrap;overflow-x:auto}
  .trail.show{display:flex}
  .trail .tname{font-weight:600;color:var(--text2);margin-right:4px}
  .trail .step{display:flex;align-items:center;gap:6px}
  .trail .step .d{width:7px;height:7px;flex:none;border-radius:99px;border:1.5px solid var(--text3)}
  .trail .step.done{color:var(--text2)}
  .trail .step.done .d{background:var(--text3)}
  .trail .step.now{color:var(--text);font-weight:600}
  .trail .step.now .d{background:var(--accent);border-color:var(--accent);animation:pulse 2s infinite}
  .trail .step.now[data-step="check"]{cursor:pointer;color:var(--purple)}
  .trail .step.now[data-step="check"] .d{background:var(--purple);border-color:var(--purple);animation:none}
  .trail .sep{width:16px;height:1px;flex:none;background:var(--border)}
  @media (max-width:600px){.trail{padding:6px 10px;gap:6px}.trail .tname{display:none}.trail .sep{width:8px}}

  .toggle{display:flex;align-items:center;gap:7px;font-size:11.5px;color:var(--text2);cursor:pointer;user-select:none}
  .toggle .track{width:30px;height:17px;border-radius:99px;background:var(--bg4);border:1px solid var(--border);position:relative;transition:background .15s}
  .toggle .knob{position:absolute;top:1px;left:1px;width:13px;height:13px;border-radius:99px;background:var(--text2);transition:transform .15s,background .15s}
  .toggle[aria-pressed="true"] .track{background:var(--accent);border-color:var(--accent-dim)}
  .toggle[aria-pressed="true"] .knob{transform:translateX(13px);background:#fff}

  .icon-btn{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg3);color:var(--text2);cursor:pointer;font-size:11.5px;display:flex;align-items:center;gap:5px;transition:all .12s}
  .icon-btn:hover{border-color:var(--border-light);color:var(--text);background:var(--bg4)}
  .icon-btn.danger:hover{border-color:var(--red);color:var(--red);background:var(--red-glow)}

  #panelBtn{position:relative}
  #panelBtn .unread-dot{position:absolute;top:-2px;right:-2px;width:7px;height:7px;border-radius:99px;background:var(--accent);display:none}
  #panelBtn.has-unread .unread-dot{display:block}

  .layout{display:flex;flex:1;min-height:0}

  /* Design-rating strip: above the document, never inside the collapsible panel. */
  .ratebar{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:6px 16px;background:var(--bg2);border-bottom:1px solid var(--border);font-size:11.5px;color:var(--text2)}
  .ratebar .rb-label{font-weight:600;color:var(--text);white-space:nowrap}
  .ratebar .rb-subject{font-family:var(--mono);font-size:10.5px;color:var(--teal);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:28vw}
  .ratebar .rb-design{flex:none;height:22px;border-radius:5px;border:1px solid var(--teal);background:transparent;color:var(--teal);font-size:11px;font-weight:600;padding:0 8px;cursor:pointer;white-space:nowrap;max-width:34vw;overflow:hidden;text-overflow:ellipsis}
  @media (max-width:600px){.ratebar .rb-design{max-width:none;flex:1 1 100%;text-align:left}}
  .ratebar .rb-design.missing{border-color:var(--orange);color:var(--orange);cursor:help}
  .ratebar .rb-prompt{flex-basis:100%;margin:2px 0 4px;padding:8px 10px;max-height:38vh;overflow:auto;background:var(--bg3);border:1px solid var(--border);border-radius:5px;color:var(--text);font-size:12px;line-height:1.5;white-space:pre-wrap}
  .ratebar .rb-scores{display:flex;gap:3px}
  .ratebar .rb-score{width:28px;height:26px;border-radius:5px;border:1px solid var(--border);background:var(--bg3);color:var(--text2);font-size:12px;font-weight:600;cursor:pointer;padding:0;transition:all .1s}
  .ratebar .rb-score:hover{border-color:var(--accent);color:var(--text)}
  .ratebar .rb-score.current{border-color:var(--green);color:var(--green);background:var(--green-glow)}
  .ratebar .rb-score.picked{border-color:var(--accent);background:var(--accent);color:#fff}
  .ratebar input{flex:1;min-width:140px;height:26px;background:var(--bg3);border:1px solid var(--border);border-radius:5px;padding:0 8px;color:var(--text);font-size:12px;font-family:var(--font);outline:none}
  .ratebar input:focus{border-color:var(--accent)}
  .ratebar .rb-send{height:26px;padding:0 12px;border-radius:5px;border:1px solid var(--accent);background:var(--accent-glow);color:var(--accent);font-size:12px;font-weight:600;cursor:pointer}
  .ratebar .rb-send:hover{background:var(--accent);color:#fff}
  .ratebar .rb-send:disabled,.ratebar .rb-score:disabled{opacity:.5;cursor:default}
  .ratebar .rb-status{white-space:nowrap;color:var(--text3)}
  .ratebar .rb-status.ok{color:var(--green)}
  @media (max-width:600px){
    .ratebar{padding:6px 10px}
    .ratebar .rb-subject{max-width:60vw}
    .ratebar .rb-scores{width:100%;justify-content:space-between}
    .ratebar .rb-score{flex:1;width:auto;min-width:0}
  }
  .frame{flex:1;min-width:0;position:relative;background:var(--bg2)}
  /* Never paint the artifact frame white while it parses: a bare #fff here
     read as "broken white screen" in every browser whenever a heavy artifact
     (or a wedged sandboxed iframe) took seconds to show up. The surface color
     plus the loading veil below make any wait look intentional instead. */
  .frame iframe{width:100%;height:100%;border:0;background:var(--bg2)}

  .panel{width:340px;flex:none;display:flex;flex-direction:column;border-left:1px solid var(--border);background:var(--bg2)}
  .panel h2{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--text3);padding:12px 14px 8px}
  .layout.panel-collapsed .panel{display:none}
  /* Phone (18.11: 754 px wide at 390): header wraps to two rows, the panel goes under the document. */
  @media (max-width:960px){
    .bar{flex-wrap:wrap;height:auto;gap:6px 8px;padding:8px 10px}
    .bar .spacer{flex-basis:100%;height:0}
    .brand{flex:1 1 0}
    .brand .file{max-width:none}
    .icon-btn{padding:0 8px}
  }
  @media (max-width:720px){
    .layout{flex-direction:column}
    .frame{min-height:55%}
    .panel{width:auto;flex:1 1 0;min-height:0;border-left:0;border-top:1px solid var(--border)}
    .panel .chat{min-height:60px}
  }

  .tasks-toggle{display:flex;align-items:center;justify-content:space-between;width:calc(100% - 28px);margin:12px 14px 0;height:30px;padding:0 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg3);color:var(--text2);cursor:pointer;font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;transition:all .12s}
  .tasks-toggle:hover{border-color:var(--border-light);color:var(--text);background:var(--bg4)}
  .tasks-toggle[aria-expanded="true"]{color:var(--text);border-color:var(--border-light)}
  .tasks-toggle .n{opacity:.75;font-weight:500;text-transform:none;letter-spacing:0}
  .tasks-container{padding-top:8px}

  .actions{display:flex;gap:6px}
  .act{flex:1;height:32px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;transition:all .12s}
  .chat-act{border:1px solid var(--accent);background:var(--accent-glow);color:var(--accent)}
  .chat-act:hover{background:var(--accent);color:#fff}
  .approve-act{border:1px solid var(--green);background:var(--green-glow);color:var(--green)}
  .approve-act:hover{background:var(--green);color:#fff}
  .act .n{opacity:.75;font-weight:500;margin-left:3px}

  .chat{flex:1;overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:8px}
  .msg{max-width:92%;padding:7px 10px;border-radius:10px;font-size:12.5px;white-space:pre-wrap;word-break:break-word}
  .msg.user{align-self:flex-end;background:var(--accent-glow);border:1px solid color-mix(in srgb,var(--accent) 35%,transparent);color:var(--text);border-bottom-right-radius:3px}
  .msg.agent{align-self:flex-start;background:var(--bg3);border:1px solid var(--border);color:var(--text);border-bottom-left-radius:3px}
  .msg .meta{display:block;font-size:9.5px;color:var(--text3);margin-top:3px}
  .msg.kind-annotation{border-left:2px solid var(--teal)}
  .msg.kind-verdict{border-left:2px solid var(--green)}
  .msg.kind-edit{border-left:2px solid var(--pink)}
  .msg.kind-rating{border-left:2px solid var(--orange)}
  .msg.kind-ask{border-left:2px solid var(--accent)}
  .msg.kind-answer{border-left:2px solid var(--accent)}
  .ask-opts{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px;white-space:normal}
  .ask-opt{font:inherit;font-size:12px;padding:6px 10px;min-height:32px;max-width:100%;text-align:left;border-radius:8px;border:1px solid var(--accent);background:transparent;color:var(--text);cursor:pointer;overflow-wrap:anywhere}
  .ask-opt:hover:not(:disabled){background:var(--accent-glow)}
  .ask-opt:disabled{cursor:default;opacity:.45}
  .ask-opt.chosen{opacity:1;background:var(--accent-glow);font-weight:600}

  .tasks{padding:0 14px 8px;display:flex;flex-direction:column;gap:6px;max-height:200px;overflow-y:auto}
  .task{background:var(--bg3);border:1px solid var(--border);border-left:2px solid var(--orange);border-radius:6px;padding:6px 8px;font-size:11.5px;cursor:default}
  .task[data-status="done"]{border-left-color:var(--green);opacity:.8}
  .task[data-status="answered"]{border-left-color:var(--accent);opacity:.8}
  .task[data-status="declined"]{border-left-color:var(--red);opacity:.8}
  .task .st{font-size:9.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--text3)}
  .task .note{display:block;color:var(--text2);margin-top:2px}
  details#historyBox{padding:0 14px 8px}
  details#historyBox summary{font-size:11px;color:var(--text3);cursor:pointer;text-transform:uppercase;letter-spacing:.06em}

  .queue{padding:8px 14px 0;display:flex;flex-direction:column;gap:6px;max-height:180px;overflow-y:auto}
  .pill{display:flex;align-items:flex-start;gap:8px;background:var(--bg3);border:1px solid var(--border);border-left:2px solid var(--teal);border-radius:6px;padding:6px 8px;font-size:11.5px}
  .pill.kind-chat{border-left-color:var(--accent)}
  .pill.kind-verdict{border-left-color:var(--green)}
  .pill.kind-edit{border-left-color:var(--pink)}
  .pill .where{color:var(--teal);font-family:var(--mono);font-size:10px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pill .body{flex:1;min-width:0;color:var(--text2)}
  .pill .txt{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
  .pill button{border:none;background:none;color:var(--text3);cursor:pointer;font-size:13px;line-height:1;padding:1px}
  .pill button:hover{color:var(--red)}

  .composer{padding:10px 14px 14px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:8px}
  .composer textarea{width:100%;min-height:60px;max-height:160px;resize:vertical;background:var(--bg3);border:1px solid var(--border);border-radius:6px;padding:8px 10px;color:var(--text);font-size:12.5px;font-family:var(--font);outline:none;transition:all .15s}
  .composer textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-glow)}
  .act:disabled{opacity:.5;cursor:default}
  .composer .thumbs{display:flex;flex-wrap:wrap;gap:6px}
  .composer .thumbs:empty{display:none}
  .composer .thumb{position:relative}
  .composer .thumb img{display:block;height:48px;max-width:96px;object-fit:cover;border-radius:4px;border:1px solid var(--border)}
  .composer .thumb button{position:absolute;top:-6px;right:-6px;width:16px;height:16px;padding:0;border-radius:50%;background:var(--bg3);border:1px solid var(--border);color:var(--text);font-size:10px;line-height:14px;cursor:pointer}
  .composer.drop textarea{border-color:var(--accent)}
  .composer .attach-act{flex:0 0 40px;border:1px solid var(--border);background:var(--bg3);color:var(--text2)}
  .composer .attach-act:hover{border-color:var(--border-light);color:var(--text)}
  @media (max-width:720px){
    /* a phone panel has no room to grow: pictures go in one scrolling strip, the box gets shorter */
    .composer .thumbs{flex-wrap:nowrap;overflow-x:auto;padding-top:6px}
    .composer .thumb img{height:32px}
    .composer:has(.thumbs:not(:empty)) textarea{min-height:36px}
    .layout:has(.composer .thumbs:not(:empty)) .frame{min-height:0;flex:0 0 40%}
  }
  .composer .status{font-size:10.5px;color:var(--text3)}

  .overlay{position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:color-mix(in srgb,var(--bg) 80%,transparent);backdrop-filter:blur(6px);z-index:50}
  .overlay.show{display:flex}
  .overlay .card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow-lg);padding:26px clamp(16px,6%,32px);text-align:center;max-width:min(340px,calc(100% - 24px))}
  .overlay .card h3{font-size:14px;margin-bottom:6px}
  .overlay .card p{font-size:12px;color:var(--text2);line-height:1.5}
  .blank-reload{margin-top:16px;height:34px;padding:0 18px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;transition:all .12s}
  .blank-reload:hover{background:var(--accent-dim);border-color:var(--accent-dim)}
  .save-status{font-size:11px;color:var(--green);white-space:nowrap;opacity:.9}
  .save-status.fail{color:var(--red)}

  /* Loading veil over the artifact frame: visible from navigation until the
     artifact posts pc:ready. Heavy dashboards (multi-MB, data-URI fonts)
     parse for seconds; this is what the reviewer sees instead of a white
     void — spinner, payload size, and after 3 s a live elapsed counter. */
  .veil{position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:var(--bg2);z-index:40}
  .veil.show{display:flex}
  .veil-box{display:flex;flex-direction:column;align-items:center;gap:12px;color:var(--text2);font-size:12px}
  .veil-spin{width:26px;height:26px;border-radius:99px;border:2.5px solid var(--border-light);border-top-color:var(--accent);animation:veilspin .8s linear infinite}
  @keyframes veilspin{to{transform:rotate(360deg)}}
  .veil-label span{white-space:nowrap}
  #veilMeta{color:var(--text3);font-family:var(--mono);font-size:10.5px}
  `;
}

// Client logic for the chrome page (runs in the top window).
function canvasClientJs() {
  return `'use strict';
(() => {
  const boot = JSON.parse(document.getElementById('pc-session').textContent);
  const key = boot.key;
  const $ = id => document.getElementById(id);
  let frame = $('artifact');
  const chatLog = $('chatLog');
  const queueEl = $('queue');
  const input = $('chatInput');
  const actionBtns = [$('send'), $('approve')];
  function setActionsDisabled(disabled) { actionBtns.forEach(btn => { btn.disabled = disabled; }); }
  const statusEl = $('sendStatus');
  const presence = $('presence');
  const QKEY = 'eddie:queue:' + key;
  const BKEY = 'eddie:baseline:' + key;
  let queue = [];
  let lastScroll = { x: 0, y: 0 };
  let ended = boot.status === 'ended' && boot.endedBy === 'user';
  let sending = false;
  // Latest known presence state ('waiting' | 'listening' | 'working' |
  // 'ended'), updated by the SSE presence listener and markEnded. applyLang()
  // reads this to redraw the presence label in the new language instead of
  // relying on a static markup default that would clobber whatever the
  // presence actually is.
  let presenceState = 'waiting';
  let pendingCount = 0; // notes on the server nobody took yet (presence event)
  const TRAIL_ACK = 'eddie:trail-ack:' + key;
  const TRAIL = ['seen', 'carry', 'doing', 'check']; // up here: renderTasks() draws the trail on boot
  // Set when the server rationed this canvas's live feed away (see 'yielded').
  let paused = false;

  // iframe is sandboxed but still runs script the artifact author (or
  // anything injected into it) controls, so it must never be able to
  // smuggle a verdict into the queue via postMessage — only the chrome's
  // own Send/Ship it buttons may add one (Send never attaches a verdict;
  // only Ship it does). Anything the iframe queues is silently downgraded
  // to "ignored" if it isn't one of the three legitimate human-authored
  // kinds. The wire protocol still accepts a 'request-changes' verdict for
  // compatibility with other clients — this chrome just never sends it.
  const QUEUEABLE_KINDS = new Set(['annotation', 'edit', 'chat']);
  // the shape too: one malformed item in the stored queue broke the canvas on every reload (F31)
  function isQueueableItem(item) {
    const str = v => typeof v === 'string';
    return Boolean(item) && QUEUEABLE_KINDS.has(item.kind)
      && (item.text == null || str(item.text))
      && (item.anchor == null || typeof item.anchor === 'object')
      && (item.kind !== 'edit' || (Boolean(item.edit) && str(item.edit.before) && str(item.edit.after)));
  }
  // localStorage, not the tab's sessionStorage: Eddie closes a page's older copies
  // when it opens a fresh one, and the fresh one must pick up their unsent notes.
  // (sessionStorage is read once, for tabs from before the switch.)
  const readJson = (area, k, empty) => { try { return JSON.parse(area.getItem(k) || 'null') || empty; } catch { return empty; } };
  // stored by this tab or another, maybe an older build: same filter as the frame's items
  const readQueue = area => { const q = readJson(area, QKEY, []); return Array.isArray(q) ? q.filter(isQueueableItem) : []; };
  queue = readQueue(localStorage);
  // A tab from before the switch adds its own notes to the shared ones — at once: Eddie may close it any moment.
  const ownQueue = readQueue(sessionStorage);
  ownQueue.forEach(it => { if (!queue.some(q => JSON.stringify(q) === JSON.stringify(it))) queue.push(it); });
  if (ownQueue.length) persistQueue();

  // --- i18n ------------------------------------------------------------
  const dicts = boot.dicts;
  const langKey = 'eddie:lang';
  let lang = localStorage.getItem(langKey) || ((navigator.language || 'en').toLowerCase().startsWith('ru') ? 'ru' : 'en');
  const t = k => (dicts[lang] && dicts[lang][k]) || dicts.en[k] || k;
  function applyLang() {
    document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.getAttribute('data-i18n-title')); });
    document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = t(el.getAttribute('data-i18n-ph')); });
    $('langBtn').textContent = lang === 'ru' ? 'EN' : 'RU';
    drawPresence();
    updatePanelLabel();
    renderTasks();
    renderChat(chatEntries);
    drawRate();
    postToFrame({ type: 'pc:set-lang', strings: sdkStrings() });
  }
  function sdkStrings() {
    const out = {};
    for (const k of Object.keys(dicts.en)) if (k.startsWith('sdk')) out[k] = t(k);
    return out;
  }
  $('langBtn').addEventListener('click', () => { lang = lang === 'ru' ? 'en' : 'ru'; try { localStorage.setItem(langKey, lang); } catch { /* storage full */ } applyLang(); });

  // --- theme ---------------------------------------------------------
  const themeKey = 'eddie:theme';
  function applyTheme(mode) {
    if (mode === 'light') document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
    $('themeBtn').textContent = mode === 'light' ? '\\u263E ' + t('themeDark') : '\\u2600 ' + t('themeLight');
  }
  let theme = localStorage.getItem(themeKey) || 'dark';
  applyTheme(theme);
  $('themeBtn').addEventListener('click', () => {
    theme = theme === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(themeKey, theme); } catch { /* storage full */ }
    applyTheme(theme);
  });

  // --- panel collapse --------------------------------------------------
  // Persisted so the reviewer's screen-space choice survives a reload; the
  // stored state is applied here, before queue/tasks/chat render below, so
  // there's no flash of an expanded panel that then collapses.
  const PANEL_KEY = 'eddie:panel';
  const layoutEl = document.querySelector('.layout');
  const panelBtn = $('panelBtn');
  const panelLabelEl = panelBtn.querySelector('[data-i18n]');
  let panelCollapsed = localStorage.getItem(PANEL_KEY) === 'collapsed';
  function setUnreadDot(on) { panelBtn.classList.toggle('has-unread', on); }
  function updatePanelLabel() {
    const k = panelCollapsed ? 'panelShow' : 'panelHide';
    panelLabelEl.setAttribute('data-i18n', k);
    panelLabelEl.textContent = t(k);
  }
  function applyPanelState() {
    layoutEl.classList.toggle('panel-collapsed', panelCollapsed);
    updatePanelLabel();
    if (!panelCollapsed) setUnreadDot(false); // expanding always clears the unread dot
  }
  function setPanelCollapsed(on) {
    panelCollapsed = on;
    try { localStorage.setItem(PANEL_KEY, on ? 'collapsed' : 'open'); } catch { /* storage full */ }
    applyPanelState();
  }
  function togglePanel() { setPanelCollapsed(!panelCollapsed); }
  panelBtn.addEventListener('click', togglePanel);
  applyPanelState();

  // --- annotate mode -------------------------------------------------
  let annotate = true;
  function setAnnotate(on) {
    annotate = on;
    $('annotate').setAttribute('aria-pressed', String(on));
    postToFrame({ type: 'pc:set-mode', annotate: on });
  }
  $('annotate').addEventListener('click', () => setAnnotate(!annotate));
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      setAnnotate(!annotate);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      togglePanel();
    } else if (annotate && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.altKey && !e.metaKey && !e.ctrlKey &&
        !(e.target.closest && e.target.closest('input,textarea,select,[contenteditable]'))) {
      // Hovering the artifact doesn't focus its iframe, so the arrows land here.
      e.preventDefault();
      postToFrame({ type: 'pc:pick', dir: e.key === 'ArrowUp' ? 'up' : 'down' });
    }
  }, true);

  // --- iframe bridge --------------------------------------------------
  const CHECKS_KEY = 'eddie-checks:' + (boot.file || '');
  function loadChecks() {
    try { return JSON.parse(localStorage.getItem(CHECKS_KEY) || '[]'); } catch { return []; }
  }
  // Unsent text in the artifact's own fields (see "form drafts" in the SDK).
  // Kept per file across tab reloads; the newest 100 fields, so drafts of
  // cards that left the page don't pile up forever.
  const DRAFTS_KEY = 'eddie-drafts:' + (boot.file || '');
  function loadDrafts() {
    try { return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}') || {}; } catch { return {}; }
  }
  // The frame is untrusted: bounded key, bounded value (a longer text is not
  // kept at all rather than cut), and a size ceiling per file, so a page can't
  // fill the origin's storage and break other files' drafts or the settings.
  function saveDraft(msg) {
    if (msg.key.length > 500) return;
    const drafts = loadDrafts();
    delete drafts[msg.key]; // re-insert last: insertion order is age
    if (typeof msg.value === 'string' && msg.value.length <= 50000) {
      drafts[msg.key] = { value: msg.value, base: typeof msg.base === 'string' ? msg.base.slice(0, 50000) : '' };
    }
    const keys = Object.keys(drafts);
    keys.slice(0, -100).forEach(k => delete drafts[k]);
    let json = JSON.stringify(drafts);
    for (const k of keys) {
      if (json.length <= 400000) break;
      delete drafts[k]; // oldest first
      json = JSON.stringify(drafts);
    }
    try { localStorage.setItem(DRAFTS_KEY, json); } catch { /* storage full */ }
  }
  // The field the reviewer is typing in, so a reload mid-sentence puts the
  // caret back and the next keystrokes don't fall into the void.
  let draftFocus = null;
  // The page's X.feed.json, newest copy (server SSE 'feed'); a fresh iframe
  // gets it on pc:ready (spec 2026-11-18, E1).
  let feed = null;
  function postToFrame(msg) {
    if (frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
  }
  // A verdict (approve) is chrome-button-only by design: the artifact
  window.addEventListener('message', e => {
    if (e.source !== frame.contentWindow) return;
    const msg = e.data || {};
    if ((msg.type === 'pc:queue' || msg.type === 'pc:queue-and-send') && isQueueableItem(msg.item)) {
      const sendNow = msg.type === 'pc:queue-and-send';
      const queueIt = async item => { addToQueue(item); if (sendNow) await send(); };
      const has = list => Array.isArray(list) && list.length > 0;
      // an upload that failed is said after the send, or «Sent» would wipe it
      if (has(msg.item.images) || has(msg.item.files)) {
        withUploads(msg.item).then(async ({ item, failed }) => {
          // its only picture didn't make it: an empty note the server would refuse with the whole batch
          const empty = item.kind !== 'edit' && !(item.text || '').trim() && !has(item.images) && !has(item.files);
          if (!empty) await queueIt(item);
          if (failed) statusEl.textContent = failed;
        });
      } else queueIt(msg.item);
    }
    else if (msg.type === 'pc:scroll') lastScroll = { x: msg.x || 0, y: msg.y || 0 };
    else if (msg.type === 'pc:toggle-mode') setAnnotate(!annotate);
    else if (msg.type === 'pc:toggle-panel') togglePanel();
    else if (msg.type === 'pc:blocks') {
      try { sessionStorage.setItem(BKEY, JSON.stringify(msg.texts || [])); } catch { /* storage full */ }
    }
    else if (msg.type === 'pc:save' && typeof msg.html === 'string') scheduleSave(msg.html);
    else if (msg.type === 'pc:clean' && typeof msg.html === 'string') downloadClean(msg.html);
    else if (msg.type === 'pc:alive') { artifactAlive = true; }
    else if (msg.type === 'pc:subject') setRateSubject(msg.subject, msg.skill, msg.prompt);
    else if (msg.type === 'pc:card') {
      cardBusy = Boolean(msg.open) && typeof msg.text === 'string' && msg.text.trim() !== '';
      if (!cardBusy && pendingReload) reloadArtifact();
    }
    else if (msg.type === 'pc:draft' && typeof msg.key === 'string') {
      saveDraft(msg);
      if (msg.focused) draftFocus = { key: msg.key, start: msg.start, end: msg.end };
    }
    else if (msg.type === 'pc:draft-blur') draftFocus = null;
    else if (msg.type === 'pc:storage') { // the page's storage stand-in changed: keep it on the server
      fetch('/api/session/' + key + '/storage', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localStorage: msg.localStorage, sessionStorage: msg.sessionStorage })
      }).catch(() => {});
    }
    else if (msg.type === 'pc:check' && typeof msg.key === 'string') {
      const set = new Set(loadChecks());
      if (msg.checked) set.add(msg.key); else set.delete(msg.key);
      try { localStorage.setItem(CHECKS_KEY, JSON.stringify(Array.from(set).slice(-500))); } catch { /* storage full */ }
    }
    else if (msg.type === 'pc:ready') {
      artifactReady = true;
      artifactAlive = true;
      readyRetries = 0;
      readyGraces = 0;
      clearReadyWatch();
      hideVeil();
      hideBlankOverlay();
      postToFrame({ type: 'pc:set-mode', annotate });
      postToFrame({ type: 'pc:set-editable', editable: boot.editable });
      postToFrame({ type: 'pc:checks', checked: loadChecks() });
      // Refocus only if focus went down with the old frame — never steal it
      // from the chat box or anything else the reviewer moved to.
      const focusFree = !document.activeElement || document.activeElement === document.body || document.activeElement === frame;
      postToFrame({ type: 'pc:drafts', drafts: loadDrafts(), focus: focusFree ? draftFocus : null });
      applyLang();
      postToFrame({ type: 'pc:restore-scroll', x: lastScroll.x, y: lastScroll.y });
      let baseline = [];
      try { baseline = JSON.parse(sessionStorage.getItem(BKEY) || '[]'); } catch { baseline = []; }
      if (baseline.length) postToFrame({ type: 'pc:set-baseline', texts: baseline });
      if (feed) postToFrame({ type: 'pc:feed', feed });
    }
  });

  // --- live edit: save-to-disk + clean download (HTML artifacts only) ------
  // The iframe posts pc:save with a cleaned copy of the document on every
  // edit; we debounce it into a single write to the source file. The server
  // suppresses its own watcher reload for that write so the cursor survives.
  // Download asks the iframe for a fresh clean copy and hands it to the top
  // window (the sandboxed iframe can't trigger a download itself).
  const saveStatusEl = $('saveStatus');
  const downloadBtn = $('downloadBtn');
  if (boot.editable) downloadBtn.style.display = '';
  let saveDebounce = null;
  let pendingHtml = null;
  let pendingBase = null; // the version that frame was showing: a reload in between must not bless a stale save
  function showSaveStatus(ok) {
    saveStatusEl.style.display = '';
    saveStatusEl.classList.toggle('fail', !ok);
    saveStatusEl.textContent = t(ok ? 'savedToFile' : 'saveToFileFailed');
  }
  function scheduleSave(html) {
    if (!boot.editable) return;
    pendingHtml = html;
    pendingBase = artifactTag;
    clearTimeout(saveDebounce);
    saveDebounce = setTimeout(flushSave, 350);
  }
  async function flushSave() {
    if (pendingHtml == null) return;
    const html = pendingHtml, base = pendingBase;
    pendingHtml = null;
    try {
      const res = await fetch('/api/session/' + key + '/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ html, base })
      });
      if (res.status === 409) {
        // The agent rewrote the file meanwhile: show its version, never write over it.
        showSaveStatus(false);
        reloadArtifact();
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const out = await res.json();
      showSaveStatus(true);
      if (out.etag) {
        artifactTag = out.etag; // our own write must not read as an external change later
        if (pendingBase === base) pendingBase = out.etag; // an edit queued while this one flew sits on top of it
      }
    } catch { showSaveStatus(false); }
  }
  function downloadClean(html) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (boot.file || 'artifact.html').split('/').pop() || 'artifact.html';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }
  downloadBtn.addEventListener('click', () => postToFrame({ type: 'pc:collect-clean' }));

  // --- pictures ---------------------------------------------------------
  // Uploaded the moment they are attached; the queue and the item carry only
  // the file name the server gave back, the agent gets the path.
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  async function uploadImage(blob) {
    if (blob.size > 10 * 1024 * 1024) throw new Error('> 10 MB');
    const res = await fetch('/api/session/' + key + '/image', { method: 'POST', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.image) throw new Error(body.error || 'HTTP ' + res.status);
    return body.image;
  }
  async function uploadFile(blob, name) {
    if (blob.size > 10 * 1024 * 1024) throw new Error((name || 'file') + ' > 10 MB');
    const q = name ? '?name=' + encodeURIComponent(name) : '';
    const res = await fetch('/api/session/' + key + '/file' + q, { method: 'POST', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.file) throw new Error(body.error || 'HTTP ' + res.status);
    return body.file;
  }
  function dataUrlToBlob(url) { // the chrome's CSP keeps fetch() off data: URLs
    const comma = url.indexOf(',');
    const head = url.slice(5, comma).split(';');
    if (!head.includes('base64')) return new Blob([decodeURIComponent(url.slice(comma + 1))], { type: head[0] });
    const bin = atob(url.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: head[0] });
  }
  const imageFailed = err => { statusEl.textContent = t('imageFailed').replace('{err}', err.message); };
  // A note from the page brings its pictures and files as data URLs (the sandbox can't upload);
  // a file is a bare data URL or { name, data } — the name gives the agent's file its extension.
  async function withUploads(item) {
    const out = Object.assign({}, item);
    let failed = '';
    const urls = (Array.isArray(item.images) ? item.images : []).filter(u => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 10);
    const names = [];
    for (const u of urls) {
      try { names.push(await uploadImage(dataUrlToBlob(u))); } catch (err) { failed = t('imageFailed').replace('{err}', err.message); }
    }
    if (names.length) out.images = names; else delete out.images;
    const files = (Array.isArray(item.files) ? item.files : [])
      .map(f => (typeof f === 'string' ? { data: f } : f))
      .filter(f => f && typeof f.data === 'string' && f.data.startsWith('data:')).slice(0, 10);
    const saved = [];
    for (const f of files) {
      try { saved.push(await uploadFile(dataUrlToBlob(f.data), typeof f.name === 'string' ? f.name : '')); } catch (err) { failed = t('fileFailed').replace('{err}', err.message); }
    }
    if (saved.length) out.files = saved; else delete out.files;
    return { item: out, failed };
  }
  const picsMark = item => (item.images && item.images.length ? ' \uD83D\uDDBC ' + item.images.length : '')
    + (item.files && item.files.length ? ' \uD83D\uDCCE ' + item.files.length : '');
  let chatImages = []; // [{ name, src }] attached to the message being typed
  const chatThumbs = $('chatThumbs');
  function drawChatThumbs() {
    chatThumbs.innerHTML = '';
    chatImages.forEach((pic, i) => {
      const box = document.createElement('span');
      box.className = 'thumb';
      const img = document.createElement('img');
      img.src = pic.src;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.textContent = '\u00D7';
      rm.title = t('remove');
      rm.addEventListener('click', () => { chatImages.splice(i, 1); drawChatThumbs(); });
      box.append(img, rm);
      chatThumbs.appendChild(box);
    });
    saveComposer();
  }
  // The chat box and its pictures outlive a tab reload, including the one a
  // parked tab does on its own when the server version changes (F33).
  const CKEY = 'eddie:composer:' + key;
  function saveComposer() {
    const text = input.value;
    // ponytail: localStorage is shared by every page's drafts — big pictures here crowd them;
    // keep pictures as names only (the fallback below) if that bites.
    if (!text && !chatImages.length) { localStorage.removeItem(CKEY); sessionStorage.removeItem(CKEY); return; }
    try { localStorage.setItem(CKEY, JSON.stringify({ text, images: chatImages })); }
    catch { // pictures too big for storage: keep the names, the thumbnails go blank
      try { localStorage.setItem(CKEY, JSON.stringify({ text, images: chatImages.map(p => ({ name: p.name, src: '' })) })); } catch { return; /* full: the old copy stays */ }
    }
    sessionStorage.removeItem(CKEY); // lives in localStorage now, like the queue
  }
  function showComposer(saved) {
    input.value = saved.text || '';
    chatImages = (Array.isArray(saved.images) ? saved.images : []).filter(p => p && typeof p.name === 'string');
    drawChatThumbs();
  }
  {
    // A tab from before the switch adds its own text and pictures to the shared box, not instead of it.
    const shared = readJson(localStorage, CKEY, null);
    const own = readJson(sessionStorage, CKEY, null);
    const saved = shared && own ? {
      text: [shared.text, own.text].filter(Boolean).filter((t, i, all) => all.indexOf(t) === i).join('\\n\\n'),
      images: (shared.images || []).concat((own.images || []).filter(p => p && !(shared.images || []).some(q => q && q.name === p.name)))
    } : shared || own;
    if (saved) showComposer(saved);
  }
  input.addEventListener('input', saveComposer);
  // The box is shared by the page's tabs too: a fresh tab shows what an old copy carried over before it closed.
  window.addEventListener('storage', e => { if (e.key === CKEY) showComposer(readJson(localStorage, CKEY, {})); });
  function addChatFiles(files) {
    const pics = Array.from(files || []).filter(f => IMAGE_TYPES.includes(f.type)).slice(0, 10 - chatImages.length);
    for (const f of pics) {
      const reader = new FileReader();
      const src = new Promise(r => { reader.onload = () => r(reader.result); });
      reader.readAsDataURL(f);
      Promise.all([uploadImage(f), src])
        .then(([name, url]) => { if (chatImages.length < 10 && !chatImages.some(p => p.name === name)) { chatImages.push({ name, src: url }); drawChatThumbs(); } })
        .catch(imageFailed);
    }
    return pics.length > 0;
  }
  const composerEl = document.querySelector('.composer');
  input.addEventListener('paste', e => { if (e.clipboardData && addChatFiles(e.clipboardData.files)) e.preventDefault(); });
  composerEl.addEventListener('dragover', e => { e.preventDefault(); composerEl.classList.add('drop'); });
  composerEl.addEventListener('dragleave', () => composerEl.classList.remove('drop'));
  composerEl.addEventListener('drop', e => { e.preventDefault(); composerEl.classList.remove('drop'); if (e.dataTransfer) addChatFiles(e.dataTransfer.files); });
  $('attach').addEventListener('click', () => $('attachFile').click());
  $('attachFile').addEventListener('change', () => { addChatFiles($('attachFile').files); $('attachFile').value = ''; });

  // --- queue ----------------------------------------------------------
  function persistQueue() { try { if (queue.length) localStorage.setItem(QKEY, JSON.stringify(queue)); else localStorage.removeItem(QKEY); sessionStorage.removeItem(QKEY); } catch { /* full */ } }
  // Two tabs on one page share the queue: one sending it must not leave the other to send it again.
  // Items that didn't change keep their objects: a send in flight drops what it sent by reference.
  window.addEventListener('storage', e => {
    if (e.key !== QKEY) return;
    let next = [];
    try { next = JSON.parse(e.newValue || '[]'); } catch { /* corrupt: empty */ }
    next = Array.isArray(next) ? next.filter(isQueueableItem) : [];
    const pool = queue.slice();
    queue = next.map(n => { const i = pool.findIndex(o => JSON.stringify(o) === JSON.stringify(n)); return i < 0 ? n : pool.splice(i, 1)[0]; });
    renderQueue();
  });
  function addToQueue(item) { queue.push(item); persistQueue(); renderQueue(); }
  function renderQueue() {
    queueEl.innerHTML = '';
    queue.forEach((item, i) => {
      if (item.silent) return; // команда кнопки страницы — агенту, не владельцу (18.11)
      const pill = document.createElement('div');
      pill.className = 'pill kind-' + item.kind;
      const body = document.createElement('span');
      body.className = 'body';
      if (item.anchor) {
        const where = document.createElement('span');
        where.className = 'where';
        where.textContent = item.anchor.snippet || item.anchor.selector;
        body.appendChild(where);
      }
      const txt = document.createElement('span');
      txt.className = 'txt';
      // No verdict branch here: verdicts never enter the queue in the
      // legitimate flow (chrome-button-only, see the message listener above).
      if (item.kind === 'edit') {
        txt.textContent = '\\u270F\\uFE0F ' + item.edit.before.slice(0, 40) + ' \\u2192 ' + item.edit.after.slice(0, 40);
      } else {
        txt.textContent = item.text;
      }
      txt.textContent += picsMark(item);
      body.appendChild(txt);
      const rm = document.createElement('button');
      rm.textContent = '\\u00D7';
      rm.title = t('remove');
      rm.addEventListener('click', () => { queue.splice(i, 1); persistQueue(); renderQueue(); });
      pill.append(body, rm);
      queueEl.appendChild(pill);
    });
    renderCounts();
  }
  function renderCounts() {
    const n = queue.filter(it => !it.silent).length;
    document.querySelectorAll('.act .n').forEach(el => el.textContent = n ? '(' + n + ')' : '');
    $('queueCount').textContent = n || '';
    $('queueHeader').style.display = n ? '' : 'none';
  }
  renderQueue();

  // --- tasks ------------------------------------------------------------
  let tasks = boot.tasks || [];
  // Tasks live behind a collapsed-by-default toggle button at the top of
  // the panel — chat is the main flow, tasks are opt-in. The button itself
  // only appears once there is at least one task (active or done); with
  // zero tasks ever queued there's nothing to toggle to.
  let tasksExpanded = false;
  // Serialized snapshot of the last task-sync payload, compared against the
  // next SSE frame to tell a real change apart from the redundant initial
  // frame every new SSE connection gets on open (see server.js) — only a
  // real change should light the unread dot while the panel is collapsed.
  let lastTaskData = JSON.stringify({ tasks });
  function renderTasks() {
    const active = tasks.filter(t => t.status === 'sent');
    const done = tasks.filter(t => t.status !== 'sent');
    const toggleBtn = $('tasksToggle');
    const hasAny = tasks.length > 0;
    toggleBtn.style.display = hasAny ? '' : 'none';
    if (!hasAny) tasksExpanded = false;
    toggleBtn.setAttribute('aria-expanded', String(tasksExpanded));
    $('tasksContainer').style.display = (hasAny && tasksExpanded) ? '' : 'none';
    $('tasksCount').textContent = active.length ? '(' + active.length + ')' : '';
    const draw = (host, list) => {
      host.innerHTML = '';
      for (const task of list) {
        const el = document.createElement('div');
        el.className = 'task';
        el.setAttribute('data-status', task.status);
        const st = document.createElement('span'); st.className = 'st';
        st.textContent = t('status' + task.status.charAt(0).toUpperCase() + task.status.slice(1));
        const txt = document.createElement('span'); txt.className = 'txt';
        const prefix = task.anchor && task.anchor.snippet ? '[' + task.anchor.snippet.slice(0, 40) + '] ' : '';
        if (task.kind === 'edit') {
          txt.textContent = prefix + '\\u270F\\uFE0F ' + task.edit.before.slice(0, 40) + ' \\u2192 ' + task.edit.after.slice(0, 40) + (task.text ? ' \\u2014 ' + task.text : '');
        } else {
          txt.textContent = prefix + task.text;
        }
        txt.textContent += picsMark(task);
        el.append(st, document.createElement('br'), txt);
        if (task.note) { const note = document.createElement('span'); note.className = 'note'; note.textContent = '\\u21B3 ' + task.note; el.appendChild(note); }
        host.appendChild(el);
      }
    };
    draw($('tasks'), active);
    draw($('history'), done);
    $('historyBox').style.display = done.length ? '' : 'none';
    $('doneCount').textContent = done.length ? '(' + done.length + ')' : '';
    drawPresence(); // trail + chip: a resolved task can turn the chip purple
  }
  $('tasksToggle').addEventListener('click', () => { tasksExpanded = !tasksExpanded; renderTasks(); });
  renderTasks();

  // --- chat -----------------------------------------------------------
  // Kept around (not just a function-local param) so applyLang() can re-run
  // renderChat() with the freshest entries when the language toggles —
  // otherwise the localized verdict labels would stay stuck in whichever
  // language was active when they were first drawn.
  let chatEntries = boot.chat || [];
  // Same idea as lastTaskData above, for chat-sync.
  let lastChatData = JSON.stringify({ chat: chatEntries });
  function renderChat(entries) {
    chatLog.innerHTML = '';
    // Empty state renders nothing — the buttons are self-explanatory,
    // no onboarding copy needed (owner feedback).
    if (!entries.length) return;
    for (const entry of entries) {
      const div = document.createElement('div');
      div.className = 'msg ' + (entry.role === 'agent' ? 'agent' : 'user') + ' kind-' + (entry.kind || 'chat');
      // Verdict entries carry a 'verdict' field (see lib/sessions.js) so the
      // label is localized here instead of showing the English text baked
      // into 'entry.text' by chatLineFor(); legacy entries without it (from
      // before this field existed) fall back to the stored text unchanged.
      div.textContent = entry.kind === 'verdict' && entry.verdict
        ? t(entry.verdict === 'approve' ? 'verdictApproved' : 'verdictChanges') + (entry.vtext ? ': ' + entry.vtext : '')
        : entry.text;
      if (entry.kind === 'ask' && Array.isArray(entry.options)) div.appendChild(askButtons(entry));
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = (entry.role === 'agent' ? t('roleAgent') : t('roleYou')) + ' \\u00B7 ' + new Date(entry.at).toLocaleTimeString();
      div.appendChild(meta);
      chatLog.appendChild(div);
    }
    chatLog.scrollTop = chatLog.scrollHeight;
    // An open question at the end: show it from the top, the phone's chat is short (checker 20.11).
    const last = entries[entries.length - 1];
    if (last.kind === 'ask' && last.answered === undefined) chatLog.lastElementChild.scrollIntoView({ block: 'start' });
  }
  renderChat(chatEntries);

  // An agent question with ready answers (await --ask … --option …): one click
  // answers it; the server keeps the first answer only, so the buttons lock.
  function askButtons(entry) {
    const box = document.createElement('div');
    box.className = 'ask-opts';
    entry.options.forEach((label, index) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ask-opt' + (entry.answered === index ? ' chosen' : '');
      b.textContent = label;
      b.disabled = ended || entry.answered !== undefined;
      b.addEventListener('click', async () => {
        box.querySelectorAll('button').forEach(x => { x.disabled = true; });
        b.classList.add('chosen');
        try {
          const res = await fetch('/api/session/' + key + '/feedback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items: [{ kind: 'answer', askId: entry.askId, index }] })
          });
          if (res.status === 409) { markEnded('user'); statusEl.textContent = t('closedByYou'); return; }
          if (!res.ok) throw new Error('HTTP ' + res.status);
          statusEl.textContent = t('sent');
        } catch (err) {
          b.classList.remove('chosen');
          box.querySelectorAll('button').forEach(x => { x.disabled = false; });
          statusEl.textContent = t('sendFailed').replace('{err}', err.message);
        }
      });
      box.appendChild(b);
    });
    return box;
  }

  // --- send -----------------------------------------------------------
  // Queue + optional typed composer text, shared by send() and the hand-off
  // flush below so both funnel through the exact same item-building logic.
  function queuedItems() {
    const items = queue.slice();
    const text = input.value.trim();
    if (text || chatImages.length) items.push(chatImages.length ? { kind: 'chat', text, images: chatImages.map(p => p.name) } : { kind: 'chat', text });
    return items;
  }
  // One funnel for all three buttons: queue + optional typed text + optional
  // verdict, always as a single POST. A verdict item is appended LAST so it
  // never races ahead of (or splits from) the annotations it accompanies.
  // One POST for send() and hand-off. The server takes all or nothing: a 400
  // names the refused items by index. A refused page command (silent, no pill
  // to remove) leaves the queue so it can't block the rest; a refused note
  // stays and is named in the error, for the reviewer to fix or remove.
  async function postFeedback(payload, sentQueue) {
    const res = await fetch('/api/session/' + key + '/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.status === 409) return { closed: true };
    const body = await res.json().catch(() => ({}));
    if (Array.isArray(body.rejected) && body.rejected.length) {
      const bad = body.rejected.map(r => ({ item: sentQueue[r.index], reason: String(r.reason || '') }));
      const dropped = bad.filter(b => b.item && b.item.silent).map(b => b.item);
      if (dropped.length) { queue = queue.filter(it => !dropped.includes(it)); persistQueue(); renderQueue(); }
      const err = new Error(bad.map(b => (b.item && !b.item.silent && b.item.text ? '«' + b.item.text.slice(0, 60) + '»: ' : '') + b.reason).join('; '));
      err.rejected = true;
      throw err;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (typeof body.accepted === 'number' && body.accepted < payload.items.length) throw new Error('accepted ' + body.accepted + '/' + payload.items.length);
    return body;
  }
  const sendError = err => { statusEl.textContent = t(err.rejected ? 'sendRejected' : 'sendFailed').replace('{err}', err.message); };
  // Only what went out leaves the queue, the box and the pictures: notes and
  // text that arrived while the POST was in flight stay, and a send asked for
  // meanwhile runs right after (2026-12-23, F28).
  let sendAgain = false;
  async function send(verdict) {
    if (ended) return;
    if (sending) { sendAgain = true; return; }
    const sentQueue = queue.slice();
    const sentText = input.value.trim();
    const sentImages = chatImages.slice();
    const items = queuedItems();
    if (verdict) items.push({ kind: 'verdict', verdict });
    if (!items.length) {
      statusEl.textContent = t('nothingToSend');
      return;
    }
    sending = true;
    setActionsDisabled(true);
    statusEl.textContent = t('sending');
    try {
      if ((await postFeedback({ items }, sentQueue)).closed) { markEnded('user'); statusEl.textContent = t('closedByYou'); return; }
      queue = queue.filter(it => !sentQueue.includes(it));
      persistQueue();
      renderQueue();
      if (input.value.trim() === sentText) input.value = '';
      chatImages = chatImages.filter(p => !sentImages.includes(p));
      drawChatThumbs();
      statusEl.textContent = t('sent');
      postToFrame({ type: 'pc:collect-blocks' }); // snapshot the current text as the new baseline
    } catch (err) {
      sendAgain = false;
      sendError(err);
    } finally {
      sending = false;
      setActionsDisabled(ended);
      if (sendAgain) { sendAgain = false; send(null); }
    }
  }
  $('send').addEventListener('click', () => send(null));
  $('approve').addEventListener('click', () => send('approve'));
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(null); }
  });

  // --- design rating ---------------------------------------------------
  // Score 1-10 for whatever is on screen: the file, or the variant the page
  // names via <html data-eddie-subject> (reported by the SDK as pc:subject).
  // Goes out as a 'rating' feedback item; the server also journals it.
  const fileName = (boot.file || '').split('/').pop();
  let frameSubject = null;
  let ratePicked = null;
  let rateJustSent = false;
  let priorRatings = {};
  let frameSkill = null, framePrompt = null;
  const rateSubjectNow = () => frameSubject || fileName;
  function drawRate() {
    const subj = rateSubjectNow();
    const prior = priorRatings[subj];
    $('rateSubject').textContent = t('rateSubject').replace('{s}', subj);
    $('rateSubject').title = subj;
    const chip = $('rateDesign');
    chip.classList.toggle('missing', !frameSkill);
    chip.textContent = frameSkill ? t('rateSkill').replace('{s}', frameSkill) + (framePrompt ? t('ratePromptToggle') : '') : t('rateNoSkill');
    chip.title = frameSkill ? t('rateSkillHint') : t('rateNoSkillHint');
    $('ratePrompt').textContent = framePrompt || '';
    if (!framePrompt) $('ratePrompt').hidden = true;
    document.querySelectorAll('.rb-score').forEach(btn => {
      const n = Number(btn.getAttribute('data-score'));
      btn.classList.toggle('picked', n === ratePicked);
      btn.classList.toggle('current', Boolean(prior) && n === prior.score && n !== ratePicked);
    });
    const st = $('rateStatus');
    st.classList.toggle('ok', rateJustSent);
    st.textContent = prior ? t(rateJustSent ? 'rateDone' : 'ratePrev').replace('{n}', prior.score) : '';
  }
  const clean = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  function setRateSubject(subject, skill, prompt) {
    const next = clean(subject, 200);
    const nextSkill = clean(skill, 120), nextPrompt = clean(prompt, 8000);
    if (nextSkill !== frameSkill || nextPrompt !== framePrompt) { frameSkill = nextSkill; framePrompt = nextPrompt; drawRate(); }
    if (next === frameSubject) return;
    frameSubject = next;
    ratePicked = null;
    rateJustSent = false;
    $('rateComment').value = '';
    drawRate();
  }
  $('rateDesign').addEventListener('click', () => { if (framePrompt) $('ratePrompt').hidden = !$('ratePrompt').hidden; });
  document.querySelectorAll('.rb-score').forEach(btn => btn.addEventListener('click', () => {
    ratePicked = Number(btn.getAttribute('data-score'));
    rateJustSent = false;
    drawRate();
  }));
  async function sendRating() {
    if (ended || $('rateSend').disabled) return; // a second Enter while the first is in flight (F34)
    if (!ratePicked) { $('rateStatus').classList.remove('ok'); $('rateStatus').textContent = t('ratePick'); return; }
    const subj = rateSubjectNow();
    const score = ratePicked;
    const comment = $('rateComment').value.trim();
    $('rateSend').disabled = true;
    try {
      const res = await fetch('/api/session/' + key + '/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'rating', score, subject: frameSubject || '', skill: frameSkill, prompt: framePrompt, text: comment }] })
      });
      if (res.status === 409) { markEnded('user'); $('rateStatus').textContent = t('closedByYou'); return; }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      priorRatings[subj] = { score, comment };
      if (subj === rateSubjectNow()) { ratePicked = null; rateJustSent = true; $('rateComment').value = ''; }
      drawRate();
    } catch (err) {
      $('rateStatus').classList.remove('ok');
      $('rateStatus').textContent = t('sendFailed').replace('{err}', err.message);
    } finally {
      $('rateSend').disabled = ended;
    }
  }
  $('rateSend').addEventListener('click', sendRating);
  $('rateComment').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); sendRating(); } });
  fetch('/api/session/' + key + '/ratings')
    .then(r => (r.ok ? r.json() : { ratings: {} }))
    .then(body => { priorRatings = Object.assign(body.ratings || {}, priorRatings); drawRate(); })
    .catch(() => {});
  drawRate();

  // --- session controls ------------------------------------------------
  $('reloadBtn').addEventListener('click', () => { readyRetries = 0; hideBlankOverlay(); reloadArtifact(); });
  // Hand-off must not drop anything sitting in the queue or composer: if
  // there's unsent feedback, flush it as one endSession:true batch (the
  // server delivers it to the next await and marks the session ended in the
  // same call) instead of silently discarding it via a bare /end. This does
  // NOT call send(), and waits out one in flight, so nothing double-sends.
  $('endBtn').addEventListener('click', async () => {
    if (!window.confirm(t('handoffConfirm'))) return;
    // a send in flight takes its notes out of the queue when it lands: wait, or they go twice (F32)
    while (sending) await new Promise(r => setTimeout(r, 50));
    const sentQueue = queue.slice();
    const items = queuedItems();
    if (items.length) {
      // a refused batch must say so and keep everything: the reviewer is about to close the tab
      try {
        if ((await postFeedback({ items, endSession: true }, sentQueue)).closed) { markEnded('user'); statusEl.textContent = t('closedByYou'); return; }
        queue = [];
        persistQueue();
        input.value = '';
        chatImages = [];
        drawChatThumbs();
        renderQueue();
      } catch (err) { sendError(err); }
      return;
    }
    try { await fetch('/api/session/' + key + '/end', { method: 'POST' }); } catch { /* server gone */ }
  });
  // --- artifact readiness watchdog -------------------------------------
  // A sandboxed artifact iframe can paint blank on first load: the initial
  // navigation races the directory watcher's reload broadcast (agent writes
  // the file, opens the canvas, then tweaks it) or a transient hiccup drops
  // the load, leaving an empty white frame until the human hits Reload. The
  // artifact SDK posts 'pc:ready' on every successful load, so a missing
  // 'pc:ready' shortly after a load means "blank" — self-heal by reloading a
  // bounded number of times instead of stranding the reviewer on white.
  //
  // The loading veil below is the first line of defense: whatever the delay
  // (slow parse of a multi-MB dashboard, wedged iframe, dead server), the
  // reviewer sees a spinner with the payload size and an elapsed counter —
  // never a bare white frame. The watchdog still self-heals behind it.
  let artifactReady = false;
  let artifactAlive = false;   // beacon seen: the document is parsing, not wedged
  let readyRetries = 0;
  let readyGraces = 0;         // extensions granted to a slow-but-live load
  let readyTimer = null;
  const READY_MAX_RETRIES = 2;
  const READY_MAX_GRACES = 4;
  // Heavy artifacts parse for seconds, not milliseconds. Budget by size and
  // clamp: ~8 s per megabyte on top of a 2.5 s floor, never past 40 s.
  const READY_BASE_MS = 2500;
  function readyBudget() {
    const mb = Math.max(0, Number(boot.artifactBytes) || 0) / (1024 * 1024);
    return Math.min(40000, READY_BASE_MS + Math.round(mb * 8000));
  }
  const blankOverlay = $('blankOverlay');
  function showBlankOverlay() { if (blankOverlay) blankOverlay.classList.add('show'); hideVeil(); }
  function hideBlankOverlay() { if (blankOverlay) blankOverlay.classList.remove('show'); }

  // --- loading veil ------------------------------------------------------
  // Raised before the first pc:ready and on every reload; dropped when the
  // artifact is ready, the session ends, or the blank-recovery overlay takes
  // over. After 3 s the meta line gains a live elapsed counter so a long
  // parse reads as "still working", not "dead tab".
  const veil = $('loadVeil');
  const veilMeta = $('veilMeta');
  let veilTimer = null;
  function fmtBytes(n) {
    if (!n) return '';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function drawVeilMeta(startedAt) {
    const size = fmtBytes(boot.artifactBytes);
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    veilMeta.textContent = size + (secs >= 3 ? ' · ' + secs + 's' : '');
  }
  function showVeil() {
    if (!veil) return;
    veil.classList.add('show');
    const startedAt = Date.now();
    drawVeilMeta(startedAt);
    clearInterval(veilTimer);
    veilTimer = setInterval(() => drawVeilMeta(startedAt), 500);
  }
  function hideVeil() {
    if (!veil) return;
    veil.classList.remove('show');
    clearInterval(veilTimer);
    veilTimer = null;
  }
  showVeil();
  veilMeta.textContent = fmtBytes(boot.artifactBytes);
  function clearReadyWatch() { if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; } }
  function armReadyWatch(delay) {
    clearReadyWatch();
    if (artifactReady || ended) return;
    readyTimer = setTimeout(() => {
      readyTimer = null;
      if (artifactReady || ended) return;
      // The beacon fires as the parser enters <body>. If it arrived, the
      // document is alive and merely slow: reloading would throw away the
      // work done so far and restart the same slow parse, which is how a
      // heavy page gets stuck on white forever. Grant more time instead.
      if (artifactAlive && readyGraces < READY_MAX_GRACES) {
        readyGraces++;
        armReadyWatch(readyBudget());
        return;
      }
      if (readyRetries >= READY_MAX_RETRIES) {
        // Auto-heal exhausted (Safari can wedge a sandboxed iframe blank).
        // Surface a visible, one-click recovery instead of a silent white frame.
        console.warn('[eddie] artifact never signalled ready after ' + READY_MAX_RETRIES + ' reloads — showing manual recovery');
        showBlankOverlay();
        return;
      }
      readyRetries++;
      reloadArtifact({ fresh: false });
    }, delay);
  }
  function onFrameLoad() { noteArtifactTag(); if (!artifactReady) armReadyWatch(readyBudget()); }
  // Recreate the iframe element rather than reassigning .src: Safari often
  // leaves a sandboxed iframe blank after a mid-flight src swap but paints a
  // fresh element cleanly, and a new node drops any wedged navigation state.
  function reloadArtifact({ fresh: bustCache = true } = {}) {
    artifactReady = false;
    artifactAlive = false;
    readyGraces = 0;
    clearReadyWatch();
    showVeil(); // cover the parse window of the incoming document
    // The subject stays until the new build reports its own (pc:subject comes
    // right after pc:ready): the same variant keeps its score and comment (F30).
    cardBusy = false;
    pendingReload = false;
    const base = frame.getAttribute('data-artifact-src');
    const fresh = document.createElement('iframe');
    fresh.id = 'artifact';
    fresh.title = frame.title;
    fresh.setAttribute('sandbox', frame.getAttribute('sandbox'));
    fresh.setAttribute('data-artifact-src', base);
    // Cache-bust only when the file on disk actually changed. A self-heal
    // reload must be allowed to hit the browser cache, otherwise every retry
    // re-downloads the whole artifact and the next attempt is no faster.
    fresh.src = bustCache ? base + '?t=' + Date.now() : base;
    fresh.addEventListener('load', onFrameLoad);
    frame.replaceWith(fresh);
    frame = fresh;
    armReadyWatch(readyBudget());
  }
  // Coalesce bursts of reload triggers (the agent often writes the file a few
  // times right after opening) into one reload, so rapid src churn can't
  // itself wedge the frame.
  let reloadDebounce = null;
  // A note card open with text in it holds the reload until it closes:
  // recreating the frame would take the half-typed note with it (F29/F35).
  let cardBusy = false;
  let pendingReload = false;
  function requestReload() {
    clearTimeout(reloadDebounce);
    reloadDebounce = setTimeout(() => { if (cardBusy) pendingReload = true; else reloadArtifact(); }, 140);
  }
  // Identity of the artifact currently in the frame. A parked tab misses the
  // 'reload' broadcast, so on return we ask whether the file actually changed
  // and reload only then: a blind reload on every tab switch would throw away
  // scroll position and any in-flight edit.
  let artifactTag = null;
  function artifactHead() {
    return fetch(frame.getAttribute('data-artifact-src'), { method: 'HEAD', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.headers.get('etag') : null; })
      .catch(function () { return null; });
  }
  function noteArtifactTag() {
    artifactHead().then(function (tag) { if (tag) artifactTag = tag; });
  }
  function catchUpArtifact() {
    artifactHead().then(function (tag) {
      if (!tag) return;
      if (artifactTag && tag !== artifactTag) requestReload();
      artifactTag = tag;
    });
  }
  const blankReloadBtn = $('blankReload');
  if (blankReloadBtn) blankReloadBtn.addEventListener('click', () => {
    hideBlankOverlay();
    readyRetries = 0;
    reloadArtifact();
  });
  // Re-arm on every completed navigation; a genuine blank still fires 'load'
  // but never 'pc:ready'. A healthy load clears this within a few ms.
  frame.addEventListener('load', onFrameLoad);
  function markEnded(endedBy) {
    // The agent closing a page doesn't shut the reviewer out: their next
    // note reopens it server-side. Just say so in the presence chip.
    if (endedBy !== 'user') { presenceState = 'ended'; drawPresence(); return; }
    ended = true;
    presenceState = 'ended';
    setActionsDisabled(true);
    input.disabled = true;
    document.querySelectorAll('#rateBar button, #rateBar input').forEach(el => { el.disabled = true; });
    hideVeil();
    presence.setAttribute('data-state', 'ended');
    presence.querySelector('.label').textContent = t('presenceEnded');
    $('endedOverlay').classList.add('show');
    $('endedWho').textContent = endedBy === 'agent' ? t('endedByAgent') : t('endedByUser');
  }
  if (ended) markEnded(boot.endedBy);
  $('reopenBtn').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/session/' + key + '/reopen', { method: 'POST' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (err) {
      $('endedWho').textContent = t('sendFailed').replace('{err}', err.message);
      return;
    }
    ended = false;
    setActionsDisabled(false);
    input.disabled = false;
    document.querySelectorAll('#rateBar button, #rateBar input').forEach(el => { el.disabled = false; });
    $('endedOverlay').classList.remove('show');
    presenceState = 'waiting';
    drawPresence();
    statusEl.textContent = '';
    connectEvents();
    if (queuedItems().length) send(null); // what they typed before reopening goes out now
  });

  // --- note trail -------------------------------------------------------
  function lastResolved() { return tasks.reduce((m, x) => (x.resolvedAt && x.resolvedAt > m ? x.resolvedAt : m), ''); }
  function trailStep() {
    if (ended) return null;
    if (pendingCount > 0) return 'carry';
    if (tasks.some(x => x.status === 'sent')) return 'doing';
    const last = lastResolved(); // ponytail: "seen" lives in this browser's localStorage, another browser shows it again
    let ack = '';
    try { ack = localStorage.getItem(TRAIL_ACK) || ''; } catch { /* storage off */ }
    return last && last > ack && Date.now() - Date.parse(last) < 86400000 ? 'check' : null;
  }
  function drawTrail() {
    const el = $('trail');
    if (!el) return;
    const step = trailStep();
    el.classList.toggle('show', Boolean(step));
    if (!step) { el.innerHTML = ''; return; }
    const at = TRAIL.indexOf(step);
    el.innerHTML = '';
    const name = document.createElement('span'); name.className = 'tname'; name.textContent = t('trailName');
    el.appendChild(name);
    TRAIL.forEach((id, i) => {
      if (i) { const sep = document.createElement('span'); sep.className = 'sep'; el.appendChild(sep); }
      const st = document.createElement('span');
      st.className = 'step ' + (i < at ? 'done' : i === at ? 'now' : 'todo');
      st.setAttribute('data-step', id);
      const d = document.createElement('span'); d.className = 'd';
      const label = document.createElement('span');
      label.textContent = t('trail' + id.charAt(0).toUpperCase() + id.slice(1));
      st.append(d, label);
      if (id === 'check' && i === at) { st.title = t('trailCheckHint'); st.addEventListener('click', ackTrail); }
      el.appendChild(st);
    });
  }
  function ackTrail() {
    try { localStorage.setItem(TRAIL_ACK, lastResolved()); } catch { /* storage full */ }
    drawPresence();
    setPanelCollapsed(false);
    tasksExpanded = true;
    renderTasks();
  }

  // --- server events ----------------------------------------------------
  // The chip shows the server's state, except when the author finished on a note: then the ball is with the reviewer.
  function shownState() {
    return ['waiting', 'courier', 'listening'].includes(presenceState) && trailStep() === 'check' ? 'check' : presenceState;
  }
  function drawPresence() {
    drawTrail();
    const state = shownState();
    presence.setAttribute('data-state', state);
    presence.querySelector('.label').textContent = presenceLabel(state);
    presence.title = state === 'paused' ? t('presencePausedHint')
      : state === 'ended' && !ended ? t('presenceAgentClosedHint')
      : state === 'courier' ? t('presenceCourierHint')
      : state === 'check' ? t('presenceCheckHint') : '';
  }
  function presenceLabel(state) {
    if (state === 'paused') return t('presencePaused');
    if (state === 'waiting') return t('presenceWaiting');
    if (state === 'listening') return t('presenceListening');
    if (state === 'courier') return t('presenceCourier');
    if (state === 'check') return t('presenceCheck');
    if (state === 'offline') return t('presenceOffline');
    if (state === 'working') return t('presenceWorking');
    if (state === 'ended') return t(ended ? 'presenceEnded' : 'presenceAgentClosed');
    return state;
  }
  // Chrome allows only six sockets per origin over HTTP/1.1, and this stream
  // used to hold one open for the life of the tab. Six canvases left open —
  // the normal way a dashboard lives here — starved the origin: the seventh
  // canvas queued behind them and never loaded at all, while Safari (its own
  // pool) looked fine and hid the cause through four rounds of white-screen
  // patches. A hidden tab renders nothing, so it hands the socket back and
  // reconnects when the reviewer returns.
  let es = null;
  function connectEvents() {
    if (es) return;
    es = new EventSource('/events/' + key);
    es.addEventListener('chat-sync', e => {
      if (panelCollapsed && e.data !== lastChatData) setUnreadDot(true);
      lastChatData = e.data;
      chatEntries = JSON.parse(e.data).chat || [];
      renderChat(chatEntries);
    });
    es.addEventListener('task-sync', e => {
      if (panelCollapsed && e.data !== lastTaskData) setUnreadDot(true);
      lastTaskData = e.data;
      tasks = JSON.parse(e.data).tasks || [];
      renderTasks();
    });
    es.addEventListener('presence', e => {
      const { state, pending } = JSON.parse(e.data);
      pendingCount = pending || 0;
      if (ended) { drawTrail(); return; }
      presenceState = state;
      drawPresence();
    });
    es.addEventListener('reload', requestReload);
    es.addEventListener('feed', e => {
      feed = JSON.parse(e.data);
      postToFrame({ type: 'pc:feed', feed });
    });
    es.addEventListener('ended', e => {
      const by = JSON.parse(e.data).endedBy;
      markEnded(by);
      if (by === 'user') disconnectEvents();
    });
    // The server rationed the live feed to the canvas the reviewer just opened.
    // Nothing here breaks — feedback still posts, the document still renders —
    // so say what happened instead of going quietly stale.
    es.addEventListener('yielded', () => {
      disconnectEvents();
      if (ended) return;
      startPing(); // no stream, but still an open tab: \`open\` must not duplicate it
      paused = true;
      presenceState = 'paused';
      drawPresence();
    });
    es.onerror = () => {
      if (ended) return;
      presenceState = 'offline';
      drawPresence();
    };
  }
  function disconnectEvents() {
    if (!es) return;
    es.close();
    es = null;
  }
  // Parked, the tab holds no socket — only a ping a minute, so the idle server
  // knows someone still has this canvas open and stays up for their return,
  // and \`eddie open\` fronts this tab instead of launching a duplicate
  // (server PARKED_TAB_TTL_MS must stay above this).
  const PARK_PING_MS = 60000;
  let parkPing = null;
  function parkPingOnce() {
    fetch('/health?tab=' + key)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (h) {
        // Eddie updated underneath this tab: its canvas is the old build and
        // would squat on a socket for the life of the tab, which is the very
        // starvation this parking exists to prevent. Nobody is looking at a
        // parked tab, so heal it now rather than leave it stale until noticed.
        if (document.hidden && h && h.version && boot.version && h.version !== boot.version) location.reload();
      })
      .catch(function () {});
  }
  function park() {
    disconnectEvents();
    startPing();
  }
  function startPing() {
    clearInterval(parkPing);
    parkPingOnce();
    parkPing = setInterval(parkPingOnce, PARK_PING_MS);
  }
  function unpark() {
    clearInterval(parkPing);
    parkPing = null;
    paused = false;    // coming back to a canvas is a claim on the live feed
    connectEvents();   // the server replays chat, tasks and presence on connect
    catchUpArtifact(); // ...but a file change while parked was never announced
  }
  // Coming back to a paused canvas resumes it — by clicking the chip, or just
  // by giving the window focus, which is what returning to it looks like.
  function resumeStream() {
    if (!paused || ended || document.hidden) return;
    clearInterval(parkPing);
    parkPing = null;
    paused = false;
    connectEvents();
    catchUpArtifact();
  }
  presence.addEventListener('click', () => (presence.getAttribute('data-state') === 'check' ? ackTrail() : resumeStream()));
  window.addEventListener('focus', resumeStream);
  // Closing the tab: tell the server at once, so the next \`open\` launches a
  // fresh tab instead of waiting out a parked tab's last ping.
  window.addEventListener('pagehide', function () {
    try { navigator.sendBeacon('/api/session/' + key + '/gone'); } catch { /* best effort */ }
  });
  document.addEventListener('visibilitychange', function () {
    if (ended) return;
    if (document.hidden) park(); else unpark();
  });
  applyLang();
  // Baseline taken here, not only on the frame's load event: a small artifact
  // can finish loading before this script attaches that listener.
  noteArtifactTag();
  // A canvas opened straight into a background tab must not claim a socket
  // either — it has its whole state from the bootstrap already.
  if (document.hidden) park(); else connectEvents();
  // Cover the case where the initial navigation blanked before any 'load'
  // fired (or fired before this listener attached) — longer grace, then heal.
  armReadyWatch(3500);
})();`;
}

// The chrome page: header bar, artifact iframe, conversation rail.
// Byte size of the artifact on disk. The readiness deadline scales with it:
// a 40 KB page is ready in milliseconds, a 750 KB one with embedded fonts and
// dozens of data-URI images legitimately needs seconds — especially in Safari.
// A fixed timeout treats the second case as a failure and reloads it to death.
function artifactBytes(file) {
  try { return require('fs').statSync(file).size; } catch { return 0; }
}

// A page can declare itself an installable app: <meta name="eddie:app" content="Name">
// plus eddie:app-icon / eddie:app-icon-maskable (PNG next to the page). Chrome then
// installs it as its own window with its own Dock and Cmd+Tab icon. null = plain page.
function appMeta(file) {
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16384);
    head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
    fs.closeSync(fd);
  } catch {
    return null;
  }
  const meta = n => {
    const m = head.match(new RegExp(`<meta\\s+name="eddie:${n}"\\s+content="([^"]*)"`, 'i'));
    return m ? m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() : '';
  };
  const name = meta('app');
  return name ? { name, icon: meta('app-icon'), maskable: meta('app-icon-maskable') } : null;
}

function renderCanvasHtml(session, { clientPath = '/client.js', cssPath = '/canvas.css', version = null } = {}) {
  const name = path.basename(session.file);
  const bootstrap = JSON.stringify({
    version,
    key: session.key,
    file: session.file,
    status: session.status,
    endedBy: session.endedBy || null,
    chat: session.chat,
    tasks: session.tasks || [],
    editable: /\.html?$/i.test(session.file),
    artifactBytes: artifactBytes(session.file),
    dicts: DICTS
  }).replace(/</g, '\\u003c');
  const artifactSrc = `/artifact/${session.key}/`;
  const app = appMeta(session.file);
  const appHead = app ? `<link rel="manifest" href="/manifest/${session.key}.webmanifest">\n`
    + (app.icon ? `<link rel="icon" href="${artifactSrc}${escapeHtml(app.icon)}">\n` : '') : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)} · Eddie</title>
<link rel="stylesheet" href="${cssPath}">
${app && app.icon ? '' : `<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='%236885e8'/><stop offset='1' stop-color='%23e26a9e'/></linearGradient></defs><rect width='100' height='100' rx='22' fill='url(%23g)'/><text x='50' y='68' font-size='52' font-weight='700' font-family='sans-serif' fill='white' text-anchor='middle'>E</text></svg>">`}
${appHead}</head>
<body>
<script id="pc-session" type="application/json">${bootstrap}</script>
<header class="bar">
  <div class="brand">
    <div class="logo">E</div>
    <span class="name">Eddie</span>
    <span class="file" title="${escapeHtml(session.file)}">${escapeHtml(name)}</span>
  </div>
  <div class="spacer"></div>
  <button id="panelBtn" class="icon-btn" type="button" data-i18n-title="panelHint" title="Hide/show the Eddie panel (Cmd/Ctrl+B)"><span data-i18n="panelHide">Hide panel</span><span class="unread-dot"></span></button>
  <div id="presence" class="presence" data-state="waiting"><span class="dot"></span><span class="label">agent not connected</span></div>
  <div id="annotate" class="toggle" role="switch" aria-pressed="true" data-i18n-title="annotateHint" title="On: click anything to comment on it. Off: browse the document normally (Cmd/Ctrl+I)">
    <span data-i18n="annotate">Annotate</span><span class="track"><span class="knob"></span></span>
  </div>
  <button id="langBtn" class="icon-btn" type="button">RU</button>
  <button id="themeBtn" class="icon-btn" type="button">light</button>
  <span id="saveStatus" class="save-status" style="display:none"></span>
  <button id="downloadBtn" class="icon-btn" type="button" data-i18n="download" data-i18n-title="downloadHint" style="display:none">Download</button>
  <button id="reloadBtn" class="icon-btn" type="button" data-i18n="reload" data-i18n-title="reloadHint" title="Re-read the file from disk (the canvas usually reloads itself)">Reload</button>
  <button id="endBtn" class="icon-btn danger" type="button" data-i18n="handoff" data-i18n-title="handoffHint" title="Hand off to chat">Hand off to chat</button>
</header>
<div id="trail" class="trail" role="status" aria-live="polite"></div>
<div id="rateBar" class="ratebar" data-i18n-title="rateHint">
  <span class="rb-label" data-i18n="rateLabel">Design score</span>
  <span id="rateSubject" class="rb-subject"></span>
  <button id="rateDesign" class="rb-design" type="button"></button>
  <span class="rb-scores"><button class="rb-score" type="button" data-score="1">1</button><button class="rb-score" type="button" data-score="2">2</button><button class="rb-score" type="button" data-score="3">3</button><button class="rb-score" type="button" data-score="4">4</button><button class="rb-score" type="button" data-score="5">5</button><button class="rb-score" type="button" data-score="6">6</button><button class="rb-score" type="button" data-score="7">7</button><button class="rb-score" type="button" data-score="8">8</button><button class="rb-score" type="button" data-score="9">9</button><button class="rb-score" type="button" data-score="10">10</button></span>
  <input id="rateComment" type="text" maxlength="4000" data-i18n-ph="rateComment">
  <button id="rateSend" class="rb-send" type="button" data-i18n="rateSend">Rate</button>
  <span id="rateStatus" class="rb-status"></span>
  <div id="ratePrompt" class="rb-prompt" hidden></div>
</div>
<div class="layout">
  <main class="frame">
    <iframe id="artifact" title="Artifact under review" src="${artifactSrc}" data-artifact-src="${artifactSrc}" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe>
    <div id="loadVeil" class="veil show"><div class="veil-box"><div class="veil-spin"></div><div class="veil-label"><span data-i18n="veilLoading">Loading preview…</span> <span id="veilMeta"></span></div></div></div>
    <div id="endedOverlay" class="overlay"><div class="card"><h3 data-i18n="sessionEnded">Review handed off</h3><p id="endedWho"></p><button id="reopenBtn" class="blank-reload" type="button" data-i18n="reopen">Reopen</button></div></div>
    <div id="blankOverlay" class="overlay"><div class="card"><h3 data-i18n="blankTitle">Preview didn't load</h3><p data-i18n="blankBody"></p><button id="blankReload" class="blank-reload" type="button" data-i18n="blankReload">Reload preview</button></div></div>
  </main>
  <aside class="panel">
    <button id="tasksToggle" class="tasks-toggle" type="button" aria-expanded="false" style="display:none"><span data-i18n="tasksHeader">Tasks</span><span id="tasksCount" class="n"></span></button>
    <div id="tasksContainer" class="tasks-container" style="display:none">
      <div id="tasks" class="tasks"></div>
      <details id="historyBox" style="display:none"><summary><span data-i18n="historyHeader"></span> <span id="doneCount"></span></summary><div id="history" class="tasks"></div></details>
    </div>
    <h2 data-i18n="conversationHeader">Conversation</h2>
    <div id="chatLog" class="chat"></div>
    <h2 id="queueHeader"><span data-i18n="queueHeader">Queue</span> <span id="queueCount"></span></h2>
    <div id="queue" class="queue"></div>
    <div class="composer">
      <textarea id="chatInput" data-i18n-ph="composerPlaceholder"></textarea>
      <div id="chatThumbs" class="thumbs"></div>
      <div class="actions">
        <button id="attach" class="act attach-act" type="button" data-i18n-title="attachHint">📎</button>
        <input id="attachFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
        <button id="send" class="act chat-act" type="button" data-i18n-title="sendHint">💬 <span data-i18n="send">Send</span><span class="n"></span></button>
        <button id="approve" class="act approve-act" type="button" data-i18n-title="approveHint">✅ <span data-i18n="approve">Ship it</span><span class="n"></span></button>
      </div>
      <div id="sendStatus" class="status"></div>
    </div>
  </aside>
</div>
<script src="${clientPath}"></script>
</body>
</html>`;
}

// Eddie-styled document template for rendered markdown plan artifacts.
function renderMarkdownArtifactHtml(bodyHtml, { title, sdkSrc }) {
  const hasMermaid = bodyHtml.includes('class="mermaid"');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${TOKENS_CSS}
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:var(--font);background:var(--bg);color:var(--text);-webkit-font-smoothing:antialiased;line-height:1.65;font-size:14.5px}
  .doc{max-width:860px;margin:0 auto;padding:44px 36px 90px}
  h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .55em;letter-spacing:-.01em}
  h1{font-size:26px;margin-top:.3em;padding-bottom:.45em;border-bottom:1px solid var(--border)}
  h1:after{content:'';display:block;width:56px;height:3px;margin-top:14px;border-radius:2px;background:linear-gradient(90deg,var(--accent),var(--pink))}
  h2{font-size:19px;padding-bottom:.3em;border-bottom:1px solid var(--border)}
  h3{font-size:15.5px}
  h4,h5,h6{font-size:13.5px;color:var(--text2);text-transform:uppercase;letter-spacing:.05em}
  p,ul,ol,blockquote,table,pre{margin-bottom:.9em}
  ul,ol{padding-left:1.5em}
  li{margin:.25em 0}
  li.task{list-style:none;margin-left:-1.3em}
  li.task input{margin-right:.5em;accent-color:var(--accent)}
  a{color:var(--accent);text-decoration:none;border-bottom:1px solid var(--accent-glow)}
  a:hover{border-bottom-color:var(--accent)}
  code{font-family:var(--mono);font-size:.88em;background:var(--bg3);border:1px solid var(--border);border-radius:4px;padding:.12em .38em}
  pre{background:var(--bg3);border:1px solid var(--border);border-radius:var(--radius);padding:14px 16px;overflow-x:auto}
  pre code{background:none;border:none;padding:0;font-size:12.5px;line-height:1.55}
  blockquote{border-left:3px solid var(--accent);background:var(--accent-glow);border-radius:0 var(--radius-sm) var(--radius-sm) 0;padding:8px 14px;color:var(--text2)}
  table{width:100%;border-collapse:collapse;font-size:13px;display:block;overflow-x:auto}
  th,td{text-align:left;padding:7px 12px;border:1px solid var(--border)}
  th{background:var(--bg3);font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--text2);white-space:nowrap}
  tbody tr:hover{background:var(--surface-hover)}
  hr{border:none;border-top:1px solid var(--border);margin:1.6em 0}
  img{max-width:100%;border-radius:var(--radius-sm)}
  pre.mermaid{font-family:var(--mono);font-size:12.5px;line-height:1.55;white-space:pre-wrap}
  pre.mermaid[data-processed]{background:transparent;border:none;padding:4px 0;text-align:center;overflow-x:auto}
  pre.mermaid[data-processed] svg{max-width:100%;height:auto}
  pre.mermaid.mermaid-unrendered:before{content:'diagram source (renderer unavailable)';display:block;font-family:var(--font);font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--text3);margin-bottom:6px}
</style>
</head>
<body>
<article class="doc">
${bodyHtml}
</article>
${hasMermaid ? mermaidLoaderScript(mermaidUrl()) : ''}
<script src="${sdkSrc}"></script>
</body>
</html>`;
}

// Landing page listing sessions (GET /).
function renderSessionListHtml(sessions) {
  const rows = sessions.map(s => {
    const status = s.status === 'ended' ? `ended by ${escapeHtml(s.endedBy || 'agent')}` : s.status;
    const link = s.status === 'ended'
      ? escapeHtml(path.basename(s.file))
      : `<a href="/canvas/${escapeHtml(s.key)}">${escapeHtml(path.basename(s.file))}</a>`;
    return `<tr><td>${link}</td><td class="mono">${escapeHtml(s.file)}</td><td><span class="badge ${escapeHtml(s.status)}">${status}</span></td></tr>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Eddie · sessions</title>
<style>
${TOKENS_CSS}
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:var(--font);background:var(--bg);color:var(--text);padding:40px;line-height:1.5}
  .logo{width:30px;height:30px;background:linear-gradient(135deg,var(--accent),var(--pink));border-radius:7px;display:inline-flex;align-items:center;justify-content:center;font-weight:700;color:#fff;margin-right:10px;vertical-align:middle}
  h1{font-size:18px;display:inline-block;vertical-align:middle}
  table{margin-top:24px;border-collapse:collapse;width:100%;max-width:900px;font-size:13px}
  th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--border)}
  th{color:var(--text3);font-size:11px;text-transform:uppercase;letter-spacing:.05em}
  a{color:var(--accent);text-decoration:none}
  .mono{font-family:var(--mono);font-size:11.5px;color:var(--text2)}
  .badge{font-size:11px;padding:2px 8px;border-radius:99px;background:var(--bg3);border:1px solid var(--border);color:var(--text2)}
  .badge.open,.badge.feedback{color:var(--green);border-color:var(--green);background:var(--green-glow)}
  .empty{margin-top:24px;color:var(--text3);font-size:13px}
</style>
</head>
<body>
<span class="logo">E</span><h1>Eddie — ревью-сессии / review sessions</h1>
${sessions.length ? `<table><thead><tr><th>Artifact</th><th>Path</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="empty">Пока нет сессий — попроси агента открыть план. / No sessions yet — ask your agent to open a plan.</p>'}
</body>
</html>`;
}

module.exports = {
  appMeta,
  canvasCss,
  canvasClientJs,
  renderCanvasHtml,
  renderMarkdownArtifactHtml,
  renderSessionListHtml
};
