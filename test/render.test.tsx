import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { CALL_LIMIT, RUN_LIMIT } from '../hooks/bridge.ts'
import type { CodemodeCall, CodemodeRun } from '../types/index.d.ts'

const CODEMODE = 'mcp__codemode__codemode'
const SOCKET = '/tmp/stand-in/bridge.sock'
const SURFACES = ['terminal', 'desktop'] as const

const line = (message: Record<string, unknown>): string => `${JSON.stringify(message)}\n`
const listening = line({ type: 'listening', socketPath: SOCKET })
const call = (id: number, tool: string, input: Record<string, unknown>): string =>
  line({ type: 'call', id, tool, input })
const done = (output: string): string => line({ type: 'done', ok: true, output })

type Piece = string | { waitForPosts: number }

/** A promise a test settles by hand, to hold a nested call in flight. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => {}
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  return { opened, open }
}

/** Stands in for the child process and its answer socket, on a host that `uname -s` names Darwin; the kit runs neither. */
function child(on: On, pieces: Piece[]): void {
  let posts = 0
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'Darwin\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const waiters: { count: number; release: () => void }[] = []
  on('http.fetch', () => {
    posts += 1
    for (const waiter of waiters) if (posts >= waiter.count) waiter.release()
    return { value: { status: 204, ok: true, headers: {}, text: '' } }
  })
  on('process.spawn', async function* () {
    for (const piece of pieces) {
      if (typeof piece === 'string') yield { stream: 'stdout' as const, text: piece }
      else if (posts < piece.waitForPosts) {
        await new Promise<void>(release => waiters.push({ count: piece.waitForPosts, release }))
      }
    }
    return { value: { code: 0, signal: null } }
  })
}

type Host = {
  runs: () => CodemodeRun[]
  /** Resolves once the first run is published with this many calls: a call does not wait for its own drawing. */
  drawn: (calls: number) => Promise<void>
  seed: (runs: CodemodeRun[]) => void
  clock: ReturnType<typeof mock.clock>
}

/**
 * What sits beneath the plugin in a session: the host's `$.state` (a version
 * per value, compare-and-set writes), its clock, and the engine's own drawing
 * of a row.
 */
function host(on: On): Host {
  const held = new Map<string, { value: unknown; version: number }>()
  const runs = (): CodemodeRun[] => (held.get('codemode/runs/')?.value ?? []) as CodemodeRun[]
  let waiting: (() => void)[] = []
  const slot = (e: { plugin: string; key: string; id?: string }): string => `${e.plugin}/${e.key}/${e.id ?? ''}`
  on('state.get', (_$, e) => ({ value: held.get(slot(e)) ?? { value: undefined, version: 0 } }))
  on('state.set', (_$, e) => {
    const current = held.get(slot(e)) ?? { value: undefined, version: 0 }
    if (e.ifVersion !== undefined && e.ifVersion !== current.version) {
      return { value: { isSet: false as const, version: current.version } }
    }
    held.set(slot(e), { value: e.value, version: current.version + 1 })
    const woken = waiting
    waiting = []
    for (const wake of woken) wake()
    return { value: { isSet: true as const, version: current.version + 1 } }
  })
  on('ui.render', (_$, e) => ({ type: 'Text', children: [`ENGINE-DRAWN ${e.component}`] }))
  // A session with no allow rule for the mod's own `printenv TMPDIR` read, so a run draws only the script's calls.
  on('tool.check', (_$, e) => ({
    decision: (e.input as { command?: unknown }).command === 'printenv TMPDIR' ? ('deny' as const) : ('allow' as const),
  }))
  return {
    runs,
    drawn: async calls => {
      while ((runs()[0]?.calls.length ?? 0) < calls) await new Promise<void>(wake => waiting.push(wake))
    },
    seed: runs => held.set('codemode/runs/', { value: runs, version: 1 }),
    clock: mock.clock(on, { now: 1_000 }),
  }
}

const runCodemode = ($: Engine) => $.tool.call({ tool: CODEMODE, code: 'the script' })

function runId(stand: Host): string {
  const id = stand.runs()[0]?.id
  if (id === undefined) throw new Error('no run was published')
  return id
}

function toolRow(id: string, tool: string, input: unknown) {
  return {
    tool_use_id: id,
    tool,
    input,
    isRunning: false,
    isErrored: false,
    isInterrupted: false,
  }
}

const SCRIPT = 'const a = await tools.Read({ file_path: "a.txt" })\ntext(a.length)\n'

