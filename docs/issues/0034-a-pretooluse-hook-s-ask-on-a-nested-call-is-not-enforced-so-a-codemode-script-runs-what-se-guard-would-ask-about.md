---
type: Issue
title: A PreToolUse hook's ask on a nested call is not enforced, so a codemode script runs what se-guard would ask about
description: A hook's ask on a nested call lets it run unasked (se-guard push to main ran); a hook block holds. Measure the hook input, then fix with the owner.
status: closed
timestamp: 2026-11-29T04:42:33Z
---

## 0034. A PreToolUse hook's ask on a nested call is not enforced, so a codemode script runs what se-guard would ask about

## 0034. A PreToolUse hook's ask on a nested call is not enforced, so a codemode script runs what se-guard would ask about

Issue 0029's barrier asks `$.tool.check` before each nested call and runs `$.tool.call` only on `allow`. `$.tool.check` asks no PreToolUse hook, so a hook's `ask` never reaches the barrier. Measured on 2026-11-29 (Outcome), a hook's `ask` on a nested call lets the call run with no dialog, while a hook's block is enforced. With the se-guard plugin's rules and the allow rule `Bash(git *)`, a codemode script can push to main or force push without the approval se-guard asks for.

### Scope

Included:
- A measurement of what a PreToolUse hook receives for a nested call compared with a direct one, to find whether a hook can tell the two apart.
- A fix, chosen by the owner from the measurement, so that a nested call a hook answers with `ask` does not run unasked.
- A headless proof with a project hook that answers `ask`.

Out:
- Changing which commands se-guard asks about.
- The upstream report; its text waits for the owner's approval.

### Decision

- Opened on the owner's request, 2026-11-29, from the risk the advisor named while it designed the fix for codemode permission refusals.
- **Two layers, both outside this repository** (owner, 2026-11-29): (A) se-guard answers `deny` instead of `ask` for a call whose `tool_use_id` starts with `toolu_plugin_`, with a reason that tells the model to make the call directly; (B) se-configs narrows the allow rule `Bash(git *)` so that the git commands se-guard asks about (force push, push to main, `push --tags`, push delete, `branch -D`) get an `ask` verdict from `$.tool.check` and the bridge refuses them. Not taken: A alone (rests on an undeclared prefix); B alone (covers only git); only an upstream report (the gap stays open). Accepted: A rests on the observed `toolu_plugin_` prefix, and if it changes the gap returns, no worse than today; B makes those git commands go to the mode's decider when called directly.
- This repository keeps the measurement and the upstream report; the mod changes no code for this issue.

### Acceptance

- C1: the Outcome records the hook input of a nested call and of a direct call for the same command.
- C2: a codemode script whose nested call a PreToolUse hook answers with `ask` does not run it without approval; proved by a headless run.
- C3: `npm test`, `claude plugin test .` and `se-gates check` pass.

### Outcome

Measured on 2026-11-29, Claude Code 2.1.332, codemode plugin 0.10.0, se-guard 0.14.0, auto mode, from this session (probe repositories under `$TMPDIR/cm-perm`, session only):

| Nested call | se-guard answer for the same input (shim run by hand) | `$.tool.check` | Result |
|---|---|---|---|
| `git -C <scratch>/work push origin main`, local bare remote | `ask`, "Push to main/master rewrites the shared trunk" | `allow` (rule `Bash(git *)`) | ran, no dialog: the remote moved 481d5f2..37342a7 |
| `git -C <se-configs> switch <its current branch>` | block, exit 2, "would run … outside the session's tree" | `allow` (rule `Bash(git *)`) | refused with the hook's BLOCKED message |

In se-guard 0.14.0 the rules live in the Go binary, not in the se-configs shell hook: `git stash drop` and `git reset --hard` get no `ask`.

Headless probe, 2026-11-29, same build, `--permission-mode default` and `auto`, a probe PreToolUse hook on Bash and the allow rule `Bash(echo:*)` (repro `$TMPDIR/cm-0034-probe/run.sh`, session only):

| Hook answer | Direct Bash | Nested Bash |
|---|---|---|
| JSON `ask` | refused, listed in `permission_denials` | **ran**, no refusal |
| JSON `deny` | refused | refused, the hook's message thrown into the script |
| exit 2 | not run | refused |
| JSON `allow` | ran | ran |

The hook input of a nested call has the same keys and values as a direct one (`session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`), and the same environment, except `tool_use_id`: a nested call's starts with `toolu_plugin_`, a direct call's with `toolu_`. The prefix is observed, not declared: `PreToolUseHookInput.tool_use_id` is a plain `string` in the committed declarations, and it marks any plugin's `$.tool.call`, not only codemode's. The advisor's reading of the binary (an inference) is that `$.tool.call` turns an `ask` into `allow` with reason `plugin-origin: <plugin>` unless `hookServesModel` is set.

Fixed on 2026-11-29 in two layers outside this repository, both proved from this session against a local bare remote whose `main` stayed at `3c7c095`:
- Layer A, se-guard 0.15.0 (se-guard PRs #36 and #37, its issue 0036): a hook `ask` for a call whose `tool_use_id` starts with `toolu_plugin_` becomes `deny`. Headless, auto mode, allow rule `Bash(git *)`, the real se-guard hook (repro `$TMPDIR/cm-0034a`, session only): a nested `git push origin main` was refused with "Push to main/master rewrites the shared trunk — explicit approval required. A call run inside a plugin script cannot be approved: make the same call directly, outside the script, where it can be approved."
- Layer B, se-configs PR #268 (its issue 0246): `Bash(git *)` narrowed so no rule covers push. In this session a nested `git -C <scratch>/work push origin main` was refused by the bridge with "This command requires approval".

The mod changed no code for this issue, so C3 holds on the unchanged tree: at merge of this record, `npm test` 402 pass, `claude plugin test .` 276 pass, quality gate pass.
