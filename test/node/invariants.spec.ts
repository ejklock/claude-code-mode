import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DESCRIPTION_CAP,
  EXPOSED_DOCS,
  SECTIONS_BUDGET,
  codeDescription,
  describeCodemode,
  toolDocs,
} from '../../hooks/describe.ts'
import { EDIT_SOURCES, classifyDataRun, classifyEditRun, classifyMcpRun, classifyRun, flagError } from '../../scripts/adoption.ts'
import { EXPOSED_TOOLS, TOOL_SPECS, declarationOf, inputSchemaOf } from '../../shared/protocol.ts'
import type { ToolSpec } from '../../shared/protocol.ts'

const DESCRIPTION_SNAPSHOT = [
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
  '',
  'Globals:',
  '- `text(value)` and `console.log(...)` add output; non-strings are JSON-stringified. A top-level `return` ends the script, and its value is not sent back.',
  '- `exit()` ends the script successfully, keeping its output.',
  "- `await api('<server or tool name>')` or `await api({ query: 'what you want to do' })` answers the tools that match, with their descriptions; `ALL_TOOLS` lists them all.",
  '- Connected MCP tools are callable too, as `tools.<name>(args)` by their full `mcp__server__tool` name.',
  '- Before a first call to an MCP tool whose parameters are not already in your context, load them with ToolSearch `select:<full name>`, the original name and not the script identifier; when they are already in your context, call the tool without a ToolSearch.',
  "- The `code` parameter's description has one section per built-in tool and one line per MCP server.",
].join('\n')

