import type {
  HookStream,
  HttpInit,
  HttpResponse,
  ProcessSpawnChunk,
  ProcessSpawnRequest,
  ProcessSpawnResult,
  ToolCallArgs,
  ToolCallResult,
  ToolCheckArgs,
  ToolCheckResult,
  ToolInfo,
} from 'claude-code'

import { OUTPUT_BUDGET, withinBudget } from '../shared/budget.ts'
import { toScriptIdentifier } from '../shared/identifier.ts'
import { LAUNCHER_REFUSED_EXIT, confinedArgv, isRunSocketPath, launcherRefusalLine, missingLauncherLine } from './launcher.ts'
import type { LauncherLookup, TemporaryDirectory } from './launcher.ts'
import { ANSWER_PATH, CODEMODE_TOOL_ID, isExposedTool, isTmpdir, parseChildMessage } from '../shared/protocol.ts'
import type { CallAnswer, CallResult, ChildMessage, McpTool, RunRequest } from '../shared/protocol.ts'
import type { CodemodeCall, CodemodeCallState, CodemodeRun } from '../types/index.d.ts'

/**
 * What the bridge needs of the engine. The hooks loader refuses a module that
 * passes `$` around, so the hook builds these closures where it spells `$`.
 */
export type BridgeHost = {
  pluginRoot: string
  /** The command that starts the child: a path or a name on PATH. */
  nodeCommand: string
  spawn: (request: ProcessSpawnRequest) => HookStream<ProcessSpawnChunk, ProcessSpawnResult>
  /** The engine's permission verdict for a call, asked without running it. */
  checkTool: (input: ToolCheckArgs) => Promise<ToolCheckResult>
  /** The directory the session runs in now, absolute; a nested `cd` moves it, so it is read at each call. */
  cwd: () => Promise<string>
  /**
   * The engine's own question dialog, resolving to the chosen label and rejecting when dismissed or when no one can be
   * asked. Absent, an `ask` verdict is refused; present, the user's press decides it.
   */
  ask?: (question: string, options: readonly string[]) => Promise<string>
  callTool: (input: ToolCallArgs) => Promise<ToolCallResult>
  /** The tools the model has now, built-in and MCP alike. */
  listTools: () => Promise<ToolInfo[]>
  post: (url: string, init: HttpInit) => Promise<HttpResponse>
  /** Applies a change to the runs the transcript draws from. */
  publish: (change: (runs: CodemodeRun[]) => CodemodeRun[]) => Promise<void>
  now: () => Promise<number>
  /** Resolves after `ms` milliseconds and rejects once `signal` aborts; the hooks loader gives a module no timer of its own. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /** What the session knows of the Bash tool's temporary directory. */
  tmpdir?: () => TmpdirState
  /** Keeps what a read learned for the session. With `tmpdir`, it lets the bridge read at all. */
  keepTmpdir?: (answer: TmpdirAnswer) => void
  /**
   * What the bridge asks of the host to start the child through the confinement launcher. Absent, the child starts
   * as the node command alone; present, a run whose platform cannot be determined, or a Linux run for which no
   * launcher is found, is refused. The launcher removes the run directory itself when the child ends.
   */
  launcher?: {
    /** How the run starts; rejects when the host's platform cannot be determined. */
    lookUp: () => Promise<LauncherLookup>
    /** Drops the launcher the session kept. */
    forget: () => void
    /** The `TMPDIR` the launcher was started with, and where it lands. */
    temporaryDirectory: () => Promise<TemporaryDirectory>
    /** Where the path lands once every symbolic link is followed; absent when it leads nowhere. */
    realPath: (path: string) => Promise<string | undefined>
  }
  /**
   * Stores an output past the budget outside the child and resolves to the file's path, or rejects with the reason it
   * could not. Absent, such an output is cut and says it could not be saved.
   */
  saveOutput?: (whole: string) => Promise<string>
}

/** The session's knowledge of the Bash tool's temporary directory: `known` holds the value, `none` is an allowed read that gave none. */
export type TmpdirAnswer = { kind: 'known'; value: string } | { kind: 'none' }

/** `unasked` until a read is allowed and completes, then the answer it gave. */
export type TmpdirState = { kind: 'unasked' } | TmpdirAnswer

/**
 * How long a failed run waits for the child's closing line, so a script error is not lost to a late-answer failure,
 * and for nested calls still running once the child has ended; the ledger then lists those as unknown.
 */
export const CLOSING_GRACE_MS = 2000

/** How long a script's call to an MCP tool missing from the run's list waits for the tool to be listed, in milliseconds. */
export const PENDING_TOOL_WAIT_MS = 15_000
/** The pause between two reads of the session's tools while such a call waits, in milliseconds. */
export const PENDING_TOOL_POLL_MS = 500

/** Runs kept in `$.state`: the transcript rarely draws more than the latest few. */
export const RUN_LIMIT = 20
/** Calls kept per run; a script looping over files would otherwise grow one value without end. */
export const CALL_LIMIT = 100
const LABEL_CHARS = 80
const REASON_CHARS = 120
const ARGS_CHARS = 80

type Settled = {
  answer: CallResult
  state: Exclude<CodemodeCallState, 'running'>
  reason?: string
  /** Ledger only: the call may have taken effect though no answer says so; the transcript state stays as it is. */
  unknown?: true
  /** Ledger only: the tool held the input read-only, so redoing the call is safe; set on done calls. */
  readOnly?: true
}

// Built from strings so the source holds no raw control character. CSI and OSC
// sequences go whole; a lone ESC with its next character goes after them.
const ESCAPE_SEQUENCES = new RegExp(
  ['\\u001b\\[[0-9;?]*[ -/]*[@-~]', '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?', '\\u001b.?'].join('|'),
  'g',
)
// Besides the C0 controls and DEL: NEL, the line and paragraph separators and the bidirectional controls, which
// reorder or break what a user reads.
const CONTROL_CHARACTERS = new RegExp('[\\u0000-\\u001f\\u007f\\u0085\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]', 'g')
const LINE_BREAKS = new RegExp('[\\r\\n\\u0085\\u2028\\u2029]')

const MCP_TOOL_PREFIX = 'mcp__'

/**
 * What a refused Bash call is told it may do instead. The refusal's cause is the engine's, and its wording changes
 * between builds, so one fixed sentence names what is refused there and the rewrite of each: a shell variable, a loop
 * or `$(…)` (moved to JavaScript), a relative path after a `cd` (an absolute path), a redirection into a project file
 * (`tools.Write`), git in another checkout and a command no allow rule covers (the direct call). Pipes, `&&` and
 * redirections such as `2>&1` are not refused, so the sentence says they are fine. A `cd` into the session's own
 * directory also runs, but it moves the session's directory, so the sentence does not recommend it.
 */
