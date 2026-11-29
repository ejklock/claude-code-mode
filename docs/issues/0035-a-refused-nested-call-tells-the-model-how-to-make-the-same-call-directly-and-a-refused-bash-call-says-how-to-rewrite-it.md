---
type: Issue
title: A refused nested call tells the model how to make the same call directly, and a refused Bash call says how to rewrite it
description: An ask refusal names the direct call (ToolSearch select first for MCP), and a Bash ask refusal adds the rewrite guidance (absolute paths, git without -C, no cd chains).
status: closed
timestamp: 2026-11-29T04:42:33Z
---

## 0035. A refused nested call tells the model how to make the same call directly, and a refused Bash call says how to rewrite it

## 0035. A refused nested call tells the model how to make the same call directly, and the description steers Bash away from cd chains

Since issue 0029, a nested call whose verdict is `ask` is refused. In auto mode the same call made directly goes to the mode's classifier and usually runs. Transcripts from 2026-11-27 to 2026-11-29 across four profiles held 169 refused nested calls in 1710 codemode calls, all `ask` (scan script `$TMPDIR/cm-perm/scan.mjs`, session only). The se-configs allow rules added on 2026-11-29 for Read, Edit and the custom MCP servers remove most of them. The remainder is mostly Bash: compound `cd … &&`, pipes, variables, and commands no rule covers. Auto mode drops broad Bash allow rules, so configuration cannot cover them. After a refusal the model sometimes gives up or detours through grep and Read. The advisor also found that the mod's own text hides the direct route to a codemode-mode MCP tool, which still runs when called directly (`README.md`, `hooks/expose.ts`).

### Scope

Included:
- The refusal of an `ask` verdict says the call did not run and that the model can make the same call directly. For an MCP tool, it names the ToolSearch `select:<name>` step first.
- The refusal of a Bash `ask` adds the rewrite guidance: one command without `cd <dir> &&`, pipes or redirections, with absolute paths, and git run in the session's directory without `-C`. The codemode description does not change.
- A before and after measurement on the same scan: refused nested calls per 100 codemode calls, counted from records after the change.

Out:
- Any change to which calls the bridge refuses.
- Issue 0034, the hook `ask` that is not enforced.

### Decision

- Opened on the owner's request, 2026-11-29, as option C of the advisor's design for codemode permission refusals. Options not taken there: the existing pattern alone (`askDialog` adds prompts, the opposite of the complaint); a decider of the mod's own (against Amendment 1). The upstream report (option D) waits for the owner.
- **The Bash guidance goes into the refusal of a Bash `ask`, not into the codemode description**: the description line put the description at 2231 characters against `DESCRIPTION_CAP` (2048, `hooks/describe.ts`), the size near which the engine caps a description (issue 0015). The guidance now shows exactly when a Bash call is refused. Not taken: raising the cap (the engine may cut the text); cutting other description lines to make room.
- **The Bash rewrite sentence stops advising `git -C`** (0.11.1, 2026-11-29): se-configs PR #268 removed every allow rule that covers `git -C`, because a wildcard there also matches `git -C x -c core.fsmonitor=<program> status`, which runs a program; the hint now says to run git in the session's directory without `-C`. Not taken: keeping `git -C` (it now leads to another refusal).

### Acceptance

- C1: a test pins the refusal text for an `ask` verdict on a built-in tool and on an MCP tool.
- C2: a test pins the Bash rewrite sentence on a Bash `ask` refusal and its absence on other tools; the description stays byte-identical and within its cap.
- C3: `npm test`, `claude plugin test .` and `se-gates check` pass.

### Outcome

A nested call refused on an `ask` verdict with no dialog host now ends its error with a hint: it did not run, and the same call may be made directly outside codemode where the session's permission mode decides it. An MCP tool (name starting `mcp__`) first gets a ToolSearch `select:<tool name>` step; a Bash call also gets one sentence on rewriting the command (in 0.11.0: with absolute paths and `git -C <dir>` as one command without pipes or redirections; since 0.11.1: as one command without `cd`, pipes or redirections, with absolute paths, and with git run in the session's directory without `-C`). Deny, a failing check, a user refusal and a dismissed dialog keep their texts. The codemode description is unchanged (it stays under its 2048 cap), so the Bash guidance rides in the refusal. Tests: `claude plugin test .` 276 pass, 0 fail; `npm test` 402 pass, 0 fail.
