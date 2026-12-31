# opencode-sessions-plugin

OpenCode V2 plugin for **delegating work between sessions** and keeping a persistent
**project/session notebook** (записная книжка): who is doing what, in which project/session,
with activity/status derived from OpenCode itself.

Tools live in the `sessions` namespace:

| Tool | Purpose |
|---|---|
| `sessions_list({dir?, title?, limit?})` | List OpenCode sessions (id, updated, directory, title), newest first |
| `sessions_prompt({sessionID?, title?, pick?, text, steer?})` | Send a prompt into an existing session |
| `sessions_status({sessionID})` | Inspect one session via `ctx.session.get` (activity, agent, model, notebook note) |
| `sessions_notebook({action?, ...})` | Read/refresh/update the project & session notebook |

## Tools

### `sessions_list`

Lists top-level, non-archived sessions sorted by `updated` descending (id ascending breaks ties).
Sessions are read from the OpenCode SQLite DB (`session_v2`) first; if the DB is missing,
unreadable, or has no matches, the plugin falls back to `ctx.session.list`. Filtering and sorting
are done locally.

```jsonc
{ "dir": "Workplace/", "title": "login", "limit": 10 }
```

- `dir` — case-insensitive **directory substring** (a prefix also matches, e.g. `/home/me/Workplace`
  or `proj-a`). `~` is expanded; trailing slashes are ignored; `/` and `\` are treated alike.
- `title` — case-insensitive **title substring**.
- `limit` — default `20`, clamped to `1..100` (`maxLimit` option can lower the cap).

Output is readable lines; numbering matches `pick` indexes for `sessions_prompt`:

```
2 session(s) matched, showing 2 (limit 20; source: db; db: /home/u/.local/share/opencode/opencode.db; filter: dir contains "Workplace/")
1. ses_d5660ec47ffeEv933yh9NbkG7X  2026-12-29T00:39:25Z  /home/u/Workplace/Assistant  Telegram Agent  [role: bot; note: triage]
2. ses_d4137fd0fffexlrPBi3rTMP8t5  2026-12-29T00:32:45Z  /home/u/Workplace/Assistant  Review opencode-media-plugin
```

The `[role: ...; note: ...]` suffix comes from the current project's notebook (best-effort;
a missing/corrupt notebook never breaks listing).

### `sessions_prompt`

Sends a prompt into an **existing** session (never creates one) using `ctx.session.prompt`.

```jsonc
{ "title": "Telegram Agent", "text": "Status update?", "steer": true }
{ "sessionID": "ses_d5660ec47ffeEv933yh9NbkG7X", "text": "Continue", "steer": false }
{ "title": "Deploy", "pick": 2, "text": "Ship it" }
{ "sessionID": "ses_d5660ec47ffeEv933yh9NbkG7X", "text": "Continue", "notify": false }  // no completion watcher
```

Target resolution order:

1. **`sessionID`** — exact id; takes precedence over `title`/`pick`. Validated via `ctx.session.get`.
2. **`title` + optional `pick`** — case-insensitive title substring search over the session list:
   - `pick` is a **1-based index** into the title matches sorted newest-updated first — exactly the
     numbering shown by `sessions_list({title})` (and by the ambiguity error). `pick` is only valid
     together with `title`; do not pass a session id in `pick` (use `sessionID`).
   - One match → selected automatically.
   - Multiple matches with a single **unique exact title match** → the exact match wins.
   - Otherwise multiple matches → error listing numbered candidates and asking for `pick` or
     `sessionID` (notebook `[role/note]` hints are included when available).
   - Zero matches → clear "no session found" error.

The resolved session is always validated with `ctx.session.get` before prompting; the inbox payload
is built as:

- `steer: true` (default) → `{ sessionID, text, delivery: "steer" }` — interjects/steers a running
  session, analogous to `opencode run --session`.
- `steer: false` → `{ sessionID, text }` — `delivery` is **omitted**, letting OpenCode apply its
  normal default delivery.

`text` must be non-empty (whitespace-only is rejected). The tool returns as soon as the prompt is
enqueued/accepted; it does not wait for the turn to finish. Check `sessions_status` afterwards.
On success it prints the target id/title/directory, resolution mode, delivery mode, and returned
inbox message id/type/delivery.

**Completion watcher (notify the calling session).** Unless disabled, `sessions_prompt` remembers
the calling tool-context `sessionID` (initiator) and the target `sessionID`, and starts a background
watcher (in-memory + persisted in `<notebookDir>/session-watchers.json`, option `watchersFile`).
The watcher polls `ctx.session.get` every `watchIntervalMs` (default 20 s):
- waits until the target becomes **busy** after the prompt, then waits until it is **idle** again
  (completion is also detected when `idle >= promptedAt` or the idle/outcome changed compared with
  the baseline taken before prompting, so a fast busy→idle transition between polls is not missed);
- an already-idle target that has not started yet does **not** trigger a premature notification;
- after `watchTimeoutMs` (default 2 hours) it sends one timeout notice
  (`Не дождался завершения делегированной сессии …`);
- on completion sends one prompt into the initiator session (via `ctx.session.prompt`):
  `[sessions] Делегированная сессия «<title>» (<id>) завершила работу: outcome=<succeeded|...>. Проверь результат (sessions_status) и реши, что сообщить в чат.`
  (title is taken from the latest `sessionInfo`); the record is removed after notification, so the
  same idle is never reported twice;
- one watcher per target: a repeated `sessions_prompt` to the same target resets/replaces the
  watcher; self-delegation (initiator === target) is never watched;
- watchers are persisted atomically and resumed on plugin startup (`session-watchers.json` next to
  `agent-sessions.json`; `watchersFile` overrides). On dispose only the timer stops; records stay
  persisted for the next instance.

Disable per call with `notify: false`, or globally with plugin option `notifyOnComplete: false`.
The tool output adds `watch: scheduled` when a watcher was started.

**Delegated-session registry.** After `ctx.session.prompt` succeeds, the resolved target `sessionID`
(including when the target was found by `title`/`pick`) is recorded in
`<project>/<notebookDir>/agent-sessions.json` (override with `agentSessionsFile`). The file is written
atomically (temp file + rename) and has the shape:

```json
{
  "version": 1,
  "updatedAt": 1767000000000,
  "sessions": {
    "ses_target": { "updatedAt": 1767000000000, "title": "Task", "directory": "/p/proj", "count": 1 }
  }
}
```

Entries are pruned on every write: records older than `agentSessionsTtlMs` (default 7 days;
`0` disables TTL) are removed and at most `agentSessionsMax` (default 500) newest records are kept.
Failed prompts (validation, missing session, rejected `ctx.session.prompt`) do not write anything.
A registry write failure does not fail the already-sent prompt: the tool adds a `warning:` line.
On success the output contains `delegated-registry: <path>`. `opencode-tg-agent` reads the same
file (option `delegatedSessionsFile`, default `<project>/.tg-agent/agent-sessions.json` when
`notebookDir` is `.tg-agent`) to allow permission/form cards for delegated sessions.

### `sessions_status`

Calls `ctx.session.get({sessionID})` and prints id, title, directory, created/updated, derived
activity (`busy since ...`, `idle since ... (outcome)`, `archived ...`), parent, agent, model,
outcome, cost, and notebook role/note if present.

Activity derivation uses OpenCode's semantics: `time.busy` is the start of the most recent
execution and `time.idle` is the end of the most recent completed execution, so a session is busy
when `busy > idle` (or `idle` is absent), otherwise idle.

## Notebook (записная книжка)

A persistent registry of projects and sessions inside the current OpenCode project:

- `<project>/.tools/sessions-notebook.json` — source of truth (manual notes + latest refreshed data)
- `<project>/.tools/sessions-notebook.md` — generated Markdown for humans/agents

`notebookDir` can change `.tools` to any relative/absolute directory (option `notebookDir`).

### Actions

| Action | What it does |
|---|---|
| `show` (default) | Read-only: load the notebook file and render Markdown. Reports if it was not created yet |
| `refresh` | Scan project roots + fetch live sessions (DB/API), merge preserving manual descriptions/roles/notes, update titles/activity, write JSON + MD |
| `set_session` | Set `role` and/or `note` for a session (`sessionID`, or `title` + optional `pick`). Empty string clears the field. Also records `noteUpdatedAt` |
| `set_project` | Set `description` for a project (`project` = name, path, or substring; `note` is accepted as an alias for `description`). Empty string clears it |

Examples:

```jsonc
{ "action": "refresh" }
{ "action": "show" }