const BASH_REWRITE_HINT =
  "Inside codemode a Bash command runs when an allow rule covers it; pipes, `&&` and redirections such as `2>&1` are fine. To run it there, move a shell variable, a loop or `$(…)` to JavaScript and interpolate the value into the command, name files by absolute path instead of `cd`, and write a project file with `tools.Write` instead of a redirection. Git in another checkout, or a command no allow rule covers, is the direct call."

/**
 * What the model is told after a refused `ask`: the call did not run, and the same call made directly goes to the
 * session's permission mode. An MCP tool's arguments must be loaded first, as they are not known outside codemode.
 */
function directCallHint(tool: string): string {
  const load = tool.startsWith(MCP_TOOL_PREFIX) ? `Load its arguments with ToolSearch \`select:${tool}\`, then make` : 'You may make'
  const direct = `It did not run. ${load} the same call directly, outside codemode, where the session's permission mode decides it.`
  return tool === 'Bash' ? `${direct} ${BASH_REWRITE_HINT}` : direct
}

/**
 * The one command shape rewritten: `git -C <path> <rest>` at the very start, the path bare or in one pair of matching
 * quotes, and a rest that neither starts with an operator, a comment or a backslash nor opens a second `-C`. A path with
 * an expansion, a glob (`^` is one under zsh's extended globbing) or a backslash matches no form, so it stays as written.
 */
const LEADING_GIT_C =
  /^git +-C +(?:'([^'\n]*)'|"([^"$`\\!\n]*)"|([^\s'"\\$`;&|<>()*?[\]{}~!#^]+)) +(?!-C)([^\s;&|<>()#\\][\s\S]*)$/

function withoutTrailingSlashes(path: string): string {
  let end = path.length
  while (end > 0 && path[end - 1] === '/') end -= 1
  return path.slice(0, end)
}

/**
 * The command without its leading `git -C <directory>` pair when that path is the session's directory. `git X` already
 * runs in that directory, so the shorter command is the same one and the engine can judge it by its own rules. The
 * compare is the literal path, trailing slashes aside: no resolution, no symlinks, no `..`.
 *
 * @param {string} command - The Bash command as the script wrote it.
 * @param {string} directory - The session's current directory, absolute.
 * @returns {string} `git <rest>` when the shape and the directory match; otherwise `command` itself.
 */
export function withoutSessionGitC(command: string, directory: string): string {
  const session = withoutTrailingSlashes(directory)
  if (!directory.startsWith('/') || session === '') return command
  const match = LEADING_GIT_C.exec(command)
  if (match === null) return command
  const path = match[1] ?? match[2] ?? match[3] ?? ''
  return withoutTrailingSlashes(path) === session ? `git ${match[4] ?? ''}` : command
}

function cut(line: string, limit: number, mark = '…'): string {
  return line.length > limit ? `${line.slice(0, limit - mark.length)}${mark}` : line
}

/** One printable line: what the state keeps must not carry a terminal's control codes. */
function firstLine(text: string, limit: number): string {
  const first = text.split(LINE_BREAKS)[0] ?? ''
  return cut(first.replace(ESCAPE_SEQUENCES, '').replaceAll('\t', ' ').replace(CONTROL_CHARACTERS, '').trim(), limit)
}

/** The longest call the dialog shows; a longer one is refused rather than cut, so nothing is ever hidden. */
export const SHOWN_CALL_CHARS = 1500
const SHOWN_REASON_CHARS = 120

