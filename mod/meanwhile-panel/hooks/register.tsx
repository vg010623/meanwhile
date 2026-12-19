// The meanwhile lesson panel inside Claude Code's own window.
//
// Timing comes from the engine's events: the panel opens after 4 s of work,
// says when Claude needs the person, and how the turn ended (Esc included).
// In "live" mode (the default) it shows what Claude is doing, in plain words:
// each thing that entered its context this turn, with a flag on guesses,
// errors, web content, loops, floods of output and a filling window, so the
// person can spot a wrong fact before Claude builds on it. No model is
// called for this. In "beginner" mode it shows general lessons instead, with
// a "Right now:" line and a matching card when a moment fires.
// Lessons and progress come from the Go app: each action runs
// `meanwhile lesson …` and draws the JSON it prints, so progress is saved
// in the same database the terminal app and `meanwhile stats` use.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ConceptInfo, ContextFill, DeepTurn, DeeperView, FeedItem, Lesson, Mode, Moment, PanelView, Phase } from '../types'
import { contextBand, contextItem, EDIT_LOOP, FEED_CAP, FLAG_LABEL, FLAG_NOTE, foldReads, ICON, lineCount, newCounts, sayItem, toolItem, BIG_OUTPUT_LINES } from './feed'
import type { Call, Outcome } from './feed'

const PANE = 'meanwhile'
const TITLE = 'meanwhile'

// Grace delay: a quick answer never opens the panel.
const GRACE_MS = 4000

// In a narrow window the panel sits above the prompt in a short box; it asks
// for this many rows (a request: the layout may give fewer).
const PANE_ROWS = 20

const idle: PanelView = { phase: 'idle', startedAt: 0, endedAt: 0 }
const view = atom({ plugin: 'meanwhile-panel', key: 'view' } as const, idle)
const lesson = atom({ plugin: 'meanwhile-panel', key: 'lesson' } as const, null as Lesson | null)
const lessonError = atom({ plugin: 'meanwhile-panel', key: 'lessonError' } as const, '')
const noDeeper: DeeperView = {
  status: 'idle', conceptId: '', cardId: '', model: '', rootId: 0, turns: [],
  maxFollowUps: 3, pending: '', error: '', note: '',
}

// The first question of every explanation.
const FIRST_QUESTION = 'Explain this card more deeply.'

// One-click follow-ups, so nobody has to type.
const SUGGESTIONS = ['Give me an example', 'Explain it more simply', 'How does this affect my work with Claude Code?']
const deeper = atom({ plugin: 'meanwhile-panel', key: 'deeper' } as const, noDeeper)
// When the window is too narrow for the side panel to open by itself, a
// slim strip above the prompt offers the lesson instead.
const band = atom({ plugin: 'meanwhile-panel', key: 'band' } as const, false)
// Whether the panel opens by itself while Claude works. The person's choice,
// kept across sessions in $.store; /meanwhile still opens it either way.
const autoOpen = atom({ plugin: 'meanwhile-panel', key: 'autoOpen' } as const, true)
const AUTO_OPEN = 'autoOpen'
// live (default) or beginner, kept across sessions in $.store.
const mode = atom({ plugin: 'meanwhile-panel', key: 'mode' } as const, 'live' as Mode)
const MODE = 'mode'
// The live feed: this turn's items, and how full the context window is.
const feed = atom({ plugin: 'meanwhile-panel', key: 'feed' } as const, [] as FeedItem[])
const contextFill = atom({ plugin: 'meanwhile-panel', key: 'contextFill' } as const, null as ContextFill | null)
// The latest moment this turn, and whether the card on screen is a moment
// card (Back then returns to the person's own place).
const moment = atom({ plugin: 'meanwhile-panel', key: 'moment' } as const, null as Moment | null)
const peeking = atom({ plugin: 'meanwhile-panel', key: 'peeking' } as const, false)

async function setMode($: EngineInterface, m: Mode) {
  await $.store.set(MODE, m)
  await update($, mode, () => m)
}

async function setAutoOpen($: EngineInterface, on: boolean) {
  await $.store.set(AUTO_OPEN, on)
  await update($, autoOpen, () => on)
  if (!on) await update($, band, () => false)
}

// $.store key (kept across sessions): the model the person chose on the
// Go deeper consent screen. Unset means they haven't agreed yet.
const DEEPER_MODEL = 'deeperModel'

// The same tutor prompt the terminal app's Go deeper uses.
const DEEPER_SYSTEM = `You are a patient tutor inside "meanwhile", a terminal app that teaches AI concepts to software developers while they wait for their coding agent.

Explain from first principles, in plain language:
- Build on what the learner already knows; they are a developer, not an ML researcher.
- Explain why the idea exists and what problem it solves, not just what it is.
- Use one concrete analogy or example.
- No math notation and no code unless the learner asks for it.
- Keep it under about 250 words, in short paragraphs. Light Markdown only (bold, bullet lists).
You have no tools and cannot see any files. Never offer to run, open or look at anything.`

// The running Go deeper call, so Stop (or leaving the card) can cut it.
let deeperAbort: AbortController | undefined

