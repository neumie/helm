// Topics in Helm Remote (docs/remote/topics-v1.md): the phone's read model over the host's
// `RemoteTopicSummary`/`RemoteTopicDetail` projection, plus the one controller that polls it and
// admits answers. Pure helpers first (they mirror the desktop column's words in
// app/src/renderer/topics/model.ts on the narrower Remote type), then `RemoteTopicsController` and
// its React hook.
import { useEffect, useState, useSyncExternalStore } from 'react'
import {
	type RemoteTopicDetail,
	type RemoteTopicEvent,
	type RemoteTopicSummary,
	type RemoteTopicVisual,
	type RemoteTopicsResponse,
	TOPICS_IMAGE_CONCURRENCY,
} from '../../../../src/remote/topics-protocol.js'
import { TOPIC_LIMITS, type TopicStatus } from '../../../../src/topics/contract.js'
import {
	TOPIC_WRITE_RECEIPT,
	TOPIC_WRITE_UNCONFIRMED,
	type TopicWriteKind,
	topicWriteRefusal,
} from '../../../../src/topics/write-rules.js'
import { HISTORY_FILTERS } from '../topics/model.js'
import { RemoteAccessError, RemoteTopicsError, type RemoteTransport } from './transport.js'

// ---------- pure presentation rules ----------

// The desktop column's words and glyphs (design-system §3.31), one table for both surfaces.
export {
	EVENT_GLYPH as TOPIC_EVENT_GLYPH,
	EVENT_WORD as TOPIC_EVENT_WORD,
	HISTORY_FILTERS as TOPIC_HISTORY_FILTERS,
	TURN_GLYPH as TOPIC_TURN_GLYPH,
	TURN_WORD as TOPIC_TURN_WORD,
} from '../topics/model.js'

/** Jakub's answer, in UTF-16 units: `TOPIC_LIMITS.answer`, which the daemon enforces. */
export const TOPIC_ANSWER_MAX = TOPIC_LIMITS.answer

const MINUTE = 60_000

export const topicTime = (iso: string | null | undefined): number => {
	const value = iso ? Date.parse(iso) : Number.NaN
	return Number.isFinite(value) ? value : 0
}

