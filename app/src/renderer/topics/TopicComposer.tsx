// Jakub's own field on a topic page: he writes what should happen and sends it. Send records it as a history note
// (live event `topic.note`), Save as decision as a decision (`topic.decision`), both as his; the dispatcher wakes on
// either. Where the field sits is D44 (composer-place.ts). The draft lives in memory per topic until it is sent, so
// leaving the page (Back, Esc, another topic) never loses it; a refused send keeps the text and says why.
import { useEffect, useRef, useState } from 'react'
import { TOPIC_WRITE_MAX, type TopicWriteAs } from '../../shared'
import { Btn } from '../button'
import type { TopicComposerPlace } from './composer-place'

/** The counter shows from here on. */
const COUNT_FROM = 800

/** Drafts by topic slug, memory only (never stored, never sent until Jakub sends). */
const drafts = new Map<string, string>()

const RECEIPT: Record<TopicWriteAs, string> = {
	note: 'Sent. It is in History as your note.',
	decision: 'Saved under Decisions as yours.',
}

export function TopicComposer({
	slug,
	place,
	mod,
	onWrite,
}: {
	slug: string
	place: TopicComposerPlace
	mod: 'cmd' | 'ctrl'
	/** Records the entry; resolves to an error to show, or null when it is recorded. */
	onWrite(text: string, as: TopicWriteAs): Promise<string | null>
}) {
	const [text, setTextState] = useState(() => drafts.get(slug) ?? '')
	const [open, setOpen] = useState(place !== 'next' || (drafts.get(slug) ?? '') !== '')
	const [busy, setBusy] = useState<TopicWriteAs | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [receipt, setReceipt] = useState<TopicWriteAs | null>(null)
	const inFlight = useRef(false)
	const field = useRef<HTMLTextAreaElement>(null)
	const opener = useRef<HTMLButtonElement>(null)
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
	const trimmed = text.trim()
	const tooLong = trimmed.length > TOPIC_WRITE_MAX
	const send = async (as: TopicWriteAs) => {
		if (inFlight.current || trimmed === '' || tooLong) return
		inFlight.current = true
		setBusy(as)
		setProblem(null)
		setReceipt(null)
		const sentFor = slug
		const error = await onWrite(trimmed, as)
		inFlight.current = false
		setBusy(null)
		if (error) {
			setProblem(error)
			return
		}
		drafts.delete(sentFor)
		setTextState('')
		setReceipt(as)
		if (place === 'next') {
			setOpen(false)
			opener.current?.focus({ preventScroll: true })
		} else field.current?.focus({ preventScroll: true })
	}
	const keys = mod === 'cmd' ? '⌘↵' : 'Ctrl+↵'
	const receiptLine = receipt ? <output className="topics-composer-receipt">{RECEIPT[receipt]}</output> : null
	if (!open)
		return (
			<div className="topics-composer topics-composer-closed" data-place={place}>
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
				{receiptLine}
			</div>
		)
	return (
		<section
			className="topics-composer"
			data-place={place}
			data-empty={text === '' ? 'true' : undefined}
			aria-label="What should happen"
		>
			<div className="topics-composer-inner">
				<textarea
					ref={field}
					className="topics-composer-input"
					aria-label="What should happen"
					placeholder="What should happen next…"
					value={text}
					rows={place === 'bottom' ? 1 : 2}
					disabled={busy !== null}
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
							if (place === 'next' && text === '') {
								setOpen(false)
								window.requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
							} else event.currentTarget.closest<HTMLElement>('.topics-page')?.focus({ preventScroll: true })
						}
					}}
				/>
				<div className="topics-composer-actions">
					{problem ? (
						<span className="topics-answer-problem" role="alert">
							{problem}
						</span>
					) : trimmed.length >= COUNT_FROM ? (
						<span className={tooLong ? 'topics-answer-problem' : 'topics-dim'}>
							{trimmed.length} / {TOPIC_WRITE_MAX}
						</span>
					) : (
						<span className="topics-dim">{keys} send</span>
					)}
					{place === 'next' ? (
						<Btn
							tone="quiet"
							sm
							disabled={busy !== null}
							onClick={() => {
								setOpen(false)
								window.requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
							}}
						>
							Cancel
						</Btn>
					) : null}
					<Btn
						tone="quiet"
						sm
						busy={busy === 'decision'}
						disabled={busy !== null || trimmed === '' || tooLong}
						onClick={() => void send('decision')}
					>
						Save as decision
					</Btn>
					<Btn
						tone="primary"
						sm
						busy={busy === 'note'}
						disabled={busy !== null || trimmed === '' || tooLong}
						ariaKeyShortcuts={mod === 'cmd' ? 'Meta+Enter' : 'Control+Enter'}
						onClick={() => void send('note')}
					>
						Send
					</Btn>
				</div>
				{receiptLine}
			</div>
		</section>
	)
}
