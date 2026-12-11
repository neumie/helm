// One Signals thread opened on the phone: a pushed page with Back, the answer capsule at its bottom
// (D28 A, §9 ruling 126). All agent text is untrusted: its body is bounded Markdown through the shared
// safe renderer (signals/signal-markdown.ts, the topic page's look), its title plain words; the only
// `href`s are URLs written in it that pass the one link rule; a link whose label reads as another
// address stays text, and every link has its address as the tooltip.
// Every write goes through the one `RemoteSignalsController` admission.
import { type Ref, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RemoteSignalThread } from '../../../../src/remote/signals-protocol.js'
import { Btn } from '../button.js'
import { GLYPH, IconBtn } from '../sidebar/ui.js'
import { signalMarkdown } from '../signals/signal-markdown.js'
import { RemoteArrow } from './RemoteArrow.js'
import { SignalText } from './SignalText.js'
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
	const text = thread.body === null ? '' : signalBody(thread.body)
	// Polls rerender the page; the body is lexed again only when it changes.
	const body = useMemo(() => signalMarkdown(text, 'remote-topic-md', 'anchor'), [text])
	if (thread.body === null) return thread.source === 'agent' && reading ? <p className="remote-note">Reading…</p> : null
	return body ? <div className="remote-signal-body">{body}</div> : null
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
}: {
	thread: RemoteSignalThread
	state: RemoteSignalsState
	controller: RemoteSignalsController
	onDone?: () => void
}) {
	if (thread.state === 'done' || !state.canAnswer) return null
	const write = state.writes.get(thread.id)
	const busy = write?.kind === 'done' && write.status === 'sending'
	return (
		<Btn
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

function AnswerCapsule({ thread, answer }: { thread: RemoteSignalThread; answer: ReturnType<typeof useSignalAnswer> }) {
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

/** A pushed page with Back, the answer capsule at its bottom and Done in the header. */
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
					<h3 className="remote-signal-title">
						{thread.source === 'agent' ? (
							<SignalText text={signalLine(thread.title, 300)} plain />
						) : (
							signalLine(thread.title, 300)
						)}
					</h3>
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

/** The desktop split from 800px: nothing chosen yet. */
export function RemoteSignalPagePlaceholder() {
	return (
		<section className="remote-empty remote-signal-unselected">
			<h2>Choose a signal</h2>
			<p>Answer an agent, or close what you have dealt with.</p>
		</section>
	)
}
