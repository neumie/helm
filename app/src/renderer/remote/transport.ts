import {
	FAVORITES_HEADER,
	FAVORITES_REQUEST_BYTES,
	FAVORITES_RESPONSE_BYTES,
	type FavoriteRequest,
	type FavoritesResponse,
	favoriteRequestSchema,
	favoriteResultSchema,
	favoritesResponseSchema,
} from '../../../../src/remote/favorites-protocol.js'
import {
	type RemoteAccessDocument,
	type RemoteCatalogPage,
	type RemoteCommand,
	type RemoteDetail,
	type RemoteDirectory,
	type RemoteReceipt,
	remoteAccessSchema,
	remoteCatalogPageSchema,
	remoteDetailSchema,
	remoteDirectorySchema,
	remoteReceiptSchema,
} from '../../../../src/remote/protocol.js'

import {
	HISTORY_RESULT_BYTES,
	type HistoryRequest,
	type HistoryResult,
	historyRequestSchema,
	historyResultSchema,
} from '../../../../src/remote/history-protocol.js'

import {
	IMAGE_INPUT_HEADER,
	IMAGE_PROCESSED_MAX_BYTES,
	IMAGE_UPLOAD_TIMEOUT_MS,
	type ImageUploadEnvelope,
	imageUploadEnvelopeSchema,
} from '../../../../src/remote/image-input-protocol.js'
import {
	INFORMATION_HEADER,
	INFORMATION_RESPONSE_BYTES,
	type InformationResponse,
	informationResponseSchema,
} from '../../../../src/remote/information-protocol.js'
import { type RemoteTarget, sameRemoteTarget } from '../../../../src/remote/protocol.js'
import {
	REMOTE_SIGNALS_PATHS,
	type RemoteSignalDoneRequest,
	type RemoteSignalReplyRequest,
	type RemoteSignalSeenRequest,
	type RemoteSignalThreadResponse,
	type RemoteSignalsResponse,
	SIGNALS_HEADER,
	SIGNALS_LIST_BYTES,
	SIGNALS_REQUEST_BYTES,
	SIGNALS_REQUEST_TIMEOUT_MS,
	SIGNALS_THREAD_BYTES,
	remoteSignalDoneRequestSchema,
	remoteSignalReplyRequestSchema,
	remoteSignalSeenRequestSchema,
	remoteSignalThreadResponseSchema,
	remoteSignalsResponseSchema,
} from '../../../../src/remote/signals-protocol.js'
import { SUBAGENT_ACTIVITY_HEADER } from '../../../../src/remote/subagent-activity-protocol.js'
import {
	REMOTE_TOPICS_PATHS,
	REMOTE_TOPIC_IMAGE_MIME,
	type RemoteTopicAnswerRequest,
	type RemoteTopicResponse,
	type RemoteTopicStatusRequest,
	type RemoteTopicWriteRequest,
	type RemoteTopicsResponse,
	TOPICS_DETAIL_BYTES,
	TOPICS_HEADER,
	TOPICS_IMAGE_BYTES,
	TOPICS_IMAGE_TIMEOUT_MS,
	TOPICS_LIST_BYTES,
	TOPICS_REQUEST_BYTES,
	TOPICS_REQUEST_TIMEOUT_MS,
	remoteTopicAnswerRequestSchema,
	remoteTopicResponseSchema,
	remoteTopicStatusRequestSchema,
	remoteTopicWriteRequestSchema,
	remoteTopicsResponseSchema,
	sniffRemoteTopicImage,
} from '../../../../src/remote/topics-protocol.js'
import {
	USAGE_HEADER,
	USAGE_RESPONSE_BYTES,
	type UsageResponse,
	usageResponseSchema,
} from '../../../../src/remote/usage-protocol.js'
import { TOPIC_SLUG } from '../../../../src/topics/contract.js'

export interface InformationTarget {
	hostEpoch: string
	target: RemoteTarget
}

