// One Signals thread opened on the phone, in the three presentations of open decision D28
// (docs/plans/design-system/spec.md § Open decisions): a pushed page (A), an expanded list row
// (B) or a bottom sheet (C). The parts are shared; only the arrangement differs. All agent text is
// untrusted plain text (never Markdown, never an `href`), and every write goes through the one
// `RemoteSignalsController` admission.
import { type ReactNode, type Ref, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RemoteSignalThread } from '../../../../src/remote/signals-protocol.js'
import { Btn } from '../button.js'
import { GLYPH, IconBtn } from '../sidebar/ui.js'
import { RemoteArrow } from './RemoteArrow.js'
import {
	type RemoteSignalsController,
	type RemoteSignalsState,
	SIGNAL_REPLY_MAX,
	type SignalWrite,
	formatSignalAgo,
	isAgentAnswer,
	isAgentAsk,
	kindWord,
	openSignalLink,
	remoteSignalSection,
	safeSignalLink,
	signalBody,
	signalClock,
	signalDoneWord,
	signalLine,
	signalLinkLabel,
	signalPage,
	signalReplyWords,
	signalTime,
} from './signals-controller.js'

/** D28 decides one of these; the pick removes the other two and this type. */
export type SignalsPresentation = 'page' | 'inline' | 'sheet'

interface SignalProps {
	thread: RemoteSignalThread
	state: RemoteSignalsState
	controller: RemoteSignalsController
	now: number
}

/** The dim facts line: what it is, from whom, how old (and its section's own facts). */
function signalFacts(thread: RemoteSignalThread, now: number): string {
	const section = remoteSignalSection(thread, now)
	const parts = [
		isAgentAsk(thread)
			? `Ask from ${signalLine(thread.ref, 80)}`
			: isAgentAnswer(thread)
				? `Answer from ${signalLine(thread.ref, 80)}`
				: `${kindWord(thread)} · ${signalLine(thread.ref, 80)}`,
	]
	if (thread.actor && thread.source !== 'agent') parts.push(signalLine(thread.actor, 80))
	if (section === 'done') parts.push(`done ${signalClock(signalTime(thread.updatedAt))} · ${signalDoneWord(thread)}`)
	else if (section === 'snoozed') {
		const until = signalTime(thread.snoozedUntil)
		parts.push(until ? `snoozed until ${signalClock(until)}` : 'snoozed')
	} else parts.push(formatSignalAgo(now - signalTime(thread.lastActivityAt)))
	if (section === 'managed') parts.push(thread.managedBy ? `managed by ${signalLine(thread.managedBy, 80)}` : 'managed')
	return parts.join(' · ')
}

/** The answer field's draft, mirrored into the controller so it survives closing the thread. */
function useSignalAnswer(thread: RemoteSignalThread, state: RemoteSignalsState, controller: RemoteSignalsController) {
	const id = thread.id
	const [draft, setLocal] = useState(() => controller.draft(id))
	const draftRef = useRef(draft)
	draftRef.current = draft
	const mounted = useRef(true)
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
		}
	}, [])
	const write = state.writes.get(id)
	const blocked = write?.status === 'sending' || write?.status === 'unknown'
	// Helm on the Mac is about to type (or is typing) the answer already given: a second one
	// now could land beside it, so it waits until that one is in (the daemon also refuses a new
	// answer while one is being typed). `unconfirmed` is not in progress: a new answer replaces it.
	const delivering = thread.replyState === 'pending' || thread.replyState === 'sending'
	const answerable = isAgentAsk(thread) && thread.canReply && state.canAnswer && state.canReply
	const setDraft = (text: string) => {
		setLocal(text)
		controller.setDraft(id, text)
	}
	const send = (text: string) => {
		const admitted = controller.reply(id, text)
		if (!admitted) return
		void admitted.then(outcome => {
			if (outcome.status === 'sent' && mounted.current && draftRef.current.trim() === text.trim()) setLocal('')
		})
	}
	return { draft, setDraft, write, blocked, delivering, answerable, send }
}

