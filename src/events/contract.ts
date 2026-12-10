// Live events: one ordered, persisted feed of what agents (the dispatcher above all) wait for in
// Topics and Signals: an answer to a question, a decision someone else wrote, Jakub's reply to an
// ask, a new Signal that needs him. `GET /api/events` pushes them as Server-Sent Events and
// `helm events wait` blocks until the first one that matches. Import-light: the daemon, the CLI and
// tests share it. docs/live-events.md.

/** Every kind of live event. `topic.*` come from Topics, `signal.*` from Signals. */
export const LIVE_EVENT_KINDS = [
	'topic.created',
	'topic.question',
	'topic.answer',
	'topic.drop',
	'topic.decision',
	'topic.note',
	'topic.next',
	'topic.state',
	'topic.status',
	'topic.link',
	'topic.delivery',
	'signal.new',
	'signal.reply',
	'signal.done',
] as const
export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number]

export const LIVE_EVENT_LIMITS = {
	text: 4000,
	author: 80,
	detailValue: 300,
	/** Rows kept; older ones are pruned (a `since` older than that answers a `gap` first). */
	retention: 10_000,
	/** Events one replay read returns before the stream reads again. */
	page: 200,
} as const

/** Who wrote when the writer is Helm's UI (the local control token) or the phone. */
export const LIVE_EVENT_JAKUB = 'Jakub'

export type LiveEventDetail = Record<string, string | number | boolean | null>

export interface LiveEvent {
	/** Monotonic and persisted: resume with `since` = the last id seen. */
	id: number
	at: string
	kind: LiveEventKind
	/** The topic's slug (a `signal.*` event: the ask's `--topic`), null when none. */
	topic: string | null
	/** The Topic question it is about, null when none. */
	question: number | null
	/** The Signals thread it is about, null when none. */
	signal: number | null
	/** Who wrote it: `Jakub` (Helm's UI, the phone), an agent's name, `agent`, or a source (`github`). */
	author: string
	/** What happened, plain untrusted text (an answer, a decision, a Signal's title). */
	text: string
	/** The Okena terminal the question or ask is bound to (where an answer is delivered), null when none. */
	terminal: string | null
	detail: LiveEventDetail
}

/** What the stream (and `helm events wait`) lets through; every given part must match. */
export interface LiveEventFilter {
	/** Exact kinds (`topic.answer`) or families (`topic`, `topic.*`). Empty/absent = every kind. */
	kinds?: readonly string[]
	/** Leave out events these writers wrote (see {@link authorMatches}). */
	notBy?: readonly string[]
	topic?: string
	question?: number
	signal?: number
	terminal?: string
}

/** A name compared loosely: accents and case dropped, anything but letters and digits a space. */
export function authorKey(name: string): string {
	return name
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim()
}

/**
 * Whether `author` is the writer `name` names: the same name (`dispatcher`), or that name followed
 * by more words (`dispatcher (vault session)`). `dispečer` matches `dispecer`.
 */
export function authorMatches(author: string, name: string): boolean {
	const a = authorKey(author)
	const n = authorKey(name)
	return n !== '' && (a === n || a.startsWith(`${n} `))
}

/** Whether a kind is valid in a filter: an exact kind, a family (`topic`) or `family.*`. */
export function validKindPattern(pattern: string): boolean {
	const family = pattern.replace(/\.\*$/, '')
	return (
		(LIVE_EVENT_KINDS as readonly string[]).includes(pattern) ||
		LIVE_EVENT_KINDS.some(kind => kind.startsWith(`${family}.`))
	)
}

function kindMatches(kind: string, pattern: string): boolean {
	if (kind === pattern) return true
	const family = pattern.replace(/\.\*$/, '')
	return kind.startsWith(`${family}.`)
}

export function liveEventMatches(event: LiveEvent, filter: LiveEventFilter): boolean {
	if (filter.kinds && filter.kinds.length > 0 && !filter.kinds.some(pattern => kindMatches(event.kind, pattern)))
		return false
	if (filter.notBy?.some(name => authorMatches(event.author, name))) return false
	if (filter.topic !== undefined && event.topic !== filter.topic) return false
	if (filter.question !== undefined && event.question !== filter.question) return false
	if (filter.signal !== undefined && event.signal !== filter.signal) return false
	if (filter.terminal !== undefined && event.terminal?.toLowerCase() !== filter.terminal.toLowerCase()) return false
	return true
}

