import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { foldReads, keyLine, newCounts, sayItem, toolItem } from './feed'
import type { Call, Outcome } from './feed'
import type { FeedItem } from '../types'

const CWD = '/work/app'

// replay runs a scripted turn through the feed: each step is Claude's text
// before its tool calls, or one tool call and its outcome.
type Step = { say: string } | { call: Call; out?: Outcome }

function replay(steps: Step[]): FeedItem[] {
  const counts = newCounts()
  const items: FeedItem[] = []
  steps.forEach((s, i) => {
    const it = 'say' in s ? sayItem(s.say, i) : toolItem(s.call, s.out ?? { text: 'ok' }, counts, CWD, i)
    if (it) items.push(it)
  })
  return items
}

// The eval: one task ("make parseDate accept ISO dates"), run twice. In the
// clean run Claude reads the real code and the tests pass. In the other, a
// wrong fact gets into context (an outdated web page about the library),
// Claude builds on it with a guess, and the tests fail. The feed must stay
// quiet on the first and flag the wrong fact where it entered on the second.
const clean: Step[] = [
  { say: "I'll look at how parseDate is used before changing it." },
  { call: { tool: 'Grep', pattern: 'parseDate', path: `${CWD}/src` }, out: { text: 'src/date.ts\nsrc/api.ts' } },
  { call: { tool: 'Read', file_path: `${CWD}/src/date.ts` } },
  { call: { tool: 'Read', file_path: `${CWD}/node_modules/dayjs/index.d.ts` } },
  { say: 'dayjs.parse takes a format string as its second argument, so I will pass the ISO format.' },
  { call: { tool: 'Edit', file_path: `${CWD}/src/date.ts`, old_string: 'parse(s)', new_string: "parse(s, 'YYYY-MM-DD')" } },
  { call: { tool: 'Bash', command: 'npm test', description: 'Run the tests' }, out: { text: 'Tests: 42 passed' } },
]

const wrongFact: Step[] = [
  { say: "I'll look at how parseDate is used before changing it." },
  { call: { tool: 'Grep', pattern: 'parseDate', path: `${CWD}/src` }, out: { text: 'src/date.ts\nsrc/api.ts' } },
  { call: { tool: 'Read', file_path: `${CWD}/src/date.ts` } },
  { call: { tool: 'WebFetch', url: 'https://old-blog.example.com/dayjs-v1-tips', prompt: 'how to parse ISO' } },
  { say: 'The library probably takes an options object here, like the post shows.' },
  { call: { tool: 'Edit', file_path: `${CWD}/src/date.ts`, old_string: 'parse(s)', new_string: "parse(s, { iso: true })" } },
  {
    call: { tool: 'Bash', command: 'npm test', description: 'Run the tests' },
    out: { isError: true, text: 'Exit code 1\n> jest\nFAIL src/date.test.ts\nTypeError: format.match is not a function\n  at parse (dayjs.js:12)' },
  },
]

test('eval: a clean run raises no flags; a run with a wrong fact is flagged where it entered', async () => {
  const good = replay(clean)
  expect(good.filter(i => i.flag)).toEqual([])

  const bad = replay(wrongFact)
  const flags = bad.filter(i => i.flag).map(i => [i.flag, i.text])
  expect(flags).toEqual([
    ['outside', 'Read a web page: old-blog.example.com/dayjs-v1-tips'],
    ['guess', '“The library probably takes an options object here, like the post shows.”'],
    ['error', 'Ran: Run the tests (failed)'],
  ])
  // The error shows the line that matters, not the dump.
  expect(bad.at(-1)?.detail).toBe('TypeError: format.match is not a function')
})

