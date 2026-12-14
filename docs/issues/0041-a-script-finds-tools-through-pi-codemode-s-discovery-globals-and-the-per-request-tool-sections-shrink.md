---
type: Issue
title: A script finds tools through pi-codemode's discovery globals and the per-request tool sections shrink
description: Scripts get the discovery globals of pi-codemode (api, searchTools) to find tools by intent, so the tool sections sent on every request can shrink; the owner asked for it after the 1.10.0 reading.
status: closed
timestamp: 2026-12-14T03:00:23Z
---

## 0041. A script finds tools through pi-codemode's discovery globals and the per-request tool sections shrink

Since 1.8.0, `@earendil-works/pi-codemode` ships tool discovery (`@earendil-works/pi-codemode/discovery`, read from the 1.10.0 package on 2026-12-13): the script globals `api()`, `searchTools()`, `describeTool()` and `describeNamespace()` answered by `discover(catalog, global, args)` over a catalog of tools and namespaces, ranked by BM25 (`searchCatalog`), and `codemodeSection(catalog, budget, inline?)`, which renders the prompt section of tools and namespaces within a token budget. Today the mod lists every connected MCP tool in the `code` property's description on each request, with a selection of its own (`hooks/describe.ts`, `selectSections`, `renderSections`), and a script finds a tool by scanning `ALL_TOOLS`. The owner asked on 2026-12-13 to bring discovery in. Follows [issue 0040](0040-pi-codemode-moves-from-1-7-0-to-1-10-0-whose-only-declared-change-is-support-for-namespaces-whose-tools-arrive-while-a-script-runs.md), which moves the pin.

### Scope

Included:
- A script finds tools through the discovery globals: `api({ query: 'jira comment' })` answers the matching tools, `api('mcp__jira')` a namespace.
- The model is told about `api()` where it reads the codemode tool, and the per-request tool sections shrink to what discovery does not replace.
- A before and after number: the characters of the `code` description with the session's usual MCP servers connected.

Out:
- Tool parameters inside `api()` answers: the engine's `$.tool.list` gives each tool's name and description only (`ToolInfo`, `.claude-plugin/types/claude-code/index.d.ts`), so the ToolSearch `select:<name>` step stays until the engine gives more.
- Pending namespaces: [issue 0042](0042-a-script-s-call-to-a-tool-of-an-mcp-server-still-connecting-waits-for-the-server-instead-of-failing-as-an-unknown-tool.md).

### Decision

- Opened on the owner's request, 2026-12-13 ("both features"), after the reading of the 1.10.0 package.
- **Verified on 2026-12-14, from the installed declarations (Claude Code 2.1.340)**: no mods API call gives a tool's input schema at run time. `ToolInfo` holds `name`, `description` and `mcp`; `inputSchema` appears only as what `$.tool.register` takes; `.claude-plugin/types/claude-code-mcp/index.d.ts` carries MCP tool inputs as static types written when the mod is saved, and is empty here. So `api()` can answer names and descriptions, not parameters, and the ToolSearch `select:<name>` step stays.
- **Measured on 2026-12-14 with a probe of the 1.10.0 runtime** (a catalog of names and descriptions only): `api({ query: 'post a jira comment' })` answers the matching tools best first, each as its description and `tools.<name>(args: unknown): Promise<unknown>`; `api('jira')` lists the namespace `mcp__jira`; `codemodeSection(catalog, 0)` renders the built-in tool names and one line per namespace, and with a budget it adds one block per tool. `CODEMODE_DESCRIPTION` is 989 characters and tells the model about `store()`, `load()`, `image()`, an `// @options` first line and JSON results, none of which the mod offers, and nothing about ToolSearch.
- **Measured in one owner session on 2026-12-14**: 25 MCP tools of 9 servers were connected, with 7,147 characters of descriptions; the mod's sections for them fill its 3,000-token budget in the `code` description of every request.
- **Decided by the owner on 2026-12-14**: the mod keeps its own description texts, adds the discovery globals with one line about `api()`, and replaces the per-tool MCP sections of the `code` description by an index of one line per MCP server. Not taken: adding `api()` only and leaving the per-tool sections (no size gain); adopting `CODEMODE_DESCRIPTION` and `codemodeSection` whole (the text promises `store()`, `load()`, `image()` and `// @options`, which the mod does not offer, and drops the ToolSearch step).
- **The index line, chosen by the session on 2026-12-14**: after the built-in sections the `code` description holds one line per MCP server, servers and tools sorted by name, as "- `mcp__jira` (2 tools): `jira_read`, `jira_write`", so the model can form a tool's full name for ToolSearch without a call to `api()`. A line whose names do not fit what is left of the sections budget is written as the server and its count only, and that short form is always written. No MCP tool's description stays in the `code` description; `api()` answers it.

### Acceptance

- A1 — Inside a script, `api({ query })` answers tools ranked for the query from the session's connected tools, and `api('<namespace>')` lists that namespace's tools.
- A2 — The codemode tool tells the model about `api()`, and the tool's own description stays within `DESCRIPTION_CAP`.
- A3 — The `code` description with the measured set of servers is smaller than before, by the recorded number.
- A4 — `npm run typecheck`, `npm test`, `claude plugin test .`, `se-gates check` and `living-docs check docs` pass.

### Plan

Approach: the child builds one discovery catalog per run from the tools it already declares (the built-ins and the run's MCP tools, one namespace per MCP server) and hands the runtime the four discovery globals, answered by the package's `discover`. The `code` description then drops the per-tool MCP sections for one line per server, and the tool's own description says how to find a tool.

- S1: inside a script, `api()`, `searchTools()`, `describeTool()` and `describeNamespace()` answer from the run's tools | files: child/main.ts, shared/protocol.ts, test/node/child.spec.ts | after: none
- S2: the codemode tool tells the model about `api()`, and the `code` description lists each MCP server on one line instead of one section per tool | files: hooks/describe.ts, test/node/invariants.spec.ts, test/codemode.test.ts, README.md | after: S1

### Outcome

Delivered in `2dcf81a`. Inside a script `api()`, `searchTools()`, `describeTool()` and `describeNamespace()` answer from the tools the run declares, with one namespace per MCP server; the tool's description names `api()`; the `code` description lists each MCP server on one line instead of one section per MCP tool.

A3, measured on 2026-12-14 with the 25 MCP tools of 9 servers of one owner session: the `code` description went from 12,369 to 2,670 characters (9,699 fewer), and the tool's own description from 2,008 to 2,018 of a cap of 2,048.

Proofs on the final tree: `npm test` 482 pass, `claude plugin test .` 440 pass, `npm run typecheck` and `se-gates check` exit 0, `living-docs check docs` ok. One full run of `node scripts/e2e.ts` on 2026-12-14 passed 66 checks, with the four checks of `mcp arguments loaded` among them, although the model no longer reads a per-tool line; its three failed checks were all of `TMPDIR the Bash tool`, launched from a shell with no `TMPDIR`, and that scenario passed its four checks when run again with `TMPDIR` set.

Not covered: `api()` answers no parameters for an MCP tool, since the engine gives none, so the ToolSearch step stays.
