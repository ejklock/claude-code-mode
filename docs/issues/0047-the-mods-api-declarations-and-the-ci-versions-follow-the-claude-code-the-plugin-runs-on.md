---
type: Issue
title: The mods API declarations and the CI versions follow the Claude Code the plugin runs on
description: The committed declarations were 63 builds behind the installed Claude Code and CI tested only the oldest build; both now follow 2.1.354, CI keeps 2.1.291 too, and a check holds them together.
status: closed
timestamp: 2026-12-22T10:29:16Z
---

## 0047. The mods API declarations and the CI versions follow the Claude Code the plugin runs on

### Scope

**In:** the committed declarations of the mods API (`.claude-plugin/types`), the tests that no longer compile against them, and the Claude Code versions CI runs the plugin tests on.

**Out:** declaring the fields `$.tool.register` takes now (`isDestructive`, `runsCode`, `title` and others), which is [issue 0016](0016-the-codemode-tool-declares-the-four-mcp-tool-hints-once-the-mods-api-takes-them-and-a-check-tells-the-day-it-does.md); raising the oldest version the README names.

### Decision

- **Found on 2026-12-22** while releasing 0.16.3. The committed declarations were written by 2.1.291 and the owner runs 2.1.354. An interactive session that loads the plugin from the working tree rewrites them, and `npm run typecheck` then fails in six places of `test/codemode.test.ts`. The other way round, a render test passed on 2.1.354 and failed in 6 of 6 runs on 2.1.291, the only version CI used, so the failure was seen only after the push.
- **Asked by the owner on 2026-12-22**: go on with the update.
- **Chosen by the session on 2026-12-22**: the declarations are the ones 2.1.354 writes, and CI validates and tests the plugin on two versions, 2.1.291 (the oldest the README names) and 2.1.354. Not taken: 2.1.354 alone, which would leave the README's oldest version unproved; the `latest` tag, which would make CI fail with no change in the repository.
- **Chosen by the session on 2026-12-22**: a check in the invariants spec compares the version in the first line of the declarations with the newest one CI names, so the two move together.
- **Chosen by the session on 2026-12-22**: the quality gate skips `.claude-plugin/types` (`se-gates.config.json`, with the reason). It reported duplicated blocks and comment shapes in the two files Claude Code writes whole. A finding planted in another file still fails it.

### Acceptance

- A1: `npm run typecheck` passes with the declarations of 2.1.354.
- A2: the plugin tests pass on 2.1.291 and on 2.1.354, and CI runs both.
- A3: declarations written by a version other than the newest in CI fail the invariants spec, with a message that names both versions.