// The binary is found on PATH, in ~/.local/bin, ~/go/bin (go install) or Homebrew's bin;
// MEANWHILE_BIN overrides it.
const RUN_LESSON =
  'PATH="$PATH:$HOME/.local/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin"; exec "${MEANWHILE_BIN:-meanwhile}" lesson "$@"'

// runMeanwhile runs `meanwhile lesson <args>` and parses its JSON, or says
// what went wrong.
async function runMeanwhile($: EngineInterface, args: string[], stdin?: string): Promise<{ data?: unknown; error?: string }> {
  try {
    const r = await $.process.run(['/bin/sh', '-c', RUN_LESSON, 'sh', ...args], { timeoutMs: 5000, stdin })
    const parsed = JSON.parse(r.stdout || 'null') as ({ error?: string } & Record<string, unknown>) | null
    if (parsed === null) return { error: r.stderr.trim() || `meanwhile exited with ${r.exitCode}` }
    if (typeof parsed.error === 'string') return { error: parsed.error }
    return { data: parsed }
  } catch (err) {
    return { error: `couldn't run meanwhile: ${String(err)}` }
  }
}

async function setPhase($: EngineInterface, phase: Phase) {
  const now = await $.clock.now()
  await update($, view, v => ({
    phase,
    startedAt: phase === 'working' && v.phase === 'idle' ? now : v.startedAt,
    endedAt: phase === 'finished' || phase === 'stopped' || phase === 'error' ? now : 0,
  }))
}

// runLesson runs one lesson action and stores what to draw.
async function runLesson($: EngineInterface, args: string[]) {
  await closeDeeper($) // a new screen: any explanation belonged to the old one
  const r = await runMeanwhile($, args)
  if (r.data) {
    await update($, lesson, () => r.data as Lesson)
    await update($, peeking, () => false)
  }
  await update($, lessonError, () => r.error ?? '')
}

// readMoment shows the moment's card without moving saved progress, and
// counts it as read so the same moment stays quiet for the rest of the day.
async function readMoment($: EngineInterface) {
  const m = await read($, moment)
  if (!m) return
  await closeDeeper($)
  const r = await runMeanwhile($, ['read', m.conceptId, m.cardId])
  if (r.data) {
    await update($, lesson, () => r.data as Lesson)
    await update($, peeking, () => true)
  }
  await update($, lessonError, () => r.error ?? '')
}

// openDeeper shows the card's saved explanation if there is one (no model
// call), else asks for consent the first time and then asks Claude.
async function openDeeper($: EngineInterface) {
  const l = await read($, lesson)
  if (!l || !l.concept || !l.card) return
  const conceptId = l.concept.id
  const cardId = l.card.id
  await update($, deeper, () => ({ ...noDeeper, status: 'loading', conceptId, cardId }))
  const saved = await runMeanwhile($, ['deeper', conceptId, cardId])
  const thread = saved.data as { root_id: number; turns: DeepTurn[]; max_follow_ups: number } | undefined
  const stored = await $.store.get(DEEPER_MODEL)
  const model = typeof stored === 'string' ? stored : ''
  const base = { ...noDeeper, conceptId, cardId, model, maxFollowUps: thread?.max_follow_ups ?? 3 }
  if (thread && thread.turns.length > 0) {
    await update($, deeper, () => ({ ...base, status: 'done', rootId: thread.root_id, turns: thread.turns }))
    return
  }
  if (model === '') {
    await update($, deeper, () => ({ ...base, status: 'consent' }))
    return
  }
  await update($, deeper, () => base)
  await askDeeper($, FIRST_QUESTION, true)
}

// chooseDeeperModel saves the consent; with nothing asked yet it asks.
async function chooseDeeperModel($: EngineInterface, model: string) {
  await $.store.set(DEEPER_MODEL, model)
  const d = await read($, deeper)
  await update($, deeper, () => ({ ...d, model, status: d.turns.length > 0 ? 'done' : d.status }))
  if (d.turns.length === 0) await askDeeper($, FIRST_QUESTION, true)
}

