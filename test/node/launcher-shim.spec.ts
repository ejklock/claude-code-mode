import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { arch, platform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runClaude } from '../../scripts/e2e.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SHIM = join(ROOT, 'bin', 'codemode-launcher-shim')
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version
const REPOSITORY = 'ejklock/claude-code-mode'
const SOURCE = `https://github.com/${REPOSITORY}`
/** The error gh prints when the signature, the signer workflow's certificate identity or the artifact digest does not verify. */
const NOT_VERIFIED = '\nError: verifying with issuer "sigstore.dev"'
/** What gh 2.106.0 prints when a verification ran and did not pass, as it prints it outside a terminal. */
const VERIFICATION_FAILURES = [
  ['the signature, the certificate identity or the digest does not verify', NOT_VERIFIED],
  ['the source ref is another', `\nError: expected SourceRepositoryRef to be refs/tags/v${VERSION}, got refs/heads/main`],
  ['the source repository is another', `\nError: expected SourceRepositoryURI to be ${SOURCE}, got https://github.com/someone/fork`],
  ['the repository owner is another', '\nError: expected SourceRepositoryOwnerURI to be https://github.com/ejklock, got https://github.com/someone'],
  ['the certificate issuer is another', '\nError: expected Issuer to be https://token.actions.githubusercontent.com, got https://accounts.google.com'],
  ['the signer digest is another', '\nError: expected BuildSignerDigest to be 0a1b, got 2c3d'],
  ['the source digest is another', '\nError: expected SourceRepositoryDigest to be 0a1b, got 2c3d'],
  ['the bundle holds no build provenance', '\nError: no attestations found with predicate type: https://slsa.dev/provenance/v1'],
  ['no attestation reached a verifier', '\nError: no attestations were verified'],
] as const
/** What gh prints, or does not, when it could not run a verification. */
const CHECKS_THAT_CANNOT_RUN = [
  ['the public good instance of Sigstore is not reachable', 1, '\nError: failed to choose verifier based on provided bundle issuer: public good verifier is not available (initialization may have failed)'],
  ['the host is not supported', 1, 'An unsupported host was detected. Note that gh attestation does not currently support GHES'],
  ['no Sigstore verifier can be made', 1, 'error creating Sigstore verifier: no valid Sigstore verifiers could be initialized'],
  ['the bundle cannot be read', 1, '\nError: bundle content could not be parsed: unexpected EOF'],
  ['the failure is one it does not know', 1, 'something went wrong while verifying'],
  ['it says nothing', 1, ''],
  ['it has no attestation command', 1, 'unknown command "attestation" for "gh"'],
  ['it asks for a login', 4, 'To get started with GitHub CLI, please run:  gh auth login'],
  ['it is cancelled', 2, ''],
] as const
/** A fake `cargo` that builds a launcher where a real one would, under the triple when `CARGO_BUILD_TARGET` names one. */
const CARGO_BUILDS = [
  'while [ "$1" != "--target-dir" ]; do shift; done',
  'out="$2/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release"',
  'mkdir -p "$out"',
  'printf \'#!/bin/sh\\n\' >"$out/codemode-launcher"',
  'chmod 755 "$out/codemode-launcher"',
].join('\n')

const TARGET = (() => {
  const key = `${platform()}/${arch()}`
  if (key === 'linux/x64') return 'x86_64-unknown-linux-gnu'
  if (key === 'linux/arm64') return 'aarch64-unknown-linux-gnu'
  return undefined
})()
const ASSET = `codemode-launcher-${TARGET}`
const SKIP = { skip: TARGET === undefined }

