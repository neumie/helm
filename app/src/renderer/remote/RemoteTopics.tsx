// The Topics destination of Helm Remote (docs/remote/topics-v1.md; D29 phone B): one filled tile per
// topic grouped by area, a tile opens the topic as a pushed page with Back: what waits on Jakub and what is
// live first (§9 ruling 136), the history hidden until asked for (D42); from 800px the tiles are a 320px column and the open topic sits beside them, like Signals
// (§9 ruling 126). Topic text is untrusted Markdown, rendered by the desktop's one component
// (topics/TopicText.tsx over safe-markdown.ts): explicit elements only, no HTML or images, links only
// credential-free http(s) and plain mailto: in a new tab with no opener or referrer; tiles show the
// next step's words only. Answering and Close / Pause / Resume / Reopen go through the one
// `RemoteTopicsController` admission; closed topics fold under "N closed" at the end of the list.
import {
	type MutableRefObject,
	type Ref,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import type { RemoteTopicDetail, RemoteTopicSummary } from '../../../../src/remote/topics-protocol.js'
import {
	TOPIC_WRITE_COUNT_FROM,
	TOPIC_WRITE_MAX,
	type TopicWriteKind,
	topicWriteLength,
	topicWriteRefusal,
} from '../../../../src/topics/write-rules.js'
import { Btn } from '../button.js'
import { GLYPH, IconBtn } from '../sidebar/ui.js'
import { AGENTS_UNKNOWN_WORD, TopicAgentLabel, agentsUnknown } from '../topics/TopicAgent.js'
import { TopicQA } from '../topics/TopicQA.js'
import { TopicStatusControls } from '../topics/TopicStatusActions.js'
import { TopicReferences, TopicState, TopicText } from '../topics/TopicText.js'
import { withDecisionsOpen } from '../topics/fold-memory.js'
import {
	STATUS_WORD,
	closedLabel,
	decisionMeta,
	pausedLabel,
	pausedWord,
	questionReferenceItems,
	questionsForYou,
	snoozeDay,
	splitWaiting,
	waitingWords,
} from '../topics/model.js'
import { topicPlainText } from '../topics/topic-markdown.js'
import { RemoteNavigationTrigger } from './RemoteNavigationMenu.js'
import {
	type OpenVisual,
	type RemoteImageVisual,
	RemoteQuestionVisuals,
	RemoteTopicLightbox,
	RemoteTopicVisuals,
	splitRemoteTopicVisuals,
} from './RemoteTopicVisuals.js'
import {
	type RemoteTopicsController,
	type RemoteTopicsState,
	TOPIC_ANSWER_MAX,
	TOPIC_EVENT_GLYPH,
	TOPIC_EVENT_WORD,
	TOPIC_HISTORY_FILTERS,
	TOPIC_TURN_GLYPH,
	TOPIC_TURN_WORD,
	remoteTopicHistory,
	remoteTopicsByArea,
	topicAge,
	topicAnswerKey,
	topicClock,
	topicDay,
	topicWriteKey,
} from './topics-controller.js'

/**
 * The pushed page's history entry carries `<per-mount owner>:<push sequence>` under this key, the
 * same rule as `SIGNAL_HISTORY_KEY`: only the exact token this component pushed last is its own.
 */
export const TOPIC_HISTORY_KEY = '__helmRemoteTopic'

/** Called by the workspace when it leaves Topics: true when the page's own entry is on top. */
export type TopicsHistoryLeave = MutableRefObject<(() => boolean) | null>

/** The class of every Markdown field on the topic page (remote.css). */
const MD = 'remote-topic-md'

const entryOnTop = (token: string | null): boolean => token !== null && history.state?.[TOPIC_HISTORY_KEY] === token

function useNow(intervalMs: number): number {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs)
		return () => clearInterval(timer)
	}, [intervalMs])
	return now
}

function TurnGlyph({ turn }: { turn: RemoteTopicSummary['turn'] }) {
	return (
		<span className="remote-topic-turn-glyph" data-turn={turn} aria-hidden="true">
			{TOPIC_TURN_GLYPH[turn]}
		</span>
	)
}