/** Every code unit outside printable ASCII as a `\uXXXX` escape, so no invisible or reordering character reaches a dialog. */
function asciiOnly(text: string): string {
  return text.replace(/[^ -~]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function sortKeys(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
}

/**
 * What the user is asked to approve: the tool and its whole input as JSON with sorted keys, printable ASCII only.
 */
function describeCall(tool: string, input: Record<string, unknown>): string {
  return `${asciiOnly(tool)} ${asciiOnly(JSON.stringify(input, sortKeys))}`
}

function labelOf(input: Record<string, unknown>): string {
  const target = input.file_path ?? input.command
  return typeof target === 'string' ? firstLine(target, LABEL_CHARS) : ''
}

/**
 * The runs with `run` in the place of its older self, or added after the others. One that was already drawn and is no
 * longer among them was pushed out by newer runs, and stays out.
 */
function placeRun(runs: CodemodeRun[], run: CodemodeRun, wasDrawn: boolean): CodemodeRun[] {
  if (runs.some(held => held.id === run.id)) return runs.map(held => (held.id === run.id ? run : held))
  return wasDrawn ? runs : [...runs, run].slice(-RUN_LIMIT)
}

function withCall(run: CodemodeRun, call: CodemodeCall): CodemodeRun {
  const calls = [...run.calls, call]
  const dropped = Math.max(0, calls.length - CALL_LIMIT)
  return { ...run, calls: calls.slice(dropped), omitted: run.omitted + dropped }
}

/**
 * Publishes one run's progress for the transcript to draw. Drawing is a side view: no nested call waits for it, and a
 * failed publish never reaches the script or the model.
 *
 * The run is kept here, whole, and this is its only writer. One write is under way at a time, and what changes
 * meanwhile goes into the next one: `publish` is tried again when another write came first, so one write per event
 * would make the parallel calls of a run compete, in tries that grow with the square of their number.
 */
class RunTracker {
  private readonly host: BridgeHost
  private readonly runId: string
  private run: CodemodeRun | undefined
  /** The events so far, each applied after the one before it. */
  private applied: Promise<void> = Promise.resolve()
  private written: Promise<void> = Promise.resolve()
  private isWriting = false
  private isDirty = false
  private wasDrawn = false

  constructor(host: BridgeHost, runId: string) {
    this.host = host
    this.runId = runId
  }

  begin(code: string): void {
    this.record(startedAt => ({
      id: this.runId,
      startedAt,
      scriptWidth: Math.max(...code.split('\n').map(line => line.length)),
      calls: [],
      omitted: 0,
    }))
  }

  startCall(call: CallMessage): void {
    this.record((startedAt, run) => {
      const entry: CodemodeCall = { id: call.id, tool: call.tool, label: labelOf(call.input), state: 'running', startedAt }
      return run && withCall(run, entry)
    })
  }

  settleCall(id: number, settled: Settled): void {
    this.record((endedAt, run) => {
      const reason = settled.reason === undefined ? undefined : firstLine(settled.reason, REASON_CHARS)
      const patch = { state: settled.state, endedAt, ...(reason === undefined ? {} : { reason }) }
      return run && { ...run, calls: run.calls.map(call => (call.id === id ? { ...call, ...patch } : call)) }
    })
  }

  /**
   * Ends the run and waits for its last write, so the result is first drawn with the whole run, but never longer than
   * the grace. Past it, and for a call that settles later, the writes go on without anyone waiting.
   */
  async finish(): Promise<void> {
    this.record((endedAt, run) => run && { ...run, endedAt })
    const waiting = new AbortController()
    const grace = this.host.sleep(CLOSING_GRACE_MS, waiting.signal).catch(() => undefined)
    await Promise.race([this.applied.then(() => this.written), grace])
    waiting.abort()
  }

  /**
   * Applies one event to the run, in the order the events came, at the time the clock gives now. An event that fails,
   * as when the clock refuses it, and one of a run that never began are left out.
   *
   * @param {(at: number, run: CodemodeRun | undefined) => CodemodeRun | undefined} change - The run after the event.
   */
  private record(change: (at: number, run: CodemodeRun | undefined) => CodemodeRun | undefined): void {
    const time = (async () => this.host.now())()
    // Heard here too, as the time is awaited only once the earlier events are applied.
    time.catch(() => undefined)
    const applied = this.applied.then(async () => {
      const run = change(await time, this.run)
      if (run === undefined) return
      this.run = run
      this.isDirty = true
      if (!this.isWriting) this.written = this.write()
    })
    this.applied = applied.catch(() => undefined)
  }

  /** Writes the run until nothing changed since the last write began. A refused write is made up for by the next. */
  private async write(): Promise<void> {
    this.isWriting = true
    while (this.isDirty && this.run !== undefined) {
      this.isDirty = false
      const { run, wasDrawn } = this
      try {
        await this.host.publish(runs => placeRun(runs, run, wasDrawn))
        this.wasDrawn = true
      } catch {
        // The drawing is optional; the script's answers do not depend on it.
      }
    }
    this.isWriting = false
  }
}

type LedgerEntry = {
  id: number
  tool: string
  args: string
  state: CodemodeCallState
  detail: string
  unknown: boolean
  readOnly: boolean
}

const LEDGER_HEADING = 'Nested calls before the failure:'

function detailOf(settled: Settled): string {
  const text = settled.answer.ok ? settled.answer.text : (settled.reason ?? '')
  return firstLine(text, REASON_CHARS)
}

const MAY_HAVE_RUN = '(it may have taken effect; check before redoing it)'

function renderEntry(entry: LedgerEntry): string {
  const unknown = entry.unknown || entry.state === 'running'
  const detail = entry.state === 'running' ? 'no answer' : entry.detail
  const marked = entry.readOnly && entry.state === 'done' && !unknown
  const state = unknown ? 'unknown' : marked ? 'done (read-only)' : entry.state
  const text = detail === '' ? state : `${state}: ${detail}`
  return `#${entry.id} ${entry.tool} ${entry.args} — ${unknown ? `${text} ${MAY_HAVE_RUN}` : text}`
}

function renderOmitted(omitted: number): string[] {
  if (omitted === 0) return []
  return [`(${omitted} earlier ${omitted === 1 ? 'call' : 'calls'} left out)`]
}

/**
 * What the model reads after a failure: the nested calls that already ran.
 * It lives in the run state, apart from the published progress, which may fail.
 */
export class CallLedger {
  private entries: LedgerEntry[] = []
  private omitted = 0

  begin(call: CallMessage): void {
    const args = firstLine(JSON.stringify(call.input), ARGS_CHARS)
    this.entries.push({ id: call.id, tool: call.tool, args, state: 'running', detail: '', unknown: false, readOnly: false })
    const dropped = Math.max(0, this.entries.length - CALL_LIMIT)
    this.entries = this.entries.slice(dropped)
    this.omitted += dropped
  }

  settle(id: number, settled: Settled): void {
    this.entries = this.entries.map(entry =>
      entry.id === id ? { ...entry, state: settled.state, detail: detailOf(settled), unknown: settled.unknown === true, readOnly: settled.readOnly === true } : entry,
    )
  }

  /** The section to append to a failure's text; empty when no call was made. */
  render(): string {
    if (this.entries.length === 0) return ''
    return [LEDGER_HEADING, ...renderOmitted(this.omitted), ...this.entries.map(renderEntry)].join('\n')
  }
}

export type CodemodeOutcome = { ok: true; output: string } | { ok: false; error: string }

const APPROVE_LABEL = 'Allow'
const REFUSE_LABEL = 'Deny'

type Permit = { ok: true; consent?: { consent: string } } | { ok: false; reason: string }

/** The tool a call names under the session's own name for it, or the reason the call is refused. */
type Resolution = { kind: 'found'; name: string } | { kind: 'refused'; reason: string }

/** Whether a script may be waiting for this name: an `mcp__` name that is not the codemode tool, by name or script identifier. */
function isMcpToolName(written: string): boolean {
  return written.startsWith(MCP_TOOL_PREFIX) && toScriptIdentifier(written) !== toScriptIdentifier(CODEMODE_TOOL_ID)
}

/** The server of an MCP tool name: what lies between `mcp__` and the next `__`; a name of another shape has none. */
function serverOf(toolName: string): string | undefined {
  return /^mcp__(.+?)__/.exec(toolName)?.[1]
}

/**
 * What the session's visible MCP tools say of a written tool name: the exact name first, else the one tool whose
 * script identifier is the written name's. Several such tools, or a connected server that lists no such tool, refuse the
 * call; no answer means the tool may still appear.
 *
 * @param {string} written - The name as the script wrote it, `mcp__` prefix included.
 * @param {readonly McpTool[]} listed - The session's visible MCP tools now.
 * @returns {Resolution | undefined} The found tool or the refusal, or `undefined` when neither its name nor its server is listed.
 */
function lookUp(written: string, listed: readonly McpTool[]): Resolution | undefined {
  if (listed.some(tool => tool.name === written)) return { kind: 'found', name: written }
  const identifier = toScriptIdentifier(written)
  const same = listed.filter(tool => toScriptIdentifier(tool.name) === identifier)
  const [only] = same
  if (only !== undefined && same.length === 1) return { kind: 'found', name: only.name }
  if (same.length > 1) {
    const names = same.map(tool => tool.name).join(', ')
    return { kind: 'refused', reason: `MCP tool ${written} matches more than one connected tool (${names}); call one by its full name` }
  }
  // A server's own name may hold `__`, so a written name with more than one after `mcp__` does not say which server it means.
  const server = isUnambiguous(written) ? serverOf(written) : undefined
  const serverIdentifier = server === undefined ? undefined : toScriptIdentifier(server)
  const isServerListed = listed.some(tool => {
    const other = serverOf(tool.name)
    return other !== undefined && toScriptIdentifier(other) === serverIdentifier
  })
  if (!isServerListed) return undefined
  const reason = `MCP server ${server} is connected and offers codemode no tool ${written}: the server has no such tool, or it is hidden from codemode`
  return { kind: 'refused', reason }
}

/** The refusal of a call whose script ended before its tool was found. */
function scriptEnded(written: string): Resolution {
  return { kind: 'refused', reason: `MCP tool ${written}: the script ended before the tool appeared, so the call was not run` }
}

/** Whether an `mcp__` name holds no `__` after its server part, so its server is the text up to the first one. */
function isUnambiguous(toolName: string): boolean {
  const tool = /^mcp__.+?__(.+)$/.exec(toolName)?.[1]
  return tool !== undefined && !tool.includes('__')
}

type CallMessage = Extract<ChildMessage, { type: 'call' }>
type DoneMessage = Extract<ChildMessage, { type: 'done' }>

/** What the check of the announced socket found: the path answers are posted to, or the line that refuses the run. */
type SocketCheck = { kind: 'accepted'; path: string } | { kind: 'refused'; line: string }

/**
 * How long the host's reads may take before the run is refused, in milliseconds: those that look the launcher up
 * before the child starts, and those that check a confined child's socket.
 */
const HOST_READS_MS = 10_000

/** What a bounded wait on the host's reads came to: their answer, or why the bridge gave up on them. */
type Bounded<T> = { answered: true; value: T } | { answered: false; why: string }

/** The most bytes a Unix socket path holds: Linux's `sun_path` has 108, and one of them is the closing NUL. */
const SOCKET_PATH_BYTE_LIMIT = 107

/**
 * Whether the bridge can answer where the announced socket lands: only on a run directory's socket whose path, counted
 * in UTF-8 bytes, fits a Unix socket path.
 *
 * @param {string | undefined} landed - Where the announced path lands, if anywhere.
 * @param {string} temporaryDirectory - Where the launcher's temporary directory lands.
 * @returns {{ path: string } | { fault: string }} The path to post to, or why it cannot be.
 */
function judgeLanding(landed: string | undefined, temporaryDirectory: string): { path: string } | { fault: string } {
  if (landed === undefined || !isRunSocketPath(landed, temporaryDirectory)) {
    return { fault: 'it is not the socket of a run directory the launcher made there' }
  }
  const bytes = new TextEncoder().encode(landed).length
  if (bytes <= SOCKET_PATH_BYTE_LIMIT) return { path: landed }
  return { fault: `its real path takes ${bytes} bytes, over the ${SOCKET_PATH_BYTE_LIMIT} a Unix socket path can hold` }
}

type RunState = {
  /** The secret this run's child was given; every answer posted carries it. */
  token: string
  /** Started at the child's `listening` line; a nested call waits for it, and only such a call acts on a refusal. */
  socket: Promise<SocketCheck> | undefined
  closing: DoneMessage | undefined
  /** The child's output stream finished; a closing line may or may not have come. */
  childEnded: boolean
  /** The child was started through the launcher, so its exit code 125 is the launcher's refusal. */
  confined: boolean
  /** How the child ended, when its stream finished. */
  exitCode: number | null | undefined
  problem: string | undefined
  stderr: string
  /** The MCP tool names this run's script may call, besides the built-ins; a tool found while a call waited joins it. */
  mcpNames: Set<string>
  answers: Promise<void>[]
  /** Settles when a problem is recorded, so a read blocked on the child can stop. */
  aborted: Promise<void>
  abort: () => void
  /** Settles when the child's closing line arrives, so an open dialog can stop holding the result. */
  closed: Promise<void>
  close: () => void
  tracker: RunTracker
  ledger: CallLedger
}

const TOKEN_BYTES = 16

/** A run's token: random bytes in lowercase hex, which reach only this run's child, on its standard input. */
function newRunToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)), byte => byte.toString(16).padStart(2, '0')).join('')
}

