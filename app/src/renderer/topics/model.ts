// Pure presentation helpers for the Topics column (D29 B): turn words and glyphs, history glyphs and
// filters, ages and day labels, grouping by area. No IO; tests import it directly.
import type {
	TopicDetail,
	TopicEvent,
	TopicEventKind,
	TopicLink,
	TopicStatus,
	TopicSummary,
	TopicTurn,
} from '../../shared-helm'

export const TURN_WORD: Record<TopicTurn, string> = {
	jakub: 'You',
	agent: 'Agent',
	others: 'Others',
	idle: 'Quiet',
}

/** Jakub's move in the warning tone (like a new Signals thread), the rest quiet. */
export const TURN_GLYPH: Record<TopicTurn, string> = {
	jakub: '●',
	agent: '›',
	others: '○',
	idle: '·',
}

export const EVENT_GLYPH: Record<TopicEventKind, string> = {
	created: '+',
	note: '·',
	state: '·',
	next: '→',
	question: '?',
	answer: '↳',
	decision: '✓',
	link: '·',
	meeting: '◷',
	agent: '›',
	worktree: '⎇',
	pr: '◇',
	task: '□',
}

export const EVENT_WORD: Record<TopicEventKind, string> = {
	created: 'Created',
	note: 'Note',
	state: 'State',
	next: 'Next step',
	question: 'Question',
	answer: 'Answer',
	decision: 'Decision',
	link: 'Link',
	meeting: 'Meeting',
	agent: 'Agent',
	worktree: 'Worktree',
	pr: 'Pull request',
	task: 'Task',
}

export const HISTORY_FILTERS: readonly { label: string; kinds: readonly TopicEventKind[] | null }[] = [
	{ label: 'All', kinds: null },
	{ label: 'Decisions', kinds: ['decision'] },
	{ label: 'Questions', kinds: ['question', 'answer'] },
	{ label: 'Meetings', kinds: ['meeting'] },
	{ label: 'Agents', kinds: ['agent', 'worktree', 'pr'] },
	{ label: 'Tasks', kinds: ['task'] },
]

export function filterEvents(events: readonly TopicEvent[], filter: number): readonly TopicEvent[] {
	const kinds = HISTORY_FILTERS[filter]?.kinds ?? null
	return kinds === null ? events : events.filter(event => kinds.includes(event.kind))
}

/** "just now", "12m", "3h", "4d". */
export function age(iso: string, now: number): string {
	const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
	if (!Number.isFinite(minutes)) return ''
	if (minutes < 2) return 'just now'
	if (minutes < 60) return `${minutes}m`
	const hours = Math.round(minutes / 60)
	if (hours < 24) return `${hours}h`
	return `${Math.round(hours / 24)}d`
}

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })

export function dayLabel(iso: string, now: number): string {
	const day = DAY.format(Date.parse(iso))
	if (day === DAY.format(now)) return 'Today'
	if (day === DAY.format(now - 86_400_000)) return 'Yesterday'
	return day
}

export function timeLabel(iso: string): string {
	return TIME.format(Date.parse(iso))
}

/** History by day, newest first (the daemon already sends it newest first). */
export function eventsByDay(
	events: readonly TopicEvent[],
	now: number,
): readonly { day: string; events: readonly TopicEvent[] }[] {
	const groups: { day: string; events: TopicEvent[] }[] = []
	for (const event of [...events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id)) {
		const day = dayLabel(event.at, now)
		const last = groups.at(-1)
		if (last?.day === day) last.events.push(event)
		else groups.push({ day, events: [event] })
	}
	return groups
}

/** Topics grouped by area in first-seen order (the daemon sorts by turn, then update); '' = Other, last. */
export function topicsByArea(topics: readonly TopicSummary[]): readonly { area: string; topics: TopicSummary[] }[] {
	const groups = new Map<string, TopicSummary[]>()
	for (const topic of topics) {
		const area = topic.area || ''
		groups.set(area, [...(groups.get(area) ?? []), topic])
	}
	return [...groups]
		.sort(([a], [b]) => (a === '' ? 1 : 0) - (b === '' ? 1 : 0))
		.map(([area, list]) => ({ area: area || 'Other', topics: list }))
}

/** The dim counts of a tile: questions for Jakub, worktrees, pull requests, tasks. */
export function tileCounts(topic: TopicSummary): {
	questions: number
	worktrees: number
	prs: number
	tasks: number
} {
	return {
		questions: topic.counts.questionsForJakub + topic.live.asks,
		worktrees: topic.live.worktrees.length,
		prs: topic.live.pullRequests.filter(pr => pr.state !== 'merged' && pr.state !== 'closed').length,
		tasks: topic.live.tasks.length,
	}
}

