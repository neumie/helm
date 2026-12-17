// The Remote host's only daemon client for Topics. docs/remote/topics-v1.md.
//
// Mirrors RemoteSignals (src/remote/signals.ts) and shares its transport pieces: fixed paths on a
// loopback origin, the same Remote capability file (read per request, re-read once after a 401),
// one absolute deadline per operation, actual-byte caps and strict re-validation before anything is
// cached or served. No generic 7474 proxy, no control token, no write retries.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { isLocalControlToken, readLocalControlToken } from '../auth/local-control.js'
import { TOPIC_SLUG, type TopicStatus } from '../topics/contract.js'
import type { TopicWriteKind } from '../topics/write-rules.js'
import {
	ResponseBodyError,
	abortable,
	notSent,
	readCapped,
	readCappedBytes,
	remoteSignalsDaemonOrigin,
} from './signals.js'
import {
	DAEMON_TOPICS_PATHS,
	REMOTE_TOPIC_IMAGE_MIME,
	type RemoteTopicDetail,
	type RemoteTopicImageType,
	type RemoteTopicList,
	TOPICS_CACHE_MS,
	TOPICS_DETAIL_BYTES,
	TOPICS_IMAGE_BYTES,
	TOPICS_IMAGE_CONCURRENCY,
	TOPICS_IMAGE_TIMEOUT_MS,
	TOPICS_LIST_BYTES,
	TOPICS_REQUEST_TIMEOUT_MS,
	daemonTopicAnswerSchema,
	daemonTopicStatusSchema,
	daemonTopicWriteSchema,
	remoteTopicAnswerResultSchema,
	remoteTopicDetailSchema,
	remoteTopicListSchema,
	remoteTopicStatusResultSchema,
	remoteTopicWriteResultSchema,
	sniffRemoteTopicImage,
} from './topics-protocol.js'

/** An image visual's bytes as the host serves them: checked from the bytes, never the daemon's word alone. */
export interface RemoteTopicImage {
	type: RemoteTopicImageType
	bytes: Uint8Array
}

/** Image reads waiting for a slot beyond `TOPICS_IMAGE_CONCURRENCY`; more are refused (`unavailable`). */
const IMAGE_WAITERS_MAX = 24

/**
 * A list read that fails keeps serving the last good list for at most this long after that list
 * was read, so one slow daemon tick does not blank every phone. Past it the phone is told Topics
 * are unavailable instead of being shown an old picture as current.
 */
export const TOPICS_STALE_MS = 30_000

/**
 * - `stale`: the daemon refused the write (409): the question is no longer open for Jakub, or the
 *   topic's status is no longer the one the phone showed.
 * - `not_found`: no such topic or question (404).
 * - `invalid`: the daemon (or this client, before sending) refused the request shape (400).
 * - `unavailable`: nothing was applied: daemon down, capability missing/rejected, 5xx, a read
 *   that came back malformed or oversized.
 * - `unknown`: a write was sent and its answer never came (deadline, dropped connection, or a 2xx
 *   whose body could not be read): it may have applied. Never retried.
 */
export type RemoteTopicsError = 'stale' | 'not_found' | 'invalid' | 'unavailable' | 'unknown'
export type RemoteTopicsResult<T> = { ok: true; value: T } | { ok: false; error: RemoteTopicsError }

/** The daemon answers every success as `{data}`; nothing else is accepted. */
function envelope<T extends z.ZodTypeAny>(schema: T) {
	return z.object({ data: schema }).strict()
}
const listEnvelope = envelope(remoteTopicListSchema)
const detailEnvelope = envelope(remoteTopicDetailSchema)
const answerEnvelope = envelope(remoteTopicAnswerResultSchema)
const statusEnvelope = envelope(remoteTopicStatusResultSchema)
const writeEnvelope = envelope(remoteTopicWriteResultSchema)

function fail<T>(error: RemoteTopicsError): RemoteTopicsResult<T> {
	return { ok: false, error }
}

const validSlug = (slug: string): boolean => TOPIC_SLUG.test(slug)
const validId = (id: number): boolean => Number.isSafeInteger(id) && id > 0

function statusError(status: number): RemoteTopicsError {
	if (status === 409) return 'stale'
	if (status === 404) return 'not_found'
	if (status === 400) return 'invalid'
	return 'unavailable'
}

