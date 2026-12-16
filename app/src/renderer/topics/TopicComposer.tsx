// Jakub's own field on a topic page, under the state and Next (§9 ruling 143): he writes what should happen and sends
// it. Send records it as a history note (live event `topic.note`), Save as decision as a decision (`topic.decision`),
// both as his; the dispatcher wakes on either. The draft lives in memory per topic until it is sent, so leaving the
// page (Back, Esc, another topic) never loses it; a refused send keeps the text and says why. Text the daemon would cut
// (over 1000 characters, more lines than a note / a decision keeps) is refused here first (src/topics/write-rules.ts,
// shared with the phone).
//
// A send belongs to the topic, not to the component: a page closed and reopened while it runs shows it running and
// gets its outcome. A write Helm never got an answer for may be recorded, so it is never sent again until Jakub has
// checked the history (Checked), like the phone.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
	TOPIC_WRITE_COUNT_FROM,
	TOPIC_WRITE_MAX,
	TOPIC_WRITE_RECEIPT,
	TOPIC_WRITE_UNCONFIRMED,
	type TopicWriteKind,
	topicWriteLength,
	topicWriteRefusal,
} from '../../../../src/topics/write-rules.js'
import { Btn } from '../button'

interface Flight {
	as: TopicWriteKind
	text: string
}
interface Outcome {
	status: 'sent' | 'failed' | 'unknown'
	as: TopicWriteKind
	/** The text that went (a reopened page clears its field only when it still holds exactly that). */
	text: string
	message: string
}

/** Drafts by topic slug, memory only (never stored, never sent until Jakub sends). */
const drafts = new Map<string, string>()
/** Sends in flight and the last outcome, by topic slug: module-wide like the drafts. */
const flights = new Map<string, Flight>()
const outcomes = new Map<string, Outcome>()
const listeners = new Set<() => void>()
let version = 0
const changed = () => {
	version += 1
	for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}
const snapshot = () => version
const forget = (slug: string) => {
	if (outcomes.delete(slug)) changed()
}

