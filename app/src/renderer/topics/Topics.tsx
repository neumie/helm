// The Topics column (D29 B, design-system §3.31): a Signals | Topics switch in the column header, one
// filled tile per topic grouped by area, and a topic page over the terminals (history on the left,
// what waits on Jakub and what is live on the right). Reads through TopicsService; the writes are
// Jakub's answer to a topic question (main records it as his, the daemon closes its Signals ask) and
// Close / Pause / Resume / Reopen (TopicStatusActions.tsx). Closed topics fold under "N closed".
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
import type { TopicDetail, TopicEvent, TopicQuestion, TopicStatus, TopicSummary } from '../../shared-helm'
import { Btn } from '../button'
import { ColumnSwitch, type ColumnView } from '../column-switch'
import { IconBtn } from '../icon-button'
import { GLYPH } from '../sidebar/ui'
import { TopicAgentLabel, type TopicAgentPlace, TopicAgentPlaceContext, showsAgent } from './TopicAgent'
import {
	ClosedTopicsContext,
	type ClosedTopicsView,
	type TopicActionsPlace,
	TopicActionsPlaceContext,
	TopicStatusControls,
} from './TopicStatusActions'
import { TopicReferences, TopicState, TopicText } from './TopicText'
import {
	EVENT_GLYPH,
	EVENT_WORD,
	HISTORY_FILTERS,
	STATUS_WORD,
	TURN_GLYPH,
	TURN_WORD,
	age,
	closedLabel,
	dayLabel,
	eventsByDay,
	filterEvents,
	openQuestions,
	questionReferenceItems,
	splitClosed,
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
	/** Proposals only (D34/D35): a variant other than the production default. */
	proposal?: {
		actionsPlace?: TopicActionsPlace
		closedView?: ClosedTopicsView
		closedShown?: boolean
		agentPlace?: TopicAgentPlace
	}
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
	const agentPlace = useContext(TopicAgentPlaceContext)
	// An agent on the topic (or agents unknown) is the tile's loudest fact, never a plain "Agent"/"Quiet".
	const agent =
		topic.status === 'active' && showsAgent(topic.turn.turn, topic.turn.text) ? (
			<TopicAgentLabel
				turn={topic.turn.turn}
				text={topic.turn.text}
				working={working > 0}
				glyph={<TurnMark turn={topic.turn.turn} />}
				className={agentPlace === 'line' ? 'topics-tile-agent' : 'topics-tile-turn topics-tile-agent-head'}
			/>
		) : null
	return (
		<button
			type="button"
			className="topics-tile"
			data-selected={selected ? 'true' : undefined}
			data-slug={topic.slug}
			data-status={topic.status === 'active' ? undefined : topic.status}
			onClick={onOpen}
		>
			<span className="topics-tile-head">
				<span className="topics-tile-title">{topic.title}</span>
				{agent && agentPlace === 'head' ? (
					agent
				) : agent ? null : (
					<span className="topics-tile-turn" data-turn={topic.turn.turn}>
						{topic.status === 'active' ? (
							<>
								<TurnMark turn={topic.turn.turn} /> {TURN_WORD[topic.turn.turn]}
							</>
						) : (
							STATUS_WORD[topic.status]
						)}
					</span>
				)}
			</span>
			{agent && agentPlace === 'line' ? agent : null}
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
	const place = useContext(TopicActionsPlaceContext)
	const [pending, setPending] = useState<TopicStatus | null>(null)
	const [statusProblem, setStatusProblem] = useState<string | null>(null)
	const changing = useRef(false)
	// One change at a time, sent as from the status on screen (main and the daemon refuse a moved topic).
	const setStatus = async (to: TopicStatus) => {
		if (changing.current || to === view.status) return
		changing.current = true
		setPending(to)
		setStatusProblem(null)
		const result = await service.setStatus(slug, to, view.status)
		changing.current = false
		setPending(null)
		if (result.data) setDetail(result.data)
		else {
			setStatusProblem(
				result.status === 409 ? 'Not changed: the topic changed meanwhile.' : (result.error ?? 'Not changed.'),
			)
			void load()
		}
	}
	const statusControls = (at: 'header' | 'menu' | 'end') =>
		place === at ? (
			<TopicStatusControls
				status={view.status}
				place={place}
				pending={pending}
				problem={statusProblem}
				onChange={to => void setStatus(to)}
				className="topics-status-actions"
			/>
		) : null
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
	// Material to read before answering (web links, meetings, vault documents), never hidden in Live:
	// the first section beside the history, before For you (D33 C, §9 ruling 132).
	const references = shown ? topicReferenceItems(shown.links) : []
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
					<span className="topics-page-turn-wrap">
						<TopicAgentLabel
							turn={view.turn.turn}
							text={view.turn.text}
							working={view.status !== 'done' && view.live.worktrees.some(worktree => worktree.working)}
							glyph={<TurnMark turn={view.turn.turn} />}
							className="topics-page-turn"
						/>
						{view.status === 'paused' && view.turn.text !== 'Paused' ? (
							<span className="topics-dim"> · Paused</span>
						) : null}
					</span>
					{statusControls('header')}
					{statusControls('menu')}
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
			</header>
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
						{references.length > 0 ? (
							<>
								<Heading count={references.length}>References</Heading>
								<TopicReferences
									items={references}
									className="topics-references-list"
									links={links}
									label="References"
								/>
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
			{place === 'end' ? <div className="topics-page-foot">{statusControls('end')}</div> : null}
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
	proposal,
}: TopicsColumnProps) {
	const state = useSyncExternalStore(service.subscribe, service.getState)
	const now = useNow(clock)
	const [open, setOpen] = useState<string | null>(initialOpen ?? null)
	const listRef = useRef<HTMLDivElement>(null)
	const topics = state.snapshot?.topics ?? []
	const { open: openTopics, closed } = useMemo(() => splitClosed(topics), [topics])
	const areas = useMemo(() => topicsByArea(openTopics), [openTopics])
	const closedView = useContext(ClosedTopicsContext)
	// Closed topics stay out of the way: folded under "N closed" (or their own list), never on load.
	const [closedShown, setClosedShown] = useState(proposal?.closedShown === true)
	const listing = closedView === 'list' && closedShown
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
				{listing ? (
					<section className="topics-area topics-closed-list" aria-label="Closed topics">
						<div className="topics-closed-head">
							<Btn tone="quiet" sm onClick={() => setClosedShown(false)}>
								Back
							</Btn>
							<span className="topics-area-label">Closed</span>
						</div>
						{closed.map(topic => (
							<Tile
								key={topic.slug}
								topic={topic}
								now={now}
								selected={open === topic.slug}
								onOpen={() => setOpen(current => (current === topic.slug ? null : topic.slug))}
							/>
						))}
					</section>
				) : null}
				{!listing && state.snapshot !== null && topics.length > 0 && openTopics.length === 0 ? (
					<p className="topics-problem topics-dim">Every topic is closed.</p>
				) : null}
				{(listing ? [] : areas).map(group => (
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
				{!listing && closed.length > 0 ? (
					<section className="topics-area topics-closed" aria-label="Closed topics">
						<button
							type="button"
							className="topics-closed-toggle"
							aria-expanded={closedView === 'fold' ? closedShown : undefined}
							onClick={() => setClosedShown(shown => !shown)}
						>
							{closedView === 'fold' ? (
								<span className="topics-closed-chevron" aria-hidden="true" data-open={closedShown || undefined}>
									{GLYPH.chevronRight}
								</span>
							) : null}
							{closedLabel(closed.length)}
						</button>
						{closedView === 'fold' && closedShown
							? closed.map(topic => (
									<Tile
										key={topic.slug}
										topic={topic}
										now={now}
										selected={open === topic.slug}
										onOpen={() => setOpen(current => (current === topic.slug ? null : topic.slug))}
									/>
								))
							: null}
					</section>
				) : null}
			</div>
			{openSummary ? (
				<TopicPage key={openSummary.slug} summary={openSummary} service={service} now={now} mod={mod} onClose={close} />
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
	const proposal = props.proposal
	root.render(
		proposal ? (
			<TopicActionsPlaceContext value={proposal.actionsPlace ?? 'header'}>
				<ClosedTopicsContext value={proposal.closedView ?? 'fold'}>
					<TopicAgentPlaceContext value={proposal.agentPlace ?? 'line'}>
						<TopicsColumn {...props} />
					</TopicAgentPlaceContext>
				</ClosedTopicsContext>
			</TopicActionsPlaceContext>
		) : (
			<TopicsColumn {...props} />
		),
	)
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