{ "action": "set_project", "project": "proj-alpha", "description": "Auth service" }

{ "action": "set_session", "sessionID": "ses_d5660ec47ffeEv933yh9NbkG7X", "role": "bot", "note": "Triage and media review" }
{ "action": "set_session", "title": "Deploy backend", "pick": 1, "role": "release owner", "note": "Shipping v2" }
{ "action": "set_session", "title": "Deploy backend", "pick": 1, "role": "" }   // clear role
```

Refresh semantics:

- **Projects**: roots default to `~/Workplace`; each immediate non-hidden subdirectory (skipping
  `node_modules`) is a project. A root that itself contains `.git` or `.opencode` is treated as a
  single project (its children are not scanned). Session directories not matching any known project
  are added automatically as projects.
- **Roots config**: plugin option `projectRoots` (or `roots`) — array or string — else env
  `OPENCODE_SESSIONS_ROOTS` (colon-separated on Linux/macOS, semicolon-separated on Windows; comma is
  also accepted as a separator) — else `~/Workplace`. `~` is expanded; relative roots resolve
  against the project directory.
- **Sessions**: top-level, non-archived sessions from the same source as `sessions_list`
  (DB `session_v2` first, `ctx.session.list` fallback), capped by `maxLimit` (default 100). Titles,
  directories, updated time, and busy/idle/archived/outcome are refreshed; manual `role`, `note`,
  and `noteUpdatedAt` are preserved. Sessions whose notes exist but are absent from the live list
  are preserved too (not deleted).
- **Markdown**: projects are grouped with description, each session shows title, id, activity,
  updated time, directory, role, note, note-updated time. Unassigned/unknown-directory sessions go
  to `## Other sessions`.

