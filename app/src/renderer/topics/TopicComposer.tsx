// Jakub's own field on a topic page: he writes what should happen and sends it. Send records it as a history note
// (live event `topic.note`), Save as decision as a decision (`topic.decision`), both as his; the dispatcher wakes on
// either. Where the field sits is D44 (composer-place.ts). The draft lives in memory per topic until it is sent, so
// leaving the page (Back, Esc, another topic) never loses it; a refused send keeps the text and says why. Text the
// daemon would cut (over 1000 characters, more lines than a note / a decision keeps) is refused here first.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { TOPIC_WRITE_LINES, TOPIC_WRITE_MAX, type TopicWriteAs, topicWriteLines } from '../../shared'
import { Btn } from '../button'
import type { TopicComposerPlace } from './composer-place'

/** The counter shows from here on. */
const COUNT_FROM = 800

/** Drafts by topic slug, memory only (never stored, never sent until Jakub sends). */
const drafts = new Map<string, string>()
/**
 * Topics with a send in flight. Module-wide like the drafts: a page closed and reopened during a slow send gets a
 * new component, which must not send the same draft again.
 */
const sending = new Set<string>()

const RECEIPT: Record<TopicWriteAs, string> = {
	note: 'Sent. It is in History as your note.',
	decision: 'Saved under Decisions as yours.',
}