export function TopicComposer({
	slug,
	mod,
	primary = true,
	onWrite,
	onChecked,
}: {
	slug: string
	mod: 'cmd' | 'ctrl'
	/** Send is the page's filled action; false while another field (an answer) holds it: one primary per surface. */
	primary?: boolean
	/** Records the entry; resolves to an error to show (TOPIC_WRITE_UNCONFIRMED = no answer), or null when recorded. */
	onWrite(text: string, as: TopicWriteKind): Promise<string | null>
	/** Jakub has checked the history after a write with no answer: re-read the topic. */
	onChecked?(): void
}) {
	useSyncExternalStore(subscribe, snapshot)
	const flight = flights.get(slug) ?? null
	const outcome = outcomes.get(slug) ?? null
	const busy = flight?.as ?? null
	const unknown = outcome?.status === 'unknown'
	const [text, setTextState] = useState(() => drafts.get(slug) ?? '')
	const field = useRef<HTMLTextAreaElement>(null)
	const section = useRef<HTMLElement>(null)
	const setText = (value: string) => {
		setTextState(value)
		if (value === '') drafts.delete(slug)
		else drafts.set(slug, value)
	}
	// Another topic: its own draft. A receipt or a refusal belongs to the page that showed it; a write with no answer
	// stays until Jakub has checked.
	useEffect(() => {
		setTextState(drafts.get(slug) ?? '')
		return () => {
			if (outcomes.get(slug)?.status !== 'unknown') forget(slug)
		}
	}, [slug])
	// A send that settles while this page shows it (also one started before the page was reopened): the text that went
	// leaves the field; an edit made meanwhile stays.
	const handled = useRef<Outcome | null>(outcome)
	useEffect(() => {
		if (outcome === handled.current) return
		handled.current = outcome
		if (outcome?.status === 'sent') setTextState(current => (current.trim() === outcome.text ? '' : current))
	}, [outcome])
	// Once a send ends, focus goes back to the field, unless Jakub has put it somewhere else meanwhile (the field is
	// read-only and the button disabled while it runs, so focus there means body or this section).
	const wasBusy = useRef(busy)
	useLayoutEffect(() => {
		const ended = wasBusy.current !== null && busy === null
		wasBusy.current = busy
		if (!ended) return
		const active = document.activeElement
		if (active === null || active === document.body || section.current?.contains(active))
			field.current?.focus({ preventScroll: true })
	}, [busy])
	const trimmed = text.trim()
	const refusal = (as: TopicWriteKind) => topicWriteRefusal(trimmed, as)
	// The count the refusal uses: characters the store keeps, not the raw field.
	const length = topicWriteLength(trimmed)
	const blocked = busy !== null || unknown
	const send = async (as: TopicWriteKind) => {
		if (flights.has(slug) || outcomes.get(slug)?.status === 'unknown' || refusal(as) !== null) return
		const sentFor = slug
		const sentText = trimmed
		flights.set(sentFor, { as, text: sentText })
		outcomes.delete(sentFor)
		changed()
		let error: string | null
		try {
			error = await onWrite(sentText, as)
		} catch {
			error = TOPIC_WRITE_UNCONFIRMED
		}
		// Only the text that went leaves the drafts: an edit made meanwhile (on a reopened page) stays.
		if (!error && (drafts.get(sentFor) ?? '').trim() === sentText) drafts.delete(sentFor)
		flights.delete(sentFor)
		outcomes.set(sentFor, {
			status: !error ? 'sent' : error === TOPIC_WRITE_UNCONFIRMED ? 'unknown' : 'failed',
			as,
			text: sentText,
			message: error ?? TOPIC_WRITE_RECEIPT[as],
		})
		changed()
	}
	const checked = () => {
		field.current?.focus({ preventScroll: true })
		forget(slug)
		onChecked?.()
	}
	const keys = mod === 'cmd' ? '⌘↵' : 'Ctrl+↵'
	const refused = refusal('note') || refusal('decision')
	// What the actions row says: a failed send's reason until the text is edited, else the live refusal, the count or
	// the key. A receipt or "not confirmed" is read from the output below.
	const failed = outcome?.status === 'failed' ? outcome.message : null
	return (
		<section
			ref={section}
			className="topics-composer"
			data-empty={text === '' && !unknown ? 'true' : undefined}
			aria-label="What should happen"
		>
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
					if (outcome && outcome.status !== 'unknown') forget(slug)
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
				{failed ? (
					<span className="topics-answer-problem" role="alert">
						{failed}
					</span>
				) : refused ? (
					<span className={refusal('note') ? 'topics-answer-problem' : 'topics-dim'}>{refused}</span>
				) : length >= TOPIC_WRITE_COUNT_FROM ? (
					<span className="topics-dim">
						{length} / {TOPIC_WRITE_MAX}
					</span>
				) : (
					<span className="topics-dim">{keys} send</span>
				)}
				{unknown ? (
					<Btn tone="quiet" sm onClick={checked}>
						Checked
					</Btn>
				) : null}
				<Btn
					tone="quiet"
					sm
					busy={busy === 'decision'}
					disabled={blocked || refusal('decision') !== null}
					onClick={() => void send('decision')}
				>
					Save as decision
				</Btn>
				<Btn
					tone={primary ? 'primary' : 'quiet'}
					sm
					busy={busy === 'note'}
					disabled={blocked || refusal('note') !== null}
					ariaKeyShortcuts={mod === 'cmd' ? 'Meta+Enter' : 'Control+Enter'}
					onClick={() => void send('note')}
				>
					Send
				</Btn>
			</div>
			{/* Always mounted, so a screen reader hears the receipt when its text appears. */}
			<output className="topics-composer-receipt" data-status={outcome?.status}>
				{outcome && outcome.status !== 'failed' ? outcome.message : ''}
			</output>
		</section>
	)
}