describe('the codemode row draws the script', () => {
  const scripts: [string, string][] = [
    ['a multi-line script', SCRIPT],
    ['quotes and backslashes', 'text("say \\"hi\\" \\\\ C:\\\\dir\\n" + \'it\\\'s\')\n// \\n stays two characters'],
  ]

  for (const [name, script] of scripts) {
    test(`Proves C1: ${name} is one Code element holding the source unescaped`, async ($, on) => {
      host(on)
      for (const surface of SURFACES) {
        const ui = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolUse',
          props: toolRow('toolu_c1', CODEMODE, { code: script }),
          requestId: 'toolu_c1',
        })
        const code = await ui.find({ type: 'Code' })
        expect(code?.props.language).toBe('javascript')
        expect(code?.props.source).toBe(script)
        expect(code?.props.startLine).toBe(1)
        expect(code?.props.wrap).toBe('truncate-end')
        expect(await ui.find({ text: 'ENGINE-DRAWN' })).toBeUndefined()
      }
    })
  }

  const layout = async (ui: { find: (q: { key: string }) => Promise<{ children: unknown[] } | undefined> }) =>
    ((await ui.find({ key: 'codemode-row' }))?.children ?? []).map(child =>
      typeof child === 'string' ? child : (child as { type: string }).type,
    )

  test('Proves C1: the row is one round box holding the title and the script, with no divider before a call', async ($, on) => {
    host(on)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({
        plugin: 'codemode',
        surface,
        component: 'ToolUse',
        props: { ...toolRow('toolu_box', CODEMODE, { code: SCRIPT }), isRunning: true },
        requestId: 'toolu_box',
      })
      const box = await ui.find({ key: 'codemode-row' })
      expect(box?.type).toBe('Box')
      expect(box?.props.borderStyle).toBe('round')
      expect(box?.props.borderDimColor).toBe(true)
      expect(box?.props.alignSelf).toBe('flex-start')
      expect(await layout(ui)).toEqual(['Box', 'Code'])
      expect((await ui.find({ key: 'title' }))?.text).toBe('codemode · script.js · 2 lines')
    }
  })

  test('Proves C1: three calls follow the script after one divider, in order, and a long path is shortened', async ($, on) => {
    const stand = host(on)
    const long = '/Users/someone/projects/application/src/deep/file.ts'
    on('tool.call', { tool: 'Read' }, () => ({ result: 'unused', text: 'r' }))
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'unused', text: 'b' }))
    child(on, [
      listening,
      call(1, 'Read', { file_path: long }),
      { waitForPosts: 1 },
      call(2, 'Bash', { command: 'pwd' }),
      { waitForPosts: 2 },
      call(3, 'Bash', { command: 'ls' }),
      { waitForPosts: 3 },
      done('ok'),
    ])
    await runCodemode($)
    const id = runId(stand)
    expect(stand.runs()[0]?.calls[0]?.label).toBe(long)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({
        plugin: 'codemode',
        surface,
        component: 'ToolUse',
        props: toolRow(id, CODEMODE, { code: SCRIPT }),
        requestId: id,
      })
      expect(await layout(ui)).toEqual(['Box', 'Code', 'Box', 'Box', 'Box', 'Box'])
      expect((await ui.find({ key: 'codemode-row' }))?.props.borderDimColor).toBe(true)
      expect((await ui.find({ key: 'divider' }))?.text).toMatch(/^─+$/)
      const first = (await ui.find({ key: 'call-1' }))?.text
      expect(first).toContain('…/deep/file.ts')
      expect(first).not.toContain('/Users/someone')
    }
  })

  test('Proves C1: an input with no code string keeps the engine drawing', async ($, on) => {
    host(on)
    for (const surface of SURFACES) {
      for (const [n, input] of [{}, { code: 42 }, null].entries()) {
        const ui = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolUse',
          props: toolRow(`toolu_c1b_${n}`, CODEMODE, input),
          requestId: `toolu_c1b_${n}`,
        })
        expect(await ui.find({ type: 'Code' })).toBeUndefined()
        expect(await ui.find({ text: 'ENGINE-DRAWN ToolUse' })).toBeDefined()
      }
    }
  })
})

