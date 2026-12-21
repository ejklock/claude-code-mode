import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import type { CodemodeResult, CodemodeTool } from '@earendil-works/pi-codemode'
import { DISCOVERY_GLOBALS, discover } from '@earendil-works/pi-codemode/discovery'
import type { DiscoveryCatalog, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import { timingSafeEqual } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import {
  ANSWER_PATH,
  EXPOSED_TOOLS,
  declarationOf,
  mcpDeclarationOf,
  parseCallAnswer,
  parseRunRequest,
  scriptWithTmpdir,
} from '../shared/protocol.ts'
import type { CallResult, ChildMessage, McpTool } from '../shared/protocol.ts'

function send(message: ChildMessage): Promise<void> {
  return new Promise(resolve => process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve()))
}

/** Calls the script makes, waiting for the mod's answer to each over the socket. */
class AnswerBoard {
  private readonly waiting = new Map<number, (answer: CallResult) => void>()
  private nextId = 1

  async ask(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const id = this.nextId++
    const answered = new Promise<CallResult>((resolve, reject) => {
      this.waiting.set(id, resolve)
      signal.addEventListener('abort', () => reject(new Error('the script ended')), { once: true })
    })
    await send({ type: 'call', id, tool, input })
    const answer = await answered.finally(() => this.waiting.delete(id))
    if (!answer.ok) throw new Error(answer.error)
    return answer.text
  }

  /** Returns whether `answer` matched a waiting call. */
  deliver(answer: CallResult): boolean {
    const resolve = this.waiting.get(answer.id)
    resolve?.(answer)
    return resolve !== undefined
  }
}

/** The variable through which the confinement launcher names the one directory the child may write in. */
const RUN_DIRECTORY_VARIABLE = 'CODEMODE_RUN_DIR'

/** The folder the socket lives in, and whether this child made it and so removes it. */
type SocketFolder = { directory: string; isOwned: boolean }

/**
 * Where the socket goes: the launcher's run directory when the variable is set, a folder of the child's own under the
 * temporary directory when it is not. A set variable that is not an absolute path to an existing directory never
 * falls back to the temporary directory, which a confined child cannot write.
 *
 * @param {NodeJS.ProcessEnv} environment - The child's environment.
 * @returns {SocketFolder | string} The folder, or the reason there is none.
 */
function socketFolder(environment: NodeJS.ProcessEnv): SocketFolder | string {
  const written = environment[RUN_DIRECTORY_VARIABLE]
  if (written === undefined) return { directory: mkdtempSync(join(tmpdir(), 'codemode-')), isOwned: true }
  const isDirectory = isAbsolute(written) && statSync(written, { throwIfNoEntry: false })?.isDirectory() === true
  return isDirectory
    ? { directory: written, isOwned: false }
    : `${RUN_DIRECTORY_VARIABLE} must be an absolute path to an existing directory, and is ${JSON.stringify(written)}`
}