// askDeeper asks one question through the person's own Claude session (no
// tools, no files: only the card and the conversation so far) and saves the
// answer. fresh starts a new thread ("Ask again").
async function askDeeper($: EngineInterface, question: string, fresh: boolean) {
  const l = await read($, lesson)
  const d = await read($, deeper)
  if (!l || !l.concept || !l.card || d.model === '') return
  const q = question.trim()
  if (q === '') return
  deeperAbort?.abort()
  const abort = new AbortController()
  deeperAbort = abort
  const turns = fresh ? [] : d.turns
  const rootId = fresh ? 0 : d.rootId
  await update($, deeper, () => ({ ...d, status: 'asking', turns, rootId, pending: q, error: '', note: '' }))

  let prompt = `Concept: ${l.concept.title}. ${l.concept.summary}

The card the learner is reading, "${l.card.title}":
${l.card.body}
`
  if (turns.length > 0) {
    prompt += '\nEarlier in this conversation:\n' + turns.map(t => `Learner: ${t.question}\nYou: ${t.answer}`).join('\n') + '\n'
  }
  prompt += `\nLearner: ${q}`

  let next: DeeperView
  try {
    const r = await $.model.complete({ model: d.model, system: DEEPER_SYSTEM, prompt, maxTokens: 800 }, { signal: abort.signal })
    if (r.isAnswered) {
      const tokens = r.usage.input_tokens + r.usage.output_tokens
      const turn: DeepTurn = { question: q, answer: r.text, model: d.model, tokens }
      const save = await runMeanwhile(
        $,
        ['deeper-save'],
        JSON.stringify({ concept: d.conceptId, card: d.cardId, root_id: rootId, question: q, answer: r.text, model: d.model }),
      )
      const savedRoot = (save.data as { root_id?: number } | undefined)?.root_id ?? rootId
      next = { ...d, status: 'done', turns: [...turns, turn], rootId: savedRoot, pending: '', error: '', note: save.error ? `Not saved: ${save.error}` : '' }
    } else if (r.reason === 'aborted') {
      return // Stop, or the person moved on
    } else {
      const why = r.reason === 'api-error' ? `Claude answered with an error (${r.status ?? 'no status'}).` : 'Claude sent an empty reply.'
      next = { ...d, status: 'error', turns, rootId, error: why }
    }
  } catch (err) {
    next = { ...d, status: 'error', turns, rootId, error: String(err) }
  }
  if (deeperAbort !== abort) return // a newer call or a close replaced this one
  deeperAbort = undefined
  await update($, deeper, () => next)
}

// stopDeeper cuts a running call and goes back to what was there.
async function stopDeeper($: EngineInterface) {
  deeperAbort?.abort()
  deeperAbort = undefined
  const d = await read($, deeper)
  await update($, deeper, () => (d.turns.length > 0 ? { ...d, status: 'done', pending: '' } : noDeeper))
}

async function closeDeeper($: EngineInterface) {
  deeperAbort?.abort()
  deeperAbort = undefined
  await update($, deeper, () => noDeeper)
}

// openPanel loads the lesson and opens the side panel. Opened by itself
// (not asked for), a panel only seats in a wide window; otherwise the
// strip above the prompt offers it.
async function openPanel($: EngineInterface) {
  await runLesson($, ['current'])
  const opened = await $.ui.open({ id: PANE, title: TITLE, rows: PANE_ROWS })
  await update($, band, () => !opened.isPlaced)
}

// readFromBand opens the panel because the person asked, which seats it at
// any width. The unseated panel is closed first so the new open is the
// person's own.
async function readFromBand($: EngineInterface) {
  await update($, band, () => false)
  await $.ui.close({ id: PANE })
  if (await read($, moment)) await readMoment($) // the strip offered the moment's card
  await $.ui.open({ id: PANE, title: TITLE, rows: PANE_ROWS })
  isOpen = true
}

// plain turns a card's Markdown into paragraphs of plain text.
function plain(md: string): string[] {
  return md
    .split(/\n\s*\n/)
    .map(p => p.replace(/\*\*|__|`/g, '').replace(/^\s*[-*]\s+/gm, '• ').trim())
    .filter(p => p !== '')
}

// Module state; a reload starts it over.
let turnId = ''
let timer: { cancel: () => void } | undefined
let isOpen = false
let wantsOpen = false // the grace delay passed while Claude was blocked
// What Claude is waiting on the person for: an AskUserQuestion call's
// tool_use_id, PERMISSION for a permission dialog, or '' for nothing.
let blockedBy = ''
const PERMISSION = 'permission-dialog'

// Moments. Counted on the main loop only (a subagent's reads fill its own
// context, not this one), and reset on every turn.start.
const MANY_READS = 8 // distinct files read in one turn
const MOMENT_GAP_MS = 3 * 60_000 // at most one moment every 3 minutes
let readFiles = new Set<string>()
let editCounts = new Map<string, number>()
const firedMoments = new Set<string>() // each moment at most once per session
let lastMomentAt = 0
let momentBusy = false

// Each moment's copy: what Claude just did, then why it matters and one
// thing to do about it. The card behind Read explains the idea in full.
function momentFor(id: Moment['id'], n: number, file = ''): Moment {
  switch (id) {
    case 'many-reads':
      return {
        id, conceptId: 'context-window', cardId: 'the-model-s-desk',
        line: `Claude has read ${n} files this turn.`,
        tip: 'Every file it reads stays in the conversation and is read again on each later step. If you know where the change belongs, name those files in your prompt (@path) so Claude doesn\'t have to search for them.',
      }
    case 'big-output':
      return {
        id, conceptId: 'context-engineering', cardId: 'curate-tool-output',
        line: `That command put about ${n} lines of output into Claude's context.`,
        tip: 'Claude reads all of it again on every later step, and the line that matters is easy to lose. Ask for quiet runs: a -q flag, only the failing tests, or | tail -50.',
      }
    case 'edit-loop':
      return {
        id, conceptId: 'context-window', cardId: 'why-long-chats-drift',
        line: `Claude has changed ${file} ${n} times this turn.`,
        tip: 'Many passes at one file can mean a fix that isn\'t landing, and every failed try stays in context. If it starts going in circles, stop it and restate the goal in a fresh chat.',
      }
  }
}

