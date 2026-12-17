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
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react'
import { createRoot } from 'react-dom/client'
import { questionIdLabel, topicIdLabel } from '../../../../src/topics/topic-id.js'
import type { TopicLinkTarget } from '../../../../src/topics/topic-links.js'
import type { TopicWriteAs } from '../../shared'
import type {
	TopicDetail,
	TopicEvent,
	TopicFindHit,
	TopicFindResult,
	TopicQuestion,
	TopicStatus,
	TopicSummary,
	TopicWorktreeTerminal,
} from '../../shared-helm'
import { Btn } from '../button'
import { ColumnSwitch, type ColumnView } from '../column-switch'
import { IconBtn } from '../icon-button'
import { GLYPH } from '../sidebar/ui'
import { AGENTS_UNKNOWN_WORD, TopicAgentLabel, agentsUnknown } from './TopicAgent'
import { type BriefReceipt, BriefTileAction, briefReceiptText, useTopicBriefs } from './TopicBrief'
import { TopicComposer } from './TopicComposer'
import { TopicQA } from './TopicQA'
import { TopicStatusControls } from './TopicStatusActions'
import { TopicReferences, TopicState, TopicText } from './TopicText'
import { TopicVisualsContext, useTopicVisuals } from './TopicVisuals'
import { readDecisionsOpen, writeDecisionsOpen } from './fold-memory'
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
	topicsByArea,
	waitingWords,
} from './model'
import type { TopicRevealResult, TopicsService } from './services'
import { resolveTopicLink } from './topic-link'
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
	/** Review fixtures only: the search holding this text on first render. */
	initialQuery?: string
	/** mountTopics: hands the column's "go to search" to the window's ⌘K (left-column.ts). */
	registerSearch?(focusSearch: (() => void) | null): void
	/** Review fixtures only: the open topic page shows its first image in the lightbox, or a live page expanded. */
	initialVisual?: 'lightbox' | 'expanded'
	/** Review fixtures only: every live page shows its unreachable state at once. */
	unreachablePages?: boolean
	/** mountTopics: hands the column's "open this topic link" to terminal links and helm://topic/… (renderer.ts). */
	registerOpenLink?(openLink: ((target: TopicLinkTarget) => void) | null): void
}

/** How long typing settles before the daemon is asked (it answers in a few ms; this only spares keystrokes). */
const FIND_DELAY_MS = 120

/** A found question's first line on its tile. */
function firstLine(text: string): string {
	return topicPlainText(text).split('\n', 1)[0] ?? ''
}

