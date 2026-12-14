---
type: Issue
title: The bridge drops git -C to the session's directory, the Bash guidance names the real refusal reasons, and a script reads the Bash tool's TMPDIR
description: The bridge rewrites a leading git -C to the session's directory before the verdict, the refusal hint and session fact name the real Bash refusal reasons with their rewrites, and scripts get the Bash tool's TMPDIR as a value, to cut the roughly 770 Bash refusals seen in 14 days.
status: closed
timestamp: 2026-12-14T02:02:40Z
---

## 0039. The bridge drops git -C to the session's directory, the Bash guidance names the real refusal reasons, and a script reads the Bash tool's TMPDIR

Over 14 days of transcripts in four Claude profiles (count by the se-configs session, 2026-12-13), 1,265 of 7,876 codemode calls came back with a refusal, about 770 of them from Bash. The refused scripts hold 174 `git -C` literals (114 to the session's own directory), 351 `cd` literals (196 to the session's own directory) and 44 shell-variable uses (22 of them `TMPDIR`). The guidance of issues [0035](0035-a-refused-nested-call-tells-the-model-how-to-make-the-same-call-directly-and-a-refused-bash-call-says-how-to-rewrite-it.md) and [0036](0036-the-plugin-nudges-the-model-to-codemode-at-session-start-and-after-a-run-of-separate-read-only-calls.md) names the wrong causes: it tells the model to drop pipes, redirections and `cd <dir> &&`, which run, and says nothing of variables, loops and `$(…)`, which are refused.

Probe on 2026-12-13 in this repository's main checkout (16 Bash shapes from one codemode script, Claude Code 2.1.340, codemode 0.14.0):

| Shape | Verdict | Engine's reason |
|---|---|---|
| `git status`, `git log \| head`, `ls <absolute> 2>&1` | ran | |
| `cd <session directory> && ls <relative>` | ran | |
| `cd <subdirectory of the session directory> && ls`, `grep` or `git status` | ran, and moved the session's directory | |
| `git -C <session directory> status` | refused | "This command requires approval" |
| `git -C <other checkout> status` | refused | "This command requires approval" |
| `cd <other checkout> && ls <relative>` | refused | "ls reads a file by a relative path after a cd in a compound command" |
| `cd <other checkout> && git status` | refused | "changes directory before running a version-control command" |
| `echo $TMPDIR`, a `for` loop with a variable | refused | "A variable in this command can't be checked before it runs" |
| `ls $(dirname …)` | refused | "A nested command in this command can't be checked before it runs" |
| `printenv TMPDIR` | refused | "This command requires approval" (no allow rule) |

### Scope

Included:
- The bridge rewrites a nested Bash command that begins with `git -C <the session's current directory>` to the same command without the `-C` pair, before it asks the verdict; the rewritten command is the one checked and the one run.
- The Bash refusal hint (`BASH_REWRITE_HINT`, `hooks/bridge.ts`) and the session fact (`SESSION_FACT`, `shim/src/main.rs`) stop naming pipes, redirections and `cd <dir> &&` as refused, and name the real reasons, each with its rewrite: a shell variable, a loop or `$(…)` moves to JavaScript; another directory takes absolute paths; git in another checkout is called directly, outside codemode; a command no allow rule covers is called directly.
- A script receives the Bash tool's `TMPDIR` as a JavaScript value and the Bash section of the `code` description says so, so the model interpolates it instead of writing `$TMPDIR` in the shell.

Out:
- Allow rules: se-configs owns them (its issue 0283 adds `Bash(printenv TMPDIR)`).
- Any change to which verdicts run a call: a nested call still runs only on `allow` (Amendment 1 of the [Constitution](../constitution.md)).
- A subagent born inside its own worktree, whose directory differs from the session's: its own item.
- A release. The session fact ships in the prebuilt `codemode-nudge` binary (issue [0037](0037-release-prebuilt-codemode-nudge-binaries-and-fetch-the-pinned-one-from-a-hook-shim.md)), so the new fact reaches sessions only with the next release.
- The before and after count of refusals per 100 codemode calls: the se-configs session's script measures it after the release.

### Decision