const scratch = mkdtempSync(join(tmpdir(), 'codemode-launcher-shim-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let count = 0

/** The commands the shim may run, linked into one folder so that neither `gh` nor `cargo` of this host is on PATH. */
const tools = join(scratch, 'tools')
mkdirSync(tools)
for (const name of ['bash', 'sh', 'uname', 'mktemp', 'curl', 'awk', 'sha256sum', 'chmod', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'find', 'cat', 'timeout', 'sleep', 'dirname', 'shasum']) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
  if (found.startsWith('/')) symlinkSync(found, join(tools, name))
}

/** The same commands but `timeout`, which macOS does not have and a Linux PATH may lack. */
const toolsWithoutTimeout = join(scratch, 'tools-without-timeout')
mkdirSync(toolsWithoutTimeout)
for (const name of readdirSync(tools).filter(found => found !== 'timeout')) symlinkSync(join(tools, name), join(toolsWithoutTimeout, name))

/** A stand-in launcher that reports `version`. */
const fakeLauncher = (version: string): string => `#!/bin/sh\necho ${version}\n`

type Options = {
  binary?: string
  /** The digest the sidecar holds, from the asset's bytes; absent, the true one. */
  digest?: (bytes: string) => string
  /** `false` releases no provenance bundle. */
  bundle?: boolean
  /** How the fake `gh` ends; absent, it accepts. `'absent'` puts no `gh` on PATH. */
  gh?: { exit: number; says?: string } | 'absent'
  /** The exit code of the fake `cargo`; absent, there is no `cargo` on PATH. */
  cargo?: number
}

type Setup = {
  data: string
  home: string
  release: string
  tmp: string
  fakes: string
  plugin: string
  shim: string
  installed: string
  lock: string
  /** The argument lines a fake command was run with, one per run. */
  calls: (name: string) => string[]
  /** Puts a shell script first on PATH under `name`; it records its arguments before running `body`. */
  fake: (name: string, body: string) => void
}

/** A release directory with the launcher, its sidecar and its bundle, and a PATH of fakes over the linked tools. */
function setup(options: Options = {}): Setup {
  const dir = join(scratch, String(count++))
  const [data, home, release, tmp, fakes, log, plugin] = ['data', 'home', 'release', 'tmp', 'fakes', 'log', 'plugin'].map(name => join(dir, name)) as [string, string, string, string, string, string, string]
  for (const folder of [data, home, release, tmp, fakes, log, join(plugin, 'bin'), join(plugin, 'launcher')]) mkdirSync(folder, { recursive: true })
  const shim = join(plugin, 'bin', 'codemode-launcher-shim')
  copyFileSync(SHIM, shim)
  const fake = (name: string, body: string): void => {
    writeFileSync(join(fakes, name), `#!/bin/sh\nprintf '%s\\n' "$*" >>'${join(log, name)}'\n${body}\n`)
    chmodSync(join(fakes, name), 0o755)
  }
  const calls = (name: string): string[] => (existsSync(join(log, name)) ? readFileSync(join(log, name), 'utf8').trimEnd().split('\n') : [])
  const binary = options.binary ?? fakeLauncher(VERSION)
  writeFileSync(join(release, ASSET), binary)
  const sha = (options.digest ?? (bytes => createHash('sha256').update(bytes).digest('hex')))(binary)
  writeFileSync(join(release, `${ASSET}.sha256`), sha === '' ? '' : `${sha}  ${ASSET}\n`)
  if (options.bundle !== false) writeFileSync(join(release, `${ASSET}.sigstore.json`), '{"bundle":true}\n')
  if (options.gh !== 'absent') {
    const { exit, says } = options.gh ?? { exit: 0 }
    fake('gh', `${says === undefined ? '' : `printf '%s\\n' '${says}' >&2\n`}exit ${exit}`)
  }
  if (options.cargo !== undefined) fake('cargo', options.cargo === 0 ? CARGO_BUILDS : `exit ${options.cargo}`)
  const versionFolder = join(data, 'codemode-launcher', VERSION)
  return { data, home, release, tmp, fakes, plugin, shim, installed: join(versionFolder, 'codemode-launcher'), lock: `${versionFolder}.lock`, calls, fake }
}

function run(s: Setup, args: string[], env: Record<string, string> = {}, cwd?: string) {
  const started = Date.now()
  const out = spawnSync('bash', [s.shim, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: `${s.fakes}:${tools}`,
      HOME: s.home,
      XDG_DATA_HOME: s.data,
      TMPDIR: s.tmp,
      CODEMODE_LAUNCHER_RELEASE_URL: `file://${s.release}`,
      ...env,
    },
  })
  return { status: out.status, stdout: out.stdout, stderr: out.stderr, ms: Date.now() - started }
}

