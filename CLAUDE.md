@AGENTS.md

## Claude Code notes

- Run the reviewer as a subagent with read-only tools (Read, Grep, Glob, Bash for git and test commands). It flags, it does not edit.
- Keep reviewer effort at low or medium. High effort raises cost without more findings in small diffs.
- Never start Claude Code with `--dangerously-skip-permissions`.
- This file is read at the start of every session. Keep it short; add a rule only after the mistake happened or a gate checks it.