export interface RemoteTransport {
	favorites?(signal: AbortSignal): Promise<FavoritesResponse>
	usage?(signal: AbortSignal): Promise<UsageResponse>
	setFavorite?(request: FavoriteRequest, signal: AbortSignal): Promise<FavoriteRequest>
	/** Optional for legacy/workbench adapters; production uses the negotiated binary route. */
	uploadImage?(
		owner: { hostEpoch: string; target: RemoteTarget },
		image: Blob,
		signal: AbortSignal,
	): Promise<ImageUploadEnvelope>
	/** Separate negotiated information read; absent legacy adapters are unavailable, not proven unsupported. */
	information?(request: InformationTarget, signal: AbortSignal): Promise<InformationResponse>
	/** Optional only for legacy/workbench adapters; production negotiates through the separate endpoint. */
	history?(request: HistoryRequest, signal: AbortSignal): Promise<HistoryResult>
	/**
	 * Jakub's Signals inbox (docs/remote/signals-v1.md). Negotiated like usage: an adapter without
	 * `signals`, or a host that answers 404, has no Signals destination at all. Failures throw a
	 * `RemoteSignalsError` carrying the host's own word.
	 */
	signals?(signal: AbortSignal): Promise<RemoteSignalsResponse>
	/** One thread with its full body (an agent answer's body is only served here). */
	signalThread?(id: number, signal: AbortSignal): Promise<RemoteSignalThreadResponse>
	/** Saves Jakub's answer to an open agent ask; Helm on the Mac types it in. Never retried. */
	replySignal?(id: number, request: RemoteSignalReplyRequest, signal: AbortSignal): Promise<RemoteSignalThreadResponse>
	closeSignal?(id: number, request: RemoteSignalDoneRequest, signal: AbortSignal): Promise<RemoteSignalThreadResponse>
	seenSignal?(id: number, request: RemoteSignalSeenRequest, signal: AbortSignal): Promise<RemoteSignalThreadResponse>
	/**
	 * Jakub's topics (docs/remote/topics-v1.md), negotiated like Signals: an adapter without
	 * `topics`, or a host that answers 404, has no Topics destination. Failures throw a
	 * `RemoteTopicsError` carrying the host's own word.
	 */
	topics?(signal: AbortSignal): Promise<RemoteTopicsResponse>
	/** One topic's page: state, open questions, decisions, history, live work. */
	topic?(slug: string, signal: AbortSignal): Promise<RemoteTopicResponse>
	/** Jakub answers a question for him. Never retried. */
	answerTopic?(
		slug: string,
		questionId: number,
		request: RemoteTopicAnswerRequest,
		signal: AbortSignal,
	): Promise<RemoteTopicResponse>
	/** Closes, pauses or reopens a topic as Jakub (`from` = the status shown; 409 `stale` when it moved). */
	setTopicStatus?(slug: string, request: RemoteTopicStatusRequest, signal: AbortSignal): Promise<RemoteTopicResponse>
	/** Jakub's own note or decision on a topic (§9 ruling 143), recorded as his. Never retried. */
	writeTopic?(slug: string, request: RemoteTopicWriteRequest, signal: AbortSignal): Promise<RemoteTopicResponse>
	/**
	 * An image visual's bytes (docs/plans/topics/visuals.md §7) as a Blob of the type the bytes themselves say: PNG,
	 * JPEG or WebP within the phone's caps, the host's word for a failure as `RemoteTopicsError`. `expect` is what the
	 * topic page said: a different size (or hash, where the browser can hash) is refused.
	 */
	topicVisualImage?(
		slug: string,
		id: number,
		signal: AbortSignal,
		expect?: { bytes?: number; sha256?: string },
	): Promise<Blob>
	access(signal: AbortSignal): Promise<RemoteAccessDocument>
	directory(signal: AbortSignal): Promise<RemoteDirectory>
	catalog(cursor: string | null, query: string, signal: AbortSignal): Promise<RemoteCatalogPage>
	detail(sessionId: string, signal: AbortSignal): Promise<RemoteDetail>
	send(command: RemoteCommand, signal: AbortSignal): Promise<RemoteReceipt>
	receipt(command: RemoteCommand, signal: AbortSignal): Promise<RemoteReceipt>
}
type StrippedValue = Record<string, unknown> | unknown[] | string | number | boolean | null
function stripImageFields(value: unknown): StrippedValue {
	if (!value || typeof value !== 'object') return value as StrippedValue
	const copy = Object.fromEntries(
		Object.entries(structuredClone(value) as Record<string, unknown>).filter(([key]) => key !== 'imageInput'),
	)
	if (copy.snapshot && typeof copy.snapshot === 'object') copy.snapshot = stripImageFields(copy.snapshot)
	if (Array.isArray(copy.sessions)) copy.sessions = copy.sessions.map(item => stripImageFields(item))
	return copy
}
function stripSubagentFields(value: unknown): StrippedValue {
	if (!value || typeof value !== 'object') return value as StrippedValue
	const copy = Object.fromEntries(
		Object.entries(structuredClone(value) as Record<string, unknown>).filter(
			([key]) => key !== 'subagents' && key !== 'subagentsFreshForMs',
		),
	)
	if (copy.snapshot && typeof copy.snapshot === 'object') copy.snapshot = stripSubagentFields(copy.snapshot)
	if (Array.isArray(copy.sessions)) copy.sessions = copy.sessions.map(item => stripSubagentFields(item))
	return copy
}