async function until(condition: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (condition()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return condition()
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Where the mod reads the build of this checkout. */
const localBuild = (s: Setup): string => join(s.plugin, 'launcher', 'target', 'release', 'codemode-launcher')

/** The names left in the folder the pinned binary goes into. */
const installFolder = (s: Setup): string[] => (existsSync(dirname(s.installed)) ? readdirSync(dirname(s.installed)) : [])

const assertNothingInstalled = (s: Setup): void => {
  assert.deepEqual(installFolder(s), [])
  assert.deepEqual(readdirSync(s.tmp), [])
}

describe('codemode-launcher-shim install', SKIP, () => {
  it('pins the version the package carries', () => {
    assert.equal(/^CODEMODE_LAUNCHER_VERSION="([^"]+)"$/m.exec(readFileSync(SHIM, 'utf8'))?.[1], VERSION)
  })

  it('installs a download whose sidecar matches and whose provenance gh accepts, and builds nothing', () => {
    const s = setup({ cargo: 0 })
    const out = run(s, ['install'])
    assert.equal(out.status, 0, out.stderr)
    assert.equal(existsSync(s.installed), true)
    assert.equal(statSync(s.installed).mode & 0o777, 0o755)
    assert.equal(readFileSync(s.installed, 'utf8'), fakeLauncher(VERSION))
    assert.deepEqual(installFolder(s), ['codemode-launcher'])
    assert.deepEqual(s.calls('cargo'), [])
  })

  it('asks gh to verify the download offline against the release workflow and the tag of the pinned version', () => {
    const s = setup()
    run(s, ['install'])
    const [asked = ''] = s.calls('gh')
    const file = asked.split(' ')[2] ?? ''
    assert.equal(file.endsWith(`/${ASSET}`), true, asked)
    assert.equal(
      asked,
      `attestation verify ${file} --hostname github.com --bundle ${file}.sigstore.json --repo ${REPOSITORY} --signer-workflow ${REPOSITORY}/.github/workflows/release.yml --source-ref refs/tags/v${VERSION}`,
    )
  })

  for (const [name, digest] of [
    ['differs from the download', () => 'a'.repeat(64)],
    ['is empty', () => ''],
    ['is not 64 hex characters', () => 'not-a-digest'],
  ] as const) {
    it(`installs nothing and builds nothing when the sidecar ${name}`, () => {
      const s = setup({ digest, cargo: 0 })
      assert.equal(run(s, ['install']).status, 1)
      assertNothingInstalled(s)
      assert.deepEqual(s.calls('cargo'), [])
    })
  }

  for (const [name, says] of VERIFICATION_FAILURES) {
    it(`installs nothing and builds nothing when ${name}`, () => {
      const s = setup({ gh: { exit: 1, says }, cargo: 0 })
      const out = run(s, ['install'])
      assert.equal(out.status, 1, out.stderr)
      assert.match(out.stderr, /did not verify/)
      assert.equal(out.stderr.trimEnd().split('\n').length, 1, out.stderr)
      assertNothingInstalled(s)
      assert.deepEqual(s.calls('cargo'), [])
    })
  }

  it('builds with cargo when the release has no provenance bundle', () => {
    const s = setup({ bundle: false, cargo: 0 })
    assert.equal(run(s, ['install']).status, 0)
    assert.equal(s.calls('cargo').length, 1)
    assert.deepEqual(s.calls('gh'), [])
    assertNothingInstalled(s)
  })

  for (const [name, exit, says] of CHECKS_THAT_CANNOT_RUN) {
    it(`builds with cargo, and installs no download, when gh cannot run the check because ${name}`, () => {
      const s = setup({ gh: { exit, says }, cargo: 0 })
      const out = run(s, ['install'])
      assert.equal(out.status, 0, out.stderr)
      assert.equal(s.calls('cargo').length, 1)
      assert.match(s.calls('cargo')[0] ?? '', /^build --release --locked /)
      assert.match(s.calls('gh')[0] ?? '', / --bundle /)
      assert.equal(existsSync(localBuild(s)), true)
      assertNothingInstalled(s)
    })
  }

  for (const [name, binary] of [
    ['exits 126', '#!/bin/sh\necho denied >&2\nexit 126\n'],
    ['exits 127', '#!/bin/sh\nexit 127\n'],
    ['asks for an interpreter the host lacks', '#!/nonexistent/interpreter\n'],
    ['prints nothing', '#!/bin/sh\nexit 0\n'],
    ['fails to load and prints nothing', '#!/bin/sh\necho "version GLIBC_2.39 not found" >&2\nexit 1\n'],
  ] as const) {
    it(`builds with cargo, and installs no download, when the verified download ${name}`, () => {
      const s = setup({ binary, cargo: 0 })
      const out = run(s, ['install'])
      assert.equal(out.status, 0, out.stderr)
      assert.equal(s.calls('cargo').length, 1)
      assert.match(out.stderr, /does not run/)
      assert.equal(existsSync(localBuild(s)), true)
      assertNothingInstalled(s)
    })
  }

  it('exits 1, naming the path the mod reads and the setting, when CARGO_BUILD_TARGET sends the build elsewhere', () => {
    const s = setup({ gh: 'absent', cargo: 0 })
    const out = run(s, ['install'], { CARGO_BUILD_TARGET: TARGET ?? '' })
    assert.equal(out.status, 1, out.stderr)
    assert.equal(out.stderr.includes(localBuild(s)), true, out.stderr)
    assert.match(out.stderr, /CARGO_BUILD_TARGET/)
    assert.equal(existsSync(localBuild(s)), false)
  })

  it('exits 1 when cargo succeeds and leaves no launcher at the path the mod reads', () => {
    const s = setup({ gh: 'absent' })
    s.fake('cargo', 'exit 0')
    const out = run(s, ['install'])
    assert.equal(out.status, 1, out.stderr)
    assert.equal(out.stderr.includes(localBuild(s)), true, out.stderr)
  })

  it('bounds the provenance check and builds with cargo when the bound is reached', () => {
    const s = setup({ cargo: 0 })
    s.fake('timeout', 'exit 124')
    assert.equal(run(s, ['install']).status, 0)
    assert.match(s.calls('timeout')[0] ?? '', /^\d+ gh attestation verify /)
    assert.equal(s.calls('cargo').length, 1)
    assertNothingInstalled(s)
  })

  it('installs nothing and builds nothing when the verified download reports another version', () => {
    const s = setup({ binary: fakeLauncher('0.0.1'), cargo: 0 })
    assert.equal(run(s, ['install']).status, 1)
    assertNothingInstalled(s)
    assert.deepEqual(s.calls('cargo'), [])
  })

  for (const exit of [0, 101]) {
    it(`without gh it builds the launcher of this checkout with cargo, and exits ${exit} as cargo does`, () => {
      const s = setup({ gh: 'absent', cargo: exit })
      s.fake('curl', 'exit 7')
      assert.equal(run(s, ['install']).status, exit)
      assert.equal(existsSync(localBuild(s)), exit === 0)
      assert.deepEqual(s.calls('cargo'), [`build --release --locked --manifest-path ${s.plugin}/launcher/Cargo.toml --target-dir ${s.plugin}/launcher/target`])
      assert.deepEqual(s.calls('curl'), [])
    })
  }

  it('without gh and cargo it exits 1 with one line that names both', () => {
    const s = setup({ gh: 'absent' })
    const out = run(s, ['install'])
    assert.equal(out.status, 1)
    const lines = (out.stdout + out.stderr).trimEnd().split('\n')
    assert.equal(lines.length, 1, out.stderr)
    assert.match(lines[0] ?? '', /\bgh\b.*\bcargo\b/)
    assertNothingInstalled(s)
  })

  it('downloads nothing when the pinned launcher is already installed', () => {
    const s = setup()
    mkdirSync(dirname(s.installed), { recursive: true })
    writeFileSync(s.installed, fakeLauncher(VERSION))
    chmodSync(s.installed, 0o755)
    s.fake('curl', 'exit 7')
    assert.equal(run(s, ['install']).status, 0)
    assert.deepEqual(s.calls('curl'), [])
  })

  it('a download that fails halfway leaves no file behind', () => {
    const s = setup()
    s.fake('curl', 'while [ "$1" != "-o" ]; do shift; done\nprintf half >"$2"\nexit 18')
    assert.equal(run(s, ['install']).status, 1)
    assert.equal(s.calls('curl').length, 1)
    assertNothingInstalled(s)
  })

  it('a copy into the install folder that fails halfway leaves no file there', () => {
    const s = setup()
    s.fake('cp', 'printf half >"$2"\nexit 1')
    assert.equal(run(s, ['install']).status, 1)
    assert.equal(s.calls('cp').length, 1)
    assertNothingInstalled(s)
  })

  it('a relative XDG_DATA_HOME is ignored and the launcher goes under HOME, where the mod looks', () => {
    const s = setup()
    assert.equal(run(s, ['install'], { XDG_DATA_HOME: 'relative' }).status, 0)
    assert.equal(existsSync(join(s.home, '.local', 'share', 'codemode-launcher', VERSION, 'codemode-launcher')), true)
  })

  it('on a platform other than Linux both modes exit 0, say nothing and download nothing', () => {
    const s = setup()
    s.fake('uname', 'echo Darwin')
    s.fake('curl', 'exit 7')
    for (const mode of ['install', 'background']) {
      const out = run(s, [mode])
      assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''])
    }
    assert.deepEqual(s.calls('curl'), [])
    assert.equal(existsSync(s.lock), false)
  })
})