function SignalBody({ thread, reading }: { thread: RemoteSignalThread; reading: boolean }) {
	if (thread.body === null) return thread.source === 'agent' && reading ? <p className="remote-note">Reading…</p> : null
	const text = signalBody(thread.body)
	return text ? <p className="remote-signal-body">{text}</p> : null
}

function SignalLinks({ thread }: { thread: RemoteSignalThread }) {
	const links = thread.links.map(link => safeSignalLink(link)).filter((link): link is string => link !== null)
	const page = signalPage(thread)
	if (links.length === 0 && !page) return null
	return (
		<div className="remote-signal-links">
			{links.map(link => (
				<button
					key={link}
					type="button"
					className="remote-signal-link"
					title={link}
					onClick={() => openSignalLink(link)}
				>
					{signalLinkLabel(link)}
				</button>
			))}
			{page && (
				<Btn className="remote-signal-open" onClick={() => openSignalLink(page.url)}>
					{page.label}
				</Btn>
			)}
		</div>
	)
}

/** What happened to Jakub's answer, and the latest write's words (`<output>`, announced). */
function SignalReceipt({
	thread,
	write,
	onCheck,
}: { thread: RemoteSignalThread; write: SignalWrite | undefined; onCheck: () => void }) {
	const words = isAgentAsk(thread) ? signalReplyWords(thread) : null
	const failed = write && (write.status === 'failed' || write.status === 'unknown') ? write : null
	const sending = write?.status === 'sending'
	if (!words && !failed && !sending && !(write?.status === 'sent' && write.message)) return null
	return (
		<output
			className="remote-signal-receipt"
			data-status={failed?.status ?? (sending ? 'sending' : 'sent')}
			data-reply={words ? thread.replyState : undefined}
		>
			{thread.reply && words && (
				<span className="remote-signal-given">
					You answered “{signalLine(thread.reply, 160)}”
					{thread.replyAt ? ` · ${signalClock(signalTime(thread.replyAt))}` : ''}
				</span>
			)}
			{words && <span>{words}</span>}
			{sending && <span>{write.kind === 'reply' ? `Sending “${signalLine(write.text ?? '', 80)}”…` : 'Closing…'}</span>}
			{failed && <span className="remote-signal-failure">{failed.message}</span>}
			{failed?.status === 'unknown' && (
				<Btn sm onClick={onCheck}>
					Check again
				</Btn>
			)}
		</output>
	)
}

function doneLabel(thread: RemoteSignalThread): string {
	return isAgentAnswer(thread) ? 'Mark the answer as read' : `Done with ${signalLine(thread.ref, 80)}`
}

/** Done: every open thread can be closed from the phone (an answer once read). */
function DoneButton({
	thread,
	state,
	controller,
	onDone,
	sm,
	block,
	className,
}: {
	thread: RemoteSignalThread
	state: RemoteSignalsState
	controller: RemoteSignalsController
	onDone?: () => void
	sm?: boolean
	block?: boolean
	className?: string
}) {
	if (thread.state === 'done' || !state.canAnswer) return null
	const write = state.writes.get(thread.id)
	const busy = write?.kind === 'done' && write.status === 'sending'
	return (
		<Btn
			sm={sm}
			block={block}
			className={className}
			ariaLabel={doneLabel(thread)}
			busy={busy}
			disabled={write?.status === 'sending' || write?.status === 'unknown'}
			onClick={() => {
				const admitted = controller.done(thread.id)
				if (admitted) void admitted.then(outcome => outcome.status === 'sent' && onDone?.())
			}}
		>
			Done
		</Btn>
	)
}

/** The read-only note in place of answer controls. */
function ReadOnlyNote({ thread, state }: { thread: RemoteSignalThread; state: RemoteSignalsState }) {
	if (state.canAnswer || thread.state === 'done') return null
	return <p className="remote-note">This device can read Signals but not answer them.</p>
}

