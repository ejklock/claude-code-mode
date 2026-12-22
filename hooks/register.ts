import { atom, update } from 'claude-code'
import type { Register, ToolInfo } from 'claude-code'

import { CodemodeBridge } from './bridge.ts'
import type { TmpdirState } from './bridge.ts'
import { BASH_NOTE, GUIDELINE, codeDescription, describeCodemode } from './describe.ts'
import { exposureSync, registerExposure, withoutHidden } from './expose.ts'
import { LauncherCache, isExecutableFile, saveOutputFile } from './launcher.ts'
import { readExposure } from './exposure.ts'
import { readNodeCommand } from './node-command.ts'
import { registerRender } from './render.tsx'
import { CODEMODE_TOOL_ID } from '../shared/protocol.ts'

// The state scan reads the reference from this file, so render.tsx spells its
// own; an invariant spec fails when the two differ.
const RUNS = atom({ plugin: 'codemode', key: 'runs' } as const, [])

const TOOL_NAME = 'codemode'
const SCRIPT_TIMEOUT_MS = 120_000

const TOOL_ID = CODEMODE_TOOL_ID

/** The `code` property's description carries one section per built-in tool and one line per MCP server, which the engine sends whole. */
const inputSchemaWith = (codeText: string) => ({
  type: 'object',
  properties: { code: { type: 'string', description: codeText } },
  required: ['code'],
})

type ListTools = () => Promise<ToolInfo[]>

/** The `code` description for the tools connected now; `undefined` when the list cannot be read. */
async function readCodeText(list: ListTools): Promise<string | undefined> {
  try {
    const tools = await list()
    const mcp = tools.filter(tool => tool.mcp && tool.name !== TOOL_ID)
    return codeDescription(mcp.map(({ name, description }) => ({ name, description })))
  } catch {
    return undefined
  }
}

// What the session knows of the Bash tool's temporary directory, cleared at each session start. Like `registeredText`
// it is lost on a hot reload, which costs one more read of the same value.
let sessionTmpdir: TmpdirState = { kind: 'unasked' }

export const register: Register = (on, options) => {
  // Read first so a bad setting fails the load.
  const exposure = readExposure(options)
  const nodeCommand = readNodeCommand(options)
  const askDialog = options.askDialog === true
  registerRender(on, options)
  registerExposure(on, exposure)
  const syncExposure = exposureSync(exposure)
  const visibleTools = async (list: ListTools): Promise<ToolInfo[]> => withoutHidden(exposure, await list())
  // Lost on a hot reload, which costs one more registration of the same text.
  let registeredText: string | undefined
  // What the session learned of the platform and the launcher, replaced at each session start, so a run after the
  // first spawns no probe. Lost on a hot reload, which costs one more probe.
  let sessionLauncher = new LauncherCache()

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    sessionTmpdir = { kind: 'unasked' }
    sessionLauncher = new LauncherCache()
    const codeText = (await readCodeText(() => visibleTools(() => $.tool.list()))) ?? codeDescription()
    await $.tool.register({ name: TOOL_NAME, description: describeCodemode(), inputSchema: inputSchemaWith(codeText) })
    registeredText = codeText
    return started
  })

  // MCP servers may connect or change after the session starts; the prompt cache
  // is spent only when the rendered sections differ from the last registered.
  on('turn.start', async ($, e, next) => {
    await syncExposure({ tool: { list: () => $.tool.list() }, ui: { invalidate: event => $.ui.invalidate(event) } })
    const codeText = await readCodeText(() => visibleTools(() => $.tool.list()))
    if (codeText !== undefined && codeText !== registeredText) {
      await $.tool.register({ name: TOOL_NAME, description: describeCodemode(), inputSchema: inputSchemaWith(codeText) })
      registeredText = codeText
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('tool.describe', { tool: TOOL_ID }, () => ({ description: describeCodemode(), isDeferred: false })).catch(
    (_$, e, next) => next(e),
  )

  on('tool.describe', { tool: 'Bash' }, async (_$, e, next) => {
    const answer = await next(e)
    if (answer.description.endsWith(BASH_NOTE)) return answer
    return { ...answer, description: `${answer.description}\n\n${BASH_NOTE}` }
  }).catch((_$, e, next) => next(e))

  on('prompt.compose', async (_$, e, next) => {
    const { sections } = await next(e)
    if (!e.tools.includes(TOOL_ID)) return { sections }
    return { sections: [...sections, { id: 'codemode:guideline', text: GUIDELINE, scope: 'session' as const }] }
  }).catch((_$, e, next) => next(e))

  on('tool.call', { tool: TOOL_ID }, async ($, e) => {
    if (typeof e.code !== 'string') return { deny: 'codemode needs a `code` string.' }
    const realPath = async (path: string) => (await $.fs.stat(path, { resolve: true })).realPath
    const bridge = new CodemodeBridge(
      {
        pluginRoot: $.plugin.root,
        nodeCommand,
        spawn: request => $.process.spawn(request),
        launcher: {
          lookUp: () =>
            sessionLauncher.lookUp({
              pluginRoot: $.plugin.root,
              readers: {
                uname: () => $.process.run(['uname', '-s']),
                xdgDataHome: () => $.env.get('XDG_DATA_HOME'),
                home: () => $.env.get('HOME'),
                manifest: () => $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`),
              },
              isExecutable: isExecutableFile(argv => $.process.run(argv)),
              statPath: path => $.fs.stat(path),
              now: () => $.clock.now(),
            }),
          forget: () => sessionLauncher.forgetLauncher(),
          temporaryDirectory: () => sessionLauncher.temporaryDirectory({ read: () => $.env.get('TMPDIR'), realPath }),
          realPath,
        },
        saveOutput: async whole =>
          saveOutputFile(whole, await $.env.get('TMPDIR'), {
            run: argv => $.process.run(argv),
            write: (path, text) => $.fs.write(path, text),
          }),
        checkTool: input => $.tool.check(input),
        cwd: () => $.session.cwd(),
        ...(askDialog ? { ask: (question: string, choices: readonly string[]) => $.ui.ask(question, choices) } : {}),
        callTool: input => $.tool.call(input),
        listTools: () => visibleTools(() => $.tool.list()),
        post: (url, init) => $.http.fetch(url, init),
        publish: async change => {
          await update($, RUNS, change)
        },
        now: () => $.clock.now(),
        sleep: (ms, signal) => $.clock.sleep(ms, signal && { signal }),
        tmpdir: () => sessionTmpdir,
        keepTmpdir: answer => {
          sessionTmpdir = answer
        },
      },
      SCRIPT_TIMEOUT_MS,
    )
    const outcome = await bridge.run(e.code, e.tool_use_id)
    return outcome.ok ? { result: outcome.output } : { deny: outcome.error }
  }).catch((_$, _e, next) => ({
    deny: `codemode failed unexpectedly: ${next.error.message ?? next.error.kind}`,
  }))
}
