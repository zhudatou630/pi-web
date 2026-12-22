# Long-running commands

The agent that starts a command supervises it, with bash and PowerShell alike. A blocked call gives the model no chance to notice a hang, so
`lib/bash-supervision.ts` lets the call return while the command goes on. **A command may outlive its bash call, never the run that
started it**: there is no background-task system, no extra tool and no new bash parameter.

## Rules

- **Hand-back.** After 60 s bash returns the output so far, "still running", and how to stop it. The process is not touched; `timeout`
  still counts from its start. Time only decides when the model looks, never when a command dies.
- **Wait** = end the reply. The `agent_before_settle` handler holds the run until a command ends, a check-in is due (2 min later, then
  every 4 min, inside Anthropic's default 5 min cache TTL), or the user writes. **Stop** = `rm` of
  the command's stop file, through the same shell.
- **The stop file** exists while a handed-back command runs; once it is gone pi's own abort kills the process tree, as Stop does. A `kill`
  would need a pid pi does not expose, and Windows has no process groups. `rm '<path>'` works in bash and PowerShell on every platform, so
  all share one path. Exception: on Windows without Git Bash pi may fall back to WSL's bash, where that path does not exist; the `rm` then
  fails visibly and the card's button remains.
- **News** is a hidden `pi-web:bash-status` message. Endings are kept until a boundary (`turn_end`, else `agent_before_settle`) delivers
  them, so a command that ends while the model works is not lost. Running commands report only new output, capped at 2,000 characters;
  the ending carries bash's normal result.
- **A steer** ends the bash call's wait at once, so it reaches the model while the command runs. Other tools of the same batch still
  block it.
- **Stop, a failed run, an exhausted turn limit and session shutdown** end every command. `attach()` wraps the session's `abort()`
  because the SDK's signal is gone while `agent_before_settle` waits and subagents abort without going through the wrapper.

## Scope

- Main sessions and subagents share the tool and the handlers. Children get the tool as an SDK custom tool, so they load
  `supervisor.handlers`, which registers no tool (`ext:*` would grant it to a child without bash).
- A child's reply while its command runs does not use a turn. It stays in the report: it may hold real content.
- Not supervised, so they block as before: a shell called by another tool (a codemode script needs the complete result) and `!` commands.
  A user's own shell extension replaces the tool.

## Why codemode scripts are not supervised

Handing back the whole script works in a prototype, but after a tool result a script still depends on pi treating the call as open:

- `models.*` usage is reported on the script's final result, so all of it would be lost, and nested tools' usage after the hand-back too.
- `nestedCalls` is a snapshot taken with the tool result. Later file edits would be missing from it, and compaction reads its file list there.
- With `codemode.mode: "only"` stopping a command needs a script itself, and only two workers exist per process.

Rebuilding that outside pi is not worth it: of 212 scripts calling bash in local history, one took over 30 s. The bash description tells the
model instead. Revisit when pi lets a tool return control while its call stays open, or when scripts hang in practice.

## Card

`bash_command` events carry the live state, since the SDK considers the call finished after the hand-back. The card keeps its clock and
output, says how long the command has been silent after 60 s, and has a button that stops only that command (`stop_command`, by tool call
id); the run continues. A view that connects late gets running commands and undelivered endings replayed
(`replay()`). A reply that only waited is a step, not the turn's answer (`isWaitingReply()`). On reload `collectToolResults()` puts the ending from the status message on the card.
