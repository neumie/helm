// The Signals destination of Helm Remote (docs/remote/signals-v1.md): Jakub's inbox on the phone,
// in the sections of the desktop column (design-system §3.25). How a thread opens is open
// decision D28 (`SignalsPresentation`); everything else is shared.
import { type MutableRefObject, type Ref, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { type RemoteSignalThread, SIGNALS_DONE_MAX } from '../../../../src/remote/signals-protocol.js'
import { GLYPH, IconBtn } from '../sidebar/ui.js'
import { RemoteNavigationTrigger } from './RemoteNavigationMenu.js'
import {
	RemoteSignalInline,
	RemoteSignalPage,
	RemoteSignalPagePlaceholder,
	RemoteSignalSheet,
	type SignalsPresentation,
} from './RemoteSignalsDetail.js'
import {
	type RemoteSignalsController,
	type RemoteSignalsState,
	SIGNAL_GLYPH,
	isAgentAnswer,
	remoteHealthLines,
	remoteNeedsYouCount,
	remoteRestingWords,
	remoteSignalSections,
	signalCountText,
	signalDoneWord,
	signalLine,
	signalPreview,
	signalRowAge,
} from './signals-controller.js'

export type { SignalsPresentation } from './RemoteSignalsDetail.js'

/**
 * The pushed page's history entry (A) carries `<per-mount owner>:<push sequence>` under this key.
 * Only the exact token this component pushed last is its own: a stale entry reached through
 * Forward is never mistaken for the open page (the same idea as `REMOTE_HISTORY_KEY`).
 */
export const SIGNAL_HISTORY_KEY = '__helmRemoteSignal'

/**
 * Called by the workspace when it leaves Signals: true when the page's own entry is on top. The
 * page then forgets it, and the caller consumes it in the same traversal as its own Back.
 */
export type SignalsHistoryLeave = MutableRefObject<(() => boolean) | null>

const entryOnTop = (token: string | null): boolean => token !== null && history.state?.[SIGNAL_HISTORY_KEY] === token

/** A new thread's glyph takes its kind's colour; a seen one stays dim (§3.25: colour on glyphs only). */
const GLYPH_TONE: Record<RemoteSignalThread['kind'], 'warn' | 'accent' | 'danger'> = {
	review: 'warn',
	mail: 'warn',
	ask: 'warn',
	dm: 'warn',
	comments: 'accent',
	mention: 'accent',
	thread: 'accent',
	answer: 'accent',
	sentry: 'danger',
	ci: 'danger',
}

function useNow(intervalMs: number): number {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs)
		return () => clearInterval(timer)
	}, [intervalMs])
	return now
}

function rowLabel(thread: RemoteSignalThread, age: string, done: boolean): string {
	const parts = [signalLine(thread.ref, 80), signalLine(thread.title, 300)]
	if (thread.state === 'new') parts.unshift('New')
	if (isAgentAnswer(thread)) parts.unshift('Answer')
	if (done) parts.push(signalDoneWord(thread))
	parts.push(age)
	return parts.join(', ')
}

function SignalRowContent({ thread, now, done }: { thread: RemoteSignalThread; now: number; done: boolean }) {
	const age = signalRowAge(thread, now)
	const preview = signalPreview(thread)
	return (
		<>
			<span
				className="remote-signal-glyph"
				data-tone={thread.state === 'new' && !done ? GLYPH_TONE[thread.kind] : undefined}
				aria-hidden="true"
			>
				{SIGNAL_GLYPH[thread.kind]}
			</span>
			<span className="remote-signal-row-text">
				<span className="remote-signal-row-ref">
					{signalLine(thread.ref, 80)}
					{done && <span className="remote-signal-row-reason"> · {signalDoneWord(thread)}</span>}
				</span>
				<span className="remote-signal-row-title">{signalLine(thread.title, 300)}</span>
				{preview && <span className="remote-signal-row-preview">{preview}</span>}
			</span>
			<span className="remote-signal-row-age" data-receipt={age.receipt || undefined}>
				{age.text}
			</span>
		</>
	)
}