/** Grows with its text (measured only while it has text) up to the CSS maximum. */
function useAutosize(value: string): Ref<HTMLTextAreaElement> {
	const ref = useRef<HTMLTextAreaElement>(null)
	useLayoutEffect(() => {
		const field = ref.current
		if (!field) return
		field.style.height = ''
		if (value !== '') field.style.height = `${field.scrollHeight}px`
	}, [value])
	return ref
}

function AnswerCapsule({
	thread,
	answer,
	autoFocus,
}: { thread: RemoteSignalThread; answer: ReturnType<typeof useSignalAnswer>; autoFocus?: boolean }) {
	const field = useAutosize(answer.draft)
	const disabled = answer.blocked || answer.delivering
	const ready = answer.draft.trim() !== '' && !disabled
	const fieldId = `remote-signal-answer-${thread.id}`
	return (
		<div className="remote-signal-answer">
			<div
				className={`remote-compose-surface remote-signal-capsule${answer.draft !== '' ? ' remote-compose-open' : ''}`}
			>
				<div className="remote-composer-actions">
					<label className="remote-prompt-field" htmlFor={fieldId}>
						<span className="sr-only">Your answer</span>
						<textarea
							ref={field}
							id={fieldId}
							rows={1}
							maxLength={SIGNAL_REPLY_MAX}
							placeholder={answer.delivering ? 'Wait until it is typed in' : 'Write an answer'}
							value={answer.draft}
							// biome-ignore lint/a11y/noAutofocus: only an explicit open of the answer asks for it.
							autoFocus={autoFocus}
							onChange={event => answer.setDraft(event.target.value)}
							onKeyDown={event => {
								if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && ready) {
									event.preventDefault()
									answer.send(answer.draft)
								}
							}}
						/>
					</label>
					<Btn
						className="remote-send"
						ariaLabel="Send answer"
						tone={ready ? 'primary' : 'quiet'}
						disabled={!ready}
						onClick={() => answer.send(answer.draft)}
					>
						<RemoteArrow direction="up" />
					</Btn>
				</div>
			</div>
		</div>
	)
}

function choicesOf(thread: RemoteSignalThread): string[] {
	return isAgentAsk(thread) ? thread.choices.map(choice => signalLine(choice, 80)).filter(choice => choice !== '') : []
}

// ---------- A · page ----------

/** A · stránka: a pushed page with Back, the answer capsule at its bottom and Done in the header. */
export function RemoteSignalPage({
	thread,
	state,
	controller,
	now,
	onBack,
	headingRef,
}: SignalProps & { onBack: () => void; headingRef: Ref<HTMLHeadingElement> }) {
	const answer = useSignalAnswer(thread, state, controller)
	const choices = choicesOf(thread)
	const headingId = `remote-signal-heading-${thread.id}`
	return (
		<section className="remote-signal-page" aria-labelledby={headingId} data-signal-detail={thread.id}>
			<header className="remote-signal-page-header">
				<IconBtn className="remote-back" label="Back to signals" onClick={onBack}>
					{GLYPH.back}
				</IconBtn>
				<h2 id={headingId} ref={headingRef} tabIndex={-1}>
					{signalLine(thread.ref, 80)}
				</h2>
				<DoneButton thread={thread} state={state} controller={controller} onDone={onBack} />
			</header>
			<div className="remote-signal-page-body">
				<div className="remote-signal-measure">
					<p className="remote-signal-facts">{signalFacts(thread, now)}</p>
					<h3 className="remote-signal-title">{signalLine(thread.title, 300)}</h3>
					{thread.source !== 'agent' && signalLine(thread.head, 300) !== signalLine(thread.title, 300) && (
						<p className="remote-signal-head">{signalLine(thread.head, 300)}</p>
					)}
					<SignalBody thread={thread} reading={!state.details.has(thread.id)} />
					{thread.note && <p className="remote-signal-facts">Note: {signalLine(thread.note, 300)}</p>}
					<SignalLinks thread={thread} />
					{answer.answerable && choices.length > 0 && (
						<fieldset className="remote-signal-choices" aria-label="Quick answers">
							{choices.map(choice => (
								<Btn
									key={choice}
									className="remote-signal-choice"
									disabled={answer.blocked || answer.delivering}
									onClick={() => answer.send(choice)}
								>
									{choice}
								</Btn>
							))}
						</fieldset>
					)}
					<SignalReceipt thread={thread} write={answer.write} onCheck={() => controller.check(thread.id)} />
					<ReadOnlyNote thread={thread} state={state} />
				</div>
			</div>
			{answer.answerable && (
				<footer className="remote-signal-page-composer">
					<AnswerCapsule thread={thread} answer={answer} />
				</footer>
			)}
		</section>
	)
}

