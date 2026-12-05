# Pi Web - Development Notes

**What belongs here:** commands, environment, safety rules, and traps a reader of the code would get wrong. Feature specs, UX details, and design rationale go to `docs/*.md` or `docs/adr/`; rules already enforced by a test get one line pointing at the test. Keep entries short.

Design docs: `docs/subagents.md`, `docs/settings.md` (MCP, plugins, skills, project overrides, usage), `docs/ui.md` (typography, modals, panels, images), `docs/image-generation.md`, `docs/worktrees.md`, `docs/terminal.md`, `docs/preview.md` (browser tab / local-service proxy), `docs/html-preview.md` (file viewer HTML preview, token-served), `docs/chat-tabs.md`, `docs/i18n.md`, `docs/notes.md` (global notes/snippets with tags in the file panel), `docs/routines.md` (scheduled routines; scheduler on in production builds, off under `next dev` unless `PI_WEB_SCHEDULER=1`), `docs/adr/`.

## Quick Start

```bash
npm run dev   # port 30143 (remote: https://nuc.tailb8ef79.ts.net:10446)
```

- Typecheck: `npm run typecheck`; lint: `npm run lint` (`-- --force` or `PI_WEB_NO_CACHE=1` bypasses `.next/cache/stamps` across `test`/`lint`/`typecheck`/`build`).
- Remote access needs `PI_WEB_ALLOWED_HOSTS=nuc.tailb8ef79.ts.net`, otherwise `proxy.ts` answers `403 Untrusted host` (DNS-rebinding guard). Already exported in `~/.zshenv` and this checkout's git-ignored `.env.development.local`; systemd services set it themselves.
- `next build` coexists with the dev server (`.next/` vs `.next/dev/`).

### Testing policy

- Small, local changes: run only directly relevant tests and `git diff --check`.
- Run the full `npm test` once after a batch of changes, before release, for cross-cutting/high-risk changes, or when asked — not after every edit.
- Keep tests grouped by module or domain instead of creating a new standalone test file per bugfix.
- Do not add local source-text regex tests that pin JSX/variable wording (global repo invariants like `Typography.test.mjs` and `ThemeColors.test.mjs` are the exception). When component or hook logic needs unit coverage, export pure helper functions and import them directly instead of extracting callbacks with `ts.createSourceFile` / `new Function`.

### Stable service protection

- Port 30141 (tailscale :10443) is the stable npm-installed service (`~/.npm-global/.../@calmabacus/pi-web`), running its own packaged `.next`. This checkout is dev only (30143).
- **Never stop/restart 30141, bind anything to it, or run `npm run start` from this checkout without explicit user confirmation.**
- Dev and the service share `~/.pi/agent` (sessions, auth, models.json, skills, plugins). Destructive actions in dev hit the user's real data.
- Upgrading pi: `npm install --save-exact` *every* `@earendil-works/*` package in the lockfile (incl. `pi-codemode`, `pi-mcp`, `pi-telemetry`); the published package ships no lockfile and pi uses `^` ranges internally. Enforced by `lib/pi-packages.test.mjs`.
- Upgrades: verify in dev, publish to npm, update the global package, then output the exact restart command for the user to run.

### Dev server troubleshooting

- Before starting, run `lsof -nP -iTCP:30143 -sTCP:LISTEN` and reuse a healthy process. A second `next dev` for this checkout cannot use another port: both contend for `.next/dev/lock`.
- A browser-only `Module ... factory is not available` overlay is usually a stale HMR graph in that tab. Reload the page first, then compare the server log and a direct HTTP/API request.
- Restart only if it reproduces on a fresh page and server-side checks also fail: stop the exact dev process gracefully, move `.next` into a `mktemp -d` backup, `npm run dev`.
- Never use `next dev --webpack` (fails on `undici` imports such as `node:console`).
- If `app/globals.css` changes are missing in the browser, check `document.styleSheets` for stale Turbopack CSS. Toggle a CSS comment to force a rebuild; if the stale chunk returns, follow the dev restart procedure above.
- After an SDK upgrade, restart the dev server: a server started before `npm install` keeps old modules (MCP config helpers then fail with missing-export errors).
- `next dev` may append a generated `BEGIN:nextjs-agent-rules` block to this file. Do not commit it with unrelated work.

