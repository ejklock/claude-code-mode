import { EXPOSED_TOOLS, TOOL_SPECS, inert } from '../shared/protocol.ts'
import type { McpTool, ToolArg, ToolSpec } from '../shared/protocol.ts'

/** The line the system prompt carries so the model reaches for codemode unprompted. */
export const GUIDELINE =
  'Use codemode to read, search or edit several files in one pass, batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.'

/** The note Bash's description ends with, so multi-file reads and edits and data-processing scripts go to codemode instead of shell tools or inline python or node. */
export const BASH_NOTE =
  'To read or edit several files, process data, batch tool calls or filter large output with a script, use the codemode tool (JavaScript calling `tools.<name>(args)`) instead of cat, sed, or inline python or node in Bash. Keep Bash for running commands.'

/** How a script calls one tool, and what the call resolves to. */
export type ToolDoc = {
  name: string
  summary: string
  args: string
  resolves: string
}

function describeArg([name, arg]: [string, ToolArg]): string {
  return arg.note === undefined ? `\`${name}\`` : `\`${name}\` (${arg.note})`
}

function describeArgs(args: Record<string, ToolArg>): string {
  const entries = Object.entries(args)
  const required = entries.filter(([, arg]) => arg.isRequired).map(describeArg)
  const optional = entries.filter(([, arg]) => !arg.isRequired).map(describeArg)
  const optionalText = optional.length === 0 ? [] : [`optional ${optional.join(' and ')}`]
  return [...required, ...optionalText].join(', ')
}

/** One doc per tool in `names`, read from `specs`, the source the child declares its tools from. */
export function toolDocs(
  specs: Record<string, ToolSpec> = TOOL_SPECS,
  names: readonly string[] = EXPOSED_TOOLS,
): ToolDoc[] {
  return names.flatMap(name => {
    const spec = specs[name]
    return spec === undefined ? [] : [{ name, summary: spec.summary, args: describeArgs(spec.args), resolves: spec.resolves }]
  })
}

export const EXPOSED_DOCS: readonly ToolDoc[] = toolDocs()

const INTRO = [
  'Runs JavaScript that calls other tools. The input is raw JavaScript (not JSON, no code fence), run as an async function body in a sandbox: top-level `await` works. No Node, file system, network, or timers.',
  '- `await tools.<name>({ ...args })` resolves to the tool\'s text and rejects with an Error when the call fails or a permission rule refuses it; catch it to continue.',
  '- Only what the script prints comes back, so filter and combine results in the script.',
  '- A failed run lists the nested calls that already ran, so a retry redoes only what did not.',
  '- A call marked unknown may have taken effect: read the current state before redoing it.',
  '- A call marked read-only is safe to redo.',
  "- A script with writes prints each step as it completes, catches each item's failure apart, and passes an idempotency key when a tool takes one, derived from the data, never at random.",
  '- Prefer writes that are safe to repeat: overwrite, `mkdir -p`, upsert, check then act.',
  '- To search, run `rg` or `git grep` through Bash, print only the matches, then read only the files that matter.',
  '- Keep a handle a tool returns in a variable and pass it to the next call; never print it.',
].join('\n')

const GLOBALS = [
  'Globals:',
  '- `text(value)` and `console.log(...)` add output; non-strings are JSON-stringified. A top-level `return` ends the script, and its value is not sent back.',
  '- `exit()` ends the script successfully, keeping its output.',
  "- `await api('<server or tool name>')` or `await api({ query: 'what you want to do' })` answers the tools that match, with their descriptions; `ALL_TOOLS` lists them all.",
  '- Connected MCP tools are callable too, as `tools.<name>(args)` by their full `mcp__server__tool` name.',
  '- Before a first call to an MCP tool whose parameters are not already in your context, load them with ToolSearch `select:<full name>`, the original name and not the script identifier; when they are already in your context, call the tool without a ToolSearch.',
  "- The `code` parameter's description has one section per built-in tool and one line per MCP server.",
].join('\n')

/** The first line of the `code` property's description. */
const CODE_LEAD = 'The script to run.'

