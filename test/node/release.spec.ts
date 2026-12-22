import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version
const NEXT = VERSION.replace(/^(\d+)\.(\d+)\..*$/, (_, major: string, minor: string) => `${major}.${Number(minor) + 1}.0`)
const TAG = `v${NEXT}`
/** What the release command and the checks it runs read or change. */
const FILES = [
  'package.json',
  'package-lock.json',
  '.claude-plugin/plugin.json',
  'bin/codemode-nudge-shim',
  'bin/codemode-launcher-shim',
  'shim/Cargo.toml',
  'shim/Cargo.lock',
  'launcher/Cargo.toml',
  'launcher/Cargo.lock',
  'scripts/release.sh',
  'scripts/release-version.ts',
  'scripts/check-version.sh',
  'scripts/check-release-commit.sh',
]
const GREEN = 'CI\tcompleted\tsuccess\nKani\tcompleted\tsuccess\n'

/** What GitHub answers on one reading of the release: the state of its run, and of the release itself. */
type Reading = {
  run: 'none' | 'in_progress' | 'success' | 'failure' | 'unreadable'
  release: 'none' | 'draft' | 'published' | 'unreadable'
}
const RUNNING: Reading = { run: 'in_progress', release: 'draft' }
const PUBLISHED: Reading = { run: 'success', release: 'published' }