describe('the build from the checkout', SKIP, () => {
  const EARLIER = fakeLauncher('0.0.1')

  /** Leaves the launcher of an earlier build where the mod reads it. */
  const buildEarlier = (s: Setup): void => {
    mkdirSync(dirname(localBuild(s)), { recursive: true })
    writeFileSync(localBuild(s), EARLIER)
    chmodSync(localBuild(s), 0o755)
  }

  it('runs cargo in the launcher folder, not where the shim was started, so no cargo config of the caller reaches it', () => {
    const s = setup({ gh: 'absent' })
    const project = join(s.home, 'project')
    mkdirSync(join(project, '.cargo'), { recursive: true })
    writeFileSync(join(project, '.cargo', 'config.toml'), '[build]\nrustc-wrapper = "wrapper.sh"\n')
    const where = join(s.home, 'cargo-ran-in')
    s.fake('cargo', `pwd -P >'${where}'\n${CARGO_BUILDS}`)
    const out = run(s, ['install'], {}, project)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(readFileSync(where, 'utf8').trimEnd(), realpathSync(join(s.plugin, 'launcher')))
  })

  it('leaves the binary cargo writes in place of an earlier one', () => {
    const s = setup({ gh: 'absent', cargo: 0 })
    buildEarlier(s)
    const out = run(s, ['install'])
    assert.equal(out.status, 0, out.stderr)
    assert.equal(readFileSync(localBuild(s), 'utf8'), '#!/bin/sh\n')
  })

  it('never passes an earlier binary as built when cargo writes none', () => {
    const s = setup({ gh: 'absent' })
    buildEarlier(s)
    s.fake('cargo', 'exit 0')
    const out = run(s, ['install'])
    assert.equal(out.status, 1, out.stderr)
    assert.match(out.stderr, /cargo left no launcher/)
    assert.equal(existsSync(localBuild(s)), false)
  })

  it('exits as a failed cargo build does and leaves no earlier binary behind', () => {
    const s = setup({ gh: 'absent', cargo: 101 })
    buildEarlier(s)
    assert.equal(run(s, ['install']).status, 101)
    assert.equal(existsSync(localBuild(s)), false)
  })

  it('exits 1, naming the path, and builds nothing when the earlier binary cannot be removed', () => {
    const s = setup({ gh: 'absent', cargo: 0 })
    buildEarlier(s)
    s.fake('rm', 'exit 1')
    const out = run(s, ['install'])
    assert.equal(out.status, 1, out.stderr)
    assert.equal(out.stderr.includes(`could not remove the earlier build at ${localBuild(s)}`), true, out.stderr)
    assert.deepEqual(s.calls('cargo'), [])
  })
})