describe('the live call list', () => {
  async function rowOnBoth($: Engine, id: string, isRunning: boolean) {
    return Promise.all(
      SURFACES.map(surface =>
        $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolUse',
          props: { ...toolRow(id, CODEMODE, { code: SCRIPT }), isRunning },
          requestId: id,
        }),
      ),
    )
  }

  test('Proves C2: a Read shows running while it runs and done with a duration after', async ($, on) => {
    const stand = host(on)
    const entered = gate()
    const release = gate()
    on('tool.call', { tool: 'Read' }, async () => {
      entered.open()
      await release.opened
      return { result: 'unused', text: 'FIXTURE-CONTENT' }
    })
    child(on, [listening, call(1, 'Read', { file_path: '/work/README.md' }), { waitForPosts: 1 }, done('ok')])

    const finished = runCodemode($)
    await entered.opened
    await stand.drawn(1)
    const id = runId(stand)
    for (const ui of await rowOnBoth($, id, true)) {
      const row = await ui.find({ key: 'call-1' })
      expect(row?.text).toContain('Read')
      expect(row?.text).toContain('/work/README.md')
      expect(row?.text?.startsWith('…')).toBe(true)
      expect(row?.text).not.toMatch(/\d+ (ms|s)$/)
      await ui.unmount()
    }

    await stand.clock.advance(12)
    release.open()
    await finished
    for (const ui of await rowOnBoth($, id, false)) {
      const row = await ui.find({ key: 'call-1' })
      expect(row?.text).toContain('✓')
      expect(row?.text?.trimEnd().endsWith('12 ms')).toBe(true)
    }
  })

  test('Proves C2: a denied Bash shows denied with its reason', async ($, on) => {
    const stand = host(on)
    on('classic.PreToolUse', (_$, e, next) =>
      e.tool === 'Bash' ? { deny: 'Bash(echo denied) is denied by a permission rule' } : next(e),
    )
    child(on, [listening, call(1, 'Bash', { command: 'echo denied' }), { waitForPosts: 1 }, done('caught')])
    await runCodemode($)
    for (const ui of await rowOnBoth($, runId(stand), false)) {
      const row = await ui.find({ key: 'call-1' })
      expect(row?.text).toContain('✗')
      expect(row?.text).toContain('echo denied')
      expect(row?.text?.trimEnd().endsWith('denied')).toBe(true)
      expect(row?.text).not.toContain('permission rule')
    }
  })

  test('Proves C2: a failed call shows failed with its error', async ($, on) => {
    const stand = host(on)
    on('tool.call', { tool: 'Read' }, () => ({ result: 'unused', isError: true, text: 'ENOENT: no such file' }))
    child(on, [listening, call(1, 'Read', { file_path: '/missing' }), { waitForPosts: 1 }, done('caught')])
    await runCodemode($)
    for (const ui of await rowOnBoth($, runId(stand), false)) {
      const row = await ui.find({ key: 'call-1' })
      expect(row?.text).toContain('✗')
      expect(row?.text?.trimEnd().endsWith('failed')).toBe(true)
      expect(row?.text).not.toContain('ENOENT')
    }
  })

  test('Proves C2: two calls in flight at once are both listed', async ($, on) => {
    const stand = host(on)
    const entered = { read: gate(), bash: gate() }
    const release = gate()
    on('tool.call', { tool: 'Read' }, async () => {
      entered.read.open()
      await release.opened
      return { result: 'unused', text: 'r' }
    })
    on('tool.call', { tool: 'Bash' }, async () => {
      entered.bash.open()
      await release.opened
      return { result: 'unused', text: 'b' }
    })
    child(on, [
      listening,
      call(1, 'Read', { file_path: '/a' }),
      call(2, 'Bash', { command: 'git log --oneline -3\nsecond line' }),
      { waitForPosts: 2 },
      done('both'),
    ])

    const finished = runCodemode($)
    await Promise.all([entered.read.opened, entered.bash.opened])
    await stand.drawn(2)
    for (const ui of await rowOnBoth($, runId(stand), true)) {
      const first = await ui.find({ key: 'call-1' })
      const second = await ui.find({ key: 'call-2' })
      expect(first?.text?.startsWith('…')).toBe(true)
      expect(second?.text?.startsWith('…')).toBe(true)
      expect(second?.text).toContain('git log --oneline -3')
      expect(second?.text).not.toContain('second line')
    }
    release.open()
    await finished
  })
})

describe('the finished row', () => {
  const result = (id: string, output: string, isErrored: boolean) => ({
    tool_use_id: id,
    tool: CODEMODE,
    output,
    isErrored,
  })

  test('Proves C3: it shows the call count, the total time and the output', async ($, on) => {
    const stand = host(on)
    on('tool.call', { tool: 'Read' }, async () => {
      await stand.clock.advance(100)
      return { result: 'unused', text: 'r' }
    })
    child(on, [
      listening,
      call(1, 'Read', { file_path: '/a' }),
      { waitForPosts: 1 },
      call(2, 'Read', { file_path: '/b' }),
      { waitForPosts: 2 },
      done('FIXTURE\nOUTPUT'),
    ])
    await runCodemode($)
    const id = runId(stand)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({
        plugin: 'codemode',
        surface,
        component: 'ToolResult',
        props: result(id, 'FIXTURE\nOUTPUT', false),
        requestId: id,
      })
      const box = await ui.find({ key: 'codemode-result' })
      expect(box?.props.borderStyle).toBe('round')
      expect(box?.props.borderColor).toBe('success')
      const summary = await ui.find({ key: 'summary' })
      expect(summary?.text).toBe('✓ 2 calls · 200 ms')
      expect((await ui.find({ key: 'output' }))?.text).toBe('FIXTURE\nOUTPUT')
    }
  })

  test('Proves C3: an errored call shows its error and no summary', async ($, on) => {
    const stand = host(on)
    child(on, [listening, line({ type: 'done', ok: false, error: 'boom', output: '' })])
    await runCodemode($)
    const id = runId(stand)
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({
        plugin: 'codemode',
        surface,
        component: 'ToolResult',
        props: result(id, 'boom', true),
        requestId: id,
      })
      const box = await ui.find({ key: 'codemode-result' })
      expect(box?.props.borderStyle).toBe('round')
      expect(box?.props.borderColor).toBe('error')
      expect((await ui.find({ key: 'error' }))?.text).toBe('✗ boom')
      expect(await ui.find({ key: 'summary' })).toBeUndefined()
    }
  })
})

const WIDTH_CAP = 100
const FRAME = 4
const GUTTER = 5
const TITLE_FLOOR = 32

function seededRun(
  calls: [string, string, CodemodeCall['state'], number][],
  scriptWidth?: number,
): CodemodeRun {
  return {
    id: 'toolu_seed',
    ...(scriptWidth === undefined ? {} : { scriptWidth }),
    startedAt: 0,
    endedAt: 2_000,
    omitted: 0,
    calls: calls.map(([tool, label, state, ms], n) => ({
      id: n + 1,
      tool,
      label,
      state,
      startedAt: 0,
      ...(state === 'running' ? {} : { endedAt: ms }),
    })),
  }
}

