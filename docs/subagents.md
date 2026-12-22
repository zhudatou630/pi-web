# Built-in sub-agents

## Activation and profile files

See [ADR 0003](adr/0003-built-in-subagent-toggle.md) for feature-switch precedence, persistence and legacy extension conflicts. Start and resume both check the effective switch against the parent's cwd. The factory also registers no tools when no profile is enabled. Concurrent child prompts are queued per parent (`maxConcurrent`, default 10).

- Profile precedence: project `<cwd>/.pi/agents/*.md` → workspace `<cwd>/.agents/agents/*.md` → `~/.pi/agent/agents/*.md` → built-in. The highest definition wins whole; a disabled definition does not fall back. The management lists show both local layers, but runtime skips them until the project is trusted.
- The editor rewrites exactly these frontmatter keys: `description`, `display_name`, `tools`, `load_skills`, `load_extensions`, `mcp_servers`, `enabled`, `inherit_context`, `run_in_background`, `model`, `thinking`, `max_turns`. It preserves other keys (`name`, `allowed_subagents`, `exclude_extensions`, `disallowed_tools`, `prompt_mode`, `isolation`, …) and `ext:` selectors in `tools`. Invalid frontmatter is not overwritten.
- `skills` and `extensions` are seeded on first save and kept in sync while boolean; a hand-authored list such as `extensions: pi-advisor-flow` is never rewritten. If `load_skills` or `load_extensions` is absent, its corresponding alias supplies the flag. Existing profiles that grant `powershell` show that checkbox; new profiles keep the Bash-based defaults.

## Agents and Project settings

Both pages mount `components/AgentEditor.tsx` and edit the same files. `onChanged` refreshes the other settings pages by version without replacing the active editor. Both lists show one row per name.

**Agents page.** Editing a built-in writes a global copy (tagged “modified”); Restore default deletes it. Opening the form alone does not write a copy. The row switch (`setSubagentProfileEnabled`) edits the effective file, including those tagged “project file”. Turning off an untouched built-in writes only an `enabled: false` stub, which keeps following built-in updates; re-enabling deletes the stub. A project stub does not lock the Agents form: it edits the definition below the stub (`editOwner`), with no scope selector until the stub is lifted.

**Project page.** Its switch means “available in this project” (`PATCH projectEnabled` → `setSubagentProjectAvailability`). The four states describe the project layer (the inherited definition can come from the workspace layer):

| State | File and behavior |
|---|---|
| Inherited | No project file. Turning off an enabled inherited agent writes a project disable stub. To enable an inherited agent that is already off, create a project definition. |
| Disabled here | A project stub hides the inherited definition. Enabling removes the stub. |
| Customized here | A complete project definition with an inherited counterpart. The switch edits this file in place, even when it matches the inherited availability. |
| Project-only | A project definition with no counterpart. The switch edits this file in place. |

