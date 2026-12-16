// Jakub's own field on a topic page, under the state and Next (§9 ruling 143): he writes what should happen and sends
// it. Send records it as a history note (live event `topic.note`), Save as decision as a decision (`topic.decision`),
// both as his; the dispatcher wakes on either. The draft lives in memory per topic until it is sent, so leaving the
// page (Back, Esc, another topic) never loses it; a refused send keeps the text and says why. Text the daemon would cut
// (over 1000 characters, more lines than a note / a decision keeps) is refused here first (src/topics/write-rules.ts,
// shared with the phone).
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
	TOPIC_WRITE_COUNT_FROM,
	TOPIC_WRITE_MAX,
	TOPIC_WRITE_RECEIPT,
	type TopicWriteKind,
	topicWriteRefusal,
} from '../../../../src/topics/write-rules.js'
import { Btn } from '../button'

/** Drafts by topic slug, memory only (never stored, never sent until Jakub sends). */
const drafts = new Map<string, string>()
/**
 * Topics with a send in flight. Module-wide like the drafts: a page closed and reopened during a slow send gets a
 * new component, which must not send the same draft again.
 */
const sending = new Set<string>()

export function TopicComposer({
	slug,
	mod,
	primary = true,
	onWrite,
}: {
	slug: string
	mod: 'cmd' | 'ctrl'
	/** Send is the page's filled action; false while another field (an answer) holds it: one primary per surface. */
	primary?: boolean
	/** Records the entry; resolves to an error to show, or null when it is recorded. */
	onWrite(text: string, as: TopicWriteKind): Promise<string | null>
}) {
	const [text, setTextState] = useState(() => drafts.get(slug) ?? '')
	const [busy, setBusy] = useState<TopicWriteKind | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [receipt, setReceipt] = useState<TopicWriteKind | null>(null)
	// Focus goes back to the field once the render that ends a send has committed (it is read-only while sending).
	const [refocus, setRefocus] = useState(false)
	const field = useRef<HTMLTextAreaElement>(null)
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
	// Another topic: its own draft.
	useEffect(() => {
		setTextState(drafts.get(slug) ?? '')
		setProblem(null)
		setReceipt(null)
	}, [slug])
	useLayoutEffect(() => {
		if (!refocus) return
		field.current?.focus({ preventScroll: true })
		setRefocus(false)
	}, [refocus])
	const trimmed = text.trim()
	const refusal = (as: TopicWriteKind) => topicWriteRefusal(trimmed, as)
	const send = async (as: TopicWriteKind) => {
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
		setRefocus(true)
		if (error) {
			setProblem(error)
			return
		}
		setTextState(current => (current.trim() === sentText ? '' : current))
		setReceipt(as)
	}
	const keys = mod === 'cmd' ? '⌘↵' : 'Ctrl+↵'
	const refused = refusal('note') || refusal('decision')
	return (
		<section className="topics-composer" data-empty={text === '' ? 'true' : undefined} aria-label="What should happen">
			<textarea
				ref={field}
				className="topics-composer-input"
				aria-label="What should happen"
				placeholder="What should happen next…"
				value={text}
				rows={2}
				// Read-only while sending, never disabled: a disabled field drops focus to the body.
				readOnly={busy !== null}
				aria-busy={busy !== null}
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
						event.currentTarget.closest<HTMLElement>('.topics-page')?.focus({ preventScroll: true })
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
				) : trimmed.length >= TOPIC_WRITE_COUNT_FROM ? (
					<span className="topics-dim">
						{trimmed.length} / {TOPIC_WRITE_MAX}
					</span>
				) : (
					<span className="topics-dim">{keys} send</span>
				)}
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
			{/* Always mounted, so a screen reader hears the receipt when its text appears. */}
			<output className="topics-composer-receipt">{receipt ? TOPIC_WRITE_RECEIPT[receipt] : ''}</output>
		</section>
	)
}
