---
type: Issue
title: A launcher that disappears during a session is refused with the line that says how to install it
description: When the confinement launcher is removed after a session found it, the next script fails with a raw ENOENT of the spawn instead of the refusal that names the install command.
status: open
timestamp: 2026-12-22T09:07:41Z
---

## 0046. A launcher that disappears during a session is refused with the line that says how to install it

### Scope

**In:** the message of the one run that starts after the launcher found earlier in the session is gone.

**Out:** installing the launcher from inside a run; macOS, which has no launcher.

### Decision

- **Found on 2026-12-22** while testing 0.16.0 in a live session: after `~/.local/share/codemode-launcher` was moved away, the next script answered `the codemode child could not run: codemode: $.process.spawn(…/codemode-launcher) failed to start: ENOENT: no such file or directory`. No child ran, so the confinement held; only the message is wrong.
- **Cause, read in the code**: the session keeps the launcher it found (`hooks/launcher.ts`), and `readChild` in `hooks/bridge.ts` records the engine's error as it is. It also drops the kept launcher, so the run after that one should look it up again and give the full refusal; that second run was not tried.

### Acceptance

- A1: with a launcher found by an earlier run and then removed, the next script is refused with the line that names `bin/codemode-launcher-shim install`, and no child starts unconfined; proved by a test.
- A2: a launcher that is there and fails to start for another reason still shows that reason.