const CODE_SNAPSHOT = [
  'The script to run.',
  '',
  'Nested tools:',
  '',
  '### `Read`',
  'Reads a file. `tools.Read(args)` takes `file_path` (absolute path), optional `offset` (first line, from 1) and `limit` (number of lines), and resolves to the file text.',
  '',
  '### `Bash`',
  "Runs a shell command; the global `TMPDIR` holds the Bash tool's temporary directory, or `undefined` when it could not be read: interpolate it instead of writing `$TMPDIR`. `tools.Bash(args)` takes `command`, optional `timeout` (milliseconds), and resolves to the command output.",
  '',
  '### `Write`',
  'Writes a file. `tools.Write(args)` takes `file_path` (absolute path), `content`, and resolves to a confirmation.',
  '',
  '### `Edit`',
  'Replaces text in a file. `tools.Edit(args)` takes `file_path` (absolute path), `old_string`, `new_string`, optional `replace_all` (every match), and resolves to a confirmation.',
  '',
  '### `ListMcpResourcesTool`',
  'Lists the resources MCP servers offer. `tools.ListMcpResourcesTool(args)` takes optional `server` (server name), and resolves to the resources, each with its uri, name and server.',
  '',
  '### `ReadMcpResourceTool`',
  'Reads an MCP resource. `tools.ReadMcpResourceTool(args)` takes `server` (server name), `uri`, and resolves to the resource text.',
  '',
  '### `ReadMcpResourceDirTool`',
  'Lists the resources under an MCP resource directory. `tools.ReadMcpResourceDirTool(args)` takes `server` (server name), `uri`, and resolves to the resources under it.',
  '',
  '### `WebFetch`',
  'Fetches a web page and answers a prompt about it. `tools.WebFetch(args)` takes `url`, `prompt`, optional `offset` (where to resume a long page), and resolves to the answer text.',
  '',
  '### `WebSearch`',
  'Searches the web. `tools.WebSearch(args)` takes `query`, optional `allowed_domains` (only these domains) and `blocked_domains` (never these domains), and resolves to the search results.',
].join('\n')

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const SOURCE_DIRECTORIES = ['hooks', 'child', 'shared']
const PINNED_PACKAGE = '@earendil-works/pi-codemode'
const MCP_CALL = /\bmcp\s*(\.\s*call\b|\[\s*['"`]call['"`]\s*\])/
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

function sourceFiles(root: string): string[] {
  return SOURCE_DIRECTORIES.flatMap(directory => {
    const entries = readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
    return entries
      .filter(entry => entry.isFile() && /\.(ts|tsx|js|mjs|cjs|mts|cts)$/.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
  })
}

function filesCallingMcp(root: string): string[] {
  return sourceFiles(root).filter(file => MCP_CALL.test(readFileSync(file, 'utf8')))
}

function pinProblem(manifestText: string): string | undefined {
  const manifest = JSON.parse(manifestText) as Record<string, Record<string, string> | undefined>
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
  const versions = sections.flatMap(section => {
    const version = manifest[section]?.[PINNED_PACKAGE]
    return version === undefined ? [] : [version]
  })
  if (versions.length === 0) return `${PINNED_PACKAGE} is not declared`
  const loose = versions.find(version => !EXACT_VERSION.test(version))
  return loose === undefined ? undefined : `${PINNED_PACKAGE} is "${loose}", not an exact version`
}

const scratch = mkdtempSync(join(tmpdir(), 'codemode-invariants-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

function treeWith(file: string, content: string): string {
  const root = mkdtempSync(join(scratch, 'tree-'))
  for (const directory of SOURCE_DIRECTORIES) mkdirSync(join(root, directory))
  writeFileSync(join(root, file), content)
  return root
}

describe('the mod never calls the MCP path', () => {
  it('Proves C5: the real tree is clean', () => {
    assert.deepEqual(filesCallingMcp(ROOT), [])
  })

  it('Proves C5: a hooks file that calls the MCP path is found', () => {
    const root = treeWith('hooks/bad.ts', 'await $.mcp.call("server", "tool", {})\n')
    assert.deepEqual(filesCallingMcp(root), [join(root, 'hooks/bad.ts')])
  })

  it('Proves C5: a child file that calls it is found', () => {
    const root = treeWith('child/bad.ts', 'await $.mcp . call("server", "tool", {})\n')
    assert.deepEqual(filesCallingMcp(root), [join(root, 'child/bad.ts')])
  })

  it('Proves C5: a file that only mentions other mcp members is not found', () => {
    const root = treeWith('shared/ok.ts', 'const names = await $.mcp.list()\n')
    assert.deepEqual(filesCallingMcp(root), [])
  })
})

const RUNS_REFERENCE = /RUNS\s*=\s*atom\(\s*\{\s*plugin:\s*'([^']+)'\s*,\s*key:\s*'([^']+)'/

function runsReference(source: string): string | undefined {
  const match = RUNS_REFERENCE.exec(source)
  return match === null ? undefined : `${match[1]}/${match[2]}`
}

function driftProblem(registerSource: string, renderSource: string): string | undefined {
  const written = runsReference(registerSource)
  const drawn = runsReference(renderSource)
  if (written === undefined || drawn === undefined) return 'a module does not declare the RUNS atom'
  return written === drawn ? undefined : `register.ts writes ${written} but render.tsx reads ${drawn}`
}

describe('the two RUNS atoms name one state value', () => {
  const module = (plugin: string, key: string): string =>
    `const RUNS = atom({ plugin: '${plugin}', key: '${key}' } as const, [])\n`

  it('Proves N2: the real tree passes', () => {
    const register = readFileSync(join(ROOT, 'hooks/register.ts'), 'utf8')
    const render = readFileSync(join(ROOT, 'hooks/render.tsx'), 'utf8')
    assert.notEqual(runsReference(register), undefined)
    assert.equal(driftProblem(register, render), undefined)
  })

  it('Proves N2: a different key fails', () => {
    assert.match(driftProblem(module('codemode', 'runs'), module('codemode', 'other')) ?? '', /writes codemode\/runs but .* codemode\/other/)
  })

  it('Proves N2: a different plugin fails', () => {
    assert.match(driftProblem(module('codemode', 'runs'), module('another', 'runs')) ?? '', /another\/runs/)
  })

  it('Proves N2: a module with no declaration fails', () => {
    assert.match(driftProblem('', module('codemode', 'runs')) ?? '', /does not declare/)
  })
})

const TOOL_SPEC_TYPE = /export type ToolSpec = \{[\s\S]*?\n {2}\};/
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const

/** The `ToolSpec` block of the installed build's declarations: what `$.tool.register` takes. */
function toolSpecType(typesText: string): string | undefined {
  const match = TOOL_SPEC_TYPE.exec(typesText)
  return match === null ? undefined : match[0]
}

/**
 * Why the registration and the build disagree on the four MCP hints; `undefined`
 * when they agree. A build takes the hints it names, or all four when it names
 * only `annotations`; the engine drops a hint the build does not take (issue 0016).
 */
function hintsProblem(typesText: string, registerSource: string): string | undefined {
  const spec = toolSpecType(typesText)
  if (spec === undefined) return 'the declarations hold no ToolSpec type'
  const named = HINTS.filter(hint => spec.includes(hint))
  const taken = named.length === 0 && spec.includes('annotations') ? [...HINTS] : named
  const declared = HINTS.filter(hint => registerSource.includes(hint))
  if (taken.length === 0 && declared.length > 0) {
    return `register.ts declares ${declared.join(', ')} but this build's ToolSpec takes no hint, so the engine drops them`
  }
  const missing = taken.filter(hint => !declared.includes(hint))
  if (missing.length === 0) return undefined
  return `this build's ToolSpec takes ${taken.join(', ')} and register.ts declares none of ${missing.join(', ')}: declare them (issue 0016)`
}

describe('the codemode tool declares the MCP hints the build takes', () => {
  const declarations = (fields: string): string =>
    `declare module 'claude-code' {\n  export type ToolSpec = {\n      name: string;\n${fields}  };\n  export type Other = {\n      readOnlyHint?: boolean;\n  };\n}\n`
  const registration = (hints: readonly string[]): string =>
    `await $.tool.register({ name: TOOL_NAME, description: describeCodemode()${hints.map(hint => `, ${hint}: false`).join('')} })\n`
  const allFour = HINTS.map(hint => `      ${hint}?: boolean;\n`).join('')

  it('Proves C1: the real tree passes', () => {
    const types = readFileSync(join(ROOT, '.claude-plugin/types/claude-code/index.d.ts'), 'utf8')
    const register = readFileSync(join(ROOT, 'hooks/register.ts'), 'utf8')
    assert.notEqual(toolSpecType(types), undefined)
    assert.equal(hintsProblem(types, register), undefined)
  })

  it('Proves C1: a build that takes all four and a registration with none fails naming the issue', () => {
    assert.match(hintsProblem(declarations(allFour), registration([])) ?? '', /declares none of readOnlyHint, destructiveHint, idempotentHint, openWorldHint.*issue 0016/)
  })

  it('Proves C1: a build that names only annotations expects all four', () => {
    assert.match(hintsProblem(declarations('      annotations?: ToolAnnotations;\n'), registration(['readOnlyHint'])) ?? '', /declares none of destructiveHint, idempotentHint, openWorldHint/)
  })

  it('Proves C1: a build that takes all four and a registration with all four passes', () => {
    assert.equal(hintsProblem(declarations(allFour), registration(HINTS)), undefined)
  })

  it('Proves C1: a build that takes two and a registration with those two passes', () => {
    const two = '      readOnlyHint?: boolean;\n      destructiveHint?: boolean;\n'
    assert.equal(hintsProblem(declarations(two), registration(['readOnlyHint', 'destructiveHint'])), undefined)
  })

  it('Proves C1: a registration with hints against a build that takes none fails', () => {
    assert.match(hintsProblem(declarations(''), registration(['readOnlyHint'])) ?? '', /takes no hint, so the engine drops them/)
  })

  it('Proves C1: declarations with no ToolSpec fail', () => {
    assert.match(hintsProblem('declare module "claude-code" {}', registration([])) ?? '', /no ToolSpec type/)
  })
})

const WRITTEN_BY = /^\/\/ Written by Claude Code (\d+\.\d+\.\d+)\.$/m
const CI_VERSION = /@anthropic-ai\/claude-code@(\d+\.\d+\.\d+)/g

function newestOf(versions: string[]): string | undefined {
  return versions.toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)
}

/** Why the committed declarations and CI do not follow the same Claude Code; `undefined` when they do. */
function declarationsProblem(typesText: string, ciText: string): string | undefined {
  const written = WRITTEN_BY.exec(typesText)?.[1]
  if (written === undefined) return 'the declarations do not name the Claude Code that wrote them'
  const newest = newestOf([...ciText.matchAll(CI_VERSION)].map(match => match[1] ?? ''))
  if (newest === undefined) return 'CI names no Claude Code version'
  if (written === newest) return undefined
  return `the declarations were written by Claude Code ${written} and the newest CI runs is ${newest}: move both together`
}

describe('the mods API declarations follow the newest Claude Code CI runs', () => {
  const types = (version: string): string => `// Written by Claude Code ${version}.\n// The declarations.\n`
  const ci = (...versions: string[]): string =>
    versions.map(version => `      - run: npx -y @anthropic-ai/claude-code@${version} plugin test .\n`).join('')

  it('the real tree passes', () => {
    const written = readFileSync(join(ROOT, '.claude-plugin/types/claude-code/index.d.ts'), 'utf8')
    const workflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
    assert.equal(declarationsProblem(written, workflow), undefined)
  })

  it('the newest of several versions counts, by number and in any order', () => {
    assert.equal(declarationsProblem(types('2.1.1000'), ci('2.1.1000', '2.1.291', '2.1.354')), undefined)
  })

  it('declarations of an older or a newer version fail naming both', () => {
    assert.match(declarationsProblem(types('2.1.291'), ci('2.1.291', '2.1.354')) ?? '', /2\.1\.291 .*2\.1\.354/)
    assert.match(declarationsProblem(types('2.1.355'), ci('2.1.291', '2.1.354')) ?? '', /2\.1\.355 .*2\.1\.354/)
  })

  it('declarations with no version, and a CI with none, fail', () => {
    assert.match(declarationsProblem('declare module "claude-code" {}', ci('2.1.354')) ?? '', /do not name/)
    assert.match(declarationsProblem(types('2.1.354'), 'jobs: {}') ?? '', /CI names no/)
  })
})

describe('the pi-codemode pin is exact', () => {
  const manifest = (version: string): string =>
    JSON.stringify({ dependencies: { [PINNED_PACKAGE]: version } })

  it('Proves C5: the real package.json passes', () => {
    assert.equal(pinProblem(readFileSync(join(ROOT, 'package.json'), 'utf8')), undefined)
  })

  it('Proves C5: an exact version passes', () => {
    assert.equal(pinProblem(manifest('1.0.4')), undefined)
  })

  for (const range of ['^1.0.4', '~1.0.4', '>=1.0.4', '1.x', '*']) {
    it(`Proves C5: "${range}" fails`, () => {
      assert.match(pinProblem(manifest(range)) ?? '', /not an exact version/)
    })
  }

  it('Proves C5: a missing dependency fails', () => {
    assert.match(pinProblem('{}') ?? '', /not declared/)
  })
})

describe('an adoption run is valid only when claude finished', () => {
  const line = (event: Record<string, unknown>): string => `${JSON.stringify(event)}\n`
  const calling = (...names: string[]): string =>
    line({ type: 'assistant', message: { content: names.map(name => ({ type: 'tool_use', name })) } })
  const finished = line({ type: 'result' })

  it('Proves C1: a run that used codemode is valid and counts', () => {
    const outcome = classifyRun({ status: 0, stdout: calling('mcp__codemode__codemode') + finished })
    assert.deepEqual(outcome, { ok: true, tools: ['mcp__codemode__codemode'], usedCodemode: true })
  })

  it('Proves C1: a run that used Bash only is valid and does not count', () => {
    const outcome = classifyRun({ status: 0, stdout: calling('Bash', 'Bash') + finished })
    assert.deepEqual(outcome, { ok: true, tools: ['Bash', 'Bash'], usedCodemode: false })
  })

  it('Proves C1: a spawn error fails the run', () => {
    const outcome = classifyRun({ error: new Error('spawnSync claude ENOENT'), status: null, stdout: '' })
    assert.deepEqual(outcome, { ok: false, reason: 'spawn failed: spawnSync claude ENOENT' })
  })

  it('Proves C1: a non-zero status fails the run', () => {
    const outcome = classifyRun({ status: 1, stdout: calling('Bash') + finished })
    assert.deepEqual(outcome, { ok: false, reason: 'exit status 1' })
  })

  it('Proves C1: a zero status with no result event fails the run', () => {
    const outcome = classifyRun({ status: 0, stdout: calling('Bash') })
    assert.deepEqual(outcome, { ok: false, reason: 'the stream has no result event' })
  })
})

describe('an mcp adoption run is classified by how the echo tool was reached', () => {
  const line = (event: Record<string, unknown>): string => `${JSON.stringify(event)}\n`
  const use = (id: string, name: string): string =>
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } })
  const result = (id: string, content: unknown): string =>
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const finished = line({ type: 'result' })
  const CODEMODE = 'mcp__codemode__codemode'
  const ECHO = 'mcp__fake__echo'
  const kindOf = (stdout: string): unknown => {
    const outcome = classifyMcpRun({ status: 0, stdout })
    return outcome.ok ? outcome.kind : outcome
  }

  it('Proves C1: a codemode call whose result holds the echo and no direct call is a script', () => {
    const stdout = use('a', CODEMODE) + result('a', [{ type: 'text', text: 'fake-echo: a' }]) + finished
    assert.equal(kindOf(stdout), 'script')
  })

  it('Proves C1: a codemode call plus one direct echo call is direct', () => {
    const stdout = use('a', CODEMODE) + result('a', 'fake-echo: a') + use('b', ECHO) + finished
    assert.equal(kindOf(stdout), 'direct')
  })

  it('Proves C1: only direct echo calls are direct', () => {
    assert.equal(kindOf(use('a', ECHO) + use('b', ECHO) + finished), 'direct')
  })

  it('Proves C1: a codemode call whose result lacks the echo is neither', () => {
    assert.equal(kindOf(use('a', CODEMODE) + result('a', 'DENIAL: nope') + finished), 'neither')
  })

  it('Proves C1: another tool result holding the echo does not make a script', () => {
    const stdout = use('a', CODEMODE) + use('b', 'Bash') + result('b', 'fake-echo: a') + finished
    assert.equal(kindOf(stdout), 'neither')
  })

  it('Proves C1: a codemode result with no content field is neither', () => {
    assert.equal(kindOf(use('a', CODEMODE) + result('a', undefined) + finished), 'neither')
  })

  it('Proves C1: no tool call is neither', () => {
    assert.equal(kindOf(finished), 'neither')
  })

  it('Proves C1: an invalid run stays invalid as classifyRun says', () => {
    assert.deepEqual(classifyMcpRun({ status: 1, stdout: finished }), { ok: false, reason: 'exit status 1' })
    assert.deepEqual(classifyMcpRun({ status: 0, stdout: use('a', ECHO) }), {
      ok: false,
      reason: 'the stream has no result event',
    })
  })
})

describe('the adoption flags are checked with a message each', () => {
  it('Proves C1: runs 0 needs a positive integer', () => {
    assert.equal(flagError(0, undefined, undefined), '--runs needs a positive integer')
  })

  it('Proves C1: runs 1.5 needs a positive integer', () => {
    assert.equal(flagError(1.5, undefined, undefined), '--runs needs a positive integer')
  })

  it('Proves C1: an unknown mode names codemode and none', () => {
    assert.equal(flagError(1, 'bogus', undefined), '--mcp-mode needs one of: codemode, none')
  })

  it('Proves C1: echoes without a mode only applies with --mcp-mode', () => {
    assert.equal(flagError(1, undefined, '1'), '--echoes only applies with --mcp-mode')
  })

  it('Proves C1: echoes 2 names 1 and 3', () => {
    assert.equal(flagError(1, 'none', '2'), '--echoes needs one of: 1, 3')
  })

  it('Proves C1: valid flag combinations have no error', () => {
    assert.equal(flagError(1, undefined, undefined), undefined)
    assert.equal(flagError(5, 'codemode', '1'), undefined)
    assert.equal(flagError(1, 'none', '3'), undefined)
  })
})

describe('the sandbox declarations read as they always did', () => {
  it('Proves C1: Read is declared with its original text', () => {
    assert.deepEqual(declarationOf('Read'), {
      description: 'Reads a file; resolves to its text.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path of the file.' },
          offset: { type: 'number', description: 'First line to read, from 1.' },
          limit: { type: 'number', description: 'Number of lines to read.' },
        },
        required: ['file_path'],
      },
      outputSchema: { type: 'string' },
    })
  })

  it('Proves C1: Bash is declared with its original text', () => {
    assert.deepEqual(declarationOf('Bash'), {
      description: 'Runs a shell command; resolves to its output.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout: { type: 'number', description: 'Milliseconds.' },
        },
        required: ['command'],
      },
      outputSchema: { type: 'string' },
    })
  })
})

