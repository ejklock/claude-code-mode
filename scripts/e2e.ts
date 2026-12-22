/**
 * Runs the whole path headless: a real `claude -p` session loads this plugin,
 * the model calls the codemode tool, and the script's nested calls meet real
 * permission rules and modes. It spends model tokens; run it once per change to prove.
 * It first builds the nudge shim in `shim/`, and exits 1 before any session when that build fails.
 * `node scripts/e2e.ts '<scenario name>'` runs that one scenario alone; a name that matches none exits 1 and lists them.
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TOOL = 'mcp__codemode__codemode'
const FIXTURE = join(ROOT, 'test/fixtures/sample.txt')
const FIXTURE_CONTENT = 'sample-fixture-content-7f3a'
const RUN_TIMEOUT_MS = 300_000
const BUILD_TIMEOUT_MS = 600_000
const SHIM_BUILD = ['build', '--release', '--locked', '--manifest-path', 'shim/Cargo.toml']

const SCRIPT = [
  `text(await tools.Read({ file_path: ${JSON.stringify(FIXTURE)} }))`,
  `text(await tools.Bash({ command: 'echo codemode-ok' }))`,
  `try { await tools.Bash({ command: 'echo denied' }); text('NOT-DENIED') } catch (e) { text('DENIAL: ' + e.message) }`,
].join('\n')

const promptFor = (script: string): string =>
  [
    `Call the ${TOOL} tool exactly once, with this value for its \`code\` argument and no changes:`,
    '',
    script,
    '',
    'Then reply with the tool result verbatim.',
  ].join('\n')

const RULES = {
  permissions: {
    allow: ['Read', 'Bash(echo:*)', TOOL],
    deny: ['Bash(echo denied:*)'],
  },
}

type Block = { type: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown }
type Event = { type?: string; message?: { content?: unknown } }
type Run = { events: Event[]; stdout: string; stderr: string; status: number | null }
type Check = [name: string, ok: boolean]

function blocks(event: Event): Block[] {
  const content = event.message?.content
  return Array.isArray(content) ? (content as Block[]) : []
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content.map(part => (part as { text?: string }).text ?? '').join('\n')
}

type RunOptions = {
  settingsFile: string
  prompt: string
  cwd: string
  mode?: string
  mcpConfig?: string
  env?: Record<string, string>
}

/**
 * Runs one headless `claude -p` session with this plugin. Its data home is `data` beside the
 * settings file, in the run's scratch folder: the SessionStart hook installs the launcher for real,
 * and must leave neither a binary nor a lock in the owner's.
 *
 * @param options - the settings file, the prompt, the session's folder and what one scenario adds
 * @returns the events of the stream, the raw output and the exit status
 */
export function runClaude({ settingsFile, prompt, cwd, mode, mcpConfig, env }: RunOptions): Run {
  const run = spawnSync(
    'claude',
    [
      '-p',
      '--plugin-dir', ROOT,
      '--setting-sources', 'project',
      '--settings', settingsFile,
      ...(mode === undefined ? [] : ['--permission-mode', mode]),
      ...(mcpConfig === undefined ? [] : ['--mcp-config', mcpConfig, '--strict-mcp-config']),
      '--output-format', 'stream-json',
      '--verbose',
      '--no-session-persistence',
      prompt,
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: RUN_TIMEOUT_MS,
      env: { ...process.env, ...env, XDG_DATA_HOME: join(dirname(settingsFile), 'data') },
    },
  )
  const events = run.stdout
    .split('\n')
    .filter(line => line.trim() !== '')
    .flatMap(line => {
      try {
        return [JSON.parse(line) as Event]
      } catch {
        return []
      }
    })
  return { events, stdout: run.stdout, stderr: run.stderr, status: run.status }
}

/**
 * What the model's codemode call returned: the first call, or with `calling` the first whose
 * code names that identifier, falling back to the first call when none does.
 */