/** Whether `presented` is this run's token, compared in a time that does not depend on where they differ. */
function isTokenOfRun(presented: string | undefined, token: string): boolean {
  if (presented === undefined) return false
  const given = Buffer.from(presented)
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * The socket the mod POSTs answers to. Any confined run can learn this socket's path, and have the bridge post there,
 * so an answer is delivered only with this run's token; any other gets 403 and leaves the call waiting.
 */
class AnswerSocket {
  private readonly directory: string
  private readonly isOwned: boolean
  readonly path: string
  private readonly server: Server

  constructor(board: AnswerBoard, folder: SocketFolder, token: string) {
    this.directory = folder.directory
    this.isOwned = folder.isOwned
    this.path = join(folder.directory, 'bridge.sock')
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const answer = parseCallAnswer(Buffer.concat(chunks).toString('utf8'))
        const isAnswer = req.method === 'POST' && req.url === ANSWER_PATH && answer !== undefined
        if (!isAnswer) res.statusCode = 400
        else if (!isTokenOfRun(answer.token, token)) res.statusCode = 403
        else res.statusCode = board.deliver(answer.result) ? 204 : 400
        res.end()
      })
    })
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.path, resolve)
    })
  }

  close(): Promise<void> {
    return new Promise<void>(resolve => {
      this.server.close(() => resolve())
      this.server.closeAllConnections()
    }).finally(() => {
      if (this.isOwned) rmSync(this.directory, { recursive: true, force: true })
    })
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function outputText(result: CodemodeResult): string {
  return result.output.flatMap(item => (item.type === 'text' ? [item.text] : [])).join('\n')
}

type DeclaredTool = DiscoveryTool & { name: string; description: string }

/** The `mcp__<server>` namespace of a tool named `mcp__<server>__<tool>`; a name of another shape has none. */
function namespaceOf(toolName: string): string | undefined {
  const server = /^mcp__(.+?)__/.exec(toolName)?.[1]
  return server === undefined ? undefined : `mcp__${server}`
}

function catalogOf(declared: readonly DeclaredTool[]): DiscoveryCatalog {
  const names = new Set(declared.flatMap(tool => (tool.namespace === undefined ? [] : [tool.namespace])))
  return { tools: declared, namespaces: [...names].map(name => ({ name })) }
}

/**
 * The namespace of every MCP tool. A call to a name under it that the run request does not list, such as a tool of a
 * server still connecting, goes to the mod as written instead of failing in the sandbox, and the mod decides it.
 */
const PENDING_NAMESPACE = 'mcp'

class CodemodeChild {
  async run(): Promise<void> {
    const request = parseRunRequest(await readStdin())
    if (request === undefined) {
      await send({ type: 'done', ok: false, error: 'the run request on standard input is malformed', output: '' })
      return
    }
    const folder = socketFolder(process.env)
    if (typeof folder === 'string') {
      await send({ type: 'done', ok: false, error: folder, output: '' })
      return
    }
    const board = new AnswerBoard()
    const socket = new AnswerSocket(board, folder, request.token)
    const declared = this.declaredTools(request.mcpTools)
    const sandbox = new CodemodeSandbox({
      tools: this.tools(board, declared),
      globals: this.discoveryGlobals(declared),
      timeoutMs: request.timeoutMs,
    })
    try {
      await socket.listen()
      await send({ type: 'listening', socketPath: socket.path })
      const result = await sandbox.execute(scriptWithTmpdir(request.code, request.tmpdir), {
        pendingNamespaces: [PENDING_NAMESPACE],
        executePending: (name, args, { signal }) => board.ask(name, this.asInput(args), signal),
      })
      await socket.close()
      await send(this.closing(result))
    } catch (error) {
      await socket.close()
      const message = error instanceof Error ? error.message : String(error)
      await send({ type: 'done', ok: false, error: message, output: '' })
    } finally {
      await sandbox.close()
    }
  }

  /** The tools a script of this run can call, built-ins first: the one list the sandbox and discovery both read. */
  private declaredTools(mcpTools: readonly McpTool[]): DeclaredTool[] {
    const builtIn = EXPOSED_TOOLS.map(name => ({ name, ...declarationOf(name) }))
    const mcp = mcpTools.map(tool => ({ name: tool.name, namespace: namespaceOf(tool.name), ...mcpDeclarationOf(tool) }))
    return [...builtIn, ...mcp]
  }

  private tools(board: AnswerBoard, declared: readonly DeclaredTool[]): CodemodeTool[] {
    return declared.map(({ namespace: _namespace, ...tool }) => ({
      ...tool,
      execute: (args, { signal }) => board.ask(tool.name, this.asInput(args), signal),
    }))
  }

  /** `api()` and its siblings, answered here from the declared tools: a discovery call never reaches the mod. */
  private discoveryGlobals(declared: readonly DeclaredTool[]): CodemodeTool[] {
    const catalog = catalogOf(declared)
    return DISCOVERY_GLOBALS.map(name => ({
      name,
      spread: true,
      execute: (args: unknown) => discover(catalog, name, Array.isArray(args) ? args : []),
    }))
  }

  private asInput(args: unknown): Record<string, unknown> {
    const isObject = typeof args === 'object' && args !== null && !Array.isArray(args)
    return isObject ? (args as Record<string, unknown>) : {}
  }

  private closing(result: CodemodeResult): ChildMessage {
    const output = outputText(result)
    return result.ok
      ? { type: 'done', ok: true, output }
      : { type: 'done', ok: false, error: errorText(result.error), output }
  }
}

/** A script's own error type leads its message; the generic `Error` adds nothing, so its message stands alone. */
function errorText(error: { kind: string; name?: string; message: string }): string {
  const typed = error.kind === 'script' && error.name !== undefined && error.name !== 'Error'
  return typed ? `${error.name}: ${error.message}` : error.message
}

await new CodemodeChild().run()
process.exit(0)
