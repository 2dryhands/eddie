# Eddie

![License](https://img.shields.io/badge/license-MIT-green) ![Node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen) ![npm package](https://img.shields.io/badge/run%20with-npx-blue)

![Eddie review canvas](docs/screenshot.png)

## Русский

**Что это.** Eddie — локальный браузерный канвас для ревью планов и
отчётов: агент открывает `.md`/`.html`-файл, человек комментирует, редактирует
текст прямо в браузере и жмёт «Отправить» (продолжить работу) или
«Закоммитить» (принято), а агент получает весь фидбек одним JSON-ответом на
блокирующий CLI-вызов. Работает без
внешних зависимостей — только Node.js и локальный HTTP-сервер на
`127.0.0.1`. Родился как отделившаяся и доработанная версия инструмента
`plan-canvas`.

### Быстрый старт

В Claude Code (2.1.275+) — одна строка, и агент сам знает, когда звать Eddie:

```
/plugin install eddie --marketplace 2dryhands/eddie
```

Без Claude Code:

```bash
# Запустить без установки (Node.js ≥ 18)
npx github:2dryhands/eddie open plan.md

# Или поставить глобально и звать короткой командой
npm install -g github:2dryhands/eddie
eddie open plan.md
```

`open` возвращается сразу же и открывает файл в браузере. Дальше агент
вызывает `eddie await <file>` и блокируется, пока человек не отреагирует.

### Цикл ревью

```mermaid
flowchart TD
  A["Агент: eddie open file"] --> B["Человек: ревью в браузере"]
  B -->|"annotate / edit / chat"| C["Агент: eddie await (блокируется)"]
  C --> D["JSON-фидбек: items + tasks"]
  D --> E["Агент: правит файл, --resolve каждый item"]
  E -->|"eddie await --reply ... --resolve ..."| B
  B -->|"Закоммитить (verdict: approve)"| F["Агент: eddie end"]
```

### Ревью плана из plan mode

С плагином ничего вызывать не нужно: агент в plan mode Claude Code дописал план — план сам открывается в канвасе вместо окна «одобрить?» в терминале. «Закоммитить» — агент выходит из plan mode и строит, пометки с «Отправить» — агент правит план и показывает его снова в той же вкладке. Закрыли канвас — вопрос вернётся в терминал. Выключить: `EDDIE_PLAN_REVIEW=off`.

### Протокол — коротко

`await` возвращает JSON с элементами четырёх видов: `chat` (сообщение),
`annotation` (комментарий, привязанный к элементу), `edit` (точная замена
текста `before → after`, применяется как есть) и `verdict`
(`approve` / `request-changes`). Пример ответа:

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

Каждый пункт (кроме `verdict`) — это задача, которую агент обязан закрыть
вызовом `eddie await <file> --resolve "fb-1:done:заменил Q3 на Q4"` с
честным статусом (`done` / `answered` / `declined`).

### Много открытых канвасов

Браузер делит ~6 соединений на origin между **всеми** вкладками, а живое
обновление канваса — это соединение. Поэтому Eddie их экономит: скрытая
вкладка отдаёт соединение и забирает обратно при возврате (догоняя всё, что
пропустила), а живых потоков одновременно не больше `EDDIE_MAX_STREAMS`
(по умолчанию 4). Если канвасов открыто больше, тот, на который ты смотрел
дольше всех, ставит живое обновление на паузу и честно пишет об этом в шапке —
нажми на плашку, чтобы вернуть. Остальное в нём работает и на паузе:
документ виден, пометки уходят агенту.

Смысл простой: новый канвас открывается всегда, сколько бы вкладок ни висело.
Посмотреть текущий расклад — `curl 127.0.0.1:4519/health`
(`streams` из `streamBudget`).

### Безопасность

Сервер слушает только `127.0.0.1` и отклоняет запросы с чужим `Host`/`Origin`
(защита от DNS rebinding). Отвечать через туннель с телефона можно только с
адресов, которые ты сам вписал: `EDDIE_TRUSTED_HOSTS` или файл
`~/.eddie/trusted-hosts` (по адресу на строку, по умолчанию пусто). Просматриваемый артефакт рендерится в
sandboxed-iframe без `allow-same-origin` — скрипты внутри артефакта не
могут дотянуться до чрома канваса. Внешних зависимостей у пакета нет; Mermaid
подключается опционально с CDN (пиновая версия) и деградирует до показа
исходного текста диаграммы, если сеть недоступна — обзор никогда не
блокируется отсутствием интернета.

### Атрибуция и лицензия

Eddie извлечён и доработан из инструмента `plan-canvas` в
[everything-claude-code](https://github.com/affaan-m/everything-claude-code)
авторства Affaan Mustafa (MIT), который, в свою очередь, вдохновлён
[lavish-axi](https://github.com/kunchenguid/lavish-axi). Лицензия — MIT, см.
[LICENSE](LICENSE).

---

## English

**What it is.** Eddie is a local browser canvas for reviewing plans and
reports: an agent opens a `.md`/`.html` file, a human annotates it, edits
text directly in the browser, and hits Send (keep the loop going) or Ship it
(accepted), while the agent gets the entire round of feedback as one JSON
response from a single blocking CLI call. It has no external dependencies —
just Node.js and a local HTTP server on `127.0.0.1`. It started as a
spun-off, evolved version of the `plan-canvas` tool.

### Quick start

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

`open` returns immediately and opens the file in the browser. The agent then
calls `eddie await <file>` and blocks until the human responds.

### Review loop

```mermaid
flowchart TD
  A["Agent: eddie open file"] --> B["Human reviews in browser"]
  B -->|"annotate / edit / chat"| C["Agent: eddie await (blocks)"]
  C --> D["JSON feedback: items + tasks"]
  D --> E["Agent edits the file, --resolve each item"]
  E -->|"eddie await --reply ... --resolve ..."| B
  B -->|"Ship it (verdict: approve)"| F["Agent: eddie end"]
```

### Plan mode review

With the plugin installed there is nothing to call: when the agent in Claude Code plan mode finishes a plan, it opens in the canvas instead of the terminal "approve?" prompt. **Ship it** lets the agent leave plan mode and build; notes sent with **Send** go back to the agent, which revises the plan and shows it again in the same tab. Close the canvas and the question falls back to the terminal. Turn it off with `EDDIE_PLAN_REVIEW=off`.

### Protocol, briefly

`await` returns JSON with items of four kinds: `chat` (a message),
`annotation` (a comment anchored to an element), `edit` (an exact text
replacement, `before → after`, applied as-is), and `verdict`
(`approve` / `request-changes`). Example response:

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
`images`: absolute paths to the files, for the agent to read. A page can
send any other file the same way: `files` (data URLs, bare or
`{ name, data }`, up to 10 MB each) arrive as absolute paths in `files`.

Every item except `verdict` is a task the agent must close with
`eddie await <file> --resolve "fb-1:done:replaced Q3 with Q4"`, using an
honest status (`done` / `answered` / `declined`).

### Many canvases open at once

A browser shares ~6 connections per origin across **all** of its tabs, and a
canvas's live feed is one of them. So Eddie rations them: a hidden canvas hands
its connection back and reclaims it on return (catching up on whatever it
missed), and at most `EDDIE_MAX_STREAMS` canvases (default 4) hold a live feed
at a time. Open more than that and the one you looked at longest ago pauses its
live updates and says so in its header — click the chip to take it back.
Everything else keeps working while paused: the document renders, annotations
still reach the agent.

The guarantee is simple: a new canvas always opens, however many tabs are
already there. To see the current picture: `curl 127.0.0.1:4519/health`
(`streams` of `streamBudget`).

### Security

The server listens on `127.0.0.1` only and rejects requests with a
mismatched `Host`/`Origin` header (DNS-rebinding guard). To answer through a
tunnel from a phone, list the tunnel hostname in `EDDIE_TRUSTED_HOSTS` or
`~/.eddie/trusted-hosts` (one per line, empty by default). The artifact under
review renders in a sandboxed iframe without `allow-same-origin` — scripts
inside the artifact cannot reach into the canvas chrome. The package has no
external dependencies; Mermaid loads optionally from a pinned CDN version
and degrades to showing the diagram's source text if the network is
unavailable — review is never blocked by a missing internet connection.

### Attribution and license

Eddie was extracted and evolved from the `plan-canvas` tool in
[everything-claude-code](https://github.com/affaan-m/everything-claude-code)
by Affaan Mustafa (MIT), itself inspired by
[lavish-axi](https://github.com/kunchenguid/lavish-axi). License: MIT, see
[LICENSE](LICENSE).