describe('the polished layout', () => {
  const mountUse = ($: Engine, surface: (typeof SURFACES)[number], script: string) =>
    $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolUse',
      props: toolRow('toolu_seed', CODEMODE, { code: script }),
      requestId: 'toolu_seed',
    })

  const resultCases: [string, string, number, boolean, string][] = [
    ['output narrower than the script', 'short', 80, false, 'short'],
    ['output wider than the script', 'o'.repeat(150), 80, false, `${'o'.repeat(84)}…`],
    ['an errored result', 'e'.repeat(150), 80, true, `✗ ${'e'.repeat(82)}…`],
  ]

  for (const [name, output, scriptWidth, isErrored, expected] of resultCases) {
    test(`Proves C2: the result box matches the script box for ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]], scriptWidth)])
      for (const surface of SURFACES) {
        const use = await mountUse($, surface, 'x'.repeat(scriptWidth))
        const result = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolResult',
          props: { tool_use_id: 'toolu_seed', tool: CODEMODE, output, isErrored },
          requestId: 'toolu_seed',
        })
        const useBox = await use.find({ key: 'codemode-row' })
        const resultBox = await result.find({ key: 'codemode-result' })
        expect(resultBox?.props.width).toBe(useBox?.props.width)
        const text = (await result.find({ key: isErrored ? 'error' : 'output' }))?.text
        expect(text).toBe(expected)
        await use.unmount()
        await result.unmount()
      }
    })
  }

  test('Proves C2: a run absent from the state keeps the result box shrink-wrapped', async ($, on) => {
    host(on)
    for (const surface of SURFACES) {
      const result = await $.ui.mount({
        plugin: 'codemode',
        surface,
        component: 'ToolResult',
        props: { tool_use_id: 'toolu_gone', tool: CODEMODE, output: 'o'.repeat(300), isErrored: false },
        requestId: 'toolu_gone',
      })
      expect((await result.find({ key: 'codemode-result' }))?.props.width).toBeUndefined()
      expect((await result.find({ key: 'output' }))?.text).toBe('o'.repeat(300))
      await result.unmount()
    }
  })

  const cutCases: [string, number, number | undefined, number][] = [
    ['a line exactly at the cap is kept whole', 100, undefined, 100],
    ['a line at the cap plus 1 is kept whole', 101, undefined, 100],
    ['a line far wider than the cap is kept whole', 400, undefined, 100],
    ['a narrow surface caps the box at its width minus the frame', 60, 50, 46],
    ['a wide surface is not capped at 100', 400, 160, 156],
  ]

  for (const [name, length, columns, boxWidth] of cutCases) {
    test(`Proves C1: ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
      const line = 'x'.repeat(length)
      for (const surface of SURFACES) {
        const ui = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolUse',
          props: toolRow('toolu_seed', CODEMODE, { code: `${line}\nshort` }),
          requestId: 'toolu_seed',
          ...(columns === undefined ? {} : { viewport: { columns, rows: 40 } }),
        })
        const code = await ui.find({ type: 'Code' })
        expect(code?.props.source).toBe(`${line}\nshort`)
        expect(code?.props.language).toBe('javascript')
        expect(code?.props.wrap).toBe('truncate-end')
        expect((await ui.find({ key: 'codemode-row' }))?.props.width).toBe(boxWidth + FRAME)
        await ui.unmount()
      }
    })
  }

  test('Proves C3: denied and failed rows draw in the error colour, done and running rows do not', async ($, on) => {
    host(on).seed([
      seededRun([
        ['Bash', 'a', 'done', 5],
        ['Bash', 'b', 'running', 0],
        ['Bash', 'c', 'denied', 5],
        ['Read', 'd', 'failed', 5],
      ]),
    ])
    for (const surface of SURFACES) {
      const ui = await mountUse($, surface, 'text(1)')
      const colours = await Promise.all(
        [1, 2, 3, 4].map(async n => {
          const row = await ui.find({ key: `call-${n}` })
          return (row?.children[1] as { props?: { color?: string } } | undefined)?.props?.color
        }),
      )
      expect(colours).toEqual([undefined, undefined, 'error', 'error'])
      await ui.unmount()
    }
  })

  const fitCases: [string, string, number][] = [
    ['a short script with one call', 'text(1)', 0],
    ['a script whose longest line is longer than any row', `text("${'a'.repeat(52)}")`, 65],
    ['a script wider than the cap', `text("${'b'.repeat(300)}")`, 100],
  ]

  for (const [name, script, expected] of fitCases) {
    test(`Proves C1: the box fits its content for ${name}`, async ($, on) => {
      const stand = host(on)
      stand.seed([seededRun([['Bash', 'pwd', 'done', 1_500]])])
      for (const surface of SURFACES) {
        const ui = await mountUse($, surface, script)
        const box = await ui.find({ key: 'codemode-row' })
        const rowLength = (await ui.find({ key: 'call-1' }))?.text.length ?? 0
        const longest = Math.max(...script.split('\n').map(text => text.length))
        const content = Math.min(WIDTH_CAP, Math.max(TITLE_FLOOR, longest + GUTTER, rowLength))
        if (expected > 0) expect(content).toBe(expected)
        else expect(content).toBe(Math.max(TITLE_FLOOR, rowLength))
        expect(box?.props.borderStyle).toBe('round')
        expect(box?.props.borderDimColor).toBe(true)
        expect(box?.props.alignSelf).toBe('flex-start')
        expect(box?.props.width).toBe(content + FRAME)
        const divider = (await ui.find({ key: 'divider' }))?.text
        expect(divider).toBe('─'.repeat(content))
        expect(divider).not.toContain('…')
        await ui.unmount()
      }
    })
  }

  test('Proves C2: rows are aligned columns, a long label is cut with an ellipsis and no row wraps', async ($, on) => {
    const stand = host(on)
    const label = (length: number): string => 'p'.repeat(length)
    stand.seed([
      seededRun([
        ['Bash', label(29), 'done', 12],
        ['Read', label(30), 'done', 1_500],
        ['Bash', label(31), 'done', 48],
        ['Bash', 'sleep 9', 'running', 0],
        ['Bash', 'rm -rf /tmp/x', 'denied', 3],
        ['Read', '/nope', 'failed', 4],
      ]),
    ])
    for (const surface of SURFACES) {
      const ui = await mountUse($, surface, 'text(1)')
      const rows = await Promise.all([1, 2, 3, 4, 5, 6].map(n => ui.find({ key: `call-${n}` })))
      const texts = rows.map(row => row?.text ?? '')
      expect(new Set(texts.map(text => text.length)).size).toBe(1)
      expect(texts[0]).toContain(`${label(29)} `)
      expect(texts[1]).toContain(label(30))
      expect(texts[2]).toContain(`${label(29)}…`)
      expect(texts[2]).not.toContain(label(30))
      expect(texts[0]?.trimEnd().endsWith('12 ms')).toBe(true)
      expect(texts[1]?.trimEnd().endsWith('1.5 s')).toBe(true)
      expect(texts[3]?.trimEnd().endsWith('sleep 9')).toBe(true)
      expect(texts[4]?.endsWith('denied')).toBe(true)
      expect(texts[5]?.endsWith('failed')).toBe(true)
      expect(texts.every(text => !text.includes('\n'))).toBe(true)
      await ui.unmount()
    }
  })

  const summaries: [string, CodemodeRun, string][] = [
    ['all done', seededRun([['Bash', 'a', 'done', 1], ['Read', 'b', 'done', 1]]), '✓ 2 calls · 2.0 s'],
    ['one denied', seededRun([['Bash', 'a', 'done', 1], ['Bash', 'b', 'denied', 1]]), '✓ 2 calls · 2.0 s · 1 denied'],
    [
      'one denied and one failed',
      seededRun([['Bash', 'a', 'denied', 1], ['Read', 'b', 'failed', 1], ['Read', 'c', 'done', 1]]),
      '✓ 3 calls · 2.0 s · 1 denied · 1 failed',
    ],
  ]

  for (const [name, run, expected] of summaries) {
    test(`Proves C3: the summary for ${name}`, async ($, on) => {
      host(on).seed([run])
      for (const surface of SURFACES) {
        const ui = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolResult',
          props: { tool_use_id: 'toolu_seed', tool: CODEMODE, output: 'out', isErrored: false },
          requestId: 'toolu_seed',
        })
        const box = await ui.find({ key: 'codemode-result' })
        expect(box?.props.borderStyle).toBe('round')
        expect(box?.props.borderDimColor).toBe(true)
        expect(box?.props.alignSelf).toBe('flex-start')
        expect((await ui.find({ key: 'summary' }))?.text).toBe(expected)
        await ui.unmount()
      }
    })
  }
})

