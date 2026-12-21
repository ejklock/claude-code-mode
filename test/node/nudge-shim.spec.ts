import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, platform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SHIM = join(ROOT, 'bin', 'codemode-nudge-shim')
const VERSION = /^CODEMODE_NUDGE_VERSION="([^"]+)"$/m.exec(readFileSync(SHIM, 'utf8'))?.[1] ?? ''
/** No cargo here: the shim must work from the release alone. */
const NO_CARGO_PATH = '/usr/bin:/bin'
const ANSWER = '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"fact"}}'

const TARGET = (() => {
  const key = `${platform()}/${arch()}`
  if (key === 'linux/x64') return 'x86_64-unknown-linux-gnu'
  if (key === 'linux/arm64') return 'aarch64-unknown-linux-gnu'
  if (key === 'darwin/arm64') return 'aarch64-apple-darwin'
  return undefined
})()
const ASSET = `codemode-nudge-${TARGET}`

const scratch = mkdtempSync(join(tmpdir(), 'codemode-nudge-shim-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let count = 0

/** A stand-in release binary: reports `version`, and answers the hook input with a fixed answer once it has read it. */
function fakeBinary(version: string): string {
  return `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\ncat >/dev/null\nprintf '%s' '${ANSWER}'\n`
}

type Setup = { home: string; release: string; shim: string; installed: string }

/** A fresh data directory and a release directory holding the asset and its sidecar as given. */
function setup(options: { binary?: string; digest?: (bytes: string) => string; localBuild?: boolean } = {}): Setup {
  const dir = join(scratch, String(count++))
  const home = join(dir, 'data')
  const release = join(dir, 'release')
  mkdirSync(release, { recursive: true })
  mkdirSync(join(dir, 'plugin', 'bin'), { recursive: true })
  const shim = join(dir, 'plugin', 'bin', 'codemode-nudge-shim')
  copyFileSync(SHIM, shim)
  if (options.binary !== undefined) {
    writeFileSync(join(release, ASSET), options.binary)
    const sha = (options.digest ?? (b => createHash('sha256').update(b).digest('hex')))(options.binary)
    writeFileSync(join(release, `${ASSET}.sha256`), `${sha}  ${ASSET}\n`)
  }
  if (options.localBuild === true) {
    const local = join(dir, 'plugin', 'shim', 'target', 'release')
    mkdirSync(local, { recursive: true })
    writeFileSync(join(local, 'codemode-nudge'), fakeBinary('local'))
    chmodSync(join(local, 'codemode-nudge'), 0o755)
  }
  return { home, release, shim, installed: join(home, 'codemode-nudge', VERSION, 'codemode-nudge') }
}

function run(s: Setup, args: string[] = [], input = '{"hook_event_name":"SessionStart"}') {
  const started = Date.now()
  const out = spawnSync('bash', [s.shim, ...args], {
    input,
    encoding: 'utf8',
    env: { PATH: NO_CARGO_PATH, HOME: s.home, XDG_DATA_HOME: s.home, TMPDIR: scratch, CODEMODE_NUDGE_RELEASE_URL: `file://${s.release}` },
  })
  return { status: out.status, stdout: out.stdout, ms: Date.now() - started }
}

async function waitFor(path: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (existsSync(path)) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return existsSync(path)
}

describe('the codemode-nudge hook shim, with no cargo on PATH', { skip: TARGET === undefined }, () => {
  it('runs where cargo is not on PATH', () => {
    const found = spawnSync('bash', ['-c', 'command -v cargo'], { env: { PATH: NO_CARGO_PATH } })
    assert.notEqual(found.status, 0)
  })

  it('pins the version every release manifest carries', () => {
    assert.equal(VERSION, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
  })

  it('install fetches the pinned asset, checks it, and the hook then answers through it', () => {
    const s = setup({ binary: fakeBinary(VERSION) })
    assert.equal(run(s, ['install']).status, 0)
    assert.equal(existsSync(s.installed), true)
    const hook = run(s)
    assert.deepEqual([hook.status, hook.stdout], [0, ANSWER])
  })

  it('install refuses an asset whose sha256 differs and installs nothing', () => {
    const s = setup({ binary: fakeBinary(VERSION), digest: () => 'a'.repeat(64) })
    assert.equal(run(s, ['install']).status, 1)
    assert.equal(existsSync(s.installed), false)
  })

  it('install refuses a malformed sha256 sidecar', () => {
    const s = setup({ binary: fakeBinary(VERSION), digest: () => 'not-a-digest' })
    assert.equal(run(s, ['install']).status, 1)
    assert.equal(existsSync(s.installed), false)
  })

  it('install refuses a binary that reports another version', () => {
    const s = setup({ binary: fakeBinary('0.0.1') })
    assert.equal(run(s, ['install']).status, 1)
    assert.equal(existsSync(s.installed), false)
  })

  it('install fails with no release to reach', () => {
    const s = setup()
    assert.equal(run(s, ['install']).status, 1)
  })

  it('with no binary and no release, the hook exits 0 at once and says nothing', () => {
    const s = setup()
    const hook = run(s)
    assert.deepEqual([hook.status, hook.stdout], [0, ''])
    assert.ok(hook.ms < 2000, `took ${hook.ms} ms`)
  })

  it('with no binary, the hook says nothing and installs the release in the background for the next call', async () => {
    const s = setup({ binary: fakeBinary(VERSION) })
    const first = run(s)
    assert.deepEqual([first.status, first.stdout], [0, ''])
    assert.equal(await waitFor(s.installed, 10_000), true)
    assert.equal(run(s).stdout, ANSWER)
  })

  it('without the pinned binary, a build from the checkout answers', () => {
    const s = setup({ localBuild: true })
    const hook = run(s)
    assert.deepEqual([hook.status, hook.stdout], [0, ANSWER])
  })
})

describe('the release scripts', () => {
  const script = (name: string, args: string[], env = process.env) =>
    spawnSync('bash', [join(ROOT, 'scripts', name), ...args], { encoding: 'utf8', env })

  /** This host's environment with a `gh` first on PATH that accepts every provenance check. */
  function acceptingGh(): NodeJS.ProcessEnv {
    const bin = join(scratch, 'accepting-gh')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, 'gh'), 0o755)
    return { ...process.env, PATH: `${bin}:${process.env.PATH}` }
  }

  it('check-version accepts the tag of the pinned version, refuses another, and rejects a malformed tag', () => {
    assert.equal(script('check-version.sh', [`v${VERSION}`]).status, 0)
    const other = script('check-version.sh', ['v9.9.9'])
    assert.equal(other.status, 1)
    assert.match(other.stderr, /does not match/)
    assert.equal(script('check-version.sh', ['9.9.9']).status, 2)
  })

  it('verify-release-assets passes a full asset set and names each missing or altered asset', () => {
    const dir = join(scratch, 'assets')
    mkdirSync(dir, { recursive: true })
    const targets = ['aarch64-apple-darwin', 'x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']
    for (const target of targets) {
      const name = `codemode-nudge-${target}`
      writeFileSync(join(dir, name), target)
      writeFileSync(join(dir, `${name}.sha256`), `${createHash('sha256').update(target).digest('hex')}  ${name}\n`)
    }
    for (const target of ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']) {
      const name = `codemode-launcher-${target}`
      writeFileSync(join(dir, name), target)
      writeFileSync(join(dir, `${name}.sha256`), `${createHash('sha256').update(target).digest('hex')}  ${name}\n`)
      writeFileSync(join(dir, `${name}.sigstore.json`), '{}\n')
    }
    const ok = script('verify-release-assets.sh', ['--assets-dir', dir, 'v0.0.0'], acceptingGh())
    assert.equal(ok.status, 0)
    writeFileSync(join(dir, 'codemode-nudge-aarch64-apple-darwin'), 'tampered')
    rmSync(join(dir, 'codemode-nudge-aarch64-unknown-linux-gnu.sha256'))
    const bad = script('verify-release-assets.sh', ['--assets-dir', dir, 'v0.0.0'], acceptingGh())
    assert.equal(bad.status, 1)
    assert.deepEqual(bad.stdout.trim().split('\n'), ['codemode-nudge-aarch64-apple-darwin', 'codemode-nudge-aarch64-unknown-linux-gnu.sha256'])
  })
})