const FOUND_STATE: Record<TopicQuestion['state'], string> = { open: '', answered: 'answered', dropped: 'dropped' }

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
	brief,
	id,
	found,
}: {
	topic: TopicSummary
	now: number
	selected: boolean
	onOpen(): void
	/** "Brief me"'s last receipt for this topic (§9 ruling 144), shown as one line under the meta. */
	brief?: BriefReceipt | undefined
	/** Its readable id `HELM·7` (§9 ruling 145), first in the meta line. */
	id: string
	/** The question a search found it by: shown under the next step. */
	found?: TopicFindHit['question']
}) {
	const counts = tileCounts(topic)
	const working = topic.live.worktrees.filter(worktree => worktree.working).length
	const questions = questionsForYou(counts.questions)
	// A topic waiting on others says on whom (§9 ruling 142): there is nothing for Jakub to do but know it.
	const waiting = topic.status === 'active' && topic.turn.turn === 'others' ? waitingWords(topic.turn.text) : ''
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
			{topic.next && !found ? <span className="topics-tile-next">{topicPlainText(topic.next)}</span> : null}
			{found ? (
				<span className="topics-tile-found">
					<span className="topics-id">{questionIdLabel(found.id)}</span> {firstLine(found.text)}
					{FOUND_STATE[found.state] ? <span className="topics-dim"> · {FOUND_STATE[found.state]}</span> : null}
				</span>
			) : null}
			<span className="topics-tile-meta">
				{id ? <span className="topics-id">{id}</span> : null}
				{waiting ? <span data-meta="waiting">{waiting}</span> : null}
				{questions ? (
					<span data-meta="questions" data-attention="true">
						{questions}
					</span>
				) : null}
				<span className="topics-tile-age">{age(topic.updatedAt, now)}</span>
			</span>
			{brief ? (
				<span
					className="topics-tile-brief-receipt"
					data-problem={brief.phase === 'problem' ? 'true' : undefined}
					aria-live="polite"
					title={briefReceiptText(brief)}
				>
					{briefReceiptText(brief)}
				</span>
			) : null}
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

/**
 * A section heading that folds its section (History, §9 ruling 141; Decisions, §9 ruling 136): a quiet dim row,
 * `› Decisions 16`, the heading as a button with `aria-expanded`, controlling the body region it names.
 */
function FoldHeading({
	title,
	count,
	open,
	controls,
	onToggle,
}: {
	title: string
	count: number
	open: boolean
	controls?: string
	onToggle(): void
}) {
	return (
		<h3 className="topics-heading">
			<button
				type="button"
				className="topics-fold-entry"
				aria-expanded={open}
				aria-controls={controls}
				onClick={onToggle}
			>
				<span className="topics-closed-chevron" aria-hidden="true" data-open={open || undefined}>
					{GLYPH.chevronRight}
				</span>
				<span>{title}</span> <span className="topics-heading-count">{count}</span>
			</button>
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
	onOpenChange,
}: {
	question: TopicQuestion
	mod: 'cmd' | 'ctrl'
	onAnswer(text: string): Promise<string | null>
	/** An open answer field holds the page's one primary action (the composer's Send goes quiet meanwhile). */
	onOpenChange?(open: boolean): void
}) {
	const [open, setOpen] = useState(false)
	useEffect(() => {
		if (!open) return
		onOpenChange?.(true)
		return () => onOpenChange?.(false)
	}, [open, onOpenChange])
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
	onAnswerOpen,
	links,
	found,
	visualsFor,
}: {
	questions: readonly TopicQuestion[]
	now: number
	mod: 'cmd' | 'ctrl'
	links: TopicLinks
	onAnswer?(question: TopicQuestion, text: string): Promise<string | null>
	onAnswerOpen?(open: boolean): void
	/** The question a search opened the page for: marked and scrolled to. */
	found?: number | null
	/** A question's visuals (TopicVisuals.tsx), beside it on a wide page, under it on a narrow one (§9 ruling 147). */
	visualsFor?(questionId: number): ReactNode
}) {
	return (
		<ol className="topics-questions">
			{questions.map(question => {
				const visuals = visualsFor?.(question.id) ?? null
				return (
					<li
						key={question.id}
						className="topics-question"
						data-for={question.for}
						data-question={question.id}
						data-found={found === question.id ? 'true' : undefined}
						data-visuals={visuals ? 'beside' : undefined}
					>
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
							<span className="topics-id">{questionIdLabel(question)}</span>
							{[question.source, question.askedBy, age(question.askedAt, now)]
								.filter(Boolean)
								.map(part => ` · ${part}`)
								.join('')}
							{onAnswer ? (
								<>
									{' · '}
									<AnswerField
										question={question}
										mod={mod}
										onAnswer={text => onAnswer(question, text)}
										onOpenChange={onAnswerOpen}
									/>
								</>
							) : null}
						</span>
						{/* After its meta (and Answer): the question reads whole before what it shows. */}
						{visuals}
					</li>
				)
			})}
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

type LiveWorktree = TopicDetail['live']['worktrees'][number]

/** It sits in a column that means Jakub and no agent works in it: its agent waits for him. */
export function worktreeWaits(worktree: LiveWorktree): boolean {
	return worktree.columnTurn === 'jakub' && !worktree.working
}

/**
 * Under a worktree whose agent waits for Jakub: what the agent last said in its terminal (Markdown, its
 * end when long), else that it waits; and Show in Okena, which focuses that terminal (never types). The
 * tile's `You: 1 worktree` always has its reason here.
 */
function WorktreeAgent({
	worktree,
	links,
	onReveal,
}: {
	worktree: LiveWorktree
	links: TopicLinks
	onReveal(terminal: TopicWorktreeTerminal): Promise<TopicRevealResult>
}) {
	const [problem, setProblem] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const message = worktree.message ?? null
	const terminal = worktree.terminal ?? null
	const reveal = async () => {
		if (!terminal || busy) return
		setBusy(true)
		setProblem(null)
		const result = await onReveal(terminal)
		setBusy(false)
		setProblem(result.ok ? (result.note ?? null) : result.detail)
	}
	return (
		<div className="topics-link-agent">
			{message ? (
				<>
					{message.clipped ? <p className="topics-dim">… earlier part in the terminal</p> : null}
					<TopicText text={message.text} className={`${MD} topics-link-message`} links={links} />
				</>
			) : (
				<p className="topics-link-message">
					{terminal ? 'The agent is waiting for you: open its terminal.' : 'The agent is waiting for you in Okena.'}
				</p>
			)}
			{terminal ? (
				<p className="topics-link-actions">
					<button type="button" className="topics-inline-btn" disabled={busy} onClick={() => void reveal()}>
						Show in Okena
					</button>
					{problem ? (
						<output className="topics-dim">
							{' · '}
							{problem}
						</output>
					) : null}
				</p>
			) : null}
		</div>
	)
}

function liveCount(detail: TopicDetail): number {
	return detail.live.worktrees.length + detail.live.pullRequests.length + detail.live.tasks.length
}

function LiveList({
	detail,
	onOpen,
	links,
	onReveal,
}: {
	detail: TopicDetail
	onOpen(url: string): void
	links: TopicLinks
	onReveal(terminal: TopicWorktreeTerminal): Promise<TopicRevealResult>
}) {
	const { worktrees, pullRequests, tasks } = detail.live
	const rows: ReactNode[] = []
	for (const worktree of worktrees)
		rows.push(
			<li
				key={`w-${worktree.branch}-${worktree.name}`}
				className="topics-link"
				data-kind="worktree"
				data-waits={worktreeWaits(worktree) ? 'true' : undefined}
			>
				<span className="topics-link-glyph" aria-hidden="true">
					⎇
				</span>
				<span className="topics-link-label">{worktree.name}</span>
				<WorktreeState worktree={worktree} />
				<span className="topics-link-detail">{[worktree.repo, worktree.branch].filter(Boolean).join(' · ')}</span>
				{worktreeWaits(worktree) ? <WorktreeAgent worktree={worktree} links={links} onReveal={onReveal} /> : null}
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
 * The topic's history, hidden until asked for (§9 ruling 141): a quiet "› History 12" row closes the page and
 * unfolds every entry by day with the filters (All / Decisions / …) in place. Nothing of it shows on load.
 */
function History({
	events,
	now,
	links,
	open,
	onToggle,
}: {
	events: readonly TopicEvent[]
	now: number
	links: TopicLinks
	open: boolean
	onToggle(): void
}) {
	const [filter, setFilter] = useState(0)
	const bodyId = useId()
	if (events.length === 0) return null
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
			className="topics-section topics-history topics-fold"
			data-open={open ? 'true' : undefined}
			aria-label="History"
		>
			<FoldHeading
				title="History"
				count={events.length}
				open={open}
				controls={bodyId}
				onToggle={() => {
					onToggle()
					setFilter(0)
				}}
			/>
			{/* Mounted while folded so the heading's aria-controls always names an element; the rows are not. */}
			<div id={bodyId} hidden={!open}>
				{body}
			</div>
		</section>
	)
}

function TopicPage({
	summary,
	service,
	now,
	mod,
	onClose,
	id,
	found,
	initialVisual,
	unreachablePages,
}: {
	summary: TopicSummary
	service: TopicsService
	now: number
	mod: 'cmd' | 'ctrl'
	onClose(): void
	initialVisual?: 'lightbox' | 'expanded' | undefined
	unreachablePages: boolean
	/** Its readable id `HELM·7` (§9 ruling 145), first in the header's meta line. */
	id: string
	/** The question a search opened it for: marked where it is, or shown first when it is no longer open. */
	found: number | null
}) {
	const [detail, setDetail] = useState<TopicDetail | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [scrolled, setScrolled] = useState(false)
	const [historyOpen, setHistoryOpen] = useState(false)
	// Decisions start folded; an unfolded topic stays so (remembered per topic in localStorage, fold-memory.ts).
	const [decisionsFold, setDecisionsFold] = useState(() => ({
		slug: summary.slug,
		open: readDecisionsOpen(summary.slug),
	}))
	const decisionsId = useId()
	const pageRef = useRef<HTMLElement>(null)
	const slug = summary.slug
	const decisionsOpen = decisionsFold.slug === slug ? decisionsFold.open : readDecisionsOpen(slug)
	const toggleDecisions = () => {
		writeDecisionsOpen(slug, !decisionsOpen)
		setDecisionsFold({ slug, open: !decisionsOpen })
	}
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
	// Closing drops exactly these (the ones on the page); the daemon refuses if another is open by then.
	const openQuestionIds = useMemo(
		() => (shown?.questions ?? []).filter(question => question.state === 'open').map(question => question.id),
		[shown],
	)
	const [pending, setPending] = useState<TopicStatus | 'snooze' | null>(null)
	const [statusProblem, setStatusProblem] = useState<string | null>(null)
	const changing = useRef(false)
	// Answer fields open on this page: while one is, it holds the page's one filled action (§3.1).
	const [openAnswers, setOpenAnswers] = useState(0)
	const answerOpen = useCallback(
		(opened: boolean) => setOpenAnswers(count => Math.max(0, count + (opened ? 1 : -1))),
		[],
	)
	// One change at a time, sent as from the status on screen (main and the daemon refuse a moved topic).
	const setStatus = async (to: TopicStatus | { until: string | null }, dropOpen?: number[]) => {
		const snooze = typeof to === 'object'
		if (changing.current || to === view.status || (snooze && view.status === 'done')) return
		changing.current = true
		setPending(snooze ? 'snooze' : to)
		setStatusProblem(null)
		const result = snooze
			? await service.snooze(slug, to.until, view.status)
			: await service.setStatus(slug, to, view.status, dropOpen)
		changing.current = false
		setPending(null)
		if (result.data) setDetail(result.data)
		else {
			setStatusProblem(
				// A close refused for open questions says which (the page had not read them yet, or one was asked
				// meanwhile); any other 409 is a topic changed elsewhere.
				result.status === 409 && /open question/i.test(result.error ?? '')
					? (result.error ?? 'Not changed.')
					: result.status === 409
						? 'Not changed: the topic changed meanwhile.'
						: (result.error ?? 'Not changed.'),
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
	// Jakub's own note or decision; the page re-reads, so the note joins History and the decision Decisions (its
	// count; the rows show once he unfolds it: a folded section stays folded, Jakub 2026-12-17).
	const write = async (text: string, as: TopicWriteAs): Promise<string | null> => {
		const result = await service.write(slug, text, as)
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
	const reveal = useCallback((terminal: TopicWorktreeTerminal) => service.reveal(terminal), [service])
	// What waits on Jakub and what is live is the page (§9 ruling 136): a section only when it has something. The
	// topic's own links (web links, meetings, vault documents) are not on the page (Jakub 2026-12-17, §9 ruling
	// 132): a question's links stay under it, branches and pull requests are Live.
	const forYou = shown ? openQuestions(shown, 'jakub') : []
	const forOthers = shown ? openQuestions(shown, 'others') : []
	const live = shown !== null && (liveCount(shown) > 0 || shown.live.unavailable.length > 0)
	const decisions = shown?.decisions ?? []
	// Visuals (§9 ruling 147): a question's sit beside it while it is on the page, the rest are the topic's.
	const onPageKey = [...forYou, ...forOthers].map(question => question.id).join(',')
	const onPage = useMemo(() => new Set(onPageKey === '' ? [] : onPageKey.split(',').map(Number)), [onPageKey])
	const visuals = useTopicVisuals({
		detail: shown,
		slug,
		service,
		now,
		pageRef,
		open,
		reload: load,
		onPage,
		unreachablePages,
		...(initialVisual ? { initialVisual } : {}),
	})
	// A found question no longer open (answered or dropped) is nowhere else on the page: it leads it.
	const foundQuestion = found === null ? null : (shown?.questions.find(question => question.id === found) ?? null)
	const foundSection =
		foundQuestion && foundQuestion.state !== 'open' ? (
			<Section key="found" title={`Found ${questionIdLabel(foundQuestion)}`} className="topics-found">
				<div data-question={foundQuestion.id} data-found="true">
					<TopicQA
						question={foundQuestion.text}
						label={foundQuestion.state === 'answered' ? 'Answer' : 'Dropped'}
						footer={[foundQuestion.resolvedBy, foundQuestion.resolvedAt ? dayLabel(foundQuestion.resolvedAt, now) : '']
							.filter(Boolean)
							.join(' · ')}
					>
						<TopicText text={foundQuestion.answer ?? 'No answer recorded.'} className={MD} links={links} />
					</TopicQA>
				</div>
			</Section>
		) : null
	// Once the page has read the topic, the found question comes into view (once per opened question).
	const scrolledTo = useRef<number | null>(null)
	useEffect(() => {
		if (found === null || shown === null || scrolledTo.current === found) return
		const target = pageRef.current?.querySelector<HTMLElement>(`[data-question="${found}"]`)
		if (!target) return
		scrolledTo.current = found
		target.scrollIntoView({ block: 'center' })
	}, [found, shown])
	const forYouSection =
		forYou.length > 0 ? (
			<Section key="for-you" title="For you" count={forYou.length} className="topics-for-you">
				<QuestionList
					questions={forYou}
					now={now}
					mod={mod}
					onAnswer={answer}
					onAnswerOpen={answerOpen}
					links={links}
					found={found}
					visualsFor={visuals.forQuestion}
				/>
			</Section>
		) : null
	const othersSection =
		forOthers.length > 0 ? (
			<Section key="others" title="Waiting on others" count={forOthers.length}>
				<QuestionList
					questions={forOthers}
					now={now}
					mod={mod}
					links={links}
					found={found}
					visualsFor={visuals.forQuestion}
				/>
			</Section>
		) : null
	const liveSection =
		shown && live ? (
			<Section key="live" title="Live" count={liveCount(shown)}>
				<LiveList detail={shown} onOpen={open} links={links} onReveal={reveal} />
			</Section>
		) : null
	// Decisions fold like History (§9 ruling 136, Jakub 2026-12-17): the heading with its count, the rows on a click.
	const decisionsSection =
		decisions.length > 0 ? (
			<section
				key="decisions"
				className="topics-section topics-fold"
				data-open={decisionsOpen ? 'true' : undefined}
				aria-label="Decisions"
			>
				<FoldHeading
					title="Decisions"
					count={decisions.length}
					open={decisionsOpen}
					controls={decisionsId}
					onToggle={toggleDecisions}
				/>
				<div id={decisionsId} hidden={!decisionsOpen}>
					{decisionsOpen ? (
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
					) : null}
				</div>
			</section>
		) : null
	const empty = [foundSection, forYouSection, othersSection, liveSection, decisionsSection, visuals.section].every(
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
					<TopicStatusControls
						status={view.status}
						pending={pending}
						problem={statusProblem}
						onChange={(to, dropOpen) => void setStatus(to, dropOpen)}
						openQuestions={openQuestionIds}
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
						{id ? (
							<>
								<span className="topics-id topics-page-id" title="Topic id: type it in search or helm topic show">
									{id}
								</span>
								<span className="topics-dim"> · </span>
							</>
						) : null}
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
					{/* Jakub's own field under the state and Next (§9 ruling 143). */}
					<TopicComposer
						key={slug}
						slug={slug}
						mod={mod}
						primary={openAnswers === 0}
						onWrite={write}
						onChecked={() => void load()}
					/>
				</header>
				{problem && !shown ? (
					<p className="topics-page-problem" role="alert">
						{problem}
					</p>
				) : null}
				{shown ? (
					<TopicVisualsContext.Provider value={visuals.context}>
						<div className="topics-page-body">
							{foundSection}
							{forYouSection}
							{visuals.section}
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
						/>
						{visuals.overlays}
					</TopicVisualsContext.Provider>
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
	initialQuery = '',
	registerSearch,
	initialVisual,
	unreachablePages = false,
	registerOpenLink,
}: TopicsColumnProps) {
	const state = useSyncExternalStore(service.subscribe, service.getState)
	const briefs = useTopicBriefs(service)
	const dispatcher = state.dispatcher
	const now = useNow(clock)
	const [open, setOpen] = useState<string | null>(initialOpen ?? null)
	const listRef = useRef<HTMLDivElement>(null)
	const topics = state.snapshot?.topics ?? []
	// Search (§9 ruling 145): what is typed, what the daemon found for it, and the question a hit opened the page for.
	const [query, setQuery] = useState(initialQuery)
	const [results, setResults] = useState<TopicFindResult | null>(null)
	const [searchProblem, setSearchProblem] = useState<string | null>(null)
	const [found, setFound] = useState<{ slug: string; question: number } | null>(null)
	const searchRef = useRef<HTMLInputElement>(null)
	const asked = useRef(0)
	const searching = query.trim() !== ''
	// The list changes under a search too (a topic closed, a question answered): ask again then.
	const listVersion = state.at
	// biome-ignore lint/correctness/useExhaustiveDependencies: listVersion re-runs the search when the list changed
	useEffect(() => {
		const text = query.trim()
		const ticket = ++asked.current
		if (text === '') {
			setResults(null)
			setSearchProblem(null)
			return
		}
		const timer = window.setTimeout(() => {
			void service.find(text).then(result => {
				if (ticket !== asked.current) return
				if (result.data) {
					setResults(result.data)
					setSearchProblem(null)
				} else setSearchProblem(result.error ?? 'Search failed.')
			})
		}, FIND_DELAY_MS)
		return () => window.clearTimeout(timer)
	}, [query, service, listVersion])
	const focusSearch = useCallback(() => {
		requestAnimationFrame(() => {
			searchRef.current?.focus()
			searchRef.current?.select()
		})
	}, [])
	useEffect(() => {
		registerSearch?.(focusSearch)
		return () => registerSearch?.(null)
	}, [registerSearch, focusSearch])
	const current = searching && results?.query === query.trim()
	const hits = current ? (results?.hits ?? null) : searching ? (results?.hits ?? null) : null
	// Enter before the daemon answered for what is typed now waits for that answer: the list still showing
	// belongs to the previous text, and its first hit may be another topic.
	const [enterFor, setEnterFor] = useState<string | null>(null)
	// A topic link that could not be opened (unknown topic or question): said at the top of the list.
	const [linkProblem, setLinkProblem] = useState<string | null>(null)
	// Only the latest link counts, and Jakub's own navigation (a tile, a hit, typing) supersedes a link still resolving.
	const linkTicket = useRef(0)
	const openHit = useCallback((hit: TopicFindHit) => {
		linkTicket.current++
		setLinkProblem(null)
		setFound(hit.question ? { slug: hit.slug, question: hit.question.id } : null)
		setOpen(hit.slug)
	}, [])
	// A link (helm://topic/…, `Q205` or `JVS·16` in a terminal): the topic page at the question, like a search hit.
	// A topic the column does not list yet (made since the last poll) opens when the next poll brings it.
	const openLink = useCallback(
		(target: TopicLinkTarget) => {
			const ticket = ++linkTicket.current
			setEnterFor(null)
			void resolveTopicLink(query => service.find(query), target).then(result => {
				if (ticket !== linkTicket.current) return
				if ('problem' in result) {
					setOpen(null)
					setQuery('')
					setLinkProblem(result.problem)
					return
				}
				setLinkProblem(null)
				setFound(result.question === null ? null : { slug: result.slug, question: result.question })
				setOpen(result.slug)
			})
		},
		[service],
	)
	useEffect(() => {
		registerOpenLink?.(openLink)
		return () => registerOpenLink?.(null)
	}, [registerOpenLink, openLink])
	useEffect(() => {
		if (enterFor === null) return
		if (enterFor !== query.trim() || searchProblem) {
			setEnterFor(null)
			return
		}
		if (results?.query !== enterFor) return
		setEnterFor(null)
		const first = results.hits[0]
		if (first) openHit(first)
	}, [enterFor, query, results, searchProblem, openHit])
	const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
		if (event.key === 'Enter') {
			event.preventDefault()
			if (!searching) return
			if (!current) {
				setEnterFor(query.trim())
				return
			}
			const first = hits?.[0]
			if (first) openHit(first)
			return
		}
		if (event.key === 'ArrowDown') {
			event.preventDefault()
			listRef.current?.querySelector<HTMLElement>('.topics-tile')?.focus()
			return
		}
		if (event.key !== 'Escape') return
		// Esc clears the search first; an empty field then behaves as the list (closes a page, leaves the column).
		if (query !== '') {
			event.preventDefault()
			event.stopPropagation()
			setQuery('')
		}
	}
	const { open: openTopics, paused, closed } = useMemo(() => splitPaused(topics), [topics])
	const areas = useMemo(() => topicsByArea(openTopics), [openTopics])
	// Closed topics stay out of the way: folded under "N closed" at the end, never open on load (§9 ruling 135).
	// Paused and snoozed ones too, in their own "N paused" fold above it (§9 ruling 137).
	const [closedShown, setClosedShown] = useState(false)
	const [pausedShown, setPausedShown] = useState(false)
	const tile = (topic: TopicSummary) => {
		const card = (
			<Tile
				key={topic.slug}
				topic={topic}
				now={now}
				id={topicIdLabel(topic)}
				selected={open === topic.slug}
				onOpen={() => {
					linkTicket.current++
					setFound(null)
					setLinkProblem(null)
					setOpen(current => (current === topic.slug ? null : topic.slug))
				}}
				brief={briefs.receipts.get(topic.slug)}
			/>
		)
		// The tile is one button; its hover action sits beside it in the same slot, over the age.
		return (
			<div key={topic.slug} className="topics-tile-slot">
				{card}
				<BriefTileAction
					title={topic.title}
					dispatcher={dispatcher}
					receipt={briefs.receipts.get(topic.slug)}
					onAsk={() => void briefs.ask(topic.slug)}
					onExplain={why => briefs.explain(topic.slug, why)}
				/>
			</div>
		)
	}
	// What waits on Jakub inside a fold shows on its toggle: "? 2" (questions and asks for him).
	const waiting = (group: readonly TopicSummary[]) => group.reduce((sum, topic) => sum + tileCounts(topic).questions, 0)
	const fold = (input: {
		label: string
		name: string
		shown: boolean
		toggle(): void
		attention: number
		children: React.ReactNode
	}) => (
		<section className="topics-area topics-closed" aria-label={input.name}>
			<button type="button" className="topics-closed-toggle" aria-expanded={input.shown} onClick={input.toggle}>
				<span className="topics-closed-chevron" aria-hidden="true" data-open={input.shown || undefined}>
					{GLYPH.chevronRight}
				</span>
				{input.label}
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
		// `/` from the list (not from a field) goes to the search, as in a browser's find.
		const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]')
		if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
			event.preventDefault()
			focusSearch()
			return
		}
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
		// The brief icon beside a tile counts as that tile.
		const active = document.activeElement
		const index = tiles.findIndex(tile => tile === active || tile.closest('.topics-tile-slot')?.contains(active))
		// Up from the first tile goes back to the search field.
		if (index === 0 && event.key === 'ArrowUp' && searchRef.current) {
			searchRef.current.focus()
			return
		}
		const next = event.key === 'ArrowDown' ? Math.min(tiles.length - 1, index + 1) : Math.max(0, index - 1)
		tiles[index === -1 ? 0 : next]?.focus()
	}
	const searchField = (
		<div className="topics-search">
			<input
				ref={searchRef}
				className="input topics-search-input"
				type="search"
				value={query}
				placeholder="Find: HELM·7, Q187 or words"
				aria-label="Find a topic"
				aria-keyshortcuts="Meta+K /"
				spellCheck={false}
				autoComplete="off"
				onChange={event => {
					linkTicket.current++
					setLinkProblem(null)
					setQuery(event.target.value)
				}}
				onKeyDown={onSearchKey}
			/>
			{query === '' ? (
				<span className="topics-search-key" aria-hidden="true">
					{mod === 'cmd' ? '⌘K' : 'Ctrl K'}
				</span>
			) : null}
		</div>
	)
	const searchList = hits ? (
		<section className="topics-area topics-results" aria-label="Search results">
			<div className="topics-area-label" aria-live="polite">
				{hits.length === 0
					? `Nothing matches “${query.trim()}”`
					: hits.length === 1
						? '1 found'
						: `${hits.length} found`}
			</div>
			{hits.length === 0 ? (
				<p className="topics-problem topics-dim">Try its id, a question’s number (Q187) or a word from its title.</p>
			) : null}
			{hits.map(hit => {
				const topic = topics.find(item => item.slug === hit.slug)
				return topic ? (
					<Tile
						key={hit.slug}
						topic={topic}
						now={now}
						id={topicIdLabel(topic)}
						found={hit.question}
						selected={open === topic.slug}
						onOpen={() => openHit(hit)}
					/>
				) : null
			})}
		</section>
	) : searchProblem ? (
		<p className="topics-problem">{searchProblem}</p>
	) : (
		<p className="topics-problem topics-dim">Searching…</p>
	)
	return (
		<section className="signals topics" aria-label="Topics" tabIndex={-1} onKeyDown={onListKey}>
			<header className="signals-title">
				<ColumnSwitch active="topics" onSwitch={onSwitchColumn} />
				<span className="topics-title-fill" />
				<IconBtn label="Settings" className="signals-settings" onClick={onOpenSettings}>
					{GLYPH.settings}
				</IconBtn>
			</header>
			{searchField}
			<div className="signals-scroll topics-list" ref={listRef}>
				{searching ? searchList : null}
				{searching ? null : (
					<>
						{linkProblem ? (
							<p className="topics-problem" role="alert">
								{linkProblem}
							</p>
						) : null}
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
						{areas.map(group => {
							// Topics waiting on others close their own area under a dim label (§9 ruling 142): Jakub can do
							// nothing about them until their turn changes, which brings them back up by itself.
							const inArea = splitWaiting(group.topics, topic => topic.turn.turn)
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
					</>
				)}
			</div>
			{openSummary ? (
				<TopicPage
					key={openSummary.slug}
					summary={openSummary}
					service={service}
					now={now}
					mod={mod}
					onClose={close}
					id={topicIdLabel(openSummary)}
					found={found?.slug === openSummary.slug ? found.question : null}
					initialVisual={openSummary.slug === initialOpen ? initialVisual : undefined}
					unreachablePages={unreachablePages}
				/>
			) : null}
		</section>
	)
}

export interface MountedTopics {
	focus(): void
	/** ⌘K: the search field, with its text selected. */
	focusSearch(): void
	/** A topic link: the topic page at the question, or why it could not be opened. */
	openLink(target: TopicLinkTarget): void
	dispose(): void
}

export function mountTopics(host: HTMLElement, props: TopicsColumnProps): MountedTopics {
	const root = createRoot(host)
	let search: (() => void) | null = null
	let link: ((target: TopicLinkTarget) => void) | null = null
	// A link that arrives before the column rendered (a cold start from helm://topic/…) waits for it.
	let pendingLink: TopicLinkTarget | null = null
	root.render(
		<TopicsColumn
			{...props}
			registerSearch={focus => {
				search = focus
			}}
			registerOpenLink={open => {
				link = open
				if (open && pendingLink) {
					const target = pendingLink
					pendingLink = null
					open(target)
				}
			}}
		/>,
	)
	return {
		focusSearch() {
			search?.()
		},
		openLink(target) {
			if (link) link(target)
			else pendingLink = target
		},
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