interface ListProps {
	state: RemoteSignalsState
	controller: RemoteSignalsController
	presentation: SignalsPresentation
	now: number
	open: number | null
	onOpen: (id: number) => void
}

function SignalRow({
	thread,
	state,
	controller,
	presentation,
	now,
	open,
	onOpen,
	done,
}: ListProps & {
	thread: RemoteSignalThread
	done: boolean
}) {
	const age = signalRowAge(thread, now)
	const expanded = presentation === 'inline' && open === thread.id
	const panelId = `remote-signal-inline-${thread.id}`
	return (
		<li className="remote-signal-entry" data-open={expanded || undefined}>
			<button
				type="button"
				className="remote-signal-row"
				data-signal-row={thread.id}
				aria-current={presentation === 'page' && open === thread.id ? 'true' : undefined}
				aria-expanded={presentation === 'inline' ? expanded : undefined}
				aria-controls={expanded ? panelId : undefined}
				aria-label={rowLabel(thread, age.text, done)}
				onClick={() => onOpen(thread.id)}
			>
				<SignalRowContent thread={thread} now={now} done={done} />
			</button>
			{expanded && (
				<RemoteSignalInline
					id={panelId}
					thread={controller.thread(thread.id) ?? thread}
					state={state}
					controller={controller}
					now={now}
				/>
			)}
		</li>
	)
}

function Section({
	title,
	count,
	threads,
	done = false,
	...props
}: ListProps & { title: string; count?: string; threads: readonly RemoteSignalThread[]; done?: boolean }) {
	if (threads.length === 0) return null
	return (
		<section className="remote-signal-section" aria-label={title}>
			<h3 className="remote-section-heading">
				{title}
				{count !== undefined && <span className="remote-signal-section-count">{count}</span>}
			</h3>
			<ul className="remote-signal-list">
				{threads.map(thread => (
					<SignalRow key={thread.id} thread={thread} done={done} {...props} />
				))}
			</ul>
		</section>
	)
}

function StatusNote({ state }: { state: RemoteSignalsState }) {
	if (state.status === 'loading') return <p className="remote-note remote-signal-status">Reading signals…</p>
	if (state.status === 'unavailable')
		return <p className="remote-note remote-signal-status">Signals are unavailable. Helm on your Mac did not answer.</p>
	if (state.status === 'access-ended')
		return <p className="remote-note remote-signal-status">This device no longer has access to Signals.</p>
	if (state.stale)
		return <p className="remote-note remote-signal-status">Not updated: Helm on your Mac did not answer. Retrying.</p>
	return null
}

/**
 * The list: Needs you, Managed, Snoozed, then one `Done today N` line that opens the done list in
 * place of the others (as `D` does on the desktop).
 */