function Tile({
	topic,
	now,
	open,
	onOpen,
}: {
	topic: RemoteTopicSummary
	now: number
	open: boolean
	onOpen: (slug: string) => void
}) {
	const questions = questionsForYou(topic.questions)
	// A topic waiting on others says on whom (§9 ruling 142).
	const waiting = topic.status === 'active' && topic.turn === 'others' ? waitingWords(topic.turnText) : ''
	const age = topicAge(topic.updatedAt, now)
	const unknown = topic.status === 'active' && agentsUnknown(topic.turn, topic.turnText)
	const label = [
		topic.title,
		topic.status === 'paused'
			? pausedWord(topic)
			: topic.status !== 'active'
				? STATUS_WORD[topic.status]
				: topic.turn === 'agent' || unknown
					? topic.turnText
					: `${TOPIC_TURN_WORD[topic.turn]}'s move`,
		topic.next,
		waiting,
		questions,
		`updated ${age === 'now' ? 'just now' : `${age} ago`}`,
	]
		.filter(Boolean)
		.join(', ')
	return (
		<li>
			<button
				type="button"
				className="remote-topic-tile"
				data-topic-tile={topic.slug}
				data-turn={topic.turn}
				data-status={topic.status === 'active' ? undefined : topic.status}
				aria-current={open ? 'true' : undefined}
				aria-label={label}
				onClick={() => onOpen(topic.slug)}
			>
				<span className="remote-topic-tile-head">
					<span className="remote-topic-tile-title">{topic.title}</span>
					{topic.status === 'active' ? (
						<TopicAgentLabel
							turn={topic.turn}
							text={unknown ? AGENTS_UNKNOWN_WORD : TOPIC_TURN_WORD[topic.turn]}
							title={topic.turnText}
							working={topic.turn === 'agent' && topic.working > 0}
							glyph={<TurnGlyph turn={topic.turn} />}
							className="remote-topic-tile-turn"
						/>
					) : (
						<span className="remote-topic-tile-turn" data-turn={topic.turn}>
							{topic.status === 'paused' && topic.snoozedUntil
								? `Until ${snoozeDay(topic.snoozedUntil)}`
								: STATUS_WORD[topic.status]}
						</span>
					)}
				</span>
				{topic.next && <span className="remote-topic-tile-next">{topicPlainText(topic.next)}</span>}
				<span className="remote-topic-tile-meta">
					{waiting && <span data-meta="waiting">{waiting}</span>}
					{questions && (
						<span data-meta="questions" data-attention="true">
							{questions}
						</span>
					)}
					<span className="remote-topic-tile-age">{age}</span>
				</span>
			</button>
		</li>
	)
}

function StatusNote({ state }: { state: RemoteTopicsState }) {
	if (state.status === 'loading') return <p className="remote-note remote-topic-status">Reading topics…</p>
	if (state.status === 'unavailable')
		return <p className="remote-note remote-topic-status">Topics are unavailable. Helm on your Mac did not answer.</p>
	if (state.status === 'access-ended')
		return <p className="remote-note remote-topic-status">This device no longer has access to Topics.</p>
	if (state.stale)
		return <p className="remote-note remote-topic-status">Not updated: Helm on your Mac did not answer. Retrying.</p>
	return null
}

function TopicList({
	state,
	now,
	open,
	onOpen,
	headingRef,
	onOpenNavigation,
}: {
	state: RemoteTopicsState
	now: number
	open: string | null
	onOpen: (slug: string) => void
	headingRef: Ref<HTMLHeadingElement>
	onOpenNavigation: () => void
}) {
	const response = state.response
	const listed = response ? response.topics.filter(topic => topic.status !== 'paused') : []
	const paused = response ? response.topics.filter(topic => topic.status === 'paused') : []
	const groups = remoteTopicsByArea(listed)
	const closed = response?.closed ?? []
	const closedCount = Math.max(response?.closedCount ?? 0, closed.length)
	// Closed topics fold under "N closed" (§9 ruling 135); a closed topic that is open stays reachable.
	// Paused and snoozed ones fold under "N paused" above it (§9 ruling 137); what waits on Jakub there shows on it.
	const [closedShown, setClosedShown] = useState(false)
	const [pausedShown, setPausedShown] = useState(false)
	const pausedQuestions = paused.reduce((sum, topic) => sum + topic.questions, 0)
	return (
		<div className="remote-topics-list">
			<header className="remote-navigation-header">
				<RemoteNavigationTrigger onOpen={onOpenNavigation} />
				<h2 ref={headingRef} tabIndex={-1}>
					Topics
				</h2>
			</header>
			<div className="remote-topics-scroll">
				<div className="remote-topics-measure">
					<StatusNote state={state} />
					{response && response.topics.length === 0 && (
						<p className="remote-note remote-topic-status">No topics. The dispatcher adds them with helm topic add.</p>
					)}
					{groups.map(group => {
						// Topics waiting on others close their own area under a dim label (§9 ruling 142); the turn is
						// live, so they come back up by themselves.
						const inArea = splitWaiting(group.topics, topic => topic.turn)
						return (
							<section key={group.area} className="remote-topic-area" aria-label={group.area}>
								<h3 className="remote-section-heading">{group.area}</h3>
								<ul className="remote-topic-tiles">
									{inArea.active.map(topic => (
										<Tile key={topic.slug} topic={topic} now={now} open={open === topic.slug} onOpen={onOpen} />
									))}
								</ul>
								{inArea.waiting.length > 0 && (
									<>
										<p className="remote-topic-waiting-label">Waiting on others</p>
										<ul className="remote-topic-tiles" aria-label={`${group.area}: waiting on others`}>
											{inArea.waiting.map(topic => (
												<Tile key={topic.slug} topic={topic} now={now} open={open === topic.slug} onOpen={onOpen} />
											))}
										</ul>
									</>
								)}
							</section>
						)
					})}
					{response && response.omitted > 0 && (
						<p className="remote-note remote-topic-status">{response.omitted} not shown. The rest are on your Mac.</p>
					)}
					{paused.length > 0 && (
						<section className="remote-topic-area remote-topic-closed remote-topic-paused" aria-label="Paused topics">
							<button
								type="button"
								className="remote-topic-closed-toggle"
								aria-expanded={pausedShown}
								onClick={() => setPausedShown(shown => !shown)}
							>
								<span className="remote-topic-closed-chevron" aria-hidden="true" data-open={pausedShown || undefined}>
									{GLYPH.chevronRight}
								</span>
								{pausedLabel(paused.length)}
								{pausedQuestions > 0 && (
									<span className="remote-topic-fold-attention">{questionsForYou(pausedQuestions)}</span>
								)}
							</button>
							{pausedShown && (
								<ul className="remote-topic-tiles">
									{paused.map(topic => (
										<Tile key={topic.slug} topic={topic} now={now} open={open === topic.slug} onOpen={onOpen} />
									))}
								</ul>
							)}
						</section>
					)}
					{closedCount > 0 && (
						<section className="remote-topic-area remote-topic-closed" aria-label="Closed topics">
							<button
								type="button"
								className="remote-topic-closed-toggle"
								aria-expanded={closedShown}
								onClick={() => setClosedShown(shown => !shown)}
							>
								<span className="remote-topic-closed-chevron" aria-hidden="true" data-open={closedShown || undefined}>
									{GLYPH.chevronRight}
								</span>
								{closedLabel(closedCount)}
							</button>
							{closedShown && (
								<ul className="remote-topic-tiles">
									{closed.map(topic => (
										<Tile key={topic.slug} topic={topic} now={now} open={open === topic.slug} onOpen={onOpen} />
									))}
								</ul>
							)}
							{closedShown && closedCount > closed.length && (
								<p className="remote-note remote-topic-status">
									{closedCount - closed.length} older not shown. They are on your Mac.
								</p>
							)}
						</section>
					)}
				</div>
			</div>
		</div>
	)
}