---

## Architecture

```
Browser                Next.js Server              AgentSession (in-process)
  ├─ GET /api/sessions ────▶ reads ~/.pi/agent/sessions/   │
  ├─ GET /api/sessions/[id] reads .jsonl file directly     │
  ├─ POST /api/agent/[id] ─▶ startRpcSession() ───────────▶│ createAgentSession()
  │                        │   session.send(cmd) ─────────▶│ session.prompt()
  ├─ SSE ──────────────────▶ GET /api/agent/[id]/events    │
  │◀── data: {...} ─────────│   session.onEvent() ◀─────────│ session.subscribe()
```

- Session browsing is read-only (`SessionManager` helpers + `lib/session-reader.ts`), no AgentSession created.
- Next 16.4.6+ compresses Route Handler responses in dev and production; return plain JSON and use `Cache-Control: no-transform` for byte-exact bodies (including ranges) and SSE. Next drops handler-set `Content-Length`, `Content-Encoding` and `Transfer-Encoding`; `no-transform` does not restore them.
- Layout: `app/api/**/route.ts` endpoints, `lib/` server logic and shared helpers, `components/`, `hooks/`. Key entry points: `lib/rpc-manager.ts` (wrapper/registry/`startRpcSession`), `hooks/useAgentSession.ts` (messages, streaming, SSE, reconciliation), `components/AppShell.tsx` (layout, URL state, tabs), `lib/path-security.ts` (file access boundary).

---

## Key Design Decisions & Traps

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id in `globalThis.__piSessions` (`globalThis` survives hot reload; a module-level Map does not). Concurrent `startRpcSession()` calls share one start Promise (`globalThis.__piStartLocks`).
- Idle timeout 10 min (`PI_WEB_IDLE_TIMEOUT_MS`). Every open chat tab renews that wrapper's idle countdown every 30 s (never starts a runtime or moves Stop's forced deadline); there is no separate browser-lease TTL. Visible-pane SSE subscribes with `onEvent(listener, keepAlive=true)` and keeps the runtime alive (also needed for extension UI dialogs); unviewed idle runtimes are disposed and recreated from `session_start` replay.
- An extension may ask a dialog in `session_start` (the browser needs the id to show it): `startRpcSession()`, `get_state` and `get_commands` return at a blocking dialog without marking startup ready; every other command except reads, aborts and dialog answers (`COMMANDS_BEFORE_READY`) still waits for binding + model recovery. A tool rebuild meanwhile carries the startup intent, not the stand-in model; answering refreshes full-ready state (`lib/rpc-manager-deferred-model.integration.test.mjs`).
- Stop always aborts work; observer lifetime must not block abort.
- SDK session events walk a mutable listener array: defer an in-handler unsubscribe to a microtask or the next listener misses the event (`lib/subagent-completion.integration.test.mjs`).
- `lib/retry-stream-drops.ts` wraps pi's private `AgentSession._isRetryableError` to also retry relay HTTP/2 stream drops; `lib/retry-stream-drops.test.mjs` fails if the SDK renames it.

### Fork and in-session branches
`send("fork")` is the idle replacement path and shuts the source wrapper down immediately after copying; never admit it during a run. The running message Fork uses `fork_branch` with `before: true`, an independent disk copy with the same cutoff.

- **Fork** (user message Fork button copies *before* that message; `⋯` Fork session sends `fork_branch` and copies *through* the viewed leaf, keeping the source runtime alive). All fork paths pass `name` from `getForkSessionName()`: a new `.jsonl` file, listed as its own top-level sidebar row; the `parentSession` header field records the source. `parentSession` is display metadata only, so rewriting the whole file (cascade-reparenting on delete) is safe.
- **In-session branch** (Continue / BranchNavigator): `navigate_tree` within the same file; siblings share `parentId`; switching loads `/api/sessions/[id]/context?leafId=`.
- **Side chat** (`lib/side-chat.ts`): use `fork_branch` with `side: true`. Preserve `piWebSide.parentSessionId` across nested chats and copies: it controls family grouping and deletion. Keep the `pi-web:side` history boundary. To reuse the parent’s prompt cache, keep its `agent.sessionId`, tools, model and thinking; `sideChatToolGuard` enforces read-only calls and drops section-only system patches.
- **Context files are frozen per session** (`lib/frozen-project-context.ts`): a session keeps the `project_context` it started with; an `AGENTS.md` edit reaches new sessions only. pi itself would append a section patch on every new runtime (fork, idle reload, restart) and drop a warm cache. Forks copy the frozen version.