export function TopicComposer({
	slug,
	place,
	mod,
	primary = true,
	onWrite,
}: {
	slug: string
	place: TopicComposerPlace
	mod: 'cmd' | 'ctrl'
	/** Send is the page's filled action; false while another field (an answer) holds it: one primary per surface. */
	primary?: boolean
	/** Records the entry; resolves to an error to show, or null when it is recorded. */
	onWrite(text: string, as: TopicWriteAs): Promise<string | null>
}) {
	const [text, setTextState] = useState(() => drafts.get(slug) ?? '')
	const [open, setOpen] = useState(place !== 'next' || (drafts.get(slug) ?? '') !== '')
	const [busy, setBusy] = useState<TopicWriteAs | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [receipt, setReceipt] = useState<TopicWriteAs | null>(null)
	// Where focus goes once the render after a send or a close has committed (the field, or the `next` opener).
	const [focusTo, setFocusTo] = useState<'field' | 'opener' | null>(null)
	const field = useRef<HTMLTextAreaElement>(null)
	const opener = useRef<HTMLButtonElement>(null)
	const mounted = useRef(true)
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
		}
	}, [])
	const setText = (value: string) => {
		setTextState(value)
		if (value === '') drafts.delete(slug)
		else drafts.set(slug, value)
	}
	// Another topic: its own draft, closed again where the field waits behind a button.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once per topic (slug)
	useEffect(() => {
		const draft = drafts.get(slug) ?? ''
		setTextState(draft)
		setOpen(place !== 'next' || draft !== '')
		setProblem(null)
		setReceipt(null)
	}, [slug])
	useLayoutEffect(() => {
		if (focusTo === null) return
		;(focusTo === 'field' ? field.current : opener.current)?.focus({ preventScroll: true })
		setFocusTo(null)
	}, [focusTo])
	const trimmed = text.trim()
	const lines = topicWriteLines(trimmed)
	// What each action refuses ('' = nothing written yet); null when it can go. The daemon would cut the rest.
	const refusal = (as: TopicWriteAs): string | null =>
		trimmed === ''
			? ''
			: trimmed.length > TOPIC_WRITE_MAX
				? `At most ${TOPIC_WRITE_MAX} characters.`
				: lines > TOPIC_WRITE_LINES[as]
					? `A ${as} keeps at most ${TOPIC_WRITE_LINES[as]} lines.`
					: null
	const send = async (as: TopicWriteAs) => {
		if (sending.has(slug) || refusal(as) !== null) return
		const sentFor = slug
		const sentText = trimmed
		sending.add(sentFor)
		setBusy(as)
		setProblem(null)
		setReceipt(null)
		const error = await onWrite(sentText, as).finally(() => sending.delete(sentFor))
		// Only the text that went leaves the drafts: an edit made meanwhile (on a reopened page) stays.
		if (!error && (drafts.get(sentFor) ?? '').trim() === sentText) drafts.delete(sentFor)
		if (!mounted.current) return
		setBusy(null)
		if (error) {
			setProblem(error)
			setFocusTo('field')
			return
		}
		setTextState(current => (current.trim() === sentText ? '' : current))
		setReceipt(as)
		if (place === 'next') setOpen(false)
		setFocusTo(place === 'next' ? 'opener' : 'field')
	}
	const close = () => {
		setOpen(false)
		setFocusTo('opener')
	}
	const keys = mod === 'cmd' ? '⌘↵' : 'Ctrl+↵'
	const refused = refusal('note') || refusal('decision')
	return (
		<section
			className={open ? 'topics-composer' : 'topics-composer topics-composer-closed'}
			data-place={place}
			data-empty={text === '' ? 'true' : undefined}
			aria-label="What should happen"
		>
			{open ? (
				<div className="topics-composer-inner">
					<textarea
						ref={field}
						className="topics-composer-input"
						aria-label="What should happen"
						placeholder="What should happen next…"
						value={text}
						rows={place === 'bottom' ? 1 : 2}
						// Read-only while sending, never disabled: a disabled field drops focus to the body.
						readOnly={busy !== null}
						aria-busy={busy !== null}
						// biome-ignore lint/a11y/noAutofocus: the field opens on an explicit click (the `next` place only)
						autoFocus={place === 'next'}
						onChange={event => {
							setText(event.target.value)
							if (receipt) setReceipt(null)
						}}
						onKeyDown={event => {
							if (event.key === 'Enter' && (mod === 'cmd' ? event.metaKey : event.ctrlKey)) {
								event.preventDefault()
								void send('note')
							} else if (event.key === 'Escape') {
								// Esc leaves the field first (the draft stays); the next Esc closes the page.
								event.preventDefault()
								event.stopPropagation()
								if (place === 'next' && text === '' && busy === null) close()
								else event.currentTarget.closest<HTMLElement>('.topics-page')?.focus({ preventScroll: true })
							}
						}}
					/>
					<div className="topics-composer-actions">
						{problem ? (
							<span className="topics-answer-problem" role="alert">
								{problem}
							</span>
						) : refused ? (
							<span className={refusal('note') ? 'topics-answer-problem' : 'topics-dim'}>{refused}</span>
						) : trimmed.length >= COUNT_FROM ? (
							<span className="topics-dim">
								{trimmed.length} / {TOPIC_WRITE_MAX}
							</span>
						) : (
							<span className="topics-dim">{keys} send</span>
						)}
						{place === 'next' ? (
							<Btn tone="quiet" sm disabled={busy !== null} onClick={close}>
								Cancel
							</Btn>
						) : null}
						<Btn
							tone="quiet"
							sm
							busy={busy === 'decision'}
							disabled={busy !== null || refusal('decision') !== null}
							onClick={() => void send('decision')}
						>
							Save as decision
						</Btn>
						<Btn
							tone={primary ? 'primary' : 'quiet'}
							sm
							busy={busy === 'note'}
							disabled={busy !== null || refusal('note') !== null}
							ariaKeyShortcuts={mod === 'cmd' ? 'Meta+Enter' : 'Control+Enter'}
							onClick={() => void send('note')}
						>
							Send
						</Btn>
					</div>
				</div>
			) : (
				<button
					ref={opener}
					type="button"
					className="topics-inline-btn"
					onClick={() => {
						setOpen(true)
						setReceipt(null)
					}}
				>
					Write what should happen
				</button>
			)}
			{/* Always mounted, so a screen reader hears the receipt when its text appears. */}
			<output className="topics-composer-receipt">{receipt ? RECEIPT[receipt] : ''}</output>
		</section>
	)
}
