// Live event persistence (migration 50) plus the in-process wake-up behind `GET /api/events`.
// Stores call `append` inside their own write transaction, so an event exists exactly when its
// change committed. Listeners are told after the current synchronous turn (the transaction has
// committed or rolled back by then) and read the new rows themselves with `after(cursor)`: one
// read per change, never a timer polling the table. Listeners belong to the SQLite connection, so
// every `DB.forProfile` view of it shares them. Global like Signals and Topics (no profile scope).
import type Database from 'better-sqlite3'
import { boundText, oneLine } from '../agent-dock/text.js'
import {
	LIVE_EVENT_KINDS,
	LIVE_EVENT_LIMITS,
	type LiveEvent,
	type LiveEventDetail,
	type LiveEventKind,
} from './contract.js'

export interface LiveEventInput {
	kind: LiveEventKind
	at: string
	topic?: string | null
	question?: number | null
	signal?: number | null
	author: string
	text: string
	terminal?: string | null
	detail?: LiveEventDetail
}

interface EventRow {
	id: number
	at: string
	kind: string
	topic: string | null
	question_id: number | null
	signal_id: number | null
	author: string
	text: string
	terminal: string | null
	detail: string
}

type Listener = () => void

/** Per connection: who to wake, and whether a wake-up is already scheduled. */
interface Hub {
	listeners: Set<Listener>
	scheduled: boolean
}

const hubs = new WeakMap<Database.Database, Hub>()

function hubOf(db: Database.Database): Hub {
	let hub = hubs.get(db)
	if (!hub) {
		hub = { listeners: new Set(), scheduled: false }
		hubs.set(db, hub)
	}
	return hub
}

/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[‎‏‪-‮⁦-⁩]/g

function toEvent(row: EventRow): LiveEvent {
	let detail: LiveEventDetail = {}
	try {
		const parsed = JSON.parse(row.detail) as unknown
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as LiveEventDetail
	} catch {
		// A row is never written malformed; read it as no detail rather than fail the feed.
	}
	return {
		id: row.id,
		at: row.at,
		kind: ((LIVE_EVENT_KINDS as readonly string[]).includes(row.kind) ? row.kind : 'topic.note') as LiveEventKind,
		topic: row.topic,
		question: row.question_id,
		signal: row.signal_id,
		author: row.author,
		text: row.text,
		terminal: row.terminal,
		detail,
	}
}

export class LiveEventStore {
	private appended = 0

	constructor(private readonly db: Database.Database) {}

	/** Record one event (call inside the write's transaction); listeners wake after this turn. */
	append(input: LiveEventInput): number {
		const detail: LiveEventDetail = {}
		for (const [key, value] of Object.entries(input.detail ?? {})) {
			if (value === undefined) continue
			detail[key] = typeof value === 'string' ? oneLine(value.replace(BIDI, ''), LIVE_EVENT_LIMITS.detailValue) : value
		}
		const info = this.db
			.prepare(
				`INSERT INTO live_events (at, kind, topic, question_id, signal_id, author, text, terminal, detail)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.at,
				input.kind,
				input.topic ?? null,
				input.question ?? null,
				input.signal ?? null,
				oneLine(input.author.replace(BIDI, ''), LIVE_EVENT_LIMITS.author) || 'agent',
				boundText(input.text.replace(BIDI, ''), LIVE_EVENT_LIMITS.text),
				input.terminal ?? null,
				JSON.stringify(detail),
			)
		this.appended += 1
		if (this.appended % 100 === 0) this.prune()
		this.schedule()
		return Number(info.lastInsertRowid)
	}

	/** Events after `since`, oldest first, at most `limit`. */
	after(since: number, limit: number = LIVE_EVENT_LIMITS.page): LiveEvent[] {
		const rows = this.db
			.prepare('SELECT * FROM live_events WHERE id > ? ORDER BY id ASC LIMIT ?')
			.all(Math.max(0, since), Math.max(1, Math.min(limit, 1000))) as EventRow[]
		return rows.map(toEvent)
	}

	/** The newest id (0 when there is none). */
	latestId(): number {
		const row = this.db.prepare('SELECT MAX(id) AS id FROM live_events').get() as { id: number | null }
		return row.id ?? 0
	}

	/** The oldest kept id (0 when there is none). */
	oldestId(): number {
		const row = this.db.prepare('SELECT MIN(id) AS id FROM live_events').get() as { id: number | null }
		return row.id ?? 0
	}

	/** Be told (after the committing turn) whenever an event was appended. Returns the unsubscribe. */
	subscribe(listener: Listener): () => void {
		const hub = hubOf(this.db)
		hub.listeners.add(listener)
		return () => {
			hub.listeners.delete(listener)
		}
	}

	/** Keep the newest `retention` rows. */
	prune(): void {
		const floor = this.db
			.prepare('SELECT id FROM live_events ORDER BY id DESC LIMIT 1 OFFSET ?')
			.get(LIVE_EVENT_LIMITS.retention) as { id: number } | undefined
		if (floor) this.db.prepare('DELETE FROM live_events WHERE id <= ?').run(floor.id)
	}

	private schedule(): void {
		const hub = hubOf(this.db)
		if (hub.scheduled) return
		hub.scheduled = true
		// After the synchronous transaction that appended: it has committed (or rolled back) by then.
		setImmediate(() => {
			hub.scheduled = false
			for (const listener of [...hub.listeners]) {
				try {
					listener()
				} catch {
					// One listener never stops the others.
				}
			}
		})
	}
}