/**
 * What a tile (and a fold of tiles) says about its counts: only what waits on Jakub, the open questions and
 * asks for him, in words (§9 ruling 140): "1 question for you", "3 questions for you"; '' when none. Live
 * work (worktrees, agents, PRs, tasks) stays on the topic page; a working agent shows in the tile's turn word.
 */
export function questionsForYou(questions: number): string {
	if (questions <= 0) return ''
	return `${questions} ${questions === 1 ? 'question' : 'questions'} for you`
}

/**
 * Who decided and when, in one dim line: "Jakub · Today · via dispecer" when an agent recorded Jakub's
 * decision, "dispecer · Today" when the writer decided, then where (`source`) when said.
 */
export function decisionMeta(decision: { by: string; decidedBy?: string; source: string }, day: string): string {
	const decidedBy = decision.decidedBy ?? ''
	return [decidedBy || decision.by, day, decidedBy && decision.by ? `via ${decision.by}` : '', decision.source]
		.filter(Boolean)
		.join(' · ')
}

export function openQuestions(detail: TopicDetail, forWho: 'jakub' | 'others') {
	return detail.questions.filter(question => question.state === 'open' && question.for === forWho)
}

/**
 * One reference on the topic page: a question's `--link`, or a topic link that is material rather
 * than live work (`url`, `meeting`, `doc`). `url` is the web address it opens (null for a vault path
 * or a meeting title, shown as text); `detail` is the dim words after the label.
 */
export interface TopicReferenceItem {
	key: string
	glyph: string
	label: string
	detail: string
	url: string | null
}

const WEB_URL = /^https?:\/\//i
const URL_TEXT_MAX = 80

/** A web address in words: host and path (the query only when there is no path), bounded. */
export function urlText(url: string): string {
	let text = url
	try {
		const parsed = new URL(url)
		const path = parsed.pathname === '/' ? '' : parsed.pathname
		text = `${parsed.host}${path || parsed.search}`
	} catch {
		/* Shown as written. */
	}
	return text.length > URL_TEXT_MAX ? `${text.slice(0, URL_TEXT_MAX - 1)}…` : text
}

function hostOf(url: string): string {
	try {
		return new URL(url).host
	} catch {
		return ''
	}
}

/** A question's references (desktop and Remote alike): the label, or the address when it has none. */
export function questionReferenceItems(
	links: readonly { url: string; label: string }[] | undefined,
): TopicReferenceItem[] {
	return (links ?? []).map((link, index) => ({
		key: `${index}:${link.url}`,
		glyph: '↗',
		label: link.label || urlText(link.url),
		detail: link.label ? hostOf(link.url) : '',
		url: link.url,
	}))
}

/** The topic's references, in the order linked: web links, meetings, vault documents. Live work is not one. */
export function topicReferenceItems(links: readonly TopicLink[]): TopicReferenceItem[] {
	const items: TopicReferenceItem[] = []
	for (const kind of ['url', 'meeting', 'doc'] as const)
		for (const link of links) {
			if (link.kind !== kind) continue
			const web = kind !== 'doc' && WEB_URL.test(link.ref)
			items.push({
				key: `${link.id}`,
				glyph: kind === 'meeting' ? '◷' : kind === 'doc' ? '≡' : '↗',
				label: link.label || (web ? urlText(link.ref) : link.ref),
				detail: web
					? link.label
						? hostOf(link.ref)
						: ''
					: link.label
						? link.ref
						: kind === 'doc'
							? 'Document'
							: 'Meeting',
				url: web ? link.ref : null,
			})
		}
	return items
}

/** A topic's status in the UI's words (`TOPIC_STATUS_WORD` in src/topics/contract.ts). */
export const STATUS_WORD: Record<TopicStatus, string> = { active: 'Active', paused: 'Paused', done: 'Closed' }

export interface TopicStatusAction {
	to: TopicStatus
	label: string
	/** What the button says while the change is on its way. */
	busy: string
}

/**
 * What Jakub can do with a topic's status, the first action first: an open topic closes or pauses,
 * a paused one resumes or closes, a closed one reopens. The same as `helm topic set --status`.
 */
export function topicStatusActions(status: TopicStatus): readonly TopicStatusAction[] {
	const close: TopicStatusAction = { to: 'done', label: 'Close topic', busy: 'Closing…' }
	if (status === 'active') return [close, { to: 'paused', label: 'Pause', busy: 'Pausing…' }]
	if (status === 'paused') return [{ to: 'active', label: 'Resume', busy: 'Resuming…' }, close]
	return [{ to: 'active', label: 'Reopen', busy: 'Reopening…' }]
}

/** The hour a snooze by day ends (local time), as `helm topic snooze`: the start of the working day. */
export const SNOOZE_HOUR = 8

/** A day `days` from `now` at SNOOZE_HOUR local time, as ISO. */
export function snoozeAfter(days: number, now: number): string {
	const date = new Date(now)
	date.setDate(date.getDate() + days)
	date.setHours(SNOOZE_HOUR, 0, 0, 0)
	return date.toISOString()
}