### ToolCall field normalization
Pi stores `{type:"toolCall", id, name, arguments}`; our `ToolCallContent` is `{toolCallId, toolName, input}`. `normalizeToolCalls()` (`lib/normalize.ts`) runs on file load and on streaming events.

### Tool presets
`toolNames[]` is passed at creation (`POST /api/agent/new`) and persisted as versioned `pi-web:tool-selection` custom entries. No entry = follows `defaultTools` (new default-preset sessions and legacy ones alike); empty array = Chat only, which loads no extensions/skills/prompts/themes and replaces Pi's base prompt with the context files. Crossing the Chat-only boundary rebuilds the wrapper. The browser-stored last preset only initializes fresh composers; existing sessions use live `get_tools`. See `docs/adr/0002-chat-only-tool-selection.md`.
Active tool order is part of the cached prompt prefix. `withExtensionTools()` preserves the order carried from pi or a branch and appends newly selected built-ins; do not regroup them.

### Models
- `defaultModel` comes from `~/.pi/agent/settings.json`. Explicit model/thinking choices are applied atomically at AgentSession construction and then persisted by `lib/startup-preferences.ts` (no `set_model` replay); implicit `enabledModels` fallbacks are not persisted. In-session `set_model` persists the model (`persist: true`); an explicit effort persists only as that model's level, never the global default. The composer shows the concrete effective thinking level, never `auto`.
- `enabledModels` uses pi's `--models` syntax (globs, fuzzy match, `:thinkingLevel` suffix). Never compare as literal strings: `lib/model-scope.ts` delegates to the SDK's `resolveModelScopeWithDiagnostics()`.
- The scope narrows lists, not choices: an explicit model may lie outside it (pi's `--model` with `--models`), so `selectInitialModelScope()` resolves requests against `scope.available`. While a scope is active `/api/models` adds `allModelList` (metadata for a current model outside it; the picker has no All view); names and thinking levels cover every available model.
- Per-model effort memory is pi's `modelThinkingLevels`, written on explicit `set_thinking_level` / `set_model` with `thinkingLevel` (`applyExplicitThinkingLevel`), never on a clamp, and only through `rememberModelThinkingLevel()` (pi's setter alone overwrites other runtimes' entries; `lib/pi-sdk-compatibility.test.mjs`).
- `defaultTools` may be a `+name`/`-name` delta: read via `SettingsManager.getDefaultTools()` or `resolveDefaultTools()` (`lib/powershell-settings.ts`), never as a plain list.

### Built-in extensions (MCP, codemode, tool search)
- SDK sessions get no built-in extensions, so `startRpcSession()` adds `mcp`, `codemode`, `tool-search` as `{ builtin: true, replaceable: true }` plus llama.cpp's provider-only built-in (no TUI command; also in model-list/config services). CLI semantics: `-builtin:<name>` disables; an installed extension registering `/mcp` replaces MCP. Chat only loads none; a sub-agent only per profile (`mcp_servers`, or `codemode`/`tool_search` in `tools`; `lib/subagent-builtin-extensions.ts`).
- Antigravity is opt-in. Load it by file path, not import: Next bundling breaks its `import.meta.url` helper lookup. An installed `pi-agy-acp` takes precedence; subagents using an Antigravity model load the provider regardless of profile. Its native tools are not constrained by Pi read-only guards or worktree isolation; do not block the provider there. See `lib/agy.ts` and `extensions/agy/AGENTS.md` for loading and checks.
- MCP `codemode`/`deferred` tools stay callable regardless of the active set, so `lib/read-only-tool-guard.ts` blocks every MCP call under the read-only preset. Never trust `readOnlyHint`.
- Viewing a session must not start MCP servers. Defer MCP startup until the first prompt or `/mcp` (`lib/mcp-builtin.test.mjs`).
- Settings › MCP grafts pi's MCP and never re-hosts it (`docs/adr/0004-mcp-management.md`). `/api/mcp` views never carry env/header/secret values (`lib/mcp-view.ts`). pi's MCP config/CLI/OAuth helpers are not exported by the SDK; they load by file path with `webpackIgnore`/`turbopackIgnore`, listed in `lib/pi-sdk-compatibility.test.mjs`. Details: `docs/settings.md`.
- Register routine tools as `model-only`, not `deferred`. Their switch controls tool availability, not scheduling. Never activate `tool_search` for a Pi Web feature: it also exposes MCP tools that the pi CLI keeps behind codemode. For tool behavior see `docs/routines.md`.

### Extension UI
- No persistent TUI widgets: `setWidget` is a compatibility no-op (string arrays emitted and ignored, factories never invoked).
- Supported: `select`/`confirm`/`input`/`editor`/`custom()`, notify/status/title/editor-text, pending dialog replay. `ctx.ui.theme` is `WebExtensionTheme`; `custom()` gets `PlainTextTheme`; `getToolsExpanded()` is always false.
- Idle `/api/sessions/[id]/state` is `{ running: false }` with no `state` object.

### Running state and reconciliation
- Per-session SSE is primary. After `prompt_done`, unviewed runs keep a 30 s grace window; `agent_start` cancels the close timer; `agent_settled` finishes extension-injected runs. **Never close on the first `agent_end`**: retries, compaction, and queued messages continue the same logical prompt.
- While running, `useAgentSession` polls `GET /api/agent/[id]` and reconciles on `visibilitychange`/`online` to recover missed terminal events. Prompt runs carry a monotonic run id; ignore late events from old runs.
- Accept both `compaction_start/end` and legacy `auto_compaction_start/end`.
- The sidebar polls `/api/agent/running` every 2.5 s while visible and every 30 s while hidden (the favicon badge needs it).
- The favicon (and installed app badge) mirrors the sidebar markers, unseen errors included (`lib/favicon-badge.ts`); on-screen completions while hidden also remain counted until the page is seen again.

### Paths, worktrees, file access
- Linked worktrees resolve to the main repo `projectRoot` (`lib/worktree.ts`) so the sidebar groups them; sessions in removed worktrees fold back into the main project. See `docs/worktrees.md`.
- git prints POSIX paths even on Windows: pass every git path through `toNativePath()` (`lib/paths.ts`) and compare with `samePath()`, never `===`. Branch names are not paths. Browser code cannot apply Node path rules, so `/api/worktrees` returns `currentWorktreePath`.
- `/api/files` is not a general filesystem browser: allowed roots are session cwds, their project roots, and `allowFileRoot()` additions. `isPathWithinRoots()` (`lib/path-security.ts`) is the single security boundary; keep one implementation.
- One browser upload client: `lib/file-upload-client.ts`, used by the explorer and by chat drops and the attach button. Those two route non-images through `ChatWindow`'s drop path (`conflict=skip`, `@` mentions into the cwd root); folder uploads send relative paths, and chat mentions each uploaded folder once.
- Explorer deletes (folders recursively) are confirmed in the row menu. File mutations (`lib/file-manage.ts`) act on links themselves and refuse allowed roots or folders holding one, any `.git` segment (any case), a folder that is or directly holds a checkout, and a folder holding a linked worktree of its repo. Folder deletes need `?recursive=1` (sent only after a folder confirm).
- Cross-site `/api/*` requests stay blocked except user-activated top-level GET navigation (`navigate`, `document`, `Sec-Fetch-User: ?1`) to session export or `/api/files/...pdf?type=read`. Android Chrome's opaque PDF placeholder opens that URL cross-site. Host validation and the file-access boundary still apply; PDF reads must remain `application/pdf` with `nosniff`. Never extend this exception to HTML/SVG, other file operations or iframe/embed requests.
- HTML Preview loads from `/api/html-preview/<token>/...`, which bypasses the cross-site and password checks by design: the token is the authority. Never add CORS headers beyond fonts or drop the `sandbox` CSP there (`docs/html-preview.md`).
- `.csv`/`.tsv` open as a table in the viewer's Preview (`lib/delimited-table.ts`, `components/DelimitedTable.tsx`). A truncated prefix is shown with its cut last record left out (`complete: false`), so keep that flag when touching the parser.

### Settings pages (plugins, skills, project overrides)
Full notes: `docs/settings.md`. Traps:
- Project overrides (`lib/project-resource-overrides.ts`) always write per-item patterns, never `!**` (the pi TUI reads only per-item entries). Package resources become `{ source, autoload: false, <type>: [...] }` deltas; without `autoload: false` the entry replaces the package.
- pi reads only `<cwd>/.pi/settings.json`, so `lib/project-override-sync.ts` replays overrides into every worktree checkout (not a file copy: local sources are relative).
- Skill `disable-model-invocation` edits only that frontmatter key (keep user formatting). Package skills are refused with 409.
- Writes into project `.pi/` (overrides, `mcp.json`, `.pi/agents`) are project-trust gated.
- `SettingsManager.create()` defaults to `projectTrusted: true`, and the resource loader resolves (installs) project packages even with every `no*` flag set: pass the real trust status whenever no trust callback is given.
- A project `autoload: false` entry without a global base is a project package to pi (installed). Only drop such entries right after removing the global package (`dropRemovedPackageDeltas()`).

### Built-in subagents
Full notes: `docs/subagents.md`, `docs/adr/0003-built-in-subagent-toggle.md`. Traps:
- `builtInEnabled` in `~/.pi/agent/agents/settings.json` defaults to true; malformed settings fail closed. A per-project override wins over the global default. The factory is always present but registers no tools while disabled; users must reload the session after a change, and `Agent` dispatch re-checks the setting.
- `Agent`, `get_subagent_result`, `steer_subagent`, `abort_subagent` are reserved; `generate_image` is reserved for Pi Web.
- Agent profile files may be shared with other runtimes: saves must round-trip frontmatter keys this app does not manage. Imports byte-copy files, never through the form.

### Auth
- Provider listing is capability-driven (`lib/provider-listing.ts`), never by provider id: dual-auth providers must appear exactly once (#309).
- auth.json holds one credential per provider and `logout()` deletes whichever it is; delete routes use `removeStoredCredentialIfType()` under pi's auth file lock. Refresh *both* provider lists after any auth change.
- Status endpoints never return raw keys. The model test route is `app/api/models-config/test/route.ts`.
- The published `.next/prerender-manifest.json` carries a public `previewModeId`; a matching `x-prerender-revalidate` header skips `proxy.ts` entirely. `bin/pi-web.js` rotates those secrets before every `next start` spawn and refuses to start otherwise: never launch a production build with bare `next start`.

### Sidebar state
Sidebar metadata belongs in `~/.pi/agent/pi-web/sidebar-state.json` (`lib/sidebar-state.ts`, locked and atomic), never in session files. Archive by family root only while the root has no newer message activity and no family member is running. Write project reorders as relative moves, not whole lists.

### UI rules (details: `docs/ui.md`)
- Modals go through `components/ModalDialog.tsx`; confirms through `useConfirm()`. `window.confirm`/`alert` are banned (tested).
- Follow the typography roles and scale in `docs/ui.md` (`components/Typography.test.mjs`). Bump the font URL’s `?v=` when replacing a bundled font.
- Images: never render a raw `<img>` in a message; use the image components. Image order is the order sent to the model (`attachment:N`).
- Corners use `--ui-radius-sm` (4px, chips/small buttons/inline code), `--ui-radius-md` (6px, controls/rows/menus/code blocks/images), `--ui-radius-lg` (10px, settings cards, menus/popovers; menu rows inside take `md`, concentric with the 4px padding), `--ui-radius-xl` (14px, dialogs). Pills `999px`, dots `50%`.
- Use `--ui-row-height` for list rows and single-line controls, including on phones. Grow touch targets without overlapping neighbours; do not enlarge the visible row or input font. Session sidebar rows use `SESSION_LIST_ITEM_HEIGHT` instead.

---

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`entryIds[]` in `SessionContext` parallels `messages[]`, mapping each displayed message to its `.jsonl` entry id (used for fork and `navigate_tree`).
