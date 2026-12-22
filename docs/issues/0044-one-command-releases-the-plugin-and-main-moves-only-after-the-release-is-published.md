---
type: Issue
title: One command releases the plugin, and main moves only after the release is published
description: One local command replaces the hand-made version bump, its pull request and the tag; the release workflow checks the tagged commit instead of running the tests again.
status: closed
timestamp: 2026-12-22T02:36:28Z
---

## 0044. One command releases the plugin, and main moves only after the release is published

### Scope

**In:** one command, `scripts/release.sh patch|minor|major`, that takes `main` from tested to published; a release workflow that does not run again the tests CI already ran; fewer places that hold the version.

**Out:** a changelog file (GitHub generates the notes from the pull requests); releases started from the GitHub site; moving the version out of the two shims.

### Decision

- **Asked by the owner on 2026-12-21**: the release process is clumsy. Found the same day, on 0.16.0: the version was changed by hand in 11 files, in a pull request that held nothing else; the same tree ran the same tests on the pull request, on `main` and in the release workflow; the tag was pushed by hand; and between the merge and the publication `main` pinned binaries that did not exist yet.
- **Decided by the owner on 2026-12-21**: one local command and no pull request. The command commits the version as the owner, pushes only the tag, and moves `main` once the release is published, so a release that fails leaves `main` as it was. Not taken: the same command with a pull request (keeps the window in which `main` pins missing binaries); a button in GitHub Actions (the commit would be the bot's, against the project's authorship rule, and Actions would need to write to `main`).
- **Chosen by the session on 2026-12-21**: the command works in a temporary git worktree of `origin/main`, so it neither needs a clean checkout nor changes the caller's branch.
- **Chosen by the session on 2026-12-21**: the release workflow replaces its test steps with `scripts/check-release-commit.sh`: the tagged commit changes nothing but the version, its parent is on `main`, and CI succeeded for that parent. A tag pushed by hand on an untested commit is refused by the same check.
- **Chosen by the session on 2026-12-21**: the README status line and the plugin tests no longer hold the version. The two shims keep their pinned line, because it decides what an install downloads and trusts, and `scripts/check-version.sh` already compares it.
- **Review round 1, 2026-12-21: changes requested (4 blocking, 3 normal, 3 nits), all taken.** The first check compared lists of changed lines, so a line that moved inside a file, or to another file, passed; and an API error or an interruption during the wait could say "not published" about a release that was, or say nothing.
- **Chosen by the session on 2026-12-21, after that review**: `scripts/release-version.ts` is the one place that knows the nine files and the lines that hold the version. The release writes with it, and the check builds each file from the parent commit with it and compares the bytes; any other changed file refuses. It writes the lock files the same as npm and cargo do (compared byte by byte), so the release needs neither.
- **Chosen by the session on 2026-12-21, after that review**: whether a release is published is read from the release, never from its run, and lost readings are read again. "Not published" and the command that deletes the release are printed only when the run ended and the release is not public; otherwise the command says that it does not know. `scripts/release.sh --resume vX.Y.Z` goes on from a pushed tag, and every stop after the push names it.
- **Review round 2, 2026-12-21: approved (3 normal, 4 nits), all taken with a test each where one applies**: an interruption during the push of the tag names `--resume`; `--resume` reads the tag from origin, so an annotated tag or another local one works; it pushes nothing when `main` already holds the release; a moved submodule is a change. Not verified: bash 3.2 on macOS. The whole path on GitHub is proved only by the next release, so this issue stays open until then.

### Acceptance

- A1: `scripts/release.sh minor` on a green `main` pushes a tag on a commit that changes only the version, and `main` moves to that commit only after the release is published.
- A2: when CI is not green, the tag exists or the release run fails, the command exits 1 with a line that says what to do, and `main` on the remote is unchanged.
- A3: `scripts/release.sh --dry-run minor` prints the version change and pushes nothing.
- A4: the release workflow refuses a tagged commit that changes anything but the version, whose parent is not on `main`, or whose parent has no successful CI run.

### Outcome

Released 0.16.1 on 2026-12-22 with `bash scripts/release.sh patch`, the first real release made by the command.

- A1: tag `v0.16.1` is on commit `82a05e2`, whose parent `6e68384` had green CI and which changes only the version, in 9 files. The command exited 0 with `main` at that commit after the release was published with its 12 assets; the release run took 1 min 33 s.
- A2 and A4: proved by `test/node/release.spec.ts`, not by a real failure on GitHub.
- A3: `bash scripts/release.sh --dry-run patch` printed the nine version changes before the release.

Not verified: the command on macOS bash 3.2.