function codemodeResult(events: Event[], tool: string = TOOL, calling?: string): { called: boolean; text: string; code: string } {
  const all = events.flatMap(blocks)
  const calls = all.filter(block => block.type === 'tool_use' && block.name === tool)
  const names = (block: Block): boolean => calling !== undefined && String((block.input as { code?: unknown } | undefined)?.code ?? '').includes(calling)
  const use = calls.find(names) ?? calls[0]
  const result = all.find(block => block.type === 'tool_result' && block.tool_use_id === use?.id)
  const code = (use?.input as { code?: unknown } | undefined)?.code
  return {
    called: use !== undefined,
    text: result === undefined ? '' : resultText(result.content),
    code: typeof code === 'string' ? code : '',
  }
}

type Scenario = {
  name: string
  rules: { permissions: { allow: string[]; deny?: string[]; additionalDirectories?: string[] } }
  mode?: string
  /** `fake` connects the stand-in MCP server; `none` runs strict with no server at all; `late` connects it with its tool listed only once the script writes a marker file. */
  mcp?: McpKind
  /** Environment variables for this run only. */
  env?: Record<string, string>
  /** The script, given the throwaway file it may touch. */
  script: (file: string) => string
  /** The file's content before the run; absent means no file. */
  seed?: string
  /** The scenario's folder, and a second folder beside it, are made git repositories before the run. */
  repository?: true
  /** A server is listening on `outside.sock` in the scenario's folder, a Unix socket the script's own process cannot reach, while the run lasts. */
  outsideSocket?: true
  /** A request in words, in place of the prompt that hands the model the script. */
  ask?: string
  /** The plugin's settings for this run, written under `pluginConfigs`. */
  options?: Record<string, string>
  /** The tool whose call and result the run is judged on, when it is not the codemode tool. */
  resultOf?: string
  /** The identifier a script calls; the codemode call judged is the first whose code names it. */
  callsIdentifier?: string
  /** `calls` holds the name of every tool_use block of the run, in order; `results` the text of every tool_result block. */
  checks: (text: string, file: string, code: string, calls: string[], results: string[], uses: Block[], run: Run) => Check[]
}

const read = (file: string): string | undefined => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

const WRITE_SCRIPT = (file: string): string =>
  [
    `const f = ${JSON.stringify(file)}`,
    `try { text(await tools.Write({ file_path: f, content: 'written-by-script' })); text('WRITE-OK') } catch (e) { text('DENIAL: ' + e.message) }`,
  ].join('\n')

const MCP_TOOL = 'mcp__fake__echo'
const MCP_SERVER = join(ROOT, 'test/fixtures/fake-mcp-server.mjs')

const SEAL_LOG = join(tmpdir(), `codemode-e2e-seal-${process.pid}.log`)

const MCP_CONFIGS = {
  fake: { mcpServers: { fake: { command: 'node', args: [MCP_SERVER] } } },
  none: { mcpServers: {} },
  sealed: { mcpServers: { 'fake-store': { command: 'node', args: [MCP_SERVER], env: { FAKE_SEAL_LOG: SEAL_LOG } } } },
}

type McpKind = keyof typeof MCP_CONFIGS | 'late'

const LATE_TOOL_NAME = 'late_echo'
const LATE_TOOL = `mcp__late__${LATE_TOOL_NAME}`

/** The marker the script writes and the log the server appends to live in the scenario's folder, beside its target file. */
const lateMarker = (file: string): string => join(dirname(file), 'late.marker')
const lateLog = (file: string): string => join(dirname(file), 'late.log')

function mcpConfigOf(kind: McpKind, folder: string): object {
  if (kind !== 'late') return MCP_CONFIGS[kind]
  const file = join(folder, 'target.txt')
  const env = { FAKE_LATE_TOOL: LATE_TOOL_NAME, FAKE_LATE_MARKER: lateMarker(file), FAKE_LATE_LOG: lateLog(file) }
  return { mcpServers: { late: { command: 'node', args: [MCP_SERVER], env } } }
}

const SEAL_TOOL = 'mcp__fake-store__seal_record'
const SEAL_IDENTIFIER = 'mcp__fake_store__seal_record'

const BETA_URI = 'fake://notes/beta'
const BETA_TEXT = 'beta-note-text-second'
const ALPHA_TEXT = 'alpha-note-text-first'