`set_session` by `title` resolves against live sessions plus notebook-known sessions using the
same title/pick rules as `sessions_prompt`; with explicit `sessionID` it validates via
`ctx.session.get` when available and keeps the notebook entry if the session is known locally.
`set_project` resolves against the notebook projects plus freshly scanned roots; ambiguous or
unknown projects return an error listing known projects.

Notebook integration: `sessions_list` appends notebook `[role: ...; note: ...]` tags;
`sessions_prompt` ambiguity errors include them; `sessions_status` adds a `notebook:` line.
Those helpers read the notebook best-effort and never fail the main tool.

## Install

Requirements: **Node.js ≥ 22.7** (for `node:sqlite` and `--experimental-transform-types` in
tests), OpenCode V2 (plugin host). The plugin itself has no runtime npm dependencies; `npm install`
only fetches dev dependencies for typecheck/tests and `@opencode/plugin` types.

```sh
cd /absolute/path/to/opencode-sessions-plugin
npm install
npm test
npm run typecheck
```

Add the plugin to your project's `.opencode/opencode.jsonc` (see `examples/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-sessions-plugin",
      "options": {
        "defaultLimit": 20,
        "maxLimit": 100,
        "notebookDir": ".tools",
        "projectRoots": ["~/Workplace"]
        // Delegated sessions registry (default: <notebookDir>/agent-sessions.json):
        // "agentSessionsFile": ".tools/agent-sessions.json",
        // "agentSessionsTtlMs": 604800000,
        // "agentSessionsMax": 500,
        // "sessionsDb": "~/.local/share/opencode/opencode.db"
      }
    }
  ]
}
```

### Plugin options

| Option | Default | Meaning |
|---|---|---|
| `sessionsDb` | env/platform default (below) | Override path to OpenCode SQLite DB; `~` expanded, relative resolves against project directory |
| `defaultLimit` | `20` | Default `sessions_list` limit |
| `maxLimit` | `100` | Upper bound for `limit`; also notebook session fetch limit |
| `apiFetchLimit` | `500` | Max rows fetched via `ctx.session.list` pagination fallback |
| `notebookDir` | `.tools` | Notebook directory inside the project (JSON + generated MD) |
| `agentSessionsFile` | `<notebookDir>/agent-sessions.json` | Delegated-sessions registry marked after successful `sessions_prompt`; `~` expanded, relative resolves against project dir |
| `agentSessionsTtlMs` | `604800000` (7 дней) | TTL записей реестра делегированных сессий; `0` отключает TTL |
| `agentSessionsMax` | `500` | Максимум записей в реестре (старые вытесняются) |
| `notifyOnComplete` | `true` | Слать уведомление в сессию-инициатор после завершения делегированной сессии; `false` отключает watcher глобально |
| `watchIntervalMs` | `20000` | Интервал опроса `ctx.session.get` watcher'ом (мс) |
| `watchTimeoutMs` | `7200000` (2 часа) | Таймаут ожидания завершения; после него одно уведомление «не дождался завершения» |
| `watchersFile` | `<notebookDir>/session-watchers.json` | Файл персистентности активных watcher'ов (рядом с `agent-sessions.json`); переживает рестарт плагина |
| `projectRoots` / `roots` | `["~/Workplace"]` | Project registry roots; `projectRoots` wins over `roots`, both win over env |

### Environment

| Variable | Meaning |
|---|---|
| `OPENCODE_DATA_DIR` | OpenCode data dir → `<dir>/opencode.db` (checked first in DB path resolution) |
| `XDG_DATA_HOME` | → `<dir>/opencode/opencode.db` |
| `LOCALAPPDATA` | Windows → `<dir>/opencode/opencode.db` |
| `OPENCODE_SESSIONS_ROOTS` | Project roots list; overrides default `~/Workplace`, lower priority than plugin options |

## Dependencies

| Dependency | Needed for | Notes |
|---|---|---|
| OpenCode V2 | plugin host | provides `@opencode/plugin` runtime and `ctx.session` API |
| Node.js ≥ 22.7 | plugin runtime/tests | `node:sqlite` is used to read the session DB; if unavailable the plugin falls back to `ctx.session.list` |
| dev: `@opencode/plugin` 2.6.7, `@types/node`, `typescript` | typecheck/tests | pinned to current V2 plugin API |

## How sessions DB / API work

Verified against `@opencode/plugin` 2.6.7 type declarations and the live OpenCode V2 DB schema
(read-only research):

- **Plugin API**: `Plugin.define({ id, setup(ctx) })`; tools are registered via
  `ctx.tool.transform((editor) => { editor.namespace({name, description}); editor.add({...}); })`.
- **`ctx.session.list(input?)`** → `{ data: SessionInfo[], cursor: { previous?, next? } }`;
  accepts `{ limit?, order?: "asc"|"desc", directory?, search?, parentID?, archived?, cursor? }`.
  The plugin filters children/archived locally and guards against repeated/absent cursors.
- **`ctx.session.get({ sessionID })`** → `SessionInfo` with `id`, `title?`, `location.directory`,
  `parentID?`, `agent?`, `model?`, `cost`, `outcome?`, and
  `time: { created, updated, busy?, idle?, viewed?, archived? }` (epoch milliseconds).
- **`ctx.session.prompt({ sessionID, text, delivery?: "steer" | "queue" })`** →
  `SessionInboxUser` (`id`, `sessionID`, `type: "user"`, `payload`, `delivery`, `time`).
  `delivery` is optional; omitting it uses OpenCode's normal default.
- **SQLite DB (`session_v2`)**: top-level sessions are rows with `parent_id IS NULL`; active ones
  have `time_archived IS NULL`. Used columns: `id`, `parent_id`, `title`, `directory`,
  `time_created`, `time_updated`, `time_busy`, `time_idle`, `idle_outcome`, `time_archived`
  (falls back to a minimal column set if newer columns are missing). Opened read-only first;
  no writes are ever made to the OpenCode DB.

DB path resolution (`defaultOpenCodeDbPath`):

1. `OPENCODE_DATA_DIR/opencode.db`
2. `XDG_DATA_HOME/opencode/opencode.db`
3. Windows: `%LOCALAPPDATA%\opencode\opencode.db`
4. macOS: `~/Library/Application Support/opencode/opencode.db`
5. Linux/other: `~/.local/share/opencode/opencode.db`

Plugin option `sessionsDb` overrides all of the above. `sessions_list` returns matches from the DB
first; if the DB has no rows matching the query (missing DB, empty table, or no match) it tries
`ctx.session.list`, and reports the source and diagnostic notes in the header.

## Windows notes

- Paths are built with `node:path`; `C:\...` paths are recognized as absolute, `~` is expanded via
  `os.homedir()`, and directory matching is case-insensitive with `\` and `/` normalized.
- Default DB: `%LOCALAPPDATA%\opencode\opencode.db`; if `LOCALAPPDATA` is missing it falls back to
  `~/.local/share/opencode/opencode.db`. Override with `sessionsDb` or `OPENCODE_DATA_DIR`.
- `OPENCODE_SESSIONS_ROOTS` splits on `;` (or `,`) on Windows; in plugin options pass an array
  (`["C:\\Users\\me\\Workplace"]`) to avoid separator ambiguity.
- `node:sqlite` on Node 22 may print an `ExperimentalWarning`; it is harmless. If unavailable,
  session listing/prompting still works through `ctx.session` API; notebook refresh then registers
  projects from roots and sessions from the API fallback.
- Tests create temporary SQLite DBs under the OS temp directory and clean them up; no real
  OpenCode DB or config is touched.

## Tests

```sh
npm test          # node --experimental-transform-types --test test/sessions_core.test.ts test/sessions_plugin.test.ts
npm run typecheck # tsc --noEmit
```

- `test/sessions_core.test.ts` covers pure logic: DB path resolution, timestamp normalization,
  API/DB session mapping, filters/sorting/limits, title/pick resolution and errors, activity
  derivation, formatting, notebook paths/roots scanning/merge/render/resolveProject, and
  delegated-sessions registry normalize/prune/merge/atomic write, and watcher state machine
  (busy→idle, already-idle grace, timeout, repeat prompt reset, persistence/resume).
- `test/sessions_plugin.test.ts` exercises the real plugin `setup` with a fake `ctx.tool`/`ctx.session`
  and a temporary SQLite `session_v2` fixture: list from DB, API fallback and pagination guard,
  prompt validation/delivery modes, delegated-session registry writing (success only, custom path),
  completion watcher integration (busy→idle notification, notify=false / notifyOnComplete=false),
  status, notebook refresh/set/show, persistence, annotation in list/status/prompt errors, and note
  preservation across refresh. No real OpenCode DB is used.

## License

MIT — see `LICENSE`.
