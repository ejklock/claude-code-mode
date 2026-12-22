---
type: Issue
title: The first script of a session starts without a hidden Bash call, and nested calls do not wait for the progress drawing
description: A hidden TMPDIR read cost seconds on the first script and is now made only on use; the progress drawing has one writer per run, so parallel calls no longer compete or wait for it.
status: closed
timestamp: 2026-12-22T03:29:03Z
---

## 0045. The first script of a session starts without a hidden Bash call, and nested calls do not wait for the progress drawing

### Scope

**In:** the time the plugin adds before the first script of a session and around each nested call; a record of what costs time outside the plugin.

**Out:** the cost of Claude Code's own Bash sandbox and tool engine; the owner's hooks and the se-guard and secret-mask plugins, which live in other repositories; turning the sandbox off.

### Decision

- **Asked by the owner on 2026-12-22**: find out why codemode feels slow, with the hooks of the Claude profiles included.
- **Decided by the owner on 2026-12-22**: S1, the `TMPDIR` read only for a script that uses it; the hooks and the progress drawing stay for later.
- **Chosen by the session on 2026-12-22**: "uses it" is the script's text containing `TMPDIR`. A script that only writes `$TMPDIR` in a shell command still pays for the read, which is harmless; one that builds or escapes the name gets `undefined` until another script of the session makes the read. A value the session already has goes to every script, as before.
- **S1 implemented on 2026-12-22**: plugin tests 628 of 628, the `TMPDIR the Bash tool` scenario of `scripts/e2e.ts` 4 of 4. First script of a fresh session with two Reads, released 0.16.0 against the change, alternating at a load average of about 25: 5422 against 715 ms, 6007 against 1230 ms, 9606 against 812 ms (A1 and A2 hold).
- **S1 released in 0.16.1 on 2026-12-22**: three fresh sessions with the installed plugin ran the same script in 365, 368 and 739 ms.
- **Decided by the owner on 2026-12-22**: S2 is accepted by counting, and the wall time only has to be no slower. The rule before asked for a gain on a quiet machine; this machine is never quiet, and the count of tries does not depend on its load.
- **S2 design, chosen by the session on 2026-12-22 after a review of the plan**: `publish` is a versioned `update` on one key, tried again when another write came first, so the parallel calls of a run competed with each other. Now each run has one writer, which keeps the run in memory: no nested call waits for the drawing, one write is under way at a time, and what changes meanwhile goes into the next one. The end of the run waits for the last write, at most 2 seconds, so the result is first drawn with the whole run. A time the clock refuses, or a script too long to measure, leaves that event undrawn and never reaches the script.

### Measured on 2026-12-22

Plugin 0.16.0, Claude Code 2.1.354, Node 26.10.0, Linux 7.0.0-48, 14 cores, model Haiku. The machine was busy (load average 11 to 50), so absolute times are high and only arms measured in the same round compare. Step times come from a scratch copy of the plugin with timers around `$.tool.check`, `$.tool.call`, the state update and the answer's post; the copy and its scripts were session only.

**The first script of a session waits for a Bash call the plugin makes.** `sessionTmpdir` in `hooks/bridge.ts` runs `printenv TMPDIR` through the Bash tool before it starts the child. As the first Bash call of the session, it pays for Claude Code's shell snapshot (the whole `.zshrc`, 2.3 to 4.4 s) and then for the sandbox.

| Whole first script, two Reads | Round 1 | Round 2 | Round 3 |
|---|---|---|---|
| as released | 11072 ms | 11676 ms | 6271 ms |
| `TMPDIR` read only when the script's text contains `TMPDIR` | 2361 ms | 818 ms | 782 ms |

In the transcripts of the last 21 days, 97 of 1833 scripts contain `TMPDIR`, and 17 of 66 sessions with codemode have such a script. The snapshot is not avoided in a session that uses Bash later: its first Bash call pays for it then.

**The sandbox is about 90% of a nested Bash call.** A nested `echo` took 716 to 776 ms with the owner's settings, 68 to 87 ms without the sandbox, and 36 to 43 ms with neither the sandbox nor the user's plugins and hooks. bubblewrap makes 152 mounts per command, at about 2.8 ms each measured apart (12 ms with no extra mount, 435 ms with 150); five at once took 1488 ms.

**Hooks add tens of milliseconds, not seconds.** Claude Code runs the hooks of one event in parallel, so the wait is the slowest hook and the processor pays for all. For Bash, medians of 12 rounds: se-guard before the call 46 ms; after it clean-merged-worktrees 28 ms, coder-round 72 ms, secret-mask 59 ms, the three together 92 ms (235 ms for five calls at once). One native binary alone, the lower bound of a single dispatcher: 23 ms (60 ms). The profiles bd, klock and pa share the main settings file; nike has its own.

**The parallel calls of a run compete to draw their progress.** Real sessions of 0.16.2 and of S2, 30 Reads per script. "History" starts with 20 runs of 5 calls in the state.

| Script | Publishes, 0.16.2 | Tries, 0.16.2 | Written, 0.16.2 | Publishes, S2 | Tries, S2 | Written, S2 |
|---|---|---|---|---|---|---|
| parallel | 62 | 489 | 2156 KB | 8 | 8 | 25 KB |
| parallel, with history | 62 | 565 | 7971 KB | 10 | 10 | 150 KB |
| in sequence | 62 | 62 | 168 KB | 62 | 62 | 168 KB |

An earlier parallel run of the released code took 670 tries and 2025 KB. One `update` takes 0.8 ms with one run of 5 calls in the state, 1.8 ms with 20 runs of 5, and 21 ms with 20 runs of 100, the most the limits allow. A write in flight when the tool call returned, and one started 300 ms after it, both landed.

**S2 was not slower.** Ten alternating pairs of sessions at a load of 15 to 20, each session's figure the median of four rounds of 30 parallel Reads: median 601 ms for 0.16.2 and 497 ms for S2, median paired difference -148 ms (from -503 to +319 ms), S2 faster in 8 of 10. The two-sided sign test gives p = 0.11, so the gain in time is likely but not proved.

**Reads in parallel follow the machine's load.** Ten took 142 to 226 ms in fresh headless sessions at a load of about 15, and 589 to 823 ms at 28 to 47.

### Hypotheses refuted

- The `**/` deny rules make the sandbox slow: without them the times stayed inside the noise.
- The terminal interface makes parallel Reads slow: in the same rounds, sessions without it were as slow or slower (609 to 1181 ms against 262 to 721 ms).

### Open

- A long session (this one, forked) took 230 to 487 ms for ten Reads against 192 to 226 ms in one fresh run; the load was not controlled.

### Plan

- S1: the bridge reads `TMPDIR` only for a script whose text contains `TMPDIR` | files: hooks/bridge.ts, test/codemode.test.ts | after: none
- S2: progress is drawn without the call waiting for it, and changes that arrive together are one update; kept only if the tries equal the publishes and the wall time is not slower | files: hooks/bridge.ts, test/codemode.test.ts | after: S1

### Acceptance

- A1: a script without `TMPDIR` makes no Bash call of the plugin's own, and one with it still gets the session's directory, both proved by tests.
- A2: the first script of a fresh session that does not use `TMPDIR` is faster than the released version in every one of three alternating rounds.
- A3: in a real session, 30 parallel Reads make as many tries as publishes, at most 62 publishes, and write under 10% of the 2025 KB of the released version.
- A4: over ten alternating pairs of sessions, the median paired difference in wall time is not slower than the released version.
- A5: in an interactive session the calls are drawn as running and then as settled, and the finished run is drawn whole.