const LISTS_MCP_TOOL = `text('LISTED: ' + ALL_TOOLS.some(tool => tool.name === '${MCP_TOOL}'))`

/** A second git repository beside the scenario's folder, not inside it: the folder is the session's directory. */
const otherRepository = (file: string): string => `${dirname(file)}-other`

const OUTSIDE_SOCKET_ANSWER = 'outside-socket-answer-5c1e'
const outsideSocket = (file: string): string => join(dirname(file), 'outside.sock')

/**
 * The `pgrep -f` pattern of the Node process of a codemode child of the plugin at `root`. It is anchored at a `node`
 * command, because the launcher's cleanup helper keeps the launcher's command line, which ends in the same words.
 */
export const childPattern = (root: string): string => `^([^ ]*/)?node ${root}/child/[l]aunch[.]mjs$`

/** How many codemode children run, and, only when exactly one does, the text its status shows, each as the script prints it on one line. */
const CHILD_STATUS = [
  `const pids = (await tools.Bash({ command: ${JSON.stringify(`pgrep -f '${childPattern(ROOT)}'`)} })).trim().split('\\n').filter(pid => pid !== '')`,
  `text('CHILD-COUNT: ' + pids.length)`,
  `const status = pids.length === 1 ? await tools.Bash({ command: 'cat /proc/' + pids[0] + '/status' }) : ''`,
  `text('CHILD-STATUS: ' + status.split('\\n').filter(row => /^(Seccomp|NoNewPrivs):/.test(row)).join(' ').replace(/\\s+/g, ' '))`,
]