function SignalList({
	showDone,
	onShowDone,
	headingRef,
	onOpenNavigation,
	...props
}: ListProps & {
	showDone: boolean
	onShowDone: (show: boolean) => void
	headingRef: Ref<HTMLHeadingElement>
	onOpenNavigation: () => void
}) {
	const { state, now } = props
	const response = state.response
	const sections = remoteSignalSections(state.threads, now)
	const health = response ? remoteHealthLines(response.sources) : []
	const listed = sections.needs.length + sections.managed.length + sections.snoozed.length
	const resting = response ? remoteRestingWords(response.sources) : null
	// Counts come from the served rows only; when the host left some out, say "at least".
	const openOmitted = (response?.omitted ?? 0) > 0
	const doneCapped = sections.done.length >= SIGNALS_DONE_MAX
	const doneCount = signalCountText(sections.done.length, doneCapped)
	return (
		<div className="remote-signals-list" data-showing={showDone ? 'done' : 'open'}>
			<header className="remote-navigation-header">
				{showDone ? (
					<IconBtn className="remote-back" label="Back to signals" onClick={() => onShowDone(false)}>
						{GLYPH.back}
					</IconBtn>
				) : (
					<RemoteNavigationTrigger onOpen={onOpenNavigation} />
				)}
				<h2 ref={headingRef} tabIndex={-1}>
					{showDone ? 'Done today' : 'Signals'}
				</h2>
			</header>
			<div className="remote-signals-scroll">
				<div className="remote-signals-measure">
					<StatusNote state={state} />
					{!showDone && health.length > 0 && (
						<ul className="remote-signal-health">
							{health.map(line => (
								<li key={line} className="remote-note">
									<span className="remote-signal-health-glyph" aria-hidden="true">
										!
									</span>
									{line}
								</li>
							))}
						</ul>
					)}
					{showDone ? (
						sections.done.length > 0 ? (
							<>
								<Section {...props} title="Done today" threads={sections.done} done />
								{doneCapped && (
									<p className="remote-note remote-signal-status">
										The first {sections.done.length} are shown. The rest are on your Mac.
									</p>
								)}
							</>
						) : (
							<p className="remote-note remote-signal-status">Nothing done today yet.</p>
						)
					) : (
						<>
							<Section
								{...props}
								title="Needs you"
								count={signalCountText(remoteNeedsYouCount(state.threads, now), openOmitted)}
								threads={sections.needs}
							/>
							<Section {...props} title="Managed" threads={sections.managed} />
							<Section {...props} title="Snoozed" threads={sections.snoozed} />
							{response && response.omitted > 0 && (
								<p className="remote-note remote-signal-status">
									{response.omitted} not shown. The rest are on your Mac.
								</p>
							)}
							{response && listed === 0 && resting && (
								<div className="remote-signal-resting">
									<p className="remote-signal-resting-title">{resting.title}</p>
									<p className="remote-note">{resting.detail}</p>
								</div>
							)}
							{response && (
								<button
									type="button"
									className="remote-signal-done-line"
									onClick={() => onShowDone(true)}
									disabled={sections.done.length === 0}
								>
									Done today {doneCount}
								</button>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	)
}

export function RemoteSignals({
	state,
	controller,
	presentation = 'page',
	initialThread,
	onOpenNavigation,
	navigationOpen = false,
	historyLeave,
}: {
	state: RemoteSignalsState
	controller: RemoteSignalsController
	/** Proposal-only (D28): the pick keeps one presentation and removes this prop. */
	presentation?: SignalsPresentation
	/** Story/test-only: a thread to open once the first list has arrived. */
	initialThread?: number
	onOpenNavigation: () => void
	/** The navigation drawer is up: Escape belongs to it, never to the thread behind it. */
	navigationOpen?: boolean
	historyLeave?: SignalsHistoryLeave
}) {
	const now = useNow(30_000)
	const [open, setOpen] = useState<number | null>(null)
	const openRef = useRef<number | null>(null)
	openRef.current = open
	const [showDone, setShowDone] = useState(false)
	const root = useRef<HTMLElement>(null)
	const heading = useRef<HTMLHeadingElement>(null)
	const pageHeading = useRef<HTMLHeadingElement>(null)
	// The token of the entry this component pushed last (A), or null when it owns none.
	const historyOwner = useRef(`signal-${crypto.randomUUID()}`).current
	const pushSequence = useRef(0)
	const pushed = useRef<string | null>(null)
	const restore = useRef<number | null>(null)

	const focusRow = useCallback((id: number | null) => {
		requestAnimationFrame(() => {
			const row = id === null ? null : root.current?.querySelector<HTMLButtonElement>(`[data-signal-row="${id}"]`)
			;(row ?? heading.current)?.focus({ preventScroll: false })
		})
	}, [])

	function openThread(id: number) {
		if (presentation === 'inline' && openRef.current === id) {
			setOpen(null)
			return
		}
		if (presentation === 'page' && !entryOnTop(pushed.current)) {
			const token = `${historyOwner}:${++pushSequence.current}`
			try {
				history.pushState({ ...(history.state ?? {}), [SIGNAL_HISTORY_KEY]: token }, '', window.location.href)
				pushed.current = token
			} catch {
				pushed.current = null
			}
		}
		restore.current = id
		setOpen(id)
		controller.open(id)
	}

	function close() {
		const prior = openRef.current
		if (prior === null) return
		if (presentation === 'page' && entryOnTop(pushed.current)) {
			history.back()
			return
		}
		pushed.current = null
		setOpen(null)
		focusRow(prior)
	}

	// Browser Back closes the page (A); the entry we pushed is the only one we answer to.
	useEffect(() => {
		if (presentation !== 'page') return
		const onPopState = (event: PopStateEvent) => {
			if (pushed.current === null) return
			// Still on our own entry (Forward back onto it); any other entry, including an older
			// one of ours, means the page has gone.
			if (event.state?.[SIGNAL_HISTORY_KEY] === pushed.current) return
			pushed.current = null
			const prior = openRef.current
			setOpen(null)
			focusRow(prior)
		}
		window.addEventListener('popstate', onPopState)
		return () => window.removeEventListener('popstate', onPopState)
	}, [presentation, focusRow])

	// The workspace leaving Signals (drawer) consumes our entry in its own traversal; we only
	// forget it here so neither our popstate nor our unmount touches it again.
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
			if (!entryOnTop(pushed.current)) return
			pushed.current = null
			const next = { ...history.state }
			delete next[SIGNAL_HISTORY_KEY]
			history.replaceState(next, '', window.location.href)
		},
		[],
	)

	// Escape: the page (A) and the open row (B) close; the sheet (C) handles its own. Registered
	// once (reading the latest values through a ref), so its order among window listeners is fixed.
	const escapeState = useRef({ close, presentation, navigationOpen })
	escapeState.current = { close, presentation, navigationOpen }
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || openRef.current === null) return
			const current = escapeState.current
			if (current.presentation === 'sheet' || current.navigationOpen) return
			const target = event.target
			if (target instanceof Element && target.closest('dialog, [role="dialog"], .remote-navigation-scrim')) return
			event.preventDefault()
			current.close()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [])

	// A pushed page takes the heading; the list keeps reading position underneath it.
	useLayoutEffect(() => {
		if (presentation === 'page' && open !== null) pageHeading.current?.focus({ preventScroll: true })
	}, [presentation, open])

	// Story/test only: open a thread once it is listed.
	const initial = useRef(initialThread)
	useEffect(() => {
		const id = initial.current
		if (id === undefined || !state.threads.some(thread => thread.id === id)) return
		initial.current = undefined
		openThread(id)
	})

	// A thread that left the list (closed elsewhere, or gone) stays open from its last copy.
	const thread = open === null ? null : controller.thread(open)
	const count = remoteNeedsYouCount(state.threads, now)

	return (
		<section
			ref={root}
			className="remote-signals"
			aria-label="Signals"
			data-presentation={presentation}
			data-open={open !== null && presentation === 'page' ? true : undefined}
			data-count={count}
		>
			<SignalList
				state={state}
				controller={controller}
				presentation={presentation}
				now={now}
				open={open}
				onOpen={openThread}
				showDone={showDone}
				onShowDone={show => {
					setShowDone(show)
					requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
				}}
				headingRef={heading}
				onOpenNavigation={onOpenNavigation}
			/>
			{presentation === 'page' &&
				(thread ? (
					<RemoteSignalPage
						key={thread.id}
						thread={thread}
						state={state}
						controller={controller}
						now={now}
						onBack={close}
						headingRef={pageHeading}
					/>
				) : (
					<RemoteSignalPagePlaceholder />
				))}
			{presentation === 'sheet' && thread && (
				<RemoteSignalSheet
					key={thread.id}
					thread={thread}
					state={state}
					controller={controller}
					now={now}
					onClose={() => setOpen(null)}
					onRestoreFocus={() => focusRow(restore.current)}
				/>
			)}
		</section>
	)
}
