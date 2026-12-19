// What the panel shows. "blocked" means Claude is waiting on the person
// (a permission dialog or a question).
export type Phase = 'idle' | 'working' | 'blocked' | 'finished' | 'stopped' | 'error'

export type PanelView = {
  phase: Phase
  startedAt: number // ms since the epoch; 0 when idle
  endedAt: number // ms since the epoch; 0 while running
}

// The JSON `meanwhile lesson …` prints (internal/activities/learn/lesson.go).
export type ConceptInfo = {
  id: string
  title: string
  summary: string
  cards: number
  in_progress?: boolean
  done?: boolean
}

export type CardInfo = {
  index: number // 0-based
  total: number
  id: string
  title: string
  body: string // Markdown
  recap?: string
  has_deeper?: boolean // a saved "Go deeper" explanation exists
}

export type Lesson = {
  screen: 'card' | 'picker' | 'complete'
  concept?: ConceptInfo
  card?: CardInfo
  last_time?: string
  unmet?: ConceptInfo[]
  known?: boolean
  unlocked?: ConceptInfo[]
  picks?: ConceptInfo[]
  all?: ConceptInfo[]
  notice?: string
  read_today?: boolean // set by `lesson peek` / `lesson read`
}

// A "moment": something Claude just did that a card explains, shown as a
// "Right now:" line at the top of the panel with a Read button.
export type Moment = {
  id: 'many-reads' | 'big-output' | 'edit-loop'
  line: string // what Claude just did
  tip: string // why it matters and what to do about it
  conceptId: string
  cardId: string
}

// live (default): the panel shows the live feed of what Claude is doing.
// beginner: it shows general lessons, with a "Right now:" line on moments.
export type Mode = 'live' | 'beginner'

// Why a feed item is worth a second look.
export type FlagKind = 'guess' | 'error' | 'outside' | 'loop' | 'flood' | 'context'

// One thing that entered Claude's context this turn, in plain words.
export type FeedItem = {
  kind: 'say' | 'read' | 'search' | 'run' | 'edit' | 'web' | 'agent' | 'plan' | 'tool' | 'context'
  text: string
  detail?: string // e.g. an error's key line
  file?: string // for reads and edits, relative to the project
  flag?: FlagKind
  at: number // ms since the epoch
}

export type ContextFill = { percent: number; tokens: number; window: number }

// "Go deeper": a conversation about one card, through the person's own
// Claude session, saved in the Go app's database (shared with the
// terminal app).
export type DeepTurn = {
  question: string
  answer: string
  status?: string
  model?: string
  tokens?: number // only for answers from this session
}

export type DeeperView = {
  status: 'idle' | 'loading' | 'consent' | 'asking' | 'done' | 'error'
  conceptId: string
  cardId: string
  model: string
  rootId: number // the saved thread; 0 before the first answer is saved
  turns: DeepTurn[]
  maxFollowUps: number
  pending: string // the question being asked
  error: string
  note: string // e.g. "couldn't save"
}

declare module 'claude-code' {
  interface PluginState {
    'meanwhile-panel': {
      view: PanelView
      lesson: Lesson | null // null until loaded
      lessonError: string // "" when the last call worked
      deeper: DeeperView
      band: boolean // the side panel couldn't be placed: show the strip above the prompt
      autoOpen: boolean // open by itself at all (mirrors $.store 'autoOpen')
      mode: Mode // mirrors $.store 'mode'
      feed: FeedItem[] // this turn's feed, oldest first
      contextFill: ContextFill | null // null before the first reading
      moment: Moment | null // the latest moment this turn
      peeking: boolean // the lesson on screen is a moment card, not the person's place
    }
  }
}
