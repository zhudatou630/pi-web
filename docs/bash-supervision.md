# Long-running commands

The agent that starts a command supervises it. A blocked bash call gives the model no chance to notice a hang, so
`lib/bash-supervision.ts` lets the call return while the command goes on. **A command may outlive its bash call, never the run that
started it**: there is no background-task system, no extra tool and no new bash parameter.

## Rules

- **Hand-back.** After 60 s bash returns the output so far, "still running", and `kill -- -<pid>`. The process is not touched; `timeout`
  still counts from its start. Time only decides when the model looks, never when a command dies.
- **Wait** = end the reply. The `agent_before_settle` handler holds the run until a command ends, a check-in is due (2 min later, then
  every 4 min, inside Anthropic's default 5 min cache TTL), or the user writes. **Stop** = the given `kill`, through plain bash.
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
- Not supervised, so they block as before: bash called by another tool (a codemode script needs the complete result), PowerShell,
  Windows, non-POSIX `shellPath`, `!` commands. A user's own bash extension replaces all of this.
- pi does not expose the shell's pid, so the command line is prefixed with `echo $$ > <file>;`.

## Card

`bash_command` events carry the live state, since the SDK considers the call finished after the hand-back. The card keeps its clock and
output, says how long the command has been silent after 60 s, and has a button that stops only that command (`stop_command`, by tool call
id); the run continues. On reload `collectToolResults()` puts the ending from the status message on the card.