function Answer({
	topic,
	questionId,
	state,
	controller,
	onOpenChange,
}: {
	topic: RemoteTopicDetail
	questionId: number
	state: RemoteTopicsState
	controller: RemoteTopicsController
	/** Tells the page an answer field holds the page's primary action (Jakub's own field's Send goes quiet). */
	onOpenChange?(open: boolean): void
}) {
	const key = topicAnswerKey(topic.slug, questionId)
	const [opened, setOpened] = useState(() => controller.draft(key) !== '')
	const [text, setText] = useState(() => controller.draft(key))
	const field = useRef<HTMLTextAreaElement>(null)
	const opener = useRef<HTMLButtonElement>(null)
	const answer = state.answers.get(key)
	const sending = answer?.status === 'sending'
	const blocked = sending || answer?.status === 'unknown'
	useLayoutEffect(() => {
		if (opened) field.current?.focus({ preventScroll: false })
	}, [opened])
	const shown = opened && state.canAnswer
	useEffect(() => {
		if (!shown) return
		onOpenChange?.(true)
		return () => onOpenChange?.(false)
	}, [shown, onOpenChange])
	if (!state.canAnswer) return null
	// Not confirmed is never retried by itself: once Jakub has checked the topic he may answer again.
	const checkedAgain =
		answer?.status === 'unknown' ? (
			<Btn tone="quiet" sm onClick={() => controller.clearAnswer(topic.slug, questionId)}>
				Answer again
			</Btn>
		) : null
	function send() {
		if (blocked || text.trim() === '') return
		void controller.answer(topic.slug, questionId, text)
	}
	if (!opened)
		return (
			<div className="remote-topic-answer-row">
				<Btn ref={opener} tone="quiet" sm onClick={() => setOpened(true)}>
					Answer
				</Btn>
				{answer && answer.status !== 'sending' && (
					<output className="remote-topic-answer-note" data-status={answer.status}>
						{answer.message}
					</output>
				)}
				{checkedAgain}
			</div>
		)
	return (
		<div className="remote-topic-answer">
			<label className="sr-only" htmlFor={`topic-answer-${key}`}>
				Your answer
			</label>
			<textarea
				id={`topic-answer-${key}`}
				ref={field}
				rows={3}
				maxLength={TOPIC_ANSWER_MAX}
				value={text}
				readOnly={sending}
				onChange={event => {
					setText(event.target.value)
					controller.setDraft(key, event.target.value)
					if (answer?.status === 'failed') controller.clearAnswer(topic.slug, questionId)
				}}
				onKeyDown={event => {
					if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
						event.preventDefault()
						send()
					}
				}}
			/>
			<div className="remote-topic-answer-actions">
				{answer && (
					<output className="remote-topic-answer-note" data-status={answer.status}>
						{answer.message}
					</output>
				)}
				{checkedAgain}
				<Btn
					tone="quiet"
					sm
					disabled={sending}
					onClick={() => {
						setOpened(false)
						requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
					}}
				>
					Cancel
				</Btn>
				<Btn tone="primary" sm disabled={blocked || text.trim() === ''} onClick={send}>
					{sending ? 'Sending…' : 'Send'}
				</Btn>
			</div>
		</div>
	)
}

/**
 * Jakub's own field on the topic page, under the state and Next (§9 ruling 143), as the desktop's: what should
 * happen, sent as his history note (`topic.note`) or saved as his decision (`topic.decision`). The draft stays per
 * topic in the controller until the text that went is recorded; text the daemon would cut is refused here, a refusal
 * keeps the text and says why, a not-confirmed write is never sent again until Jakub checks the history.
 */
