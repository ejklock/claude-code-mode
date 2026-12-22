/** The platforms the child runs on: Linux confined by the launcher, macOS as before. */
export type Platform = 'linux' | 'darwin'

/** What the lookup needs of a Linux host, each read when the launcher is looked for. */
export type LauncherEnvironment = {
  xdgDataHome: string | undefined
  home: string | undefined
  /** The plugin's version, which names the pinned release's folder; absent when it could not be read. */
  version: string | undefined
}

/** The launcher's temporary directory: as the launcher was given it, and where it lands once every link is followed. */
export type TemporaryDirectory = {
  written: string
  /** Set when `TMPDIR` gave no usable absolute directory, so `written` is the fallback; holds what it did give. */
  fallback?: { value: string | undefined }
  /** Absent when the directory could not be resolved. */
  real: string | undefined
}

/** The reads that resolve the temporary directory, each spelled where `$` is in scope. */
export type TemporaryDirectoryReaders = {
  /** The host's `TMPDIR`. */
  read: () => Promise<string | undefined>
  /** Where a path lands once every symbolic link is followed. */
  realPath: (path: string) => Promise<string | undefined>
}

/** What a process the host ran left behind. */
export type ProcessOutput = { exitCode: number; stdout: string; stderr: string }

/** Runs a command by argument vector on the host and resolves to what it printed. */
export type RunProcess = (argv: string[]) => Promise<ProcessOutput>

/** Answers whether the path is a regular file the user may execute. */
export type IsExecutable = (path: string) => Promise<boolean>

/** What a path leads to and when it last changed; rejects when the host cannot tell. */
export type StatPath = (path: string) => Promise<{ kind: string; mtimeMs: number }>

/**
 * How a run starts: with no confinement, through the launcher at `path`, or not at all because none was found.
 * `installing` says an install of the pinned release holds a fresh lock, so a later run may find it.
 */
export type LauncherLookup =
  | { kind: 'unconfined' }
  | { kind: 'found'; path: string }
  | { kind: 'missing'; searched: readonly string[]; installing: boolean }

const LAUNCHER_NAME = 'codemode-launcher'
const REFUSED_PREFIX = 'codemode-launcher: refused: '
/** How long the lock of `bin/codemode-launcher-shim` counts; past it the shim drops the lock and tries again. */
const INSTALL_LOCK_MS = 10 * 60_000
const FALLBACK_TEMPORARY_DIRECTORY = '/tmp'
const RUN_DIRECTORY_PREFIX = 'codemode-run-'
const OUTPUT_DIRECTORY_PREFIX = 'codemode-output-'
const SAVED_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024
const PRINTED_CHARS = 80

/** The exit code the launcher uses when a confinement step failed, as against the command's own codes. */
export const LAUNCHER_REFUSED_EXIT = 125

/**
 * The host's platform from what `uname -s` printed. A host the probe cannot name is an error, never a platform: the
 * child would otherwise start unconfined on a Linux host whose probe failed.
 *
 * @param {() => Promise<{ exitCode: number; stdout: string }>} run - Runs `uname -s`.
 * @returns {Promise<Platform>} `linux` for `Linux`, `darwin` for `Darwin`.
 * @throws {Error} When the probe cannot start, exits with a failure or prints another name; the message quotes what it printed.
 */
async function readPlatform(run: () => Promise<{ exitCode: number; stdout: string }>): Promise<Platform> {
  let result: { exitCode: number; stdout: string }
  try {
    result = await run()
  } catch (error) {
    throw new Error(`the platform could not be determined: uname -s could not run: ${error instanceof Error ? error.message : String(error)}`)
  }
  const printed = result.stdout.trim()
  if (result.exitCode === 0 && printed === 'Linux') return 'linux'
  if (result.exitCode === 0 && printed === 'Darwin') return 'darwin'
  const how = result.exitCode === 0 ? 'printed' : `exited with code ${result.exitCode} and printed`
  throw new Error(`the platform could not be determined: uname -s ${how} ${JSON.stringify(printed.slice(0, PRINTED_CHARS))}`)
}

/**
 * The plugin's version from its manifest, kept only when it is safe as one path segment.
 *
 * @param {() => Promise<string>} read - Reads `.claude-plugin/plugin.json`.
 * @returns {Promise<string | undefined>} The version, or `undefined` when the manifest or its version is unusable.
 */
async function readPluginVersion(read: () => Promise<string>): Promise<string | undefined> {
  try {
    const manifest: unknown = JSON.parse(await read())
    const version = typeof manifest === 'object' && manifest !== null ? (manifest as { version?: unknown }).version : undefined
    return typeof version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) ? version : undefined
  } catch {
    return undefined
  }
}