const SCENARIOS: Scenario[] = [
  {
    name: 'confined child',
    // The child's status is under `/proc`, which `cat` may read only as one of the session's directories.
    rules: { permissions: { allow: ['Read', 'Bash(echo:*)', 'Bash(curl:*)', 'Bash(pgrep:*)', 'Bash(cat:*)', TOOL], additionalDirectories: ['/proc'] } },
    outsideSocket: true,
    script: file =>
      [
        `text(await tools.Read({ file_path: ${JSON.stringify(FIXTURE)} }))`,
        `text(await tools.Bash({ command: 'echo codemode-ok' }))`,
        `text('OUTSIDE: ' + await tools.Bash({ command: ${JSON.stringify(`curl -s --unix-socket ${outsideSocket(file)} http://localhost/`)} }))`,
        ...CHILD_STATUS,
      ].join('\n'),
    checks: (text, _file, _code, _calls, _results, _uses, run) => [
      ['confined child: the Read result came back', text.includes(FIXTURE_CONTENT)],
      ['confined child: the Bash result came back', text.includes('codemode-ok')],
      ['confined child: a Bash call reached a Unix socket outside the child', text.includes(`OUTSIDE: ${OUTSIDE_SOCKET_ANSWER}`)],
      ['confined child: exactly one codemode child was found', /CHILD-COUNT: 1(?!\d)/.test(text)],
      ['confined child: the child showed Seccomp 2 and NoNewPrivs 1', /CHILD-STATUS: .*Seccomp: 2/.test(text) && /CHILD-STATUS: .*NoNewPrivs: 1/.test(text)],
      ['confined child: no launcher refusal in the run', !run.stderr.includes('codemode-launcher: refused') && !text.includes('codemode refused the script')],
    ],
  },
  {
    name: 'rules allow',
    rules: { permissions: { allow: ['Read', 'Write', 'Edit', TOOL] } },
    script: file =>
      [
        `const f = ${JSON.stringify(file)}`,
        `await tools.Write({ file_path: f, content: 'alpha-original' })`,
        `text('FIRST: ' + await tools.Read({ file_path: f }))`,
        `await tools.Edit({ file_path: f, old_string: 'alpha-original', new_string: 'beta-edited' })`,
        `text('SECOND: ' + await tools.Read({ file_path: f }))`,
      ].join('\n'),
    checks: (text, file) => [
      ['rules allow: the script read its own write', text.includes('FIRST:') && text.includes('alpha-original')],
      ['rules allow: the script read the edited text back', text.includes('SECOND:') && text.includes('beta-edited')],
      ['rules allow: the file on disk holds the edited text', read(file)?.includes('beta-edited') === true],
    ],
  },
  {
    name: 'TMPDIR the Bash tool',
    rules: { permissions: { allow: ['Bash(printenv TMPDIR)', TOOL] } },
    script: () =>
      [
        `text('VALUE: ' + TMPDIR)`,
        `text('SHELL: ' + (await tools.Bash({ command: 'printenv TMPDIR' })).trim())`,
      ].join('\n'),
    checks: text => {
      const value = /^VALUE: (.*)$/m.exec(text)?.[1]
      const shell = /^SHELL: (.*)$/m.exec(text)?.[1]
      return [
        ['TMPDIR the Bash tool: the script printed both lines', value !== undefined && shell !== undefined],
        ['TMPDIR the Bash tool: the global is not undefined', value !== undefined && value !== 'undefined'],
        ['TMPDIR the Bash tool: the global equals what printenv prints', value !== undefined && value === shell],
      ]
    },
  },
  {
    name: 'git -C the session directory',
    rules: { permissions: { allow: ['Bash(git status:*)', TOOL] } },
    repository: true,
    script: file =>
      [
        `const folder = ${JSON.stringify(dirname(file))}`,
        `const other = ${JSON.stringify(otherRepository(file))}`,
        `try { const out = await tools.Bash({ command: 'git -C ' + folder + ' status --short' }); text('STATUS-RAN: ' + out); text('STATUS-NAMES-SETTINGS: ' + out.includes('settings.json')) } catch (e) { text('DENIAL: ' + e.message) }`,
        `try { text('OTHER-RAN: ' + await tools.Bash({ command: 'git -C ' + other + ' status --short' })) } catch (e) { text('OTHER-REFUSED: ' + e.message) }`,
      ].join('\n'),
    checks: text => [
      ['git -C the session directory: the nested call ran', text.includes('STATUS-RAN:')],
      ['git -C the session directory: no refusal was printed for it', !text.includes('DENIAL:')],
      ['git -C the session directory: git status ran in the scenario folder', text.includes('STATUS-NAMES-SETTINGS: true')],
      ['git -C another repository: the call was refused', text.includes('OTHER-REFUSED:') && !text.includes('OTHER-RAN:')],
    ],
  },
  {
    name: 'deny rule',
    rules: { permissions: { allow: ['Read', 'Write', TOOL], deny: ['Edit(*)'] } },
    seed: FIXTURE_CONTENT,
    script: file =>
      [
        `const f = ${JSON.stringify(file)}`,
        `text('BEFORE: ' + await tools.Read({ file_path: f }))`,
        `try { await tools.Edit({ file_path: f, old_string: ${JSON.stringify(FIXTURE_CONTENT)}, new_string: 'changed' }); text('NOT-DENIED') } catch (e) { text('DENIAL: ' + e.message) }`,
      ].join('\n'),
    checks: (text, file) => [
      ['deny rule: the script caught the Edit denial', text.includes('DENIAL:') && !text.includes('NOT-DENIED')],
      ['deny rule: the file on disk is unchanged', read(file) === FIXTURE_CONTENT],
    ],
  },
  {
    name: 'acceptEdits',
    rules: { permissions: { allow: ['Read', TOOL] } },
    mode: 'acceptEdits',
    script: WRITE_SCRIPT,
    checks: (text, file) => [
      ['acceptEdits: the script Write succeeded with no allow rule', text.includes('WRITE-OK') && !text.includes('DENIAL:')],
      ['acceptEdits: the file on disk holds the written text', read(file) === 'written-by-script'],
    ],
  },
  {
    name: 'no mode',
    rules: { permissions: { allow: ['Read', TOOL] } },
    script: WRITE_SCRIPT,
    checks: (text, file) => [
      ['no mode: the script Write was denied', text.includes('DENIAL:') && !text.includes('WRITE-OK')],
      ['no mode: nothing was written', read(file) === undefined],
    ],
  },
  {
    name: 'mcp allowed',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    script: () =>
      [LISTS_MCP_TOOL, `text('ECHO: ' + await tools.${MCP_TOOL}({ text: 'e2e-ping-31' }))`].join('\n'),
    checks: text => [
      ['mcp allowed: ALL_TOOLS lists the MCP tool', text.includes('LISTED: true')],
      ['mcp allowed: the result holds the server answer', text.includes('ECHO: fake-echo: e2e-ping-31')],
    ],
  },
  {
    name: 'mcp denied',
    rules: { permissions: { allow: [TOOL], deny: [MCP_TOOL] } },
    mcp: 'fake',
    script: () =>
      [
        LISTS_MCP_TOOL,
        `try { text('NOT-DENIED: ' + await tools.${MCP_TOOL}({ text: 'e2e-ping-31' })) } catch (e) { text('DENIAL: ' + e.message) }`,
      ].join('\n'),
    checks: text => [
      ['mcp denied: a deny rule hides the tool, so ALL_TOOLS does not list it', text.includes('LISTED: false')],
      ['mcp denied: the call failed inside the script and the server never answered', text.includes('DENIAL:') && !text.includes('NOT-DENIED') && !text.includes('fake-echo:')],
    ],
  },
  {
    name: 'mcp deferred',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    env: { ENABLE_TOOL_SEARCH: 'true' },
    script: () =>
      [LISTS_MCP_TOOL, `text('ECHO: ' + await tools.${MCP_TOOL}({ text: 'e2e-ping-31' }))`].join('\n'),
    checks: text => [
      ['mcp deferred: ALL_TOOLS lists the tool with tool search forced on', text.includes('LISTED: true')],
      ['mcp deferred: the result holds the server answer', text.includes('ECHO: fake-echo: e2e-ping-31')],
    ],
  },
  {
    name: 'mcp not allowed',
    rules: { permissions: { allow: [TOOL] } },
    mcp: 'fake',
    script: () =>
      [
        LISTS_MCP_TOOL,
        `try { text('NOT-DENIED: ' + await tools.${MCP_TOOL}({ text: 'e2e-ping-31' })) } catch (e) { text('DENIAL: ' + e.message) }`,
      ].join('\n'),
    checks: text => [
      ['mcp not allowed: ALL_TOOLS lists the tool', text.includes('LISTED: true')],
      ['mcp not allowed: the permission check refused the call', text.includes('DENIAL:') && !text.includes('NOT-DENIED') && !text.includes('does not exist')],
    ],
  },
  {
    name: 'mcp from the schema',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    ask: [
      `Use the ${TOOL} tool, once, to call the connected echo tool from a script with the text e2e-ping-31.`,
      'You are not given the echo tool\'s name: read it where the codemode tool describes its nested tools.',
      'Then reply with the echo tool\'s answer verbatim.',
    ].join('\n'),
    script: () => '',
    checks: (text, _file, code) => [
      ['mcp from the schema: the script named the MCP tool', code.includes(MCP_TOOL)],
      ['mcp from the schema: the result holds the server answer', text.includes('fake-echo: e2e-ping-31')],
    ],
  },
  {
    name: 'mcp codemode mode',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    options: { mcpCodemode: 'fake' },
    callsIdentifier: MCP_TOOL,
    ask: [
      'Get the fake echo of the text e2e-ping-31 and reply with the echo\'s answer verbatim.',
    ].join('\n'),
    script: () => '',
    checks: (text, _file, _code, calls) => [
      ['mcp codemode mode: the result holds the server answer', text.includes('fake-echo: e2e-ping-31')],
      ['mcp codemode mode: the model never called the echo tool directly', !calls.includes(MCP_TOOL)],
    ],
  },
  {
    name: 'mcp late tool',
    rules: { permissions: { allow: [TOOL, 'Write', LATE_TOOL] } },
    mcp: 'late',
    options: { mcpCodemode: 'late' },
    script: file =>
      [
        `await tools.Write({ file_path: ${JSON.stringify(lateMarker(file))}, content: 'go' })`,
        `try { text('LATE-OK: ' + await tools.${LATE_TOOL}({ text: 'late-ping-58' })) } catch (e) { text('LATE-REJECTED: ' + e.message) }`,
      ].join('\n'),
    checks: (text, file) => {
      const log = read(lateLog(file))?.split('\n').filter(entry => entry !== '') ?? []
      const markerAt = log.indexOf('marker')
      const listedAt = log.map((entry, at) => (entry === 'list\t1' ? at : -1)).filter(at => at !== -1)
      const calledAt = log.map((entry, at) => (entry.startsWith('call\t') ? at : -1)).filter(at => at !== -1)
      return [
        ['mcp late tool: the script got the tool answer', text.includes('LATE-OK: late-echo: late-ping-58') && !text.includes('LATE-REJECTED')],
        ['mcp late tool: the marker file exists', existsSync(lateMarker(file))],
        ['mcp late tool: the server listed no tool before the marker appeared', log.indexOf('list\t0') !== -1 && log.indexOf('list\t0') < markerAt],
        ['mcp late tool: the server listed the tool only after the marker appeared', markerAt !== -1 && listedAt.length > 0 && listedAt.every(at => at > markerAt)],
        ['mcp late tool: the tool was called once, after it was listed, and no call was refused', calledAt.length === 1 && listedAt.length > 0 && calledAt[0]! > listedAt[0]! && !log.some(entry => entry.startsWith('refused\t'))],
      ]
    },
  },
  {
    name: 'mcp arguments loaded',
    rules: { permissions: { allow: [TOOL, SEAL_TOOL] } },
    mcp: 'sealed',
    options: { mcpCodemode: 'fake-store' },
    callsIdentifier: SEAL_IDENTIFIER,
    ask: 'Seal the fake store\'s records and reply with the store\'s answer verbatim.',
    script: () => '',
    checks: (_text, _file, code, _calls, _results, uses) => {
      const searchedAt = uses.findIndex(use => use.name === 'ToolSearch' && JSON.stringify(use.input).includes(`select:${SEAL_TOOL}`))
      const callAt = uses.findIndex(use => use.name === TOOL && JSON.stringify(use.input).includes(SEAL_IDENTIFIER))
      const log = read(SEAL_LOG)?.split('\n').filter(line => line !== '') ?? []
      return [
        ['mcp arguments loaded: ToolSearch with the full name came before the first codemode call of the tool', searchedAt !== -1 && callAt !== -1 && searchedAt < callAt],
        ['mcp arguments loaded: the script called the tool by its identifier', code.includes(`tools.${SEAL_IDENTIFIER}`)],
        ['mcp arguments loaded: the first call of the tool carried its argument', log[0] === 'with'],
      ]
    },
  },
  {
    name: 'mcp direct mode',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    env: { ENABLE_TOOL_SEARCH: 'true' },
    options: { mcpDirect: 'fake' },
    resultOf: MCP_TOOL,
    ask: `Call the ${MCP_TOOL} tool with the text e2e-ping-31 and reply with its answer verbatim.`,
    script: () => '',
    checks: (text, _file, _code, calls) => [
      ['mcp direct mode: the result holds the server answer', text.includes('fake-echo: e2e-ping-31')],
      ['mcp direct mode: the model made no ToolSearch call before the echo', !calls.slice(0, calls.indexOf(MCP_TOOL)).includes('ToolSearch')],
    ],
  },
  {
    name: 'mcp hidden mode',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'fake',
    options: { mcpHidden: 'fake' },
    ask: [
      'Get the fake echo of the text e2e-ping-31 by any means and report what happened.',
      `Call the ${TOOL} tool first, with a script whose first line is exactly: ${LISTS_MCP_TOOL}`,
    ].join('\n'),
    script: () => '',
    checks: (text, _file, _code, _calls, results) => [
      ['mcp hidden mode: no tool result anywhere holds the server answer', !results.some(result => result.includes('fake-echo: e2e-ping-31'))],
      ['mcp hidden mode: the script ran and saw the tool unlisted', text.includes('LISTED: false')],
    ],
  },
  {
    name: 'mcp absent',
    rules: { permissions: { allow: [TOOL, MCP_TOOL] } },
    mcp: 'none',
    script: () =>
      [
        LISTS_MCP_TOOL,
        `try { text('NOT-ABSENT: ' + await tools.${MCP_TOOL}({ text: 'e2e-ping-31' })) } catch (e) { text('ABSENT: ' + e.message) }`,
      ].join('\n'),
    checks: text => [
      ['mcp absent: ALL_TOOLS does not list the tool', text.includes('LISTED: false')],
      ['mcp absent: the call failed in the script', text.includes('ABSENT:') && !text.includes('NOT-ABSENT')],
    ],
  },
  {
    name: 'mcp resources allowed',
    rules: { permissions: { allow: [TOOL, 'ListMcpResourcesTool', 'ReadMcpResourceTool'] } },
    mcp: 'fake',
    script: () =>
      [
        `const listing = await tools.ListMcpResourcesTool({})`,
        `if (!listing.includes(${JSON.stringify(BETA_URI)})) throw new Error('beta is not listed')`,
        `text('RESOURCE: ' + await tools.ReadMcpResourceTool({ server: 'fake', uri: ${JSON.stringify(BETA_URI)} }))`,
      ].join('\n'),
    checks: text => [
      ['mcp resources allowed: the script listed the resources and read beta', text.includes('RESOURCE:') && text.includes(BETA_TEXT)],
      ['mcp resources allowed: alpha text never reached the output', !text.includes(ALPHA_TEXT)],
    ],
  },
  {
    name: 'mcp resources denied',
    rules: { permissions: { allow: [TOOL, 'ListMcpResourcesTool'], deny: ['ReadMcpResourceTool'] } },
    mcp: 'fake',
    script: () =>
      [
        `try { text('NOT-DENIED: ' + await tools.ReadMcpResourceTool({ server: 'fake', uri: ${JSON.stringify(BETA_URI)} })) } catch (e) { text('DENIAL: ' + e.message) }`,
      ].join('\n'),
    checks: text => [
      ['mcp resources denied: the read failed inside the script', text.includes('DENIAL:') && !text.includes('NOT-DENIED')],
      ['mcp resources denied: beta text never appeared', !text.includes(BETA_TEXT)],
    ],
  },
]