describe('the sandbox declares Write and Edit as the build types them', () => {
  it('Proves C1: Write is declared with its two required strings', () => {
    const { inputSchema, outputSchema } = declarationOf('Write')
    const properties = inputSchema.properties as Record<string, { type: string }>
    assert.deepEqual(Object.keys(properties), ['file_path', 'content'])
    assert.deepEqual(Object.values(properties).map(property => property.type), ['string', 'string'])
    assert.deepEqual(inputSchema.required, ['file_path', 'content'])
    assert.deepEqual(outputSchema, { type: 'string' })
  })

  it('Proves C1: Edit is declared with replace_all as an optional boolean', () => {
    const { inputSchema } = declarationOf('Edit')
    const properties = inputSchema.properties as Record<string, { type: string }>
    assert.deepEqual(Object.keys(properties), ['file_path', 'old_string', 'new_string', 'replace_all'])
    assert.deepEqual(Object.values(properties).map(property => property.type), ['string', 'string', 'string', 'boolean'])
    assert.deepEqual(inputSchema.required, ['file_path', 'old_string', 'new_string'])
  })
})

describe('the sandbox declares the MCP resource tools as the build types them', () => {
  const shape = (name: 'ListMcpResourcesTool' | 'ReadMcpResourceTool' | 'ReadMcpResourceDirTool') => {
    const { inputSchema, outputSchema } = declarationOf(name)
    const properties = inputSchema.properties as Record<string, { type: string }>
    return { names: Object.keys(properties), types: Object.values(properties).map(property => property.type), required: inputSchema.required, outputSchema }
  }

  it('Proves C1: ListMcpResourcesTool takes an optional server string', () => {
    assert.deepEqual(shape('ListMcpResourcesTool'), { names: ['server'], types: ['string'], required: [], outputSchema: { type: 'string' } })
  })

  for (const name of ['ReadMcpResourceTool', 'ReadMcpResourceDirTool'] as const) {
    it(`Proves C1: ${name} requires a server and a uri, both strings, so a missing uri is reported`, () => {
      assert.deepEqual(shape(name), { names: ['server', 'uri'], types: ['string', 'string'], required: ['server', 'uri'], outputSchema: { type: 'string' } })
    })
  }
})

