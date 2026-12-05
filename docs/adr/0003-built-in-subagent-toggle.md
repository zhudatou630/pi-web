# Built-in sub-agent activation and extension precedence

## Decision

Enable the integrated implementation when the file or switch is absent; malformed settings fail closed. Keep the global `builtInEnabled` switch and bidirectional `projects` overrides in `~/.pi/agent/agents/settings.json`. The project wins; returning to the default drops its override. Sidebar project roots key the overrides so worktrees share them without repository writes or sync. Moving a project root does not move its override. Legacy off-only `disabledProjects` entries read as `false` and migrate on write; writes are atomic and preserve unknown fields.

Keep the factory in normal wrappers; explicitly reload the session to apply a switch change. Runtime checks prevent stale `Agent` dispatch; a switch does not abort existing children or make their transcripts unreadable.

While enabled, suppress only a legacy extension identified by its package or path as `pi-subagents` that registers any of the four reserved subagent controls. Drop resolved conflict diagnostics; unrelated extensions and their normal SDK collision reports remain. While disabled, let users manage and run the legacy package through Plugins.

## Profile management

The feature switch is not the only project control. The UI also supports per-profile project availability, customization, creation and import. See [sub-agent settings and profile files](../subagents.md) for the current editing, trust and inheritance contracts.