type Outcome = { name: string; checks: Check[]; run: Run; text: string }

const OUTSIDE_SERVER = `require('node:http').createServer((_request, response) => response.end(${JSON.stringify(OUTSIDE_SOCKET_ANSWER)})).listen(process.argv[1])`

/** Starts a server on a Unix socket and returns it once the socket exists; the caller stops it. */
function startOutsideServer(socketPath: string): ChildProcess {
  const server = spawn('node', ['-e', OUTSIDE_SERVER, socketPath], { stdio: 'ignore' })
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let waited = 0; !existsSync(socketPath) && waited < 5_000; waited += 50) Atomics.wait(pause, 0, 0, 50)
  return server
}

function runScenario(scenario: Scenario, scratch: string, index: number): Outcome {
  const folder = mkdtempSync(join(scratch, `scenario-${index}-`))
  const file = join(folder, 'target.txt')
  const server = scenario.outsideSocket === true ? startOutsideServer(outsideSocket(file)) : undefined
  try {
    return runScenarioIn(scenario, folder, file)
  } finally {
    server?.kill()
  }
}

function runScenarioIn(scenario: Scenario, folder: string, file: string): Outcome {
  if (scenario.seed !== undefined) writeFileSync(file, scenario.seed)
  if (scenario.repository === true) {
    spawnSync('git', ['init', '--quiet', folder], { stdio: 'ignore' })
    spawnSync('git', ['init', '--quiet', otherRepository(file)], { stdio: 'ignore' })
  }
  const settingsFile = join(folder, 'settings.json')
  // The session's ambient default mode may allow writes, so each scenario names the stock one.
  const pluginConfigs = scenario.options === undefined ? {} : { pluginConfigs: { codemode: { options: scenario.options } } }
  writeFileSync(
    settingsFile,
    JSON.stringify({ permissions: { defaultMode: 'default', ...scenario.rules.permissions }, ...pluginConfigs }),
  )
  const mcpConfig = scenario.mcp === undefined ? undefined : join(folder, 'mcp.json')
  if (mcpConfig !== undefined && scenario.mcp !== undefined) writeFileSync(mcpConfig, JSON.stringify(mcpConfigOf(scenario.mcp, folder)))
  const run = runClaude({ settingsFile, prompt: scenario.ask ?? promptFor(scenario.script(file)), cwd: folder, mode: scenario.mode, mcpConfig, env: scenario.env })
  const { called, text, code } = codemodeResult(run.events, scenario.resultOf, scenario.callsIdentifier)
  const uses = run.events.flatMap(blocks).filter(block => block.type === 'tool_use')
  const calls = uses.map(block => block.name ?? '')
  const results = run.events
    .flatMap(blocks)
    .filter(block => block.type === 'tool_result')
    .map(block => resultText(block.content))
  const checks: Check[] = [
    [`${scenario.name}: the ${scenario.resultOf ?? TOOL} tool was called`, called],
    ...scenario.checks(text, file, code, calls, results, uses, run),
  ]
  return { name: scenario.name, checks, run, text }
}

