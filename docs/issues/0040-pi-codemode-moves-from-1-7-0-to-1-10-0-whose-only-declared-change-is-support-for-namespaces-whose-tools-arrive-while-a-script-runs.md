---
type: Issue
title: pi-codemode moves from 1.7.0 to 1.10.0, whose only declared change is support for namespaces whose tools arrive while a script runs
description: The exact pin moves to 1.10.0 in its own change, on the owner's request; the declaration diff from 1.7.0 is recorded and is additive.
status: closed
timestamp: 2026-12-14T02:54:06Z
---

## 0040. pi-codemode moves from 1.7.0 to 1.10.0, whose only declared change is support for namespaces whose tools arrive while a script runs

The exact pin of `@earendil-works/pi-codemode` moves from 1.7.0 to 1.10.0, the latest on 2026-12-13 (published 2026-12-11), as its own change (hard rule 2), on the owner's request of 2026-12-13. Read the same day from the two packages (`npm pack` of 1.10.0, then `diff` of `dist` against the installed 1.7.0):
- Added: `pendingNamespaces` and `executePending` on the sandbox and execute options, for tools of a namespace that arrive while a script runs (an MCP server still connecting); the exports `comparableName`, `findToolNamed`, `pendingNamespaceOf` and `describeToolOutput`; the modules `names`, `discovery` and `ranking`.
- Moved: `toCodemodeIdentifier` from `identifier.js` to `names.js`; the package root still exports it.
- Removed: nothing from `types.d.ts` or the root exports.
- Unchanged: the dependency `quickjs-wasi` 3.6.2 and the engine `node >=22.19.0`.
- Grown: `runtime/prelude-source.js` from 521 to 619 lines, `runtime/execution.js` from 493 to 507, `declarations.js` from 331 to 405.

The mod imports only `CodemodeSandbox`, `CodemodeResult` and `CodemodeTool` (`child/main.ts`) and `toCodemodeIdentifier` (two specs), so no source file should change (an inference until the acceptance commands run).

### Scope

Included:
- The pin in `package.json` and the lockfile at 1.10.0.
- Any test or source change the new runtime forces, named in the Outcome.

Out:
- Adopting `pendingNamespaces` or `executePending`: the mod lists the connected MCP tools before each run and has no use for them yet.
- The mod's version and a release.

### Decision

- **Its own issue and commit, on the branch `feat/ek-nested-bash-verdicts`**, after the three slices of issue [0039](0039-the-bridge-drops-git-c-to-the-session-s-directory-the-bash-guidance-names-the-real-refusal-reasons-and-a-script-reads-the-bash-tool-s-tmpdir.md): the owner asked for it inside that front, and the front's worktree is the one checkout with the work in progress. Not taken: a second branch from `main`, which would run the suite without the new `TMPDIR` global that depends on the runtime's prelude.
- 1.10.0, the latest at the time of writing. Not taken: 1.9.1, which is three days older and has no known advantage.

### Acceptance

- A1 — `package.json` and `package-lock.json` name `@earendil-works/pi-codemode` 1.10.0 exactly, and `npm ci` installs it.
- A2 — `npm run typecheck`, `npm test` (the exact-pin check and the identifier oracle included) and `claude plugin test .` pass on 1.10.0.
- A3 — `node scripts/e2e.ts` on 1.10.0 fails no check that passes on 1.7.0.
- A4 — `se-gates check` and `living-docs check docs` pass.

### Outcome

The pin moved in `d003067`, merged into `main` in `43efb6b` (pull request 34), with no source change. On 1.10.0: `npm run typecheck` exit 0; `npm test` 464 pass, 0 fail (the exact-pin check and the identifier oracle included); `claude plugin test .` 412 pass, 0 fail; `se-gates check` exit 0.

A3: one run of `node scripts/e2e.ts` on 1.10.0 (2026-12-14) passed 61 checks and failed 2, both in the scenario `mcp arguments loaded`: "ToolSearch with the full name came before the first codemode call of the tool" and "the script called the tool by its identifier". In that run the model wrote `tools["mcp__fake-store__seal_record"]` without a ToolSearch first, and the call answered. A probe of both runtimes on 2026-12-14 (one script per version, a tool named `mcp__fake-store__seal_record`) shows that this script behaves the same on 1.7.0 and on 1.10.0: the call by the original name in brackets runs on both, as does the call by the identifier. So the two checks failed on what the model chose to write, which the runtime version does not change, and the pin is not their cause. The scenario's dependence on the model's choice belongs to issue [0030](0030-the-headless-mcp-checks-judge-the-mod-not-the-model-choices-and-pass-twice-in-a-row.md); a full headless run on 1.7.0 was not made.

One behavior is new on 1.10.0, seen in the same probe: a tool is also found by another spelling of its name (`tools.mcp__fakeStore__sealRecord` runs the tool above; on 1.7.0 it fails with "does not exist. Did you mean …").