function newRunState(tracker: RunTracker, mcpNames: Set<string>): RunState {
  let abort = (): void => {}
  const aborted = new Promise<void>(resolve => {
    abort = resolve
  })
  let close = (): void => {}
  const closed = new Promise<void>(resolve => {
    close = resolve
  })
  return {
    token: newRunToken(),
    closed,
    close,
    socket: undefined,
    closing: undefined,
    childEnded: false,
    confined: false,
    exitCode: undefined,
    problem: undefined,
    stderr: '',
    mcpNames,
    answers: [],
    aborted,
    abort,
    tracker,
    ledger: new CallLedger(),
  }
}

/** The script is over once the child closed, its stream finished or a problem was recorded; an approval then comes too late. */
function runEnded(state: RunState): boolean {
  return state.closing !== undefined || state.childEnded || state.problem !== undefined
}

function recordProblem(state: RunState, problem: string): void {
  state.problem ??= problem
  state.abort()
}

const STDERR_TAIL_CHARS = 2000
const BAD_LINE_CHARS = 200

/**
 * The text without the run's token. The token is cut out where a text enters the bridge, before anything shortens it:
 * a cut through the token would leave a part of it that no later replacement matches.
 */
function withoutToken(text: string, token: string): string {
  return text.replaceAll(token, '[token]')
}

/** The refusal of a confined child's socket, naming the path it announced, the directory it had to be under and why. */
function refusedSocket(socketPath: string, where: string, reason: string): SocketCheck {
  const named = JSON.stringify(socketPath.slice(0, BAD_LINE_CHARS))
  const line = `codemode refused the script: the child announced the socket ${named}, but the bridge answers only on a run directory's socket under ${where}: ${reason}`
  return { kind: 'refused', line }
}

/** How a refusal names the temporary directory: the value of `TMPDIR`, or what it gave when `/tmp` stands in. */
function temporaryDirectoryName({ written, fallback }: TemporaryDirectory): string {
  if (fallback === undefined) return `TMPDIR (${JSON.stringify(written)})`
  if (fallback.value === undefined) return `TMPDIR unset, so ${written}`
  return `TMPDIR (${JSON.stringify(fallback.value)}) is not an absolute path, so ${written}`
}

/** Keys the engine reserves on a call; a script must never set them. */
const RESERVED_KEYS = ['tool', 'tool_use_id', 'consent', 'agentId']

/** Cuts a byte stream into whole lines; a line may span pieces or share one. */
export class LineSplitter {
  /** The pieces of the line still open, joined only once its newline arrives. */
  private pending: string[] = []

  /**
   * Takes one chunk and returns the lines it completes. Only the new chunk is searched for a newline, so a line that
   * arrives in many chunks costs time linear in its length.
   *
   * @param {string} text - The next chunk of the stream.
   * @returns {string[]} The completed lines that are not blank, in order.
   */
  push(text: string): string[] {
    const lines: string[] = []
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      this.pending.push(text.slice(start, end))
      const line = this.pending.length === 1 ? (this.pending[0] ?? '') : this.pending.join('')
      this.pending = []
      if (line.trim() !== '') lines.push(line)
      start = end + 1
    }
    if (start < text.length) this.pending.push(text.slice(start))
    return lines
  }
}