function TopicWriter({
	topic,
	state,
	controller,
	primary,
}: {
	topic: RemoteTopicDetail
	state: RemoteTopicsState
	controller: RemoteTopicsController
	primary: boolean
}) {
	const key = topicWriteKey(topic.slug)
	const [text, setText] = useState(() => controller.draft(key))
	const field = useRef<HTMLTextAreaElement>(null)
	const write = state.writes.get(topic.slug)
	const sending = write?.status === 'sending'
	const blocked = sending || write?.status === 'unknown'
	// The recorded text leaves the field; an edit made while sending stays.
	useEffect(() => {
		if (write?.status === 'sent') setText(controller.draft(key))
	}, [write?.status, controller, key])
	// Once a send ends, focus goes back to the field (the buttons were disabled, which drops focus to the body), unless
	// Jakub has put it somewhere else meanwhile.
	const section = useRef<HTMLElement>(null)
	const wasSending = useRef(sending)
	useLayoutEffect(() => {
		const ended = wasSending.current && !sending
		wasSending.current = sending
		if (!ended) return
		const active = document.activeElement
		if (active === null || active === document.body || section.current?.contains(active))
			field.current?.focus({ preventScroll: true })
	}, [sending])
	if (!state.canAnswer) return null
	const trimmed = text.trim()
	const refusal = (as: TopicWriteKind) => topicWriteRefusal(trimmed, as)
	const length = topicWriteLength(trimmed)
	const send = (as: TopicWriteKind) => {
		if (blocked || refusal(as) !== null) return
		void controller.write(topic.slug, text, as)
	}
	const refused = refusal('note') || refusal('decision')
	const settled = write && write.status !== 'sending' ? write : null
	// The outcome is read from an output that is always there (a live region inserted with its text is often not
	// announced); the refusal or the count show beside it only while there is no outcome.
	const note = (
		<div
			className="remote-topic-answer-note"
			data-status={settled ? settled.status : refusal('note') ? 'failed' : undefined}
		>
			<output>{settled ? settled.message : ''}</output>
			{settled ? null : refused ? (
				<span>{refused}</span>
			) : length >= TOPIC_WRITE_COUNT_FROM ? (
				<span>
					{length} / {TOPIC_WRITE_MAX}
				</span>
			) : null}
		</div>
	)
	return (
		<section ref={section} className="remote-topic-writer" aria-label="What should happen">
			<textarea
				ref={field}
				rows={2}
				aria-label="What should happen"
				placeholder="What should happen next…"
				value={text}
				readOnly={sending}
				aria-busy={sending}
				onChange={event => {
					setText(event.target.value)
					controller.setDraft(key, event.target.value)
					if (write && write.status !== 'sending' && write.status !== 'unknown') controller.clearWrite(topic.slug)
				}}
				onKeyDown={event => {
					if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
						event.preventDefault()
						send('note')
					}
				}}
			/>
			<div className="remote-topic-answer-actions">
				{note}
				{write?.status === 'unknown' ? (
					<Btn
						tone="quiet"
						sm
						onClick={() => {
							// The button leaves once checked: focus goes to the field, not the body.
							field.current?.focus({ preventScroll: true })
							controller.clearWrite(topic.slug)
						}}
					>
						Checked
					</Btn>
				) : null}
				<Btn
					tone="quiet"
					sm
					busy={sending && write?.as === 'decision'}
					disabled={blocked || refusal('decision') !== null}
					onClick={() => send('decision')}
				>
					Save as decision
				</Btn>
				<Btn
					tone={primary ? 'primary' : 'quiet'}
					sm
					busy={sending && write?.as === 'note'}
					disabled={blocked || refusal('note') !== null}
					onClick={() => send('note')}
				>
					Send
				</Btn>
			</div>
		</section>
	)
}

/**
 * A worktree's Okena column in the tile's words (§9 ruling 133): `You` while it sits in Human, `Agent` with the
 * ActivityIndicator while its agent works; other columns by name. The Okena column is the tooltip.
 */
function RemoteWorktreeState({ worktree }: { worktree: RemoteTopicDetail['worktrees'][number] }) {
	const title = worktree.column ? `Okena: ${worktree.column}` : undefined
	if (worktree.working || worktree.attention) {
		const turn = worktree.working ? 'agent' : 'jakub'
		return (
			<>
				{' · '}
				<TopicAgentLabel
					turn={turn}
					text={TOPIC_TURN_WORD[turn]}
					title={title}
					working={worktree.working}
					glyph={<TurnGlyph turn={turn} />}
					className="remote-topic-turn"
				/>
			</>
		)
	}
	return worktree.column ? <span title={title}> · {worktree.column}</span> : null
}

/**
 * Under a worktree whose agent waits for Jakub (sent only while it waits): what the agent last said in its
 * terminal, else that it waits; and Open Okena (the host's `topics.okenaWebUrl`, Okena's web client) when set.
 */
function RemoteWorktreeAgent({
	worktree,
	okenaUrl,
}: {
	worktree: RemoteTopicDetail['worktrees'][number]
	okenaUrl: string | undefined
}) {
	const message = worktree.message ?? null
	return (
		<span className="remote-topic-agent">
			{message ? (
				<>
					{message.clipped ? <span className="remote-topic-dim">… earlier part in the terminal</span> : null}
					<TopicText text={message.text} className={`${MD} remote-topic-agent-message`} links="anchor" />
				</>
			) : (
				<span className="remote-topic-agent-message">The agent is waiting for you: open its terminal.</span>
			)}
			{okenaUrl ? (
				<a href={okenaUrl} target="_blank" rel="noopener noreferrer">
					Open Okena
				</a>
			) : null}
		</span>
	)
}

