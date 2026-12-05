# Make Chat only a persisted resource policy

Pi Web treats an explicitly empty tool selection as **Chat only**, not merely as
an AgentSession whose active tool array happens to be empty.

For a normal session, Chat only loads no extensions, skills, prompt templates,
themes, or Pi base system prompt. Its exact system prompt is the ordered content
of the context files discovered by Pi's default loader, including global and
project `AGENTS.md`, `AGENTS.override.md`, and `CLAUDE.md` files. Pi Web does not
add its own prefix, suffix, or current-working-directory text.

For a subagent whose resolved profile has no tools and has both resource-loading
switches disabled, Chat only loads no extensions, skills, prompt templates,
themes, context files, or Pi base system prompt. Its exact system prompt is the
profile system prompt. If parent context inheritance is enabled, that context is
included with the delegated user task instead of being appended to the system
prompt. A profile may opt into skills or extensions independently. Extension
tools are admitted alongside the profile's built-ins, but Pi Web excludes the
four subagent controls (no nested dispatch) and the host-only `generate_image`.

The host may resolve `input_files` before dispatch and include their UTF-8 text
in the delegated user task. This is input preparation, not a subagent tool: it
does not change the active tool list or the exact Chat-only system prompt.

Pi's native session format does not persist the active tool selection. Normal
sessions therefore append versioned `pi-web:tool-selection` custom entries:

```json
{
  "type": "custom",
  "customType": "pi-web:tool-selection",
  "data": { "version": 1, "tools": [] }
}
```

The latest valid entry is authoritative. No valid entry means follow pi's
`defaultTools` (new default-preset sessions as well as legacy sessions). Returning
to that preset appends `data: { version: 1, cleared: true }` to retract an earlier
pin in the append-only log. An empty `tools` array means Chat only; a nonempty
array restores the selection before extension tools are added.

Children instead persist `resourceSnapshot` in subagent metadata. It records
`tools`, `loadSkills`, `loadExtensions`, `appendSystemPrompt`, optional
`exactSystemPrompt` / `promptMode`, and `mcpServers`, `builtinTools`,
`allExtensionTools`, `providerExtensions` and `providerExtensionTools` when
applicable. See [subagent tool admission](../subagents.md#tools-and-resources)
for compatibility and reopen rules.

The persisted selection must be resolved before `createAgentSessionServices()`
so Chat only never imports or executes session extensions. The exact system
prompt must also be reapplied after Pi's `before_agent_start` phase, because the
SDK rebuilds its base prompt immediately before the model call.

Changing between explicit nonempty presets can update a compatible wrapper in
place. Crossing the Chat-only boundary appends the new selection and rebuilds
the wrapper: a Chat-only wrapper lacks the resources to enable in place.
Returning to the configured default (`toolNames === undefined`) always rebuilds
the wrapper because pi must resolve the loadout at startup. Persisted sessions
keep their ID and JSONL file; an unpersisted empty composer session may be
recreated with a new internal ID.
