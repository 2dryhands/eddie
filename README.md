# Eddie

![License](https://img.shields.io/badge/license-MIT-green) ![Node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen) ![npm package](https://img.shields.io/badge/run%20with-npx-blue)

**English** · [Русский](README.ru.md)

Your agent wrote a plan, a report or a page. Instead of quoting it back line by
line in the chat, you open it in Eddie, click the paragraph that's wrong, type
what should change, and press **Send**. The agent gets every note as one JSON
answer and keeps working.

![Eddie demo: the agent opens a plan, a human comments in the browser, the agent gets JSON](docs/demo.gif)

Eddie is a local browser canvas for reviewing `.md` and `.html` files written
by an agent. One Node.js process on `127.0.0.1`, no dependencies, no account,
your files never leave your machine.

## Quick start

In Claude Code (2.1.275+), one line, and the agent knows when to reach for Eddie:

```
/plugin install eddie --marketplace 2dryhands/eddie
```

Without Claude Code:

```bash
# Run without installing (Node.js ≥ 18)
npx github:2dryhands/eddie open plan.md

# Or install globally for a short alias
npm install -g github:2dryhands/eddie
eddie open plan.md
```

`open` returns immediately and shows the file in the browser. The agent then
calls `eddie await plan.md`, which blocks until the human responds.

## What the human can do

- **Point and comment.** Click any block or select a passage, type a note,
  press Enter to queue it. Notes stack up in the panel until you press
  **Send**.
- **Edit the text in place.** Select words and type the replacement; the agent
  gets `before → after` and changes just those words, keeping the formatting.
- **Chat.** A message box under the document for anything that isn't tied to
  one spot.
- **Ship it.** Final acceptance: the agent commits the work, reports back and
  closes the review.
- **Hand off to chat.** You're done pointing; the agent carries on in the
  terminal session.

The interface speaks English and Russian (picked from the browser, switch with
the RU/EN button) and works on a phone: at 390 px the panel moves under the
document.

## Features for agent-written pages

**"What to check in this update" checklist.** If the page has a block that
starts with *What to check* (or *Что проверять*), each item gets a checkbox.
Checked items are struck through and fold away, and stay checked across
reloads. An item the agent rewrites comes back unchecked, so the reviewer sees
what's new.

**Design scores.** A strip above the document takes a 1–10 score and an
optional comment for the page on screen. The page can say what it was built
with (`<meta name="eddie:design-skill">`, `<meta name="eddie:design-prompt">`)
so the score is tied to the skill and prompt behind it; pages that declare nothing get an orange
"design skill not declared" chip. Every score goes to the agent and is appended to a
score log (`~/.eddie/ratings.jsonl`, override with `EDDIE_RATINGS`). For pages
with several variants, `<html data-eddie-subject="…">` names the one being
scored.

**Nested pages.** Links inside the artifact to sibling files (`case-study.html`
next to `report.html`) open inside the same canvas. A note left there carries
`anchor.page`, so the agent edits the right file.

**Pages that act like apps.** The artifact runs its own scripts, so it can be
a form, a voting sheet or a dashboard with buttons. Eddie keeps it usable
across rebuilds: text typed into the page's fields comes back after every
reload, caret included, and the page's `localStorage` / `sessionStorage` is
kept on the server and restored before the page's first script runs.

**Live feed.** Write `report.feed.json` next to `report.html`, and the open
page receives its contents as a `pc:feed` message without a reload. Good for
progress counters and inboxes that update while the human is looking.

**Change highlighting.** After a revision, changed paragraphs, list items,
table cells and headings are highlighted against what the reviewer last saw.

**Diagrams.** ` ```mermaid ` blocks in Markdown render as diagrams you can
click on. Offline, they fall back to the source text.

## The review loop

```mermaid
flowchart TD
  A["Agent: eddie open file"] --> B["Human reviews in browser"]
  B -->|"annotate / edit / chat"| C["Agent: eddie await (blocks)"]
  C --> D["JSON feedback: items + tasks"]
  D --> E["Agent edits the file, --resolve each item"]
  E -->|"eddie await --reply ... --resolve ..."| B
  B -->|"Ship it (verdict: approve)"| F["Agent: eddie end"]
```

The canvas reloads by itself when the agent saves the file. There's no need to
call `open` again.

## Plan mode review

With the plugin installed there is nothing to call: when the agent in Claude
Code plan mode finishes a plan, it opens in the canvas instead of the terminal
"approve?" prompt. **Ship it** lets the agent leave plan mode and build; notes
sent with **Send** go back to the agent, which revises the plan and shows it
again in the same tab. Close the canvas and the question falls back to the
terminal. Turn it off with `EDDIE_PLAN_REVIEW=off`.

## Protocol, briefly

`await` returns JSON with items of six kinds: `chat` (a message),
`annotation` (a comment anchored to an element), `edit` (a text replacement,
`before → after`), `verdict` (`approve` / `request-changes`), `rating` (a
design score) and `answer` (a click on a button from `--ask`: `question`,
`answer`, `index`, `askId`). `edit.before` is the text as the page shows it —
whitespace and line breaks collapsed to one space, no Markdown or HTML markup —
so find it in the source allowing for line breaks and markup near
`anchor.selector`, and replace only the visible words. Example:

```json
{
  "status": "feedback",
  "items": [
    {
      "id": "fb-1",
      "kind": "edit",
      "anchor": { "selector": "p:nth-of-type(2)", "snippet": "Launch is planned for Q3" },
      "edit": { "before": "Q3", "after": "Q4" }
    },
    { "id": "fb-2", "kind": "verdict", "verdict": "request-changes" }
  ]
}
```

A note or chat message with a pasted, dropped or attached picture carries
`images`: absolute paths to the files, for the agent to read. A page can send
any other file the same way: `files` (data URLs, bare or `{ name, data }`, up
to 10 MB each) arrive as absolute paths in `files`.

Every `chat`, `annotation` and `edit` item is a task the agent closes with
`eddie await <file> --resolve "fb-1:done:replaced Q3 with Q4"`, using the
matching status (`done` / `answered` / `declined`). The reviewer sees each task
go from pending to resolved. The full agent-side contract is in
[skills/eddie/SKILL.md](skills/eddie/SKILL.md).

## Commands

```
eddie                       server status and open sessions
eddie open <file>           open (or resume) a review   --no-open --reopen --new-tab
eddie await <file>          block until the human responds   --reply <msg> --resolve <id>:<status>:<note>
                            --ask "<question>" --option A --option B   (2–6 answer buttons)
eddie end <file>            end the review as the agent
eddie stop                  shut the server down
```

`open` prints `"browser": "opened"` only once a tab for the page has connected
(`"already open"` when an existing tab was brought to the front). Otherwise it
prints `"not opened"` and the reason in `browserError`. The server launches the
browser, not the CLI: run the server as a login service (launchd, systemd) and
agents in a sandbox can still open tabs. Then create `~/.eddie/managed` so the
CLI never starts a server of its own, even after an update.

Environment: `EDDIE_PORT` (default 4519), `EDDIE_STATE_DIR` (default
`~/.eddie`), `EDDIE_IDLE_MS`, `EDDIE_MAX_STREAMS`, `EDDIE_RATINGS`.

## Many canvases open at once

A browser shares ~6 connections per origin across **all** of its tabs, and a
canvas's live updates use one of them. So Eddie rations them: a hidden canvas
hands its connection back and reclaims it on return (catching up on whatever
it missed), and at most `EDDIE_MAX_STREAMS` canvases (default 4) hold a live
connection at a time. Open more than that and the one you looked at longest ago
pauses its live updates and says so in its header; click the chip to take it
back. Everything else keeps working while paused: the document renders, notes
still reach the agent. A new canvas always opens, however many tabs are
already there. Current state: `curl 127.0.0.1:4519/health`.

## Security

The server listens on `127.0.0.1` only and rejects requests with a mismatched
`Host`/`Origin` header (DNS-rebinding guard). To answer through a tunnel from
a phone, list the tunnel hostname in `EDDIE_TRUSTED_HOSTS` or
`~/.eddie/trusted-hosts` (one per line, empty by default). The artifact renders in a
sandboxed iframe without `allow-same-origin`: scripts inside it can't reach the
canvas around it. Sibling files are served only from the artifact's own
folder. Mermaid loads from a pinned CDN version and falls back to source text
when offline.

## Demo GIF

`docs/demo.gif` is recorded from the real CLI and canvas by
[docs/demo/record.js](docs/demo/record.js) (needs Chrome, Node 22+ and
ffmpeg): `node docs/demo/record.js`.

## Attribution and license

Eddie was extracted and evolved from the `plan-canvas` tool in
[everything-claude-code](https://github.com/affaan-m/everything-claude-code)
by Affaan Mustafa (MIT), itself inspired by
[lavish-axi](https://github.com/kunchenguid/lavish-axi). License: MIT, see
[LICENSE](LICENSE).