function Overview({
	topic,
	state,
	controller,
	now,
}: {
	topic: RemoteTopicDetail
	state: RemoteTopicsState
	controller: RemoteTopicsController
	now: number
}) {
	const forYou = topic.questions.filter(question => question.for === 'jakub')
	// Visuals (docs/plans/topics/visuals.md §7): the topic's own after For you, a question's under its text.
	const visuals = splitRemoteTopicVisuals(topic)
	const [viewer, setViewer] = useState<{ items: RemoteImageVisual[]; index: number; opener: HTMLElement } | null>(null)
	const openVisual: OpenVisual = useCallback((items, index, opener) => setViewer({ items, index, opener }), [])
	const retryImage = useCallback((key: string) => controller.retryImage(key), [controller])
	const closeViewer = () => {
		const opener = viewer?.opener
		setViewer(null)
		if (opener?.isConnected) opener.focus({ preventScroll: true })
	}
	const questionVisuals = (id: number) => (
		<RemoteQuestionVisuals
			slug={topic.slug}
			visuals={visuals.byQuestion.get(id)}
			images={state.images}
			onOpen={openVisual}
			onRetry={retryImage}
		/>
	)
	const forOthers = topic.questions.filter(question => question.for === 'others')
	const live = topic.worktrees.length + topic.pullRequests.length + topic.tasks.length
	// The host still sends the topic's web references (`topic.references`); the page shows none (Jakub
	// 2026-12-17, §9 ruling 132): a question's links stay under it.
	// An open answer field holds the page's one primary action; Jakub's own field's Send is quiet meanwhile.
	const [openAnswers, setOpenAnswers] = useState(0)
	const answerOpen = useCallback((open: boolean) => setOpenAnswers(count => Math.max(0, count + (open ? 1 : -1))), [])
	return (
		<>
			{topic.state && <TopicState text={topic.state} className={MD} links="anchor" compactToggle={false} />}
			{(topic.next || topic.waitingOn) && (
				<dl className="remote-topic-facts">
					{topic.next && (
						<>
							<dt>Next</dt>
							<dd>
								<TopicText text={topic.next} className={MD} links="anchor" />
							</dd>
						</>
					)}
					{topic.waitingOn && (
						<>
							<dt>Waiting on</dt>
							<dd>{topic.waitingOn}</dd>
						</>
					)}
				</dl>
			)}
			<TopicWriter topic={topic} state={state} controller={controller} primary={openAnswers === 0} />
			{forYou.length > 0 && (
				<section className="remote-topic-block" aria-label="For you">
					<h3 className="remote-section-heading">
						For you <span className="remote-topic-count">{forYou.length}</span>
					</h3>
					<ul className="remote-topic-questions">
						{forYou.map(question => (
							<li key={question.id} data-question={question.id}>
								<div className="remote-topic-question">
									<span className="remote-topic-question-glyph" aria-hidden="true">
										?
									</span>
									<TopicText text={question.text} className={MD} links="anchor" />
								</div>
								<TopicReferences
									items={questionReferenceItems(question.links)}
									className="remote-topic-question-links"
									links="anchor"
									label="Links for this question"
								/>
								{questionVisuals(question.id)}
								<p className="remote-topic-dim">
									{question.askedBy} · {topicAge(question.askedAt, now)}
									{question.source ? ` · ${question.source}` : ''}
								</p>
								<Answer
									topic={topic}
									questionId={question.id}
									state={state}
									controller={controller}
									onOpenChange={answerOpen}
								/>
							</li>
						))}
					</ul>
				</section>
			)}
			<RemoteTopicVisuals
				slug={topic.slug}
				visuals={visuals.topic}
				images={state.images}
				onOpen={openVisual}
				onRetry={retryImage}
			/>
			{viewer && (
				<RemoteTopicLightbox
					slug={topic.slug}
					items={viewer.items}
					index={viewer.index}
					images={state.images}
					onIndex={index => setViewer(current => (current ? { ...current, index } : current))}
					onClose={closeViewer}
					onRetry={retryImage}
				/>
			)}
			{forOthers.length > 0 && (
				<section className="remote-topic-block" aria-label="Waiting on others">
					<h3 className="remote-section-heading">
						Waiting on others <span className="remote-topic-count">{forOthers.length}</span>
					</h3>
					<ul className="remote-topic-questions">
						{forOthers.map(question => (
							<li key={question.id}>
								<div className="remote-topic-question">
									<span className="remote-topic-dim" aria-hidden="true">
										○
									</span>
									<TopicText text={question.text} className={MD} links="anchor" />
								</div>
								<TopicReferences
									items={questionReferenceItems(question.links)}
									className="remote-topic-question-links"
									links="anchor"
									label="Links for this question"
								/>
								{questionVisuals(question.id)}
								<p className="remote-topic-dim">
									{question.source || question.askedBy} · {topicAge(question.askedAt, now)}
								</p>
							</li>
						))}
					</ul>
				</section>
			)}
			{(live > 0 || topic.unavailable.length > 0) && (
				<section className="remote-topic-block" aria-label="Live">
					<h3 className="remote-section-heading">
						Live <span className="remote-topic-count">{live}</span>
					</h3>
					<ul className="remote-topic-live">
						{topic.worktrees.map(worktree => (
							<li key={`w:${worktree.repo}:${worktree.branch}`}>
								<span className="remote-topic-live-glyph" aria-hidden="true">
									⎇
								</span>
								<span className="remote-topic-live-text">
									{worktree.name || worktree.branch}
									<span className="remote-topic-dim">
										{' '}
										· {worktree.repo}
										<RemoteWorktreeState worktree={worktree} />
									</span>
									{worktree.message !== undefined ? (
										<RemoteWorktreeAgent worktree={worktree} okenaUrl={topic.okenaUrl} />
									) : null}
								</span>
							</li>
						))}
						{topic.pullRequests.map(pr => (
							<li key={pr.url}>
								<span className="remote-topic-live-glyph" aria-hidden="true">
									◇
								</span>
								<span className="remote-topic-live-text">
									<a href={pr.url} target="_blank" rel="noopener noreferrer">
										{pr.repo}#{pr.number}
									</a>{' '}
									{pr.title}
									<span className="remote-topic-dim">
										{pr.draft ? ' · draft' : ''}
										{pr.state && pr.state !== 'open' ? ` · ${pr.state}` : ''}
									</span>
								</span>
							</li>
						))}
						{topic.tasks.map((task, index) => (
							<li key={`t:${index}:${task.title}`}>
								<span className="remote-topic-live-glyph" aria-hidden="true">
									□
								</span>
								<span className="remote-topic-live-text">
									{task.title}
									{task.status && <span className="remote-topic-dim"> · {task.status}</span>}
								</span>
							</li>
						))}
						{topic.unavailable.length > 0 && (
							<li className="remote-topic-dim">Not read this time: {topic.unavailable.join(', ')}</li>
						)}
					</ul>
				</section>
			)}
			{topic.decisions.length > 0 && <RemoteDecisions key={topic.slug} topic={topic} now={now} />}
		</>
	)
}