describe('every other tool and the state bound', () => {
  for (const tool of ['Bash', 'Read']) {
    for (const component of ['ToolUse', 'ToolResult'] as const) {
      test(`Proves C4: a ${tool} ${component} row is left to the engine on both surfaces`, async ($, on) => {
        host(on)
        for (const surface of SURFACES) {
          const props =
            component === 'ToolUse'
              ? toolRow('toolu_c4', tool, { command: 'ls', file_path: '/a' })
              : { tool_use_id: 'toolu_c4', tool, output: { stdout: 'x' }, isErrored: false }
          const ui = await $.ui.mount({ plugin: 'codemode', surface, component, props, requestId: 'toolu_c4' } as never)
          expect(await ui.find({ text: `ENGINE-DRAWN ${component}` })).toBeDefined()
          expect(await ui.find({ type: 'Code' })).toBeUndefined()
        }
      })
    }
  }

  describe('labels published to the state', () => {
    test('Proves C5: an ANSI escape sequence is removed', async ($, on) => {
      const stand = host(on)
      on('tool.call', { tool: 'Bash' }, () => ({ result: 'unused', text: 'b' }))
      child(on, [listening, call(1, 'Bash', { command: '\u001b[31mred\u001b[0m' }), { waitForPosts: 1 }, done('ok')])
      await runCodemode($)
      expect(stand.runs()[0]?.calls[0]?.label).toBe('red')
    })

    test('Proves C5: a tab becomes a space and a NUL goes', async ($, on) => {
      const stand = host(on)
      on('tool.call', { tool: 'Bash' }, () => ({ result: 'unused', text: 'b' }))
      child(on, [listening, call(1, 'Bash', { command: 'a\tb\u0000c' }), { waitForPosts: 1 }, done('ok')])
      await runCodemode($)
      expect(stand.runs()[0]?.calls[0]?.label).toBe('a bc')
    })

    test('Proves C5: a plain command is unchanged', async ($, on) => {
      const stand = host(on)
      on('tool.call', { tool: 'Bash' }, () => ({ result: 'unused', text: 'b' }))
      child(on, [listening, call(1, 'Bash', { command: 'git log --oneline -3' }), { waitForPosts: 1 }, done('ok')])
      await runCodemode($)
      expect(stand.runs()[0]?.calls[0]?.label).toBe('git log --oneline -3')
    })

    test('Proves C5: the bound of 80 characters holds after cleaning', async ($, on) => {
      const stand = host(on)
      on('tool.call', { tool: 'Bash' }, () => ({ result: 'unused', text: 'b' }))
      const command = `\u001b[31m${'x'.repeat(200)}\u001b[0m`
      child(on, [listening, call(1, 'Bash', { command }), { waitForPosts: 1 }, done('ok')])
      await runCodemode($)
      const label = stand.runs()[0]?.calls[0]?.label ?? ''
      expect(label).toBe(`${'x'.repeat(79)}…`)
    })
  })

  test('Proves C4: past the run bound the oldest runs are gone', async ($, on) => {
    const stand = host(on)
    child(on, [listening, done('ok')])
    await runCodemode($)
    const first = runId(stand)
    for (let n = 0; n < RUN_LIMIT; n += 1) await runCodemode($)
    const runs = stand.runs()
    expect(runs).toHaveLength(RUN_LIMIT)
    expect(runs.map(run => run.id)).not.toContain(first)
  })

  test('Proves C4: past the call bound a run keeps its newest calls and counts the rest', async ($, on) => {
    const stand = host(on)
    const total = CALL_LIMIT + 2
    const calls = Array.from({ length: total }, (_, n) => [
      call(n + 1, 'Read', { file_path: `/f${n + 1}` }),
      { waitForPosts: n + 1 },
    ])
    on('tool.call', { tool: 'Read' }, () => ({ result: 'unused', text: 'r' }))
    child(on, [listening, ...calls.flat(), done('ok')])
    await runCodemode($)
    const run = stand.runs()[0]
    expect(run?.calls).toHaveLength(CALL_LIMIT)
    expect(run?.omitted).toBe(2)
    expect(run?.calls[0]?.id).toBe(3)
    expect(run?.calls.at(-1)?.id).toBe(total)
  })
})