/** A on the desktop split: nothing chosen yet. */
export function RemoteSignalPagePlaceholder() {
	return (
		<section className="remote-empty remote-signal-unselected">
			<h2>Choose a signal</h2>
			<p>Answer an agent, or close what you have dealt with.</p>
		</section>
	)
}

// ---------- B · inline ----------

/** B · v seznamu: the row opens in place, its answer right in the list. */
export function RemoteSignalInline({ thread, state, controller, now, id }: SignalProps & { id: string }) {
	const answer = useSignalAnswer(thread, state, controller)
	const choices = choicesOf(thread)
	const field = useAutosize(answer.draft)
	const disabled = answer.blocked || answer.delivering
	const ready = answer.draft.trim() !== '' && !disabled
	return (
		<div className="remote-signal-inline" id={id} data-signal-detail={thread.id}>
			<p className="remote-signal-facts">{signalFacts(thread, now)}</p>
			{thread.source !== 'agent' && <p className="remote-signal-head">{signalLine(thread.head, 300)}</p>}
			<SignalBody thread={thread} reading={!state.details.has(thread.id)} />
			{thread.note && <p className="remote-signal-facts">Note: {signalLine(thread.note, 300)}</p>}
			<SignalLinks thread={thread} />
			{answer.answerable && choices.length > 0 && (
				<fieldset className="remote-signal-choices remote-signal-choices-wrap" aria-label="Quick answers">
					{choices.map(choice => (
						<Btn key={choice} sm disabled={disabled} onClick={() => answer.send(choice)}>
							{choice}
						</Btn>
					))}
				</fieldset>
			)}
			<SignalReceipt thread={thread} write={answer.write} onCheck={() => controller.check(thread.id)} />
			<ReadOnlyNote thread={thread} state={state} />
			<div className="remote-signal-inline-actions">
				{answer.answerable && (
					<label className="remote-signal-inline-field remote-signal-answer" htmlFor={`${id}-answer`}>
						<span className="sr-only">Your answer</span>
						<textarea
							ref={field}
							id={`${id}-answer`}
							rows={1}
							maxLength={SIGNAL_REPLY_MAX}
							placeholder={answer.delivering ? 'Wait until it is typed in' : 'Write an answer'}
							value={answer.draft}
							onChange={event => answer.setDraft(event.target.value)}
						/>
					</label>
				)}
				{answer.answerable && (
					<Btn sm tone={ready ? 'primary' : 'quiet'} disabled={!ready} onClick={() => answer.send(answer.draft)}>
						Send
					</Btn>
				)}
				<DoneButton thread={thread} state={state} controller={controller} sm />
			</div>
		</div>
	)
}

// ---------- C · sheet ----------

