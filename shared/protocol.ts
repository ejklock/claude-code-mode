/**
 * The wire format between the mod and the codemode child. Both import this
 * file, and it holds types and pure parsers only, so either side may load it.
 */

/** The tools a script may call; the child declares them and the mod refuses others. */
export const EXPOSED_TOOLS = [
  'Read',
  'Bash',
  'Write',
  'Edit',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'ReadMcpResourceDirTool',
  'WebFetch',
  'WebSearch',
] as const

export type ExposedTool = (typeof EXPOSED_TOOLS)[number]

/** One argument of an exposed tool: the child declares it, the description names it. */
export type ToolArg = {
  type: 'string' | 'number' | 'boolean' | 'string[]'
  isRequired: boolean
  /** How the model-facing description words the argument. */
  note?: string
  /** The argument's `description` in the schema a script can inspect. */
  sandboxNote?: string
}

/** What a script may pass an exposed tool and what the call resolves to. */
export type ToolSpec = {
  /** The tool's `description` in the sandbox's `ALL_TOOLS`. */
  sandboxDescription: string
  summary: string
  resolves: string
  args: Record<string, ToolArg>
}

export const TOOL_SPECS: Record<ExposedTool, ToolSpec> = {
  Read: {
    sandboxDescription: 'Reads a file; resolves to its text.',
    summary: 'Reads a file.',
    resolves: 'the file text',
    args: {
      file_path: { type: 'string', isRequired: true, note: 'absolute path', sandboxNote: 'Absolute path of the file.' },
      offset: { type: 'number', isRequired: false, note: 'first line, from 1', sandboxNote: 'First line to read, from 1.' },
      limit: { type: 'number', isRequired: false, note: 'number of lines', sandboxNote: 'Number of lines to read.' },
    },
  },
  Bash: {
    sandboxDescription: 'Runs a shell command; resolves to its output.',
    summary:
      "Runs a shell command; the global `TMPDIR` holds the Bash tool's temporary directory, or `undefined` when it could not be read: interpolate it instead of writing `$TMPDIR`.",
    resolves: 'the command output',
    args: {
      command: { type: 'string', isRequired: true },
      timeout: { type: 'number', isRequired: false, note: 'milliseconds', sandboxNote: 'Milliseconds.' },
    },
  },
  Write: {
    sandboxDescription: 'Writes a file, replacing it; resolves to a confirmation.',
    summary: 'Writes a file.',
    resolves: 'a confirmation',
    args: {
      file_path: { type: 'string', isRequired: true, note: 'absolute path', sandboxNote: 'Absolute path of the file.' },
      content: { type: 'string', isRequired: true, sandboxNote: 'The content to write.' },
    },
  },
  Edit: {
    sandboxDescription: 'Replaces text in a file; resolves to a confirmation.',
    summary: 'Replaces text in a file.',
    resolves: 'a confirmation',
    args: {
      file_path: { type: 'string', isRequired: true, note: 'absolute path', sandboxNote: 'Absolute path of the file.' },
      old_string: { type: 'string', isRequired: true, sandboxNote: 'The text to replace.' },
      new_string: { type: 'string', isRequired: true, sandboxNote: 'The replacement text.' },
      replace_all: { type: 'boolean', isRequired: false, note: 'every match', sandboxNote: 'Replace every match, not only the first.' },
    },
  },
  ListMcpResourcesTool: {
    sandboxDescription: 'Lists the resources MCP servers offer; resolves to the list.',
    summary: 'Lists the resources MCP servers offer.',
    resolves: 'the resources, each with its uri, name and server',
    args: {
      server: { type: 'string', isRequired: false, note: 'server name', sandboxNote: 'Only this MCP server.' },
    },
  },
  ReadMcpResourceTool: {
    sandboxDescription: 'Reads an MCP resource; resolves to its text.',
    summary: 'Reads an MCP resource.',
    resolves: 'the resource text',
    args: {
      server: { type: 'string', isRequired: true, note: 'server name', sandboxNote: 'Name of the MCP server.' },
      uri: { type: 'string', isRequired: true, sandboxNote: 'The resource uri.' },
    },
  },
  ReadMcpResourceDirTool: {
    sandboxDescription: 'Lists the resources under an MCP resource directory; resolves to the list.',
    summary: 'Lists the resources under an MCP resource directory.',
    resolves: 'the resources under it',
    args: {
      server: { type: 'string', isRequired: true, note: 'server name', sandboxNote: 'Name of the MCP server.' },
      uri: { type: 'string', isRequired: true, sandboxNote: 'The directory uri.' },
    },
  },
  WebFetch: {
    sandboxDescription: 'Fetches a web page and answers a prompt about it; resolves to the answer.',
    summary: 'Fetches a web page and answers a prompt about it.',
    resolves: 'the answer text',
    args: {
      url: { type: 'string', isRequired: true, sandboxNote: 'The page url.' },
      prompt: { type: 'string', isRequired: true, sandboxNote: 'What to extract from the page.' },
      offset: { type: 'number', isRequired: false, note: 'where to resume a long page', sandboxNote: 'Where to resume a long page.' },
    },
  },
  WebSearch: {
    sandboxDescription: 'Searches the web; resolves to the results.',
    summary: 'Searches the web.',
    resolves: 'the search results',
    args: {
      query: { type: 'string', isRequired: true, sandboxNote: 'The search query.' },
      allowed_domains: { type: 'string[]', isRequired: false, note: 'only these domains', sandboxNote: 'Only results from these domains.' },
      blocked_domains: { type: 'string[]', isRequired: false, note: 'never these domains', sandboxNote: 'No results from these domains.' },
    },
  },
}