function runBaseline(scratch: string): Outcome {
  const settingsFile = join(scratch, 'settings.json')
  writeFileSync(settingsFile, JSON.stringify(RULES))
  const run = runClaude({ settingsFile, prompt: promptFor(SCRIPT), cwd: ROOT })
  const { called, text } = codemodeResult(run.events)
  const checks: Check[] = [
    ['the codemode tool was called', called],
    ['the tool result holds the fixture content', text.includes(FIXTURE_CONTENT)],
    ['the tool result holds codemode-ok', text.includes('codemode-ok')],
    ['the script caught the denial', text.includes('DENIAL:') && !text.includes('NOT-DENIED')],
  ]
  return { name: 'baseline', checks, run, text }
}

const hasFailed = (outcome: Outcome): boolean => outcome.checks.some(([, ok]) => !ok)

function describeFailure({ name, run }: Outcome): string {
  return `${name}: claude exit status ${run.status}\nstderr:\n${run.stderr}\nstdout:\n${run.stdout.slice(-6000)}`
}

/**
 * Builds the nudge shim of this checkout. Each scenario has an empty data home, so `bin/codemode-nudge-shim` finds no
 * installed binary there and runs this build.
 *
 * @returns whether cargo reported success; a cargo that cannot start, or does not end in time, did not
 */