// fireMoment shows a moment, unless it already fired this session, another
// fired in the last few minutes, or its card was read today.
async function fireMoment($: EngineInterface, m: Moment) {
  if (firedMoments.has(m.id) || momentBusy) return
  const now = await $.clock.now()
  if (now - lastMomentAt < MOMENT_GAP_MS) return
  momentBusy = true
  try {
    firedMoments.add(m.id)
    const peek = await runMeanwhile($, ['peek', m.conceptId, m.cardId])
    if (peek.error || (peek.data as Lesson).read_today) return
    lastMomentAt = now
    await update($, moment, () => m)
    if (isOpen || !(await read($, autoOpen))) return // the line shows at the top of an open panel
    if ((await read($, view)).phase === 'blocked') {
      wantsOpen = true // opens once the person has answered Claude
      return
    }
    await openPanel($)
    isOpen = true
  } finally {
    momentBusy = false
  }
}

function baseName(path: string): string {
  return path.split('/').pop() || path
}

// The live feed's per-turn state, and the project folder paths are shown from.
let cwd = ''
let feedCounts = newCounts()
let lastContextBand = 0

async function pushFeed($: EngineInterface, item: FeedItem | undefined) {
  if (!item) return
  await update($, feed, f => [...f, item].slice(-FEED_CAP))
}

// noteStep reads one finished model request of the person's turn: the text
// Claude wrote before its tool calls (its stated plan, or a guess), and how
// full the context window is now.
async function noteStep($: EngineInterface, answer: string, hasTools: boolean) {
  const now = await $.clock.now()
  if (hasTools) await pushFeed($, sayItem(answer, now)) // the final answer is in the chat already
  const u = await $.session.usage()
  const c = u.context
  if (c.percent === undefined || c.tokens === undefined) return
  const fill: ContextFill = { percent: c.percent, tokens: c.tokens, window: c.window }
  await update($, contextFill, () => fill)
  const b = contextBand(fill.percent)
  if (b > lastContextBand) await pushFeed($, contextItem(fill.percent, now))
  lastContextBand = b
}

function kTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

// unblock goes back to "working" once the person has answered.
async function unblock($: EngineInterface) {
  blockedBy = ''
  const v = await read($, view)
  if (v.phase !== 'blocked') return
  await setPhase($, 'working')
  if (wantsOpen && !isOpen && (await read($, autoOpen))) {
    wantsOpen = false
    await openPanel($)
    isOpen = true
  }
}