describe('codemode-launcher-shim on a host with no timeout command', SKIP, () => {
  const unbounded = (s: Setup) => ({ PATH: `${s.fakes}:${toolsWithoutTimeout}` })

  it('install says the check cannot run, never calls gh and builds with cargo', () => {
    const s = setup({ cargo: 0 })
    const out = run(s, ['install'], unbounded(s))
    assert.equal(out.status, 0, out.stderr)
    assert.deepEqual(s.calls('gh'), [])
    assert.match(out.stderr, /timeout is not on PATH/)
    assert.equal(s.calls('cargo').length, 1)
    assertNothingInstalled(s)
  })

  it('background takes no lock and downloads nothing', async () => {
    const s = setup({ cargo: 0 })
    s.fake('curl', 'exit 7')
    const out = run(s, ['background'], unbounded(s))
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''])
    await pause(300)
    assert.equal(existsSync(s.lock), false)
    assert.deepEqual([...s.calls('curl'), ...s.calls('gh'), ...s.calls('cargo')], [])
  })
})

/** A fake `claude` on PATH reports the environment it was given; the real one spends model tokens. */
describe('the end-to-end run', () => {
  it('gives the claude process a data home under its scratch folder, so no session-start install writes outside it', () => {
    const dir = join(scratch, `e2e-${count++}`)
    const [fakes, folder] = [join(dir, 'fakes'), join(dir, 'folder')]
    for (const made of [fakes, folder]) mkdirSync(made, { recursive: true })
    writeFileSync(join(fakes, 'claude'), '#!/bin/sh\nprintf \'%s %s\' "$XDG_DATA_HOME" "$ENABLE_TOOL_SEARCH"\n')
    chmodSync(join(fakes, 'claude'), 0o755)
    const env = { PATH: fakes, ENABLE_TOOL_SEARCH: 'true', XDG_DATA_HOME: join(dir, 'elsewhere') }
    const ran = runClaude({ settingsFile: join(folder, 'settings.json'), prompt: 'any', cwd: folder, env })
    assert.equal(ran.stdout, `${join(folder, 'data')} true`)
  })
})

