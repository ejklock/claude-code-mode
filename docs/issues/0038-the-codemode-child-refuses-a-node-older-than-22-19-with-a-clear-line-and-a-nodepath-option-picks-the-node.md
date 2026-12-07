---
type: Issue
title: The codemode child refuses a node older than 22.19 with a clear line and a nodePath option picks the node
description: A plain-JavaScript launcher checks the running Node.js before importing the child, and the nodePath plugin option names the node that starts it.
status: open
timestamp: 2026-12-07T12:40:24Z
---

## 0038. The codemode child refuses a node older than 22.19 with a clear line and a nodePath option picks the node

The bridge spawned `node child/main.ts`, so the first `node` on the session's `PATH` ran the child. In a project whose version manager puts Node 18.20.0 first, the run failed with `TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"`: `child/main.ts` relies on type stripping, which `package.json` `engines` (`>=22.19`) promises but npm enforces only at install, never at spawn.

### Scope

Included: `child/launch.mjs`, a plain-JavaScript entry that reads `process.versions.node` and `process.execPath`, and either imports `child/main.ts` or writes one line to stderr and exits 1; `child/node-version.mjs`, the one place that holds the minimum and the rule; the plugin option `nodePath`, the command that starts the child; the README requirement and option text.

Excluded: `child/main.ts` and the child protocol, `install.sh` (it keeps its own inline check), any search for a newer node on the host.

### Decision

- **A launcher checks the version before the child loads** (owner, 2026-12-07). At or above 22.19 it imports `main.ts`; below, it writes one line naming the required version, the version and path found and the `nodePath` option, and exits 1. A child that exits non-zero already reaches the model with its stderr tail, so the bridge needs no change for the message. The comparison is MAJOR.MINOR, as `install.sh` does; a version it cannot read counts as too old. Not taken: the `semver` package (a dependency for two numbers, and the launcher must run before anything loads); `--experimental-strip-types` (absent before 22.6); the hook runtime's own `process.execPath` (the hooks run inside Claude Code, not a Node we control, an inference).
- **An explicit `nodePath` option picks the node** instead of probing nvm, fnm, volta or Homebrew directories. A blank value means `node` from `PATH`. The bridge still spawns only through the host.
- **Deferred:** a Node single-executable application that carries its own runtime, and a Rust core for the child. Either would remove the dependency on a host Node, at the cost of a build and release pipeline for the child; neither is needed to stop this failure.

### Acceptance

- A1 — When the node that starts the child is older than 22.19, the codemode run fails with one line naming the required version, the version and path found, and the `nodePath` option, instead of `ERR_UNKNOWN_FILE_EXTENSION`.
- A2 — With a node at or above 22.19 the child runs scripts as before.
- A3 — The plugin option `nodePath`, when set, is the command that starts the child; unset or blank, `node` from `PATH` starts it.