export const register: Register = on => {

  // /meanwhile opens the panel at any time: after closing it by mistake, or
  // for a lesson while Claude isn't working. Asked for, it seats at any width.
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'meanwhile',
      description: 'Open the meanwhile panel (on / off: whether it opens by itself; mode live / beginner)',
      argumentHint: '[on|off|mode live|mode beginner]',
    })
    cwd = e.cwd
    const stored = await $.store.get(AUTO_OPEN)
    await update($, autoOpen, () => stored !== false) // on unless turned off
    const storedMode = await $.store.get(MODE)
    await update($, mode, () => (storedMode === 'beginner' ? 'beginner' : 'live'))
    return next(e)
  })

  on('command.run', { command: 'meanwhile' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') {
      await setAutoOpen($, false)
      return { text: "meanwhile won't open by itself any more. Type /meanwhile to open it, or /meanwhile on to switch it back." }
    }
    if (arg === 'on') {
      await setAutoOpen($, true)
      return { text: 'meanwhile will open by itself when Claude works for more than a few seconds.' }
    }
    if (arg.startsWith('mode')) {
      const want = arg.slice(4).trim()
      if (want === 'live' || want === 'moments') {
        await setMode($, 'live')
      } else if (want === 'beginner') {
        await setMode($, 'beginner')
      } else if (want !== '') {
        return { text: 'Usage: /meanwhile mode live|beginner' }
      }
      return {
        text:
          (await read($, mode)) === 'beginner'
            ? 'Beginner mode: the panel shows short lessons while Claude works. /meanwhile mode live shows what Claude is doing instead.'
            : 'Live mode: the panel shows what Claude is doing, in plain words, and flags what is worth a second look. /meanwhile mode beginner shows lessons instead.',
      }
    }
    const v = await read($, view)
    if (v.phase !== 'working' && v.phase !== 'blocked') {
      await update($, view, () => idle) // no run in progress: plain lesson time
    }
    await openPanel($)
    isOpen = true
    return { text: 'meanwhile panel opened.' }
  })

  on('turn.start', async ($, e, next) => {
    // Since 2.1.353 a subagent's run raises turn.start too (with agentId);
    // only the main loop's turn is the person's wait.
    if (e.agentId !== undefined) return next(e)
    const now = await $.clock.now()
    turnId = e.turnId
    wantsOpen = false
    blockedBy = ''
    readFiles = new Set()
    editCounts = new Map()
    feedCounts = newCounts()
    timer?.cancel()
    await update($, view, () => ({ phase: 'working', startedAt: now, endedAt: 0 }))
    await update($, moment, () => null)
    await update($, feed, () => [])
    const mine = e.turnId
    timer = $.clock.after(GRACE_MS, () => {
      void (async () => {
        if (turnId !== mine) return
        const v = await read($, view)
        if (!(await read($, autoOpen))) return // the person turned it off
        if (v.phase === 'working') {
          await openPanel($)
          isOpen = true
        } else if (v.phase === 'blocked') {
          wantsOpen = true
        }
      })()
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId || e.turnId !== turnId) return next(e) // a subagent's turn
    timer?.cancel()
    timer = undefined
    blockedBy = ''
    await update($, band, () => false) // the strip is only for while Claude works
    if (isOpen) {
      await setPhase($, e.reason === 'answer' ? 'finished' : e.reason === 'aborted' ? 'stopped' : 'error')
    } else {
      await update($, view, () => idle) // a quick answer: never shown
    }
    return next(e)
  })

  // A permission dialog is about to be shown. (Not tool.check's "ask": in
  // auto mode most asks are approved by the classifier with no dialog, and
  // the panel wrongly said "needs your input" for every shell command.)
  on('classic.PermissionRequest', async ($, e, next) => {
    if (!turnId) return next(e)
    blockedBy = PERMISSION
    await setPhase($, 'blocked')
    const started = await $.clock.now()
    const answer = await next(e)
    const waited = (await $.clock.now()) - started
    // If the chain waited for the dialog, the person has answered: resume
    // now rather than when the command finishes.
    if (waited > 1500 && blockedBy === PERMISSION) await unblock($)
    return answer
  })

  // Each model request of the person's turn, passed through untouched; its
  // result says what Claude wrote before calling tools.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    if (e.agentId === undefined && e.turnId === turnId) void noteStep($, r.answer, r.toolUses.length > 0)
    return r
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion' && turnId) {
      blockedBy = e.tool_use_id
      await setPhase($, 'blocked')
    }
    const result = await next(e)
    if (blockedBy !== '' && (blockedBy === e.tool_use_id || blockedBy === PERMISSION)) {
      await unblock($)
    }
    if (!e.agentId && turnId) {
      // Fire and forget: the model gets its result without waiting on us.
      const now = await $.clock.now()
      void pushFeed($, toolItem(e as unknown as Call, result as Outcome, feedCounts, cwd, now))
    }
    const beginner = (await read($, mode)) === 'beginner'
    if (beginner && !e.agentId && turnId && !result.deny && !result.isError) {
      if (e.tool === 'Read') {
        readFiles.add(e.file_path)
        if (readFiles.size >= MANY_READS) void fireMoment($, momentFor('many-reads', readFiles.size))
      } else if (e.tool === 'Bash') {
        const n = lineCount(result.text ?? '')
        if (n >= BIG_OUTPUT_LINES) void fireMoment($, momentFor('big-output', n))
      } else if (e.tool === 'Edit' || e.tool === 'Write') {
        const n = (editCounts.get(e.file_path) ?? 0) + 1
        editCounts.set(e.file_path, n)
        if (n >= EDIT_LOOP) void fireMoment($, momentFor('edit-loop', n, baseName(e.file_path)))
      }
    }
    return result
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) isOpen = false
    return next(e)
  })

  // The strip above the prompt, for windows too narrow for the side panel.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !(await read($, band))) return next(e)
    const l = await read($, lesson)
    const m = await read($, moment)
    const f = await read($, feed)
    const live = (await read($, mode)) === 'live'
    const { Box, Text, Button } = $.ui.resolve(e)
    const lastFlag = [...f].reverse().find(it => it.flag)
    const teaser = live
      ? lastFlag
        ? `⚠ ${lastFlag.text}`
        : `Claude is working · ${f.length} step${f.length === 1 ? '' : 's'} so far`
      : m
        ? `Right now: ${m.line}`
        : l?.screen === 'card' && l.concept && l.card
          ? `${l.concept.title} ${l.card.index + 1}/${l.card.total}: ${l.card.title}`
          : 'a lesson is ready'
    return (
      <Box flexDirection="row" gap={2}>
        <Text dimColor wrap="truncate-end">
          📖 meanwhile · {teaser}
        </Text>
        <Button key="band-read" onPress={() => readFromBand($)}>
          Read
        </Button>
        <Button key="band-later" dimColor onPress={() => update($, band, () => false)}>
          Later
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const v = await read($, view)
    const l = await read($, lesson)
    const failed = await read($, lessonError)
    const d = await read($, deeper)
    const auto = await read($, autoOpen)
    const md = await read($, mode)
    const m = await read($, moment)
    const peek = await read($, peeking)
    const f = await read($, feed)
    const fill = await read($, contextFill)
    const act = (...args: string[]) => () => runLesson($, args)
    const close = () => $.ui.close({ id: PANE })
    // Seated in the short box above the prompt (a narrow window): status and
    // buttons first, then the text. (e.viewport.rows is the whole terminal's
    // height, not the box's, so it can't tell.)
    const compact = e.props.placement === 'inline'

    const header: Record<Phase, string> = {
      idle: 'Lesson time · no Claude run in progress',
      working: '● Claude is working',
      blocked: '⚠ Claude needs your input',
      finished: '✔ Claude finished',
      stopped: '■ Claude stopped (interrupted)',
      error: '✖ Claude stopped with an error',
    }

    // Theme keys, so the colors follow the person's light or dark theme.
    const headerColor: Record<Phase, string | undefined> = {
      idle: 'subtle',
      working: undefined, // the default text color
      blocked: 'warning',
      finished: 'success',
      stopped: 'permission',
      error: 'error',
    }

    // A list of concepts to start, one button each.
    const conceptButtons = (list: ConceptInfo[]) =>
      list.map(c => (
        <Box key={`c-${c.id}`} flexDirection="column">
          <Button key={`start-${c.id}`} onPress={act('start', c.id)}>
            {c.done ? '✓ ' : ''}
            {c.title}
            {c.in_progress ? ' (in progress)' : ''}
          </Button>
          {compact ? null : <Text dimColor>  {c.summary}</Text>}
        </Box>
      ))

    // The live feed: what is worth a second look first (newest first, one
    // per kind and file), then what Claude did, oldest first.
    const lines = foldReads(f)
    const shownLines = lines.slice(compact ? -6 : -25)
    const earlier = lines.length - shownLines.length
    const seen = new Set<string>()
    const flagged: FeedItem[] = []
    for (const it of [...f].reverse()) {
      if (!it.flag) continue
      const k = it.flag === 'loop' || it.flag === 'context' ? `${it.flag}:${it.file ?? ''}` : `${it.flag}:${it.at}:${it.text}`
      if (seen.has(k)) continue
      seen.add(k)
      flagged.push(it)
      if (flagged.length >= (compact ? 2 : 4)) break
    }
    const cut = compact ? { wrap: 'truncate-end' as const } : {}
    const liveFeed = (
      <Box flexDirection="column">
        {fill ? (
          <Text dimColor>
            Context: {Math.round(fill.percent)}% full ({kTokens(fill.tokens)} of {kTokens(fill.window)} tokens)
          </Text>
        ) : null}
        {flagged.length > 0 ? (
          <Box flexDirection="column">
            {compact ? null : <Text> </Text>}
            <Text bold color="warning">
              ⚠ Worth a look
            </Text>
            {flagged.map((it, i) => (
              <Box key={`flag-${i}`} flexDirection="column">
                <Text {...cut}>
                  {ICON[it.kind]} {it.text} <Text color="warning">· {it.flag ? FLAG_LABEL[it.flag] : ''}</Text>
                </Text>
                {it.detail && !compact ? <Text dimColor>   {it.detail}</Text> : null}
                {it.flag && !compact ? <Text dimColor>   {FLAG_NOTE[it.flag]}</Text> : null}
              </Box>
            ))}
          </Box>
        ) : null}
        {compact ? null : <Text> </Text>}
        <Text bold>{v.phase === 'working' || v.phase === 'blocked' ? 'What Claude did this turn' : 'What Claude did last turn'}</Text>
        {lines.length === 0 ? (
          <Text dimColor>
            {v.phase === 'working' ? 'Nothing yet: Claude is thinking…' : 'Nothing yet. This fills in while Claude works.'}
          </Text>
        ) : null}
        {earlier > 0 ? (
          <Text dimColor>
            ({earlier} earlier step{earlier === 1 ? '' : 's'})
          </Text>
        ) : null}
        {shownLines.map((ln, i) => (
          <Box key={`feed-${i}`} flexDirection="column">
            <Text {...cut} color={ln.flag === 'error' ? 'error' : undefined}>
              {ICON[ln.kind]} {ln.text}
              {ln.flag ? ' ⚠' : ''}
            </Text>
            {ln.detail && !compact ? <Text dimColor>   {ln.detail}</Text> : null}
          </Box>
        ))}
      </Box>
    )

    let body
    if (md === 'live') {
      body = liveFeed
    } else if (v.phase === 'blocked') {
      body = <Text>Switch to Claude. Your card will be here when you get back.</Text>
    } else if (failed !== '') {
      body = (
        <Box flexDirection="column">
          <Text bold>Couldn't load your lesson</Text>
          <Text dimColor>{failed}</Text>
          <Text dimColor>Is meanwhile installed? Try `meanwhile lesson current` in a terminal.</Text>
        </Box>
      )
    } else if (l === null) {
      body = <Text dimColor>Loading your lesson…</Text>
    } else if (l.screen === 'card' && l.concept && l.card && d.status !== 'idle') {
      const back = (
        <Button key="deeper-back" hotkey="b" onPress={() => closeDeeper($)}>
          ‹ Back to card
        </Button>
      )
      const followUpsLeft = d.maxFollowUps - Math.max(d.turns.length - 1, 0)
      // The conversation so far: the first answer, then each follow-up.
      const thread = d.turns.map((t, i) => (
        <Box key={`t-${i}`} flexDirection="column">
          {i > 0 ? <Text bold>You: {t.question}</Text> : null}
          {i > 0 ? <Text> </Text> : null}
          {plain(t.answer).map((p, j) => (
            <Box key={`t-${i}-${j}`} flexDirection="column">
              <Text>{p}</Text>
              <Text> </Text>
            </Box>
          ))}
          {t.tokens ? <Text dimColor>Used about {t.tokens} tokens of your Claude usage.</Text> : null}
          {t.tokens ? <Text> </Text> : null}
        </Box>
      ))
      if (d.status === 'loading') {
        body = <Text dimColor>Opening your explanation…</Text>
      } else if (d.status === 'consent') {
        body = (
          <Box flexDirection="column">
            <Text bold>Go deeper with Claude</Text>
            <Text> </Text>
            <Text>Claude explains this card in more depth, and you can ask follow-up questions.</Text>
            <Text> </Text>
            <Text color="warning">
              This uses your own Claude account. On a Pro or Max plan it counts toward your usage limits; with an
              API key it costs API credits.
            </Text>
            <Text dimColor>
              Each answer is one short request with only the card and your conversation about it: no tools, no access
              to your files. Answers are saved on this computer, so reopening one costs nothing.
            </Text>
            <Text> </Text>
            <Text>Which model should it use? (Remembered; you can change it later.)</Text>
            <Box flexDirection="row" gap={2}>
              <Button key="model-haiku" variant="primary" onPress={() => chooseDeeperModel($, 'haiku')}>
                Haiku · uses the least
              </Button>
              <Button key="model-sonnet" onPress={() => chooseDeeperModel($, 'sonnet')}>
                Sonnet · deeper answers
              </Button>
              <Button key="model-no" dimColor onPress={() => (d.turns.length > 0 ? update($, deeper, () => ({ ...d, status: 'done' })) : closeDeeper($))}>
                {d.turns.length > 0 ? 'Keep current' : 'Not now'}
              </Button>
            </Box>
          </Box>
        )
      } else {
        body = (
          <Box flexDirection="column">
            <Text color="claude">
              Going deeper · {l.card.title}
              {d.model ? ` · ${d.model}` : ''}
            </Text>
            <Text> </Text>
            {thread}
            {d.status === 'asking' ? (
              <Box flexDirection="column">
                {d.turns.length > 0 ? <Text bold>You: {d.pending}</Text> : null}
                <Text dimColor>Asking Claude ({d.model})…</Text>
                <Text> </Text>
                <Button key="deeper-stop" onPress={() => stopDeeper($)}>
                  Stop
                </Button>
              </Box>
            ) : null}
            {d.status === 'error' ? <Text color="error">{d.error}</Text> : null}
            {d.note !== '' ? <Text dimColor>{d.note}</Text> : null}
            {d.status === 'done' && followUpsLeft > 0 ? (
              <Box flexDirection="column">
                <Text dimColor>
                  Ask a follow-up ({followUpsLeft} left):
                </Text>
                <Box flexDirection="row" gap={2}>
                  {SUGGESTIONS.map((q, i) => (
                    <Button key={`suggest-${i}`} dimColor onPress={() => askDeeper($, q, false)}>
                      {q}
                    </Button>
                  ))}
                </Box>
                <Input
                  key="ask-own"
                  placeholder="Or type your own question and press Enter"
                  submitLabel="Ask"
                  onSubmit={(value: string) => askDeeper($, value, false)}
                />
              </Box>
            ) : null}
            {d.status === 'done' && followUpsLeft <= 0 ? (
              <Text dimColor>That's all the follow-ups for this explanation. "Ask again" starts a fresh one.</Text>
            ) : null}
            <Text> </Text>
            <Box flexDirection="row" gap={2}>
              {back}
              {d.status === 'error' ? (
                <Button key="deeper-retry" onPress={() => askDeeper($, d.pending || FIRST_QUESTION, d.turns.length === 0)}>
                  Try again
                </Button>
              ) : null}
              {d.status === 'done' ? (
                <Button key="deeper-again" dimColor onPress={() => askDeeper($, FIRST_QUESTION, true)}>
                  Ask again
                </Button>
              ) : null}
              {d.status !== 'asking' ? (
                <Button key="deeper-model" dimColor onPress={() => update($, deeper, () => ({ ...d, status: 'consent' }))}>
                  Change model
                </Button>
              ) : null}
            </Box>
          </Box>
        )
      }
    } else if (l.screen === 'card' && l.concept && l.card) {
      const last = l.card.index === l.card.total - 1
      const cardButtons = peek ? (
        <Box flexDirection="row" gap={2}>
          <Button key="moment-back" hotkey="b" onPress={act('current')}>
            ‹ Back to your lesson
          </Button>
          <Button key="moment-deeper" hotkey="d" onPress={() => openDeeper($)}>
            {l.card.has_deeper ? '📖 Your explanation' : 'Go deeper'}
          </Button>
        </Box>
      ) : (
        <Box flexDirection="row" gap={2}>
          <Button hotkey="b" dimColor={l.card.index === 0} onPress={act('back')}>
            ‹ Back
          </Button>
          <Button variant="primary" hotkey="n" onPress={act('next')}>
            {last ? 'Finish ✓' : 'Next ›'}
          </Button>
          <Button hotkey="k" dimColor onPress={act('known')}>
            I know this
          </Button>
          <Button hotkey="d" onPress={() => openDeeper($)}>
            {l.card.has_deeper ? '📖 Your explanation' : 'Go deeper'}
          </Button>
        </Box>
      )
      const text = plain(l.card.body).map((p, i) => (
        <Box key={`p-${i}`} flexDirection="column">
          <Text>{p}</Text>
          {compact ? null : <Text> </Text>}
        </Box>
      ))
      body = compact ? (
        <Box flexDirection="column">
          <Text wrap="truncate-end">
            <Text bold>{l.card.title}</Text>
            <Text dimColor>
              {' '}
              · {l.concept.title} {l.card.index + 1}/{l.card.total}
            </Text>
          </Text>
          {cardButtons}
          {text}
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text dimColor>
            {peek ? 'About what Claude is doing · ' : ''}
            {l.concept.title} · card {l.card.index + 1} of {l.card.total}
          </Text>
          {l.last_time && !peek ? <Text dimColor>Last time: {l.last_time}</Text> : null}
          {l.unmet && l.unmet.length > 0 && !peek ? (
            <Text dimColor>Builds on {l.unmet.map(u => u.title).join(', ')} (not done yet)</Text>
          ) : null}
          <Text> </Text>
          <Text bold>{l.card.title}</Text>
          <Text> </Text>
          {text}
          {cardButtons}
        </Box>
      )
    } else if (l.screen === 'complete' && l.concept) {
      // A celebration: what was finished, what it opened up, and the next
      // concept as the one obvious button.
      const picks = l.picks ?? []
      const [first, ...rest] = picks
      body = (
        <Box flexDirection="column">
          {l.known ? (
            <Text bold color="success">
              ✓ Marked "{l.concept.title}" as known
            </Text>
          ) : (
            <Text bold color="success">
              🎉 You finished "{l.concept.title}"!
            </Text>
          )}
          {l.unlocked && l.unlocked.length > 0 ? (
            <Text>🔓 Unlocked: {l.unlocked.map(u => u.title).join(', ')}</Text>
          ) : null}
          <Text> </Text>
          {first ? (
            <Box flexDirection="column">
              <Button key={`next-${first.id}`} variant="primary" hotkey="n" onPress={act('start', first.id)}>
                Start: {first.title} ›
              </Button>
              <Text dimColor>  {first.summary}</Text>
              {rest.length > 0 ? (
                <Box flexDirection="column">
                  <Text> </Text>
                  <Text dimColor>Or pick:</Text>
                  {conceptButtons(rest)}
                </Box>
              ) : null}
            </Box>
          ) : (
            <Box flexDirection="column">
              <Text bold>🏆 You've covered everything so far</Text>
              <Text dimColor>Re-read any concept:</Text>
              {conceptButtons(l.all ?? [])}
            </Box>
          )}
        </Box>
      )
    } else {
      const picks = l.picks ?? []
      body = (
        <Box flexDirection="column">
          <Text bold>{picks.length > 0 ? 'Ready for you' : "You've covered everything that's ready"}</Text>
          {picks.length === 0 ? <Text dimColor>Re-read any concept:</Text> : null}
          <Text> </Text>
          {conceptButtons(picks.length > 0 ? picks : (l.all ?? []))}
        </Box>
      )
    }

    const nav = (
      <Box flexDirection="row" gap={2}>
        {md === 'beginner' && l?.screen !== 'picker' ? (
          <Button hotkey="p" dimColor onPress={act('pick')}>
            Pick another
          </Button>
        ) : null}
        <Button key="auto-open" dimColor onPress={() => setAutoOpen($, !auto)}>
          {auto ? "Don't open by itself" : 'Open by itself'}
        </Button>
        <Button key="mode" dimColor onPress={() => setMode($, md === 'live' ? 'beginner' : 'live')}>
          {md === 'live' ? 'Show lessons' : 'Show live feed'}
        </Button>
        <Button role="dismiss" hotkey="x" onPress={close}>
          ✕ Close
        </Button>
      </Box>
    )
    const status = (
      <Text bold={v.phase !== 'working'} color={headerColor[v.phase]}>
        {header[v.phase]}
      </Text>
    )
    // "Right now:" what Claude just did, with the card that explains it. No
    // Read button while that card is already on screen.
    const showingIt = peek && l?.card?.id === m?.cardId
    const readButton =
      m && !showingIt ? (
        <Button key="moment-read" variant="primary" hotkey="r" onPress={() => readMoment($)}>
          Read why ›
        </Button>
      ) : null
    const rightNow = m ? (
      compact ? (
        <Box flexDirection="row" gap={2}>
          <Text wrap="truncate-end">
            <Text bold color="claude">Right now: </Text>
            {m.line}
          </Text>
          {readButton}
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text>
            <Text bold color="claude">Right now: </Text>
            {m.line}
          </Text>
          <Text dimColor>{m.tip}</Text>
          {readButton}
          <Text> </Text>
        </Box>
      )
    ) : null

    if (compact) {
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={2}>
            {status}
            {nav}
          </Box>
          {rightNow}
          {body}
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {status}
        {l?.notice ? <Text dimColor>{l.notice}</Text> : null}
        <Text> </Text>
        {rightNow}
        {body}
        <Text> </Text>
        {nav}
      </Box>
    )
  })
}