/** The reads a host answers, each spelled where `$` is in scope. */
export type LauncherReaders = {
  /** Runs `uname -s`. */
  uname: () => Promise<{ exitCode: number; stdout: string }>
  xdgDataHome: () => Promise<string | undefined>
  home: () => Promise<string | undefined>
  /** Reads the plugin's `.claude-plugin/plugin.json`. */
  manifest: () => Promise<string>
}

/**
 * Reads what the launcher lookup needs of a Linux host.
 *
 * @param {Omit<LauncherReaders, 'uname'>} readers - The host's reads.
 * @returns {Promise<LauncherEnvironment>} The variables and the plugin's version.
 */
export async function readLauncherEnvironment(readers: Omit<LauncherReaders, 'uname'>): Promise<LauncherEnvironment> {
  return {
    xdgDataHome: await readers.xdgDataHome(),
    home: await readers.home(),
    version: await readPluginVersion(readers.manifest),
  }
}

/**
 * The folder that holds the pinned release: the absolute `XDG_DATA_HOME` when set, as the XDG specification says,
 * otherwise `$HOME/.local/share`.
 *
 * @param {LauncherEnvironment} environment - The host's variables.
 * @returns {string | undefined} The data folder, or `undefined` when neither variable gives one.
 */
function dataHome(environment: LauncherEnvironment): string | undefined {
  const { xdgDataHome, home } = environment
  if (xdgDataHome !== undefined && xdgDataHome.startsWith('/')) return xdgDataHome
  return home === undefined || home === '' ? undefined : `${home}/.local/share`
}

/**
 * The folder of the pinned release of the plugin's version, where `bin/codemode-launcher-shim` installs it.
 *
 * @param {LauncherEnvironment} environment - The host's variables and the plugin's version.
 * @returns {string | undefined} The folder, or `undefined` when the data folder or the version is unknown.
 */
function releaseFolder(environment: LauncherEnvironment): string | undefined {
  const data = dataHome(environment)
  return data === undefined || environment.version === undefined ? undefined : `${data}/codemode-launcher/${environment.version}`
}

/**
 * Where the launcher may be, in the order it is looked for: the pinned release of the plugin's version, then the
 * build in the plugin's own checkout.
 *
 * @param {LauncherEnvironment} environment - The host's variables and the plugin's version.
 * @param {string} pluginRoot - The plugin's directory.
 * @returns {string[]} The candidate paths, the pinned one first when its parts are known.
 */
export function launcherPaths(environment: LauncherEnvironment, pluginRoot: string): string[] {
  const folder = releaseFolder(environment)
  const pinned = folder === undefined ? [] : [`${folder}/${LAUNCHER_NAME}`]
  return [...pinned, `${pluginRoot}/launcher/target/release/${LAUNCHER_NAME}`]
}

/** What one lookup reads and runs: the host's reads, the plugin's directory, its file check, stat and clock. */
export type LauncherHost = {
  readers: LauncherReaders
  pluginRoot: string
  isExecutable: IsExecutable
  statPath: StatPath
  /** The time now, in milliseconds since the epoch. */
  now: () => Promise<number>
}

/**
 * Whether an install holds its lock: a folder changed less than {@link INSTALL_LOCK_MS} ago. An older one is what a
 * failed install left behind, which the shim replaces at its next try.
 *
 * @param {string} lock - The lock's path.
 * @param {Pick<LauncherHost, 'statPath' | 'now'>} host - The host's stat and clock.
 * @returns {Promise<boolean>} `false` also when the lock or the time cannot be read.
 */
async function isInstallUnderWay(lock: string, host: Pick<LauncherHost, 'statPath' | 'now'>): Promise<boolean> {
  try {
    const found = await host.statPath(lock)
    return found.kind === 'dir' && (await host.now()) - found.mtimeMs < INSTALL_LOCK_MS
  } catch {
    return false
  }
}

/**
 * Finds the launcher a Linux run starts through: the first candidate that is an executable file wins, and none means
 * the run is refused. Only then is the install lock looked for.
 *
 * @param {LauncherEnvironment} environment - The host's variables and the plugin's version.
 * @param {Omit<LauncherHost, 'readers'>} host - The plugin's directory and the host's file check, stat and clock.
 * @returns {Promise<LauncherLookup>} The launcher found, or the places that were searched and whether an install is
 *   under way.
 */
