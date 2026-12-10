// The Topics column (D29 B, design-system §3.31): a Signals | Topics switch in the column header, one
// filled tile per topic grouped by area, and a topic page over the terminals (what waits on Jakub and what
// is live first in one flat column, §9 ruling 136; the history hidden until asked for, D42).
// Reads through TopicsService; the writes are
// Jakub's answer to a topic question (main records it as his, the daemon closes its Signals ask) and
// Close / Pause / Snooze / Resume / Reopen (TopicStatusActions.tsx). Paused topics fold under "N paused",
// closed ones under "N closed".
import {
	type ReactNode,
	type Ref,
	useCallback,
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
import { AGENTS_UNKNOWN_WORD, TopicAgentLabel, agentsUnknown } from './TopicAgent'
import { TopicQA } from './TopicQA'
import { TopicStatusControls } from './TopicStatusActions'
import { TopicReferences, TopicState, TopicText } from './TopicText'
import { type TopicHistoryEntry, TopicHistoryEntryContext, useTopicHistoryEntry } from './history-entry'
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
	decisionMeta,
	eventsByDay,
	filterEvents,
	openQuestions,
	pausedLabel,
	pausedWord,
	questionReferenceItems,
	questionsForYou,
	snoozeDay,
	splitPaused,
	splitWaiting,
	tileCounts,
	timeLabel,
	topicReferenceItems,
	topicsByArea,
	waitingLabel,
	waitingOn,
	waitingWho,
	waitingWords,
} from './model'
import type { TopicsService } from './services'
import { type TopicLinks, topicPlainText } from './topic-markdown'
import { type TopicWaitingLayout, TopicWaitingLayoutContext, useTopicWaitingLayout } from './waiting-layout'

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
	/** Proposals only (D42): where the page offers its hidden history. Production uses the default. */
	historyEntry?: TopicHistoryEntry
	/** Proposals only (D43): where topics waiting on others sit in the list. Production uses the default. */
	waitingLayout?: TopicWaitingLayout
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
	compact = false,
}: {
	topic: TopicSummary
	now: number
	selected: boolean
	onOpen(): void
	/** One line, no next step (D43 `section`). */
	compact?: boolean
}) {
	const counts = tileCounts(topic)
	const working = topic.live.worktrees.filter(worktree => worktree.working).length
	const questions = questionsForYou(counts.questions)
	// A topic waiting on others says on whom (D43): there is nothing for Jakub to do but know it.
	// A one-line row sits under a "Waiting on others" heading: it names only whom.
	const waiting =
		topic.status === 'active' && topic.turn.turn === 'others'
			? compact
				? waitingOn(topic.turn.text).who || 'others'
				: waitingWords(topic.turn.text)
			: ''
	return (
		<button
			type="button"
			className="topics-tile"
			data-selected={selected ? 'true' : undefined}
			data-slug={topic.slug}
			data-status={topic.status === 'active' ? undefined : topic.status}
			data-compact={compact ? 'true' : undefined}
			onClick={onOpen}
		>
			<span className="topics-tile-head">
				<span className="topics-tile-title">{topic.title}</span>
				{topic.status === 'active' ? (
					<TopicAgentLabel
						turn={topic.turn.turn}
						text={agentsUnknown(topic.turn.turn, topic.turn.text) ? AGENTS_UNKNOWN_WORD : TURN_WORD[topic.turn.turn]}
						title={topic.turn.text}
						working={topic.turn.turn === 'agent' && working > 0}
						glyph={<TurnMark turn={topic.turn.turn} />}
						className="topics-tile-turn"
					/>
				) : (
					<span
						className="topics-tile-turn"
						data-turn={topic.turn.turn}
						title={topic.status === 'paused' ? pausedWord(topic) : undefined}
					>
						{topic.status === 'paused' && topic.snoozedUntil
							? `Until ${snoozeDay(topic.snoozedUntil)}`
							: STATUS_WORD[topic.status]}
					</span>
				)}
			</span>
			{topic.next && !compact ? <span className="topics-tile-next">{topicPlainText(topic.next)}</span> : null}
			<span className="topics-tile-meta">
				{waiting ? <span data-meta="waiting">{waiting}</span> : null}
				{questions ? (
					<span data-meta="questions" data-attention="true">
						{questions}
					</span>
				) : null}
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

function Section({
	title,
	count,
	className,
	children,
}: { title: string; count?: number; className?: string; children: ReactNode }) {
	return (
		<section className={`topics-section${className ? ` ${className}` : ''}`} aria-label={title}>
			<Heading count={count}>{title}</Heading>
			{children}
		</section>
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

/**
 * A worktree's Okena column in the tile's words (§9 ruling 133): `You` (Human, Jakub's move) and `Agent`
 * with their glyphs, the ActivityIndicator while its agent works; the other columns by name, dim. The
 * Okena column itself is the tooltip.
 */
function WorktreeState({ worktree }: { worktree: TopicDetail['live']['worktrees'][number] }) {
	const turn = worktree.working ? 'agent' : worktree.columnTurn
	const title = worktree.column ? `Okena: ${worktree.column}` : undefined
	if (turn === 'jakub' || turn === 'agent')
		return (
			<TopicAgentLabel
				turn={turn}
				text={TURN_WORD[turn]}
				title={title}
				working={worktree.working}
				glyph={<TurnMark turn={turn} />}
				className="topics-link-state"
			/>
		)
	return (
		<span className="topics-link-state" title={title}>
			{worktree.column ?? ''}
		</span>
	)
}

function liveCount(detail: TopicDetail): number {
	return detail.live.worktrees.length + detail.live.pullRequests.length + detail.live.tasks.length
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
				<WorktreeState worktree={worktree} />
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
			{rows.length === 0 ? null : <ul className="topics-links">{rows}</ul>}
			{detail.live.unavailable.length > 0 ? (
				<p className="topics-empty">Not read: {detail.live.unavailable.join(', ')}</p>
			) : null}
		</>
	)
}

function EventRow({ event, when, links }: { event: TopicEvent; when: string; links: TopicLinks }) {
	return (
		<li className="topics-event" data-kind={event.kind}>
			<span className="topics-event-time">{when}</span>
			<span className="topics-event-glyph" title={EVENT_WORD[event.kind]} aria-hidden="true">
				{EVENT_GLYPH[event.kind]}
			</span>
			<div className="topics-event-text">
				{/* An answer or a decision with its question (older daemons send no context). */}
				<TopicQA question={event.context ?? ''} label={EVENT_WORD[event.kind]}>
					<TopicText text={event.text} className={MD} links={links} />
				</TopicQA>
			</div>
			<span className="topics-event-source">
				{EVENT_WORD[event.kind]} · {event.source}
			</span>
		</li>
	)
}

function Timeline({ events, now, links }: { events: readonly TopicEvent[]; now: number; links: TopicLinks }) {
	if (events.length === 0) return <p className="topics-empty">Nothing here yet.</p>
	return (
		<div className="topics-timeline">
			{eventsByDay(events, now).map(group => (
				<div key={group.day}>
					<div className="topics-day">{group.day}</div>
					<ul className="topics-events">
						{group.events.map(event => (
							<EventRow key={event.id} event={event} when={timeLabel(event.at)} links={links} />
						))}
					</ul>
				</div>
			))}
		</div>
	)
}

/**
 * The topic's history, hidden until asked for (D42): with the `bottom` entry a quiet "› History 12" row closes the
 * page and unfolds every entry by day with the filters (All / Decisions / …) in place; with the `header` entry the
 * page bar's History button opens the same section here and scrolls to it. Nothing of it shows on load.
 */
function History({
	events,
	now,
	links,
	open,
	onToggle,
	sectionRef,
}: {
	events: readonly TopicEvent[]
	now: number
	links: TopicLinks
	open: boolean
	onToggle(): void
	sectionRef: Ref<HTMLElement>
}) {
	const entry = useTopicHistoryEntry()
	const [filter, setFilter] = useState(0)
	if (events.length === 0) return null
	if (entry === 'header' && !open) return null
	const body = open ? (
		<>
			<div className="topics-filter" role="tablist" aria-label="Show">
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
			<Timeline events={filterEvents(events, filter)} now={now} links={links} />
		</>
	) : null
	return (
		<section
			ref={sectionRef}
			className="topics-section topics-history"
			data-entry={entry}
			data-open={open ? 'true' : undefined}
			aria-label="History"
		>
			{entry === 'bottom' ? (
				<h3 className="topics-heading">
					<button
						type="button"
						className="topics-history-entry"
						aria-expanded={open}
						onClick={() => {
							onToggle()
							setFilter(0)
						}}
					>
						<span className="topics-closed-chevron" aria-hidden="true" data-open={open || undefined}>
							{GLYPH.chevronRight}
						</span>
						<span>History</span> <span className="topics-heading-count">{events.length}</span>
					</button>
				</h3>
			) : (
				<Heading count={events.length}>History</Heading>
			)}
			{body}
		</section>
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
	const [scrolled, setScrolled] = useState(false)
	const [historyOpen, setHistoryOpen] = useState(false)
	const historyEntry = useTopicHistoryEntry()
	const historyRef = useRef<HTMLElement>(null)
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
	// A new topic starts unread, with the keys in the page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once per opened topic (slug)
	useEffect(() => {
		setDetail(null)
		pageRef.current?.focus({ preventScroll: true })
	}, [slug])
	const shown = detail?.slug === slug ? detail : null
	const view = shown ?? summary
	const [pending, setPending] = useState<TopicStatus | 'snooze' | null>(null)
	const [statusProblem, setStatusProblem] = useState<string | null>(null)
	const changing = useRef(false)
	// One change at a time, sent as from the status on screen (main and the daemon refuse a moved topic).
	const setStatus = async (to: TopicStatus | { until: string | null }) => {
		const snooze = typeof to === 'object'
		if (changing.current || to === view.status || (snooze && view.status === 'done')) return
		changing.current = true
		setPending(snooze ? 'snooze' : to)
		setStatusProblem(null)
		const result = snooze
			? await service.snooze(slug, to.until, view.status)
			: await service.setStatus(slug, to, view.status)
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
	// What waits on Jakub and what is live is the page (§9 ruling 136): a section only when it has something. The
	// topic's references (web links, meetings, vault documents) follow For you, as on the phone.
	const forYou = shown ? openQuestions(shown, 'jakub') : []
	const forOthers = shown ? openQuestions(shown, 'others') : []
	const references = shown ? topicReferenceItems(shown.links) : []
	const live = shown !== null && (liveCount(shown) > 0 || shown.live.unavailable.length > 0)
	const decisions = shown?.decisions ?? []
	const forYouSection =
		forYou.length > 0 ? (
			<Section key="for-you" title="For you" count={forYou.length} className="topics-for-you">
				<QuestionList questions={forYou} now={now} mod={mod} onAnswer={answer} links={links} />
			</Section>
		) : null
	const referencesSection =
		references.length > 0 ? (
			<Section key="references" title="References" count={references.length}>
				<TopicReferences items={references} className="topics-references-list" links={links} label="References" />
			</Section>
		) : null
	const othersSection =
		forOthers.length > 0 ? (
			<Section key="others" title="Waiting on others" count={forOthers.length}>
				<QuestionList questions={forOthers} now={now} mod={mod} links={links} />
			</Section>
		) : null
	const liveSection =
		shown && live ? (
			<Section key="live" title="Live" count={liveCount(shown)}>
				<LiveList detail={shown} onOpen={open} />
			</Section>
		) : null
	const decisionsSection =
		decisions.length > 0 ? (
			<Section key="decisions" title="Decisions" count={decisions.length}>
				<ul className="topics-decisions">
					{decisions.map(decision => (
						<li key={decision.id} className="topics-decision">
							<TopicQA
								question={decision.question ?? ''}
								label="Decision"
								mark="✓"
								footer={decisionMeta(decision, dayLabel(decision.at, now))}
							>
								<TopicText text={decision.text} className={MD} links={links} />
							</TopicQA>
						</li>
					))}
				</ul>
			</Section>
		) : null
	const empty = [forYouSection, referencesSection, othersSection, liveSection, decisionsSection].every(
		section => section === null,
	)
	return (
		<section
			ref={pageRef}
			className="topics-page"
			data-scrolled={scrolled ? 'true' : undefined}
			aria-label={view.title}
			tabIndex={-1}
			onScroll={event => setScrolled(event.currentTarget.scrollTop > 0)}
			onKeyDown={event => {
				if (event.key !== 'Escape' || event.defaultPrevented) return
				event.preventDefault()
				event.stopPropagation()
				onClose()
			}}
		>
			<div className="topics-page-bar">
				<div className="topics-page-bar-inner">
					<Btn tone="quiet" sm onClick={onClose}>
						Back
					</Btn>
					<span className="topics-title-fill" />
					{historyEntry === 'header' && shown && shown.events.length > 0 ? (
						<Btn
							tone="quiet"
							sm
							className="topics-history-open"
							ariaExpanded={historyOpen}
							onClick={() => {
								const opening = !historyOpen
								setHistoryOpen(opening)
								// Opened at the end of the page: bring it into view once it has rendered.
								if (opening) requestAnimationFrame(() => historyRef.current?.scrollIntoView({ block: 'start' }))
							}}
						>
							{historyOpen ? 'Hide history' : `History ${shown.events.length}`}
						</Btn>
					) : null}
					<TopicStatusControls
						status={view.status}
						pending={pending}
						problem={statusProblem}
						onChange={to => void setStatus(to)}
						onSnooze={until => void setStatus({ until })}
						snoozedUntil={view.snoozedUntil ?? null}
						now={now}
						className="topics-status-actions"
					/>
				</div>
			</div>
			<div className="topics-page-inner">
				<header className="topics-page-head">
					<h2 className="topics-page-name">{view.title}</h2>
					<p className="topics-page-meta">
						<TopicAgentLabel
							turn={view.turn.turn}
							text={view.turn.text}
							working={view.turn.turn === 'agent' && view.live.worktrees.some(worktree => worktree.working)}
							glyph={<TurnMark turn={view.turn.turn} />}
							className="topics-page-turn"
						/>
						{view.status === 'paused' && view.turn.text !== pausedWord(view) ? (
							<span className="topics-dim"> · {pausedWord(view)}</span>
						) : null}
						{view.area ? <span className="topics-dim"> · {view.area}</span> : null}
					</p>
					{view.state ? <TopicState text={view.state} className={MD} links={links} /> : null}
					{view.next || view.waitingOn ? (
						<dl className="topics-facts">
							{view.next ? (
								<div className="topics-next">
									<dt className="topics-next-label">Next</dt>
									<dd>
										<TopicText text={view.next} className={MD} links={links} />
									</dd>
								</div>
							) : null}
							{view.waitingOn ? (
								<div className="topics-next">
									<dt className="topics-next-label">Waiting on</dt>
									<dd>{view.waitingOn}</dd>
								</div>
							) : null}
						</dl>
					) : null}
				</header>
				{problem && !shown ? (
					<p className="topics-page-problem" role="alert">
						{problem}
					</p>
				) : null}
				{shown ? (
					<>
						<div className="topics-page-body">
							{forYouSection}
							{referencesSection}
							{othersSection}
							{liveSection}
							{decisionsSection}
						</div>
						{empty ? (
							<p className="topics-page-quiet topics-dim">No open questions, nothing live and no decisions yet.</p>
						) : null}
						<History
							events={shown.events}
							now={now}
							links={links}
							open={historyOpen}
							onToggle={() => setHistoryOpen(value => !value)}
							sectionRef={historyRef}
						/>
					</>
				) : problem ? null : (
					<p className="topics-page-problem topics-dim">Reading…</p>
				)}
			</div>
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
	historyEntry = 'bottom',
	waitingLayout,
}: TopicsColumnProps) {
	const contextLayout = useTopicWaitingLayout()
	const layout = waitingLayout ?? contextLayout
	const state = useSyncExternalStore(service.subscribe, service.getState)
	const now = useNow(clock)
	const [open, setOpen] = useState<string | null>(initialOpen ?? null)
	const listRef = useRef<HTMLDivElement>(null)
	const topics = state.snapshot?.topics ?? []
	const { open: openTopics, paused, closed } = useMemo(() => splitPaused(topics), [topics])
	// Topics waiting on others leave the areas (D43): Jakub can do nothing about them until their turn changes.
	const { active: activeTopics, waiting: waitingTopics } = useMemo(
		() => splitWaiting(openTopics, topic => topic.turn.turn),
		[openTopics],
	)
	const areas = useMemo(
		() => topicsByArea(layout === 'area' ? openTopics : activeTopics),
		[layout, openTopics, activeTopics],
	)
	// Closed topics stay out of the way: folded under "N closed" at the end, never open on load (§9 ruling 135).
	// Paused and snoozed ones too, in their own "N paused" fold above it (§9 ruling 137).
	const [closedShown, setClosedShown] = useState(false)
	const [pausedShown, setPausedShown] = useState(false)
	const [waitingShown, setWaitingShown] = useState(false)
	const tile = (topic: TopicSummary, compact = false) => (
		<Tile
			key={topic.slug}
			topic={topic}
			now={now}
			selected={open === topic.slug}
			compact={compact}
			onOpen={() => setOpen(current => (current === topic.slug ? null : topic.slug))}
		/>
	)
	// What waits on Jakub inside a fold shows on its toggle: "? 2" (questions and asks for him).
	const waiting = (group: readonly TopicSummary[]) => group.reduce((sum, topic) => sum + tileCounts(topic).questions, 0)
	const fold = (input: {
		label: string
		name: string
		shown: boolean
		toggle(): void
		attention: number
		/** Dim words after the label (D43: who the topics wait on). */
		detail?: string
		children: React.ReactNode
	}) => (
		<section className="topics-area topics-closed" aria-label={input.name}>
			<button type="button" className="topics-closed-toggle" aria-expanded={input.shown} onClick={input.toggle}>
				<span className="topics-closed-chevron" aria-hidden="true" data-open={input.shown || undefined}>
					{GLYPH.chevronRight}
				</span>
				{input.label}
				{input.detail ? <span className="topics-fold-detail">{input.detail}</span> : null}
				{input.attention > 0 ? (
					<span className="topics-fold-attention" data-attention="true">
						{questionsForYou(input.attention)}
					</span>
				) : null}
			</button>
			{input.shown ? input.children : null}
		</section>
	)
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
		<TopicWaitingLayoutContext.Provider value={layout}>
			<TopicHistoryEntryContext.Provider value={historyEntry}>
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
						{state.snapshot !== null && topics.length > 0 && openTopics.length === 0 ? (
							<p className="topics-problem topics-dim">
								{paused.length > 0 ? 'Every topic is paused or closed.' : 'Every topic is closed.'}
							</p>
						) : null}
						{layout !== 'area' && openTopics.length > 0 && activeTopics.length === 0 ? (
							<p className="topics-problem topics-dim">Nothing waits on you or an agent.</p>
						) : null}
						{areas.map(group => {
							const inArea =
								layout === 'area'
									? splitWaiting(group.topics, topic => topic.turn.turn)
									: { active: group.topics, waiting: [] }
							return (
								<section key={group.area} className="topics-area" aria-label={group.area}>
									<div className="topics-area-label">{group.area}</div>
									{inArea.active.map(topic => tile(topic))}
									{inArea.waiting.length > 0 ? (
										<section className="topics-area-waiting" aria-label={`${group.area}: waiting on others`}>
											<div className="topics-waiting-label">Waiting on others</div>
											{inArea.waiting.map(topic => tile(topic))}
										</section>
									) : null}
								</section>
							)
						})}
						{layout === 'section' && waitingTopics.length > 0 ? (
							<section className="topics-area topics-waiting" aria-label="Waiting on others">
								<div className="topics-area-label">
									Waiting on others <span className="topics-heading-count">{waitingTopics.length}</span>
								</div>
								{waitingTopics.map(topic => tile(topic, true))}
							</section>
						) : null}
						{layout === 'fold' && waitingTopics.length > 0
							? fold({
									label: waitingLabel(waitingTopics.length),
									name: 'Topics waiting on others',
									shown: waitingShown,
									toggle: () => setWaitingShown(shown => !shown),
									attention: 0,
									detail: waitingWho(waitingTopics.map(topic => topic.turn.text)),
									children: waitingTopics.map(topic => tile(topic)),
								})
							: null}
						{paused.length > 0
							? fold({
									label: pausedLabel(paused.length),
									name: 'Paused topics',
									shown: pausedShown,
									toggle: () => setPausedShown(shown => !shown),
									attention: waiting(paused),
									children: paused.map(topic => tile(topic)),
								})
							: null}
						{closed.length > 0
							? fold({
									label: closedLabel(closed.length),
									name: 'Closed topics',
									shown: closedShown,
									toggle: () => setClosedShown(shown => !shown),
									attention: 0,
									children: closed.map(topic => tile(topic)),
								})
							: null}
					</div>
					{openSummary ? (
						<TopicPage
							key={openSummary.slug}
							summary={openSummary}
							service={service}
							now={now}
							mod={mod}
							onClose={close}
						/>
					) : null}
				</section>
			</TopicHistoryEntryContext.Provider>
		</TopicWaitingLayoutContext.Provider>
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
