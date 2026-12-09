// D29 proposal only: the parts every variant composes (questions, decisions, live work, timeline, the Braille
// count band). Never imported by production.
import { Fragment, type ReactNode } from 'react'
import {
	EVENT_GLYPH,
	EVENT_WORD,
	LINK_GLYPH,
	type Topic,
	type TopicDecision,
	type TopicEvent,
	type TopicLink,
	type TopicQuestion,
	type TopicTurn,
	age,
	dayLabel,
	eventsByDay,
	timeLabel,
} from './topics-model'

const CLOCKWISE = [0, 1, 3, 5, 4, 2]

/** The Signals band mark (SignalsList.tsx): one lit dot per entry, clockwise, six and more fill the cell. */
export function BrailleCount({ count, tone }: { count: number; tone?: 'new' }) {
	const lit = new Set(CLOCKWISE.slice(0, Math.min(count, 6)))
	return (
		<span className="signals-braille signals-braille-mark" data-tone={tone} aria-hidden="true">
			<span className="signals-braille-cell">
				{[0, 1, 2, 3, 4, 5].map(dot => (
					<span key={dot} className="signals-braille-dot" data-lit={lit.has(dot) ? 'true' : undefined} />
				))}
			</span>
		</span>
	)
}

/** A sticky Signals band (§3.25) over its rows. */
export function Band({ label, count, tone }: { label: string; count: number; tone?: 'new' }) {
	return (
		<div className="signals-band">
			<BrailleCount count={count} tone={tone} />
			<span className="signals-band-label">{label}</span>
			<span className="signals-band-count">{count}</span>
		</div>
	)
}

/** The turn as a glyph: Jakub's move in the warning tone (like a new Signals thread), the rest quiet. */
export function TurnGlyph({ turn }: { turn: TopicTurn }) {
	const glyph = turn === 'jakub' ? '●' : turn === 'agent' ? '›' : turn === 'others' ? '○' : '·'
	return (
		<span className="topics-turn-glyph" data-turn={turn} aria-hidden="true">
			{glyph}
		</span>
	)
}

/** Section heading inside a detail: label and a dim count. */
export function Heading({ children, count, action }: { children: ReactNode; count?: number; action?: ReactNode }) {
	return (
		<h3 className="topics-heading">
			<span>{children}</span>
			{count === undefined ? null : <span className="topics-heading-count">{count}</span>}
			{action === undefined ? null : <span className="topics-heading-action">{action}</span>}
		</h3>
	)
}

export function QuestionList({
	questions,
	numbered,
	answerable,
}: {
	questions: readonly TopicQuestion[]
	numbered?: boolean
	/** Jakub's questions get a quiet Answer action (it would go to the asking agent like a Signals reply). */
	answerable?: boolean
}) {
	if (questions.length === 0) return <p className="topics-empty">None.</p>
	return (
		<ol className="topics-questions" data-numbered={numbered ? 'true' : undefined}>
			{questions.map((question, index) => (
				<li key={question.id} className="topics-question" data-answers={question.answers}>
					<span className="topics-question-mark" aria-hidden="true">
						{numbered ? index + 1 : '?'}
					</span>
					<span className="topics-question-text">{question.text}</span>
					<span className="topics-question-meta">
						{question.from} · {age(question.askedAt)}
						{answerable ? (
							<>
								{' · '}
								<button type="button" className="topics-inline-btn">
									Answer
								</button>
							</>
						) : null}
					</span>
				</li>
			))}
		</ol>
	)
}

export function DecisionList({ decisions, limit }: { decisions: readonly TopicDecision[]; limit?: number }) {
	const shown = limit === undefined ? decisions : decisions.slice(0, limit)
	if (shown.length === 0) return <p className="topics-empty">None yet.</p>
	return (
		<ul className="topics-decisions">
			{shown.map(decision => (
				<li key={decision.id} className="topics-decision">
					<span className="topics-decision-mark" aria-hidden="true">
						✓
					</span>
					<span className="topics-decision-text">{decision.text}</span>
					<span className="topics-decision-meta">
						{dayLabel(decision.at)} · {decision.by}
					</span>
				</li>
			))}
		</ul>
	)
}

function linkState(link: TopicLink): ReactNode {
	if (link.state === undefined) return null
	return (
		<span className="topics-link-state" data-attention={link.needsJakub ? 'true' : undefined}>
			{link.working ? '● ' : ''}
			{link.state}
		</span>
	)
}

/** Worktrees, PRs, tasks, meetings, documents: one quiet line each, the second line dim. */
export function LiveList({ links, kinds }: { links: readonly TopicLink[]; kinds?: readonly TopicLink['kind'][] }) {
	const shown = kinds === undefined ? links : links.filter(link => kinds.includes(link.kind))
	if (shown.length === 0) return <p className="topics-empty">Nothing live.</p>
	return (
		<ul className="topics-links">
			{shown.map(link => (
				<li key={`${link.kind}-${link.label}`} className="topics-link" data-kind={link.kind}>
					<span className="topics-link-glyph" aria-hidden="true">
						{LINK_GLYPH[link.kind]}
					</span>
					<span className="topics-link-label">{link.label}</span>
					{linkState(link)}
					<span className="topics-link-detail">{link.detail}</span>
				</li>
			))}
		</ul>
	)
}

function EventRow({ event }: { event: TopicEvent }) {
	return (
		<li className="topics-event" data-kind={event.kind}>
			<span className="topics-event-time">{timeLabel(event.at)}</span>
			<span className="topics-event-glyph" title={EVENT_WORD[event.kind]} aria-hidden="true">
				{EVENT_GLYPH[event.kind]}
			</span>
			<span className="topics-event-text">{event.text}</span>
			<span className="topics-event-source">{event.source}</span>
		</li>
	)
}

/** The timeline by day, newest first. */
export function Timeline({ events, limit }: { events: readonly TopicEvent[]; limit?: number }) {
	const shown =
		limit === undefined ? events : [...events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit)
	return (
		<div className="topics-timeline">
			{eventsByDay(shown).map(group => (
				<Fragment key={group.day}>
					<div className="topics-day">{group.day}</div>
					<ul className="topics-events">
						{group.events.map(event => (
							<EventRow key={`${event.at}-${event.text}`} event={event} />
						))}
					</ul>
				</Fragment>
			))}
		</div>
	)
}

/** "3 for you · 4 for JVS · 2 worktrees · 2 tasks": the dim count line of a list row. */
export function countLine(topic: Topic): string {
	const forJakub = topic.questions.filter(question => question.answers === 'jakub').length
	const forOthers = topic.questions.length - forJakub
	const worktrees = topic.links.filter(link => link.kind === 'worktree').length
	const prs = topic.links.filter(link => link.kind === 'pr').length
	const tasks = topic.links.filter(link => link.kind === 'task').length
	const parts: string[] = []
	if (forJakub > 0) parts.push(`${forJakub} for you`)
	if (forOthers > 0) parts.push(`${forOthers} waiting`)
	if (worktrees > 0) parts.push(`${worktrees} ${worktrees === 1 ? 'worktree' : 'worktrees'}`)
	if (prs > 0) parts.push(`${prs} PR`)
	if (tasks > 0) parts.push(`${tasks} ${tasks === 1 ? 'task' : 'tasks'}`)
	return parts.join(' · ')
}