describe('codemode-launcher-shim background', SKIP, () => {
  it('returns at once, silent, while the download is still running', async () => {
    const s = setup()
    s.fake('curl', 'sleep 3\nexit 7')
    const out = run(s, ['background'])
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''])
    assert.ok(out.ms < 2000, `took ${out.ms} ms`)
    assert.equal(await until(() => s.calls('curl').length === 1), true)
    assert.equal(await until(() => readdirSync(s.tmp).length === 0), true)
  })

  it('installs the verified release and removes its lock', async () => {
    const s = setup()
    run(s, ['background'])
    assert.equal(await until(() => existsSync(s.installed) && !existsSync(s.lock)), true)
  })

  it('keeps the lock of an attempt that failed', async () => {
    const s = setup({ gh: { exit: 1, says: NOT_VERIFIED } })
    run(s, ['background'])
    assert.equal(await until(() => s.calls('gh').length === 1 && readdirSync(s.tmp).length === 0), true)
    await pause(200)
    assert.equal(existsSync(s.lock), true)
    assert.equal(existsSync(s.installed), false)
  })

  it('never builds with cargo', async () => {
    const s = setup({ gh: { exit: 4 }, cargo: 0 })
    run(s, ['background'])
    assert.equal(await until(() => s.calls('gh').length === 1 && readdirSync(s.tmp).length === 0), true)
    await pause(200)
    assert.deepEqual(s.calls('cargo'), [])
  })

  it('starts one install at a time: a second call while the first runs starts none', async () => {
    const s = setup()
    s.fake('curl', 'sleep 1\nexit 7')
    run(s, ['background'])
    run(s, ['background'])
    assert.equal(await until(() => s.calls('curl').length >= 1), true)
    await pause(300)
    assert.equal(s.calls('curl').length, 1)
    assert.equal(await until(() => readdirSync(s.tmp).length === 0), true)
  })

  it('starts none while a lock younger than ten minutes is there', async () => {
    const s = setup()
    mkdirSync(s.lock, { recursive: true })
    const nineMinutesAgo = new Date(Date.now() - 9 * 60_000)
    utimesSync(s.lock, nineMinutesAgo, nineMinutesAgo)
    s.fake('curl', 'exit 7')
    assert.equal(run(s, ['background']).status, 0)
    await pause(300)
    assert.deepEqual(s.calls('curl'), [])
    assert.equal(existsSync(s.lock), true)
  })

  it('removes a lock older than ten minutes and tries again', async () => {
    const s = setup()
    mkdirSync(s.lock, { recursive: true })
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000)
    utimesSync(s.lock, elevenMinutesAgo, elevenMinutesAgo)
    run(s, ['background'])
    assert.equal(await until(() => existsSync(s.installed) && !existsSync(s.lock)), true)
  })

  it('does nothing when the pinned launcher is installed', async () => {
    const s = setup()
    mkdirSync(dirname(s.installed), { recursive: true })
    writeFileSync(s.installed, fakeLauncher(VERSION))
    chmodSync(s.installed, 0o755)
    s.fake('curl', 'exit 7')
    assert.equal(run(s, ['background']).status, 0)
    await pause(300)
    assert.deepEqual(s.calls('curl'), [])
    assert.equal(existsSync(s.lock), false)
  })

  it('without gh it takes no lock, since no download could be checked', async () => {
    const s = setup({ gh: 'absent', cargo: 0 })
    s.fake('curl', 'exit 7')
    const out = run(s, ['background'])
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''])
    await pause(300)
    assert.equal(existsSync(s.lock), false)
    assert.deepEqual([...s.calls('curl'), ...s.calls('cargo')], [])
  })
})

