// The live feed: what entered Claude's context this turn, in plain words,
// with a flag on the things worth a second look. Pure functions, no `$`:
// register.tsx feeds them events, and the tests feed them by hand.
import type { FeedItem, FlagKind } from '../types'

export const BIG_OUTPUT_LINES = 300 // one command's output the model reads
export const EDIT_LOOP = 3 // edits to the same file in one turn
export const FEED_CAP = 120 // items kept per turn

// Words that mark a guess in Claude's own text. A guess is where a wrong fact
// usually enters: once it's in context, Claude builds on it as if true.
const GUESS = /\b(probably|likely|presumably|I assume|assuming|I guess|I think|I believe|my guess|seems to|appears to|might be)\b/i

export const FLAG_NOTE: Record<FlagKind, string> = {
  guess: "Claude is guessing here. If it's wrong, press Esc and tell it what's true, before it builds on it.",
  error: "This error is now part of what Claude knows. If it's unrelated or expected, say so, or Claude may chase it.",
  outside: 'Web content can be outdated or wrong, and Claude will treat it as fact.',
  loop: "Several passes at one file can mean the fix isn't landing, and every failed try stays in context. If it's going in circles, stop it and restate the goal.",
  flood: 'All of this output stays in context and is read again on every later step. Next time ask for quieter output: a -q flag, only the failures, or | tail -50.',
  context: 'Older details get less attention as the window fills. For a new task, start a fresh chat (/clear).',
}

export function lineCount(text: string): number {
  const t = text.trimEnd()
  return t === '' ? 0 : t.split('\n').length
}

export function short(s: string, max = 90): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length <= max ? one : one.slice(0, max - 1) + '…'
}

// rel shows a path relative to the project when it's inside it.
export function rel(path: string, cwd: string): string {
  if (cwd && path.startsWith(cwd.endsWith('/') ? cwd : cwd + '/')) return path.slice(cwd.replace(/\/$/, '').length + 1)
  return path
}

// keyLine picks the line of an error output a person should see first.
export function keyLine(text: string): string {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l !== '' && !/^Exit code \d+$/.test(l))
  // The cause (an error message) beats a summary line ("FAIL src/x.test.ts").
  const cause = lines.find(l => /(\w*(Error|Exception)\b:?|\berror\b|\bpanic\b|not found|denied|cannot|undefined:)/i.test(l))
  const summary = lines.find(l => /\bfail(ed|ure|s)?\b/i.test(l))
  return short(cause ?? summary ?? lines[lines.length - 1] ?? '', 120)
}

// sayItem turns the text Claude writes between tool calls into a feed item,
// flagged when it contains a guess (that sentence is the one shown).
export function sayItem(answer: string, at: number): FeedItem | undefined {
  const text = answer.trim()
  if (text === '') return undefined
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter(s => s.trim() !== '')
  const guess = sentences.find(s => GUESS.test(s))
  if (guess) return { kind: 'say', text: `“${short(guess, 160)}”`, flag: 'guess', at }
  return { kind: 'say', text: `“${short(sentences[0] ?? text, 160)}”`, at }
}

// What tool.call hands the feed: the call (arguments as top-level fields)
// and what next(e) resolved to.
export type Call = { tool: string } & Record<string, unknown>
export type Outcome = { text?: string; isError?: boolean; deny?: string; result?: unknown }

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// Running counts for one turn.
export type TurnCounts = { edits: Map<string, number> }

export function newCounts(): TurnCounts {
  return { edits: new Map() }
}