export class RemoteAccessError extends Error {
	constructor(readonly status: number) {
		super(`Remote request failed (${status})`)
	}
}

export class RemoteHistoryError extends RemoteAccessError {
	constructor(
		status: number,
		readonly reason: string,
	) {
		super(status)
	}
}

/**
 * The host's own word for a Signals failure (`{error}` in its JSON body): `stale` (the ask changed,
 * 409), `stale_target` (another host epoch, 409), `not_found`, `forbidden` (no answer grant),
 * `unavailable` (daemon down: nothing applied), `unknown` (a write that may have applied; also a
 * write whose response never arrived), `unsupported`, `invalid`, `unauthorized`.
 */
export class RemoteSignalsError extends RemoteAccessError {
	constructor(
		status: number,
		readonly reason: string,
	) {
		super(status)
	}
}

/** The host's own word for a Topics failure, the same vocabulary as `RemoteSignalsError`. */
export class RemoteTopicsError extends RemoteAccessError {
	constructor(
		status: number,
		readonly reason: string,
	) {
		super(status)
	}
}

/**
 * HTTPS runtime uses its HttpOnly same-origin cookie. Passing a token is supported
 * only by the explicit loopback development fixture; no persistent HTTP fallback.
 */
export function createRemoteTransport(developmentToken?: string): RemoteTransport {
	if (developmentToken !== undefined && !/^[\w-]{43}$/.test(developmentToken)) throw new Error('Invalid access token')
	const catalogView = crypto.randomUUID()
	let catalogSequence = 0
	async function request(
		path: string,
		signal: AbortSignal,
		body?: unknown,
		extraHeaders: Record<string, string> = {},
		maxBytes = 256 * 1024,
	): Promise<{ value: unknown; headers: Headers }> {
		const response = await fetch(path, {
			method: body ? 'POST' : 'GET',
			signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
			credentials: developmentToken ? 'omit' : 'same-origin',
			cache: 'no-store',
			redirect: 'error',
			headers: {
				...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
				...(body ? { 'Content-Type': 'application/json', 'X-Helm-Remote': '1' } : {}),
				...extraHeaders,
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		})
		if (!response.ok) throw new RemoteAccessError(response.status)
		return { value: await readJson(response, maxBytes), headers: response.headers }
	}
	/**
	 * One Signals round trip. The deadline outlives the host's own daemon deadline so a slow daemon
	 * answers with its word (504 `unknown`) rather than the phone guessing. A write whose response
	 * never came may have applied: it is `unknown`, never `unavailable`.
	 */
	async function signalsRequest(path: string, signal: AbortSignal, maxBytes: number, body?: unknown): Promise<unknown> {
		return negotiatedRequest(
			SIGNALS_HEADER,
			SIGNALS_REQUEST_TIMEOUT_MS,
			(status, reason) => new RemoteSignalsError(status, reason),
			path,
			signal,
			maxBytes,
			body,
		)
	}
	async function topicsRequest(path: string, signal: AbortSignal, maxBytes: number, body?: unknown): Promise<unknown> {
		return negotiatedRequest(
			TOPICS_HEADER,
			TOPICS_REQUEST_TIMEOUT_MS,
			(status, reason) => new RemoteTopicsError(status, reason),
			path,
			signal,
			maxBytes,
			body,
		)
	}
	async function negotiatedRequest(
		header: string,
		timeoutMs: number,
		failure: (status: number, reason: string) => RemoteAccessError,
		path: string,
		signal: AbortSignal,
		maxBytes: number,
		body?: unknown,
	): Promise<unknown> {
		let response: Response
		try {
			response = await fetch(path, {
				method: body ? 'POST' : 'GET',
				signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + 4000)]),
				credentials: developmentToken ? 'omit' : 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				headers: {
					[header]: '1',
					...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
					...(body ? { 'Content-Type': 'application/json', 'X-Helm-Remote': '1' } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			})
		} catch (error) {
			if (signal.aborted) throw error
			throw failure(0, body ? 'unknown' : 'unavailable')
		}
		if (!response.ok) {
			const value = (await readJson(response, 4096).catch(() => null)) as { error?: unknown } | null
			const word = typeof value?.error === 'string' ? value.error.slice(0, 40) : ''
			throw failure(
				response.status,
				word || (response.status === 404 ? 'unsupported' : body ? 'unknown' : 'unavailable'),
			)
		}
		if (response.headers.get(header) !== '1') {
			void response.body?.cancel().catch(() => {})
			throw failure(404, 'unsupported')
		}
		try {
			return await readJson(response, maxBytes)
		} catch (error) {
			if (signal.aborted) throw error
			throw failure(0, body ? 'unknown' : 'unavailable')
		}
	}
	async function signalsWrite<T extends { hostEpoch: string }>(
		path: string,
		id: number,
		input: T,
		schema: { parse(value: unknown): T },
		signal: AbortSignal,
	): Promise<RemoteSignalThreadResponse> {
		if (!Number.isSafeInteger(id) || id < 1) throw new RemoteSignalsError(400, 'invalid')
		let body: T
		try {
			body = schema.parse(input)
		} catch {
			// Refused before anything was sent.
			throw new RemoteSignalsError(400, 'invalid')
		}
		if (new TextEncoder().encode(JSON.stringify(body)).length > SIGNALS_REQUEST_BYTES)
			throw new RemoteSignalsError(413, 'invalid')
		const value = await signalsRequest(path, signal, SIGNALS_THREAD_BYTES, body)
		const result = remoteSignalThreadResponseSchema.safeParse(value)
		// It reached the host and may have applied; an answer we cannot read is not a refusal.
		if (!result.success || result.data.hostEpoch !== body.hostEpoch || result.data.thread.id !== id)
			throw new RemoteSignalsError(0, 'unknown')
		return result.data
	}
	return {
		signals: async signal => {
			const value = await signalsRequest(REMOTE_SIGNALS_PATHS.list, signal, SIGNALS_LIST_BYTES)
			return remoteSignalsResponseSchema.parse(value)
		},
		signalThread: async (id, signal) => {
			if (!Number.isSafeInteger(id) || id < 1) throw new RemoteSignalsError(400, 'invalid')
			const value = remoteSignalThreadResponseSchema.parse(
				await signalsRequest(REMOTE_SIGNALS_PATHS.thread(id), signal, SIGNALS_THREAD_BYTES),
			)
			if (value.thread.id !== id) throw new Error('Signal response mismatch')
			return value
		},
		replySignal: (id, request, signal) =>
			signalsWrite(REMOTE_SIGNALS_PATHS.reply(id), id, request, remoteSignalReplyRequestSchema, signal),
		closeSignal: (id, request, signal) =>
			signalsWrite(REMOTE_SIGNALS_PATHS.done(id), id, request, remoteSignalDoneRequestSchema, signal),
		seenSignal: (id, request, signal) =>
			signalsWrite(REMOTE_SIGNALS_PATHS.seen(id), id, request, remoteSignalSeenRequestSchema, signal),
		topics: async signal =>
			remoteTopicsResponseSchema.parse(await topicsRequest(REMOTE_TOPICS_PATHS.list, signal, TOPICS_LIST_BYTES)),
		topic: async (slug, signal) => {
			if (!TOPIC_SLUG.test(slug)) throw new RemoteTopicsError(400, 'invalid')
			const value = remoteTopicResponseSchema.parse(
				await topicsRequest(REMOTE_TOPICS_PATHS.topic(slug), signal, TOPICS_DETAIL_BYTES),
			)
			if (value.topic.slug !== slug) throw new Error('Topic response mismatch')
			return value
		},
		answerTopic: async (slug, questionId, input, signal) => {
			if (!TOPIC_SLUG.test(slug) || !Number.isSafeInteger(questionId) || questionId < 1)
				throw new RemoteTopicsError(400, 'invalid')
			let body: RemoteTopicAnswerRequest
			try {
				body = remoteTopicAnswerRequestSchema.parse(input)
			} catch {
				// Refused before anything was sent.
				throw new RemoteTopicsError(400, 'invalid')
			}
			if (new TextEncoder().encode(JSON.stringify(body)).length > TOPICS_REQUEST_BYTES)
				throw new RemoteTopicsError(413, 'invalid')
			const value = await topicsRequest(REMOTE_TOPICS_PATHS.answer(slug, questionId), signal, TOPICS_DETAIL_BYTES, body)
			const result = remoteTopicResponseSchema.safeParse(value)
			// It reached the host and may have applied; an answer we cannot read is not a refusal.
			if (!result.success || result.data.hostEpoch !== body.hostEpoch || result.data.topic.slug !== slug)
				throw new RemoteTopicsError(0, 'unknown')
			return result.data
		},
		setTopicStatus: async (slug, input, signal) => {
			if (!TOPIC_SLUG.test(slug)) throw new RemoteTopicsError(400, 'invalid')
			let body: RemoteTopicStatusRequest
			try {
				body = remoteTopicStatusRequestSchema.parse(input)
			} catch {
				// Refused before anything was sent.
				throw new RemoteTopicsError(400, 'invalid')
			}
			const value = await topicsRequest(REMOTE_TOPICS_PATHS.status(slug), signal, TOPICS_DETAIL_BYTES, body)
			const result = remoteTopicResponseSchema.safeParse(value)
			// It reached the host and may have applied; a result we cannot read is not a refusal.
			if (!result.success || result.data.hostEpoch !== body.hostEpoch || result.data.topic.slug !== slug)
				throw new RemoteTopicsError(0, 'unknown')
			return result.data
		},
		writeTopic: async (slug, input, signal) => {
			if (!TOPIC_SLUG.test(slug)) throw new RemoteTopicsError(400, 'invalid')
			let body: RemoteTopicWriteRequest
			try {
				body = remoteTopicWriteRequestSchema.parse(input)
			} catch {
				// Refused before anything was sent.
				throw new RemoteTopicsError(400, 'invalid')
			}
			if (new TextEncoder().encode(JSON.stringify(body)).length > TOPICS_REQUEST_BYTES)
				throw new RemoteTopicsError(413, 'invalid')
			const value = await topicsRequest(REMOTE_TOPICS_PATHS.write(slug), signal, TOPICS_DETAIL_BYTES, body)
			const result = remoteTopicResponseSchema.safeParse(value)
			// It reached the host and may have applied; a result we cannot read is not a refusal.
			if (!result.success || result.data.hostEpoch !== body.hostEpoch || result.data.topic.slug !== slug)
				throw new RemoteTopicsError(0, 'unknown')
			return result.data
		},
		topicVisualImage: async (slug, id, signal, expect) => {
			if (!TOPIC_SLUG.test(slug) || !Number.isSafeInteger(id) || id < 1) throw new RemoteTopicsError(400, 'invalid')
			let response: Response
			try {
				response = await fetch(REMOTE_TOPICS_PATHS.visualImage(slug, id), {
					method: 'GET',
					signal: AbortSignal.any([signal, AbortSignal.timeout(TOPICS_IMAGE_TIMEOUT_MS + 4000)]),
					credentials: developmentToken ? 'omit' : 'same-origin',
					cache: 'no-store',
					redirect: 'error',
					headers: {
						[TOPICS_HEADER]: '1',
						Accept: 'image/png, image/jpeg, image/webp',
						...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
					},
				})
			} catch (error) {
				if (signal.aborted) throw error
				throw new RemoteTopicsError(0, 'unavailable')
			}
			if (!response.ok) {
				const value = (await readJson(response, 4096).catch(() => null)) as { error?: unknown } | null
				const word = typeof value?.error === 'string' ? value.error.slice(0, 40) : ''
				throw new RemoteTopicsError(response.status, word || (response.status === 404 ? 'not_found' : 'unavailable'))
			}
			if (response.headers.get(TOPICS_HEADER) !== '1') {
				void response.body?.cancel().catch(() => {})
				throw new RemoteTopicsError(404, 'unsupported')
			}
			let bytes: Uint8Array<ArrayBuffer>
			try {
				bytes = await readBytes(response, TOPICS_IMAGE_BYTES)
			} catch (error) {
				if (signal.aborted) throw error
				throw new RemoteTopicsError(0, 'unavailable')
			}
			const sniffed = sniffRemoteTopicImage(bytes)
			const declared = (response.headers.get('Content-Type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
			if (!sniffed || REMOTE_TOPIC_IMAGE_MIME[sniffed.type] !== declared) throw new RemoteTopicsError(0, 'unavailable')
			if (expect?.bytes !== undefined && expect.bytes !== bytes.length) throw new RemoteTopicsError(0, 'unavailable')
			// Hashing needs a secure context (the tailnet address may be plain http): compare where the browser can.
			if (expect?.sha256 && globalThis.crypto?.subtle) {
				const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
				const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
				if (hex !== expect.sha256) throw new RemoteTopicsError(0, 'unavailable')
			}
			return new Blob([bytes], { type: REMOTE_TOPIC_IMAGE_MIME[sniffed.type] })
		},
		favorites: async signal => {
			const response = await request(
				'/v1/favorites',
				signal,
				undefined,
				{ [FAVORITES_HEADER]: '1' },
				FAVORITES_RESPONSE_BYTES,
			)
			if (response.headers.get(FAVORITES_HEADER) !== '1') throw new Error('Favorites unavailable')
			return favoritesResponseSchema.parse(response.value)
		},
		usage: async signal => {
			const response = await request('/v1/usage', signal, undefined, { [USAGE_HEADER]: '1' }, USAGE_RESPONSE_BYTES)
			if (response.headers.get(USAGE_HEADER) !== '1') throw new Error('Usage unavailable')
			return usageResponseSchema.parse(response.value)
		},
		setFavorite: async (input, signal) => {
			const body = favoriteRequestSchema.parse(input)
			if (new TextEncoder().encode(JSON.stringify(body)).length > FAVORITES_REQUEST_BYTES)
				throw new Error('Favorite request too large')
			const response = await request(
				'/v1/favorites',
				signal,
				body,
				{ [FAVORITES_HEADER]: '1' },
				FAVORITES_REQUEST_BYTES,
			)
			if (response.headers.get(FAVORITES_HEADER) !== '1') throw new Error('Favorites unavailable')
			const result = favoriteResultSchema.parse(response.value)
			if (
				result.hostEpoch !== body.hostEpoch ||
				!sameRemoteTarget(result.target, body.target) ||
				result.favorite !== body.favorite
			)
				throw new Error('Favorite response mismatch')
			return result
		},
		uploadImage: async (owner, image, signal) => {
			if (image.type !== 'image/jpeg' || image.size < 1 || image.size > IMAGE_PROCESSED_MAX_BYTES)
				throw new Error('Invalid processed image')
			// A JSON poll and a megabyte-and-a-half photo cannot share a deadline: six
			// seconds is generous for one and hopeless for the other on a phone connection.
			const bounded = AbortSignal.any([signal, AbortSignal.timeout(IMAGE_UPLOAD_TIMEOUT_MS)])
			const query = new URLSearchParams({
				hostEpoch: owner.hostEpoch,
				incarnation: owner.target.incarnation,
				scopeId: owner.target.scopeId ?? '',
				generation: String(owner.target.generation),
			})
			const response = await fetch(`/v1/sessions/${encodeURIComponent(owner.target.sessionId)}/images?${query}`, {
				method: 'POST',
				signal: bounded,
				credentials: developmentToken ? 'omit' : 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				headers: {
					...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
					'Content-Type': 'image/jpeg',
					'X-Helm-Remote': '1',
					[IMAGE_INPUT_HEADER]: '1',
				},
				body: image,
			})
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw new RemoteAccessError(response.status)
			}
			if (response.headers.get(IMAGE_INPUT_HEADER) !== '1') {
				void response.body?.cancel().catch(() => {})
				throw new Error('Image input negotiation unavailable')
			}
			const value = imageUploadEnvelopeSchema.parse(await readJson(response, 4096))
			if (value.hostEpoch !== owner.hostEpoch) throw new Error('Image owner changed')
			return value
		},
		information: async (request, signal) => {
			const bounded = AbortSignal.any([signal, AbortSignal.timeout(2000)])
			const query = new URLSearchParams({
				hostEpoch: request.hostEpoch,
				incarnation: request.target.incarnation,
				scopeId: request.target.scopeId ?? '',
				generation: String(request.target.generation),
			})
			const response = await fetch(
				`/v1/sessions/${encodeURIComponent(request.target.sessionId)}/information?${query}`,
				{
					signal: bounded,
					credentials: developmentToken ? 'omit' : 'same-origin',
					cache: 'no-store',
					redirect: 'error',
					headers: {
						[INFORMATION_HEADER]: '1',
						...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
					},
				},
			)
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw new RemoteAccessError(response.status)
			}
			if (response.headers.get(INFORMATION_HEADER) !== '1') {
				void response.body?.cancel().catch(() => {})
				throw new Error('Information negotiation unavailable')
			}
			const value = informationResponseSchema.parse(await readInformationJson(response, bounded))
			if (value.hostEpoch !== request.hostEpoch || !sameRemoteTarget(value.target, request.target))
				throw new Error('Information owner changed')
			return value
		},
		history: async (value, signal) => {
			const response = await fetch('/v1/history/read', {
				method: 'POST',
				signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
				credentials: developmentToken ? 'omit' : 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				headers: {
					...(developmentToken ? { Authorization: `Bearer ${developmentToken}` } : {}),
					'Content-Type': 'application/json',
					'X-Helm-Remote': '1',
				},
				body: JSON.stringify(historyRequestSchema.parse(value)),
			})
			if (!response.ok) {
				const value = (await readJson(response, 4096).catch(() => null)) as { error?: unknown } | null
				throw new RemoteHistoryError(
					response.status,
					response.status === 404 ? 'unsupported' : typeof value?.error === 'string' ? value.error : 'unavailable',
				)
			}
			const result = historyResultSchema.parse(await readJson(response, HISTORY_RESULT_BYTES))
			const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
			if (
				result.page &&
				(bytes(result.page.records) > 64 * 1024 || result.page.records.some(record => bytes(record) > 48 * 1024))
			)
				throw new Error('History response too large')
			return result
		},
		access: async signal => remoteAccessSchema.parse((await request('/v1/access', signal)).value),
		directory: async signal => {
			const response = await request('/v1/sessions', signal, undefined, {
				[SUBAGENT_ACTIVITY_HEADER]: '1',
				[IMAGE_INPUT_HEADER]: '1',
			})
			let value =
				response.headers.get(SUBAGENT_ACTIVITY_HEADER) === '1' ? response.value : stripSubagentFields(response.value)
			if (response.headers.get(IMAGE_INPUT_HEADER) !== '1') value = stripImageFields(value)
			return remoteDirectorySchema.parse(value)
		},
		catalog: async (cursor, query, signal) => {
			const params = new URLSearchParams({ view: catalogView, sequence: String(++catalogSequence) })
			if (cursor) params.set('cursor', cursor)
			if (query.trim()) params.set('q', query.trim())
			return remoteCatalogPageSchema.parse((await request(`/v1/catalog?${params}`, signal)).value)
		},
		detail: async (sessionId, signal) => {
			const response = await request(`/v1/sessions/${encodeURIComponent(sessionId)}`, signal, undefined, {
				[SUBAGENT_ACTIVITY_HEADER]: '1',
				[IMAGE_INPUT_HEADER]: '1',
			})
			let value =
				response.headers.get(SUBAGENT_ACTIVITY_HEADER) === '1' ? response.value : stripSubagentFields(response.value)
			if (response.headers.get(IMAGE_INPUT_HEADER) !== '1') value = stripImageFields(value)
			return remoteDetailSchema.parse(value)
		},
		send: async (command, signal) => {
			const body = JSON.stringify(command)
			if (new TextEncoder().encode(body).byteLength > 24 * 1024) throw new RemoteAccessError(413)
			const image = command.operation.kind === 'prompt' && !!command.operation.images?.length
			return remoteReceiptSchema.parse(
				(await request('/v1/commands', signal, command, image ? { [IMAGE_INPUT_HEADER]: '1' } : {})).value,
			)
		},
		receipt: async (command, signal) => {
			const query = new URLSearchParams({
				sessionId: command.target.sessionId,
				incarnation: command.target.incarnation,
				hostEpoch: command.hostEpoch,
			})
			return remoteReceiptSchema.parse((await request(`/v1/commands/${command.commandId}?${query}`, signal)).value)
		},
	}
}

