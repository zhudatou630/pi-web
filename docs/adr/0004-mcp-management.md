# 0004 — MCP management uses pi's MCP runtime

## Status and context

Accepted and implemented. At the time of this decision, pi 1.4.0 already supported stdio, streamable HTTP, OAuth (DCR, CIMD, loopback and pasted redirects), per-server and per-tool exposure, resources, project overrides, `auth.provider`, `mcp.log` and session `/mcp` commands. It did not expose a status API or export the config, connection and sign-in helpers as public SDK modules.

## Decision

A session uses pi's original MCP extension, not a second host based on `pi.registerMcpServer()`, transport patches or inferred status. Re-hosting would change source scope and name precedence, and require reconstructing SDK internals. Settings invokes the same SDK helpers as `pi mcp` outside sessions. Private imports are centralized by file path and checked by `lib/pi-sdk-compatibility.test.mjs`.

### Runtime and safety

- Normal sessions load pi's `mcp`, `codemode` and `tool-search` built-ins with CLI replacement/disable rules; Chat only loads none. The bounded config reader enforces project trust; stdio gets the [sanitized project environment](0001-isolate-project-command-environments.md), with `inheritEnv: false` and no fallback to the unsanitized transport. Config/value resolution refuses the Pi Web password.
- Connect at the first prompt or `/mcp`, not when viewing a session. Each runtime would otherwise start its own server processes just for browsing. First prompt waits for direct servers (pi's startup wait, up to 10 s); Stop during the wait prevents the model request but does not interrupt that wait itself.
- `direct` tools are declared immediately, `deferred` after discovery, `codemode` for scripts, and `hidden` are unreachable. Either discovery tool can reach codemode/deferred tools. Loading the Codemode extension is distinct from offering its tool: pi can auto-enable it from configured server exposure unless `autoEnableCodemode: false`, or the user can offer it via the MCP/Project switches that write `+codemode`/`-codemode` in `defaultTools`. Advanced Codemode settings remain in pi's settings file.
- Pi 1.10: start MCP before Codemode takes the first prompt's namespace snapshot. A script waits only for a named connecting server (abortable, up to one minute); a global search reports which namespaces are still pending.
- A child opts in through `mcp_servers` (comma list or `*`) or declares `codemode`/`tool_search` under `tools`. Its connections are separate and selection cannot turn on a configured-off server. See [subagent MCP](../subagents.md#mcp) for child-side limits.
- The main-session read-only guard blocks `mcp__*`, including nested calls, regardless of `readOnlyHint`. The SDK's `list_mcp_resources` / `read_mcp_resource` remain allowed. `/mcp` stays a session command; its notices link to MCP settings.

### Configuration and scope

- Use pi's parsing, precedence and validation, with bounded reads and locked atomic edits. Invalid entries are errors rather than rows; an untrusted project's `mcp.json` is ignored. Project writes are trust-gated and record trust for newly authored config. A project entry with `auth` is refused because pi ignores it.
- A project entry without `command`/`url`/`type` can override `enabled`, `exposure` or `toolExposure` for a global server. For a global server the MCP Enabled switch edits global, with project state shown as a tag. Use the Project page or detail's project actions to edit inheritance (`PATCH { override: true }`); matching global from the Project switch drops the project's `enabled`, removing the override if empty. Reset removes overrides, not full project servers.
- Edit `exposure` or `toolExposure` in the project override only if `projectOverrideKeys` already contains **that key**; otherwise edit the entry itself. Per-tool PATCH accepts exposure or `null` per exact key. The first per-tool edit targeting an override without a map seeds from global, because pi replaces the entire map on merge.
- Replay override writes/deletes across the repo's worktrees, excluding tracked `.pi/mcp.json` and checkouts with their own full server of that name. Seed new worktrees from a trusted source; full project definitions are not synced.
- `/api/mcp` views mask values for env, headers and OAuth client secrets; show key names and value kinds (literal, variable, command). Strip URL credentials/query and mask arguments after secret-like flags. Only the explicit Edit JSON GET for a named entry returns raw config. HTTP uses `url`/`headers`, stdio `command`/`args`; values can refer to `${NAME}`. Confirm deletion; no undo store, and deleting config leaves stored OAuth credentials.

### Test, sign-in and import

- Test a server via `McpServerConnection` (Settings can also test all enabled servers); report name, first description line, effective exposure and read-only/destructive hints per tool, plus resources, instructions and errors (SDK includes a stderr tail). Use the SDK logger, expose full per-server `mcp.log` records, resolve `auth.provider` through the selected cwd's model runtime only when needed, and let pi resolve `oauth.clientSecret` lazily. Test and `/mcp` are diagnostics, not a live web status store.
- Settings sign-in uses `signInMcpServer` with request-bound SSE and one flow per credential identity (name + URL). Local browsers can use loopback; remote browsers paste the redirect. Close the connection in `finally`; sign-out removes the stored credential. The in-session UI shows the URL through notify and takes the redirect via input rather than opening a browser on the server. Sessions waiting for sign-in reconnect on their next turn; config changes still need reload.
- Paste import supports URLs, commands, `pi mcp add`, `claude mcp add`, single/named-map JSON, `mcpServers` and VS Code `servers`. Run pi's add parser with temporary cwd and agent dir and require a written entry. Keep leading environment assignments (including after `env`) for plain commands, not add commands. Refuse other pi/Claude/Codex/Gemini CLI lines (including package-runner wrappers) except `claude mcp serve` and `codex mcp-server`. Preview command/variables/command-valued fields without connecting; Save checks the saved server.

## Upstream gaps

Prefer public SDK helpers and a runtime status event/API to a parallel host. Remaining gaps include asynchronous `!command` resolution, an interruptible startup wait and own-property lookup in `getMcpToolExposure`. Settings follows the runtime's lookup and working-directory rules rather than inventing different ones.
