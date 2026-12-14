---
type: Issue
title: A script's call to a tool of an MCP server still connecting waits for the server instead of failing as an unknown tool
description: A nested call to a tool of an MCP server that is still connecting waits for it through pi-codemode's pending namespaces instead of failing, as the owner asked after the 1.10.0 reading.
status: open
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
- **The route left, to prove before the slices are written**: declare one pending namespace that covers every MCP tool name (`pendingNamespaceOf` matches a namespace followed by `__`, so `mcp` would cover `mcp__<server>__<tool>`; an inference from the 1.10.0 declarations until a script proves it), and have the mod poll `$.tool.list` for the called tool.
- **Open, for the owner with the proof in hand**: how long a call to a tool that is not listed waits. Today a misspelt MCP tool name fails at once; with a wait as long as the script's deadline (120 seconds) it would hang the script instead, so the wait needs a bound of its own.

### Acceptance

- A1 — A script that calls a tool of a server which connects during the run gets that tool's result.
- A2 — A script that calls a tool of a server which does not connect before the deadline gets a rejection naming the server, and the failure ledger lists the call.
- A3 — A hidden server (the `mcpHidden` setting) stays unreachable through a pending call.
- A4 — `npm run typecheck`, `npm test`, `claude plugin test .`, `se-gates check` and `living-docs check docs` pass.

### Plan

Approach: first the verification named in the Decision, read from the installed declarations and proved by one headless run with a slow-starting test MCP server. The slices are written after it.