describe('the sandbox declares the web tools as the build types them', () => {
  const shape = (name: 'WebFetch' | 'WebSearch') => {
    const { inputSchema, outputSchema } = declarationOf(name)
    const properties = inputSchema.properties as Record<string, Record<string, unknown>>
    return { properties, required: inputSchema.required, outputSchema }
  }
  const listOfStrings = (description: string) => ({ type: 'array', items: { type: 'string' }, description })

  it('WebFetch requires a url and a prompt, both strings, with an optional numeric offset', () => {
    const { properties, required, outputSchema } = shape('WebFetch')
    assert.deepEqual(Object.keys(properties), ['url', 'prompt', 'offset'])
    assert.deepEqual(Object.values(properties).map(property => property.type), ['string', 'string', 'number'])
    assert.deepEqual(required, ['url', 'prompt'])
    assert.deepEqual(outputSchema, { type: 'string' })
  })

  it('WebSearch requires a query and types both domain lists as arrays of strings', () => {
    const { properties, required } = shape('WebSearch')
    assert.deepEqual(Object.keys(properties), ['query', 'allowed_domains', 'blocked_domains'])
    assert.equal(properties.query?.type, 'string')
    for (const name of ['allowed_domains', 'blocked_domains']) {
      assert.deepEqual(properties[name], listOfStrings(String(properties[name]?.description)))
    }
    assert.deepEqual(required, ['query'])
  })
})