/**
 * Runs one codemode script in a child process and serves the child's nested
 * tool calls through `$.tool.call`, so each runs under the session's
 * permission check and hooks.
 */
export class CodemodeBridge {
  private readonly host: BridgeHost
  private readonly timeoutMs: number
  private dialogs: Promise<void> = Promise.resolve()

  constructor(host: BridgeHost, timeoutMs: number) {
    this.host = host
    this.timeoutMs = timeoutMs
  }

  /** `runId` is the codemode call's tool_use_id, the key its transcript row draws from. */
  async run(code: string, runId: string): Promise<CodemodeOutcome> {
    const mcpTools = await this.connectedMcpTools()
    const tracker = new RunTracker(this.host, runId)
    tracker.begin(code)
    const tmpdir = await this.sessionTmpdir(code, tracker)
    const state = newRunState(tracker, new Set(mcpTools.map(tool => tool.name)))
    const { token } = state
    const request: RunRequest = { code, timeoutMs: this.timeoutMs, token, mcpTools, ...(tmpdir === undefined ? {} : { tmpdir }) }
    const exit = await this.readChild(JSON.stringify(request), state)
    await this.awaitAnswers(state)
    await tracker.finish()
    await this.applyBudget(state)
    return this.outcome(state, exit)
  }

  /** Cuts the output the result will show, saving the whole of it first, as the child sends it whole. */
  private async applyBudget(state: RunState): Promise<void> {
    const { closing } = state
    if (closing === undefined || (closing.ok && state.problem !== undefined)) return
    state.closing = { ...closing, output: await this.withinBudget(closing.output) }
  }

  private async withinBudget(output: string): Promise<string> {
    if (output.length <= OUTPUT_BUDGET) return output
    const saved = await this.saveWhole(output)
    return withinBudget(output, OUTPUT_BUDGET, () => {
      if (saved.ok) return saved.path
      throw new Error(saved.reason)
    })
  }

  private async saveWhole(whole: string): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
    try {
      if (this.host.saveOutput === undefined) throw new Error('the host has no place to keep it')
      return { ok: true, path: await this.host.saveOutput(whole) }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
  }

  /**
   * A script that ended well has all its calls answered; one that left a dialog open gave it the grace in `askUser`.
   * One that failed (a deadline included) may leave a call still running in the session; it is waited for only the
   * grace, then the ledger lists it as unknown. A call still waiting for the socket check is settled within
   * {@link HOST_READS_MS} of the child's `listening` line, so neither wait is left to a host read that never answers.
   */
  private async awaitAnswers(state: RunState): Promise<void> {
    const settled = Promise.allSettled(state.answers)
    if (state.closing?.ok === true && state.problem === undefined) {
      await settled
      return
    }
    await Promise.race([settled, this.host.sleep(CLOSING_GRACE_MS).catch(() => undefined)])
  }

  /**
   * The Bash tool's temporary directory for this run's script. The session reads it by running `printenv TMPDIR`
   * through the Bash tool, and only when the engine's verdict on that command is `allow`: no dialog is opened and no
   * other route is taken. A read the tool answered, with or without a value, settles the session's answer and is not
   * made again; a verdict that is not `allow`, a refusal by a hook or a failure to ask or call leaves the session
   * unasked. Nothing here fails the run.
   *
   * A session not asked yet stays so for a script whose text does not hold `TMPDIR`: as the session's first Bash call
   * the read waits for the user's shell profile and the sandbox, which is seconds, and few scripts use the value.
   *
   * @param {string} code - The script, searched as text: a name it builds or escapes is not seen.
   * @param {RunTracker} tracker - Draws the read in the run's progress when it is made.
   * @returns {Promise<string | undefined>} The kept or newly learned directory, or `undefined`.
   */
  private async sessionTmpdir(code: string, tracker: RunTracker): Promise<string | undefined> {
    const { tmpdir, keepTmpdir } = this.host
    if (tmpdir === undefined || keepTmpdir === undefined) return undefined
    try {
      const state = tmpdir()
      if (state.kind !== 'unasked') return state.kind === 'known' ? state.value : undefined
      if (!code.includes('TMPDIR')) return undefined
      const answer = await this.readTmpdir(tracker)
      if (answer === undefined) return undefined
      keepTmpdir(answer)
      return answer.kind === 'known' ? answer.value : undefined
    } catch {
      return undefined
    }
  }

  /** The answer of an allowed read the tool completed, or `undefined` when the read was not allowed or did not complete. */
  private async readTmpdir(tracker: RunTracker): Promise<TmpdirAnswer | undefined> {
    const verdict = await this.host.checkTool({ tool: 'Bash', input: { command: TMPDIR_COMMAND } })
    if (verdict.decision !== 'allow') return undefined
    // The child's own calls start at 1, so this call never shares an id with one of the script's.
    const read: CallMessage = { type: 'call', id: 0, tool: 'Bash', input: { command: TMPDIR_COMMAND } }
    tracker.startCall(read)
    const settled = await this.callTmpdirRead(read)
    tracker.settleCall(read.id, settled)
    if (settled.state === 'denied' || settled.unknown === true) return undefined
    const value = settled.answer.ok ? tmpdirFrom(settled.answer.text) : undefined
    return value === undefined ? { kind: 'none' } : { kind: 'known', value }
  }

  private async callTmpdirRead(read: CallMessage): Promise<Settled> {
    try {
      return settledResult(read, await this.host.callTool({ tool: 'Bash', command: TMPDIR_COMMAND } as ToolCallArgs))
    } catch (error) {
      return thrownOutcome(read.id, read.tool, error)
    }
  }

  /** A list that cannot be read leaves the script with the built-ins; the model is told nothing new. */
  private async connectedMcpTools(): Promise<McpTool[]> {
    try {
      const listed = await this.host.listTools()
      return listed
        .filter(tool => tool.mcp && tool.name !== CODEMODE_TOOL_ID)
        .map(({ name, description }) => ({ name, description }))
    } catch {
      return []
    }
  }

  private async readChild(input: string, state: RunState): Promise<string> {
    const argv = await this.childArgv(state)
    if (argv === undefined) return 'did not start'
    const stream = this.host.spawn({ argv, input })
    const lines = new LineSplitter()
    let hasStarted = false
    try {
      while (state.closing === undefined || state.problem === undefined) {
        const next = await Promise.race([stream.next(), state.aborted])
        if (next === undefined) break
        hasStarted = true
        if (next.done) {
          state.childEnded = true
          state.exitCode = next.value.code
          return this.describeExit(next.value.code, next.value.signal)
        }
        this.takeChunk(next.value, lines, state)
        if (await this.isCallRefused(state)) break
      }
      // Not awaited: a return() waits behind a read still pending on the child.
      stream.return({ code: null, signal: null }).catch(() => undefined)
      return 'killed by the mod'
    } catch (error) {
      // The engine rejects the first read of a child that cannot start: the launcher kept for the session may be gone.
      const gone = state.confined && !hasStarted ? await this.launcherGoneLine() : undefined
      recordProblem(state, gone ?? `the codemode child could not run: ${errorMessage(error)}`)
      return 'did not start'
    }
  }

