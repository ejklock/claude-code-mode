/**
 * The files that hold the plugin's version, and the lines that hold it.
 *
 *   node scripts/release-version.ts set DIRECTORY VERSION     writes VERSION in the files under DIRECTORY
 *   node scripts/release-version.ts check PARENT COMMIT       exits 1 unless COMMIT is PARENT with only the version changed
 *
 * `check` reads the repository of the current directory. It builds each file the commit should hold from the parent's and
 * compares the bytes, so a line that moves, or a change in any other file, is a difference.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** One place that holds the version: the text around it, which appears once in its file, with `@` for the version. */
type Place = { file: string; text: string }

const PLACES: readonly Place[] = [
  { file: 'package.json', text: '  "name": "claude-code-mode",\n  "version": "@",\n' },
  { file: 'package-lock.json', text: '  "name": "claude-code-mode",\n  "version": "@",\n' },
  { file: 'package-lock.json', text: '      "name": "claude-code-mode",\n      "version": "@",\n' },
  { file: '.claude-plugin/plugin.json', text: '  "name": "codemode",\n  "version": "@",\n' },
  { file: 'bin/codemode-nudge-shim', text: '\nCODEMODE_NUDGE_VERSION="@"\n' },
  { file: 'bin/codemode-launcher-shim', text: '\nCODEMODE_LAUNCHER_VERSION="@"\n' },
  { file: 'shim/Cargo.toml', text: 'name = "codemode-nudge"\nversion = "@"\n' },
  { file: 'shim/Cargo.lock', text: 'name = "codemode-nudge"\nversion = "@"\n' },
  { file: 'launcher/Cargo.toml', text: 'name = "codemode-launcher"\nversion = "@"\n' },
  { file: 'launcher/Cargo.lock', text: 'name = "codemode-launcher"\nversion = "@"\n' },
]
const FILES = [...new Set(PLACES.map(place => place.file))]
const VERSION = /^\d+\.\d+\.\d+$/

/** Bytes as text, one character per byte, so nothing is lost or normalized. */
const BYTES = 'latin1'

/** A reason not to go on, for the one line the command prints. */
class Refusal extends Error {}

/**
 * Replaces the version in every place of one file.
 *
 * @throws {Refusal} When a place does not hold the old version exactly once.
 */
function withVersion(file: string, content: string, from: string, to: string): string {
  return PLACES.filter(place => place.file === file).reduce((text, place) => {
    const parts = text.split(place.text.replace('@', from))
    if (parts.length !== 2) throw new Refusal(`${file} does not hold version ${from} once where it belongs`)
    return parts.join(place.text.replace('@', to))
  }, content)
}

/**
 * The version a package.json holds.
 *
 * @throws {Refusal} When it is not MAJOR.MINOR.PATCH.
 */
function versionOf(manifest: string): string {
  const { version } = JSON.parse(manifest) as { version?: unknown }
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Refusal(`package.json holds no MAJOR.MINOR.PATCH version`)
  return version
}

function setVersion(directory: string, to: string): void {
  if (!VERSION.test(to)) throw new Refusal(`"${to}" is not MAJOR.MINOR.PATCH`)
  const from = versionOf(readFileSync(join(directory, 'package.json'), BYTES))
  const written = FILES.map(file => {
    const path = join(directory, file)
    return { path, content: withVersion(file, readFileSync(path, BYTES), from, to) }
  })
  for (const { path, content } of written) writeFileSync(path, content, BYTES)
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: BYTES, maxBuffer: 256 * 1024 * 1024 })
}

/** The files that differ between two commits, each with whether it only got other content: the plumbing command reads no display setting. */
function changedFiles(parent: string, commit: string): { file: string; contentOnly: boolean }[] {
  const fields = git('diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', parent, commit).split('\0')
  const changes = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode, newMode, , , status] = (fields[index] ?? '').slice(1).split(' ')
    changes.push({ file: fields[index + 1] ?? '', contentOnly: status === 'M' && oldMode === newMode })
  }
  return changes
}

function checkOnlyVersion(parent: string, commit: string): void {
  const read = (revision: string, file: string): string => git('show', `${revision}:${file}`)
  const from = versionOf(read(parent, 'package.json'))
  const to = versionOf(read(commit, 'package.json'))
  if (from === to) throw new Refusal('the commit does not change the version')
  const other = changedFiles(parent, commit).find(({ file, contentOnly }) => !contentOnly || !FILES.includes(file))
  const wrong = other?.file ?? FILES.find(file => read(commit, file) !== withVersion(file, read(parent, file), from, to))
  if (wrong !== undefined) throw new Refusal(`the commit changes more than the version, in ${wrong}, so its tests have to run on main first`)
}

function main([command, first, second, ...rest]: string[]): number {
  if (first === undefined || second === undefined || rest.length > 0 || (command !== 'set' && command !== 'check')) {
    process.stderr.write('usage: release-version.ts set DIRECTORY VERSION | check PARENT COMMIT\n')
    return 2
  }
  try {
    if (command === 'set') setVersion(first, second)
    else checkOnlyVersion(first, second)
    return 0
  } catch (error) {
    process.stderr.write(`release-version.ts: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

process.exitCode = main(process.argv.slice(2))