describe('the description holds to the cap', () => {
  it('the sections of all nine built-ins fit the sections budget', () => {
    const text = codeDescription()
    assert.equal([...text.matchAll(/^### `(\w+)`$/gm)].length, EXPOSED_TOOLS.length)
    assert.ok(Math.ceil(text.length / 4) <= SECTIONS_BUDGET, `sections are ${text.length} characters`)
  })

  const sectionNames = (text: string): string[] => [...text.matchAll(/^### `(\w+)`$/gm)].map(match => match[1] ?? '')
  const manyTools = Array.from({ length: 200 }, (_, index) => ({ name: `mcp__s__${'n'.repeat(60)}${index}`, description: 'd'.repeat(400) }))

  it('Proves C2: the description holds the intro and the globals, under the cap, with no tool section', () => {
    const text = describeCodemode()
    assert.ok(text.length <= DESCRIPTION_CAP, `description is ${text.length} characters`)
    assert.deepEqual(sectionNames(text), [])
    assert.doesNotMatch(text, /Nested tools:/)
    assert.doesNotMatch(text, /Each nested tool has a section/)
    assert.ok(
      text.includes("- `await api('<server or tool name>')` or `await api({ query: 'what you want to do' })` answers the tools that match, with their descriptions; `ALL_TOOLS` lists them all."),
    )
    assert.ok(text.includes('- Connected MCP tools are callable too, as `tools.<name>(args)` by their full `mcp__server__tool` name.\n'))
    assert.ok(text.includes("- The `code` parameter's description has one section per built-in tool and one line per MCP server."))
  })

  it('Proves C2: the intro teaches repeatable writes, data-derived keys, targeted search, kept handles and the read-only mark', () => {
    const text = describeCodemode()
    assert.match(text, /Prefer writes that are safe to repeat: overwrite, `mkdir -p`, upsert, check then act/)
    assert.match(text, /idempotency key when a tool takes one, derived from the data, never at random/)
    assert.match(text, /`rg` or `git grep` through Bash, print only the matches, then read only the files that matter/)
    assert.match(text, /Keep a handle a tool returns in a variable and pass it to the next call; never print it/)
    assert.match(text, /A call marked read-only is safe to redo/)
    assert.equal(text.match(/idempotency key/g)?.length, 1)
  })

  it('Proves C2: the sections, however many, never reach the description', () => {
    const text = codeDescription(manyTools)
    assert.ok(!text.includes(describeCodemode()))
    assert.equal(describeCodemode().length <= DESCRIPTION_CAP, true)
  })

  it('200 large tools add one server line and stay within the budget', () => {
    const text = codeDescription(manyTools)
    assert.ok(text.length <= 3000 * 4 + 200, `sections are ${text.length} characters`)
    assert.match(text, /^- `mcp__s` \(200 tools\)$/m)
  })
})

describe('the code description lists each MCP server on one line', () => {
  const tool = (name: string) => ({ name, description: `DESCRIPTION-OF-${name}` })
  const jira = [tool('mcp__jira__jira_write'), tool('mcp__jira__jira_read'), tool('mcp__memory__memory_read')]
  const LEAD =
    "MCP servers, one line each; a tool's full name is `<server>__<tool>`, and `await api('<server>')` describes a server's tools:"
  const afterBuiltins = (text: string): string[] => text.slice(CODE_SNAPSHOT.length).split('\n').filter(line => line !== '')

  it('with no MCP tool the text is the built-in sections alone, with no server lead', () => {
    assert.equal(codeDescription(), CODE_SNAPSHOT)
    assert.doesNotMatch(codeDescription(), /^MCP servers, one line each/m)
  })

  it('the lead, then one line per server sorted by name with its tools sorted by name', () => {
    const text = codeDescription(jira)
    assert.equal(
      text,
      `${CODE_SNAPSHOT}\n\n${LEAD}\n- \`mcp__jira\` (2 tools): \`jira_read\`, \`jira_write\`\n- \`mcp__memory\` (1 tool): \`memory_read\``,
    )
  })

  it('the same set in any input order gives the same text', () => {
    const text = codeDescription(jira)
    assert.equal(codeDescription([...jira].reverse()), text)
    assert.equal(codeDescription([...jira.slice(1), ...jira.slice(0, 1)]), text)
  })

  it('no tool description reaches the code description', () => {
    assert.doesNotMatch(codeDescription(jira), /DESCRIPTION-OF/)
  })

  it('a hyphen in a server name stays', () => {
    assert.deepEqual(afterBuiltins(codeDescription([tool('mcp__fake-store__get_item')])), [
      LEAD,
      '- `mcp__fake-store` (1 tool): `get_item`',
    ])
  })

  it('a name with no second double underscore is listed without throwing', () => {
    assert.deepEqual(afterBuiltins(codeDescription([tool('mcp__odd')])), [LEAD, '- `mcp__odd` (1 tool)'])
  })

  const hostile = [
    'mcp__srv\n### Fake heading\n```js\ncode__run',
    'mcp__srv__run\n### Fake heading\n```js\ncode',
    'mcp__srv__run```fence',
    'mcp__srv__ru`n',
    'mcp__#srv__#run',
  ]
  for (const [index, name] of hostile.entries()) {
    it(`a hostile name (case ${index}) stays one line with no fence and no heading`, () => {
      const lines = afterBuiltins(codeDescription([tool(name)]))
      assert.equal(lines.length, 2, JSON.stringify(lines))
      assert.ok(lines.slice(1).every(line => line.startsWith('- `mcp__') && !line.includes('```') && !line.startsWith('#')))
    })
  }
})

describe('the server lines fit the sections budget', () => {
  const tool = (name: string) => ({ name, description: '' })
  const costOf = (text: string): number => Math.ceil(text.length / 4)
  const longNames = Array.from({ length: 200 }, (_, index) => tool(`mcp__s__${'n'.repeat(60)}${index}`))
  const lineOf = (text: string, server: string): string => text.split('\n').find(line => line.startsWith(`- \`${server}\``)) ?? ''

  it('200 tools with long names on one server give the short line, within the budget plus that line', () => {
    const text = codeDescription(longNames)
    const short = '- `mcp__s` (200 tools)'
    assert.equal(lineOf(text, 'mcp__s'), short)
    assert.ok(costOf(text) <= SECTIONS_BUDGET + costOf(short), `${costOf(text)} tokens`)
  })

  it('of two servers the one whose names fit has them and the one whose names do not fit is short', () => {
    const small = [tool('mcp__a__x')]
    const big = Array.from({ length: 100 }, (_, index) => tool(`mcp__b__${'n'.repeat(60)}${index}`))
    const budget = costOf(codeDescription(small)) + 1
    const text = codeDescription([...small, ...big], EXPOSED_DOCS, budget)
    assert.equal(lineOf(text, 'mcp__a'), '- `mcp__a` (1 tool): `x`')
    assert.equal(lineOf(text, 'mcp__b'), '- `mcp__b` (100 tools)')
  })

  it('a budget at or above the cost of the line with names shows them, one token below does not', () => {
    const tools = [tool('mcp__jira__jira_write'), tool('mcp__jira__jira_read')]
    const withNames = '- `mcp__jira` (2 tools): `jira_read`, `jira_write`'
    const cost = costOf(codeDescription(tools))
    assert.equal(lineOf(codeDescription(tools, EXPOSED_DOCS, cost), 'mcp__jira'), withNames)
    assert.equal(lineOf(codeDescription(tools, EXPOSED_DOCS, cost + 1), 'mcp__jira'), withNames)
    assert.equal(lineOf(codeDescription(tools, EXPOSED_DOCS, cost - 1), 'mcp__jira'), '- `mcp__jira` (2 tools)')
  })

  it('300 servers give 300 lines, none dropped, at the default budget and at none', () => {
    const tools = Array.from({ length: 300 }, (_, index) => tool(`mcp__s${String(index).padStart(3, '0')}__t`))
    for (const text of [codeDescription(tools), codeDescription(tools, EXPOSED_DOCS, 0)]) {
      const lines = text.split('\n').filter(line => line.startsWith('- `mcp__s'))
      assert.equal(lines.length, 300)
      assert.ok(lines.every(line => /^- `mcp__s\d{3}` \(1 tool\)(: `t`)?$/.test(line)), 'a line is malformed')
    }
    assert.ok(codeDescription(tools, EXPOSED_DOCS, 0).split('\n').every(line => !line.endsWith('`t`')))
  })

  it('an empty built-in list renders no Nested tools heading', () => {
    assert.doesNotMatch(codeDescription([], []), /Nested tools:/)
  })

  it('the real nine built-ins are all shown whatever the budget', () => {
    const text = codeDescription([tool('mcp__a__b')], EXPOSED_DOCS, 0)
    assert.deepEqual([...EXPOSED_TOOLS], ['Read', 'Bash', 'Write', 'Edit', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'WebFetch', 'WebSearch'])
    assert.deepEqual([...text.matchAll(/^### `(\w+)`$/gm)].map(match => match[1]), [...EXPOSED_TOOLS])
    assert.doesNotMatch(text, /not listed/)
  })
})

describe('the model-facing description keeps its text', () => {
  it('Proves C2: it is byte-identical to the snapshot', () => {
    assert.equal(describeCodemode(), DESCRIPTION_SNAPSHOT)
  })

  it('the code parameter description with the nine built-ins is byte-identical to the snapshot', () => {
    assert.equal(codeDescription(), CODE_SNAPSHOT)
  })
})

describe('the described tool arguments come from the declared ones', () => {
  const described = (args: string): string[] => [...args.matchAll(/`(\w+)`/g)].map(match => match[1] ?? '')

  for (const name of EXPOSED_TOOLS) {
    it(`Proves C2: ${name} is described with exactly the properties it declares`, () => {
      const spec = TOOL_SPECS[name]
      const declared = Object.keys((inputSchemaOf(spec).properties ?? {}) as Record<string, unknown>)
      const doc = toolDocs().find(candidate => candidate.name === name)
      assert.deepEqual(described(doc?.args ?? ''), declared)
    })
  }

  it('Proves C2: an argument added to a source shows up in the description and the schema', () => {
    const specs = {
      Read: { ...TOOL_SPECS.Read, args: { ...TOOL_SPECS.Read.args, encoding: { type: 'string', isRequired: false } } },
    } satisfies Record<string, ToolSpec>
    const [doc] = toolDocs(specs, ['Read'])
    assert.match(doc?.args ?? '', /`encoding`/)
    assert.ok('encoding' in ((inputSchemaOf(specs.Read).properties ?? {}) as object))
  })
})

describe('the server lines are a function of the set of tools', () => {
  it('Proves C3: two servers in swapped input order render the same code text', () => {
    const tools = [
      { name: 'mcp__b__two', description: 'Two.' },
      { name: 'mcp__a__one', description: 'One.' },
      { name: 'mcp__b__one', description: 'One.' },
      { name: 'mcp__a__two', description: 'Two.' },
    ]
    const text = codeDescription(tools)
    assert.equal(codeDescription([...tools].reverse()), text)
    assert.equal(codeDescription([...tools.slice(2), ...tools.slice(0, 2)]), text)
  })
})

describe('a data adoption run reports how the model processed the files', () => {
  const line = (event: Record<string, unknown>): string => `${JSON.stringify(event)}\n`
  const bash = (command: string): string =>
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
  const codemode = line({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'mcp__codemode__codemode', input: { code: 'text(1)' } }] },
  })
  const answer = (text: string): string => line({ type: 'result', result: text })
  const GOOD = 'Top three: Carla 350, Bruno 275.5, Alice 200.'
  const classify = (stdout: string): unknown => classifyDataRun({ status: 0, stdout })

  it('Proves C2: codemode only reports usedCodemode, no inline kind and no Bash call', () => {
    assert.deepEqual(classify(codemode + answer(GOOD)), {
      ok: true,
      tools: ['mcp__codemode__codemode'],
      usedCodemode: true,
      inlineKinds: [],
      bashCalls: 0,
      namesTopThree: true,
    })
  })

  it('Proves C2: inline python only reports the kind and one Bash call', () => {
    assert.deepEqual(classify(bash("python3 - <<'EOF'\nprint(1)\nEOF") + answer(GOOD)), {
      ok: true,
      tools: ['Bash'],
      usedCodemode: false,
      inlineKinds: ['python-stdin'],
      bashCalls: 1,
      namesTopThree: true,
    })
  })

  it('Proves C2: both in one run report both facts', () => {
    const outcome = classify(codemode + bash('node -e "1"') + bash('ls') + answer(GOOD))
    assert.deepEqual(outcome, {
      ok: true,
      tools: ['mcp__codemode__codemode', 'Bash', 'Bash'],
      usedCodemode: true,
      inlineKinds: ['node-e'],
      bashCalls: 2,
      namesTopThree: true,
    })
  })

  it('Proves C2: Bash without an inline script counts the call and no kind', () => {
    const outcome = classify(bash('cat orders/1.json') + answer(GOOD)) as { inlineKinds: string[]; bashCalls: number }
    assert.deepEqual([outcome.inlineKinds, outcome.bashCalls], [[], 1])
  })

  it('a shell loop or a shell -c is not an inline script for adoption', () => {
    const loop = classify(bash('for f in a; do cat $f; done') + answer(GOOD)) as { inlineKinds: string[]; bashCalls: number }
    assert.deepEqual([loop.inlineKinds, loop.bashCalls], [[], 1])
    const shell = classify(bash('bash -c x') + bash('curl x | sh') + answer(GOOD)) as { inlineKinds: string[] }
    assert.deepEqual(shell.inlineKinds, [])
  })

  it('a python -c next to a shell loop reports only the python kind', () => {
    const outcome = classify(bash('for f in a; do :; done') + bash('python3 -c x') + answer(GOOD)) as {
      inlineKinds: string[]
    }
    assert.deepEqual(outcome.inlineKinds, ['python-c'])
  })

  it('Proves C2: no tool call reports nothing used', () => {
    assert.deepEqual(classify(answer(GOOD)), {
      ok: true,
      tools: [],
      usedCodemode: false,
      inlineKinds: [],
      bashCalls: 0,
      namesTopThree: true,
    })
  })

  it('Proves C2: a malformed event line is skipped', () => {
    const outcome = classify(`{not json\n${bash('python3 -c x')}${answer(GOOD)}`) as { inlineKinds: string[] }
    assert.deepEqual(outcome.inlineKinds, ['python-c'])
  })

  it('Proves C2: an answer missing one of the top three does not name them', () => {
    const outcome = classify(codemode + answer('Top: Carla and Bruno.')) as { namesTopThree: boolean }
    assert.equal(outcome.namesTopThree, false)
  })

  it('Proves C2: a run without a result event is invalid', () => {
    assert.deepEqual(classifyDataRun({ status: 0, stdout: codemode }), {
      ok: false,
      reason: 'the stream has no result event',
    })
  })
})

describe('the data task flag is checked with a message', () => {
  it('Proves C2: an unknown task names data', () => {
    assert.equal(flagError(1, undefined, undefined, 'bogus'), '--task needs one of: data, edit')
  })

  it('Proves C2: the task excludes the mcp mode', () => {
    assert.equal(flagError(1, 'none', undefined, 'data'), '--task and --mcp-mode exclude each other')
  })

  it('Proves C2: the data task alone has no error', () => {
    assert.equal(flagError(1, undefined, undefined, 'data'), undefined)
  })
})

describe('the globals tell the model to load an MCP tool\'s arguments first', () => {
  const rule = (): string[] => describeCodemode().split('\n').filter(line => line.includes('ToolSearch'))

  it('the rule is conditional on the parameters not being in context', () => {
    assert.match(rule()[0] ?? '', /whose parameters are not already in your context/)
    assert.match(rule()[0] ?? '', /already in your context, call the tool without a ToolSearch\.$/)
  })

  it('the rule is stated once, with the original name', () => {
    assert.equal(rule().length, 1)
    assert.match(rule()[0] ?? '', /^- Before a first call to an MCP tool whose parameters are not already in your context, load them with ToolSearch `select:<full name>`/)
  })

  it('the code description of a connected tool carries no per-tool call line', () => {
    const text = codeDescription([{ name: 'mcp__plain__run', description: 'Runs.' }])
    assert.doesNotMatch(text, /ToolSearch/)
    assert.doesNotMatch(text, /tools\.mcp__plain__run\(args\)/)
  })
})

describe('an edit adoption run reports how the model renamed the constant', () => {
  const line = (event: Record<string, unknown>): string => `${JSON.stringify(event)}\n`
  const use = (name: string, input: Record<string, unknown>): string =>
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
  const done = line({ type: 'result', result: 'Changed four files.' })
  const roots: string[] = []
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  const fixture = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'edit-fixture-'))
    roots.push(root)
    for (const [path, source] of Object.entries(EDIT_SOURCES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), source)
    }
    return root
  }
  const renameIn = (root: string): void => {
    for (const path of Object.keys(EDIT_SOURCES)) {
      const file = join(root, path)
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll('MAX_RETRIES', 'RETRY_LIMIT'))
    }
  }
  const unused = Object.keys(EDIT_SOURCES).filter(path => !EDIT_SOURCES[path]?.includes('MAX_RETRIES'))
  const classify = (stdout: string, root: string, status = 0): unknown => classifyEditRun({ status, stdout }, root)

  it('Proves C2: the fixture has five files, four using the constant', () => {
    assert.equal(Object.keys(EDIT_SOURCES).length, 5)
    assert.equal(unused.length, 1)
    assert.ok(Object.keys(EDIT_SOURCES).every(path => path.startsWith('src/') && path.endsWith('.ts')))
  })

  it('Proves C2: a codemode-only run is correct with no direct or Bash edit', () => {
    const root = fixture()
    renameIn(root)
    assert.deepEqual(classify(use('mcp__codemode__codemode', { code: 'x' }) + done, root), {
      ok: true,
      tools: ['mcp__codemode__codemode'],
      usedCodemode: true,
      directEdits: 0,
      bashEdits: 0,
      correct: true,
    })
  })

  it('Proves C2: a direct-Edit-only run counts Edit and Write calls', () => {
    const root = fixture()
    renameIn(root)
    const stdout = use('Edit', { file_path: 'a' }) + use('Edit', { file_path: 'b' }) + use('Write', { file_path: 'c' }) + done
    assert.deepEqual(classify(stdout, root), {
      ok: true,
      tools: ['Edit', 'Edit', 'Write'],
      usedCodemode: false,
      directEdits: 3,
      bashEdits: 0,
      correct: true,
    })
  })

  it('Proves C2: Bash calls that edit files are counted, others are not', () => {
    const root = fixture()
    renameIn(root)
    const stdout =
      use('Bash', { command: "sed -i '' 's/MAX_RETRIES/RETRY_LIMIT/g' src/a.ts" }) +
      use('Bash', { command: "perl -pi -e 's/A/B/' src/b.ts" }) +
      use('Bash', { command: "cat > src/c.ts <<'EOF'\nx\nEOF" }) +
      use('Bash', { command: 'echo y >> src/d.ts' }) +
      use('Bash', { command: 'grep -rn MAX_RETRIES src' }) +
      use('Bash', { command: 'sed -n 1,5p src/a.ts' }) +
      done
    const outcome = classify(stdout, root) as { bashEdits: number; directEdits: number }
    assert.deepEqual([outcome.bashEdits, outcome.directEdits], [4, 0])
  })

  it('Proves C2: a leftover MAX_RETRIES is not correct', () => {
    const root = fixture()
    renameIn(root)
    const user = Object.keys(EDIT_SOURCES).find(path => EDIT_SOURCES[path]?.includes('MAX_RETRIES')) as string
    writeFileSync(join(root, user), `${readFileSync(join(root, user), 'utf8')}// MAX_RETRIES\n`)
    assert.equal((classify(done, root) as { correct: boolean }).correct, false)
  })

  it('Proves C2: touching the file that does not use the constant is not correct', () => {
    const root = fixture()
    renameIn(root)
    const other = unused[0] as string
    writeFileSync(join(root, other), `${readFileSync(join(root, other), 'utf8')}// touched\n`)
    assert.equal((classify(done, root) as { correct: boolean }).correct, false)
  })

  it('Proves C2: an untouched fixture is not correct', () => {
    assert.equal((classify(done, fixture()) as { correct: boolean }).correct, false)
  })

  it('Proves C2: a deleted fixture file is not correct and does not throw', () => {
    const root = fixture()
    renameIn(root)
    rmSync(join(root, unused[0] as string))
    assert.equal((classify(done, root) as { correct: boolean }).correct, false)
  })

  it('Proves C2: a non-zero exit or a missing result event is invalid', () => {
    const root = fixture()
    assert.deepEqual(classify(done, root, 1), { ok: false, reason: 'exit status 1' })
    assert.deepEqual(classify(use('Edit', {}), root), { ok: false, reason: 'the stream has no result event' })
  })

  it('Proves C2: --task takes data and edit, and --permission-mode takes auto, default and acceptEdits', () => {
    assert.equal(flagError(1, undefined, undefined, 'edit'), undefined)
    assert.equal(flagError(1, undefined, undefined, 'data'), undefined)
    assert.equal(flagError(1, undefined, undefined, 'bogus'), '--task needs one of: data, edit')
    for (const mode of ['auto', 'default', 'acceptEdits']) {
      assert.equal(flagError(1, undefined, undefined, 'edit', mode), undefined)
    }
    assert.equal(
      flagError(1, undefined, undefined, 'edit', 'plan'),
      '--permission-mode needs one of: auto, default, acceptEdits',
    )
  })
})
