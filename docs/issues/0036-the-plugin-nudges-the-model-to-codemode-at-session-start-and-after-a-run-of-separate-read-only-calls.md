---
type: Issue
title: The plugin nudges the model to codemode at session start and after a run of separate read-only calls
description: A prompt.context fact at session start and a tool.call context fact after two separate read-only calls in one turn, both from the mod module.
status: closed
timestamp: 2026-12-02T17:15:20Z
---

## 0036. The plugin nudges the model to codemode at session start and after a run of separate read-only calls

Nothing in the session pushes a model to codemode beyond guidance: the `codemode:guideline` system-prompt section, the tool description and the Bash note (`hooks/describe.ts`). The harness's auto-mode guidance tells the model it may read files through the shell, and a whole session on 2026-12-02 read files one shell call at a time, at about 1 s per tool call on that host. The plugin now ships its own nudges, stated as facts, from a Rust command-hook binary in `shim/`.

### Scope

Included:
- At session start, one short fact as SessionStart additional context: reading or editing several files, or chaining independent calls, goes in one codemode script; a single lookup stays a direct call; a Bash call inside a script is one command with absolute paths, without `cd <dir> &&`, pipes or redirections.
- After a run of two or more separate read-only calls in one prompt (Read, Grep, Glob, or a Bash command made only of `cat`, `head`, `tail`, `sed -n`, `grep`, `rg`, `ls`, `find`, `wc`, `cd`) with no other call between them, one short fact as PostToolBatch additional context naming codemode for the next batch, at most once per prompt per loop (main or a subagent).

Excluded: blocking or rewriting any call; the codegraph nudges (se-configs and se-guard keep them).

### Decision

- **The nudges ship in this repository as the plugin's own hooks** (owner, 2026-12-02, se-configs issue 0255), the way agent-memory ships its hooks.
- **The hooks are one Rust binary, `shim/` (`codemode-nudge`), run as command hooks on SessionStart and PostToolBatch** (owner, 2026-12-02, after a first cut as TypeScript hooks in the mod module): the owner holds the TypeScript layer too slow. Measured on this host, 500 runs each, binary alone: SessionStart 1.58 ms, PostToolBatch 2.15 ms, against 1.32 ms for `/bin/true`, so the shim's own work is about 0.3 and 0.8 ms and the rest is the process spawn. Not taken: `prompt.context` and `tool.call` hooks in `hooks/register.ts`, which run in Claude Code's process; the loader also allows one unmatched `turn.start` hook per module, so the turn reset had to share the existing one.
- **PostToolBatch, not PostToolUse**: it fires once per model step with every call of the step, so parallel calls do not race on the state file, and a codemode script's nested calls are not the model's step. The run is kept per session and loop in one file (`$CLAUDE_PLUGIN_DATA/codemode-nudge/<session>.<agent or main>`, the temporary directory when the variable is unset) and starts over when `prompt_id` changes, so no UserPromptSubmit hook is needed. A session or agent id that is not `[A-Za-z0-9_-]{1,128}` answers nothing and writes nothing.
- **The threshold is two calls, not three** (owner via t88, 2026-12-02): the second separate read is already the batch codemode would have saved. Two reads in one parallel step count as two separate calls.
- **A compound Bash command inside codemode stays refused, and the session fact teaches the rewrite**: since issue 0035 the refusal of a Bash `ask` already says to rewrite the command as one command without `cd <dir> &&`, pipes or redirections, with absolute paths, and git without `-C`; the session fact says the same before the first script. Not taken: turning the bridge's `askDialog` option on by default, which opens a dialog for every nested `ask` (the prompts issue 0035 set out to avoid), has no dialog host in a `-p` run, and moves the decision from the session's permission mode to a per-call press.
- **The Bash read-only rule is the shim's own**: a fixed list of commands, split at `&&`, `||`, `;`, `|` outside quotes; any redirection other than to `/dev/null` or a descriptor merge, a command or backtick substitution, a subshell, a background job, `sed` without `-n` or with `-i`, and `find` with `-exec`, `-execdir`, `-ok`, `-delete` or `-fprint*` make the command not read-only.
- **The binary is built at install time**: `install.sh` runs `cargo build --release` in the installed plugin when `cargo` is on the path; without it, or when the build fails, the hooks exit 0 and say nothing, and codemode works as before.

### Plan

- S1: the session fact and the run fact from the Rust shim | files: shim/, hooks/hooks.json, install.sh, README.md, .gitignore | after: none

### Acceptance

- C1: a test runs the binary on a SessionStart input and reads the fact with the Bash rewrite sentence.
- C2: tests run the binary on PostToolBatch inputs: one read → no fact; two reads → one fact; a third read in the same prompt → none; two reads in one step → one fact; a codemode call between → no fact; a write or a test run in the middle resets; a new prompt tells again; each loop counts its own run; a hostile session or agent id, a malformed input or another event answers nothing and writes nothing.
- C3: unit tests pin the Bash classifier on each listed command, on quoted operators, and on each rule that makes a command not read-only.
- C4: `cargo test`, `cargo clippy -D warnings`, `cargo fmt --check`, `claude plugin validate .`, `claude plugin test .`, `npm test` and `npm run typecheck` pass; the latency per hook is recorded above.
- C5: a headless run confirms that PostToolBatch does not list a codemode script's nested calls.

### Outcome

Shipped in 0.12.0 (#26, #27). The shim `codemode-nudge` answers SessionStart with the session fact and PostToolBatch with the run fact after two separate read-only calls in one prompt. Checks: `cargo test` 15 pass, `claude plugin test .` 276 pass, `npm test` 402 pass, typecheck, clippy and fmt clean. Latency on the development host, binary alone, 500 runs: SessionStart 1.58 ms, PostToolBatch 2.15 ms, against 1.32 ms for `/bin/true`.

C5, headless `claude -p` run on 2026-12-02 with the plugin from this repository and a recording PostToolBatch hook: a codemode script that called `tools.Read` twice raised one batch listing only `mcp__codemode__codemode`; the two direct Read calls after it raised one batch each, and the second carried the run fact, which the model quoted back. The SessionStart fact appeared as a hook response. The state file ended at `2 1 <prompt_id>`.