/** The line that opens the list of MCP servers. */
const SERVERS_LEAD =
  "MCP servers, one line each; a tool's full name is `<server>__<tool>`, and `await api('<server>')` describes a server's tools:"

function toolSection(doc: ToolDoc): string {
  return [
    `### \`${doc.name}\``,
    `${doc.summary} \`tools.${doc.name}(args)\` takes ${doc.args}, and resolves to ${doc.resolves}.`,
  ].join('\n')
}

/** The most characters of a tool's description the build sends to the model. */
export const DESCRIPTION_CAP = 2048

/** What the `code` description may cost, in estimated tokens (characters divided by four); a server line shrinks to its short form past it. */
export const SECTIONS_BUDGET = 3000
const CHARS_PER_TOKEN = 4

const costOf = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN)

/**
 * Splits `mcp__server__tool` at its second `__`: the server keeps its `mcp__` prefix
 * and the tool is the rest, empty when the name has no second `__`.
 */
function splitName(name: string): { server: string; tool: string } {
  const first = name.indexOf('__')
  const second = first === -1 ? -1 : name.indexOf('__', first + 2)
  return second === -1 ? { server: name, tool: '' } : { server: name.slice(0, second), tool: name.slice(second + 2) }
}

const byName = (a: string, b: string): number => a.localeCompare(b)

/** The tools of each server, servers and tools sorted by name, so the text depends on the set and not on the arrival order. */
function toolsByServer(mcpTools: readonly McpTool[]): [string, string[]][] {
  const servers = new Map<string, string[]>()
  for (const { name } of mcpTools) {
    const { server, tool } = splitName(name)
    servers.set(server, [...(servers.get(server) ?? []), tool])
  }
  return [...servers].sort(([a], [b]) => byName(a, b)).map(([server, tools]) => [server, tools.sort(byName)])
}

/**
 * The text of the `code` description with one line per MCP server after `head`: a line lists
 * its tool names while the whole text stays within `budget`, and is written without them otherwise.
 *
 * @param {string} head - The text before the server lines, the lead line last.
 * @param {McpTool[]} mcpTools - The connected MCP tools; their descriptions are not read.
 * @param {number} budget - The most the text may cost with names, in estimated tokens.
 * @returns {string} `head` followed by the server lines.
 */
function withServerLines(head: string, mcpTools: readonly McpTool[], budget: number): string {
  let text = head
  for (const [server, tools] of toolsByServer(mcpTools)) {
    const short = `- \`${inert(server)}\` (${tools.length} ${tools.length === 1 ? 'tool' : 'tools'})`
    const names = tools.filter(tool => tool !== '').map(tool => `\`${inert(tool)}\``)
    const full = names.length === 0 ? short : `${short}: ${names.join(', ')}`
    text = `${text}\n${costOf(`${text}\n${full}`) <= budget ? full : short}`
  }
  return text
}

/**
 * The `code` property's description: what the script is, one section per built-in tool,
 * then one line per connected MCP server.
 *
 * @param {McpTool[]} [mcpTools=[]] - The connected MCP tools.
 * @param {ToolDoc[]} [docs=EXPOSED_DOCS] - The built-in tools to describe.
 * @param {number} [budget=SECTIONS_BUDGET] - The most the text may cost with tool names, in estimated tokens.
 * @returns {string} The description.
 */
export function codeDescription(
  mcpTools: readonly McpTool[] = [],
  docs: readonly ToolDoc[] = EXPOSED_DOCS,
  budget: number = SECTIONS_BUDGET,
): string {
  const builtins = docs.length === 0 ? [] : [['Nested tools:', ...docs.map(toolSection)].join('\n\n')]
  const head = [CODE_LEAD, ...builtins].join('\n\n')
  return mcpTools.length === 0 ? head : withServerLines(`${head}\n\n${SERVERS_LEAD}`, mcpTools, budget)
}

/** The tool's own description: the intro and the globals; the sections ride in the `code` property. */
export function describeCodemode(): string {
  return [INTRO, GLOBALS].join('\n\n')
}