/** Split a comma list (`a,b`, repeated options joined), empty parts dropped. */
export function commaList(values: readonly string[]): string[] {
	return values
		.flatMap(value => value.split(','))
		.map(value => value.trim())
		.filter(value => value !== '')
}

/** The query string `GET /api/events` takes for a filter (and `since`). */
export function liveEventQuery(filter: LiveEventFilter, since?: number): string {
	const params = new URLSearchParams()
	if (since !== undefined) params.set('since', String(since))
	if (filter.kinds?.length) params.set('kinds', filter.kinds.join(','))
	if (filter.notBy?.length) params.set('notBy', filter.notBy.join(','))
	if (filter.topic !== undefined) params.set('topic', filter.topic)
	if (filter.question !== undefined) params.set('question', String(filter.question))
	if (filter.signal !== undefined) params.set('signal', String(filter.signal))
	if (filter.terminal !== undefined) params.set('terminal', filter.terminal)
	const text = params.toString()
	return text ? `?${text}` : ''
}

// ---------- the SSE wire (docs/live-events.md) ----------

/** SSE event names `GET /api/events` sends. */
export const LIVE_SSE = {
	/** First, always: `{ since, latest, oldest }` — the cursor the stream starts after. */
	ready: 'ready',
	/** A matching event; its SSE `id` is the event id. */
	event: 'live',
	/** `since` was older than the oldest kept event: `{ since, oldest }`; some events are gone. */
	gap: 'gap',
	/** Every 15 s while nothing matches: `{ cursor }`, the newest id the stream has read. */
	ping: 'ping',
} as const

export const LIVE_SSE_HEARTBEAT_MS = 15_000

/** `ready` payload. */
export interface LiveSseReady {
	since: number
	latest: number
	oldest: number
}

/** One parsed SSE message. */
export interface SseMessage {
	event: string
	data: string
	id: string | null
}

/**
 * Incremental SSE parser (the subset the daemon sends: `event`, `data`, `id`, comments). Feed it
 * decoded text in any chunks; it returns the complete messages so far.
 */
export class SseParser {
	private buffer = ''
	private event = ''
	private data: string[] = []
	private id: string | null = null

	push(chunk: string): SseMessage[] {
		this.buffer += chunk
		const out: SseMessage[] = []
		for (;;) {
			const match = /\r\n|\r|\n/.exec(this.buffer)
			if (!match) break
			// A lone CR at the very end may be the first half of CRLF: wait for more.
			if (match[0] === '\r' && match.index === this.buffer.length - 1) break
			const line = this.buffer.slice(0, match.index)
			this.buffer = this.buffer.slice(match.index + match[0].length)
			if (line === '') {
				if (this.data.length > 0 || this.event !== '')
					out.push({ event: this.event || 'message', data: this.data.join('\n'), id: this.id })
				this.event = ''
				this.data = []
				this.id = null
				continue
			}
			if (line.startsWith(':')) continue
			const colon = line.indexOf(':')
			const field = colon === -1 ? line : line.slice(0, colon)
			let value = colon === -1 ? '' : line.slice(colon + 1)
			if (value.startsWith(' ')) value = value.slice(1)
			if (field === 'event') this.event = value
			else if (field === 'data') this.data.push(value)
			else if (field === 'id') this.id = value
		}
		// One runaway line must not grow without end.
		if (this.buffer.length > 1024 * 1024) this.buffer = ''
		return out
	}
}

/** A live event from untrusted JSON (the CLI reads it off the wire), or null when it is not one. */
export function parseLiveEvent(value: unknown): LiveEvent | null {
	if (!value || typeof value !== 'object') return null
	const v = value as Record<string, unknown>
	if (!Number.isSafeInteger(v.id) || (v.id as number) < 1) return null
	if (typeof v.kind !== 'string' || !(LIVE_EVENT_KINDS as readonly string[]).includes(v.kind)) return null
	const str = (x: unknown) => (typeof x === 'string' ? x : null)
	const num = (x: unknown) => (Number.isSafeInteger(x) ? (x as number) : null)
	const detail: LiveEventDetail = {}
	if (v.detail && typeof v.detail === 'object') {
		for (const [key, item] of Object.entries(v.detail as Record<string, unknown>)) {
			if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
				detail[key] = item
		}
	}
	return {
		id: v.id as number,
		at: str(v.at) ?? '',
		kind: v.kind as LiveEventKind,
		topic: str(v.topic),
		question: num(v.question),
		signal: num(v.signal),
		author: str(v.author) ?? '',
		text: str(v.text) ?? '',
		terminal: str(v.terminal),
		detail,
	}
}