describe('a known viewport fills the width the transcript gives', () => {
  const room = (columns: number): number => Math.max(4, columns - FRAME)
  const cutTo = (text: string, width: number): string => (text.length > width ? `${text.slice(0, width - 1)}…` : text)

  const mountBoth = async (
    $: Engine,
    surface: (typeof SURFACES)[number],
    code: string,
    output: string,
    columns: number | undefined,
    isErrored: boolean,
  ) => {
    const viewport = columns === undefined ? {} : { viewport: { columns, rows: 40 } }
    const use = await $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolUse',
      props: toolRow('toolu_seed', CODEMODE, { code }),
      requestId: 'toolu_seed',
      ...viewport,
    })
    const result = await $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolResult',
      props: { tool_use_id: 'toolu_seed', tool: CODEMODE, output, isErrored },
      requestId: 'toolu_seed',
      ...viewport,
    })
    return { use, result }
  }

  const cases: [string, string, string, number, boolean][] = [
    ['a one-line script and output at 200 columns', 'text(1)', 'ok', 200, false],
    ['a one-line script and output at 80 columns', 'text(1)', 'ok', 80, false],
    ['a 150-character script at 120 columns', 'x'.repeat(150), 'ok', 120, false],
    ['a 150-character output at 120 columns', 'text(1)', 'o'.repeat(150), 120, false],
    ['a 36-column viewport, the title floor plus the frame', 'text(1)', 'ok', 36, false],
    ['a 35-column viewport, one under the title floor plus the frame', 'text(1)', 'ok', 35, false],
    ['a 37-column viewport, one over the title floor plus the frame', 'text(1)', 'ok', 37, false],
    ['an 8-column viewport, which cuts the title', 'text(1)', 'ok', 8, false],
    ['the error variant at 20 columns', 'text(1)', 'e'.repeat(50), 20, true],
    ['the error variant at 90 columns', 'text(1)', 'e'.repeat(150), 90, true],
  ]

  for (const [name, code, output, columns, isErrored] of cases) {
    test(`Proves C1: both boxes take the available width for ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
      for (const surface of SURFACES) {
        const { use, result } = await mountBoth($, surface, code, output, columns, isErrored)
        const width = room(columns)
        expect((await use.find({ key: 'codemode-row' }))?.props.width).toBe(width + FRAME)
        expect((await result.find({ key: 'codemode-result' }))?.props.width).toBe(width + FRAME)
        expect((await use.find({ key: 'divider' }))?.text).toBe('─'.repeat(width))
        expect((await use.find({ type: 'Code' }))?.props.source).toBe(code)
        const shown = (await result.find({ key: isErrored ? 'error' : 'output' }))?.text
        expect(shown).toBe(cutTo(isErrored ? `✗ ${output}` : output, width))
        await use.unmount()
        await result.unmount()
      }
    })
  }

  test('Proves C1: the title is cut with the lines when the box is narrower than it', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
    for (const surface of SURFACES) {
      const { use, result } = await mountBoth($, surface, 'text(1)', 'ok', 8, false)
      expect((await use.find({ key: 'title' }))?.text).toBe('cod…')
      await use.unmount()
      await result.unmount()
    }
  })

  const wideCases: [string, string, string][] = [
    ['ASCII at the limit stays', 'x'.repeat(10), 'x'.repeat(10)],
    ['ASCII one over is cut', 'x'.repeat(11), `${'x'.repeat(9)}…`],
    ['CJK is cut by columns', '漢'.repeat(8), `${'漢'.repeat(4)}…`],
    ['CJK of exactly the width stays', '漢'.repeat(5), '漢'.repeat(5)],
    ['an emoji straddling the limit is cut before it', `${'a'.repeat(8)}😀😀`, `${'a'.repeat(8)}…`],
    ['a combining mark adds no column', 'é'.repeat(10), 'é'.repeat(10)],
    ['a combining mark does not hide an overflow', 'é'.repeat(11), `${'é'.repeat(9)}…`],
    ['an empty line stays', '', ''],
  ]

  for (const [name, line, expected] of wideCases) {
    test(`Proves C2: the result box cuts by columns and the script source stays whole, ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
      for (const surface of SURFACES) {
        const { use, result } = await mountBoth($, surface, line, line, 14, false)
        expect((await use.find({ type: 'Code' }))?.props.source).toBe(line)
        expect((await result.find({ key: 'output' }))?.text).toBe(expected)
        expect((await result.find({ key: 'output' }))?.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
        await use.unmount()
        await result.unmount()
      }
    })
  }

  test('Proves C2: the error variant cuts by columns after its mark', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
    for (const surface of SURFACES) {
      const { use, result } = await mountBoth($, surface, 'x', '漢'.repeat(8), 14, true)
      expect((await result.find({ key: 'error' }))?.text).toBe('✗ 漢漢漢…')
      await use.unmount()
      await result.unmount()
    }
  })

  test('Proves C1: without a viewport the boxes stay content-sized', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]], 60)])
    for (const surface of SURFACES) {
      const { use, result } = await mountBoth($, surface, 'x'.repeat(60), 'ok', undefined, false)
      expect((await use.find({ key: 'codemode-row' }))?.props.width).toBe(60 + GUTTER + FRAME)
      expect((await result.find({ key: 'codemode-result' }))?.props.width).toBe(60 + GUTTER + FRAME)
      await use.unmount()
      await result.unmount()
    }
  })
})