const scratch = mkdtempSync(join(tmpdir(), 'codemode-release-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let count = 0

type Options = {
  /** The runs `gh run list` answers for a commit of main, one tab-separated line each. */
  runs?: string
  /** What GitHub answers on each reading in turn; the last one repeats. */
  readings?: Reading[]
  /** A shell command that runs on each reading of the release run. */
  during?: (origin: string) => string
  /** The body of a `pre-receive` hook of the origin. */
  hook?: string
}

/** A bare origin whose main holds this tree's release files, a clone of it, and a stand-in for `gh`. */
function setup({ runs = GREEN, readings = [RUNNING, PUBLISHED], during, hook }: Options = {}) {
  const base = join(scratch, String(count++))
  const origin = join(base, 'origin.git')
  const clone = join(base, 'clone')
  const bin = join(base, 'bin')
  const log = join(base, 'gh.log')
  mkdirSync(bin, { recursive: true })
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: base,
    RELEASE_POLL_SECONDS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.com',
    GIT_COMMITTER_NAME: 'Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.com',
  }
  const git = (...args: string[]): string => {
    const run = spawnSync('git', args, { cwd: clone, env, encoding: 'utf8' })
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`)
    return run.stdout.trim()
  }
  assert.equal(spawnSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin], { env }).status, 0)
  assert.equal(spawnSync('git', ['clone', '--quiet', origin, clone], { env }).status, 0)
  for (const file of FILES) {
    if (existsSync(join(ROOT, file))) cpSync(join(ROOT, file), join(clone, file))
  }
  writeFileSync(join(clone, 'code.txt'), 'one\ntwo\nthree\n')
  writeFileSync(join(clone, 'other.txt'), 'first\nlast\n')
  writeFileSync(join(clone, 'image.bin'), Buffer.from([1, 2, 3, 10, 4]))
  git('switch', '--quiet', '-C', 'main')
  git('add', '.')
  git('commit', '--quiet', '-m', 'feat: something to release')
  git('push', '--quiet', 'origin', 'main')
  if (hook !== undefined) writeFileSync(join(origin, 'hooks', 'pre-receive'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 })
  const runsFile = join(base, 'runs')
  writeFileSync(runsFile, runs)
  readings.forEach((reading, index) => {
    writeFileSync(join(base, `run.${index}`), reading.run)
    writeFileSync(join(base, `release.${index}`), reading.release)
  })
  // Each reading of the run moves to the next answer; the release read after it belongs to the same one.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
echo "$*" >> '${log}'
turn="$(cat '${base}/turn' 2>/dev/null || echo -1)"
case "$*" in
  'run list '*'release.yml'*)
    [ "$turn" -ge ${readings.length - 1} ] || turn=$((turn + 1))
    echo "$turn" > '${base}/turn'
    echo "main during the release run: $(git --git-dir='${origin}' rev-parse main)" >> '${log}'
    ${during?.(origin) ?? ':'}
    state="$(cat "${base}/run.$turn")"
    case "$state" in
      none) ;;
      unreadable) echo 'error connecting to api.github.com' >&2; exit 1 ;;
      in_progress) printf '77\\tin_progress\\t\\thttps://example.invalid/runs/77\\n' ;;
      *) printf '77\\tcompleted\\t%s\\thttps://example.invalid/runs/77\\n' "$state" ;;
    esac ;;
  'run list '*) cat '${runsFile}' ;;
  'release view '*)
    case "$(cat "${base}/release.$turn")" in
      none) echo 'release not found' >&2; exit 1 ;;
      unreadable) echo 'error connecting to api.github.com' >&2; exit 1 ;;
      draft) echo true ;;
      published) echo false ;;
    esac ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  return {
    base,
    origin,
    clone,
    env,
    git,
    before: git('rev-parse', 'HEAD'),
    /** The commit a ref of the origin names, or an empty string. */
    remote: (ref: string): string => git('ls-remote', 'origin', ref).split('\t')[0] ?? '',
    log: (): string => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    /** From now on GitHub answers only `reading`. */
    answer: (reading: Reading): void => {
      for (let index = 0; index < readings.length; index++) {
        writeFileSync(join(base, `run.${index}`), reading.run)
        writeFileSync(join(base, `release.${index}`), reading.release)
      }
    },
    run: (script: string, ...args: string[]) => {
      const result = spawnSync('bash', [join(clone, 'scripts', script), ...args], { cwd: clone, env, encoding: 'utf8' })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    },
    /** Commits what `change` did on top of `main` and tags it, as a hand-made release would. */
    tagCommit: (change: () => void): void => {
      change()
      git('add', '.')
      git('commit', '--quiet', '--allow-empty', '-m', 'chore: by hand')
      git('tag', '-f', TAG)
    },
  }
}

/** Puts a `git` first on PATH that runs `after` once a push of a tag has arrived. */
function standInGit(repo: ReturnType<typeof setup>, after: string): void {
  const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const script = `#!/bin/sh\n'${git}' "$@" || exit\ncase "$*" in push*refs/tags/*) ${after} ;; esac\n`
  writeFileSync(join(repo.base, 'bin', 'git'), script, { mode: 0o755 })
}

const RESUME = `bash scripts/release.sh --resume ${TAG}`

describe('scripts/release.sh', () => {
  it('releases a version-only commit, and moves main to it once the release is published', () => {
    const repo = setup()

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 0, stderr)
    const released = repo.remote(`refs/tags/${TAG}`)
    assert.equal(repo.git('rev-parse', `${released}^`), repo.before)
    assert.match(repo.log(), new RegExp(`main during the release run: ${repo.before}`))
    assert.equal(repo.remote('refs/heads/main'), released)
    assert.equal(repo.git('rev-parse', 'main'), released)
    assert.equal(repo.git('log', '-1', '--format=%an <%ae> %s', released), `Owner <owner@example.com> chore: release ${NEXT}`)
    assert.equal(repo.run('check-version.sh', TAG).status, 0)
    assert.equal(repo.run('check-release-commit.sh', TAG).status, 0)
  })

  it('computes the next patch and the next major version', () => {
    const [major = 0, minor = 0, patch = 0] = VERSION.split('.').map(Number)
    for (const [part, next] of [['patch', `${major}.${minor}.${patch + 1}`], ['major', `${major + 1}.0.0`]] as const) {
      const { status, stdout, stderr } = setup().run('release.sh', '--dry-run', part)
      assert.equal(status, 0, stderr)
      assert.ok(stdout.includes(`v${next}`), stdout)
    }
  })

  it('leaves the uncommitted work and the branch of the caller alone', () => {
    const repo = setup()
    repo.git('switch', '--quiet', '-c', 'feat/other')
    writeFileSync(join(repo.clone, 'package.json'), 'unfinished')

    assert.equal(repo.run('release.sh', 'minor').status, 0)

    assert.equal(readFileSync(join(repo.clone, 'package.json'), 'utf8'), 'unfinished')
    assert.equal(repo.git('branch', '--show-current'), 'feat/other')
    assert.equal(repo.git('rev-parse', 'HEAD'), repo.before)
    assert.equal(repo.git('worktree', 'list').split('\n').length, 1)
    assert.notEqual(repo.remote('refs/heads/main'), repo.before)
  })

  it('pushes nothing on a dry run, and prints the version change', () => {
    const repo = setup()

    const { status, stdout } = repo.run('release.sh', '--dry-run', 'minor')

    assert.equal(status, 0)
    assert.match(stdout, new RegExp(`\\+version = "${NEXT.replaceAll('.', '\\.')}"`))
    assert.equal(repo.remote(`refs/tags/${TAG}`), '')
    assert.equal(repo.remote('refs/heads/main'), repo.before)
    assert.equal(repo.git('tag'), '')
  })

  for (const [when, runs] of [
    ['CI failed', 'CI\tcompleted\tfailure\n'],
    ['another workflow failed', 'CI\tcompleted\tsuccess\nKani\tcompleted\tfailure\n'],
    ['CI is still running', 'CI\tin_progress\t\n'],
    ['CI never ran', ''],
  ] as const) {
    it(`refuses, and pushes no tag, when ${when} on main`, () => {
      const repo = setup({ runs })

      const { status, stderr } = repo.run('release.sh', 'minor')

      assert.equal(status, 1)
      assert.match(stderr, /CI/)
      assert.equal(repo.remote(`refs/tags/${TAG}`), '')
      assert.equal(repo.git('tag'), '')
    })
  }

  it('refuses a version that is already tagged', () => {
    const repo = setup()
    repo.git('push', '--quiet', 'origin', `HEAD:refs/tags/${TAG}`)

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 1)
    assert.match(stderr, new RegExp(`${TAG} is already tagged`))
    assert.ok(stderr.includes(RESUME), stderr)
    assert.equal(repo.remote('refs/heads/main'), repo.before)
  })

  for (const [when, last] of [
    ['the release run fails before it makes a draft', { run: 'failure', release: 'none' }],
    ['the release run fails and leaves a draft', { run: 'failure', release: 'draft' }],
    ['the run ends well but the release is still a draft', { run: 'success', release: 'draft' }],
  ] as const) {
    it(`keeps main where it was, and says how to retry or give up, when ${when}`, () => {
      const repo = setup({ readings: [RUNNING, last] })

      const { status, stderr } = repo.run('release.sh', 'minor')

      assert.equal(status, 1)
      assert.equal(repo.remote('refs/heads/main'), repo.before)
      assert.equal(repo.git('rev-parse', 'main'), repo.before)
      for (const line of ['runs/77', 'gh run rerun 77 --failed', RESUME, `git push origin :refs/tags/${TAG}`]) assert.ok(stderr.includes(line), stderr)
    })
  }

  it('reads the state again after errors, and finishes when the release is published', () => {
    const lost: Reading = { run: 'unreadable', release: 'unreadable' }
    const repo = setup({ readings: [lost, RUNNING, lost, { run: 'success', release: 'unreadable' }, PUBLISHED] })

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 0, stderr)
    assert.equal(repo.remote('refs/heads/main'), repo.remote(`refs/tags/${TAG}`))
  })

  it('moves main when the release is published although its run did not end well', () => {
    const repo = setup({ readings: [{ run: 'failure', release: 'published' }] })
    assert.equal(repo.run('release.sh', 'minor').status, 0)
    assert.equal(repo.remote('refs/heads/main'), repo.remote(`refs/tags/${TAG}`))
  })

  for (const [when, reading] of [
    ['GitHub cannot be read', { run: 'unreadable', release: 'unreadable' }],
    ['GitHub starts no run', { run: 'none', release: 'none' }],
  ] as const) {
    it(`says that it does not know, never that nothing was published, when ${when}; --resume then finishes`, () => {
      const repo = setup({ readings: [reading] })

      const { status, stderr } = repo.run('release.sh', 'minor')

      assert.equal(status, 1)
      assert.ok(stderr.includes(RESUME), stderr)
      assert.doesNotMatch(stderr, /is not published|release delete/)
      assert.equal(repo.remote('refs/heads/main'), repo.before)

      repo.answer(PUBLISHED)
      const resumed = repo.run('release.sh', '--resume', TAG)
      assert.equal(resumed.status, 0, resumed.stderr)
      assert.equal(repo.remote('refs/heads/main'), repo.remote(`refs/tags/${TAG}`))
    })
  }

  /** Sends SIGINT to the release once `reached` holds, and gives how it ended. */
  const interrupt = async (repo: ReturnType<typeof setup>, reached: () => boolean) => {
    const child = spawn('bash', [join(repo.clone, 'scripts/release.sh'), 'minor'], { cwd: repo.clone, env: { ...repo.env, RELEASE_POLL_SECONDS: '1' }, detached: true })
    let stderr = ''
    child.stderr.on('data', chunk => (stderr += String(chunk)))
    const ended = new Promise<number | null>(resolve => child.on('close', resolve))
    const deadline = Date.now() + 20_000
    while (!reached() && child.exitCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(reached(), `the release never got there: ${stderr}`)
    process.kill(-(child.pid ?? 0), 'SIGINT')
    return { status: await ended, stderr }
  }

  it('names the command that continues when it is interrupted while it waits', async () => {
    const repo = setup({ readings: [RUNNING] })

    const { status, stderr } = await interrupt(repo, () => repo.log().includes('release view'))

    assert.equal(status, 130)
    assert.ok(stderr.includes(RESUME), stderr)
    assert.equal(repo.git('worktree', 'list').split('\n').length, 1)
    assert.notEqual(repo.remote(`refs/tags/${TAG}`), '')
  })

  it('names the command that continues when it is interrupted while the tag is pushed', async () => {
    const repo = setup()
    standInGit(repo, `sleep 3`)

    const { status, stderr } = await interrupt(repo, () => repo.remote(`refs/tags/${TAG}`) !== '')

    assert.equal(status, 130)
    assert.ok(stderr.includes(RESUME), stderr)
  })

  it('goes on when the tag reached the origin although its push reported an error', () => {
    const repo = setup()
    standInGit(repo, `echo 'connection reset' >&2; exit 128`)

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 0, stderr)
    assert.equal(repo.remote('refs/heads/main'), repo.remote(`refs/tags/${TAG}`))
  })

  it('releases nothing and leaves no tag when the origin refuses the tag', () => {
    const repo = setup({ hook: 'while read -r _ _ ref; do case "$ref" in refs/tags/*) exit 1 ;; esac; done' })

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 1)
    assert.match(stderr, /nothing was released/)
    assert.equal(repo.git('tag'), '')
  })

  it('says how to finish when main moved while the release ran', () => {
    const move = (origin: string): string =>
      `[ "$turn" != 1 ] || git --git-dir='${origin}' update-ref refs/heads/main "$(git --git-dir='${origin}' commit-tree -p main -m other 'main^{tree}')"`
    const repo = setup({ during: move })

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 1)
    assert.match(stderr, new RegExp(`${TAG} is published, but main moved`))
    assert.ok(stderr.includes(`git merge ${TAG}`), stderr)
  })

  it('does not say that main moved when the origin refuses the push of main', () => {
    const repo = setup({ hook: 'while read -r _ _ ref; do case "$ref" in refs/heads/main) exit 1 ;; esac; done' })

    const { status, stderr } = repo.run('release.sh', 'minor')

    assert.equal(status, 1)
    assert.match(stderr, new RegExp(`${TAG} is published, but the push of main failed`))
    assert.doesNotMatch(stderr, /main moved/)
    assert.ok(stderr.includes(RESUME), stderr)
  })

  it('makes no local main for a caller that has none', () => {
    const repo = setup()
    repo.git('switch', '--quiet', '--detach')
    repo.git('branch', '--delete', '--force', 'main')
    assert.equal(repo.run('release.sh', 'minor').status, 0)
    assert.equal(repo.git('branch', '--list', 'main'), '')
  })

  it('resumes an annotated tag pushed by hand', () => {
    const repo = setup({ readings: [PUBLISHED] })
    repo.git('commit', '--quiet', '--allow-empty', '-m', 'chore: by hand')
    const commit = repo.git('rev-parse', 'HEAD')
    repo.git('tag', '--annotate', '-m', 'by hand', TAG)
    repo.git('push', '--quiet', 'origin', `refs/tags/${TAG}`)

    const { status, stderr } = repo.run('release.sh', '--resume', TAG)

    assert.equal(status, 0, stderr)
    assert.equal(repo.remote('refs/heads/main'), commit)
    assert.ok(repo.log().includes(`--commit ${commit}`), repo.log())
  })

  it('resumes the tag of the origin when the local tag is another commit', () => {
    const repo = setup({ readings: [{ run: 'unreadable', release: 'unreadable' }] })
    repo.run('release.sh', 'minor')
    const released = repo.remote(`refs/tags/${TAG}`)
    repo.git('tag', '-f', TAG, repo.before)
    repo.answer(PUBLISHED)

    const { status, stderr } = repo.run('release.sh', '--resume', TAG)

    assert.equal(status, 0, stderr)
    assert.equal(repo.remote('refs/heads/main'), released)
  })

  it('has nothing to push, and shows no rejection, when main already went past the release', () => {
    const repo = setup()
    repo.run('release.sh', 'minor')
    repo.git('commit', '--quiet', '--allow-empty', '-m', 'feat: after the release')
    repo.git('push', '--quiet', 'origin', 'main')
    const ahead = repo.remote('refs/heads/main')

    const { status, stderr } = repo.run('release.sh', '--resume', TAG)

    assert.equal(status, 0, stderr)
    assert.doesNotMatch(stderr, /rejected/)
    assert.equal(repo.remote('refs/heads/main'), ahead)
  })

  it('refuses to resume a tag the origin does not have', () => {
    const { status, stderr } = setup().run('release.sh', '--resume', TAG)
    assert.equal(status, 1)
    assert.match(stderr, new RegExp(`${TAG} is not a tag of origin`))
  })

  it('exits 1 with its own line when a command it needs fails', () => {
    const repo = setup()
    repo.git('remote', 'set-url', 'origin', join(repo.base, 'missing.git'))
    const { status, stderr } = repo.run('release.sh', 'minor')
    assert.equal(status, 1)
    assert.match(stderr, /^release\.sh: /m)
  })

  for (const args of [[], ['0.17.0'], ['minor', 'patch'], ['--resume'], ['--resume', 'minor']]) {
    it(`prints its usage and exits 2 for ${JSON.stringify(args)}`, () => {
      const { status, stderr } = setup().run('release.sh', ...args)
      assert.equal(status, 2)
      assert.match(stderr, /^usage: /m)
    })
  }
})