/**
 * Topics whose Decisions Jakub unfolded, kept while the app stays open: memory only, never stored (a PWA keeps
 * no private data). Bounded like the desktop's list (fold-memory.ts).
 */
let decisionsOpenSlugs: string[] = []

/**
 * Decisions, folded on load (§9 ruling 136, Jakub 2026-12-17): the 44px `› Decisions 16` row, like History's,
 * unfolds the rows; a topic once unfolded stays so while the app is open.
 */
function RemoteDecisions({ topic, now }: { topic: RemoteTopicDetail; now: number }) {
	const [open, setOpen] = useState(() => decisionsOpenSlugs.includes(topic.slug))
	const id = useId()
	const toggle = () => {
		decisionsOpenSlugs = withDecisionsOpen(decisionsOpenSlugs, topic.slug, !open)
		setOpen(!open)
	}
	return (
		<section className="remote-topic-block remote-topic-fold" data-open={open || undefined} aria-label="Decisions">
			<h3 className="remote-section-heading">
				<button
					type="button"
					className="remote-topic-fold-entry"
					aria-expanded={open}
					aria-controls={id}
					onClick={toggle}
				>
					<span className="remote-topic-closed-chevron" aria-hidden="true" data-open={open || undefined}>
						{GLYPH.chevronRight}
					</span>
					Decisions <span className="remote-topic-count">{topic.decisions.length}</span>
				</button>
			</h3>
			<div id={id} hidden={!open}>
				{open && (
					<ul className="remote-topic-decisions">
						{topic.decisions.map((decision, index) => (
							<li key={`${decision.at}:${index}`} className="remote-topic-decision">
								<TopicQA
									question={decision.question ?? ''}
									label="Decision"
									mark="✓"
									footer={decisionMeta(decision, topicDay(decision.at, now))}
								>
									<TopicText text={decision.text} className={MD} links="anchor" />
								</TopicQA>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	)
}

function EventItem({ event, when }: { event: RemoteTopicDetail['events'][number]; when: string }) {
	return (
		<li>
			<span className="remote-topic-event-time">{when}</span>
			<span className="remote-topic-event-glyph" aria-hidden="true">
				{TOPIC_EVENT_GLYPH[event.kind]}
			</span>
			<div className="remote-topic-event-text">
				{/* An answer or a decision with its question (older daemons send no context). */}
				<TopicQA question={event.context ?? ''} label={TOPIC_EVENT_WORD[event.kind]}>
					<TopicText text={event.text} className={MD} links="anchor" />
				</TopicQA>
				<span className="remote-topic-dim">
					{TOPIC_EVENT_WORD[event.kind]}
					{event.source ? ` · ${event.source}` : ''}
				</span>
			</div>
		</li>
	)
}

/**
 * The topic's history, hidden until asked for (§9 ruling 141): a quiet "› History 12" row closes the page and
 * unfolds every day with the filters in place. Nothing of it shows on load.
 */
function History({
	topic,
	now,
	open,
	onToggle,
}: {
	topic: RemoteTopicDetail
	now: number
	open: boolean
	onToggle: () => void
}) {
	const [filter, setFilter] = useState(0)
	const bodyId = useId()
	if (topic.events.length === 0) return null
	const days = open ? remoteTopicHistory(topic.events, filter, now) : []
	return (
		<section
			className="remote-topic-block remote-topic-history remote-topic-fold"
			data-open={open || undefined}
			aria-label="History"
		>
			<h3 className="remote-section-heading">
				<button
					type="button"
					className="remote-topic-fold-entry"
					aria-expanded={open}
					aria-controls={bodyId}
					onClick={() => {
						onToggle()
						setFilter(0)
					}}
				>
					<span className="remote-topic-closed-chevron" aria-hidden="true" data-open={open || undefined}>
						{GLYPH.chevronRight}
					</span>
					History <span className="remote-topic-count">{topic.events.length}</span>
				</button>
			</h3>
			<div id={bodyId} hidden={!open}>
				{open && (
					<>
						<fieldset className="remote-topic-filters" aria-label="Show">
							{TOPIC_HISTORY_FILTERS.map((item, index) => (
								<button
									key={item.label}
									type="button"
									className="remote-topic-filter"
									aria-pressed={filter === index}
									onClick={() => setFilter(index)}
								>
									{item.label}
								</button>
							))}
						</fieldset>
						{days.length === 0 && <p className="remote-note">Nothing here yet.</p>}
						{days.map(day => (
							<section key={day.day} className="remote-topic-day" aria-label={day.day}>
								<h4 className="remote-topic-day-heading">{day.day}</h4>
								<ul className="remote-topic-events">
									{day.events.map(event => (
										<EventItem key={event.id} event={event} when={topicClock(event.at)} />
									))}
								</ul>
							</section>
						))}
					</>
				)}
			</div>
		</section>
	)
}

function TopicPage({
	summary,
	topic,
	error,
	state,
	controller,
	now,
	onBack,
	headingRef,
}: {
	summary: RemoteTopicSummary | null
	topic: RemoteTopicDetail | null
	error: string | null
	state: RemoteTopicsState
	controller: RemoteTopicsController
	now: number
	onBack: () => void
	headingRef: Ref<HTMLHeadingElement>
}) {
	const change = topic ? state.statusChanges.get(topic.slug) : undefined
	const [historyOpen, setHistoryOpen] = useState(false)
	const statusControls = topic ? (
		<TopicStatusControls
			status={topic.status}
			pending={change?.status === 'sending' ? (change.until !== undefined ? 'snooze' : change.to) : null}
			problem={change && change.status !== 'sending' ? change.message : null}
			hidden={!state.canAnswer}
			blocked={change?.status === 'unknown'}
			onChange={(to, dropOpen) => void controller.setStatus(topic.slug, to, undefined, dropOpen)}
			openQuestions={topic.openQuestionIds ?? topic.questions.map(question => question.id)}
			onSnooze={until => void controller.setStatus(topic.slug, 'paused', until)}
			snoozedUntil={topic.snoozedUntil ?? null}
			now={now}
			onAcknowledge={() => controller.clearStatus(topic.slug)}
			className="remote-topic-status-actions"
		/>
	) : null
	const title = topic?.title ?? summary?.title ?? ''
	const turn = topic?.turn ?? summary?.turn ?? 'idle'
	const turnText = topic?.turnText ?? summary?.turnText ?? ''
	return (
		<section className="remote-topic-page" aria-label={title}>
			<header className="remote-topic-page-header">
				<IconBtn className="remote-back" label="Back to topics" onClick={onBack}>
					{GLYPH.back}
				</IconBtn>
				<h2 ref={headingRef} tabIndex={-1}>
					{title}
				</h2>
			</header>
			<div className="remote-topic-page-body">
				<div className="remote-topic-measure">
					<p className="remote-topic-turn-line">
						<TopicAgentLabel
							turn={turn}
							text={turnText || TOPIC_TURN_WORD[turn]}
							working={turn === 'agent' && (topic?.counts.working ?? summary?.working ?? 0) > 0}
							glyph={<TurnGlyph turn={turn} />}
							className="remote-topic-turn"
						/>
						{topic?.status === 'paused' && turnText !== 'Paused' ? (
							<span className="remote-topic-dim"> · Paused</span>
						) : null}
						{topic?.area ? <span className="remote-topic-dim"> · {topic.area}</span> : null}
					</p>
					{statusControls}
					{error && (
						<p className="remote-note remote-topic-error">
							{error}{' '}
							{summary && (
								<Btn tone="ghost" sm onClick={() => controller.retryDetail(summary.slug)}>
									Read again
								</Btn>
							)}
						</p>
					)}
					{topic ? (
						<>
							<Overview topic={topic} state={state} controller={controller} now={now} />
							<History topic={topic} now={now} open={historyOpen} onToggle={() => setHistoryOpen(value => !value)} />
						</>
					) : (
						!error && <p className="remote-note">Reading the topic…</p>
					)}
				</div>
			</div>
		</section>
	)
}

export function RemoteTopics({
	state,
	controller,
	initialTopic,
	onOpenNavigation,
	navigationOpen = false,
	historyLeave,
}: {
	state: RemoteTopicsState
	controller: RemoteTopicsController
	/** Story/test-only: a topic to open once the first list has arrived. */
	initialTopic?: string
	onOpenNavigation: () => void
	/** The navigation drawer is up: Escape belongs to it, never to the page behind it. */
	navigationOpen?: boolean
	historyLeave?: TopicsHistoryLeave
}) {
	const now = useNow(30_000)
	const [open, setOpen] = useState<string | null>(null)
	const openRef = useRef<string | null>(null)
	openRef.current = open
	const root = useRef<HTMLElement>(null)
	const heading = useRef<HTMLHeadingElement>(null)
	const pageHeading = useRef<HTMLHeadingElement>(null)
	const historyOwner = useRef(`topic-${crypto.randomUUID()}`).current
	const pushSequence = useRef(0)
	const pushed = useRef<string | null>(null)

	const focusTile = useCallback((slug: string | null) => {
		requestAnimationFrame(() => {
			const tile = slug === null ? null : root.current?.querySelector<HTMLButtonElement>(`[data-topic-tile="${slug}"]`)
			;(tile ?? heading.current)?.focus({ preventScroll: false })
		})
	}, [])

	const shut = useCallback(
		(prior: string | null) => {
			setOpen(null)
			controller.setOpen(null)
			focusTile(prior)
		},
		[controller, focusTile],
	)

	function openTopic(slug: string) {
		if (!entryOnTop(pushed.current)) {
			const token = `${historyOwner}:${++pushSequence.current}`
			try {
				history.pushState({ ...(history.state ?? {}), [TOPIC_HISTORY_KEY]: token }, '', window.location.href)
				pushed.current = token
			} catch {
				pushed.current = null
			}
		}
		setOpen(slug)
		controller.setOpen(slug)
	}

	function close() {
		const prior = openRef.current
		if (prior === null) return
		if (entryOnTop(pushed.current)) {
			history.back()
			return
		}
		pushed.current = null
		shut(prior)
	}

	// Browser Back closes the page; the entry we pushed is the only one we answer to.
	useEffect(() => {
		const onPopState = (event: PopStateEvent) => {
			if (pushed.current === null) return
			if (event.state?.[TOPIC_HISTORY_KEY] === pushed.current) return
			pushed.current = null
			shut(openRef.current)
		}
		window.addEventListener('popstate', onPopState)
		return () => window.removeEventListener('popstate', onPopState)
	}, [shut])

	// The workspace leaving Topics (drawer) consumes our entry in its own traversal.
	useEffect(() => {
		if (!historyLeave) return
		const leave = () => {
			const onTop = entryOnTop(pushed.current)
			pushed.current = null
			return onTop
		}
		historyLeave.current = leave
		return () => {
			if (historyLeave.current === leave) historyLeave.current = null
		}
	})

	// Unmounted any other way with our entry still on top: drop the key without moving the page.
	useEffect(
		() => () => {
			controller.setOpen(null)
			if (!entryOnTop(pushed.current)) return
			pushed.current = null
			const next = { ...history.state }
			delete next[TOPIC_HISTORY_KEY]
			history.replaceState(next, '', window.location.href)
		},
		[controller],
	)

	// Escape closes the page (registered once; reads the latest values through a ref).
	const escapeState = useRef({ close, navigationOpen })
	escapeState.current = { close, navigationOpen }
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || openRef.current === null) return
			const current = escapeState.current
			if (current.navigationOpen) return
			const target = event.target
			if (target instanceof Element && target.closest('dialog, [role="dialog"], .remote-navigation-scrim')) return
			// An open answer field keeps its own text; Escape there only leaves the field.
			if (target instanceof HTMLTextAreaElement && target.value !== '') return
			event.preventDefault()
			current.close()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [])

	useLayoutEffect(() => {
		if (open !== null) pageHeading.current?.focus({ preventScroll: true })
	}, [open])

	// Story/test only: open a topic once it is listed.
	const initial = useRef(initialTopic)
	useEffect(() => {
		const slug = initial.current
		const listed = (list: readonly RemoteTopicSummary[] | undefined) => list?.some(topic => topic.slug === slug)
		if (slug === undefined || !(listed(state.response?.topics) || listed(state.response?.closed))) return
		initial.current = undefined
		openTopic(slug)
	})

	const summary =
		open === null
			? null
			: (state.response?.topics.find(topic => topic.slug === open) ??
				state.response?.closed?.find(topic => topic.slug === open) ??
				null)
	const detail = open === null ? null : (state.details.get(open) ?? null)
	const error = open === null ? null : (state.detailErrors.get(open) ?? null)

	return (
		<section ref={root} className="remote-topics" aria-label="Topics" data-open={open !== null ? true : undefined}>
			<TopicList
				state={state}
				now={now}
				open={open}
				onOpen={openTopic}
				headingRef={heading}
				onOpenNavigation={onOpenNavigation}
			/>
			{open !== null ? (
				<TopicPage
					key={open}
					summary={summary}
					topic={detail}
					error={error}
					state={state}
					controller={controller}
					now={now}
					onBack={close}
					headingRef={pageHeading}
				/>
			) : (
				<section className="remote-empty remote-topic-unselected">
					<h2>Choose a topic</h2>
					<p>Its state, questions for you, decisions and live work.</p>
				</section>
			)}
		</section>
	)
}