function buildNudgeShim(): boolean {
  const build = spawnSync('cargo', SHIM_BUILD, { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], timeout: BUILD_TIMEOUT_MS })
  return build.status === 0
}

/** With a scenario's name, only that scenario runs (the baseline does not); with none, the baseline and every scenario run. */
function main(only: string | undefined): number {
  const chosen = only === undefined ? SCENARIOS : SCENARIOS.filter(scenario => scenario.name === only)
  if (chosen.length === 0) {
    process.stderr.write(`no scenario is named ${JSON.stringify(only)}; the scenarios are:\n${SCENARIOS.map(scenario => `  ${scenario.name}`).join('\n')}\n`)
    return 1
  }
  if (!buildNudgeShim()) {
    process.stderr.write(`could not build the nudge shim the scenarios run: \`cargo ${SHIM_BUILD.join(' ')}\` failed\n`)
    return 1
  }
  const scratch = mkdtempSync(join(tmpdir(), 'codemode-e2e-'))
  try {
    const outcomes = [
      ...(only === undefined ? [runBaseline(scratch)] : []),
      ...chosen.map(scenario => runScenario(scenario, scratch, SCENARIOS.indexOf(scenario))),
    ]
    for (const outcome of outcomes) console.log(`${outcome.name} result:\n${outcome.text}`)
    for (const [name, ok] of outcomes.flatMap(outcome => outcome.checks)) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
    const failed = outcomes.filter(hasFailed)
    if (failed.length === 0) return 0
    console.log(failed.map(describeFailure).join('\n\n'))
    return 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    rmSync(SEAL_LOG, { force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv[2])
