// `GET /api/events`: the live event feed as Server-Sent Events (docs/live-events.md). Replays the
// kept events after `since` (or the `Last-Event-ID` header), then pushes each new one the moment its
// write commits (LiveEventStore wakes the stream; nothing polls the table). A `ping` every 15 s keeps
// proxies and the client's dead-connection check honest. Open like the rest of the local API's reads
// (`GET /api/topics`, `GET /api/signals/events` serve the same text); mounted from api.ts.

import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { DB } from '../../db/client.js'
import {
	LIVE_EVENT_LIMITS,
	LIVE_SSE,
	LIVE_SSE_HEARTBEAT_MS,
	type LiveEventFilter,
	type LiveSseReady,
	commaList,
	liveEventMatches,
	validKindPattern,
} from '../../events/contract.js'

export interface EventRouteDependencies {
	/** Heartbeat interval; tests shorten it. */
	heartbeatMs?: number
}

const MAX_FILTER_ITEMS = 32

function nonNegativeInt(raw: string | undefined): number | undefined | null {
	if (raw === undefined || raw === '') return undefined
	if (!/^\d{1,15}$/.test(raw)) return null
	const value = Number(raw)
	return Number.isSafeInteger(value) ? value : null
}

/** The filter and cursor from the query; a string is the 400 error. */
export function parseEventQuery(
	query: (name: string) => string | undefined,
	lastEventId: string | undefined,
): { filter: LiveEventFilter; since: number | undefined } | string {
	const since = nonNegativeInt(query('since'))
	if (since === null) return 'since: a non-negative event id'
	const resume = nonNegativeInt(lastEventId?.trim())
	if (resume === null) return 'Last-Event-ID: a non-negative event id'
	const kinds = commaList([query('kinds') ?? ''])
	if (kinds.length > MAX_FILTER_ITEMS) return 'kinds: too many'
	const bad = kinds.find(kind => !validKindPattern(kind))
	if (bad !== undefined) return `kinds: unknown kind ${bad.slice(0, 40)}`
	const notBy = commaList([query('notBy') ?? ''])
		.map(name => name.slice(0, LIVE_EVENT_LIMITS.author))
		.slice(0, MAX_FILTER_ITEMS)
	const question = nonNegativeInt(query('question'))
	const signal = nonNegativeInt(query('signal'))
	if (question === null || signal === null) return 'question/signal: a positive id'
	const topic = query('topic')?.trim() || undefined
	const terminal = query('terminal')?.trim() || undefined
	const filter: LiveEventFilter = {}
	if (kinds.length) filter.kinds = kinds
	if (notBy.length) filter.notBy = notBy
	if (topic !== undefined) filter.topic = topic.slice(0, 80)
	if (question !== undefined) filter.question = question
	if (signal !== undefined) filter.signal = signal
	if (terminal !== undefined) filter.terminal = terminal.slice(0, 80)
	// A reconnecting EventSource sends the last id it saw; it wins over a stale `since` in the URL.
	const cursor = resume !== undefined ? Math.max(resume, since ?? 0) : since
	return { filter, since: cursor }
}

export function eventRoutes(db: DB, deps: EventRouteDependencies = {}): Hono {
	const routes = new Hono()
	const heartbeatMs = deps.heartbeatMs ?? LIVE_SSE_HEARTBEAT_MS

	routes.get('/', c => {
		const parsed = parseEventQuery(name => c.req.query(name), c.req.header('Last-Event-ID'))
		if (typeof parsed === 'string') return c.json({ error: parsed }, 400)
		const { filter } = parsed
		const store = db.events
		c.header('X-Accel-Buffering', 'no')
		return streamSSE(c, async stream => {
			let wake: (() => void) | null = null
			let dirty = false
			const unsubscribe = store.subscribe(() => {
				dirty = true
				wake?.()
			})
			const stop = () => {
				stream.abort()
				wake?.()
			}
			stream.onAbort(() => wake?.())
			c.req.raw.signal.addEventListener('abort', stop, { once: true })
			try {
				const latest = store.latestId()
				const oldest = store.oldestId()
				// A cursor ahead of the newest event (a reset database): start from now, and say so.
				const ahead = parsed.since !== undefined && parsed.since > latest
				let cursor = parsed.since === undefined || ahead ? latest : parsed.since
				const ready: LiveSseReady = { since: cursor, latest, oldest }
				await stream.writeSSE({ event: LIVE_SSE.ready, data: JSON.stringify(ready) })
				if (ahead || (parsed.since !== undefined && oldest > 0 && parsed.since < oldest - 1))
					await stream.writeSSE({ event: LIVE_SSE.gap, data: JSON.stringify({ since: parsed.since, oldest, latest }) })
				// Bytes go out at least every heartbeat, even while only filtered-out events arrive: the client
				// then knows the stream is alive and its cursor moves past what it skipped.
				let lastWrite = Date.now()
				while (!stream.aborted) {
					dirty = false
					const batch = store.after(cursor, LIVE_EVENT_LIMITS.page)
					for (const event of batch) {
						cursor = event.id
						if (!liveEventMatches(event, filter)) continue
						await stream.writeSSE({ event: LIVE_SSE.event, id: String(event.id), data: JSON.stringify(event) })
						lastWrite = Date.now()
						if (stream.aborted) return
					}
					if (Date.now() - lastWrite >= heartbeatMs) {
						await stream.writeSSE({ event: LIVE_SSE.ping, data: JSON.stringify({ cursor }) })
						lastWrite = Date.now()
					}
					if (batch.length === LIVE_EVENT_LIMITS.page || dirty) continue
					await new Promise<void>(resolve => {
						const timer = setTimeout(
							() => {
								wake = null
								resolve()
							},
							Math.max(0, heartbeatMs - (Date.now() - lastWrite)),
						)
						wake = () => {
							clearTimeout(timer)
							wake = null
							resolve()
						}
						// A change that landed between the read and now must not wait for the heartbeat.
						if (dirty || stream.aborted) wake()
					})
				}
			} finally {
				unsubscribe()
				c.req.raw.signal.removeEventListener('abort', stop)
			}
		})
	})

	return routes
}