- Opened on the owner's approval of the fleet plan, 2026-12-13, as the front `nested-bash`; work happens in the worktree `claude-code-mode-nested-bash` on `feat/ek-nested-bash-verdicts`.
- **The mod rewrites `git -C <session directory>` instead of waiting for an allow rule**: no allow rule can cover `git -C`, since a wildcard there also matches `git -C x -c core.fsmonitor=<program> status` (issue 0035), and `git -C <the directory the command already runs in> X` is `git X`. The mod still decides no permission: the engine judges the rewritten command, and that command is what runs. Not taken: an allow rule for `git -C <session directory>:*` per project (se-configs removed them in its PR #268); leaving it to the hint (114 literals in 14 days say the hint alone does not hold).
- **The directory compared is the session's current one, read at each call (`$.session.cwd()`), not the one the session started in**: the probe showed that a nested `cd` moves the session's directory, and `git X` runs where the shell is now. A directory that cannot be read leaves the command untouched.
- **Only a leading `git -C <dir>` is rewritten, and only when `<dir>` is a literal equal to the session's directory**: a `-C` after another option, a second `-C`, a quoted path with an expansion, or a `git -C` later in a compound command stays as written and goes to the verdict unchanged. A bare path holding any character a shell may treat specially (`^` under zsh's extended globbing included) is not a literal and stays as written. Not taken: parsing the whole shell command (a shell parser in the mod, for the rarer shapes).
- **The directory is read again after the verdict, and a changed directory sends the command as written back to the verdict** (2026-12-13, from the review of the first slice): nested calls run concurrently, so a sibling `cd` can move the session's directory while the verdict or a dialog is pending, and `git add .` would then run somewhere else than `git -C <dir> add .` names. The second reading narrows that window to the moment between it and the engine starting the command; it does not close it. Not taken: accepting the race undocumented; serialising every nested Bash call (it would slow every script for a rare shape).
- **The hint is one fixed sentence, not chosen by the engine's reason**: the reason texts are the engine's and change between builds; matching them would break silently. Not taken: one hint per reason text.
- **Slices run one after another in the front's worktree**: all three touch `hooks/bridge.ts` and `test/codemode.test.ts`, so parallel worktrees would only produce conflicts.
- **The mod learns the Bash tool's `TMPDIR` by running `printenv TMPDIR` itself, once per session, and gives scripts a `TMPDIR` global** (owner's choice, 2026-12-13). Measured the same day in a headless session on Claude Code 2.1.340 with a probe mod: `$.env.get` answers unset for `TMPDIR`, `CLAUDE_CODE_TMPDIR` and `CLAUDE_TMPDIR`, while `printenv TMPDIR` in the Bash tool prints `/tmp/claude-1000`; the sandbox sets the variable for Bash commands only. The mod's call goes through the same verdict and `$.tool.call` as any nested call, so it needs the allow rule `Bash(printenv TMPDIR)`; without it the global is `undefined` and scripts run as before. The owner sees one Bash call per session that no script wrote. Not taken: teaching scripts to call `printenv TMPDIR` themselves (one extra nested call per script, and it depends on the model following the text); dropping the value; guessing the path from the user id.
- **The guidance calls only stream redirections fine and does not recommend any `cd`** (2026-12-13, from the review of the second slice and a second probe of 10 shapes): `2>&1`, `> /dev/null`, `< <file>` and a redirection into the Bash tool's temporary directory ran; `> <a file in the project>` was refused ("Output redirection to … needs approval"), as was `| tee <file>`. A `cd` into a subdirectory of the session's directory runs but moves the session's directory for every later call, so the texts say to name files by absolute path and to write a project file with `tools.Write`. Not taken: saying redirections and a `cd` within the session's directory are fine, as the first wording did.

### Acceptance

- A1 — A nested Bash call `git -C <session's current directory> <rest>` is checked and run as `git <rest>`; a `git -C` to any other directory, or in any other position, reaches the verdict unchanged.
- A2 — The Bash refusal hint and the session fact name no pipe, redirection or `cd <dir> &&` as refused and name the four real reasons with their rewrites; `git grep` for "a compound one is refused there" and "pipes or redirections" hits only closed issue records.
- A3 — Inside a script, the `TMPDIR` value equals what `printenv TMPDIR` prints in the Bash tool of the same session, and the Bash section of the `code` description names it.
- A4 — `npm run typecheck`, `npm test`, `claude plugin test .`, `cargo test --manifest-path shim/Cargo.toml`, `living-docs check docs` and `se-gates check` pass on the integrated branch.

### Plan

Approach: the bridge gains one pure function that rewrites a Bash command given the session's directory, called in `execute` before `permit`, with the directory read through a new `BridgeHost` closure over `$.session.cwd()` (A1). The two texts change together with the tests that pin them (A2). For A3 the first step is a measurement: whether a value the mod can read without a nested call (`$.env.get`) equals the Bash tool's `TMPDIR` under the sandbox; the result picks the source, and the value travels to the child in the run request.