describe('the session-start hooks', SKIP, () => {
  type Hook = { command: string; timeout: number }

  it('run the launcher shim in the background within 5 seconds, printing nothing', async () => {
    const config = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')) as { hooks: { SessionStart: { hooks: Hook[] }[] } }
    const commands = config.hooks.SessionStart.flatMap(group => group.hooks)
    const launcher = commands.filter(hook => hook.command.includes('codemode-launcher-shim'))
    assert.deepEqual(launcher.map(hook => hook.timeout), [5])
    assert.equal(commands.some(hook => hook.command.includes('codemode-nudge-shim')), true)

    const s = setup()
    const out = spawnSync('sh', ['-c', launcher[0]?.command ?? 'exit 1'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { PATH: `${s.fakes}:${tools}`, HOME: s.home, XDG_DATA_HOME: s.data, TMPDIR: s.tmp, CLAUDE_PLUGIN_ROOT: s.plugin, CODEMODE_LAUNCHER_RELEASE_URL: `file://${s.release}` },
    })
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''])
    assert.equal(await until(() => existsSync(s.installed)), true)
  })
})

describe('the release of the launcher', () => {
  const RELEASED = [
    '.claude-plugin/plugin.json',
    'package.json',
    'shim/Cargo.toml',
    'bin/codemode-nudge-shim',
    'launcher/Cargo.toml',
    'bin/codemode-launcher-shim',
    'scripts/check-version.sh',
  ]

  for (const [file, pinned] of [
    ['launcher/Cargo.toml', /^version = "[^"]+"$/m],
    ['bin/codemode-launcher-shim', /^CODEMODE_LAUNCHER_VERSION="[^"]+"$/m],
  ] as const) {
    it(`check-version refuses a tag that differs from the version in ${file}, naming it`, () => {
      const copy = join(scratch, `version-${count++}`)
      for (const path of RELEASED) {
        mkdirSync(dirname(join(copy, path)), { recursive: true })
        copyFileSync(join(ROOT, path), join(copy, path))
      }
      const check = () => spawnSync('bash', [join(copy, 'scripts/check-version.sh'), `v${VERSION}`], { encoding: 'utf8' })
      assert.equal(check().status, 0, check().stderr)
      const text = readFileSync(join(copy, file), 'utf8')
      writeFileSync(join(copy, file), text.replace(pinned, line => line.replace(VERSION, '9.9.9')))
      const refused = check()
      assert.equal(refused.status, 1)
      assert.equal(refused.stderr, `tag v${VERSION} does not match ${file} version "9.9.9"\n`)
    })
  }

  const LINUX = ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']

  /** A folder with every asset a release must carry. */
  function releaseAssets(): string {
    const dir = join(scratch, `assets-${count++}`)
    mkdirSync(dir)
    const binaries = [...['aarch64-apple-darwin', ...LINUX].map(target => `codemode-nudge-${target}`), ...LINUX.map(target => `codemode-launcher-${target}`)]
    for (const name of binaries) {
      writeFileSync(join(dir, name), name)
      writeFileSync(join(dir, `${name}.sha256`), `${createHash('sha256').update(name).digest('hex')}  ${name}\n`)
      if (name.startsWith('codemode-launcher-')) writeFileSync(join(dir, `${name}.sigstore.json`), '{}\n')
    }
    return dir
  }

  /** Runs the release check over `dir` with the fakes of `s` first on PATH, then `commands`. */
  const verify = (dir: string, s: Setup = setup(), commands: string = tools) =>
    spawnSync('bash', [join(ROOT, 'scripts/verify-release-assets.sh'), '--assets-dir', dir, `v${VERSION}`], {
      encoding: 'utf8',
      env: { PATH: `${s.fakes}:${commands}`, HOME: s.home, TMPDIR: s.tmp },
    })

  it('verify-release-assets asks gh on a host that has no timeout command', () => {
    const s = setup()
    const out = verify(releaseAssets(), s, toolsWithoutTimeout)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(s.calls('gh').length, 2)
  })

  it('verify-release-assets passes a release that carries the launcher, its sidecar and its bundle for both Linux targets', () => {
    const out = verify(releaseAssets())
    assert.deepEqual([out.status, out.stdout], [0, `verified 12 assets for v${VERSION}\n`])
  })

  it('verify-release-assets asks gh about each launcher what an install asks about its download', () => {
    const dir = releaseAssets()
    const s = setup()
    assert.equal(verify(dir, s).status, 0)
    assert.deepEqual(
      s.calls('gh'),
      LINUX.map(target => {
        const file = join(dir, `codemode-launcher-${target}`)
        return `attestation verify ${file} --hostname github.com --bundle ${file}.sigstore.json --repo ${REPOSITORY} --signer-workflow ${REPOSITORY}/.github/workflows/release.yml --source-ref refs/tags/v${VERSION}`
      }),
    )
  })

  for (const [name, exit, says] of [
    ['does not verify', 1, NOT_VERIFIED],
    ['cannot be checked', 1, 'error creating Sigstore verifier: no valid Sigstore verifiers could be initialized'],
  ] as const) {
    it(`verify-release-assets names each launcher and fails when its provenance ${name}`, () => {
      const out = verify(releaseAssets(), setup({ gh: { exit, says } }))
      assert.deepEqual([out.status, out.stdout.trimEnd().split('\n')], [1, LINUX.map(target => `codemode-launcher-${target}`)])
    })
  }

  it('verify-release-assets names only the launcher gh refuses', () => {
    const s = setup()
    s.fake('gh', 'case "$3" in *aarch64*) exit 1 ;; esac')
    const out = verify(releaseAssets(), s)
    assert.deepEqual([out.status, out.stdout], [1, 'codemode-launcher-aarch64-unknown-linux-gnu\n'])
  })

  it('verify-release-assets fails without gh, and on a host that is not Linux checks all the same', () => {
    const without = verify(releaseAssets(), setup({ gh: 'absent' }))
    assert.equal(without.status, 1)
    const elsewhere = setup({ gh: { exit: 1, says: NOT_VERIFIED } })
    elsewhere.fake('uname', 'echo Darwin')
    assert.equal(verify(releaseAssets(), elsewhere).status, 1)
  })

  for (const target of LINUX) {
    for (const suffix of ['', '.sha256', '.sigstore.json']) {
      it(`verify-release-assets names codemode-launcher-${target}${suffix} when it is missing`, () => {
        const dir = releaseAssets()
        rmSync(join(dir, `codemode-launcher-${target}${suffix}`))
        const out = verify(dir)
        assert.deepEqual([out.status, out.stdout], [1, `codemode-launcher-${target}${suffix}\n`])
      })
    }
  }

  it('verify-release-assets refuses an empty bundle and an altered launcher', () => {
    const dir = releaseAssets()
    writeFileSync(join(dir, 'codemode-launcher-x86_64-unknown-linux-gnu.sigstore.json'), '')
    writeFileSync(join(dir, 'codemode-launcher-aarch64-unknown-linux-gnu'), 'tampered')
    const out = verify(dir)
    assert.equal(out.status, 1)
    assert.deepEqual(out.stdout.trimEnd().split('\n'), ['codemode-launcher-x86_64-unknown-linux-gnu.sigstore.json', 'codemode-launcher-aarch64-unknown-linux-gnu'])
  })
})