  /**
   * Drops the launcher the session kept and looks it up again, to tell one that is gone from one that failed to start.
   *
   * @returns {Promise<string | undefined>} The refusal that says how to install it, when no launcher is found;
   *   `undefined` when one is there or the lookup gave no answer, so the error of the start stands.
   */
  private async launcherGoneLine(): Promise<string | undefined> {
    const { launcher, pluginRoot } = this.host
    if (launcher === undefined) return undefined
    launcher.forget()
    try {
      const looked = await this.withinBound(launcher.lookUp(), 'it did not answer')
      return looked.answered && looked.value.kind === 'missing' ? missingLauncherLine(looked.value, pluginRoot) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Whether a nested call was refused for the socket. While a call waits for the check, this waits with it, so no read
   * is left pending on the child and a refusal can end it at once. The wait ends with the check's own bound.
   *
   * @param {RunState} state - The run being read.
   * @returns {Promise<boolean>} `false` at once while the run has made no call.
   */
  private async isCallRefused(state: RunState): Promise<boolean> {
    return state.answers.length > 0 && (await state.socket)?.kind === 'refused'
  }

  /**
   * The answer of the host's reads, given {@link HOST_READS_MS}: past that, or when the host cannot wait, the bridge
   * gives up on them. The wait is aborted once the race is over, so none is left running.
   *
   * @param {Promise<T>} reads - The host's reads under way.
   * @param {string} late - Why the bridge gave up, when the time passed.
   * @returns {Promise<Bounded<T>>} The reads' answer, or why there is none.
   * @throws {Error} When the reads reject before the bridge gives up on them.
   */
  private async withinBound<T>(reads: Promise<T>, late: string): Promise<Bounded<T>> {
    const waiting = new AbortController()
    const bound = this.host.sleep(HOST_READS_MS, waiting.signal).then(
      (): Bounded<T> => ({ answered: false, why: late }),
      (error: unknown): Bounded<T> => ({ answered: false, why: `the bridge could not wait for the check: ${errorMessage(error)}` }),
    )
    try {
      return await Promise.race([reads.then((value): Bounded<T> => ({ answered: true, value })), bound])
    } finally {
      waiting.abort()
    }
  }

  /**
   * The command that starts the child. Where the host confines it, a run with no launcher found, a platform that could
   * not be determined, or a lookup that failed or did not end within {@link HOST_READS_MS}, ends here as a recorded
   * problem and no child starts: a missing confinement never means an unconfined run.
   *
   * @param {RunState} state - The run, which takes the problem and learns whether the launcher starts the child.
   * @returns {Promise<string[] | undefined>} The argument vector, or `undefined` when the run was refused.
   */
  private async childArgv(state: RunState): Promise<string[] | undefined> {
    const { pluginRoot, nodeCommand, launcher } = this.host
    const plain = [nodeCommand, `${pluginRoot}/child/launch.mjs`]
    if (launcher === undefined) return plain
    const refuse = (why: string): undefined => {
      recordProblem(state, `codemode refused the script: the confinement launcher could not be looked up: ${why}`)
    }
    try {
      const looked = await this.withinBound(launcher.lookUp(), `it did not answer within ${HOST_READS_MS / 1000} seconds`)
      if (!looked.answered) return refuse(looked.why)
      const found = looked.value
      if (found.kind === 'unconfined') return plain
      if (found.kind === 'missing') {
        recordProblem(state, missingLauncherLine(found, pluginRoot))
        return undefined
      }
      state.confined = true
      return confinedArgv(found.path, pluginRoot, nodeCommand)
    } catch (error) {
      return refuse(errorMessage(error))
    }
  }

  private takeChunk(chunk: ProcessSpawnChunk, lines: LineSplitter, state: RunState): void {
    // The stderr tail is searched whole, so a token split between two pieces is found once the second arrives.
    if (chunk.stream === 'stderr') state.stderr = withoutToken(state.stderr + chunk.text, state.token).slice(-STDERR_TAIL_CHARS)
    else for (const line of lines.push(chunk.text)) this.handleLine(withoutToken(line, state.token), state)
  }

  private describeExit(code: number | null, signal: string | null): string {
    if (code !== null) return `exited with code ${code}`
    return `was stopped by signal ${signal ?? 'unknown'}`
  }

  private handleLine(line: string, state: RunState): void {
    const message = parseChildMessage(line)
    if (message === undefined) {
      recordProblem(state, `the codemode child sent a malformed line: ${line.slice(0, BAD_LINE_CHARS)}`)
    } else {
      this.handleMessage(message, state)
    }
  }

  private handleMessage(message: ChildMessage, state: RunState): void {
    if (message.type === 'listening') {
      state.socket = this.checkSocket(message.socketPath, state.confined)
    } else if (message.type === 'done') {
      state.closing = message
      state.close()
    } else if (state.socket === undefined) {
      recordProblem(state, 'the codemode child asked for a tool before it announced its socket')
    } else {
      state.answers.push(this.serve(message, state.socket, state))
    }
  }

  /**
   * The socket the answers go to. A confined child may announce only a path that lands on the socket of a run
   * directory under the temporary directory, both resolved, and that fits a Unix socket path: anything else, such as a
   * link to a socket of another service, is refused with a line that names the path and `TMPDIR`, so the unconfined
   * bridge never connects there. The answers go where the path landed when it was checked. Another run's socket passes
   * this check, and its child refuses answers that lack its token. An unconfined run keeps the path it was given.
   * Nothing is recorded here: a run that asks for no tool never needs the socket, which its child removes as it ends.
   * The host's reads have {@link HOST_READS_MS}: past that, or when the host cannot wait, the socket is refused.
   *
   * @param {string} socketPath - The path from the child's `listening` line.
   * @param {boolean} confined - Whether the launcher started the child.
   * @returns {Promise<SocketCheck>} The path to post to, or the line that refuses the run.
   */
  private async checkSocket(socketPath: string, confined: boolean): Promise<SocketCheck> {
    const { launcher } = this.host
    if (!confined || launcher === undefined) return { kind: 'accepted', path: socketPath }
    const checked = await this.withinBound(this.readSocket(socketPath, launcher), `it could not be checked within ${HOST_READS_MS / 1000} seconds`)
    return checked.answered ? checked.value : refusedSocket(socketPath, 'TMPDIR', checked.why)
  }

  /** What the host's reads say of the socket a confined child announced; a read that fails refuses it. */
  private async readSocket(socketPath: string, launcher: NonNullable<BridgeHost['launcher']>): Promise<SocketCheck> {
    let temporary: TemporaryDirectory
    try {
      temporary = await launcher.temporaryDirectory()
    } catch (error) {
      return refusedSocket(socketPath, 'TMPDIR', `the bridge could not read TMPDIR: ${errorMessage(error)}`)
    }
    const where = temporaryDirectoryName(temporary)
    const { real } = temporary
    if (real === undefined) return refusedSocket(socketPath, where, 'that directory could not be resolved')
    try {
      const landing = judgeLanding(await launcher.realPath(socketPath), real)
      return 'path' in landing ? { kind: 'accepted', path: landing.path } : refusedSocket(socketPath, where, landing.fault)
    } catch (error) {
      return refusedSocket(socketPath, where, `it could not be checked: ${errorMessage(error)}`)
    }
  }

  private async serve(call: CallMessage, socket: Promise<SocketCheck>, state: RunState): Promise<void> {
    const checked = await socket
    if (checked.kind === 'refused') {
      recordProblem(state, checked.line)
      return
    }
    state.ledger.begin(call)
    state.tracker.startCall(call)
    const settled = await this.execute(call, state)
    state.ledger.settle(call.id, settled)
    state.tracker.settleCall(call.id, settled)
    try {
      const body: CallAnswer = { ...settled.answer, token: state.token }
      await this.host.post(`http://bridge${ANSWER_PATH}`, { method: 'POST', body: JSON.stringify(body), socketPath: checked.path })
    } catch (error) {
      // The child may be ending on a script error: the read goes on for its closing line, but only for the grace.
      state.problem ??= `the answer to a nested call could not reach the child: ${errorMessage(error)}`
      void this.host.sleep(CLOSING_GRACE_MS).then(state.abort, state.abort)
    }
  }

  /**
   * Whether the engine lets the call run. An `ask` verdict goes to the user's dialog when the host has one; the
   * press decides, and the `consent` key hands it to the engine's permission path as the user's own words.
   */
  private async permit(tool: string, input: Record<string, unknown>, state: RunState): Promise<Permit> {
    let decision: ToolCheckResult['decision']
    let reason: string | undefined
    try {
      const verdict = await this.host.checkTool({ tool, input })
      decision = verdict.decision
      reason = verdict.reason
    } catch (error) {
      return { ok: false, reason: `${tool}: the permission check failed: ${errorMessage(error)}` }
    }
    if (decision === 'allow') return { ok: true }
    reason ??= `the session's permission rules answer ${decision}`
    if (decision !== 'ask') return { ok: false, reason: `${tool}: ${reason}` }
    if (this.host.ask === undefined) return { ok: false, reason: `${tool}: ${reason} ${directCallHint(tool)}` }
    const ask = this.host.ask
    let shown: string
    try {
      shown = describeCall(tool, input)
    } catch {
      // Nesting deep enough to overflow the stack cannot be shown, so it cannot be asked about.
      return { ok: false, reason: `${tool}: the call is too long to show safely (nested too deep to show), so it was not run` }
    }
    if (shown.length > SHOWN_CALL_CHARS) {
      const detail = `${shown.length} characters, over the ${SHOWN_CALL_CHARS} that can be shown`
      return { ok: false, reason: `${tool}: the call is too long to show safely (${detail}), so it was not run` }
    }
    return this.inTurn(() => this.askUser(ask, tool, shown, reason, state))
  }

  /** One dialog at a time: the user answers each call's question on its own. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.dialogs.then(work, work)
    this.dialogs = turn.then(
      () => undefined,
      () => undefined,
    )
    return turn
  }

  private async askUser(
    ask: NonNullable<BridgeHost['ask']>,
    tool: string,
    shown: string,
    reason: string,
    state: RunState,
  ): Promise<Permit> {
    const over = `${tool}: the script ended before the question was answered, so the call was not run`
    if (runEnded(state)) return { ok: false, reason: over }
    const question = `Codemode asks to run ${shown}. ${asciiOnly(cut(reason, SHOWN_REASON_CHARS, '...'))} Allow it?`
    // The dialog cannot be closed from here: once the script has closed, the result waits for it only the grace.
    const closedAndWaited = state.closed.then(() => this.host.sleep(CLOSING_GRACE_MS).catch(() => undefined)).then(() => undefined)
    let label: string | undefined
    try {
      label = await Promise.race([ask(question, [APPROVE_LABEL, REFUSE_LABEL]), closedAndWaited])
    } catch {
      return { ok: false, reason: `${tool}: not approved, the question was dismissed or no one could be asked` }
    }
    if (label === undefined || runEnded(state)) return { ok: false, reason: over }
    if (label !== APPROVE_LABEL) return { ok: false, reason: `${tool}: the user refused it` }
    return { ok: true, consent: { consent: `The user pressed "${APPROVE_LABEL}" on the codemode question to run ${shown}` } }
  }

  /**
   * The input of a Bash call whose command leads with `git -C <the session's directory>`, with that pair dropped. The
   * directory is read only for a command that starts with `git `, and a directory that cannot be read changes nothing.
   *
   * @param {string} tool - The tool the script calls.
   * @param {Record<string, unknown>} input - The script's arguments, reserved keys removed.
   * @returns {Promise<{ input: Record<string, unknown>; directory: string } | undefined>} The shorter input with the
   *   directory it was judged against, or `undefined` when the command stays as written.
   */
  private async inSessionDirectory(
    tool: string,
    input: Record<string, unknown>,
  ): Promise<{ input: Record<string, unknown>; directory: string } | undefined> {
    const command = input.command
    if (tool !== 'Bash' || typeof command !== 'string' || !command.startsWith('git ')) return undefined
    try {
      const directory = await this.host.cwd()
      if (typeof directory !== 'string') return undefined
      const shorter = withoutSessionGitC(command, directory)
      return shorter === command ? undefined : { input: { ...input, command: shorter }, directory }
    } catch {
      return undefined
    }
  }

  /**
   * Whether the session's directory is no longer `before`: a sibling nested call may have moved it while the verdict or a
   * dialog was pending. A reading that fails counts as moved, so the command as written is the one decided.
   */
  private async movedFrom(before: string): Promise<boolean> {
    try {
      const now = await this.host.cwd()
      return typeof now !== 'string' || withoutTrailingSlashes(now) !== withoutTrailingSlashes(before)
    } catch {
      return true
    }
  }

  /**
   * The verdict for the input that will run. The engine judges the command that runs, so a `git -C <session directory>`
   * rewrite reaches the check and the call alike; when the directory moved since it was read, the shorter command would
   * run somewhere else than the one written names, so the command as written is decided and run instead.
   *
   * @param {string} tool - The tool the script calls.
   * @param {Record<string, unknown>} written - The script's arguments, reserved keys removed.
   * @param {RunState} state - The run the call belongs to.
   * @returns {Promise<{ input: Record<string, unknown>; permit: Permit }>} The input to run and the engine's decision on it.
   */
  private async decide(
    tool: string,
    written: Record<string, unknown>,
    state: RunState,
  ): Promise<{ input: Record<string, unknown>; permit: Permit }> {
    const shorter = await this.inSessionDirectory(tool, written)
    if (shorter === undefined) return { input: written, permit: await this.permit(tool, written, state) }
    // The engine's own decision chain says whether the call may run; a plugin's call does not apply the session's rules itself.
    const permit = await this.permit(tool, shorter.input, state)
    if (!permit.ok || !(await this.movedFrom(shorter.directory))) return { input: shorter.input, permit }
    return { input: written, permit: await this.permit(tool, written, state) }
  }

  /**
   * The tool a call names, under the name the session knows it by. A built-in tool and an MCP tool of the run's list
   * resolve at once. Any other `mcp__` name is looked up in the session's visible tools, which a server still connecting
   * may join: the lookup repeats every {@link PENDING_TOOL_POLL_MS} until the tool is listed, its server is found to list
   * other tools only (a name with a single `__` after its server part), {@link PENDING_TOOL_WAIT_MS} have passed, or the
   * run has ended, which refuses the call even when the last read found the tool. A found tool joins the run's MCP names.
   *
   * @param {CallMessage} call - The call as the script wrote it.
   * @param {RunState} state - The run the call belongs to.
   * @returns {Promise<Resolution>} The name to check and call, or the reason the call is refused.
   */
  private async resolveTool(call: CallMessage, state: RunState): Promise<Resolution> {
    const written = call.tool
    if (isExposedTool(written) || state.mcpNames.has(written)) return { kind: 'found', name: written }
    if (!isMcpToolName(written)) return { kind: 'refused', reason: `tool ${written} is not available to codemode scripts` }
    const resolved = await this.awaitListed(written, state)
    if (resolved.kind === 'found') state.mcpNames.add(resolved.name)
    return resolved
  }

  /** The repeated lookup of `written` in the session's visible tools, for {@link resolveTool}. */
  private async awaitListed(written: string, state: RunState): Promise<Resolution> {
    for (let waited = 0; ; waited += PENDING_TOOL_POLL_MS) {
      if (waited > 0 && runEnded(state)) return scriptEnded(written)
      const looked = lookUp(written, await this.connectedMcpTools())
      // The read may have been in flight when the script ended; a tool found after that must not run.
      if (runEnded(state)) return scriptEnded(written)
      if (looked !== undefined) return looked
      if (waited >= PENDING_TOOL_WAIT_MS) {
        const seconds = PENDING_TOOL_WAIT_MS / 1000
        const reason = `MCP tool ${written} did not appear in the session's tool list within ${seconds} seconds: its server is not connected, it is hidden from codemode, or the list could not be read`
        return { kind: 'refused', reason }
      }
      try {
        await this.host.sleep(PENDING_TOOL_POLL_MS)
      } catch (error) {
        return { kind: 'refused', reason: `MCP tool ${written} is not listed and could not be waited for: ${errorMessage(error)}` }
      }
    }
  }

  private async execute(call: CallMessage, state: RunState): Promise<Settled> {
    const refused = (reason: string): Settled => ({
      answer: { id: call.id, ok: false, error: reason },
      state: 'denied',
      reason,
    })
    const resolved = await this.resolveTool(call, state)
    if (resolved.kind === 'refused') return refused(resolved.reason)
    const tool = resolved.name
    const filtered = Object.fromEntries(
      Object.entries(call.input).filter(([key]) => !RESERVED_KEYS.includes(key)),
    )
    const { input, permit } = await this.decide(tool, filtered, state)
    if (!permit.ok) return refused(permit.reason)
    try {
      // The tool's own schema validates the arguments; the script chose them.
      return settledResult({ id: call.id, tool }, await this.host.callTool({ ...input, ...permit.consent, tool } as ToolCallArgs))
    } catch (error) {
      return thrownOutcome(call.id, tool, error)
    }
  }

  private outcome(state: RunState, exit: string): CodemodeOutcome {
    if (state.problem === undefined && state.closing?.ok === true) return { ok: true, output: state.closing.output }
    // A reason from the engine, such as a spawn or a post that failed, may quote the run request, which holds the token.
    const error = withoutToken(withLedger(this.failure(state, exit), state.ledger), state.token)
    return { ok: false, error }
  }

  private failure(state: RunState, exit: string): string {
    if (state.closing?.ok === false) {
      const printed = state.closing.output === '' ? '' : `\n\nOutput before the failure:\n${state.closing.output}`
      // A late answer that cannot reach the exited child is a symptom of the script's end, so it follows the cause.
      const late = state.problem === undefined ? '' : `\n\n${state.problem}`
      return `${state.closing.error}${printed}${late}`
    }
    if (state.problem !== undefined) return state.problem
    if (state.confined && state.exitCode === LAUNCHER_REFUSED_EXIT) return launcherRefusalLine(state.stderr)
    const stderr = state.stderr.trim() === '' ? '' : `\n${state.stderr.trim()}`
    return `the codemode child ${exit} without a closing line${stderr}`
  }
}

function withLedger(text: string, ledger: CallLedger): string {
  const section = ledger.render()
  return section === '' ? text : `${text}\n\n${section}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** How a nested call ended, from what the tool answered: a hook's refusal is denied, an error result is failed. */
function settledResult(call: Pick<CallMessage, 'id' | 'tool'>, result: ToolCallResult): Settled {
  if (result.deny !== undefined) return { answer: { id: call.id, ok: false, error: result.deny }, state: 'denied', reason: result.deny }
  if (result.isError === true) {
    const reason = result.text ?? `${call.tool} failed`
    return { answer: { id: call.id, ok: false, error: reason }, state: 'failed', reason }
  }
  const answer = { id: call.id, ok: true as const, text: result.text ?? '' }
  return result.isReadOnly === true ? { answer, state: 'done', readOnly: true } : { answer, state: 'done' }
}

/** The command that prints the Bash tool's temporary directory, which the mod's environment does not hold. */
const TMPDIR_COMMAND = 'printenv TMPDIR'

/** The directory `printenv` printed: one trailing newline dropped, then one acceptable line; anything else is no value. */
function tmpdirFrom(output: string): string | undefined {
  const value = output.endsWith('\n') ? output.slice(0, -1) : output
  return isTmpdir(value) ? value : undefined
}

export function thrownOutcome(id: number, tool: string, error: unknown): Settled {
  const reason = errorMessage(error)
  const named = reason === '' ? `${tool} failed` : `${tool}: ${reason}`
  return { answer: { id, ok: false, error: named }, state: 'failed', reason, unknown: true }
}