/** Redeems a one-time QR fragment or manual code and leaves only the HttpOnly cookie. */
export async function pairRemote(value: { code?: string; qrCapability?: string }, signal: AbortSignal): Promise<void> {
	const response = await fetch('/v1/pair', {
		method: 'POST',
		signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
		credentials: 'same-origin',
		cache: 'no-store',
		redirect: 'error',
		headers: { 'Content-Type': 'application/json', 'X-Helm-Remote': '1' },
		body: JSON.stringify(value),
	})
	if (!response.ok) throw new RemoteAccessError(response.status)
	await readJson(response)
}

/** A body's bytes, counting actual bytes against `maxBytes` (a stated length is only an early refusal). */
async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
	const declared = response.headers.get('Content-Length')
	if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
		void response.body?.cancel().catch(() => {})
		throw new Error('Response too large')
	}
	const reader = response.body?.getReader()
	if (!reader) throw new Error('Missing response')
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		while (true) {
			const chunk = await reader.read()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > maxBytes) {
				await reader.cancel()
				throw new Error('Response too large')
			}
			chunks.push(chunk.value)
		}
	} finally {
		reader.releaseLock()
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

async function readJson(response: Response, maxBytes = 256 * 1024): Promise<unknown> {
	const reader = response.body?.getReader()
	if (!reader) throw new Error('Missing response')
	const decoder = new TextDecoder()
	let text = ''
	let size = 0
	try {
		while (true) {
			const chunk = await reader.read()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > maxBytes) {
				await reader.cancel()
				throw new Error('Response too large')
			}
			text += decoder.decode(chunk.value, { stream: true })
		}
		return JSON.parse(text + decoder.decode())
	} finally {
		reader.releaseLock()
	}
}

/** The information budget/deadline applies to actual bytes, including stalled streams. */
async function readInformationJson(response: Response, signal: AbortSignal): Promise<unknown> {
	const reader = response.body?.getReader()
	if (!reader) throw new Error('Missing information response')
	let rejectAbort: (error: unknown) => void = () => {}
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject
	})
	const abort = () => {
		rejectAbort(signal.reason ?? new Error('Information read aborted'))
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', abort, { once: true })
	if (signal.aborted) abort()
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let size = 0
	let text = ''
	try {
		while (true) {
			const chunk = await Promise.race([reader.read(), aborted])
			if (signal.aborted) throw signal.reason
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > INFORMATION_RESPONSE_BYTES) throw new Error('Information response too large')
			text += decoder.decode(chunk.value, { stream: true })
		}
		return JSON.parse(text + decoder.decode())
	} finally {
		signal.removeEventListener('abort', abort)
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}
