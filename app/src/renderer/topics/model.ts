// Pure presentation helpers for the Topics column (D29 B): turn words and glyphs, history glyphs and
// filters, ages and day labels, grouping by area. No IO; tests import it directly.
import type { TopicDetail, TopicEvent, TopicEventKind, TopicSummary, TopicTurn } from '../../shared-helm'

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

export function openQuestions(detail: TopicDetail, forWho: 'jakub' | 'others') {
	return detail.questions.filter(question => question.state === 'open' && question.for === forWho)
}