/** C · list a sheet: the list stays; the thread opens in a bottom sheet over it. */
export function RemoteSignalSheet({
	thread,
	state,
	controller,
	now,
	onClose,
	onRestoreFocus,
}: SignalProps & { onClose: () => void; onRestoreFocus: () => void }) {
	const answer = useSignalAnswer(thread, state, controller)
	const choices = choicesOf(thread)
	const scrim = useRef<HTMLDivElement>(null)
	const surface = useRef<HTMLDivElement>(null)
	const callbacks = useRef({ onClose, onRestoreFocus })
	callbacks.current = { onClose, onRestoreFocus }
	const headingId = `remote-signal-sheet-${thread.id}`
	useLayoutEffect(() => {
		const root = scrim.current
		if (!root) return
		// The sheet lives inside the Signals panel: fence every sibling along its ancestor path.
		const background = new Map<HTMLElement, boolean>()
		for (let node: HTMLElement | null = root; node?.parentElement; node = node.parentElement) {
			for (const sibling of node.parentElement.children) {
				if (sibling === node || !(sibling instanceof HTMLElement)) continue
				background.set(sibling, sibling.inert)
				sibling.inert = true
			}
		}
		const key = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault()
				event.stopImmediatePropagation()
				callbacks.current.onClose()
			} else if (event.key === 'Tab') {
				const controls = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled)')]
				const first = controls[0]
				const last = controls.at(-1)
				const active = document.activeElement
				const inside = controls.some(control => control === active)
				if (event.shiftKey && (active === first || !inside)) {
					event.preventDefault()
					last?.focus()
				} else if (!event.shiftKey && (active === last || !inside)) {
					event.preventDefault()
					first?.focus()
				}
			}
		}
		window.addEventListener('keydown', key, true)
		surface.current?.focus({ preventScroll: true })
		return () => {
			const active = document.activeElement
			const owned = active === document.body || root.contains(active)
			window.removeEventListener('keydown', key, true)
			for (const [node, inert] of background) node.inert = inert
			if (owned) callbacks.current.onRestoreFocus()
		}
	}, [])
	const disabled = answer.blocked || answer.delivering
	return (
		<div className="remote-sheet-scrim remote-signal-sheet-scrim" ref={scrim}>
			<button type="button" className="remote-sheet-dismiss" aria-label="Close signal" onClick={onClose} />
			<div
				ref={surface}
				className="remote-sheet remote-signal-sheet"
				// biome-ignore lint/a11y/useSemanticElements: the in-tree sheet owns focus containment and sibling inertness explicitly, like RemoteChoiceSheet.
				role="dialog"
				aria-modal="true"
				aria-labelledby={headingId}
				tabIndex={-1}
				data-signal-detail={thread.id}
			>
				<header className="remote-signal-sheet-header">
					<h2 id={headingId} className="remote-sheet-title">
						{signalLine(thread.ref, 80)}
					</h2>
					<IconBtn label="Close signal" onClick={onClose}>
						{GLYPH.close}
					</IconBtn>
				</header>
				<div className="remote-signal-sheet-body">
					<p className="remote-signal-facts">{signalFacts(thread, now)}</p>
					<h3 className="remote-signal-title">{signalLine(thread.title, 300)}</h3>
					{thread.source !== 'agent' && signalLine(thread.head, 300) !== signalLine(thread.title, 300) && (
						<p className="remote-signal-head">{signalLine(thread.head, 300)}</p>
					)}
					<SignalBody thread={thread} reading={!state.details.has(thread.id)} />
					{thread.note && <p className="remote-signal-facts">Note: {signalLine(thread.note, 300)}</p>}
					<SignalLinks thread={thread} />
					<SignalReceipt thread={thread} write={answer.write} onCheck={() => controller.check(thread.id)} />
					<ReadOnlyNote thread={thread} state={state} />
				</div>
				{answer.answerable && choices.length > 0 && (
					<fieldset className="remote-sheet-options remote-signal-sheet-choices" aria-label="Quick answers">
						{choices.map(choice => (
							<button
								key={choice}
								type="button"
								className="remote-sheet-option"
								disabled={disabled}
								onClick={() => answer.send(choice)}
							>
								<span className="remote-sheet-option-label">{choice}</span>
							</button>
						))}
					</fieldset>
				)}
				{answer.answerable && <AnswerCapsule thread={thread} answer={answer} />}
				<SheetFooter>
					<DoneButton thread={thread} state={state} controller={controller} onDone={onClose} block />
				</SheetFooter>
			</div>
		</div>
	)
}

function SheetFooter({ children }: { children: ReactNode }) {
	return <footer className="remote-signal-sheet-footer">{children}</footer>
}