/**
 * Every paired device polls the same host, so one list read is shared for TOPICS_CACHE_MS and
 * concurrent asks join the single in-flight read. An answer invalidates it. Construction performs
 * no IO; the capability is read per request.
 */
export class RemoteTopics {
	private readonly origin: string
	private readonly readCapability: () => Promise<string>
	private readonly fetch: typeof fetch
	private readonly now: () => number
	private readonly cacheMs: number
	private readonly staleMs: number
	private readonly timeoutMs: number
	private readonly lifetime = new AbortController()
	private cached: { list: RemoteTopicList; readAt: number } | null = null
	private failedAt: number | null = null
	/** Moves on every write that may have applied, so an older read can neither be joined nor cached. */
	private generation = 0
	private inFlight: { generation: number; promise: Promise<RemoteTopicsResult<RemoteTopicList>> } | null = null
	private readonly imageTimeoutMs: number
	/** Image bodies being read now (each up to `TOPICS_IMAGE_BYTES` in memory) and the reads waiting for a slot. */
	private imagesActive = 0
	private readonly imageWaiters: (() => void)[] = []

	constructor(
		options: {
			daemonUrl?: string
			readCapability?: () => Promise<string>
			fetch?: typeof fetch
			now?: () => number
			cacheMs?: number
			staleMs?: number
			timeoutMs?: number
			imageTimeoutMs?: number
		} = {},
	) {
		this.origin = remoteSignalsDaemonOrigin(
			options.daemonUrl ?? process.env.HELM_REMOTE_DAEMON_URL ?? 'http://localhost:7474',
		)
		// The same capability as Remote Signals: it grants both daemon route families.
		const capabilityPath = process.env.HELM_REMOTE_SIGNALS_AUTH_FILE ?? join(homedir(), '.helm', 'remote-signals-token')
		this.readCapability = options.readCapability ?? (() => readLocalControlToken(capabilityPath))
		this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
		this.now = options.now ?? Date.now
		this.cacheMs = options.cacheMs ?? TOPICS_CACHE_MS
		this.staleMs = Math.max(options.staleMs ?? TOPICS_STALE_MS, this.cacheMs)
		this.timeoutMs = options.timeoutMs ?? TOPICS_REQUEST_TIMEOUT_MS
		this.imageTimeoutMs = options.imageTimeoutMs ?? TOPICS_IMAGE_TIMEOUT_MS
	}

	dispose(): void {
		this.lifetime.abort()
		this.cached = null
		this.inFlight = null
		for (const wake of this.imageWaiters.splice(0)) wake()
	}