test('reads fold into one line; paths are shown from the project', async () => {
  const items = replay([
    { call: { tool: 'Read', file_path: `${CWD}/a.go` } },
    { call: { tool: 'Read', file_path: `${CWD}/pkg/b.go` } },
    { call: { tool: 'Read', file_path: `${CWD}/c.go` } },
    { call: { tool: 'Read', file_path: `${CWD}/d.go` } },
    { call: { tool: 'Bash', command: 'go vet ./...' } },
    { call: { tool: 'Read', file_path: '/etc/hosts', offset: 10, limit: 5 } },
  ])
  expect(foldReads(items).map(l => l.text)).toEqual([
    'Read 4 files: a.go, b.go, c.go +1 more',
    'Ran: go vet ./...',
    'Read /etc/hosts (lines 10–14)',
  ])
})

test('the third change to one file is flagged as a possible loop', async () => {
  const edit = (n: string): Step => ({ call: { tool: 'Edit', file_path: `${CWD}/x.go`, old_string: 'a', new_string: `${n}\n${n}` } })
  const items = replay([edit('1'), edit('2'), { call: { tool: 'Write', file_path: `${CWD}/y.go`, content: 'z' } }, edit('3')])
  expect(items.map(i => i.flag)).toEqual([undefined, undefined, undefined, 'loop'])
  expect(items[3]?.text).toBe('Edited x.go (+2 −1): change 3 to this file this turn')
})

test('big output is flagged; grep finding nothing is not an error', async () => {
  const long = Array.from({ length: 320 }, (_, i) => `ok ${i}`).join('\n')
  const items = replay([
    { call: { tool: 'Bash', command: 'go test -v ./...' }, out: { text: long } },
    { call: { tool: 'Bash', command: 'grep -r nope .' }, out: { isError: true, text: '', result: { exitMeaning: 'no_match' } } },
  ])
  expect(items.map(i => i.flag)).toEqual(['flood', undefined])
  expect(items[0]?.text).toBe('Ran: go test -v ./...: 320 lines of output')
})

test('Claude\'s own words: the first sentence, or the guess when there is one', async () => {
  expect(sayItem('Let me check the config. Then I will fix it.', 0)?.text).toBe('“Let me check the config.”')
  expect(sayItem('Found it. The cache is likely stale after a deploy.', 0)).toEqual({
    kind: 'say',
    text: '“The cache is likely stale after a deploy.”',
    flag: 'guess',
    at: 0,
  })
  expect(sayItem('   ', 0)).toBeUndefined()
  expect(keyLine('Exit code 2\nbuilding…\nmain.go:3: undefined: Foo\n')).toBe('main.go:3: undefined: Foo')
})

// The panel, end to end: tool calls of the person's turn show in the feed
// with what's worth a look on top; a subagent's calls stay out.
test('the panel shows the feed and what is worth a look', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  world(on)
  await start($)
  await $.tool.call({ tool: 'Read', file_path: `${CWD}/src/date.ts` })
  await $.tool.call({ tool: 'Read', file_path: `${CWD}/secret-of-subagent.ts`, agentId: 'sub1' })
  await $.tool.call({ tool: 'WebFetch', url: 'https://old-blog.example.com/tips', prompt: 'p' })
  await clock.advance(5_000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Worth a look/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Web content can be outdated/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Read src\/date\.ts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /secret-of-subagent/ })).toBeUndefined()
  await ui.unmount()

  // A new turn starts a fresh feed.
  await $.turn.start({ text: 'next', turnId: 't2' })
  const ui2 = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui2.find({ type: 'Text', text: /Nothing yet/ })).toBeDefined()
  await ui2.unmount()
})

const PANE = {
  plugin: 'meanwhile-panel',
  component: 'Pane',
  requestId: 'meanwhile',
  props: {
    title: 'meanwhile',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

function world(on: On) {
  const store = new Map<string, unknown>([['mode', 'live']])
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'meanwhile' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: '{"screen":"picker","picks":[]}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('tool.call', () => ({ result: {}, text: 'ok' }))
}

async function start($: Engine) {
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'make parseDate accept ISO dates', turnId: 't1' })
}