describe('scripts/check-release-commit.sh', () => {
  /** Tags the commit the release command would make, then `extra` on top of it in the same commit. */
  const released = (options: Options, extra: (clone: string) => void) => {
    const repo = setup(options)
    repo.tagCommit(() => {
      for (const file of FILES.filter(name => !name.startsWith('scripts/'))) {
        const path = join(repo.clone, file)
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(`"${VERSION}"`, `"${NEXT}"`))
      }
      extra(repo.clone)
    })
    return repo
  }

  it('accepts a commit that changes only the version, on a parent of main that CI passed', () => {
    const { status, stderr } = released({}, () => {}).run('check-release-commit.sh', TAG)
    assert.equal(status, 0, stderr)
  })

  for (const [what, extra] of [
    ['another line of a version file', (clone: string) => appendFileSync(join(clone, 'launcher/Cargo.toml'), '# more\n')],
    ['a file that holds no version', (clone: string) => appendFileSync(join(clone, 'scripts/release.sh'), '# more\n')],
    ['a new file', (clone: string) => writeFileSync(join(clone, 'new.txt'), 'x\n')],
    ['a new empty file', (clone: string) => writeFileSync(join(clone, 'empty'), '')],
    ['a removed file', (clone: string) => rmSync(join(clone, 'launcher/Cargo.lock'))],
    ['the mode of a file', (clone: string) => spawnSync('chmod', ['+x', join(clone, 'package.json')])],
    ['the order of the lines of a file', (clone: string) => writeFileSync(join(clone, 'code.txt'), 'two\none\nthree\n')],
    ['the file a line is in', (clone: string) => {
      writeFileSync(join(clone, 'code.txt'), 'one\nthree\n')
      writeFileSync(join(clone, 'other.txt'), 'first\nlast\ntwo\n')
    }],
    ['the end of a file', (clone: string) => writeFileSync(join(clone, 'other.txt'), 'first\nlast')],
    ['blank lines', (clone: string) => appendFileSync(join(clone, 'other.txt'), '\n\n')],
    ['a binary file', (clone: string) => writeFileSync(join(clone, 'image.bin'), Buffer.from([1, 0, 2, 3, 10, 4]))],
    ['the end of a version file', (clone: string) => appendFileSync(join(clone, 'shim/Cargo.lock'), '\n')],
  ] as const) {
    it(`refuses a commit that also changes ${what}`, () => {
      const { status, stderr } = released({}, extra).run('check-release-commit.sh', TAG)
      assert.equal(status, 1)
      assert.match(stderr, /changes more than the version/)
    })
  }

  it('refuses a commit that leaves the old version in one of the files', () => {
    const { status, stderr } = released({}, clone => {
      const path = join(clone, 'shim/Cargo.lock')
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll(`"${NEXT}"`, `"${VERSION}"`))
    }).run('check-release-commit.sh', TAG)
    assert.equal(status, 1)
    assert.match(stderr, /shim\/Cargo\.lock/)
  })

  it('sees the changes whatever the colors and the diff settings of git are', () => {
    const repo = released({}, clone => appendFileSync(join(clone, 'code.txt'), 'four\n'))
    repo.git('config', 'color.ui', 'always')
    repo.git('config', 'diff.noprefix', 'true')
    assert.equal(repo.run('check-release-commit.sh', TAG).status, 1)
  })

  it('refuses a moved submodule, also one that git is told to ignore', () => {
    const repo = setup()
    const link = (commit: string): string => repo.git('update-index', '--add', '--cacheinfo', `160000,${commit},sub`)
    writeFileSync(join(repo.clone, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n')
    repo.git('add', '.gitmodules')
    link(repo.before)
    repo.git('commit', '--quiet', '-m', 'feat: a submodule')
    repo.git('push', '--quiet', 'origin', 'main')
    assert.equal(spawnSync('node', [join(repo.clone, 'scripts/release-version.ts'), 'set', repo.clone, NEXT]).status, 0)
    repo.git('add', 'package.json', 'package-lock.json', '.claude-plugin', 'bin', 'shim', 'launcher')
    link(repo.git('rev-parse', 'HEAD'))
    repo.git('commit', '--quiet', '-m', 'chore: by hand')
    repo.git('tag', TAG)

    const { status, stderr } = repo.run('check-release-commit.sh', TAG)

    assert.equal(status, 1)
    assert.match(stderr, /in sub,/)
  })

  it('refuses a commit that changes nothing', () => {
    const repo = setup()
    repo.tagCommit(() => {})
    const { status, stderr } = repo.run('check-release-commit.sh', TAG)
    assert.equal(status, 1)
    assert.match(stderr, /does not change the version/)
  })

  it('refuses a commit whose parent is not on main', () => {
    const repo = setup()
    repo.tagCommit(() => writeFileSync(join(repo.clone, 'untested.txt'), 'x\n'))
    repo.tagCommit(() => {
      for (const file of FILES.filter(name => !name.startsWith('scripts/'))) {
        const path = join(repo.clone, file)
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(`"${VERSION}"`, `"${NEXT}"`))
      }
    })
    const { status, stderr } = repo.run('check-release-commit.sh', TAG)
    assert.equal(status, 1)
    assert.match(stderr, /not on main/)
  })

  it('refuses a commit whose parent has no successful CI run', () => {
    const { status, stderr } = released({ runs: 'CI\tcompleted\tcancelled\n' }, () => {}).run('check-release-commit.sh', TAG)
    assert.equal(status, 1)
    assert.match(stderr, /CI/)
  })
})