- S1: a nested `git -C <session's current directory> X` is checked and run as `git X` | files: `hooks/bridge.ts`, `hooks/register.ts`, `test/codemode.test.ts`, `scripts/e2e.ts` | after: none
  - S1.C1 (A1): the leading `git -C <dir>` is dropped when `<dir>` equals the session's directory. Deciding cases: the exact directory; the directory with a trailing slash; the directory in single or double quotes; a parent, a subdirectory and a sibling whose name starts with the directory's name (all untouched); `git -C <dir>` with nothing after it (untouched).
  - S1.C2 (A1): hostile shapes stay untouched: `-C` after `-c key=value`, two `-C` in a row, a quoted path holding `$VAR` or `$(…)`, `git -C` in the second command of a compound one, a tool other than Bash, a `command` that is not a string, a session directory that cannot be read.
  - S1.C3 (A1): the verdict is asked on the rewritten command and the tool is called with the rewritten command; every other input key is passed as given.
  - S1.C4 (A1): a headless run proves the real caller: with an allow rule for `git status`, a script's `git -C <session directory> status` runs.
- S2: the refusal hint and the session fact name the real refusal reasons with their rewrites | files: `hooks/bridge.ts`, `shim/src/main.rs`, `shim/tests/hook.rs`, `test/codemode.test.ts`, `README.md` | after: S1
  - S2.C1 (A2): a test pins the new Bash hint on a Bash `ask` refusal, and its absence on other tools.
  - S2.C2 (A2): a test pins the session fact: it names the variable, loop and `$(…)` rewrite and no longer says a compound command is refused.
- S3: a script reads the Bash tool's `TMPDIR` as a JavaScript value | files: `shared/protocol.ts`, `child/main.ts`, `hooks/bridge.ts`, `hooks/register.ts`, `test/codemode.test.ts`, `test/node/child.spec.ts` | after: S2
  - S3.C1 (A3): a measurement in a headless sandboxed run compares what the mod can read without a nested call with the Bash tool's `printenv TMPDIR`; the result is recorded in this issue's Decision before the code.
  - S3.C2 (A3): the script's `TMPDIR` holds that value; when it cannot be learned the script still runs and the description does not promise a value it lacks.
  - S3.C3 (A3): the Bash section of the `code` description names the value; the tool's own description stays within `DESCRIPTION_CAP`.

### Outcome

Delivered on the branch `feat/ek-nested-bash-verdicts` on 2026-12-14, not merged or released.

- S1 (`528e07f`): a nested Bash command that begins with `git -C <the session's current directory>` is checked and run without the `-C` pair; any other shape reaches the verdict as written; the directory is read again after the verdict and a moved directory sends the command as written back to the verdict. Review: changes requested, then approved on the second round.
- S2 (`05b99ee`): the Bash refusal hint and the session fact name what is refused with the rewrite of each (a shell variable, loop or `$(…)`; a relative path after a `cd`; a redirection into a project file; git in another checkout; a command no allow rule covers) and say pipes, `&&` and redirections such as `2>&1` are fine. Review: approved; the wording was then narrowed after a second probe. The session fact reaches sessions with the next release of the nudge binary.
- S3 (`c3c4e78`): the mod runs `printenv TMPDIR` through the Bash tool on the engine's `allow` only, keeps the answer for the session, and the script reads the global `TMPDIR` (`undefined` when it could not be read). Review: approved, and its three normal findings fixed.

Proof on the integrated branch at `d003067` (which also holds the runtime pin of issue 0040): `npm run typecheck` exit 0; `npm test` 464 pass, 0 fail; `claude plugin test .` 412 pass, 0 fail; `CARGO_TARGET_DIR=<scratch> cargo test --manifest-path shim/Cargo.toml` 15 pass at `05b99ee`; `se-gates check` exit 0; `living-docs check docs` ok. `node scripts/e2e.ts`: the two new scenarios pass through the real caller (`git -C the session directory`: the nested call ran, `git status` ran in the scenario folder, and `git -C` to another repository was refused; `TMPDIR the Bash tool`: the global equals what `printenv TMPDIR` prints); the run ended with 61 checks passed and 2 failed, both in the scenario `mcp arguments loaded`, recorded in issue 0040.

Left open: with the `askDialog` option on and a directory that moved, the user is asked twice (once for the shorter command, once for the command as written), and no test pins it; the transcript summary counts the mod's own `printenv TMPDIR` read as a call; `shim/tests/hook.rs` pins the PostToolBatch run fact only by a phrase the session fact also holds (older than this issue); the refusals per 100 codemode calls after the change are not measured yet.
