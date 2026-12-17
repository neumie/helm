// Topics persistence (migration 49): topics, their questions, decisions, links and history. Global
// like Signals: one list across every profile, never tenant scoped. Every write leaves a history row
// (`topic_events`) and bumps the topic's `updated_at`. Text is untrusted (agents write most of it):
// one-line fields lose controls and bidi marks, multi-line ones keep line breaks only.
import type Database from 'better-sqlite3'
import { boundText, oneLine } from '../agent-dock/text.js'
import { LIVE_EVENT_JAKUB, type LiveEventKind, authorKey } from '../events/contract.js'
import type { LiveEventInput, LiveEventStore } from '../events/store.js'
import { signalAskLinkUrl } from '../signals/contract.js'
import {
	TOPIC_CLOSED_DROP_REASON,
	TOPIC_EVENT_KINDS,
	TOPIC_IMAGE_TYPES,
	TOPIC_LIMITS,
	TOPIC_SLUG,
	TOPIC_VISUAL_KEY,
	type Topic,
	type TopicAsk,
	type TopicCounts,
	type TopicCreate,
	type TopicDecide,
	type TopicDecision,
	type TopicDeliveryState,
	type TopicEvent,
	type TopicEventKind,
	type TopicLink,
	type TopicLinkInput,
	type TopicLinkKind,
	type TopicLog,
	type TopicQuestion,
	type TopicQuestionFor,
	type TopicQuestionLink,
	type TopicQuestionState,
	type TopicStatus,
	type TopicTurn,
	type TopicUpdate,
	type TopicVisual,
	type TopicVisualImage,
	type TopicVisualKind,
	cleanTopicLinkRef,
	snoozeDay,
	snoozeRefusal,
	topicStatusChange,
} from './contract.js'
import { embeddablePageUrl } from './embed-policy.js'
import type { TopicSearchQuestion, TopicSearchTopic } from './search.js'
import { areaCode, parseTopicIdLabel, questionIdLabel, reservedTopicSlug, topicIdLabel, topicRefs } from './topic-id.js'
import { topicKeptLines } from './write-rules.js'

export class TopicNotFoundError extends Error {
	constructor(what: string) {
		super(`${what} not found`)
		this.name = 'TopicNotFoundError'
	}
}

export class TopicInvalidError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TopicInvalidError'
	}
}

export class TopicConflictError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TopicConflictError'
	}
}

/**
 * Closing a topic that still has open questions (and no `dropOpen` covering them): a conflict (409) that
 * names them, so the closer answers or drops them first, or closes with `dropOpen`.
 */
export class TopicOpenQuestionsError extends TopicConflictError {
	constructor(
		message: string,
		readonly openQuestions: number[],
	) {
		super(message)
		this.name = 'TopicOpenQuestionsError'
	}
}

export class TopicLimitError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TopicLimitError'
	}
}

/** Open questions a refused close names one by one (the rest as a count). */
const OPEN_QUESTIONS_NAMED = 20

/** Who brings a snoozed topic back (history source and live event author). */
export const TOPIC_WAKER = 'helm'

/** Who wrote when nobody said: an agent through the CLI. */
export const TOPIC_DEFAULT_BY = 'agent'

interface TopicRow {
	id: number
	slug: string
	title: string
	area: string
	status: string
	state: string
	next: string
	turn_override: string | null
	waiting_on: string
	snoozed_until: string | null
	code: string
	seq: number
	created_at: string
	updated_at: string
}

interface QuestionRow {
	id: number
	topic_id: number
	text: string
	for_whom: string
	source: string
	state: string
	answer: string | null
	signal_id: number | null
	asked_by: string
	asked_at: string
	resolved_at: string | null
	resolved_by: string | null
	terminal: string | null
	terminal_session: string | null
	delivery_state: string | null
	delivery_detail: string | null
	delivery_attempts: number
	delivery_next_at: string | null
	delivery_at: string | null
	/** JSON `[{url,label}]` (migration 51). */
	links: string | null
}

interface DecisionRow {
	id: number
	topic_id: number
	text: string
	/** Migration 53; '' for older rows. */
	question: string
	question_id: number | null
	decided_by: string
	by: string
	at: string
	source: string
	created_at: string
}

interface LinkRow {
	id: number
	topic_id: number
	kind: string
	ref: string
	label: string
	created_at: string
}

interface EventRow {
	id: number
	topic_id: number
	at: string
	kind: string
	text: string
	/** Migration 53; '' for older rows. */
	context: string
	source: string
	created_at: string
}

interface VisualRow {
	id: number
	topic_id: number
	question_id: number | null
	kind: string
	label: string
	url: string | null
	image_type: string | null
	image_width: number | null
	image_height: number | null
	image_bytes: number | null
	image_sha256: string | null
	key: string
	hidden_at: string | null
	/** Who hid it by hand ('' = shown, or hidden because a key replaced it). */
	hidden_by: string
	replaced_by: number | null
	added_by: string
	created_at: string
}

/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** One line of untrusted text: controls and bidi stripped, whitespace collapsed, bounded. */
function clean(value: string | undefined | null, max: number): string {
	return typeof value === 'string' ? oneLine(value.replace(BIDI, ''), max) : ''
}

/** Multi-line untrusted text: line breaks kept, other controls and bidi stripped, blank runs folded. */
function cleanMultiline(value: string | undefined | null, max: number, maxLines: number): string {
	if (typeof value !== 'string') return ''
	const kept = topicKeptLines(value)
	if (kept.length > maxLines) {
		kept.length = maxLines
		kept[maxLines - 1] = `${kept[maxLines - 1]}…`
	}
	return boundText(kept.join('\n'), max).trim()
}

/**
 * A question's references as asked: each URL credential-free http(s) (`signalAskLinkUrl`, the Signals
 * ask's rule, so the ask carries them unchanged), each label one clean line; a repeated URL keeps one
 * entry (a later non-empty label wins), at most TOPIC_LIMITS.questionLinks. A bad URL is refused.
 */
function questionLinks(
	input: readonly { url: string; label?: string | undefined }[] | undefined,
	existing: readonly TopicQuestionLink[] = [],
): TopicQuestionLink[] {
	const links = existing.map(link => ({ ...link }))
	for (const entry of input ?? []) {
		const url = signalAskLinkUrl(entry.url.trim())
		if (url === null)
			throw new TopicInvalidError(`Not a web link (credential-free http or https): ${oneLine(entry.url, 80)}`)
		const label = clean(entry.label, TOPIC_LIMITS.linkLabel)
		const same = links.find(link => link.url === url)
		if (same) {
			if (label) same.label = label
			continue
		}
		if (links.length >= TOPIC_LIMITS.questionLinks)
			throw new TopicLimitError(`At most ${TOPIC_LIMITS.questionLinks} links per question`)
		links.push({ url, label })
	}
	return links
}

/** Stored references read back; anything that does not pass the ask rule again is dropped, never shown. */
function storedQuestionLinks(raw: string | null | undefined): TopicQuestionLink[] {
	if (!raw || raw === '[]') return []
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return []
	}
	if (!Array.isArray(parsed)) return []
	const links: TopicQuestionLink[] = []
	for (const entry of parsed) {
		if (links.length >= TOPIC_LIMITS.questionLinks) break
		if (!entry || typeof entry !== 'object') continue
		const url = signalAskLinkUrl((entry as { url?: unknown }).url)
		if (url === null || links.some(link => link.url === url)) continue
		const label = (entry as { label?: unknown }).label
		links.push({ url, label: typeof label === 'string' ? clean(label, TOPIC_LIMITS.linkLabel) : '' })
	}
	return links
}

function byOf(value: string | undefined): string {
	return clean(value, TOPIC_LIMITS.by) || TOPIC_DEFAULT_BY
}

/** A caller's date (`2026-12-04`, an ISO time) as an ISO instant; `fallback` when absent. */
function whenOf(value: string | undefined, fallback: string): string {
	if (value === undefined) return fallback
	const ms = Date.parse(value)
	if (!Number.isFinite(ms)) throw new TopicInvalidError('Not a date')
	return new Date(ms).toISOString()
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (values as readonly string[]).includes(value)
}