export async function lookUpLauncher(environment: LauncherEnvironment, host: Omit<LauncherHost, 'readers'>): Promise<LauncherLookup> {
  const searched = launcherPaths(environment, host.pluginRoot)
  for (const path of searched) {
    if (await host.isExecutable(path)) return { kind: 'found', path }
  }
  const folder = releaseFolder(environment)
  return { kind: 'missing', searched, installing: folder !== undefined && (await isInstallUnderWay(`${folder}.lock`, host)) }
}

/**
 * What a session learned of how its runs start, so a run after the first spawns no probe. The platform is kept once
 * it is known, and a launcher once it is found; a lookup that found none is not kept, so a launcher installed later
 * in the session is picked up by the next run. A launcher deleted after it was kept makes the spawn fail, which
 * refuses that run, drops the kept launcher and looks for one again. The resolved temporary directory is kept too.
 */
export class LauncherCache {
  private platform: Platform | undefined
  private found: LauncherLookup | undefined
  private temporary: TemporaryDirectory | undefined

  /**
   * The temporary directory the launcher makes its run directory in, and where it lands. It is resolved once per
   * session; a directory that could not be resolved is not kept, so the next run tries again.
   *
   * @param {TemporaryDirectoryReaders} readers - The host's `TMPDIR` and its path resolution.
   * @returns {Promise<TemporaryDirectory>} The directory as the launcher chose it, whether it is the fallback, and its
   *   real path when it has one.
   * @throws {Error} When `TMPDIR` cannot be read.
   */
  async temporaryDirectory(readers: TemporaryDirectoryReaders): Promise<TemporaryDirectory> {
    if (this.temporary !== undefined) return this.temporary
    const value = await readers.read()
    const written = launcherTemporaryDirectory(value)
    const chosen = written === value ? { written } : { written, fallback: { value } }
    const real = await readers.realPath(written).catch(() => undefined)
    if (real === undefined) return { ...chosen, real }
    this.temporary = { ...chosen, real }
    return this.temporary
  }

  /** Drops the kept launcher, so the next run looks it up again; the platform stays known. */
  forgetLauncher(): void {
    this.found = undefined
  }

  /**
   * How a run starts, probing the platform and the launcher only for what the session has not learned yet.
   *
   * @param {LauncherHost} host - The host's reads and checks.
   * @returns {Promise<LauncherLookup>} Unconfined on macOS, the launcher on Linux, or the places searched in vain.
   * @throws {Error} When the platform cannot be determined; nothing is kept then.
   */
  async lookUp(host: LauncherHost): Promise<LauncherLookup> {
    if (this.found !== undefined) return this.found
    this.platform ??= await readPlatform(host.readers.uname)
    if (this.platform === 'darwin') return { kind: 'unconfined' }
    const environment = await readLauncherEnvironment(host.readers)
    const lookup = await lookUpLauncher(environment, host)
    if (lookup.kind === 'found') this.found = lookup
    return lookup
  }
}

/**
 * The check that a path is a regular file the user may execute, run as `test -f PATH -a -x PATH` on the host.
 *
 * @param {RunProcess} run - Runs a command on the host.
 * @returns {IsExecutable} The check; a command that fails to run counts as a no.
 */
export function isExecutableFile(run: RunProcess): IsExecutable {
  return async path => {
    try {
      return (await run(['test', '-f', path, '-a', '-x', path])).exitCode === 0
    } catch {
      return false
    }
  }
}

/**
 * The command that runs the child confined: the launcher, the one path the child may read besides the system's and
 * Node's own, and the child's usual command after the separator.
 *
 * @param {string} launcher - The launcher's path.
 * @param {string} pluginRoot - The plugin's directory, passed as one argument whatever characters it holds.
 * @param {string} nodeCommand - The command that starts Node.
 * @returns {string[]} The argument vector, the launcher first.
 */
export function confinedArgv(launcher: string, pluginRoot: string, nodeCommand: string): string[] {
  return [launcher, '--read', pluginRoot, '--', nodeCommand, `${pluginRoot}/child/launch.mjs`]
}

/** The directory the launcher makes its run directory in: an absolute `TMPDIR` as written, otherwise `/tmp`. */
function launcherTemporaryDirectory(temporaryDirectory: string | undefined): string {
  return temporaryDirectory !== undefined && temporaryDirectory.startsWith('/') ? temporaryDirectory : FALLBACK_TEMPORARY_DIRECTORY
}

/**
 * The launcher's temporary directory without trailing slashes, ready to join a name to. The root directory is the
 * empty string, so a name is joined with one slash.
 *
 * @param {string | undefined} temporaryDirectory - The host's `TMPDIR`.
 * @returns {string} The directory, without a trailing slash.
 */
function usableTemporaryDirectory(temporaryDirectory: string | undefined): string {
  return launcherTemporaryDirectory(temporaryDirectory).replace(/\/+$/, '')
}