// toolItem describes one finished tool call, or returns undefined for calls
// the feed leaves out (the panel already shows questions and permissions).
export function toolItem(call: Call, out: Outcome, counts: TurnCounts, cwd: string, at: number): FeedItem | undefined {
  if (out.deny) return { kind: 'tool', text: `${call.tool} was refused`, detail: short(out.deny, 120), at }
  const text = out.text ?? ''
  const resultRecord = (out.result ?? {}) as { exitMeaning?: string }
  // A failed call: its key line is what entered Claude's context. (grep
  // finding nothing exits 1 but isn't an error.)
  const failed = out.isError === true && !resultRecord.exitMeaning
  const errorFlag = (item: FeedItem): FeedItem => (failed ? { ...item, flag: 'error', detail: keyLine(text) } : item)

  switch (call.tool) {
    case 'Read': {
      const path = rel(str(call.file_path), cwd)
      const offset = typeof call.offset === 'number' ? call.offset : 0
      const limit = typeof call.limit === 'number' ? call.limit : 0
      const range = limit > 0 ? ` (lines ${offset || 1}–${(offset || 1) + limit - 1})` : ''
      return errorFlag({ kind: 'read', text: `Read ${path}${range}`, file: path, at })
    }
    case 'Grep': {
      const where = str(call.path) ? ` in ${rel(str(call.path), cwd)}` : ''
      const n = lineCount(text)
      return errorFlag({ kind: 'search', text: `Searched for “${short(str(call.pattern), 40)}”${where}: ${n === 0 ? 'nothing' : `${n} line${n === 1 ? '' : 's'}`}`, at })
    }
    case 'Glob':
      return errorFlag({ kind: 'search', text: `Listed files matching ${short(str(call.pattern), 50)}`, at })
    case 'Bash': {
      const what = str(call.description) || short(str(call.command), 60)
      const n = lineCount(text)
      let item: FeedItem = errorFlag({ kind: 'run', text: `Ran: ${what}${failed ? ' (failed)' : ''}`, at })
      if (!failed && n >= BIG_OUTPUT_LINES) item = { ...item, text: `${item.text}: ${n} lines of output`, flag: 'flood' }
      return item
    }
    case 'Edit':
    case 'Write': {
      const path = rel(str(call.file_path), cwd)
      if (failed) return errorFlag({ kind: 'edit', text: `Tried to change ${path}`, file: path, at })
      const n = (counts.edits.get(path) ?? 0) + 1
      counts.edits.set(path, n)
      let text2: string
      if (call.tool === 'Write') {
        text2 = `Wrote ${path} (${lineCount(str(call.content))} lines)`
      } else {
        const removed = lineCount(str(call.old_string))
        const added = lineCount(str(call.new_string))
        text2 = `Edited ${path} (+${added} −${removed})`
      }
      if (n > 1) text2 += `: change ${n} to this file this turn`
      return { kind: 'edit', text: text2, file: path, flag: n >= EDIT_LOOP ? 'loop' : undefined, at }
    }
    case 'WebFetch':
      return errorFlag({ kind: 'web', text: `Read a web page: ${short(str(call.url).replace(/^https?:\/\//, ''), 70)}`, flag: 'outside', at })
    case 'WebSearch':
      return errorFlag({ kind: 'web', text: `Searched the web for “${short(str(call.query), 50)}”`, flag: 'outside', at })
    case 'Agent':
    case 'Task':
      return errorFlag({
        kind: 'agent',
        text: `Sent a helper agent: ${short(str(call.description) || str(call.prompt), 70)}`,
        detail: 'Its work stays in its own context; only its report comes back to Claude.',
        at,
      })
    case 'TodoWrite':
      return { kind: 'plan', text: 'Updated its to-do list', at }
    case 'AskUserQuestion':
      return undefined
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(call.tool)
      const name = mcp ? `${mcp[2]} (${mcp[1]})` : call.tool
      return errorFlag({ kind: 'tool', text: `Used ${name}`, at })
    }
  }
}

// contextBand: the context window crossing 50, 75 or 90 percent is news.
export function contextBand(percent: number): number {
  return percent >= 90 ? 90 : percent >= 75 ? 75 : percent >= 50 ? 50 : 0
}

export function contextItem(percent: number, at: number): FeedItem {
  return { kind: 'context', text: `Context is ${Math.round(percent)}% full`, flag: 'context', at }
}

// Lines the panel draws: runs of plain reads fold into one line.
export type FeedLine = { kind: FeedItem['kind']; text: string; detail?: string; flag?: FlagKind }

export function foldReads(items: readonly FeedItem[]): FeedLine[] {
  const out: FeedLine[] = []
  let run: FeedItem[] = []
  const flush = () => {
    if (run.length === 1) out.push(run[0]!)
    else if (run.length > 1) {
      const names = run.map(r => (r.file ?? '').split('/').pop() || r.file || '')
      const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '')
      out.push({ kind: 'read', text: `Read ${run.length} files: ${shown}` })
    }
    run = []
  }
  for (const it of items) {
    if (it.kind === 'read' && !it.flag) {
      run.push(it)
      continue
    }
    flush()
    out.push(it)
  }
  flush()
  return out
}

export const ICON: Record<FeedItem['kind'], string> = {
  say: '💬',
  read: '📄',
  search: '🔎',
  run: '▶',
  edit: '✎',
  web: '🌐',
  agent: '🤖',
  plan: '☑',
  tool: '🔧',
  context: '📦',
}

export const FLAG_LABEL: Record<FlagKind, string> = {
  guess: 'guess',
  error: 'error in context',
  outside: 'outside source',
  loop: 'going in circles?',
  flood: 'lots of output',
  context: 'filling up',
}