	/**
	 * A shown image visual's bytes (docs/plans/topics/visuals.md §7), at most `TOPICS_IMAGE_BYTES`, PNG, JPEG or WebP
	 * as the bytes themselves say (magic and header, within the phone's pixel cap) and as the daemon declared. At
	 * most `TOPICS_IMAGE_CONCURRENCY` bodies are read at once; the rest wait their turn. `signal` is the phone's
	 * request: a phone that went away stops waiting and never starts the read. A read: never `unknown`.
	 */
	async visualImage(slug: string, id: number, signal?: AbortSignal): Promise<RemoteTopicsResult<RemoteTopicImage>> {
		if (!validSlug(slug) || !validId(id)) return fail('invalid')
		const release = await this.imageSlot(signal)
		if (!release) return fail('unavailable')
		if (signal?.aborted) {
			release()
			return fail('unavailable')
		}
		try {
			const result = await this.exchange(
				'GET',
				DAEMON_TOPICS_PATHS.visualImage(slug, id),
				undefined,
				false,
				'image/png, image/jpeg, image/webp',
				this.imageTimeoutMs,
				async (response, signal): Promise<RemoteTopicImage> => {
					const declared = (response.headers.get('Content-Type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
					const bytes = await readCappedBytes(response, TOPICS_IMAGE_BYTES, signal)
					const sniffed = sniffRemoteTopicImage(bytes)
					if (!sniffed || REMOTE_TOPIC_IMAGE_MIME[sniffed.type] !== declared) throw new ResponseBodyError('image')
					return { type: sniffed.type, bytes }
				},
			)
			return result
		} finally {
			release()
		}
	}

	/**
	 * One image slot, waiting for a free one (bounded); null when too many wait, the client is disposed or `signal`
	 * aborts (the waiter leaves the queue at once, so a phone that navigated away holds no place in it).
	 */
	private async imageSlot(signal?: AbortSignal): Promise<(() => void) | null> {
		if (this.lifetime.signal.aborted || signal?.aborted) return null
		if (this.imagesActive >= TOPICS_IMAGE_CONCURRENCY) {
			if (this.imageWaiters.length >= IMAGE_WAITERS_MAX) return null
			const woken = await new Promise<boolean>(resolve => {
				const onAbort = () => {
					const at = this.imageWaiters.indexOf(wake)
					if (at !== -1) this.imageWaiters.splice(at, 1)
					resolve(false)
				}
				const wake = () => {
					signal?.removeEventListener('abort', onAbort)
					resolve(true)
				}
				this.imageWaiters.push(wake)
				signal?.addEventListener('abort', onAbort, { once: true })
			})
			if (!woken || this.lifetime.signal.aborted) return null
			if (signal?.aborted) {
				// Woken for a slot it no longer wants: the next waiter takes it.
				this.imageWaiters.shift()?.()
				return null
			}
		}
		this.imagesActive += 1
		let released = false
		return () => {
			if (released) return
			released = true
			this.imagesActive -= 1
			this.imageWaiters.shift()?.()
		}
	}

	async list(): Promise<RemoteTopicsResult<RemoteTopicList>> {
		if (this.lifetime.signal.aborted) return fail('unavailable')
		const now = this.now()
		const cached = this.cached
		if (cached && now - cached.readAt < this.cacheMs) return { ok: true, value: cached.list }
		// A failed read is not repeated per device poll either: the same window serves the fallback.
		if (this.failedAt !== null && now - this.failedAt < this.cacheMs) return this.fallback()
		let flight = this.inFlight
		if (!flight || flight.generation !== this.generation) {
			const generation = this.generation
			const promise = this.request('GET', DAEMON_TOPICS_PATHS.list, undefined, TOPICS_LIST_BYTES, false, listEnvelope)
				.then((result): RemoteTopicsResult<RemoteTopicList> => {
					if (this.lifetime.signal.aborted) return fail('unavailable')
					if (generation === this.generation) {
						if (result.ok) {
							this.cached = { list: result.value.data, readAt: this.now() }
							this.failedAt = null
						} else this.failedAt = this.now()
					}
					return result.ok ? { ok: true, value: result.value.data } : fail('unavailable')
				})
				.finally(() => {
					if (this.inFlight?.promise === promise) this.inFlight = null
				})
			flight = { generation, promise }
			this.inFlight = flight
		}
		const result = await flight.promise
		return result.ok ? result : this.fallback()
	}

	async topic(slug: string): Promise<RemoteTopicsResult<RemoteTopicDetail>> {
		if (!validSlug(slug)) return fail('invalid')
		const result = await this.request(
			'GET',
			DAEMON_TOPICS_PATHS.topic(slug),
			undefined,
			TOPICS_DETAIL_BYTES,
			false,
			detailEnvelope,
		)
		return result.ok ? { ok: true, value: result.value.data } : result
	}

	async answer(
		slug: string,
		questionId: number,
		input: { text: string },
	): Promise<RemoteTopicsResult<RemoteTopicDetail>> {
		const body = daemonTopicAnswerSchema.safeParse(input)
		if (!validSlug(slug) || !validId(questionId) || !body.success) return fail('invalid')
		const result = await this.request(
			'POST',
			DAEMON_TOPICS_PATHS.answer(slug, questionId),
			body.data,
			TOPICS_DETAIL_BYTES,
			true,
			answerEnvelope,
		)
		// Whatever may have changed the daemon's topics makes the shared list out of date.
		if (result.ok || result.error === 'unknown' || result.error === 'stale') {
			this.generation += 1
			this.cached = null
			this.failedAt = null
		}
		return result.ok ? { ok: true, value: result.value.data.topic } : result
	}

	/** Close, pause or reopen a topic as Jakub; `from` is the status the phone showed (409 → `stale`). */
	async status(
		slug: string,
		input: { status: TopicStatus; from: TopicStatus; until?: string | null; dropOpen?: number[] },
	): Promise<RemoteTopicsResult<RemoteTopicDetail>> {
		const body = daemonTopicStatusSchema.safeParse(input)
		if (!validSlug(slug) || !body.success) return fail('invalid')
		const result = await this.request(
			'POST',
			DAEMON_TOPICS_PATHS.status(slug),
			body.data,
			TOPICS_DETAIL_BYTES,
			true,
			statusEnvelope,
		)
		if (result.ok || result.error === 'unknown' || result.error === 'stale') {
			this.generation += 1
			this.cached = null
			this.failedAt = null
		}
		return result.ok ? { ok: true, value: result.value.data.topic } : result
	}

	/** Jakub's own note or decision on a topic (§9 ruling 143); text the store would cut is refused before sending. */
	async write(
		slug: string,
		input: { text: string; as: TopicWriteKind },
	): Promise<RemoteTopicsResult<RemoteTopicDetail>> {
		const body = daemonTopicWriteSchema.safeParse(input)
		if (!validSlug(slug) || !body.success) return fail('invalid')
		const result = await this.request(
			'POST',
			DAEMON_TOPICS_PATHS.write(slug),
			body.data,
			TOPICS_DETAIL_BYTES,
			true,
			writeEnvelope,
		)
		if (result.ok || result.error === 'unknown') {
			this.generation += 1
			this.cached = null
			this.failedAt = null
		}
		return result.ok ? { ok: true, value: result.value.data.topic } : result
	}

	private fallback(): RemoteTopicsResult<RemoteTopicList> {
		const cached = this.cached
		if (cached && this.now() - cached.readAt < this.staleMs) return { ok: true, value: cached.list }
		return fail('unavailable')
	}

	/**
	 * One operation under one absolute deadline: capability read, request and body. The capability
	 * never appears in a result or an error; failures collapse to outcome words.
	 */
	private request<T extends z.ZodTypeAny>(
		method: 'GET' | 'POST',
		path: string,
		body: unknown,
		maxBytes: number,
		write: boolean,
		schema: T,
	): Promise<RemoteTopicsResult<z.infer<T>>> {
		return this.exchange(method, path, body, write, 'application/json', this.timeoutMs, async (response, signal) => {
			const result = schema.safeParse(await readCapped(response, maxBytes, signal))
			if (!result.success) throw new ResponseBodyError('schema')
			return result.data as z.infer<T>
		})
	}

	/** The request loop: `read` turns a 2xx response into its value, or throws (unreadable: never applied-or-not). */
	private async exchange<T>(
		method: 'GET' | 'POST',
		path: string,
		body: unknown,
		write: boolean,
		accept: string,
		timeoutMs: number,
		read: (response: Response, signal: AbortSignal) => Promise<T>,
	): Promise<RemoteTopicsResult<T>> {
		if (this.lifetime.signal.aborted) return fail('unavailable')
		const controller = new AbortController()
		const abort = () => controller.abort()
		this.lifetime.signal.addEventListener('abort', abort, { once: true })
		const timer = setTimeout(abort, timeoutMs)
		let previous: string | undefined
		try {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				let capability: string
				try {
					capability = await abortable(this.readCapability(), controller.signal)
				} catch {
					// Nothing was sent yet, or only a request the daemon refused with 401.
					return fail('unavailable')
				}
				if (!isLocalControlToken(capability)) return fail('unavailable')
				// A 401 with the same capability on disk is a refusal, not a rotation.
				if (previous !== undefined && capability === previous) return fail('unavailable')
				let response: Response
				try {
					response = await abortable(
						this.fetch(`${this.origin}${path}`, {
							method,
							headers: {
								Authorization: `Bearer ${capability}`,
								Accept: accept,
								...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
							},
							...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
							redirect: 'error',
							signal: controller.signal,
						}),
						controller.signal,
					)
				} catch (error) {
					return fail(write && (controller.signal.aborted || !notSent(error)) ? 'unknown' : 'unavailable')
				}
				if (response.status === 401) {
					// Refused before any effect: re-read the capability once in case it rotated.
					await response.body?.cancel().catch(() => {})
					previous = capability
					continue
				}
				if (response.status < 200 || response.status >= 300) {
					await response.body?.cancel().catch(() => {})
					return fail(statusError(response.status))
				}
				let parsed: T
				try {
					parsed = await read(response, controller.signal)
				} catch {
					// A 2xx write applied even when its answer is unreadable: say so, never "not applied".
					return fail(write ? 'unknown' : 'unavailable')
				}
				return { ok: true, value: parsed }
			}
			return fail('unavailable')
		} finally {
			clearTimeout(timer)
			this.lifetime.signal.removeEventListener('abort', abort)
			controller.abort()
		}
	}
}