function toTopic(row: TopicRow): Topic {
	return {
		id: row.id,
		slug: row.slug,
		code: row.code,
		seq: row.seq,
		title: row.title,
		area: row.area,
		status: row.status as TopicStatus,
		state: row.state,
		next: row.next,
		turnOverride: (row.turn_override as TopicTurn | null) ?? null,
		waitingOn: row.waiting_on,
		snoozedUntil: row.snoozed_until ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function toQuestion(row: QuestionRow): TopicQuestion {
	return {
		id: row.id,
		topicId: row.topic_id,
		text: row.text,
		for: row.for_whom as TopicQuestionFor,
		source: row.source,
		state: row.state as TopicQuestionState,
		answer: row.answer,
		signalId: row.signal_id,
		askedBy: row.asked_by,
		askedAt: row.asked_at,
		resolvedAt: row.resolved_at,
		resolvedBy: row.resolved_by,
		terminal: row.terminal ?? null,
		delivery:
			row.delivery_state === null || row.delivery_state === undefined
				? null
				: {
						state: row.delivery_state as TopicDeliveryState,
						detail: row.delivery_detail ?? null,
						attempts: row.delivery_attempts ?? 0,
						at: row.delivery_at ?? null,
					},
		links: storedQuestionLinks(row.links),
	}
}

function toDecision(row: DecisionRow): TopicDecision {
	return {
		id: row.id,
		topicId: row.topic_id,
		text: row.text,
		question: row.question ?? '',
		questionId: row.question_id ?? null,
		decidedBy: row.decided_by ?? '',
		by: row.by,
		at: row.at,
		source: row.source,
		createdAt: row.created_at,
	}
}

function toLink(row: LinkRow): TopicLink {
	return {
		id: row.id,
		topicId: row.topic_id,
		kind: row.kind as TopicLinkKind,
		ref: row.ref,
		label: row.label,
		createdAt: row.created_at,
	}
}

function toVisual(row: VisualRow, embedHosts: readonly string[]): TopicVisual {
	const kind: TopicVisualKind = row.kind === 'page' ? 'page' : 'image'
	const image: TopicVisualImage | null =
		kind === 'image' &&
		oneOf(TOPIC_IMAGE_TYPES, row.image_type) &&
		row.image_sha256 !== null &&
		row.image_width !== null &&
		row.image_height !== null &&
		row.image_bytes !== null
			? {
					type: row.image_type,
					width: row.image_width,
					height: row.image_height,
					bytes: row.image_bytes,
					sha256: row.image_sha256,
				}
			: null
	const url = kind === 'page' ? (row.url ?? null) : null
	return {
		id: row.id,
		topicId: row.topic_id,
		questionId: row.question_id ?? null,
		kind,
		label: row.label,
		url,
		image,
		key: row.key,
		hiddenAt: row.hidden_at ?? null,
		replacedBy: row.replaced_by ?? null,
		embeddable: url !== null && embeddablePageUrl(url, embedHosts) !== null,
		by: row.added_by,
		createdAt: row.created_at,
	}
}

/** What `TopicStore.addVisual` records: the route admitted the image bytes (visual-files.ts) or checked the page. */
export type TopicVisualAdd = {
	label?: string | undefined
	/** The topic question it belongs to. */
	question?: number | undefined
	key?: string | undefined
	by?: string | undefined
	/** For the history line when there is no label (an image's file name). */
	name?: string | undefined
} & ({ kind: 'image'; image: TopicVisualImage } | { kind: 'page'; url: string })

/** A visual write: the visual, the visuals it replaced (same key), and stored images no row references any more. */
export interface TopicVisualWrite {
	visual: TopicVisual
	replaced: number[]
	/** Image files the caller may delete now (after the commit, best effort). */
	orphans: TopicVisualImage[]
	/**
	 * The same visual was already shown (same question, key and image bytes or page URL): nothing was written and
	 * `visual` is that one. A re-run `helm topic ask --image` or `attach` never doubles a visual.
	 */
	existing?: boolean
}

/** How a visual reads in a history line: `Image: label`, `Live page: label or URL`. */
function visualWords(
	row: Pick<VisualRow, 'kind' | 'label' | 'url' | 'id'>,
	name = '',
): { what: string; title: string } {
	const what = row.kind === 'page' ? 'live page' : 'image'
	const title = row.label || (row.kind === 'page' ? (row.url ?? '') : name) || `#${row.id}`
	return { what, title }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** How close in time an Answer row and its Decision row were written by one `answer --decide`. */
const SAME_WRITE_MS = 5_000

/** Drops each Answer row that only repeats a Decision row written with it (same text, same question). */
function withoutDecisionAnswers(rows: readonly EventRow[]): EventRow[] {
	const decisions = rows.filter(row => row.kind === 'decision' && row.context !== '')
	if (decisions.length === 0) return [...rows]
	const written = (row: EventRow) => Date.parse(row.created_at)
	return rows.filter(
		row =>
			row.kind !== 'answer' ||
			!decisions.some(
				decision =>
					decision.text === row.text &&
					decision.context === row.context &&
					Math.abs(written(decision) - written(row)) <= SAME_WRITE_MS,
			),
	)
}

function toEvent(row: EventRow): TopicEvent {
	return {
		id: row.id,
		topicId: row.topic_id,
		at: row.at,
		kind: (oneOf(TOPIC_EVENT_KINDS, row.kind) ? row.kind : 'note') as TopicEventKind,
		text: row.text,
		context: row.context ?? '',
		source: row.source,
	}
}

/** Shorten a history line about something longer (a question, a decision). */
function gist(text: string): string {
	return oneLine(text, 240)
}

export interface TopicObservation {
	kind: TopicEventKind
	text: string
	source: string
	at: string
	/** Stable per observed change; the same key never writes a second row. */
	dedupeKey: string
}

/** Appended to an answer Jakub gave by prompting the asking agent directly (TopicTerminalAnswers). */
export const TOPIC_TERMINAL_ANSWER_NOTE = '(Answered directly in the agent’s terminal.)'
/** History note when Jakub wrote in the question's terminal but it may be about something else. */
export const TOPIC_TERMINAL_REPLY_NOTE =
	'Jakub replied in the agent’s terminal; the question stays open: check whether that answered it'
/** Jakub's prompt as such an answer: clipped so the answer and its note fit one history row. */
const TERMINAL_ANSWER_TEXT = 900
const TERMINAL_ANSWER_LINES = 16
/** Open terminal-bound questions looked at per check. */
const TERMINAL_QUESTIONS_MAX = 200

/** An open question for Jakub bound to an Okena terminal. */
export interface TerminalQuestion {
	id: number
	topicId: number
	/** Lowercase Okena terminal id. */
	terminal: string
	/** The asking agent's Claude session (`--deliver`), null when not recorded: only that session answers it. */
	session: string | null
	askedAt: string
}

/** Why a delivery that was being sent when the daemon stopped ends `unconfirmed`. */
export const RESTARTED_WHILE_SENDING = 'Helm restarted while sending it'

/** An answer (or drop) waiting to be typed into the asking agent's terminal. */
export interface TopicDeliveryJob {
	questionId: number
	topicSlug: string
	topicTitle: string
	question: string
	state: 'answered' | 'dropped'
	answer: string | null
	resolvedBy: string
	askedBy: string
	terminal: string
	/** The asking Claude session; the answer goes only to it (null: whoever runs in the terminal). */
	session: string | null
	attempts: number
	/** When it was answered or dropped (ISO): how long a busy agent has been waited for. */
	resolvedAt: string
}

/** The final outcome of one delivery, or a retry. */
export type TopicDeliveryOutcome =
	| {
			state: 'delivered' | 'queued' | 'failed' | 'unconfirmed'
			detail: string | null
			/**
			 * The terminal it went to when the asking agent moved there (same Claude session, new terminal): the
			 * question's binding, and every other open question's of that session, moves with it. On `failed` only
			 * where the agent was found (the event and the Signals row name it); the binding stays.
			 */
			terminal?: string
	  }
	/**
	 * Try again at `at`. `waiting`: the agent is busy and Okena cannot queue it (no hooks): waiting for it to finish
	 * does not use up one of the tries.
	 */
	| { state: 'retry'; detail: string | null; at: Date; waiting?: boolean }

export class TopicStore {
	/** Topics are global: one list for Jakub across every Helm profile (never tenant scoped). */
	constructor(
		private readonly db: Database.Database,
		private readonly live?: LiveEventStore,
	) {}

	/** One live event about a topic (inside the caller's transaction). */
	private emit(
		kind: LiveEventKind,
		topic: Pick<TopicRow, 'slug'>,
		input: Omit<LiveEventInput, 'kind' | 'topic'>,
	): void {
		this.live?.append({ ...input, kind, topic: topic.slug })
	}

	/**
	 * What `searchTopics` reads (search.ts): every topic, done ones too, and every question (its number finds
	 * it, answered or not; only open ones are matched by their words).
	 */
	searchSources(): { topics: TopicSearchTopic[]; questions: TopicSearchQuestion[] } {
		const topics = (this.db.prepare('SELECT * FROM topics').all() as TopicRow[]).map(row => {
			const topic = toTopic(row)
			return {
				id: topic.id,
				slug: topic.slug,
				title: topic.title,
				area: topic.area,
				status: topic.status,
				state: topic.state,
				next: topic.next,
				waitingOn: topic.waitingOn,
				updatedAt: topic.updatedAt,
				refs: topicRefs(topic),
			}
		})
		const questions = (
			this.db.prepare('SELECT id, topic_id, text, state, for_whom FROM topic_questions').all() as {
				id: number
				topic_id: number
				text: string
				state: TopicSearchQuestion['state']
				for_whom: TopicSearchQuestion['for']
			}[]
		).map(row => ({ id: row.id, topicId: row.topic_id, text: row.text, state: row.state, for: row.for_whom }))
		return { topics, questions }
	}

	transaction<T>(fn: () => T): T {
		return this.db.transaction(fn)()
	}

	/** Every topic, not done ones first: by area, then most recently changed. Done ones only on request. */
	list(options: { includeDone?: boolean } = {}): Topic[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM topics ${options.includeDone ? '' : "WHERE status <> 'done'"}
				 ORDER BY CASE status WHEN 'done' THEN 1 ELSE 0 END, area COLLATE NOCASE, updated_at DESC, id DESC`,
			)
			.all() as TopicRow[]
		return rows.map(toTopic)
	}

	/** By slug or numeric id (`12`, `#12`); null when there is none. */
	get(ref: string | number): Topic | null {
		const row = this.row(ref)
		return row ? toTopic(row) : null
	}

	require(ref: string | number): Topic {
		const topic = this.get(ref)
		if (!topic) throw new TopicNotFoundError(`Topic ${ref}`)
		return topic
	}

	counts(topicId: number): TopicCounts {
		const questions = this.db
			.prepare(
				`SELECT for_whom, COUNT(*) AS n FROM topic_questions WHERE topic_id = ? AND state = 'open' GROUP BY for_whom`,
			)
			.all(topicId) as { for_whom: string; n: number }[]
		const one = (sql: string) => (this.db.prepare(sql).get(topicId) as { n: number }).n
		return {
			questionsForJakub: questions.find(row => row.for_whom === 'jakub')?.n ?? 0,
			questionsForOthers: questions.find(row => row.for_whom === 'others')?.n ?? 0,
			decisions: one('SELECT COUNT(*) AS n FROM topic_decisions WHERE topic_id = ?'),
			links: one('SELECT COUNT(*) AS n FROM topic_links WHERE topic_id = ?'),
		}
	}

	create(input: TopicCreate, now: Date): Topic {
		const at = now.toISOString()
		if (!TOPIC_SLUG.test(input.slug)) throw new TopicInvalidError('Bad slug')
		if (reservedTopicSlug(input.slug))
			throw new TopicInvalidError(`The slug ${input.slug} reads like an id or a route; choose another`)
		const title = clean(input.title, TOPIC_LIMITS.title)
		if (title === '') throw new TopicInvalidError('The title is empty')
		const by = byOf(input.by)
		return this.transaction(() => {
			if (this.db.prepare('SELECT 1 FROM topics WHERE slug = ?').get(input.slug))
				throw new TopicConflictError(`Topic ${input.slug} already exists`)
			const open = this.db.prepare("SELECT COUNT(*) AS n FROM topics WHERE status <> 'done'").get() as { n: number }
			if (open.n >= TOPIC_LIMITS.openTopics)
				throw new TopicLimitError(`Too many open topics (${TOPIC_LIMITS.openTopics}). Set some done first.`)
			// Its readable id (D46): the area's code and the next number under that code, given once and kept
			// when the topic moves to another area.
			const area = clean(input.area, TOPIC_LIMITS.area)
			const code = areaCode(area)
			const last = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM topics WHERE code = ?').get(code) as {
				n: number
			}
			const info = this.db
				.prepare(
					`INSERT INTO topics (slug, code, seq, title, area, state, next, waiting_on, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					input.slug,
					code,
					last.n + 1,
					title,
					area,
					cleanMultiline(input.state, TOPIC_LIMITS.state, TOPIC_LIMITS.stateLines),
					clean(input.next, TOPIC_LIMITS.next),
					clean(input.waitingOn, TOPIC_LIMITS.waitingOn),
					at,
					at,
				)
			const id = Number(info.lastInsertRowid)
			this.insertEvent(id, 'created', `Topic created: ${title}`, by, at)
			this.emit('topic.created', { slug: input.slug }, { at, author: by, text: title })
			return toTopic(this.requireRow(id))
		})
	}

	/** Change the topic's own fields; each changed one leaves a history row. Nothing changed = no write. */
	update(ref: string | number, input: TopicUpdate, now: Date): Topic {
		return this.updateTopic(ref, input, now).topic
	}

	/**
	 * `update` that also returns the questions a close dropped (`dropOpen`), so the caller closes their Signals
	 * asks. Closing (status → done) with open questions is refused (TopicOpenQuestionsError) unless `dropOpen`
	 * covers every one of them: then each is dropped like `drop` (history row, `topic.drop`, the asking agent's
	 * terminal told) before the topic closes. On a topic already done, `dropOpen` drops what is still open.
	 */
	updateTopic(ref: string | number, input: TopicUpdate, now: Date): { topic: Topic; dropped: TopicQuestion[] } {
		const at = now.toISOString()
		const by = byOf(input.by)
		return this.transaction(() => {
			const row = this.requireRow(ref)
			if (input.expectStatus !== undefined && row.status !== input.expectStatus)
				throw new TopicConflictError(`Topic ${row.slug} is ${row.status} now, not ${input.expectStatus}`)
			const closing = (input.status ?? row.status) === 'done'
			if (input.dropOpen !== undefined && !closing)
				throw new TopicInvalidError('Dropping the open questions goes with closing the topic (status done)')
			if (input.dropReason !== undefined && input.dropOpen === undefined)
				throw new TopicInvalidError('A drop reason goes with dropping the open questions')
			const dropped = closing ? this.dropOpenForClose(row, input, by, now) : []
			const next: TopicRow = { ...row }
			const lines: [TopicEventKind, string][] = []
			if (input.title !== undefined) {
				const title = clean(input.title, TOPIC_LIMITS.title)
				if (title === '') throw new TopicInvalidError('The title is empty')
				if (title !== row.title) {
					next.title = title
					lines.push(['state', `Renamed to ${title}`])
				}
			}
			if (input.area !== undefined) {
				const area = clean(input.area, TOPIC_LIMITS.area)
				if (area !== row.area) {
					next.area = area
					lines.push(['state', area ? `Area: ${area}` : 'Area cleared'])
				}
			}
			let status: { from: TopicStatus; to: TopicStatus; text: string } | null = null
			if (input.status !== undefined && input.status !== row.status) {
				const from = row.status as TopicStatus
				// Reopening counts against the open-topic bound like a new topic does.
				if (from === 'done') {
					const open = this.db.prepare("SELECT COUNT(*) AS n FROM topics WHERE status <> 'done'").get() as {
						n: number
					}
					if (open.n >= TOPIC_LIMITS.openTopics)
						throw new TopicLimitError(`Too many open topics (${TOPIC_LIMITS.openTopics}). Close some first.`)
				}
				next.status = input.status
				status = { from, to: input.status, text: topicStatusChange(from, input.status) }
				lines.push(['state', status.text])
			}
			// Snooze: a paused topic with a time it comes back by itself; any other status clears it.
			let snoozed: { until: string | null } | null = null
			if (input.until !== undefined) {
				if (next.status !== 'paused') throw new TopicInvalidError('Snooze pauses the topic: status paused, or none')
				let until: string | null = null
				if (input.until !== null) {
					const refusal = snoozeRefusal(input.until, now)
					if (refusal) throw new TopicInvalidError(refusal)
					until = new Date(Date.parse(input.until)).toISOString()
				}
				if (until !== row.snoozed_until || status !== null) {
					next.snoozed_until = until
					snoozed = { until }
				}
			} else if (next.status !== 'paused') next.snoozed_until = null
			if (snoozed !== null) {
				const text = snoozed.until
					? `${row.status === 'done' ? 'Topic reopened, snoozed' : 'Topic snoozed'} until ${snoozeDay(snoozed.until)}`
					: status !== null
						? status.text
						: 'Snooze cleared, stays paused'
				if (status !== null) {
					// One line for the change: "Topic snoozed until Fri 12 Dec" in place of "Topic paused".
					lines.pop()
					status.text = text
				}
				lines.push(['state', text])
			}
			if (input.state !== undefined) {
				const state = cleanMultiline(input.state, TOPIC_LIMITS.state, TOPIC_LIMITS.stateLines)
				if (state !== row.state) {
					next.state = state
					lines.push(['state', state ? `State: ${gist(state)}` : 'State cleared'])
				}
			}
			if (input.next !== undefined) {
				const step = clean(input.next, TOPIC_LIMITS.next)
				if (step !== row.next) {
					next.next = step
					lines.push(['next', step ? `Next: ${step}` : 'Next step cleared'])
				}
			}
			if (input.waitingOn !== undefined) {
				const waiting = clean(input.waitingOn, TOPIC_LIMITS.waitingOn)
				if (waiting !== row.waiting_on) {
					next.waiting_on = waiting
					lines.push(['state', waiting ? `Waiting on ${waiting}` : 'Not waiting on anyone'])
				}
			}
			if (input.turn !== undefined) {
				const turn = input.turn === 'auto' ? null : input.turn
				if (turn !== row.turn_override) {
					next.turn_override = turn
					lines.push(['state', turn ? `Turn set by hand: ${turn}` : 'Turn derived again'])
				}
			}
			if (lines.length === 0) return { topic: toTopic(this.requireRow(row.id)), dropped }
			this.db
				.prepare(
					`UPDATE topics SET title = ?, area = ?, status = ?, state = ?, next = ?, waiting_on = ?, turn_override = ?,
					   snoozed_until = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					next.title,
					next.area,
					next.status,
					next.state,
					next.next,
					next.waiting_on,
					next.turn_override,
					next.snoozed_until,
					at,
					row.id,
				)
			for (const [kind, text] of lines) {
				this.insertEvent(row.id, kind, text, by, at)
				if (kind === 'next') this.emit('topic.next', next, { at, author: by, text: next.next, detail: { line: text } })
				else if (status !== null && text === status.text)
					this.emit('topic.status', next, {
						at,
						author: by,
						text,
						detail: { from: status.from, to: status.to, ...(next.snoozed_until ? { until: next.snoozed_until } : {}) },
					})
				else this.emit('topic.state', next, { at, author: by, text })
			}
			return { topic: toTopic(this.requireRow(row.id)), dropped }
		})
	}

	/**
	 * Inside `updateTopic`'s transaction, for a topic that is or becomes done: refuse a close that would leave
	 * open questions behind, or drop the ones `dropOpen` names. Returns the dropped questions.
	 */
	private dropOpenForClose(row: TopicRow, input: TopicUpdate, by: string, now: Date): TopicQuestion[] {
		const becomesDone = row.status !== 'done'
		if (!becomesDone && input.dropOpen === undefined) return []
		const open = this.db
			.prepare("SELECT id FROM topic_questions WHERE topic_id = ? AND state = 'open' ORDER BY asked_at, id")
			.all(row.id) as { id: number }[]
		if (open.length === 0) return []
		const given = input.dropOpen
		const uncovered = given === true ? [] : open.filter(question => !given?.includes(question.id))
		if (uncovered.length > 0) {
			const ids = open.map(question => question.id)
			const shown = ids.slice(0, OPEN_QUESTIONS_NAMED).map(id => questionIdLabel(id))
			const list = `${shown.join(', ')}${ids.length > shown.length ? `, … (${ids.length - shown.length} more)` : ''}`
			const label = topicIdLabel(row)
			const name = `Topic ${row.slug}${label ? ` (${label})` : ''}`
			const count = `${ids.length} open question${ids.length === 1 ? '' : 's'}`
			throw new TopicOpenQuestionsError(
				given === undefined
					? `${name} has ${count}: ${list}. Answer or drop ${ids.length === 1 ? 'it' : 'them'} first, or close it and drop ${ids.length === 1 ? 'it' : 'them'} too.`
					: `${name} has ${count} now (${list}), not only the ones to drop: ${uncovered.map(question => questionIdLabel(question.id)).join(', ')} ${uncovered.length === 1 ? 'is' : 'are'} new. Nothing changed.`,
				ids,
			)
		}
		const reason = input.dropReason?.trim() || TOPIC_CLOSED_DROP_REASON
		return open.map(question => this.drop(question.id, reason, by, now))
	}

	ask(ref: string | number, input: TopicAsk, now: Date): TopicQuestion {
		const at = now.toISOString()
		const text = cleanMultiline(input.text, TOPIC_LIMITS.question, TOPIC_LIMITS.questionLines)
		if (text === '') throw new TopicInvalidError('The question is empty')
		if (input.for !== 'jakub' && input.for !== 'others') throw new TopicInvalidError('For jakub or others')
		const by = byOf(input.by)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			const open = this.db
				.prepare("SELECT COUNT(*) AS n FROM topic_questions WHERE topic_id = ? AND state = 'open'")
				.get(topic.id) as { n: number }
			if (open.n >= TOPIC_LIMITS.openQuestions)
				throw new TopicLimitError(`Too many open questions (${TOPIC_LIMITS.openQuestions}) in ${topic.slug}`)
			const duplicate = this.db
				.prepare("SELECT * FROM topic_questions WHERE topic_id = ? AND state = 'open' AND for_whom = ? AND text = ?")
				.get(topic.id, input.for, text) as QuestionRow | undefined
			if (duplicate) {
				// The same question again: its references merge in (a link added after asking), nothing else.
				const current = storedQuestionLinks(duplicate.links)
				const merged = questionLinks(input.links, current)
				if (JSON.stringify(merged) !== JSON.stringify(current)) {
					this.db.prepare('UPDATE topic_questions SET links = ? WHERE id = ?').run(JSON.stringify(merged), duplicate.id)
					this.touch(topic.id, at)
				}
				return toQuestion(this.requireQuestion(duplicate.id))
			}
			const links = questionLinks(input.links)
			const terminal = input.terminal ? input.terminal.toLowerCase() : null
			const session = terminal && input.session ? input.session : null
			const info = this.db
				.prepare(
					`INSERT INTO topic_questions (topic_id, text, for_whom, source, asked_by, asked_at, terminal, terminal_session, links)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					topic.id,
					text,
					input.for,
					clean(input.source, TOPIC_LIMITS.source),
					by,
					at,
					terminal,
					session,
					JSON.stringify(links),
				)
			const id = Number(info.lastInsertRowid)
			this.emit('topic.question', topic, {
				at,
				author: by,
				text,
				question: id,
				terminal,
				detail: { for: input.for, source: clean(input.source, TOPIC_LIMITS.source) || null },
			})
			this.insertEvent(
				topic.id,
				'question',
				`${input.for === 'jakub' ? 'Question for Jakub' : 'Question for others'}: ${gist(text)}`,
				by,
				at,
			)
			this.touch(topic.id, at)
			// A snoozed topic does not hide a new question for Jakub: it comes back now (a plain pause stays).
			if (input.for === 'jakub' && topic.status === 'paused' && topic.snoozed_until)
				this.wakeRow(topic, 'Back from snooze: a new question for Jakub', at, 'question')
			return toQuestion(this.requireQuestion(id))
		})
	}

	/**
	 * Snoozed topics whose time has come go back to active, each with a history line and a `topic.status`
	 * live event by `helm` (dispatchers hear it). Returns their slugs. TopicSnoozeWaker calls it.
	 */
	wakeDue(now: Date): string[] {
		const at = now.toISOString()
		return this.transaction(() => {
			const due = this.db
				.prepare(
					"SELECT * FROM topics WHERE status = 'paused' AND snoozed_until IS NOT NULL AND snoozed_until <= ? ORDER BY id",
				)
				.all(at) as TopicRow[]
			for (const row of due) this.wakeRow(row, 'Back from snooze', at, 'snooze')
			return due.map(row => row.slug)
		})
	}

	/** A snoozed topic back to active (inside the caller's transaction). */
	private wakeRow(row: TopicRow, text: string, at: string, reason: 'snooze' | 'question'): void {
		this.db
			.prepare("UPDATE topics SET status = 'active', snoozed_until = NULL, updated_at = ? WHERE id = ?")
			.run(at, row.id)
		this.insertEvent(row.id, 'state', text, TOPIC_WAKER, at)
		this.emit('topic.status', row, {
			at,
			author: TOPIC_WAKER,
			text,
			detail: { from: 'paused', to: 'active', reason, until: row.snoozed_until },
		})
	}

	question(id: number): TopicQuestion | null {
		const row = this.db.prepare('SELECT * FROM topic_questions WHERE id = ?').get(id) as QuestionRow | undefined
		return row ? toQuestion(row) : null
	}

	/** The question a Signals ask carries, or null. */
	questionBySignal(signalId: number): TopicQuestion | null {
		const row = this.db.prepare('SELECT * FROM topic_questions WHERE signal_id = ?').get(signalId) as
			| QuestionRow
			| undefined
		return row ? toQuestion(row) : null
	}

	/** Remember the Signals ask that carries a question for Jakub (closed together). */
	setQuestionSignal(id: number, signalId: number | null): void {
		this.db.prepare('UPDATE topic_questions SET signal_id = ? WHERE id = ?').run(signalId, id)
	}

	/** Answer an open question. The same answer again changes nothing; any other on a closed one is refused. */
	answer(id: number, text: string, by: string | undefined, now: Date): TopicQuestion {
		return this.answerQuestion(id, text, by, now, true)
	}

	/**
	 * `history` false when a decision answers the question in the same write: the decision's history row already
	 * carries the question and the text, so a second Answer row would say it twice.
	 */
	private answerQuestion(id: number, text: string, by: string | undefined, now: Date, history: boolean): TopicQuestion {
		const at = now.toISOString()
		const answer = cleanMultiline(text, TOPIC_LIMITS.answer, TOPIC_LIMITS.answerLines)
		if (answer === '') throw new TopicInvalidError('The answer is empty')
		const who = byOf(by)
		return this.transaction(() => {
			const row = this.requireQuestion(id)
			if (row.state === 'answered' && row.answer === answer) return toQuestion(row)
			if (row.state !== 'open') throw new TopicConflictError(`Question ${id} is already ${row.state}`)
			this.db
				.prepare(
					`UPDATE topic_questions SET state = 'answered', answer = ?, resolved_at = ?, resolved_by = ? WHERE id = ?`,
				)
				.run(answer, at, who, id)
			if (history) this.insertEvent(row.topic_id, 'answer', answer, who, at, row.text)
			this.touch(row.topic_id, at)
			this.resolved(row, 'topic.answer', answer, who, at)
			return toQuestion(this.requireQuestion(id))
		})
	}

	/**
	 * Open questions for Jakub bound to an Okena terminal (`helm topic ask --terminal`/`--deliver`) on topics not
	 * closed, newest first (questions of a pane long gone never crowd out live ones): TopicTerminalAnswers closes
	 * them when Jakub answers in that terminal.
	 */
	openTerminalQuestions(): TerminalQuestion[] {
		const rows = this.db
			.prepare(
				`SELECT q.id, q.topic_id, q.terminal, q.terminal_session, q.asked_at
				 FROM topic_questions q JOIN topics t ON t.id = q.topic_id
				 WHERE q.state = 'open' AND q.for_whom = 'jakub' AND q.terminal IS NOT NULL AND t.status <> 'done'
				 ORDER BY q.asked_at DESC, q.id DESC LIMIT ?`,
			)
			.all(TERMINAL_QUESTIONS_MAX) as {
			id: number
			topic_id: number
			terminal: string
			terminal_session: string | null
			asked_at: string
		}[]
		return rows.map(row => ({
			id: row.id,
			topicId: row.topic_id,
			terminal: row.terminal,
			session: row.terminal_session,
			askedAt: row.asked_at,
		}))
	}

	/**
	 * Jakub answered an open question bound to a terminal by prompting that agent directly (TopicTerminalAnswers):
	 * answered as Jakub with his prompt (clipped) plus TOPIC_TERMINAL_ANSWER_NOTE, at the prompt's time, and
	 * never delivered back (the agent already has the prompt). Null when it is no longer open, not bound to that
	 * terminal, or the prompt is not later than the question.
	 */
	answerFromTerminal(id: number, terminal: string, prompt: string, promptAt: Date, now: Date): TopicQuestion | null {
		const body = cleanMultiline(prompt, TERMINAL_ANSWER_TEXT, TERMINAL_ANSWER_LINES)
		if (body === '') return null
		const answer = `${body}\n\n${TOPIC_TERMINAL_ANSWER_NOTE}`
		// The prompt's own time places it in the history; never in the future.
		const at = new Date(Math.min(promptAt.getTime(), now.getTime())).toISOString()
		return this.transaction(() => {
			const row = this.db.prepare('SELECT * FROM topic_questions WHERE id = ?').get(id) as QuestionRow | undefined
			if (!row || row.state !== 'open' || row.for_whom !== 'jakub') return null
			if (!row.terminal || row.terminal !== terminal.toLowerCase()) return null
			if (!(Date.parse(row.asked_at) < promptAt.getTime())) return null
			this.db
				.prepare(
					`UPDATE topic_questions SET state = 'answered', answer = ?, resolved_at = ?, resolved_by = ? WHERE id = ?`,
				)
				.run(answer, at, LIVE_EVENT_JAKUB, id)
			this.insertEvent(row.topic_id, 'answer', answer, LIVE_EVENT_JAKUB, at, row.text)
			// The topic changed now (a catch-up may find an older prompt): never move updated_at back.
			this.touch(row.topic_id, now.toISOString())
			this.resolved(row, 'topic.answer', answer, LIVE_EVENT_JAKUB, at, { via: 'terminal' })
			return toQuestion(this.requireQuestion(id))
		})
	}

	/**
	 * Jakub wrote to the agent in the question's terminal after it was asked, but Helm cannot tell whether that
	 * answered it (TopicTerminalAnswers): one history note by Helm and a `topic.note` live event, the question
	 * stays open. False when the question is no longer open or was already marked.
	 */
	markTerminalReply(id: number, terminal: string, promptAt: Date, now: Date): boolean {
		const at = now.toISOString()
		return this.transaction(() => {
			const row = this.db.prepare('SELECT * FROM topic_questions WHERE id = ?').get(id) as QuestionRow | undefined
			if (!row || row.state !== 'open' || row.for_whom !== 'jakub') return false
			if (!row.terminal || row.terminal !== terminal.toLowerCase()) return false
			if (!(Date.parse(row.asked_at) < promptAt.getTime())) return false
			const topic = this.db.prepare('SELECT * FROM topics WHERE id = ?').get(row.topic_id) as TopicRow | undefined
			if (!topic) return false
			const text = `${TOPIC_TERMINAL_REPLY_NOTE} (question #${row.id}: ${gist(row.text)})`
			const marked = this.observe(
				row.topic_id,
				{ kind: 'note', text, source: TOPIC_WAKER, dedupeKey: `terminal-reply:q${row.id}`, at },
				now,
			)
			if (!marked) return false
			this.emit('topic.note', topic, {
				at,
				author: TOPIC_WAKER,
				text,
				detail: { kind: 'note', question: row.id, via: 'terminal' },
			})
			return true
		})
	}

	/** Drop an open question (no longer relevant). Already dropped changes nothing. */
	drop(id: number, reason: string | undefined, by: string | undefined, now: Date): TopicQuestion {
		const at = now.toISOString()
		const who = byOf(by)
		const why = clean(reason, TOPIC_LIMITS.source)
		return this.transaction(() => {
			const row = this.requireQuestion(id)
			if (row.state === 'dropped') return toQuestion(row)
			if (row.state !== 'open') throw new TopicConflictError(`Question ${id} is already ${row.state}`)
			this.db
				.prepare(
					`UPDATE topic_questions SET state = 'dropped', answer = ?, resolved_at = ?, resolved_by = ? WHERE id = ?`,
				)
				.run(why || null, at, who, id)
			this.resolved(row, 'topic.drop', why, who, at)
			this.insertEvent(
				row.topic_id,
				'question',
				`Question dropped: ${gist(row.text)}${why ? ` (${why})` : ''}`,
				who,
				at,
			)
			this.touch(row.topic_id, at)
			return toQuestion(this.requireQuestion(id))
		})
	}

	/** Open questions first (oldest first), then the latest answered/dropped ones. */
	questions(topicId: number): TopicQuestion[] {
		const open = this.db
			.prepare("SELECT * FROM topic_questions WHERE topic_id = ? AND state = 'open' ORDER BY asked_at, id")
			.all(topicId) as QuestionRow[]
		const resolved = this.db
			.prepare(
				"SELECT * FROM topic_questions WHERE topic_id = ? AND state <> 'open' ORDER BY resolved_at DESC, id DESC LIMIT ?",
			)
			.all(topicId, TOPIC_LIMITS.resolvedQuestionsShown) as QuestionRow[]
		return [...open, ...resolved].map(toQuestion)
	}

	/** Record a decision; with `question` the decision also answers that (open) question of the topic. */
	decide(ref: string | number, input: TopicDecide, now: Date): TopicDecision {
		const at = now.toISOString()
		const text = cleanMultiline(input.text, TOPIC_LIMITS.decision, TOPIC_LIMITS.decisionLines)
		if (text === '') throw new TopicInvalidError('The decision is empty')
		const by = byOf(input.by)
		const decidedAt = whenOf(input.at, at)
		const given = cleanMultiline(input.questionText, TOPIC_LIMITS.questionContext, TOPIC_LIMITS.questionContextLines)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			let asked = given
			let decidedBy = clean(input.decidedBy, TOPIC_LIMITS.by)
			if (input.question !== undefined) {
				const question = this.requireQuestion(input.question)
				if (question.topic_id !== topic.id)
					throw new TopicInvalidError(`Question ${input.question} is not in ${topic.slug}`)
				// Whoever answered the question decided (Jakub in Helm), unless the caller said otherwise.
				if (question.state === 'open') this.answerQuestion(question.id, text, by, now, false)
				else if (!decidedBy && question.state === 'answered' && question.resolved_by) decidedBy = question.resolved_by
				if (!asked)
					asked = cleanMultiline(question.text, TOPIC_LIMITS.questionContext, TOPIC_LIMITS.questionContextLines)
			}
			// The writer deciding is said once: `decidedBy` only when someone else decided.
			if (authorKey(decidedBy) === authorKey(by)) decidedBy = ''
			const source = clean(input.source, TOPIC_LIMITS.source)
			const info = this.db
				.prepare(
					`INSERT INTO topic_decisions (topic_id, text, question, question_id, decided_by, by, at, source, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(topic.id, text, asked, input.question ?? null, decidedBy, by, decidedAt, source, at)
			this.insertEvent(topic.id, 'decision', text, decidedBy || by, decidedAt, asked)
			this.touch(topic.id, at)
			this.emit('topic.decision', topic, {
				at,
				author: by,
				text,
				question: input.question ?? null,
				detail: {
					decidedAt,
					source: source || null,
					questionText: asked || null,
					decidedBy: decidedBy || null,
				},
			})
			return toDecision(
				this.db.prepare('SELECT * FROM topic_decisions WHERE id = ?').get(Number(info.lastInsertRowid)) as DecisionRow,
			)
		})
	}

	/** Newest first, bounded. */
	decisions(topicId: number): TopicDecision[] {
		return (
			this.db
				.prepare('SELECT * FROM topic_decisions WHERE topic_id = ? ORDER BY at DESC, id DESC LIMIT ?')
				.all(topicId, TOPIC_LIMITS.decisionsShown) as DecisionRow[]
		).map(toDecision)
	}

	/** Add a link (or relabel an existing one). */
	link(ref: string | number, input: TopicLinkInput, now: Date): TopicLink {
		const at = now.toISOString()
		const value = cleanTopicLinkRef(input.kind, input.ref)
		if (value === null) throw new TopicInvalidError(`Not a ${input.kind} link: ${oneLine(input.ref, 80)}`)
		const label = clean(input.label, TOPIC_LIMITS.linkLabel)
		const by = byOf(input.by)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			const existing = this.db
				.prepare('SELECT * FROM topic_links WHERE topic_id = ? AND kind = ? AND ref = ?')
				.get(topic.id, input.kind, value) as LinkRow | undefined
			if (existing) {
				if (input.label !== undefined && label !== existing.label) {
					this.db.prepare('UPDATE topic_links SET label = ? WHERE id = ?').run(label, existing.id)
					this.touch(topic.id, at)
				}
				return toLink(this.db.prepare('SELECT * FROM topic_links WHERE id = ?').get(existing.id) as LinkRow)
			}
			const count = this.db.prepare('SELECT COUNT(*) AS n FROM topic_links WHERE topic_id = ?').get(topic.id) as {
				n: number
			}
			if (count.n >= TOPIC_LIMITS.links)
				throw new TopicLimitError(`Too many links (${TOPIC_LIMITS.links}) in ${topic.slug}`)
			const info = this.db
				.prepare('INSERT INTO topic_links (topic_id, kind, ref, label, created_at) VALUES (?, ?, ?, ?, ?)')
				.run(topic.id, input.kind, value, label, at)
			this.insertEvent(
				topic.id,
				input.kind === 'meeting' ? 'meeting' : 'link',
				`${linkWord(input.kind)}: ${label || value}`,
				by,
				at,
			)
			this.emit('topic.link', topic, {
				at,
				author: by,
				text: `${linkWord(input.kind)}: ${label || value}`,
				detail: { kind: input.kind, ref: value },
			})
			this.touch(topic.id, at)
			return toLink(
				this.db.prepare('SELECT * FROM topic_links WHERE id = ?').get(Number(info.lastInsertRowid)) as LinkRow,
			)
		})
	}

	unlink(ref: string | number, linkId: number, by: string | undefined, now: Date): void {
		const at = now.toISOString()
		this.transaction(() => {
			const topic = this.requireRow(ref)
			const row = this.db.prepare('SELECT * FROM topic_links WHERE id = ? AND topic_id = ?').get(linkId, topic.id) as
				| LinkRow
				| undefined
			if (!row) throw new TopicNotFoundError(`Link ${linkId} in ${topic.slug}`)
			this.db.prepare('DELETE FROM topic_links WHERE id = ?').run(linkId)
			const line = `Unlinked ${linkWord(row.kind as TopicLinkKind)}: ${row.label || row.ref}`
			this.insertEvent(topic.id, 'link', line, byOf(by), at)
			this.emit('topic.link', topic, {
				at,
				author: byOf(by),
				text: line,
				detail: { kind: row.kind, ref: row.ref, removed: true },
			})
			this.touch(topic.id, at)
		})
	}

	links(topicId: number): TopicLink[] {
		return (
			this.db.prepare('SELECT * FROM topic_links WHERE topic_id = ? ORDER BY kind, id').all(topicId) as LinkRow[]
		).map(toLink)
	}

	/** Every link of every not-done topic (the observer's work list). */
	activeLinks(): TopicLink[] {
		return (
			this.db
				.prepare(
					`SELECT l.* FROM topic_links l JOIN topics t ON t.id = l.topic_id WHERE t.status <> 'done' ORDER BY l.topic_id, l.id`,
				)
				.all() as LinkRow[]
		).map(toLink)
	}

	// ---------- visuals (docs/plans/topics/visuals.md) ----------

	/**
	 * Attach a visual. Image bytes are already stored (the route wrote the file first); this only records them.
	 * A key hides the topic's older shown visuals with that key (`replaced_by`). Refused (429) when the topic
	 * would show more than `TOPIC_LIMITS.visuals`, or the question more than `TOPIC_LIMITS.questionVisuals`.
	 * Hidden rows beyond `TOPIC_LIMITS.visualsKept` are deleted, oldest first; their unreferenced images come
	 * back as `orphans`. The same visual already shown (same question, key, and image bytes or page URL) is
	 * returned as it is (`existing`), so a re-run command never doubles it. A question must be open (400).
	 */
	addVisual(
		ref: string | number,
		input: TopicVisualAdd,
		now: Date,
		embedHosts: readonly string[] = [],
	): TopicVisualWrite {
		const at = now.toISOString()
		const label = clean(input.label, TOPIC_LIMITS.visualLabel)
		const by = byOf(input.by)
		const rawKey = (input.key ?? '').trim()
		if (rawKey !== '' && !TOPIC_VISUAL_KEY.test(rawKey))
			throw new TopicInvalidError('Key: letters, digits, dots, dashes and underscores (at most 64)')
		const key = rawKey.toLowerCase()
		let url: string | null = null
		let image: TopicVisualImage | null = null
		if (input.kind === 'page') {
			// The route checked the embed allowlist; the store keeps only a credential-free http(s) link either way.
			url = signalAskLinkUrl(input.url.trim())
			if (url === null)
				throw new TopicInvalidError(`Not a web page (credential-free http or https): ${oneLine(input.url, 80)}`)
		} else {
			image = input.image
			if (
				!oneOf(TOPIC_IMAGE_TYPES, image.type) ||
				!/^[0-9a-f]{64}$/.test(image.sha256) ||
				![image.width, image.height, image.bytes].every(n => Number.isSafeInteger(n) && n > 0)
			)
				throw new TopicInvalidError('Not a stored image')
		}
		// A file name only, never the folder it came from (the history line reaches the phone and the vault).
		const name = clean((input.name ?? '').split(/[\\/]/).pop(), 120)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			if (input.question !== undefined) {
				const question = this.requireQuestion(input.question)
				if (question.topic_id !== topic.id)
					throw new TopicInvalidError(`Question ${questionIdLabel(input.question)} is not in ${topic.slug}`)
				// Only an open question shows its visuals beside it; one that is answered or dropped is history.
				if (question.state !== 'open')
					throw new TopicInvalidError(
						`Question ${questionIdLabel(input.question)} is ${question.state}; attach to the topic instead (leave out --question)`,
					)
			}
			const same = this.db
				.prepare(
					`SELECT * FROM topic_visuals WHERE topic_id = ? AND question_id IS ? AND kind = ? AND key = ?
					   AND hidden_at IS NULL AND ${input.kind === 'page' ? 'url = ?' : 'image_sha256 = ?'}
					 ORDER BY id DESC LIMIT 1`,
				)
				.get(topic.id, input.question ?? null, input.kind, key, input.kind === 'page' ? url : image?.sha256) as
				| VisualRow
				| undefined
			if (same) return { visual: toVisual(same, embedHosts), replaced: [], orphans: [], existing: true }
			const replacing =
				key === ''
					? []
					: (
							this.db
								.prepare('SELECT * FROM topic_visuals WHERE topic_id = ? AND key = ? AND hidden_at IS NULL')
								.all(topic.id, key) as VisualRow[]
						).map(row => row.id)
			const shown = (
				this.db
					.prepare('SELECT COUNT(*) AS n FROM topic_visuals WHERE topic_id = ? AND hidden_at IS NULL')
					.get(topic.id) as { n: number }
			).n
			if (shown - replacing.length >= TOPIC_LIMITS.visuals)
				throw new TopicLimitError(
					`${topic.slug} shows ${TOPIC_LIMITS.visuals} visuals already; hide one (helm topic hide) or replace one with --key`,
				)
			if (input.question !== undefined) {
				const onQuestion = (
					this.db
						.prepare('SELECT id FROM topic_visuals WHERE topic_id = ? AND question_id = ? AND hidden_at IS NULL')
						.all(topic.id, input.question) as { id: number }[]
				).filter(row => !replacing.includes(row.id)).length
				if (onQuestion >= TOPIC_LIMITS.questionVisuals)
					throw new TopicLimitError(
						`${questionIdLabel(input.question)} shows ${TOPIC_LIMITS.questionVisuals} visuals already; hide one or replace one with --key`,
					)
			}
			const info = this.db
				.prepare(
					`INSERT INTO topic_visuals (topic_id, question_id, kind, label, url, image_type, image_width, image_height,
					   image_bytes, image_sha256, key, added_by, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					topic.id,
					input.question ?? null,
					input.kind,
					label,
					url,
					image?.type ?? null,
					image?.width ?? null,
					image?.height ?? null,
					image?.bytes ?? null,
					image?.sha256 ?? null,
					key,
					by,
					at,
				)
			const id = Number(info.lastInsertRowid)
			if (replacing.length > 0)
				this.db
					.prepare(
						`UPDATE topic_visuals SET hidden_at = ?, replaced_by = ? WHERE id IN (${replacing.map(() => '?').join(',')})`,
					)
					.run(at, id, ...replacing)
			const row = this.requireVisualRow(topic.id, id)
			const { what, title } = visualWords(row, name)
			const question = input.question === undefined ? '' : ` (${questionIdLabel(input.question)})`
			const replaces = replacing.length > 0 ? ` replaces ${replacing.map(n => `#${n}`).join(', ')}` : ''
			const text = `${capital(what)}: ${title}${question}${replaces}`
			this.insertEvent(topic.id, 'link', text, by, at)
			this.emit('topic.link', topic, {
				at,
				author: by,
				text,
				detail: { visual: id, kind: input.kind, question: input.question ?? null },
			})
			this.touch(topic.id, at)
			const orphans = this.pruneVisuals(topic.id)
			return { visual: toVisual(row, embedHosts), replaced: replacing, orphans }
		})
	}

	/**
	 * Hide a visual or show it again. Showing a replaced one clears `replacedBy`. One Jakub hid (`hidden_by`) is shown
	 * again only by Jakub (409 for anyone else).
	 */
	setVisualHidden(
		ref: string | number,
		visualId: number,
		hidden: boolean,
		by: string | undefined,
		now: Date,
		embedHosts: readonly string[] = [],
	): TopicVisual {
		const at = now.toISOString()
		const who = byOf(by)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			const row = this.requireVisualRow(topic.id, visualId)
			if ((row.hidden_at !== null) === hidden) return toVisual(row, embedHosts)
			// What Jakub hid stays hidden until he shows it again: an agent never undoes his choice.
			if (!hidden && row.hidden_by === LIVE_EVENT_JAKUB && who !== LIVE_EVENT_JAKUB)
				throw new TopicConflictError(`Jakub hid visual #${row.id}; only he shows it again`)
			if (!hidden) {
				const shown = (
					this.db
						.prepare('SELECT COUNT(*) AS n FROM topic_visuals WHERE topic_id = ? AND hidden_at IS NULL')
						.get(topic.id) as { n: number }
				).n
				if (shown >= TOPIC_LIMITS.visuals)
					throw new TopicLimitError(`${topic.slug} shows ${TOPIC_LIMITS.visuals} visuals already; hide one first`)
				if (row.question_id !== null) {
					const onQuestion = (
						this.db
							.prepare(
								'SELECT COUNT(*) AS n FROM topic_visuals WHERE topic_id = ? AND question_id = ? AND hidden_at IS NULL',
							)
							.get(topic.id, row.question_id) as { n: number }
					).n
					if (onQuestion >= TOPIC_LIMITS.questionVisuals)
						throw new TopicLimitError(
							`${questionIdLabel(row.question_id)} shows ${TOPIC_LIMITS.questionVisuals} visuals already; hide one first`,
						)
				}
			}
			this.db
				.prepare(
					`UPDATE topic_visuals SET hidden_at = ?, hidden_by = ?${hidden ? '' : ', replaced_by = NULL'} WHERE id = ?`,
				)
				.run(hidden ? at : null, hidden ? who : '', row.id)
			const { what, title } = visualWords(row)
			const question = row.question_id === null ? '' : ` (${questionIdLabel(row.question_id)})`
			const text = `${hidden ? 'Hid' : 'Showed'} ${what}: ${title}${question}`
			this.insertEvent(topic.id, 'link', text, who, at)
			this.emit('topic.link', topic, {
				at,
				author: who,
				text,
				detail: { visual: row.id, kind: row.kind, question: row.question_id, hidden },
			})
			this.touch(topic.id, at)
			return toVisual(this.requireVisualRow(topic.id, row.id), embedHosts)
		})
	}

	/**
	 * Delete a visual. Its image comes back in `orphans` when no other row uses the same bytes. One Jakub hid is
	 * removed only by Jakub (409 for anyone else).
	 */
	removeVisual(
		ref: string | number,
		visualId: number,
		by: string | undefined,
		now: Date,
	): { removed: TopicVisual; orphans: TopicVisualImage[] } {
		const at = now.toISOString()
		const who = byOf(by)
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			const row = this.requireVisualRow(topic.id, visualId)
			if (row.hidden_by === LIVE_EVENT_JAKUB && who !== LIVE_EVENT_JAKUB)
				throw new TopicConflictError(`Jakub hid visual #${row.id}; only he removes it`)
			this.db.prepare('DELETE FROM topic_visuals WHERE id = ?').run(row.id)
			// Visuals it had replaced no longer name it.
			this.db.prepare('UPDATE topic_visuals SET replaced_by = NULL WHERE replaced_by = ?').run(row.id)
			const { what, title } = visualWords(row)
			const question = row.question_id === null ? '' : ` (${questionIdLabel(row.question_id)})`
			const text = `Removed ${what}: ${title}${question}`
			this.insertEvent(topic.id, 'link', text, who, at)
			this.emit('topic.link', topic, {
				at,
				author: who,
				text,
				detail: { visual: row.id, kind: row.kind, question: row.question_id, removed: true },
			})
			this.touch(topic.id, at)
			const removed = toVisual(row, [])
			return { removed, orphans: this.unreferenced([removed.image]) }
		})
	}

	/**
	 * A topic's visuals, newest first: every shown one and the newest `TOPIC_LIMITS.hiddenVisualsShown` hidden ones
	 * (all of them with `all`). `embedHosts` are Settings' extra embed hosts (a page's `embeddable`).
	 */
	visuals(topicId: number, embedHosts: readonly string[] = [], options: { all?: boolean } = {}): TopicVisual[] {
		const rows = this.db
			.prepare('SELECT * FROM topic_visuals WHERE topic_id = ? ORDER BY created_at DESC, id DESC')
			.all(topicId) as VisualRow[]
		let hidden = 0
		return rows
			.filter(row => {
				if (options.all || row.hidden_at === null) return true
				hidden += 1
				return hidden <= TOPIC_LIMITS.hiddenVisualsShown
			})
			.map(row => toVisual(row, embedHosts))
	}

	/** One visual of this topic; null when it is not one of its visuals. */
	visual(topicId: number, visualId: number, embedHosts: readonly string[] = []): TopicVisual | null {
		const row = this.db.prepare('SELECT * FROM topic_visuals WHERE id = ? AND topic_id = ?').get(visualId, topicId) as
			| VisualRow
			| undefined
		return row ? toVisual(row, embedHosts) : null
	}

	/** Whether any visual (of any topic, hidden or not) still uses these image bytes. */
	visualShaInUse(sha256: string): boolean {
		return this.db.prepare('SELECT 1 FROM topic_visuals WHERE image_sha256 = ? LIMIT 1').get(sha256) !== undefined
	}

	/** Every image a visual uses (the startup sweep keeps these files). */
	allVisualShas(): Set<string> {
		const rows = this.db
			.prepare('SELECT DISTINCT image_sha256 AS sha FROM topic_visuals WHERE image_sha256 IS NOT NULL')
			.all() as { sha: string }[]
		return new Set(rows.map(row => row.sha))
	}

	private requireVisualRow(topicId: number, visualId: number): VisualRow {
		const row = this.db.prepare('SELECT * FROM topic_visuals WHERE id = ? AND topic_id = ?').get(visualId, topicId) as
			| VisualRow
			| undefined
		if (!row) throw new TopicNotFoundError(`Visual ${visualId}`)
		return row
	}

	/** Of these images, the ones no visual uses any more (each once). */
	private unreferenced(images: readonly (TopicVisualImage | null)[]): TopicVisualImage[] {
		const out: TopicVisualImage[] = []
		for (const image of images) {
			if (!image || out.some(seen => seen.sha256 === image.sha256)) continue
			if (!this.visualShaInUse(image.sha256)) out.push(image)
		}
		return out
	}

	/** Delete the oldest hidden visuals beyond `TOPIC_LIMITS.visualsKept`; returns their unreferenced images. */
	private pruneVisuals(topicId: number): TopicVisualImage[] {
		const total = (
			this.db.prepare('SELECT COUNT(*) AS n FROM topic_visuals WHERE topic_id = ?').get(topicId) as {
				n: number
			}
		).n
		const excess = total - TOPIC_LIMITS.visualsKept
		if (excess <= 0) return []
		const rows = this.db
			.prepare(
				'SELECT * FROM topic_visuals WHERE topic_id = ? AND hidden_at IS NOT NULL ORDER BY created_at, id LIMIT ?',
			)
			.all(topicId, excess) as VisualRow[]
		if (rows.length === 0) return []
		const ids = rows.map(row => row.id)
		const marks = ids.map(() => '?').join(',')
		this.db.prepare(`DELETE FROM topic_visuals WHERE id IN (${marks})`).run(...ids)
		this.db.prepare(`UPDATE topic_visuals SET replaced_by = NULL WHERE replaced_by IN (${marks})`).run(...ids)
		return this.unreferenced(rows.map(row => toVisual(row, []).image))
	}

	/**
	 * Open agent asks filed with `--topic`, per topic slug, not counting the asks that carry a Topic
	 * question (those count as questions).
	 */
	openAskCounts(): Map<string, number> {
		const rows = this.db
			.prepare(
				`SELECT topic, COUNT(*) AS n FROM signal_threads
				 WHERE topic IS NOT NULL AND source = 'agent' AND kind = 'ask' AND state <> 'done'
				   AND id NOT IN (SELECT signal_id FROM topic_questions WHERE signal_id IS NOT NULL)
				 GROUP BY topic`,
			)
			.all() as { topic: string; n: number }[]
		return new Map(rows.map(row => [row.topic, row.n]))
	}

	/** A history line written by hand (`helm topic log`). */
	log(ref: string | number, input: TopicLog, now: Date): TopicEvent {
		const at = now.toISOString()
		const text = cleanMultiline(input.text, TOPIC_LIMITS.eventText, TOPIC_LIMITS.eventLines)
		if (text === '') throw new TopicInvalidError('The entry is empty')
		const kind = input.kind ?? 'note'
		return this.transaction(() => {
			const topic = this.requireRow(ref)
			const id = this.insertEvent(topic.id, kind, text, byOf(input.by), whenOf(input.at, at))
			this.touch(topic.id, at)
			this.emit('topic.note', topic, {
				at,
				author: byOf(input.by),
				text,
				detail: { kind, loggedAt: whenOf(input.at, at) },
			})
			return toEvent(this.db.prepare('SELECT * FROM topic_events WHERE id = ?').get(id) as EventRow)
		})
	}

	/**
	 * A change Helm saw itself (a worktree appeared, a PR merged). The dedupe key makes it idempotent:
	 * false when that change is already in the history. Does not bump `updated_at` (that is for writes).
	 */
	observe(topicId: number, observation: TopicObservation, now: Date): boolean {
		const key = clean(observation.dedupeKey, 400)
		if (key === '') return false
		const text = cleanMultiline(observation.text, TOPIC_LIMITS.eventText, TOPIC_LIMITS.eventLines)
		if (text === '') return false
		const info = this.db
			.prepare(
				`INSERT OR IGNORE INTO topic_events (topic_id, at, kind, text, source, dedupe_key, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				topicId,
				whenOf(observation.at, now.toISOString()),
				oneOf(TOPIC_EVENT_KINDS, observation.kind) ? observation.kind : 'note',
				text,
				clean(observation.source, TOPIC_LIMITS.by),
				key,
				now.toISOString(),
			)
		if (info.changes > 0) this.pruneEvents(topicId)
		return info.changes > 0
	}

	/**
	 * Newest first, bounded. An Answer row written in the same moment as a Decision row with the same text and
	 * question (`answer --decide` before decisions stopped writing it) is left out: one entry, not two.
	 */
	events(topicId: number, limit: number = TOPIC_LIMITS.eventsShown): TopicEvent[] {
		const bounded = Math.max(1, Math.min(limit, TOPIC_LIMITS.events))
		const rows = this.db
			.prepare('SELECT * FROM topic_events WHERE topic_id = ? ORDER BY at DESC, id DESC LIMIT ?')
			.all(topicId, Math.min(bounded * 2, TOPIC_LIMITS.events)) as EventRow[]
		return withoutDecisionAnswers(rows).slice(0, bounded).map(toEvent)
	}

	/**
	 * After a question was answered or dropped: the live event, and when it is bound to a terminal and
	 * someone other than its asker resolved it, a pending delivery (TopicAnswerDelivery types it in).
	 */
	private resolved(
		row: QuestionRow,
		kind: 'topic.answer' | 'topic.drop',
		text: string,
		who: string,
		at: string,
		options: { via?: 'terminal' } = {},
	): void {
		const topic = this.requireRow(row.topic_id)
		// Answered in the asking agent's own terminal: it already has the answer, nothing to type in.
		const deliver =
			options.via !== 'terminal' &&
			row.terminal !== null &&
			row.terminal !== undefined &&
			authorKey(who) !== authorKey(row.asked_by)
		if (deliver)
			this.db
				.prepare(
					`UPDATE topic_questions SET delivery_state = 'pending', delivery_detail = NULL, delivery_attempts = 0,
					   delivery_next_at = NULL, delivery_at = NULL
					 WHERE id = ?`,
				)
				.run(row.id)
		this.emit(kind, topic, {
			at,
			author: who,
			text,
			question: row.id,
			terminal: row.terminal ?? null,
			detail: {
				question: gist(row.text),
				askedBy: row.asked_by,
				for: row.for_whom,
				deliver,
				...(options.via ? { via: options.via } : {}),
			},
		})
	}

	// ---------- typing answers into the asking agent's terminal (TopicAnswerDelivery) ----------

	/** Deliveries due now: pending, and not waiting for a later retry. Oldest first. */
	dueDeliveries(now: Date, limit = 20): TopicDeliveryJob[] {
		const rows = this.db
			.prepare(
				`SELECT q.*, t.slug AS topic_slug, t.title AS topic_title FROM topic_questions q JOIN topics t ON t.id = q.topic_id
				 WHERE q.delivery_state = 'pending' AND q.terminal IS NOT NULL
				   AND (q.delivery_next_at IS NULL OR q.delivery_next_at <= ?)
				 ORDER BY q.resolved_at, q.id LIMIT ?`,
			)
			.all(now.toISOString(), limit) as (QuestionRow & { topic_slug: string; topic_title: string })[]
		return rows.map(row => ({
			questionId: row.id,
			topicSlug: row.topic_slug,
			topicTitle: row.topic_title,
			question: row.text,
			state: row.state === 'dropped' ? 'dropped' : 'answered',
			answer: row.answer,
			resolvedBy: row.resolved_by ?? '',
			askedBy: row.asked_by,
			terminal: row.terminal as string,
			session: row.terminal_session ?? null,
			attempts: row.delivery_attempts ?? 0,
			resolvedAt: row.resolved_at ?? now.toISOString(),
		}))
	}

	/** When the next waiting retry is due (null when none waits). */
	nextDeliveryAt(): Date | null {
		const row = this.db
			.prepare(
				"SELECT MIN(delivery_next_at) AS at FROM topic_questions WHERE delivery_state = 'pending' AND delivery_next_at IS NOT NULL",
			)
			.get() as { at: string | null }
		return row.at ? new Date(row.at) : null
	}

	/** Take a pending delivery for sending; false when someone else took it or it is no longer pending. */
	claimDelivery(questionId: number): boolean {
		const info = this.db
			.prepare("UPDATE topic_questions SET delivery_state = 'sending' WHERE id = ? AND delivery_state = 'pending'")
			.run(questionId)
		return info.changes > 0
	}

	/** Record how a delivery ended (or when to retry); a final outcome is a `topic.delivery` live event. */
	finishDelivery(questionId: number, outcome: TopicDeliveryOutcome, now: Date): void {
		const at = now.toISOString()
		const detail = outcome.detail === null ? null : clean(outcome.detail, 300)
		this.transaction(() => {
			const row = this.requireQuestion(questionId)
			if (row.delivery_state !== 'sending') return
			if (outcome.state === 'retry') {
				this.db
					.prepare(
						`UPDATE topic_questions SET delivery_state = 'pending', delivery_detail = ?,
						   delivery_attempts = delivery_attempts + ?, delivery_next_at = ?
						 WHERE id = ?`,
					)
					.run(detail, outcome.waiting ? 0 : 1, outcome.at.toISOString(), questionId)
				return
			}
			this.db
				.prepare(
					`UPDATE topic_questions SET delivery_state = ?, delivery_detail = ?, delivery_attempts = delivery_attempts + 1,
					   delivery_next_at = NULL, delivery_at = ?
					 WHERE id = ?`,
				)
				.run(outcome.state, detail, at, questionId)
			// The asking agent moved (same Claude session, new terminal): its questions follow it there, so the
			// next answer goes straight to it and an answer typed in its new terminal closes them.
			const movedTo = outcome.state !== 'failed' && outcome.terminal ? outcome.terminal.toLowerCase() : null
			const movedFrom = row.terminal
			if (movedTo && movedFrom && movedTo !== movedFrom && row.terminal_session)
				this.db
					.prepare(
						`UPDATE topic_questions SET terminal = ?
						 WHERE terminal = ? AND terminal_session = ?
						   AND (id = ? OR state = 'open' OR delivery_state IN ('pending', 'sending'))`,
					)
					.run(movedTo, movedFrom, row.terminal_session, questionId)
			// The event names where the answer went (or was last looked for), also when that failed there.
			const terminal = outcome.terminal ? outcome.terminal.toLowerCase() : (row.terminal ?? null)
			const topic = this.requireRow(row.topic_id)
			const words = {
				delivered: 'Answer typed into the asking agent’s terminal',
				queued: 'Answer queued for the asking agent (typed when its turn ends)',
				failed: 'Answer not delivered to the asking agent',
				unconfirmed: 'Answer may not have reached the asking agent',
			}[outcome.state]
			this.insertEvent(row.topic_id, 'agent', `${words}${detail ? `: ${detail}` : ''} (#${row.id})`, 'Helm', at)
			this.emit('topic.delivery', topic, {
				at,
				author: 'Helm',
				text: detail ? `${words}: ${detail}` : words,
				question: row.id,
				terminal,
				detail: {
					outcome: outcome.state,
					reason: detail,
					askedBy: row.asked_by,
					...(movedTo && movedTo !== movedFrom ? { movedFrom: row.terminal } : {}),
				},
			})
		})
	}

	/** After a restart: a delivery left `sending` may have been typed; never send it twice. */
	recoverDeliveries(now: Date): Pick<TopicDeliveryJob, 'questionId' | 'terminal'>[] {
		const rows = this.db.prepare("SELECT id, terminal FROM topic_questions WHERE delivery_state = 'sending'").all() as {
			id: number
			terminal: string | null
		}[]
		for (const { id } of rows) this.finishDelivery(id, { state: 'unconfirmed', detail: RESTARTED_WHILE_SENDING }, now)
		return rows.map(row => ({ questionId: row.id, terminal: row.terminal ?? '' }))
	}

	private row(ref: string | number): TopicRow | null {
		if (typeof ref === 'number') {
			return (this.db.prepare('SELECT * FROM topics WHERE id = ?').get(ref) as TopicRow | undefined) ?? null
		}
		const text = ref.trim()
		const numeric = /^#?(\d{1,9})$/.exec(text)
		if (numeric?.[1]) return this.row(Number(numeric[1]))
		if (TOPIC_SLUG.test(text)) {
			const bySlug = this.db.prepare('SELECT * FROM topics WHERE slug = ?').get(text) as TopicRow | undefined
			if (bySlug) return bySlug
		}
		// Its readable id (`HELM·7`, `helm7`, `helm-7`, D46). New slugs never read like one (reservedTopicSlug);
		// an older slug that does still wins above.
		const labelled = parseTopicIdLabel(text)
		if (labelled === null) return null
		return (
			(this.db.prepare('SELECT * FROM topics WHERE code = ? AND seq = ?').get(labelled.code, labelled.seq) as
				| TopicRow
				| undefined) ?? null
		)
	}

	private requireRow(ref: string | number): TopicRow {
		const row = this.row(ref)
		if (!row) throw new TopicNotFoundError(`Topic ${ref}`)
		return row
	}

	private requireQuestion(id: number): QuestionRow {
		const row = this.db.prepare('SELECT * FROM topic_questions WHERE id = ?').get(id) as QuestionRow | undefined
		if (!row) throw new TopicNotFoundError(`Question ${id}`)
		return row
	}

	private touch(topicId: number, at: string): void {
		this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(at, topicId)
	}

	/** One history row; `context` is the question an answer or a decision replies to. */
	private insertEvent(
		topicId: number,
		kind: TopicEventKind,
		text: string,
		source: string,
		at: string,
		context = '',
	): number {
		const info = this.db
			.prepare(
				'INSERT INTO topic_events (topic_id, at, kind, text, context, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
			)
			.run(
				topicId,
				at,
				kind,
				cleanMultiline(text, TOPIC_LIMITS.eventText, TOPIC_LIMITS.eventLines) || kind,
				cleanMultiline(context, TOPIC_LIMITS.questionContext, TOPIC_LIMITS.questionContextLines),
				clean(source, TOPIC_LIMITS.by),
				new Date().toISOString(),
			)
		this.pruneEvents(topicId)
		return Number(info.lastInsertRowid)
	}

	private pruneEvents(topicId: number): void {
		this.db
			.prepare(
				`DELETE FROM topic_events WHERE topic_id = ? AND id NOT IN (
				   SELECT id FROM topic_events WHERE topic_id = ? ORDER BY at DESC, id DESC LIMIT ?
				 )`,
			)
			.run(topicId, topicId, TOPIC_LIMITS.events)
	}
}

function linkWord(kind: TopicLinkKind): string {
	switch (kind) {
		case 'branch':
			return 'Branch'
		case 'pr':
			return 'Pull request'
		case 'task':
			return 'Task'
		case 'meeting':
			return 'Meeting'
		case 'doc':
			return 'Document'
		case 'url':
			return 'Link'
	}
}