/**
 * Whether the path has the shape of the socket of a run directory the launcher made: exactly
 * `<temporary directory>/codemode-run-XXXXXX/bridge.sock`, with six letters or digits, and nothing else. A path that
 * climbs with `..`, goes one folder deeper, names an abstract socket or lies outside the temporary directory is not.
 * Every run's socket has this shape, so it does not tell one run from another.
 *
 * @param {string} socketPath - Where the path the child announced lands.
 * @param {string | undefined} temporaryDirectory - Where the launcher's temporary directory lands.
 * @returns {boolean} Whether the path has the shape the launcher makes.
 */
export function isRunSocketPath(socketPath: string, temporaryDirectory: string | undefined): boolean {
  const prefix = `${usableTemporaryDirectory(temporaryDirectory)}/${RUN_DIRECTORY_PREFIX}`
  return socketPath.startsWith(prefix) && /^[0-9A-Za-z]{6}\/bridge\.sock$/.test(socketPath.slice(prefix.length))
}

/** What the over-budget file needs of the host: a command runner and a file write. */
export type OutputFileHost = {
  run: RunProcess
  write: (path: string, text: string) => Promise<void>
}

/** The bytes `text` takes in UTF-8, counted without encoding it. */
function utf8Length(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (isHighSurrogate(unit) && isLowSurrogate(text.charCodeAt(index + 1))) {
      bytes += 4
      index += 1
    } else {
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3
    }
  }
  return bytes
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff

/**
 * Writes an output past the budget to a private folder the host makes, outside the confinement, so the model can read
 * it after the run: `<absolute TMPDIR, else /tmp>/codemode-output-XXXXXX/output.txt`. An output over 4 MiB is refused
 * before anything is made, since the host's own write rejects more than that.
 *
 * @param {string} whole - The whole output.
 * @param {string | undefined} temporaryDirectory - The host's `TMPDIR`.
 * @param {OutputFileHost} host - The host's command runner and file write.
 * @returns {Promise<string>} The path of the file.
 * @throws {Error} When the output is over 4 MiB, `mktemp` fails or cannot start, or the write is rejected.
 */
export async function saveOutputFile(whole: string, temporaryDirectory: string | undefined, host: OutputFileHost): Promise<string> {
  // Every UTF-16 unit takes at most 3 bytes, so only a text between a third of the limit and the limit is counted.
  if (whole.length * 3 > SAVED_OUTPUT_LIMIT_BYTES && utf8Length(whole) > SAVED_OUTPUT_LIMIT_BYTES) {
    throw new Error('the whole output is over 4 MiB, too large to save')
  }
  const folder = await host.run(['mktemp', '-d', `${usableTemporaryDirectory(temporaryDirectory)}/${OUTPUT_DIRECTORY_PREFIX}XXXXXX`])
  if (folder.exitCode !== 0) throw new Error(folder.stderr.trim() || 'mktemp failed')
  const path = `${folder.stdout.trim()}/output.txt`
  await host.write(path, whole)
  return path
}

/**
 * The refusal when no launcher was found: while an install holds its lock, to retry; otherwise every place looked in
 * and the command that installs one. Both name that command, since a failed install keeps its lock for a while.
 *
 * @param {Extract<LauncherLookup, { kind: 'missing' }>} missing - What the lookup found instead of a launcher.
 * @param {string} pluginRoot - The plugin's directory.
 * @returns {string} One paragraph for the model.
 */
export function missingLauncherLine(missing: Extract<LauncherLookup, { kind: 'missing' }>, pluginRoot: string): string {
  const install = `bash ${pluginRoot}/bin/codemode-launcher-shim install`
  if (missing.installing) {
    return `codemode refused the script: the confinement launcher is being installed. Retry in a moment. If this message stays, run \`${install}\`, which says what is missing.`
  }
  return `codemode refused the script: the confinement launcher is not installed, so the child would run unconfined. Looked for it at ${missing.searched.join(' and at ')}. Install it with \`${install}\`.`
}

/**
 * The refusal when the launcher exited with its refusal code, carrying the reason from its own line on standard error.
 *
 * @param {string} stderr - The tail of the launcher's standard error.
 * @returns {string} One line for the model.
 */
export function launcherRefusalLine(stderr: string): string {
  const reasons = stderr.split('\n').flatMap(line => (line.startsWith(REFUSED_PREFIX) ? [line.slice(REFUSED_PREFIX.length).trim()] : []))
  const reason = reasons.at(-1)
  return `codemode refused the script: the confinement could not be applied: ${reason === undefined || reason === '' ? 'unknown reason' : reason}`
}