Only stubs and customized copies count as differences and offer 「改用全局版本」 (also at the top of a customized agent's detail). Restoring removes the stub or copy; 「全部恢复为全局设置」 confirms if it will delete customized definitions and leaves project-only agents intact. Deletion looks up the file by parsed name, not just `${name}.md`. The Project editor only offers deletion for project files.

**Writing project definitions.** Author a Markdown file in `.pi/agents`, or use New, 「创建副本」, or 「导入」 on either settings page. In Agents, the destination defaults to global: select the project in the creation (including duplication) or import form. To customize an inherited agent under the same name, either select the project as the save location while editing in Agents, or open its read-only detail in Project and choose 「为本项目定制」. Project always saves into `.pi/agents`; customization writes nothing until Save. When customizing under the same name, the first save seeds unmodeled frontmatter from the inherited definition (`frontmatterSeedPath`); the copy then stands on its own.

- Import byte-copies from other checkouts known from session history (`cwd`/`projectRoot`) that hold `.md` files in `.pi/agents/`. The route accepts only `listImportSources` directories, not arbitrary paths; it does not add file allow-list entries. Preview returns `existsIn` for both destinations; existing file names **or** logical names are skipped, never overwritten.
- Project agent files are per checkout, not synced like resource overrides. Tracked profiles come with the branch; import from the main checkout to copy untracked profiles into a worktree.
- All writes into `.pi/agents` or `.agents/agents` are gated by `assertProjectScopeTrusted`: non-global PUT/DELETE, effective local-file PATCH, project availability and project import. Both directories count in trust scans; an agents-only project without a saved decision still prompts for trust.

## Tools and resources

`Agent`, `get_subagent_result`, `steer_subagent` and `abort_subagent` are active `model-only` tools, not callable by `ctx.executeTool()` or codemode. Nested tool-call IDs are not transcript entries and cannot anchor a child. Built-in children cannot delegate further.

### Extension tool selection

- `ext:` selectors in `tools` narrow the tools admitted at spawn. Use a file (with or without extension), parent directory or npm package (scoped or unscoped; version pins are stripped). Extension names are case-insensitive; tool names are exact. `ext:name`, `ext:name/` and `ext:name/*` select a whole unit; only `ext:*` is a global wildcard. Longest match wins; ambiguous sources are refused. Files of one package share a unit; top-level `local`/`auto` sources do not. `disallowed_tools` uses the same resolution: a deny alias covers equivalent grants, including all-extension grants.
- With extensions enabled or MCP servers selected, and no selector or deny rule, `subagentToolOptions()` uses `noTools: "builtin"` and `+name` entries for the profile's built-ins. It excludes other built-ins and all five reserved names (the four controls above and `generate_image`), so extensions cannot activate omitted built-ins. No `tools` allowlist here: the SDK fixes it at creation, which would block extension tools registered at `session_start` or later.
- Selectors and deny rules keep a spawn-time name allowlist; even late tools from a selected extension are excluded because the SDK admits by name. Snapshots without `allExtensionTools` keep their allowlist. `lib/subagent.integration.test.mjs` covers spawn, reload and reopen.

### MCP

- `mcp_servers` is a comma list; absent means none, `*` means every enabled server. `all` and `none` are ordinary names. Naming servers or listing `codemode`/`tool_search` in `tools` loads pi's MCP, codemode and tool-search factories (`lib/subagent-builtin-extensions.ts`), honoring `-builtin:<name>`. Without `load_extensions`, the enabled factories are selected as `-e builtin:<name>` paths.
- Selection only narrows the parent's config (also in a temporary worktree): disabled servers stay off and `exposure`, `toolExposure` and `autoEnableCodemode` determine activation as in the main session. With `load_extensions`, servers registered via `pi.registerMcpServer` by other extensions are not filtered.
- Each child starts its own server processes (e.g. no access to the parent's browser server tabs). MCP is an explicit grant: there is no child read-only guard, so naming servers in an otherwise read-only profile can still give write-capable tools. Stock profiles name none.
- The snapshot uses `mcpServers` and keeps `codemode`/`tool_search` in `builtinTools`, not `tools`. Older Pi Web versions validate `tools` strictly and would otherwise reopen the child without its resource restrictions.

### Model providers and isolation

- A non-Chat-only child loads the extension that supplies its model and all tools that it registers, subject to the profile's deny rules. Other extensions still require `load_extensions`. Pi Web's built-in Antigravity provider is not a pi resource, so it is added even with that flag. `recordProviderExtensions` reads queued registrations during load because pi has no provider-to-extension map. A read-only profile relies on the provider's own guidance (Antigravity's is advisory).
- `providerExtensions` and `providerExtensionTools` are stored separately from `loadExtensions`/`tools`. `extensionRef()` stores built-in Antigravity as `pi-web:agy` so dev and installed runtimes can share the snapshot; others use paths. Reopen can only load a still-installed, enabled extension (or Antigravity while enabled), and only admits its stored tools if loaded.
- Settings, overrides, skills, extensions and trust resolve from the parent's directory, recorded as the child's header cwd. `isolation: worktree` changes only the tools' cwd to a temporary checkout. `createAgentSessionServices` resolves resources at the config cwd first, then passes `{ ...services, cwd }`; the checkout has neither untracked `.pi/settings.json` nor a trust decision of its own.
- On spawn and cold reopen, default Bash and PowerShell commands use the [sanitized project environment](adr/0001-isolate-project-command-environments.md), retaining SDK session/model variables. Extension-owned shells keep priority and remain user-controlled.
- Cleanup commits changes and preserves commits on a branch before removing the checkout; with no changes or commits it removes the checkout without a branch. If the checkout is already missing, the change state is unknown: check repository branches, not “no changes”. If cleanup fails, the kept checkout path and a short, safe reason are reported, not raw git advice. The parent decides whether to inspect or merge.
- Foreground output, background notifications and `get_subagent_result` put the recorded cleanup outcome before the child text so truncation does not hide it. This survives restarts; old runs without a saved outcome do not get an inferred note.

## Starting and resuming runs

- `Agent` may override a profile's default `model` and `thinking`; thinking otherwise falls back to the parent's level. Model calls can pick only within `enabledModels` (all authenticated models if unscoped); user-configured profile models resolve against all configured models. `before_agent_start` publishes up to 40 choices in `subagent_models` only while `Agent` is active. `parseSubagentModel` tries exact `provider/id` then a unique bare ID (which may contain `/`), with pi's `:level` suffix. Errors list choices before any child is created; no silent fallback.
- `max_turns` and `inherit_context` come only from frontmatter. Calls that send these old keys still validate but ignore them on start/resume; old transcripts still render and resume. The agent-type list says `Parent context: none|chat text` so the model knows what to paste into `prompt`. Inherited chat text (`buildParentContextText()`) keeps the newest whole messages within 50 KB, and the end of a newest message larger than that, cut on a code point. Append mode adds it to `appendSystemPrompt`; an exact prompt (Chat only, `prompt_mode: replace`) stays the profile body, so the text follows the task in the first user message.
- `input_files` is exposed in the `Agent` schema only when at least one enabled profile lacks file-reading tools (`read`, `bash`, `powershell`), and its description names those profiles. For profiles without file-reading tools (or under `isolation: "worktree"`, where the child checks out `HEAD` in a separate directory), `input_files` are inlined in the first message and `subagentInputByteLimit` caps their total at about a quarter of the model's context window (bytes ≈ window tokens), at most 512 KiB (also the cap when the window is unknown). Otherwise, if `input_files` is passed to a profile that has file-reading tools, the runtime validates the cwd-relative paths without reading file contents and appends a short path reference list instead of inlining text.
- A new child with `load_skills` and `read` or `bash` receives a hidden skill catalog (`subagentSkillCatalogMessage()`, `display: false`, `deliverAs: "nextTurn"`) alongside its task, not just `<skills>` in the system prompt. It stays in history and is not resent on resume.
- Resume keeps model, thinking, tools, context, isolation and turn limit. It ignores `model`/`thinking` and rejects non-empty `input_files`/`isolation` before dispatch; empty defaults (`[]`, `""`) remain compatible. Change the prompt, description or `run_in_background` to continue; a new non-empty description updates the session title when the run starts. Start a new child to change creation options.

### Budget, results and waits

- Both start and resume enforce the turn limit. A reply that only waits for a running command does not count (`docs/bash-supervision.md`). A continuing run gets at most one extra wrap-up turn, draining all pending steering with the limit instruction. Steer/follow-up queues and a handler's `continue` cannot bypass the budget. At exhaustion the queues are cleared and undelivered messages are reported with partial output; later steering is rejected until explicit resume. Natural completion, provider errors and cancellation keep their normal outcomes.
- Results join this run's assistant answers without tool calls by blank lines, including its final assistant text even if partial. A late steer's reply does not replace the report. Earlier runs are excluded; compaction preserves current-run answers and pi's context edits omit retry drafts or use rewritten text. Background reports are marked host-delivered, not user instructions. A resumed background report explicitly supersedes earlier reports from that child; first-run reports and tool-result details are unaffected.
- `timeout_ms` is in milliseconds (max 1,800,000 / 30 min). For foreground `Agent` (start or resume) it defaults to 30 min, starts after dispatch, and is ignored for background calls. On timeout, return session/status without stopping the child, detach the parent's abort signal, and register the unread result once in the background wave. Parent Stop still aborts foreground children, even queued ones, before that handoff.
- `get_subagent_result wait=true` defaults to 5 min and budgets the entire lookup/poll loop, including the first lookup. Timeout does not consume the result; unread background reports still arrive automatically. There is no `wait_timeout` in seconds.
- `steer_subagent` sends only to a running child. If already finished, it reports non-delivery and returns the terminal result, consuming any pending notice without restarting the child. Queued and foreign children still reject steering.
- `abort_subagent` checks ownership, stops a queued or running child and waits up to 5 s for settlement. It consumes a settled result to prevent a duplicate completion notice and reports already-settled runs as such. The transcript stays readable and resumable.

### Background waves

- At `turn_end`, once all tool calls settle, send one batched custom steer to a running parent only if pi's steering queue is empty. Already-consumed results are excluded. The next model call sees the report without rewriting earlier prompt content. Stop, an error or abort, or a managed run reaching its turn limit prevents this steer.
- The wave's `pending`, `results` and in-flight reports define family completion. Push, chime, browser notice and background unread wait for queued/starting/running children, unread results, delivery and then the parent's last reply. `/api/agent/running` reports `subagentsActiveSessionIds` separately from main-agent running, Stop and archiving state.
- A steer stays unread until `message_end` confirms pi took it. If not taken, the unread batch wakes the idle parent after any compaction or shell work; the follow-up hands off completion at real `agent_start`, even when SDK-deferred. The unsettled, unpaused family keeps its wrapper alive and its open tabs streaming. Visibility in either split pane keeps a session read; child sessions stay silent.
- Parent Stop leaves background children running but pauses automatic delivery until the next accepted user prompt, including across idle-wrapper replacement. It preserves unread reports and removes queued ones without writing history or restoring them as drafts/composer rows. Later completion does not notify or mark unread. Known gap: a report reply the SDK already deferred before Stop still announces completion.
- While `Agent` is active, `before_agent_start` adds `<delegation>` via `subagentDelegationSection()`, not shared `<rules>` / `promptGuidelines`. Single lookups stay local; parallel edits need disjoint files or a worktree. Reports arrive automatically; `wait=true` is only a within-run join. Join several with one call per ID in a single model response (parallel waits, one follow-up inference). Background notifications include each report in full (up to 2,000 characters within a 6,000-character batch), or give its length and a `get_subagent_result` hint instead of a partial preview. Keep cleanup and turn-limit notes visible. Cap failure reasons at 400 characters in notifications only. Unread reports superseded by a resume are marked as historical and never suggest fetching by session ID, which now points to the new run. Entries that cannot fit remain pending. `explore`/`review` get rules only while enabled; other enabled profiles are listed by name.

## Chat popover

Each child shows the task above a metadata line with non-default profile, effective model, lowercase thinking ID if recorded, and time. Live wrappers give current settings. Cold lists use bounded head and tail samples in file order (not whole transcripts) for metadata, model and thinking; unchanged scan rows reuse the cached relation.

## Same-process bridge

`lib/subagent-bridge.ts` installs both versions under `Symbol.for(...)`. Parent Stop does not cancel bridge children.

- `pi-web.subagent-bridge.v1`: foreground start/resume with explicit `wait`, no wave delivery.
- `pi-web.subagent-bridge.v2`: `start`/`resume` use background `Agent` semantics; `result`/`steer`/`abort` match the corresponding tools. Unread results use the parent's wave (`pi-web:subagent-notification`).
- Show a start result with its returned `pi-web-subagent` details (counts in the turn summary); mark result/steer/abort calls as `kind: "pi-web-subagent-followup"` (not counted), as pi-agy-acp does.
