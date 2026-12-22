---
type: Issue
title: A launcher that disappears during a session is refused with the line that says how to install it
description: When the confinement launcher is removed after a session found it, the next script fails with a raw ENOENT of the spawn instead of the refusal that names the install command.
status: closed
timestamp: 2026-12-22T09:07:41Z
---

## 0046. A launcher that disappears during a session is refused with the line that says how to install it

### Scope

**In:** the message of the one run that starts after the launcher found earlier in the session is gone.

**Out:** installing the launcher from inside a run; macOS, which has no launcher.

### Decision

- **Found on 2026-12-22** while testing 0.16.0 in a live session: after `~/.local/share/codemode-launcher` was moved away, the next script answered `the codemode child could not run: codemode: $.process.spawn(…/codemode-launcher) failed to start: ENOENT: no such file or directory`. No child ran, so the confinement held; only the message was wrong.
- **Cause**: the session keeps the launcher it found (`hooks/launcher.ts`), and `readChild` in `hooks/bridge.ts` recorded the engine's error as it was. It dropped the kept launcher, so only the run after that one gave the full refusal.
- **Chosen by the session on 2026-12-22**: when a confined child cannot start, the bridge looks the launcher up again at once. None found gives the usual refusal, or the line that says to retry while an install is under way; one that is there, or a lookup that fails or does not answer in 10 seconds, leaves the error of the start. Not taken: starting the script again when another launcher is found, because the next run does that.

### Acceptance

- A1: with a launcher found by an earlier run and then removed, the next script is refused with the line that names `bin/codemode-launcher-shim install`, and no child starts unconfined; proved by a test.
- A2: a launcher that is there and fails to start for another reason still shows that reason.

### Outcome

Fixed on 2026-12-22 and released in 0.16.2 the same day.

- A1: plugin tests 632 of 632, five of which failed before the change. In a throwaway headless session (Claude Code 2.1.354) whose launcher was deleted after the first script, the second script answered `codemode refused the script: the confinement launcher is not installed […] Install it with` and the command, and so did the third.
- A2: a launcher that is there and fails with `ENOENT` or `EACCES` still shows that error, and the next run starts it again; proved by tests.