function typeSchemaOf(type: ToolArg['type']): Record<string, unknown> {
  return type === 'string[]' ? { type: 'array', items: { type: 'string' } } : { type }
}

/** The JSON schema of a tool's input, as the child declares it to the sandbox. */
export function inputSchemaOf(spec: ToolSpec): Record<string, unknown> {
  const entries = Object.entries(spec.args)
  return {
    type: 'object',
    properties: Object.fromEntries(
      entries.map(([name, arg]) => [name, { ...typeSchemaOf(arg.type), ...(arg.sandboxNote === undefined ? {} : { description: arg.sandboxNote }) }]),
    ),
    required: entries.filter(([, arg]) => arg.isRequired).map(([name]) => name),
  }
}

/** What the child declares for an exposed tool: its description, input schema and output schema. */
export function declarationOf(name: ExposedTool): {
  description: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
} {
  const spec = TOOL_SPECS[name]
  return {
    description: spec.sandboxDescription,
    inputSchema: inputSchemaOf(spec),
    outputSchema: { type: 'string' },
  }
}

/** Path the mod POSTs each answer to, over the child's Unix socket. */
export const ANSWER_PATH = '/answer'

/** The session's own tool; a script never calls it, or a codemode call could nest without end. */
export const CODEMODE_TOOL_ID = 'mcp__codemode__codemode'

/** A connected MCP tool a script may call, by its full `mcp__server__tool` name. */
export type McpTool = {
  name: string
  description: string
}

/**
 * Server-supplied text as data, not markup: one line with no fence and no
 * leading `#` cannot end the section it sits in or open another.
 */
export function inert(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/`{3,}/g, "'''").replace(/^#/, '\\#')
}

/**
 * What the child declares for an MCP tool: no input schema is known at run time, so it is open.
 * The description ends with the original name, which ToolSearch needs and the script identifier hides.
 */
export function mcpDeclarationOf(tool: McpTool): {
  description: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
} {
  const description = inert(tool.description)
  const lookup = `Load its parameters with ToolSearch \`select:${inert(tool.name)}\`.`
  return {
    description: description === '' ? lookup : `${description}\n${lookup}`,
    inputSchema: { type: 'object' },
    outputSchema: { type: 'string' },
  }
}

/** The longest temporary directory path a run request may carry, in characters. */
export const TMPDIR_MAX_CHARS = 4096

// Built from strings so the source holds no raw control character: the C0 and C1 controls, DEL, and the line and
// paragraph separators.
const TMPDIR_CONTROLS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]')

/** Whether `value` is a directory a script may read as `TMPDIR`: one absolute line within the length limit, no control character. */
export function isTmpdir(value: unknown): value is string {
  return (
    typeof value === 'string' && value.startsWith('/') && value.length <= TMPDIR_MAX_CHARS && !TMPDIR_CONTROLS.test(value)
  )
}

// One leading `'use strict'` or `"use strict"` directive, to be kept first so it stays a directive. It is recognised
// only when it is the whole statement: closed by a semicolon, or alone on its line with no operator opening the next
// line (which would continue the expression). Anything else, a trailing comment included, is not matched.
const LEADING_STRICT_DIRECTIVE = new RegExp(
  '^(\\s*([\'"])use strict\\2)(?:(\\s*;)|[ \\t]*$|[ \\t]*(?=\\r?\\n(?![\\s\\-+*/%.,?:=<>&|^!~\\[(`]|in\\b|instanceof\\b)))',
)

/**
 * The script with its `TMPDIR` global defined before the code, on the line the assignment is placed so no line moves.
 * It goes right after a leading `'use strict'` directive, which must stay the script's first statement to keep its
 * effect, and in front of the script otherwise. The value is JSON-encoded, so it reaches the script as data; the
 * script may declare its own `TMPDIR` over it.
 *
 * @param {string} code - The script as the model wrote it.
 * @param {string | undefined} tmpdir - The Bash tool's temporary directory, or `undefined` when it is not known.
 * @returns {string} The script to run.
 */
export function scriptWithTmpdir(code: string, tmpdir: string | undefined): string {
  const assignment = `globalThis.TMPDIR = ${tmpdir === undefined ? 'undefined' : JSON.stringify(tmpdir)};`
  const directive = LEADING_STRICT_DIRECTIVE.exec(code)
  if (directive === null) return `${assignment}${code}`
  const [matched, head = '', , closing] = directive
  if (closing !== undefined) return `${matched}${assignment}${code.slice(matched.length)}`
  return `${head};${assignment}${code.slice(head.length)}`
}

