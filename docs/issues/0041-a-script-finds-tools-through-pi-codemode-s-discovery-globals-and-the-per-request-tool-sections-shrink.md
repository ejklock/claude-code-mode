---
type: Issue
title: A script finds tools through pi-codemode's discovery globals and the per-request tool sections shrink
description: Scripts get the discovery globals of pi-codemode (api, searchTools) to find tools by intent, so the tool sections sent on every request can shrink; the owner asked for it after the 1.10.0 reading.
status: open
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
- **Open, for the owner before any code**: whether `codemodeSection` and `CODEMODE_DESCRIPTION` replace the mod's own description and section selection (less custom code, Pi's wording, a description every session reads changes whole), or the mod keeps its texts and only adds the discovery globals and one line about `api()`.

### Acceptance

- A1 — Inside a script, `api({ query })` answers tools ranked for the query from the session's connected tools, and `api('<namespace>')` lists that namespace's tools.
- A2 — The codemode tool tells the model about `api()`, and the tool's own description stays within `DESCRIPTION_CAP`.
- A3 — The `code` description with the measured set of servers is smaller than before, by the recorded number.
- A4 — `npm run typecheck`, `npm test`, `claude plugin test .`, `se-gates check` and `living-docs check docs` pass.

### Plan

Approach: first a measurement, no code: the size of the `code` description today with the owner's usual servers, and whether any mods API call gives a tool's input schema (read from the installed declarations). Then the open decision goes to the owner with the numbers, and the slices are written after the answer.
