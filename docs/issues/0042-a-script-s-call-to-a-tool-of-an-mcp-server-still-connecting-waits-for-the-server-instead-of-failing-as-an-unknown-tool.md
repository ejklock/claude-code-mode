---
type: Issue
title: A script's call to a tool of an MCP server still connecting waits for the server instead of failing as an unknown tool
description: A nested call to a tool of an MCP server that is still connecting waits for it through pi-codemode's pending namespaces instead of failing, as the owner asked after the 1.10.0 reading.
status: closed
timestamp: 2026-12-14T03:00:23Z
---

## 0042. A script's call to a tool of an MCP server still connecting waits for the server instead of failing as an unknown tool

Since 1.10.0, `@earendil-works/pi-codemode` lets a host name namespaces whose tools may arrive while a script runs (`pendingNamespaces` and `executePending` on the sandbox options, read from the 1.10.0 package on 2026-12-13): a call such as `tools.mcp__docs__search(...)` to a namespace the script's tools lack goes to `executePending(name, args, context)` instead of throwing that the tool does not exist, and the host waits for the namespace's tools before it runs the call. Today the mod lists the connected MCP tools once before each run (`hooks/bridge.ts`, `connectedMcpTools`), so a script that starts while a server is still connecting fails on that server's tools. The owner asked on 2026-12-13 to bring this in. Follows [issue 0040](0040-pi-codemode-moves-from-1-7-0-to-1-10-0-whose-only-declared-change-is-support-for-namespaces-whose-tools-arrive-while-a-script-runs.md), which moves the pin.

### Scope

Included:
- A script's call to a tool of an MCP server that is still connecting waits for the server, within the script's deadline, and then runs through the same verdict and `$.tool.call` as any nested call.
- A call to a server that never connects, or to a tool the connected server does not have, fails with a message that says which.

Out:
- Tool discovery: [issue 0041](0041-a-script-finds-tools-through-pi-codemode-s-discovery-globals-and-the-per-request-tool-sections-shrink.md).
- Waiting beyond the script's deadline.

### Decision

- Opened on the owner's request, 2026-12-13 ("both features"), after the reading of the 1.10.0 package.
- **Verified on 2026-12-14, from the installed declarations (Claude Code 2.1.340)**: the mods API does not report MCP servers that are still connecting. `$.tool.list` names connected tools; `$.mcp` has only `call` (which hard rule 1 forbids) and `connect` (for servers of the plugin's own manifest). So the mod cannot name the pending servers up front.
- **One pending namespace `mcp` covers every MCP tool name** (proved on 2026-12-14 by a probe of the 1.10.0 runtime): with `pendingNamespaces: ['mcp']` and `executePending` passed to `sandbox.execute(code, options)`, a call to an unlisted `tools.mcp__late__search` goes to `executePending('mcp__late__search', args)` and resolves with its answer; a listed tool runs its own `execute` and never reaches `executePending`; an unlisted tool of a listed server (`mcp__fake_store__other`) and a misspelt name also go to `executePending`, whose rejection the script receives; a name outside the namespace (`tools.Nope`) fails at once as before. The options are read by `execute`, not by the sandbox's constructor. Not taken: one pending namespace per server, which needs the list the mods API does not give.
- **Decided by the owner on 2026-12-14**: a call to an MCP tool that is not listed waits at most 15 seconds for the tool to appear in `$.tool.list`, then fails with a message that says the server did not connect or the tool does not exist. A misspelt MCP tool name therefore fails after 15 seconds instead of at once. Not taken: 30 seconds; the script's whole deadline of 120 seconds (a misspelt name would hang the run).
- **Where the wait applies, chosen by the session on 2026-12-14**: the bridge waits only while no tool of the written name's server is listed. When that server already has a listed tool, a name it lacks is refused at once, since a misspelt name would otherwise cost the whole bound. Inference, not measured: a connected server's tools appear in `$.tool.list` together. The tool is looked up in the visible list only, by exact name and then by script identifier, so a hidden tool is never found.
- **Proved in a real headless session on 2026-12-14** (`node scripts/e2e.ts 'mcp late tool'`, Claude Code 2.1.340): `$.tool.list` changes while a script runs and `$.tool.call` accepts the late tool. A test MCP server listed its tool only after the script wrote a marker file and announced it with `notifications/tools/list_changed`; the script's call, made while the tool was not listed, answered with the tool's result. The run does not show that the bridge paused: the session may list the tool before the bridge's first read. The pauses and the 15-second bound are shown by the plugin tests only.
- **Names with more than one `__` after the server, chosen by the session on 2026-12-14 after review**: the immediate refusal applies only to a written name of the shape `mcp__<server>__<tool>` with no further `__`, because a server's own name may hold `__` and the engine gives no server field; any other name is waited for. Known limit, accepted: a listed tool whose name holds a further `__` is still read as a tool of the first segment when the bridge decides that a server is connected.
- **A run that has ended runs no pending call**: the bridge checks the run's end after every read of the tool list, so a tool found by a read that was in flight when the script ended is neither checked nor called.

### Acceptance

- A1 — A script that calls a tool of a server which connects during the run gets that tool's result.
- A2 — A script that calls a tool of a server which does not connect before the deadline gets a rejection naming the server, and the failure ledger lists the call.
- A3 — A hidden server (the `mcpHidden` setting) stays unreachable through a pending call.
- A4 — `npm run typecheck`, `npm test`, `claude plugin test .`, `se-gates check` and `living-docs check docs` pass.

### Plan

Approach: the child passes the runtime one pending namespace, `mcp`, whose calls go to the mod like any nested call. The bridge, on a call to an MCP tool name that is not in the run's list, reads the session's visible tools again until the name appears or 15 seconds pass, and only then runs the verdict and `$.tool.call`. A hidden tool never appears in that list, so it stays unreachable.

- S1: a script's call to an MCP tool that connects during the run gets the tool's result; one that does not appear within 15 seconds is rejected by name | files: child/main.ts, hooks/bridge.ts, test/node/child.spec.ts, test/codemode.test.ts, README.md | after: none (blocked by slice S1 of [issue 0041](0041-a-script-finds-tools-through-pi-codemode-s-discovery-globals-and-the-per-request-tool-sections-shrink.md), which edits the same child file)
- S2: one headless session with an MCP server that starts slowly shows a script's call to its tool answered | files: scripts/e2e.ts, test/fixtures | after: S1

### Outcome

Delivered in `2dcf81a` and `f7907fc`. A script's call to an MCP tool the run's list lacks waits up to 15 seconds for the session to list it and then runs under the same verdict and `$.tool.call` as any nested call; it is refused at once when its server is connected without it, after 15 seconds when it never appears, and never runs once the run has ended. A hidden tool is never found, since the lookup reads the visible list only.

Proofs on the final tree: `claude plugin test .` 440 pass (the pauses, the bound, the refusals, the hidden tool through the `mcpHidden` setting, a run that ends during a list read); `npm test` 482 pass; `npm run typecheck` and `se-gates check` exit 0. The headless scenario `mcp late tool` passed its six checks in three runs on 2026-12-14, the full run of `node scripts/e2e.ts` among them: a real session's tool list changes during a run and the late call is accepted.

Known limits, each in the Decision: the headless run does not show a pause of the bridge; a listed tool whose name holds a further `__` is read as a tool of the first server segment; a pending name in another spelling than the script identifier is not matched; each concurrent pending call reads the list on its own. A2 names the tool in the rejection, and the server only in the immediate refusal.