/** `now`, `8m`, `3h`, `2d`. */
export function topicAge(iso: string, now: number): string {
	const minutes = Math.floor(Math.max(0, now - topicTime(iso)) / MINUTE)
	if (minutes < 1) return 'now'
	if (minutes < 60) return `${minutes}m`
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`
	return `${Math.floor(minutes / (24 * 60))}d`
}

/** Topics in the host's order, grouped by area; areas keep first appearance, `Other` (no area) last. */
export function remoteTopicsByArea(
	topics: readonly RemoteTopicSummary[],
): { area: string; topics: RemoteTopicSummary[] }[] {
	const groups = new Map<string, RemoteTopicSummary[]>()
	for (const topic of topics) {
		const area = topic.area.trim()
		const list = groups.get(area) ?? []
		list.push(topic)
		groups.set(area, list)
	}
	const named = [...groups].filter(([area]) => area !== '').map(([area, list]) => ({ area, topics: list }))
	const other = groups.get('')
	return other ? [...named, { area: 'Other', topics: other }] : named
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })

export function topicDay(iso: string, now: number): string {
	const at = new Date(topicTime(iso))
	const today = new Date(now)
	const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
	const days = Math.round((start(today) - start(at)) / (24 * 60 * MINUTE))
	if (days === 0) return 'Today'
	if (days === 1) return 'Yesterday'
	return dayFormat.format(at)
}

export const topicClock = (iso: string): string => timeFormat.format(new Date(topicTime(iso)))

/** Events of the chosen filter, newest first, grouped by day. */
export function remoteTopicHistory(
	events: readonly RemoteTopicEvent[],
	filter: number,
	now: number,
): { day: string; events: RemoteTopicEvent[] }[] {
	const kinds = HISTORY_FILTERS[filter]?.kinds ?? null
	const shown = [...events]
		.filter(event => !kinds || kinds.includes(event.kind))
		.sort((a, b) => topicTime(b.at) - topicTime(a.at) || b.id - a.id)
	const days: { day: string; events: RemoteTopicEvent[] }[] = []
	for (const event of shown) {
		const day = topicDay(event.at, now)
		const last = days.at(-1)
		if (last?.day === day) last.events.push(event)
		else days.push({ day, events: [event] })
	}
	return days
}

// ---------- controller ----------

export interface TopicAnswer {
	status: 'sending' | 'failed' | 'unknown'
	message: string
}

export interface RemoteTopicsState {
	/** `unsupported`: the host has no Topics; the destination is not offered. */
	status: 'loading' | 'ready' | 'unavailable' | 'unsupported' | 'access-ended'
	response: RemoteTopicsResponse | null
	/** The last list read failed; the list on screen is older. */
	stale: boolean
	canAnswer: boolean
	/** The page of each opened topic, as last read. */
	details: ReadonlyMap<string, RemoteTopicDetail>
	/** A topic page that could not be read (slug → words). */
	detailErrors: ReadonlyMap<string, string>
	/** Answers in flight or refused, by `<slug>:<question id>`. */
	answers: ReadonlyMap<string, TopicAnswer>
	/** Close / pause / reopen in flight or refused, by topic slug. */
	statusChanges: ReadonlyMap<string, TopicStatusChange>
	/** Jakub's own note or decision (§9 ruling 143) in flight, refused or recorded, by topic slug. */
	writes: ReadonlyMap<string, TopicWrite>
	/** The open topic's image visuals, by `topicVisualKey` (docs/plans/topics/visuals.md §7). */
	images: ReadonlyMap<string, TopicImage>
}

/** An image visual's bytes on this phone: a `blob:` URL while the topic is open, revoked when it leaves. */
export interface TopicImage {
	status: 'loading' | 'ready' | 'failed'
	/** The `blob:` URL, only when ready. */
	url: string | null
}

export interface TopicWrite {
	/** `sent`: recorded (its receipt shows until the next edit). */
	status: 'sending' | 'failed' | 'unknown' | 'sent'
	as: TopicWriteKind
	message: string
}

export interface TopicStatusChange {
	status: 'sending' | 'failed' | 'unknown'
	/** The status asked for. */
	to: TopicStatus
	/** A snooze: the time asked for (null = paused with no date); absent for a plain status change. */
	until?: string | null
	message: string
}

const INITIAL: RemoteTopicsState = {
	status: 'loading',
	response: null,
	stale: false,
	canAnswer: false,
	details: new Map(),
	detailErrors: new Map(),
	answers: new Map(),
	statusChanges: new Map(),
	writes: new Map(),
	images: new Map(),
}

export const TOPICS_SHOWN_POLL_MS = 5_000

export interface TopicsClock {
	set(callback: () => void, ms: number): ReturnType<typeof setTimeout>
	clear(timer: ReturnType<typeof setTimeout>): void
	hidden(): boolean
}

const browserClock: TopicsClock = {
	// Arrow wrappers: a native timer called with this object as `this` throws `Illegal invocation`.
	set: (callback, ms) => setTimeout(callback, ms),
	clear: timer => clearTimeout(timer),
	hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
}

/** Blob URLs for image visuals; injectable so Node tests can count them. */
export interface TopicImageUrls {
	create(blob: Blob): string
	revoke(url: string): void
}

const browserUrls: TopicImageUrls = {
	create: blob => URL.createObjectURL(blob),
	revoke: url => URL.revokeObjectURL(url),
}

export const topicAnswerKey = (slug: string, questionId: number): string => `${slug}:${questionId}`
/** One image visual's bytes on this phone: a new hash is a new image (a replaced screenshot never shows stale). */
export const topicVisualKey = (slug: string, visual: Pick<RemoteTopicVisual, 'id' | 'sha256'>): string =>
	`${slug}:${visual.id}:${visual.sha256 ?? ''}`
/** The draft key of Jakub's own field on a topic (never a question key: those carry `:<id>`). */
export const topicWriteKey = (slug: string): string => `${slug}:write`

const sameList = (a: RemoteTopicsResponse | null, b: RemoteTopicsResponse): boolean =>
	!!a && JSON.stringify({ ...a, generatedAt: '' }) === JSON.stringify({ ...b, generatedAt: '' })

function answerFailure(error: unknown): TopicAnswer {
	const reason = error instanceof RemoteTopicsError ? error.reason : error instanceof RemoteAccessError ? '' : 'unknown'
	switch (reason) {
		case 'unknown':
			return { status: 'unknown', message: 'Not confirmed. Check the topic before answering again.' }
		case 'stale':
			return { status: 'failed', message: 'Not sent: this question is no longer open.' }
		case 'stale_target':
			return { status: 'failed', message: 'Not sent: Helm Remote restarted. Read it again.' }
		case 'not_found':
			return { status: 'failed', message: 'Not sent: this question is gone.' }
		case 'forbidden':
			return { status: 'failed', message: 'This device can only read Topics.' }
		case 'unavailable':
			return { status: 'failed', message: 'Not sent: Helm on your Mac is unavailable.' }
		default:
			return { status: 'failed', message: 'Not sent. Read the topic again before retrying.' }
	}
}

function statusFailure(error: unknown, to: TopicStatus): TopicStatusChange {
	const reason = error instanceof RemoteTopicsError ? error.reason : error instanceof RemoteAccessError ? '' : 'unknown'
	const fail = (message: string): TopicStatusChange => ({ status: 'failed', to, message })
	switch (reason) {
		case 'unknown':
			return { status: 'unknown', to, message: 'Not confirmed. Read the topic before trying again.' }
		case 'stale':
			return fail('Not changed: the topic changed meanwhile.')
		case 'stale_target':
			return fail('Not changed: Helm Remote restarted. Read it again.')
		case 'not_found':
			return fail('Not changed: this topic is gone.')
		case 'forbidden':
			return fail('This device can only read Topics.')
		case 'unavailable':
			return fail('Not changed: Helm on your Mac is unavailable.')
		default:
			return fail('Not changed. Read the topic again before retrying.')
	}
}

function writeFailure(error: unknown, as: TopicWriteKind): TopicWrite {
	const reason = error instanceof RemoteTopicsError ? error.reason : error instanceof RemoteAccessError ? '' : 'unknown'
	const fail = (message: string): TopicWrite => ({ status: 'failed', as, message })
	switch (reason) {
		case 'unknown':
			return { status: 'unknown', as, message: TOPIC_WRITE_UNCONFIRMED }
		case 'stale_target':
			return fail('Not sent: Helm Remote restarted. Read it again.')
		case 'not_found':
			return fail('Not sent: this topic is gone.')
		case 'forbidden':
			return fail('This device can only read Topics.')
		case 'unavailable':
			return fail('Not sent: Helm on your Mac is unavailable.')
		default:
			return fail('Not sent. Read the topic again before retrying.')
	}
}

/**
 * Reads the host's Topics list once to learn whether the host has Topics, then every 5 s while the
 * destination is shown and nothing otherwise (Topics adds no navigation count: its questions for
 * Jakub already show in Signals). Reads one topic's page when it opens and again when the list says
 * it changed. Reads never overlap and every result is fenced by a generation. 401, and 403 or 404 on
 * the list, retire it. An answer is single-flight per question, admitted synchronously against this
 * mutable record, and never retried.
 */
export class RemoteTopicsController {
	private state: RemoteTopicsState
	private listeners = new Set<() => void>()
	private generation = 0
	private running: AbortController | null = null
	private timer: ReturnType<typeof setTimeout> | undefined
	private connected = false
	private shown = false
	private retired = false
	private open: string | null = null
	private detailReads = new Map<string, AbortController>()
	private details = new Map<string, RemoteTopicDetail>()
	private detailErrors = new Map<string, string>()
	private answers = new Map<string, TopicAnswer>()
	private statusChanges = new Map<string, TopicStatusChange>()
	private writes = new Map<string, TopicWrite>()
	private drafts = new Map<string, string>()
	/**
	 * The open topic's images: memory only (never Cache Storage or the worker), at most
	 * `TOPICS_IMAGE_CONCURRENCY` reads at once, every `blob:` URL revoked when its image leaves the page, the topic
	 * closes, access ends or the controller disconnects.
	 */
	private images = new Map<
		string,
		{
			slug: string
			visual: RemoteTopicVisual
			image: TopicImage
			read: AbortController | null
			queued: boolean
			/** Gives the read's slot back (once): when it settles, or at once when the image leaves. */
			release: (() => void) | null
		}
	>()
	private imageQueue: string[] = []
	private imagesActive = 0

	constructor(
		private transport: RemoteTransport,
		private clock: TopicsClock = browserClock,
		private urls: TopicImageUrls = browserUrls,
	) {
		this.state = transport.topics ? INITIAL : { ...INITIAL, status: 'unsupported' }
	}

	getSnapshot = (): RemoteTopicsState => this.state
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	/** Starts reading; the returned function stops it (StrictMode may connect twice). */
	connect(): () => void {
		this.connected = true
		this.schedule(0)
		if (this.syncImages()) this.publish()
		return () => {
			this.connected = false
			this.stop()
			if (this.images.size > 0) {
				this.dropImages()
				this.publish()
			}
		}
	}

	setShown(shown: boolean): void {
		if (this.shown === shown) return
		this.shown = shown
		if (!this.connected) return
		this.stop()
		if (shown) this.schedule(0)
	}

	/** visibilitychange: a hidden page reads nothing; coming back reads at once while shown. */
	setHidden(hidden: boolean): void {
		if (!this.connected) return
		this.stop()
		if (!hidden && this.shown) this.schedule(0)
	}

	draft(questionKey: string): string {
		return this.drafts.get(questionKey) ?? ''
	}

	setDraft(questionKey: string, text: string): void {
		if (text === '') this.drafts.delete(questionKey)
		else this.drafts.set(questionKey, text)
	}

	/** The page of a topic: its last read, else null while the first read runs. */
	detail(slug: string): RemoteTopicDetail | null {
		return this.details.get(slug) ?? null
	}

	/** Opens a topic's page (reads it now); `null` closes it. */
	setOpen(slug: string | null): void {
		this.open = slug
		if (this.syncImages()) this.publish()
		if (slug !== null) this.readDetail(slug)
	}

	/** Reads a failed image again (an explicit tap; failures are never retried on their own). */
	retryImage(key: string): void {
		const entry = this.images.get(key)
		if (!entry || entry.image.status !== 'failed' || this.retired) return
		entry.image = { status: 'loading', url: null }
		entry.queued = true
		this.imageQueue.push(key)
		this.publish()
		this.pumpImages()
	}

	/** Re-reads an open page whose first read failed. */
	retryDetail(slug: string): void {
		this.readDetail(slug)
	}

	/**
	 * Sends Jakub's answer. False when refused before anything was sent (empty, too long, no grant,
	 * an answer for this question already in flight or unconfirmed, nothing read yet).
	 */
	answer(slug: string, questionId: number, text: string): false | Promise<TopicAnswer | null> {
		const send = this.transport.answerTopic
		const hostEpoch = this.state.response?.hostEpoch
		const key = topicAnswerKey(slug, questionId)
		const trimmed = text.trim()
		const existing = this.answers.get(key)
		if (!send || !hostEpoch || this.retired || !this.state.canAnswer) return false
		if (trimmed === '' || trimmed.length > TOPIC_ANSWER_MAX) return false
		if (existing && existing.status !== 'failed') return false
		const sending: TopicAnswer = { status: 'sending', message: 'Sending…' }
		this.answers.set(key, sending)
		this.publish()
		const generation = this.generation
		return send(slug, questionId, { text: trimmed, hostEpoch }, new AbortController().signal).then(
			result => {
				if (this.retired || this.answers.get(key) !== sending) return null
				this.answers.delete(key)
				this.drafts.delete(key)
				// A page read that started before the answer must not put the question back.
				this.detailReads.get(slug)?.abort()
				this.detailReads.delete(slug)
				this.details.set(slug, result.topic)
				this.detailErrors.delete(slug)
				this.publish()
				// The list's counts moved with it.
				if (generation === this.generation && this.shown) {
					this.stop()
					this.schedule(0)
				}
				return null
			},
			(error: unknown) => {
				if (this.retired || this.answers.get(key) !== sending) return null
				if (error instanceof RemoteAccessError && error.status === 401) {
					this.retire()
					return null
				}
				const failure = answerFailure(error)
				this.answers.set(key, failure)
				// A stale question is no longer open: the page shows it as it is now.
				if (error instanceof RemoteTopicsError && error.reason === 'stale') this.readDetail(slug)
				this.publish()
				return failure
			},
		)
	}

	/**
	 * Forgets a refused or not-confirmed answer so the field can be used again (an explicit choice,
	 * never automatic). After a not-confirmed one the topic is read again so it shows whether the
	 * answer landed.
	 */
	clearAnswer(slug: string, questionId: number): void {
		const key = topicAnswerKey(slug, questionId)
		const status = this.answers.get(key)?.status
		if (status === undefined || status === 'sending') return
		this.answers.delete(key)
		this.publish()
		if (status === 'unknown') this.readDetail(slug)
	}

	/**
	 * Closes, pauses or reopens a topic as Jakub, from the status the page shows (the daemon refuses
	 * when it moved meanwhile). False when refused before anything was sent (no grant, nothing read,
	 * a change for this topic already in flight or unconfirmed, the topic already in that status).
	 * Single-flight per topic and never retried. `dropOpen` (closing only): the open questions the page shows, dropped
	 * with the close (the daemon refuses when another one is open by then).
	 */
	setStatus(
		slug: string,
		to: TopicStatus,
		until?: string | null,
		dropOpen?: readonly number[],
	): false | Promise<TopicStatusChange | null> {
		const send = this.transport.setTopicStatus
		const hostEpoch = this.state.response?.hostEpoch
		const from = this.details.get(slug)?.status
		const existing = this.statusChanges.get(slug)
		const snooze = until !== undefined
		if (!send || !hostEpoch || this.retired || !this.state.canAnswer || from === undefined) return false
		// A snooze keeps a paused topic paused with a new date; any other change must change the status.
		if (snooze ? to !== 'paused' || from === 'done' : from === to) return false
		if (existing && existing.status !== 'failed') return false
		const drop = dropOpen && dropOpen.length > 0 ? [...dropOpen] : undefined
		if (drop && (to !== 'done' || snooze)) return false
		const sending: TopicStatusChange = { status: 'sending', to, ...(snooze ? { until } : {}), message: 'Saving…' }
		this.statusChanges.set(slug, sending)
		this.publish()
		const generation = this.generation
		return send(
			slug,
			{ status: to, from, hostEpoch, ...(snooze ? { until } : {}), ...(drop ? { dropOpen: drop } : {}) },
			new AbortController().signal,
		).then(
			result => {
				if (this.retired || this.statusChanges.get(slug) !== sending) return null
				this.statusChanges.delete(slug)
				this.detailReads.get(slug)?.abort()
				this.detailReads.delete(slug)
				this.details.set(slug, result.topic)
				this.detailErrors.delete(slug)
				this.publish()
				// The topic moved between the open list and the closed ones.
				if (generation === this.generation && this.shown) {
					this.stop()
					this.schedule(0)
				}
				return null
			},
			(error: unknown) => {
				if (this.retired || this.statusChanges.get(slug) !== sending) return null
				if (error instanceof RemoteAccessError && error.status === 401) {
					this.retire()
					return null
				}
				const failure = { ...statusFailure(error, to), ...(snooze ? { until } : {}) }
				this.statusChanges.set(slug, failure)
				if (error instanceof RemoteTopicsError && error.reason === 'stale') this.readDetail(slug)
				this.publish()
				return failure
			},
		)
	}

	/** Forgets a refused or not-confirmed status change (explicit); after a not-confirmed one, re-reads. */
	clearStatus(slug: string): void {
		const status = this.statusChanges.get(slug)?.status
		if (status === undefined || status === 'sending') return
		this.statusChanges.delete(slug)
		this.publish()
		if (status === 'unknown') this.readDetail(slug)
	}

	/**
	 * Records Jakub's own note or decision on a topic (§9 ruling 143), as his. False when refused before anything
	 * was sent (no grant, nothing read, text the daemon would cut, a write for this topic in flight or unconfirmed).
	 * Single-flight per topic and never retried; the draft (`setDraft(topicWriteKey(slug), …)`) leaves only once the
	 * text that went is recorded.
	 */
	write(slug: string, text: string, as: TopicWriteKind): false | Promise<TopicWrite | null> {
		const send = this.transport.writeTopic
		const hostEpoch = this.state.response?.hostEpoch
		const trimmed = text.trim()
		const existing = this.writes.get(slug)
		if (!send || !hostEpoch || this.retired || !this.state.canAnswer) return false
		if (topicWriteRefusal(trimmed, as) !== null) return false
		if (existing && (existing.status === 'sending' || existing.status === 'unknown')) return false
		const sending: TopicWrite = { status: 'sending', as, message: 'Sending…' }
		this.writes.set(slug, sending)
		this.publish()
		const generation = this.generation
		const key = topicWriteKey(slug)
		return send(slug, { text: trimmed, as, hostEpoch }, new AbortController().signal).then(
			result => {
				if (this.retired || this.writes.get(slug) !== sending) return null
				const sent: TopicWrite = { status: 'sent', as, message: TOPIC_WRITE_RECEIPT[as] }
				this.writes.set(slug, sent)
				// Only the text that went leaves: an edit made meanwhile stays.
				if ((this.drafts.get(key) ?? '').trim() === trimmed) this.drafts.delete(key)
				this.detailReads.get(slug)?.abort()
				this.detailReads.delete(slug)
				this.details.set(slug, result.topic)
				this.detailErrors.delete(slug)
				this.publish()
				if (generation === this.generation && this.shown) {
					this.stop()
					this.schedule(0)
				}
				return sent
			},
			(error: unknown) => {
				if (this.retired || this.writes.get(slug) !== sending) return null
				if (error instanceof RemoteAccessError && error.status === 401) {
					this.retire()
					return null
				}
				const failure = writeFailure(error, as)
				this.writes.set(slug, failure)
				this.publish()
				return failure
			},
		)
	}

	/**
	 * Forgets a write's outcome (explicit: Jakub edits again or checks it). After a not-confirmed one the topic is
	 * read again so its history shows whether the entry landed.
	 */
	clearWrite(slug: string): void {
		const status = this.writes.get(slug)?.status
		if (status === undefined || status === 'sending') return
		this.writes.delete(slug)
		this.publish()
		if (status === 'unknown') this.readDetail(slug)
	}

	private readDetail(slug: string): void {
		const read = this.transport.topic
		if (!read || this.retired) return
		this.detailReads.get(slug)?.abort()
		const controller = new AbortController()
		this.detailReads.set(slug, controller)
		read(slug, controller.signal).then(
			result => {
				if (this.detailReads.get(slug) !== controller || this.retired) return
				this.detailReads.delete(slug)
				this.details.set(slug, result.topic)
				this.detailErrors.delete(slug)
				this.publish()
			},
			(error: unknown) => {
				if (this.detailReads.get(slug) !== controller || this.retired) return
				this.detailReads.delete(slug)
				if (error instanceof RemoteAccessError && error.status === 401) {
					this.retire()
					return
				}
				const reason = error instanceof RemoteTopicsError ? error.reason : ''
				this.detailErrors.set(
					slug,
					reason === 'not_found'
						? 'This topic is gone.'
						: this.details.has(slug)
							? 'Not updated: Helm on your Mac did not answer.'
							: 'This topic could not be read. Helm on your Mac did not answer.',
				)
				this.publish()
			},
		)
	}

	/** Brings the image entries in line with the open topic's page; true when anything changed. */
	private syncImages(): boolean {
		const wanted = new Map<string, { slug: string; visual: RemoteTopicVisual }>()
		const slug = this.open
		const detail = slug !== null && this.connected && !this.retired ? this.details.get(slug) : undefined
		if (slug !== null && detail && this.transport.topicVisualImage)
			for (const visual of detail.visuals ?? [])
				if (visual.kind === 'image') wanted.set(topicVisualKey(slug, visual), { slug, visual })
		let changed = false
		for (const [key, entry] of this.images) {
			if (wanted.has(key)) continue
			this.dropImage(key, entry)
			changed = true
		}
		for (const [key, { slug: owner, visual }] of wanted) {
			if (this.images.has(key)) continue
			this.images.set(key, {
				slug: owner,
				visual,
				image: { status: 'loading', url: null },
				read: null,
				queued: true,
				release: null,
			})
			this.imageQueue.push(key)
			changed = true
		}
		if (changed) this.pumpImages()
		return changed
	}

	private pumpImages(): void {
		const load = this.transport.topicVisualImage
		while (load && this.imagesActive < TOPICS_IMAGE_CONCURRENCY && this.imageQueue.length > 0) {
			const key = this.imageQueue.shift() as string
			const entry = this.images.get(key)
			if (!entry?.queued) continue
			entry.queued = false
			const read = new AbortController()
			entry.read = read
			this.imagesActive++
			let held = true
			const release = () => {
				if (!held) return
				held = false
				this.imagesActive--
			}
			entry.release = release
			const expect = { bytes: entry.visual.bytes, sha256: entry.visual.sha256 }
			load(entry.slug, entry.visual.id, read.signal, expect)
				.then(
					blob => {
						if (this.images.get(key) !== entry || entry.read !== read) return
						entry.read = null
						entry.image = { status: 'ready', url: this.urls.create(blob) }
						this.publish()
					},
					(error: unknown) => {
						if (this.images.get(key) !== entry || entry.read !== read) return
						entry.read = null
						if (error instanceof RemoteAccessError && error.status === 401) {
							this.retire()
							return
						}
						entry.image = { status: 'failed', url: null }
						this.publish()
					},
				)
				.finally(() => {
					if (entry.release === release) entry.release = null
					release()
					this.pumpImages()
				})
		}
	}

	private dropImage(
		key: string,
		entry: { image: TopicImage; read: AbortController | null; release: (() => void) | null },
	): void {
		entry.read?.abort()
		entry.read = null
		// A transport that ignores the abort must not hold a slot the next page needs.
		entry.release?.()
		entry.release = null
		if (entry.image.url) this.urls.revoke(entry.image.url)
		this.images.delete(key)
	}

	private dropImages(): void {
		for (const [key, entry] of this.images) this.dropImage(key, entry)
		this.imageQueue = []
	}

	private retire(): void {
		this.retired = true
		this.dropImages()
		this.stop()
		for (const read of this.detailReads.values()) read.abort()
		this.detailReads.clear()
		this.details.clear()
		this.detailErrors.clear()
		this.answers.clear()
		this.statusChanges.clear()
		this.writes.clear()
		this.state = { ...INITIAL, status: 'access-ended' }
		this.emit()
	}

	private stop(): void {
		this.generation++
		this.running?.abort()
		this.running = null
		if (this.timer !== undefined) this.clock.clear(this.timer)
		this.timer = undefined
	}

	private schedule(delay: number): void {
		if (!this.connected || this.retired || this.state.status === 'unsupported' || this.timer !== undefined) return
		if (this.running || this.clock.hidden()) return
		this.timer = this.clock.set(() => {
			this.timer = undefined
			void this.read()
		}, delay)
	}

	private async read(): Promise<void> {
		const read = this.transport.topics
		if (!read || this.running || !this.connected || this.retired) return
		const generation = this.generation
		const controller = new AbortController()
		this.running = controller
		try {
			const response = await read(controller.signal)
			if (generation !== this.generation) return
			const previous = this.state.response
			if (sameList(previous, response) && !this.state.stale && this.state.status === 'ready') return
			this.state = { ...this.state, status: 'ready', response, stale: false, canAnswer: response.canAnswer }
			// The open page reads again when its topic changed (or left the list).
			const open = this.open
			if (open !== null) {
				const find = (list: RemoteTopicsResponse | null | undefined) =>
					list?.topics.find(topic => topic.slug === open) ?? list?.closed?.find(topic => topic.slug === open)
				const before = find(previous)
				const after = find(response)
				if (!before || !after || before.updatedAt !== after.updatedAt || previous?.observedAt !== response.observedAt)
					this.readDetail(open)
			}
			this.publish()
		} catch (error) {
			if (generation !== this.generation) return
			const status = error instanceof RemoteAccessError ? error.status : 0
			if (status === 401 || status === 403) {
				this.retire()
				return
			}
			if (status === 404) {
				// No route, no capability, or no read grant: there is no Topics destination.
				this.state = { ...INITIAL, status: 'unsupported' }
				this.emit()
				return
			}
			this.state = { ...this.state, status: this.state.response ? 'ready' : 'unavailable', stale: true }
			this.emit()
		} finally {
			if (this.running === controller) this.running = null
			if (generation === this.generation && this.shown) this.schedule(TOPICS_SHOWN_POLL_MS)
		}
	}

	private publish(): void {
		this.syncImages()
		this.state = {
			...this.state,
			details: new Map(this.details),
			detailErrors: new Map(this.detailErrors),
			answers: new Map(this.answers),
			statusChanges: new Map(this.statusChanges),
			writes: new Map(this.writes),
			images: new Map([...this.images].map(([key, entry]) => [key, entry.image])),
		}
		this.emit()
	}

	private emit(): void {
		for (const listener of this.listeners) listener()
	}
}

/** One controller per transport: one read to learn the destination, then polling only while shown. */
export function useRemoteTopics(
	transport: RemoteTransport,
	shown: boolean,
): { state: RemoteTopicsState; controller: RemoteTopicsController } {
	const [controller] = useState(() => new RemoteTopicsController(transport))
	const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
	useEffect(() => {
		const disconnect = controller.connect()
		const onVisibility = () => controller.setHidden(document.visibilityState === 'hidden')
		document.addEventListener('visibilitychange', onVisibility)
		return () => {
			document.removeEventListener('visibilitychange', onVisibility)
			disconnect()
		}
	}, [controller])
	useEffect(() => controller.setShown(shown), [controller, shown])
	return { state, controller }
}
