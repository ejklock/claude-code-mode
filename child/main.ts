import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import type { CodemodeResult, CodemodeTool } from '@earendil-works/pi-codemode'
import { DISCOVERY_GLOBALS, discover } from '@earendil-works/pi-codemode/discovery'
import type { DiscoveryCatalog, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OUTPUT_BUDGET, withinBudget } from '../shared/budget.ts'
import {
  ANSWER_PATH,
  EXPOSED_TOOLS,
  declarationOf,
  mcpDeclarationOf,
  parseCallAnswer,
  parseRunRequest,
  scriptWithTmpdir,
} from '../shared/protocol.ts'
import type { CallAnswer, ChildMessage, McpTool } from '../shared/protocol.ts'

function send(message: ChildMessage): Promise<void> {
  return new Promise(resolve => process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve()))
}

/** Calls the script makes, waiting for the mod's answer to each over the socket. */
class AnswerBoard {
  private readonly waiting = new Map<number, (answer: CallAnswer) => void>()
  private nextId = 1

  async ask(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const id = this.nextId++
    const answered = new Promise<CallAnswer>((resolve, reject) => {
      this.waiting.set(id, resolve)
      signal.addEventListener('abort', () => reject(new Error('the script ended')), { once: true })
    })
    await send({ type: 'call', id, tool, input })
    const answer = await answered.finally(() => this.waiting.delete(id))
    if (!answer.ok) throw new Error(answer.error)
    return answer.text
  }

  /** Returns whether `answer` matched a waiting call. */
  deliver(answer: CallAnswer): boolean {
    const resolve = this.waiting.get(answer.id)
    resolve?.(answer)
    return resolve !== undefined
  }
}

class AnswerSocket {
  private readonly directory = mkdtempSync(join(tmpdir(), 'codemode-'))
  readonly path = join(this.directory, 'bridge.sock')
  private readonly server: Server

  constructor(board: AnswerBoard) {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const answer = parseCallAnswer(Buffer.concat(chunks).toString('utf8'))
        const isAccepted = req.method === 'POST' && req.url === ANSWER_PATH && answer !== undefined
        res.statusCode = isAccepted && board.deliver(answer) ? 204 : 400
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
    }).finally(() => rmSync(this.directory, { recursive: true, force: true }))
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

/** A folder of its own per run, so two runs never share or overwrite a file. */
function spillToFile(whole: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'codemode-output-')), 'output.txt')
  writeFileSync(path, whole, 'utf8')
  return path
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
    const board = new AnswerBoard()
    const socket = new AnswerSocket(board)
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
    const output = withinBudget(outputText(result), OUTPUT_BUDGET, spillToFile)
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