// A run's token: 16 random bytes in lowercase hex.
const RUN_TOKEN = /^[0-9a-f]{32}$/

/** What the mod writes to the child's standard input. */
export type RunRequest = {
  code: string
  timeoutMs: number
  /** This run's secret: the child accepts an answer only with it. */
  token: string
  /** Absent means none; the parser always fills it. */
  mcpTools?: McpTool[]
  /** The Bash tool's temporary directory, when the session has let the mod read it; absent otherwise. */
  tmpdir?: string
}

/** One JSON line the child writes to standard output. */
export type ChildMessage =
  | { type: 'listening'; socketPath: string }
  | { type: 'call'; id: number; tool: string; input: Record<string, unknown> }
  | { type: 'done'; ok: true; output: string }
  | { type: 'done'; ok: false; error: string; output: string }

/** How the nested call `id` ended. */
export type CallResult =
  | { id: number; ok: true; text: string }
  | { id: number; ok: false; error: string }

/** The body of a POST from the mod: a call's result under the token of the run it belongs to. */
export type CallAnswer = CallResult & { token: string }

type Json = Record<string, unknown>

function parseJson(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text)
    const isObject = typeof value === 'object' && value !== null && !Array.isArray(value)
    return isObject ? (value as Json) : undefined
  } catch {
    return undefined
  }
}

export function isExposedTool(name: string): name is ExposedTool {
  return (EXPOSED_TOOLS as readonly string[]).includes(name)
}

const isRunToken = (value: unknown): value is string => typeof value === 'string' && RUN_TOKEN.test(value)

export function parseRunRequest(text: string): (Required<Omit<RunRequest, 'tmpdir'>> & Pick<RunRequest, 'tmpdir'>) | undefined {
  const json = parseJson(text)
  if (json === undefined || typeof json.code !== 'string' || typeof json.timeoutMs !== 'number') return undefined
  const { code, timeoutMs, token } = json
  const mcpTools = parseMcpTools(json.mcpTools)
  const isTmpdirValid = json.tmpdir === undefined || isTmpdir(json.tmpdir)
  if (!isRunToken(token) || mcpTools === undefined || !isTmpdirValid) return undefined
  const request = { code, timeoutMs, token, mcpTools }
  return isTmpdir(json.tmpdir) ? { ...request, tmpdir: json.tmpdir } : request
}

/** An absent list is no tools; a list with any malformed entry is rejected whole. */
function parseMcpTools(value: unknown): McpTool[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const tools: McpTool[] = []
  for (const entry of value as unknown[]) {
    const isObject = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    const { name, description } = isObject ? (entry as Json) : {}
    if (typeof name !== 'string' || name === '' || typeof description !== 'string') return undefined
    tools.push({ name, description })
  }
  return tools
}

export function parseChildMessage(line: string): ChildMessage | undefined {
  const json = parseJson(line)
  if (json === undefined) return undefined
  if (json.type === 'listening' && typeof json.socketPath === 'string') {
    return { type: 'listening', socketPath: json.socketPath }
  }
  if (json.type === 'call') return parseCall(json)
  if (json.type === 'done') return parseDone(json)
  return undefined
}

function parseCall(json: Json): ChildMessage | undefined {
  const { id, tool, input } = json
  const isInput = typeof input === 'object' && input !== null && !Array.isArray(input)
  if (typeof id !== 'number' || typeof tool !== 'string' || !isInput) return undefined
  return { type: 'call', id, tool, input: input as Record<string, unknown> }
}

function parseDone(json: Json): ChildMessage | undefined {
  const { ok, output, error } = json
  if (typeof output !== 'string') return undefined
  if (ok === true) return { type: 'done', ok, output }
  if (ok === false && typeof error === 'string') return { type: 'done', ok, error, output }
  return undefined
}

/**
 * The result a POSTed body carries and the token it came under. A body with no token, or one that is not a string, is
 * still a result: the child answers it as a wrong token, not as a malformed body.
 *
 * @param {string} text - The body of the POST.
 * @returns {{ result: CallResult; token: string | undefined } | undefined} The result and its token, or `undefined` for a body that holds no result.
 */
export function parseCallAnswer(text: string): { result: CallResult; token: string | undefined } | undefined {
  const json = parseJson(text)
  if (json === undefined || typeof json.id !== 'number') return undefined
  const result = parseCallResult(json.id, json)
  return result === undefined ? undefined : { result, token: typeof json.token === 'string' ? json.token : undefined }
}

function parseCallResult(id: number, json: Json): CallResult | undefined {
  if (json.ok === true && typeof json.text === 'string') return { id, ok: true, text: json.text }
  if (json.ok === false && typeof json.error === 'string') return { id, ok: false, error: json.error }
  return undefined
}
