import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'meanwhile-panel',
  component: 'Pane',
  requestId: 'meanwhile',
  props: {
    title: 'meanwhile',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const CURRENT = JSON.stringify({
  screen: 'card',
  concept: { id: 'tokens', title: 'Tokens', summary: 's', cards: 3 },
  card: { index: 0, total: 3, id: 'what-a-token-is', title: 'What a token is', body: 'Body.' },
})

function cardJSON(concept: string, card: string, readToday: boolean) {
  return JSON.stringify({
    screen: 'card',
    concept: { id: concept, title: concept, summary: 's', cards: 3 },
    card: { index: 2, total: 3, id: card, title: `Card ${card}`, body: 'Moment body.' },
    read_today: readToday,
  })
}

// world stands in for the engine and the Go binary. It records every
// `meanwhile lesson …` call and every panel open.
function world(on: On, opts: { readToday?: boolean; output?: string; mode?: string } = {}) {
  const calls: string[][] = []
  // Moments (a card per moment) are beginner mode's; live mode shows the feed.
  const store = new Map<string, unknown>([['mode', opts.mode ?? 'beginner']])
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('ui.close', () => ({ value: undefined }))
  const opens: string[] = []
  on('command.register', () => ({ value: { command: 'meanwhile' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.open', (_, e) => {
    opens.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('process.run', (_, e) => {
    const args = e.argv.slice(4) // /bin/sh -c SCRIPT sh …
    calls.push(args)
    const [cmd, concept = '', card = ''] = args
    const stdout =
      cmd === 'peek' ? cardJSON(concept, card, opts.readToday ?? false)
      : cmd === 'read' ? cardJSON(concept, card, true)
      : CURRENT
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({ result: {}, text: opts.output ?? 'ok' }))
  return { calls, opens, opts }
}

async function start($: Engine, turnId = 't1') {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'fix it', turnId })
}

test('eight files read in one turn opens the panel on a moment', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on)
  await start($)

  for (let i = 1; i <= 7; i++) await $.tool.call({ tool: 'Read', file_path: `/r/f${i}.go` })
  await $.tool.call({ tool: 'Read', file_path: '/r/f1.go' }) // the same file twice counts once
  await clock.settle()
  expect(w.opens.length).toBe(0)

  await $.tool.call({ tool: 'Read', file_path: '/r/f8.go' })
  await clock.settle()
  expect(w.opens).toEqual(['meanwhile'])
  expect(w.calls).toContainEqual(['peek', 'context-window', 'the-model-s-desk'])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Claude has read 8 files this turn/ }))).toBeDefined()

  // Read shows the moment card; Back returns to the person's own place.
  await ui.press({ key: 'moment-read' })
  expect(w.calls).toContainEqual(['read', 'context-window', 'the-model-s-desk'])
  expect(await ui.find({ type: 'Text', text: /Moment body/ })).toBeDefined()
  expect(await ui.find({ key: 'moment-read' })).toBeUndefined()
  await ui.press({ key: 'moment-back' })
  expect(w.calls.at(-1)).toEqual(['current'])
  expect(await ui.find({ type: 'Text', text: /Body\./ })).toBeDefined()
  await ui.unmount()
})

test('live mode opens on the feed after the grace delay, and never runs a moment', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on, { mode: 'live' })
  await start($)
  for (let i = 1; i <= 8; i++) await $.tool.call({ tool: 'Read', file_path: `/r/f${i}.go` })
  await clock.settle()
  expect(w.opens.length).toBe(0)
  expect(w.calls.filter(c => c[0] === 'peek').length).toBe(0)

  await clock.advance(5_000)
  expect(w.opens).toEqual(['meanwhile'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Read 8 files: f1\.go, f2\.go, f3\.go \+5 more/ })).toBeDefined()
  expect(await ui.find({ key: 'moment-read' })).toBeUndefined()
  await ui.unmount()
})

test('beginner mode opens the next lesson after the grace delay', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on, { mode: 'beginner' })
  await start($)
  await clock.advance(5_000)
  expect(w.opens).toEqual(['meanwhile'])
})

test('a flood of command output is a moment; a short one is not', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const long = Array.from({ length: 450 }, (_, i) => `line ${i}`).join('\n')
  const w = world(on, { output: 'PASS\n' })
  await start($)

  await $.tool.call({ tool: 'Bash', command: 'go test ./...' })
  await clock.settle()
  expect(w.opens.length).toBe(0)

  w.opts.output = long
  await $.tool.call({ tool: 'Bash', command: 'go test -v ./...' })
  await clock.settle()
  expect(w.calls).toContainEqual(['peek', 'context-engineering', 'curate-tool-output'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /about 450 lines/ })).toBeDefined()
  await ui.unmount()
})

test('the third edit to one file is a moment; a subagent\'s edits are not', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on)
  await start($)

  for (let i = 0; i < 3; i++) {
    await $.tool.call({ tool: 'Edit', file_path: '/r/a.go', old_string: 'x', new_string: 'y', agentId: 'sub1' })
  }
  await $.tool.call({ tool: 'Edit', file_path: '/r/a.go', old_string: 'x', new_string: 'y' })
  await $.tool.call({ tool: 'Write', file_path: '/r/b.go', content: 'z' })
  await $.tool.call({ tool: 'Edit', file_path: '/r/a.go', old_string: 'x', new_string: 'y' })
  await clock.settle()
  expect(w.opens.length).toBe(0)

  await $.tool.call({ tool: 'Edit', file_path: '/r/a.go', old_string: 'x', new_string: 'y' })
  await clock.settle()
  expect(w.calls).toContainEqual(['peek', 'context-window', 'why-long-chats-drift'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /changed a\.go 3 times/ })).toBeDefined()
  await ui.unmount()
})

test('a card read today stays quiet', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on, { readToday: true })
  await start($)
  for (let i = 1; i <= 8; i++) await $.tool.call({ tool: 'Read', file_path: `/r/f${i}.go` })
  await clock.settle()
  expect(w.calls).toContainEqual(['peek', 'context-window', 'the-model-s-desk'])
  expect(w.opens.length).toBe(0)
})

test('one moment at a time: a second within minutes waits its turn', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on, { output: Array.from({ length: 400 }, () => 'x').join('\n') })
  await start($)
  await $.tool.call({ tool: 'Bash', command: 'make' })
  await clock.settle()
  expect(w.opens.length).toBe(1)

  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Edit', file_path: '/r/a.go', old_string: 'x', new_string: 'y' })
  await clock.settle()
  expect(w.calls.filter(c => c[0] === 'peek').length).toBe(1) // the gap held: no second peek
})

test('a subagent turn.start does not take over the person\'s turn', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = world(on, { mode: 'beginner' })
  await start($, 'main')
  await $.turn.start({ text: 'explore', turnId: 'sub-turn', agentId: 'sub1' })
  await clock.advance(5_000)
  expect(w.opens).toEqual(['meanwhile']) // the main turn's grace timer still fired

  await $.turn.complete({ turnId: 'main', reason: 'answer', answer: 'done', durationMs: 5000, isAborted: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Claude finished/ })).toBeDefined()
  await ui.unmount()
})