/** A picked date (`<input type="date">`, YYYY-MM-DD) at SNOOZE_HOUR local time; null when not a later day. */
export function snoozeOnDate(value: string, now: number): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	if (!match) return null
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), SNOOZE_HOUR)
	if (date.getMonth() !== Number(match[2]) - 1 || date.getTime() <= now) return null
	return date.toISOString()
}

/** The earliest day a date picker offers (tomorrow), as YYYY-MM-DD. */
export function snoozeMinDate(now: number): string {
	const date = new Date(now)
	date.setDate(date.getDate() + 1)
	const pad = (value: number) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** What the snooze menu offers, the soonest first. */
export const SNOOZE_PRESETS = [
	{ label: 'Tomorrow', days: 1 },
	{ label: 'In 3 days', days: 3 },
	{ label: 'In a week', days: 7 },
] as const

const snoozeDayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })

/** "Fri 12 Dec". */
export const snoozeDay = (iso: string): string => snoozeDayFormat.format(new Date(iso))

/** A paused topic in words: "Snoozed until Fri 12 Dec", else "Paused". */
export const pausedWord = (topic: { snoozedUntil?: string | null }): string =>
	topic.snoozedUntil ? `Snoozed until ${snoozeDay(topic.snoozedUntil)}` : 'Paused'

/** Active topics in the daemon's order; paused ones (snoozed too) and closed ones folded apart. */
export function splitPaused<T extends { status: TopicStatus; updatedAt: string; slug: string }>(
	topics: readonly T[],
): { open: T[]; paused: T[]; closed: T[] } {
	const { open, closed } = splitClosed(topics)
	return {
		open: open.filter(topic => topic.status !== 'paused'),
		paused: open.filter(topic => topic.status === 'paused'),
		closed,
	}
}

/** "1 paused", "4 paused". */
export const pausedLabel = (count: number): string => `${count} paused`

/** Open (active and paused) topics in the daemon's order, and closed ones most recently closed first. */
export function splitClosed<T extends { status: TopicStatus; updatedAt: string; slug: string }>(
	topics: readonly T[],
): { open: T[]; closed: T[] } {
	const open: T[] = []
	const closed: T[] = []
	for (const topic of topics) (topic.status === 'done' ? closed : open).push(topic)
	closed.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.slug.localeCompare(b.slug))
	return { open, closed }
}

/** "1 closed", "4 closed". */
export const closedLabel = (count: number): string => `${count} closed`

const WAITING_TEXT = /^Waiting(?: on (.+?))?(?:: (\d+) (?:question|questions))?$/

/**
 * Who a topic waiting on others waits on and how many of its questions are open for them, from the
 * daemon's turn words (`Waiting on review: 1 question`, `Waiting: 2 questions`, `Waiting on others`):
 * `who` is '' when the words name nobody.
 */
export function waitingOn(turnText: string): { who: string; questions: number } {
	const match = WAITING_TEXT.exec(turnText.trim())
	if (!match) return { who: '', questions: 0 }
	const who = match[1] ?? ''
	return { who: who === 'others' ? '' : who, questions: Number(match[2] ?? 0) }
}

/** A waiting topic's dim line (D43): `Waiting on review`, `Waiting on others · 2 questions`. */
export function waitingWords(turnText: string): string {
	const { who, questions } = waitingOn(turnText)
	const base = who ? `Waiting on ${who}` : 'Waiting on others'
	return questions > 0 ? `${base} · ${questions} ${questions === 1 ? 'question' : 'questions'}` : base
}

/**
 * Active topics whose move is someone else's (turn `others`: a question `--for others`, `waitingOn`, Okena's
 * On hold, or set by hand) apart from the rest, each in the daemon's order (D43): Jakub can do nothing about
 * them. The turn is live, so an answer, a closed question or a new question for Jakub moves a topic back.
 */
export function splitWaiting<T extends { status: TopicStatus }>(
	topics: readonly T[],
	turnOf: (topic: T) => TopicTurn,
): { active: T[]; waiting: T[] } {
	const active: T[] = []
	const waiting: T[] = []
	for (const topic of topics) (topic.status === 'active' && turnOf(topic) === 'others' ? waiting : active).push(topic)
	return { active, waiting }
}

/** "1 waiting on others", "3 waiting on others". */
export const waitingLabel = (count: number): string => `${count} waiting on others`

/** Who a group of waiting topics waits on, first named first, at most `max`: "review, JVS +2"; '' when none named. */
export function waitingWho(turnTexts: readonly string[], max = 3): string {
	const names = [...new Set(turnTexts.map(text => waitingOn(text).who).filter(Boolean))]
	if (names.length === 0) return ''
	const shown = names.slice(0, max).join(', ')
	return names.length > max ? `${shown} +${names.length - max}` : shown
}