describe('the result line cap', () => {
  const lines = (count: number, trailing = ''): string =>
    Array.from({ length: count }, (_, n) => `line ${n + 1}`).join('\n') + trailing
  const head = (count: number): string => lines(Math.min(count, 10))

  const mountResult = ($: Engine, surface: (typeof SURFACES)[number], id: string, output: string, isErrored: boolean) =>
    $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolResult',
      props: { tool_use_id: id, tool: CODEMODE, output, isErrored },
      requestId: id,
    })

  const successCases: [string, string, string, string | undefined][] = [
    ['an empty output', '', '', undefined],
    ['exactly 10 lines', lines(10), lines(10), undefined],
    ['10 lines and a trailing newline', lines(10, '\n'), lines(10, '\n'), undefined],
    ['11 lines', lines(11), head(11), '… 1 more line'],
    ['500 lines', lines(500), head(500), '… 490 more lines'],
  ]

  for (const [name, output, shown, more] of successCases) {
    test(`Proves C1: ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
      for (const surface of SURFACES) {
        const ui = await mountResult($, surface, 'toolu_seed', output, false)
        expect((await ui.find({ key: 'output' }))?.text).toBe(shown)
        expect((await ui.find({ key: 'more' }))?.text).toBe(more)
        await ui.unmount()
      }
    })
  }

  test('Proves C1: a kept line wider than the box still ends in an ellipsis', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]], 80)])
    const wide = ['o'.repeat(150), ...Array.from({ length: 11 }, () => 'x')].join('\n')
    for (const surface of SURFACES) {
      const ui = await mountResult($, surface, 'toolu_seed', wide, false)
      const text = (await ui.find({ key: 'output' }))?.text ?? ''
      expect(text.split('\n')[0]).toBe(`${'o'.repeat(84)}…`)
      expect((await ui.find({ key: 'more' }))?.text).toBe('… 2 more lines')
      await ui.unmount()
    }
  })

  test('Proves C2: a 30-line error draws its first 10 lines and the count left out', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
    for (const surface of SURFACES) {
      const ui = await mountResult($, surface, 'toolu_seed', lines(30), true)
      expect((await ui.find({ key: 'error' }))?.text).toBe(`✗ ${head(30)}`)
      expect((await ui.find({ key: 'more' }))?.text).toBe('… 20 more lines')
      await ui.unmount()
    }
  })

  test('Proves C2: a 3-line error draws all 3 and no extra line', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
    for (const surface of SURFACES) {
      const ui = await mountResult($, surface, 'toolu_seed', lines(3), true)
      expect((await ui.find({ key: 'error' }))?.text).toBe(`✗ ${lines(3)}`)
      expect(await ui.find({ key: 'more' })).toBeUndefined()
      await ui.unmount()
    }
  })

  test('Proves C3: without a known width a 50-line output is still capped', async ($, on) => {
    host(on)
    for (const surface of SURFACES) {
      const ui = await mountResult($, surface, 'toolu_gone', lines(50), false)
      expect((await ui.find({ key: 'output' }))?.text).toBe(head(50))
      expect((await ui.find({ key: 'more' }))?.text).toBe('… 40 more lines')
      await ui.unmount()
    }
  })
})

describe('the result line cap, the more line', () => {
  const lines = (count: number): string => Array.from({ length: count }, (_, n) => `line ${n + 1}`).join('\n')

  const mountAt = ($: Engine, surface: (typeof SURFACES)[number], id: string, isErrored: boolean, columns?: number) =>
    $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolResult',
      props: { tool_use_id: id, tool: CODEMODE, output: lines(500), isErrored },
      requestId: id,
      ...(columns === undefined ? {} : { viewport: { columns, rows: 40 } }),
    })

  const widths: [string, string, number | undefined, string][] = [
    ['a narrow box cuts it to the width', 'toolu_seed', 12, '… 490 m…'],
    ['a wide box keeps it whole', 'toolu_seed', 84, '… 490 more lines'],
    ['no known width keeps it whole', 'toolu_gone', undefined, '… 490 more lines'],
  ]
  for (const [name, id, columns, expected] of widths) {
    test(`Proves C4: ${name}`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
      for (const surface of SURFACES) {
        for (const isErrored of [false, true]) {
          const ui = await mountAt($, surface, id, isErrored, columns)
          expect((await ui.find({ key: 'more' }))?.text).toBe(expected)
          await ui.unmount()
        }
      }
    })
  }

  test('Proves C5: the more line is dim on the success and the errored box', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'pwd', 'done', 5]])])
    for (const surface of SURFACES) {
      for (const isErrored of [false, true]) {
        const ui = await mountAt($, surface, 'toolu_seed', isErrored)
        const more = await ui.find({ type: 'Text', text: '… 490 more lines' })
        expect(more?.props.dimColor).toBe(true)
        await ui.unmount()
      }
    }
  })
})

describe('the codemode row looks like an editor', () => {
  const mountScript = ($: Engine, surface: (typeof SURFACES)[number], code: string, columns?: number) =>
    $.ui.mount({
      plugin: 'codemode',
      surface,
      component: 'ToolUse',
      props: toolRow('toolu_seed', CODEMODE, { code }),
      requestId: 'toolu_seed',
      ...(columns === undefined ? {} : { viewport: { columns, rows: 40 } }),
    })

  const sourceCases: [string, string, number | undefined][] = [
    ['a short one-line script', 'x', undefined],
    ['indented lines with spaces and a tab', 'if (a) {\n    b()\n\tc()\n  }', undefined],
    ['a line wider than a 40-column viewport', `text("${'w'.repeat(80)}")`, 40],
    ['a 200-column line without a viewport', 'y'.repeat(200), undefined],
  ]

  for (const [name, script, columns] of sourceCases) {
    test(`Proves C1: ${name} reaches the Code element whole, from line 1, cut by the engine`, async ($, on) => {
      host(on)
      for (const surface of SURFACES) {
        const ui = await mountScript($, surface, script, columns)
        const code = await ui.find({ type: 'Code' })
        expect(code?.props.source).toBe(script)
        expect(code?.props.startLine).toBe(1)
        expect(code?.props.wrap).toBe('truncate-end')
        expect(code?.props.language).toBe('javascript')
        await ui.unmount()
      }
    })
  }

  const titleCases: [string, string, string][] = [
    ['one line', 'x', '1 line'],
    ['two lines', 'a\nb', '2 lines'],
    ['two lines with a trailing newline', 'a\nb\n', '2 lines'],
    ['two lines, the second empty, with a trailing newline', 'a\n\n', '2 lines'],
    ['the empty script', '', '1 line'],
  ]

  for (const [name, script, count] of titleCases) {
    test(`Proves C2: the title counts ${name}`, async ($, on) => {
      host(on)
      for (const surface of SURFACES) {
        const ui = await mountScript($, surface, script)
        expect((await ui.find({ key: 'title' }))?.text).toBe(`codemode · script.js · ${count}`)
        await ui.unmount()
      }
    })
  }

  const widthCases: [string, string, number][] = [
    ['the title floor wins for a one-character script', 'x', TITLE_FLOOR],
    ['a 40-column line plus the gutter wins over the floor', 'z'.repeat(40), 45],
    ['a 95-column line reaches the cap', 'z'.repeat(95), 100],
    ['a 96-column line stays at the cap', 'z'.repeat(96), 100],
  ]

  for (const [name, script, width] of widthCases) {
    test(`Proves C3: ${name}, and the result box takes the same width`, async ($, on) => {
      host(on).seed([seededRun([['Bash', 'p', 'done', 5]], script.length)])
      for (const surface of SURFACES) {
        const use = await mountScript($, surface, script)
        const result = await $.ui.mount({
          plugin: 'codemode',
          surface,
          component: 'ToolResult',
          props: { tool_use_id: 'toolu_seed', tool: CODEMODE, output: 'ok', isErrored: false },
          requestId: 'toolu_seed',
        })
        expect((await use.find({ key: 'codemode-row' }))?.props.width).toBe(width + FRAME)
        expect((await result.find({ key: 'codemode-result' }))?.props.width).toBe(width + FRAME)
        await use.unmount()
        await result.unmount()
      }
    })
  }

  test('Proves C3: a row list wider than the line plus the gutter sets the width', async ($, on) => {
    host(on).seed([seededRun([['Bash', 'q'.repeat(30), 'done', 1_500]], 1)])
    for (const surface of SURFACES) {
      const use = await mountScript($, surface, 'x')
      const rowLength = (await use.find({ key: 'call-1' }))?.text.length ?? 0
      expect(rowLength).toBeGreaterThan(TITLE_FLOOR)
      expect((await use.find({ key: 'codemode-row' }))?.props.width).toBe(rowLength + FRAME)
      await use.unmount()
    }
  })
})
