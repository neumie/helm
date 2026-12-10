// The Topics column (D29 B, design-system §3.31): a Signals | Topics switch in the column header, one
// filled tile per topic grouped by area, and a topic page over the terminals (history on the left,
// what waits on Jakub and what is live on the right). Reads through TopicsService; the only write is
// Jakub's answer to a topic question (main records it as his, the daemon closes its Signals ask).
import {
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react'
import { createRoot } from 'react-dom/client'
import type { TopicDetail, TopicEvent, TopicQuestion, TopicSummary } from '../../shared-helm'
import { Btn } from '../button'
import { ColumnSwitch, type ColumnView } from '../column-switch'
import { IconBtn } from '../icon-button'
import { GLYPH } from '../sidebar/ui'
import {
	TopicReferences,
	TopicReferencesContext,
	type TopicReferencesPlace,
	TopicState,
	type TopicStateFold,
	TopicStateFoldContext,
	TopicText,
} from './TopicText'
import {
	EVENT_GLYPH,
	EVENT_WORD,
	HISTORY_FILTERS,
	TURN_GLYPH,
	TURN_WORD,
	age,
	dayLabel,
	eventsByDay,
	filterEvents,
	openQuestions,
	questionReferenceItems,
	tileCounts,
	timeLabel,
	topicReferenceItems,
	topicsByArea,
} from './model'
import type { TopicsService } from './services'
import { type TopicLinks, topicPlainText } from './topic-markdown'

const AGE_TICK_MS = 30_000

export interface TopicsColumnProps {
	service: TopicsService
	onOpenSettings(): void
	onSwitchColumn(view: ColumnView): void
	/** Esc on the list: hand the keys back to the terminal. */
	onLeave?(): void
	mod?: 'cmd' | 'ctrl'
	now?: () => number
	/** Review fixtures only: the topic page open on first render. */
	initialOpen?: string
	/** D30 Proposals only: how a long state folds (production uses the default). */
	stateFold?: TopicStateFold
	/** D33 Proposals only: where the topic's references sit (production uses the default). */
	referencesPlace?: TopicReferencesPlace
}

/** The class of every Markdown field on the topic page (topics.css). */
const MD = 'topics-md'

function useNow(now: () => number): number {
	const [value, setValue] = useState(now)
	useEffect(() => {
		const timer = window.setInterval(() => setValue(now()), AGE_TICK_MS)
		return () => window.clearInterval(timer)
	}, [now])
	return value
}

function TurnMark({ turn }: { turn: TopicSummary['turn']['turn'] }) {
	return (
		<span className="topics-turn-glyph" data-turn={turn} aria-hidden="true">
			{TURN_GLYPH[turn]}
		</span>
	)
}

function Tile({
	topic,
	now,
	selected,
	onOpen,
}: { topic: TopicSummary; now: number; selected: boolean; onOpen(): void }) {
	const counts = tileCounts(topic)
	const working = topic.live.worktrees.filter(worktree => worktree.working).length
	return (
		<button
			type="button"
			className="topics-tile"
			data-selected={selected ? 'true' : undefined}
			data-slug={topic.slug}
			onClick={onOpen}
		>
			<span className="topics-tile-head">
				<span className="topics-tile-title">{topic.title}</span>
				<span className="topics-tile-turn" data-turn={topic.turn.turn}>
					<TurnMark turn={topic.turn.turn} /> {TURN_WORD[topic.turn.turn]}
				</span>
			</span>
			{topic.next ? <span className="topics-tile-next">{topicPlainText(topic.next)}</span> : null}
			<span className="topics-tile-meta">
				{counts.questions > 0 ? (
					<span data-attention="true" title="Questions for you">
						? {counts.questions}
					</span>
				) : null}
				{counts.worktrees > 0 ? (
					<span title={working > 0 ? `${working} working` : 'Worktrees'}>
						⎇ {counts.worktrees}
						{working > 0 ? ' ●' : ''}
					</span>
				) : null}
				{counts.prs > 0 ? <span title="Open pull requests">◇ {counts.prs}</span> : null}
				{counts.tasks > 0 ? <span title="Tasks">□ {counts.tasks}</span> : null}
				<span className="topics-tile-age">{age(topic.updatedAt, now)}</span>
			</span>
		</button>
	)
}

function Heading({ children, count }: { children: ReactNode; count?: number }) {
	return (
		<h3 className="topics-heading">
			<span>{children}</span>
			{count === undefined ? null : <span className="topics-heading-count">{count}</span>}
		</h3>
	)
}

function AnswerField({
	question,
	mod,
	onAnswer,
}: {
	question: TopicQuestion
	mod: 'cmd' | 'ctrl'
	onAnswer(text: string): Promise<string | null>
}) {
	const [open, setOpen] = useState(false)
	const [text, setText] = useState('')
	const [busy, setBusy] = useState(false)
	const [problem, setProblem] = useState<string | null>(null)
	const inFlight = useRef(false)
	const send = async () => {
		if (inFlight.current || text.trim() === '') return
		inFlight.current = true
		setBusy(true)
		setProblem(null)
		const error = await onAnswer(text)
		inFlight.current = false
		setBusy(false)
		if (error) setProblem(error)
		else {
			setText('')
			setOpen(false)
		}
	}
	if (!open)
		return (
			<button type="button" className="topics-inline-btn" onClick={() => setOpen(true)}>
				Answer
			</button>
		)
	return (
		<span className="topics-answer">
			<textarea
				className="topics-answer-input"
				aria-label={`Answer: ${question.text}`}
				value={text}
				rows={3}
				disabled={busy}
				// biome-ignore lint/a11y/noAutofocus: the field opens on an explicit Answer click
				autoFocus
				onChange={event => setText(event.target.value)}
				onKeyDown={event => {
					if (event.key === 'Enter' && (mod === 'cmd' ? event.metaKey : event.ctrlKey)) {
						event.preventDefault()
						void send()
					} else if (event.key === 'Escape') {
						event.preventDefault()
						event.stopPropagation()
						setOpen(false)
					}
				}}
			/>
			<span className="topics-answer-actions">
				{problem ? (
					<span className="topics-answer-problem" role="alert">
						{problem}
					</span>
				) : (
					<span className="topics-dim">{mod === 'cmd' ? '⌘↵' : 'Ctrl+↵'} send</span>
				)}
				<Btn tone="quiet" sm disabled={busy} onClick={() => setOpen(false)}>
					Cancel
				</Btn>
				<Btn tone="primary" sm disabled={busy || text.trim() === ''} onClick={() => void send()}>
					{busy ? 'Sending…' : 'Send'}
				</Btn>
			</span>
		</span>
	)
}

function QuestionList({
	questions,
	now,
	mod,
	onAnswer,
	links,
}: {
	questions: readonly TopicQuestion[]
	now: number
	mod: 'cmd' | 'ctrl'
	links: TopicLinks
	onAnswer?(question: TopicQuestion, text: string): Promise<string | null>
}) {
	if (questions.length === 0) return <p className="topics-empty">None.</p>
	return (
		<ol className="topics-questions">
			{questions.map(question => (
				<li key={question.id} className="topics-question" data-for={question.for}>
					<span className="topics-question-mark" aria-hidden="true">
						?
					</span>
					<div className="topics-question-text">
						<TopicText text={question.text} className={MD} links={links} />
					</div>
					<TopicReferences
						items={questionReferenceItems(question.links)}
						className="topics-question-links"
						links={links}
						label="Links for this question"
					/>
					<span className="topics-question-meta">
						{[question.source, question.askedBy, age(question.askedAt, now)].filter(Boolean).join(' · ')}
						{onAnswer ? (
							<>
								{' · '}
								<AnswerField question={question} mod={mod} onAnswer={text => onAnswer(question, text)} />
							</>
						) : null}
					</span>
				</li>
			))}
		</ol>
	)
}

function LiveList({ detail, onOpen }: { detail: TopicDetail; onOpen(url: string): void }) {
	const { worktrees, pullRequests, tasks } = detail.live
	const rows: ReactNode[] = []
	for (const worktree of worktrees)
		rows.push(
			<li key={`w-${worktree.branch}-${worktree.name}`} className="topics-link" data-kind="worktree">
				<span className="topics-link-glyph" aria-hidden="true">
					⎇
				</span>
				<span className="topics-link-label">{worktree.name}</span>
				<span className="topics-link-state" data-attention={worktree.columnTurn === 'jakub' ? 'true' : undefined}>
					{worktree.working ? '● ' : ''}
					{worktree.column ?? ''}
				</span>
				<span className="topics-link-detail">{[worktree.repo, worktree.branch].filter(Boolean).join(' · ')}</span>
			</li>,
		)
	for (const pr of pullRequests)
		rows.push(
			<li key={`p-${pr.url}`} className="topics-link" data-kind="pr">
				<span className="topics-link-glyph" aria-hidden="true">
					◇
				</span>
				<button type="button" className="topics-link-label topics-link-open" onClick={() => onOpen(pr.url)}>
					{pr.title || `${pr.repo} #${pr.number}`}
				</button>
				<span className="topics-link-state">{pr.draft ? 'draft' : (pr.state ?? '')}</span>
				<span className="topics-link-detail">
					{pr.repo} #{pr.number}
				</span>
			</li>,
		)
	for (const task of tasks)
		rows.push(
			<li key={`t-${task.id}`} className="topics-link" data-kind="task">
				<span className="topics-link-glyph" aria-hidden="true">
					□
				</span>
				<span className="topics-link-label">{task.title}</span>
				<span className="topics-link-state">{task.status}</span>
				<span className="topics-link-detail">Task {task.id}</span>
			</li>,
		)
	return (
		<>
			{rows.length === 0 ? <p className="topics-empty">Nothing live.</p> : <ul className="topics-links">{rows}</ul>}
			{detail.live.unavailable.length > 0 ? (
				<p className="topics-empty">Not read: {detail.live.unavailable.join(', ')}</p>
			) : null}
		</>
	)
}

function Timeline({ events, now, links }: { events: readonly TopicEvent[]; now: number; links: TopicLinks }) {
	if (events.length === 0) return <p className="topics-empty">Nothing yet.</p>
	return (
		<div className="topics-timeline">
			{eventsByDay(events, now).map(group => (
				<div key={group.day}>
					<div className="topics-day">{group.day}</div>
					<ul className="topics-events">
						{group.events.map(event => (
							<li key={event.id} className="topics-event" data-kind={event.kind}>
								<span className="topics-event-time">{timeLabel(event.at)}</span>
								<span className="topics-event-glyph" title={EVENT_WORD[event.kind]} aria-hidden="true">
									{EVENT_GLYPH[event.kind]}
								</span>
								<div className="topics-event-text">
									<TopicText text={event.text} className={MD} links={links} />
								</div>
								<span className="topics-event-source">
									{EVENT_WORD[event.kind]} · {event.source}
								</span>
							</li>
						))}
					</ul>
				</div>
			))}
		</div>
	)
}

function TopicPage({
	summary,
	service,
	now,
	mod,
	onClose,
}: {
	summary: TopicSummary
	service: TopicsService
	now: number
	mod: 'cmd' | 'ctrl'
	onClose(): void
}) {
	const [detail, setDetail] = useState<TopicDetail | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [filter, setFilter] = useState(0)
	const place = useContext(TopicReferencesContext)
	const pageRef = useRef<HTMLElement>(null)
	const slug = summary.slug
	const updatedAt = summary.updatedAt
	const observedAt = summary.live.observedAt
	const load = useCallback(async () => {
		const result = await service.detail(slug)
		if (result.data) {
			setDetail(current => (current?.slug === slug || current === null ? result.data : current))
			setProblem(null)
		} else setProblem(result.error ?? 'Could not read the topic.')
	}, [service, slug])
	// Re-read when the list shows the topic changed (or new live data), never on a timer of its own.
	// biome-ignore lint/correctness/useExhaustiveDependencies: updatedAt/observedAt are the change signals
	useEffect(() => {
		void load()
	}, [load, updatedAt, observedAt])
	// A new topic starts unread, on All, with the keys in the page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once per opened topic (slug)
	useEffect(() => {
		setDetail(null)
		setFilter(0)
		pageRef.current?.focus({ preventScroll: true })
	}, [slug])
	const shown = detail?.slug === slug ? detail : null
	const view = shown ?? summary
	const answer = async (question: TopicQuestion, text: string): Promise<string | null> => {
		const result = await service.answer(slug, question.id, text)
		if (result.error !== undefined) return result.error
		await load()
		return null
	}
	const open = useCallback(
		(url: string) => {
			void service.open(url)
		},
		[service],
	)
	// Links in topic text go to main like the pull request links (TopicsMain.open checks them again).
	const links = useMemo<TopicLinks>(() => ({ open }), [open])
	const events = shown ? filterEvents(shown.events, filter) : []
	// Material to read before answering (web links, meetings, vault documents), never hidden in Live.
	const references = shown ? topicReferenceItems(shown.links) : []
	const referenceList = (inline: boolean) => (
		<TopicReferences
			items={references}
			className="topics-references-list"
			links={links}
			inline={inline}
			label="References"
		/>
	)
	return (
		<section
			ref={pageRef}
			className="topics-page"
			aria-label={view.title}
			tabIndex={-1}
			onKeyDown={event => {
				if (event.key !== 'Escape' || event.defaultPrevented) return
				event.preventDefault()
				event.stopPropagation()
				onClose()
			}}
		>
			<header className="topics-page-head">
				<div className="topics-page-title">
					<Btn tone="quiet" sm onClick={onClose}>
						Back
					</Btn>
					<h2>{view.title}</h2>
					{view.area ? <span className="topics-dim">{view.area}</span> : null}
					<span className="topics-page-turn" data-turn={view.turn.turn}>
						<TurnMark turn={view.turn.turn} /> {view.turn.text}
					</span>
				</div>
				{view.state ? <TopicState text={view.state} className={MD} links={links} /> : null}
				{view.next ? (
					<div className="topics-next">
						<span className="topics-next-label">Next</span>
						<TopicText text={view.next} className={MD} links={links} />
					</div>
				) : null}
				{view.waitingOn ? (
					<p className="topics-next">
						<span className="topics-next-label">Waiting on</span>
						<span>{view.waitingOn}</span>
					</p>
				) : null}
				{place === 'row' && references.length > 0 ? (
					<div className="topics-next topics-references-row">
						<span className="topics-next-label">References</span>
						{referenceList(true)}
					</div>
				) : null}
			</header>
			{place === 'section' && references.length > 0 ? (
				<section className="topics-references" aria-label="References">
					<Heading count={references.length}>References</Heading>
					{referenceList(false)}
				</section>
			) : null}
			{problem && !shown ? (
				<p className="topics-page-problem" role="alert">
					{problem}
				</p>
			) : null}
			{shown ? (
				<div className="topics-page-cols">
					<div className="topics-page-main">
						<div className="topics-filter" role="tablist" aria-label="History">
							{HISTORY_FILTERS.map((item, index) => (
								<button
									key={item.label}
									type="button"
									role="tab"
									aria-selected={index === filter}
									className="column-switch-tab"
									onClick={() => setFilter(index)}
								>
									{item.label}
								</button>
							))}
						</div>
						<Timeline events={events} now={now} links={links} />
					</div>
					<div className="topics-page-side">
						{place === 'side' && references.length > 0 ? (
							<>
								<Heading count={references.length}>References</Heading>
								{referenceList(false)}
							</>
						) : null}
						<Heading count={openQuestions(shown, 'jakub').length}>For you</Heading>
						<QuestionList
							questions={openQuestions(shown, 'jakub')}
							now={now}
							mod={mod}
							onAnswer={answer}
							links={links}
						/>
						<Heading count={openQuestions(shown, 'others').length}>Waiting on others</Heading>
						<QuestionList questions={openQuestions(shown, 'others')} now={now} mod={mod} links={links} />
						<Heading>Live</Heading>
						<LiveList detail={shown} onOpen={open} />
						<Heading count={shown.decisions.length}>Decisions</Heading>
						{shown.decisions.length === 0 ? (
							<p className="topics-empty">None yet.</p>
						) : (
							<ul className="topics-decisions">
								{shown.decisions.map(decision => (
									<li key={decision.id} className="topics-decision">
										<span className="topics-decision-mark" aria-hidden="true">
											✓
										</span>
										<div className="topics-decision-text">
											<TopicText text={decision.text} className={MD} links={links} />
										</div>
										<span className="topics-decision-meta">
											{[dayLabel(decision.at, now), decision.by, decision.source].filter(Boolean).join(' · ')}
										</span>
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			) : problem ? null : (
				<p className="topics-page-problem topics-dim">Reading…</p>
			)}
		</section>
	)
}

export function TopicsColumn({
	service,
	onOpenSettings,
	onSwitchColumn,
	onLeave,
	mod = 'cmd',
	now: clock = Date.now,
	initialOpen,
	stateFold = 'lines',
	referencesPlace = 'section',
}: TopicsColumnProps) {
	const state = useSyncExternalStore(service.subscribe, service.getState)
	const now = useNow(clock)
	const [open, setOpen] = useState<string | null>(initialOpen ?? null)
	const listRef = useRef<HTMLDivElement>(null)
	const topics = state.snapshot?.topics ?? []
	const areas = useMemo(() => topicsByArea(topics), [topics])
	const openSummary = open === null ? undefined : topics.find(topic => topic.slug === open)
	const close = () => {
		const slug = open
		setOpen(null)
		if (slug !== null)
			requestAnimationFrame(() =>
				listRef.current?.querySelector<HTMLElement>(`[data-slug="${CSS.escape(slug)}"]`)?.focus(),
			)
	}
	const onListKey = (event: React.KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault()
			if (open !== null) close()
			else onLeave?.()
			return
		}
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
		// Arrows step tiles only from the tile list: the topic page and its answer field keep theirs.
		if (!listRef.current?.contains(event.target as Node)) return
		const tiles = [...(listRef.current?.querySelectorAll<HTMLElement>('.topics-tile') ?? [])]
		if (tiles.length === 0) return
		event.preventDefault()
		const index = tiles.indexOf(document.activeElement as HTMLElement)
		const next = event.key === 'ArrowDown' ? Math.min(tiles.length - 1, index + 1) : Math.max(0, index - 1)
		tiles[index === -1 ? 0 : next]?.focus()
	}
	return (
		<section className="signals topics" aria-label="Topics" tabIndex={-1} onKeyDown={onListKey}>
			<header className="signals-title">
				<ColumnSwitch active="topics" onSwitch={onSwitchColumn} />
				<span className="topics-title-fill" />
				<IconBtn label="Settings" className="signals-settings" onClick={onOpenSettings}>
					{GLYPH.settings}
				</IconBtn>
			</header>
			<div className="signals-scroll topics-list" ref={listRef}>
				{state.error ? (
					<p className="topics-problem" aria-live="polite">
						{state.error}
					</p>
				) : null}
				{state.snapshot === null && !state.error ? <p className="topics-problem topics-dim">Reading…</p> : null}
				{state.snapshot !== null && topics.length === 0 ? (
					<p className="topics-problem topics-dim">No topics. The dispatcher adds them with helm topic add.</p>
				) : null}
				{areas.map(group => (
					<section key={group.area} className="topics-area" aria-label={group.area}>
						<div className="topics-area-label">{group.area}</div>
						{group.topics.map(topic => (
							<Tile
								key={topic.slug}
								topic={topic}
								now={now}
								selected={open === topic.slug}
								onOpen={() => setOpen(current => (current === topic.slug ? null : topic.slug))}
							/>
						))}
					</section>
				))}
			</div>
			{openSummary ? (
				<TopicStateFoldContext value={stateFold}>
					<TopicReferencesContext value={referencesPlace}>
						<TopicPage
							key={openSummary.slug}
							summary={openSummary}
							service={service}
							now={now}
							mod={mod}
							onClose={close}
						/>
					</TopicReferencesContext>
				</TopicStateFoldContext>
			) : null}
		</section>
	)
}

export interface MountedTopics {
	focus(): void
	dispose(): void
}

export function mountTopics(host: HTMLElement, props: TopicsColumnProps): MountedTopics {
	const root = createRoot(host)
	root.render(<TopicsColumn {...props} />)
	return {
		focus() {
			;(
				host.querySelector<HTMLElement>('.topics-page') ??
				host.querySelector<HTMLElement>('.topics-tile[data-selected="true"]') ??
				host.querySelector<HTMLElement>('.topics-tile') ??
				host.querySelector<HTMLElement>('section.topics')
			)?.focus({ preventScroll: true })
		},
		dispose() {
			queueMicrotask(() => root.unmount())
		},
	}
}
