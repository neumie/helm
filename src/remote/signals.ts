import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { isLocalControlToken, readLocalControlToken } from '../auth/local-control.js'
import {
	DAEMON_SIGNALS_PATHS,
	type RemoteSignalList,
	type RemoteSignalThread,
	SIGNALS_CACHE_MS,
	SIGNALS_LIST_BYTES,
	SIGNALS_REQUEST_TIMEOUT_MS,
	SIGNALS_THREAD_BYTES,
	daemonSignalDoneSchema,
	daemonSignalReplySchema,
	remoteSignalListSchema,
	remoteSignalThreadResultSchema,
} from './signals-protocol.js'

/**
 * A list read that fails keeps serving the last good list for at most this long after
 * that list was read, so one slow daemon tick does not blank every phone. Past it the
 * phone is told Signals are unavailable instead of being shown an old picture as current.
 */
export const SIGNALS_STALE_MS = 30_000

/**
 * - `stale`: the daemon refused a compare-and-set (409): the thread moved since the phone read it.
 * - `not_found`: no such thread (404).
 * - `invalid`: the daemon (or this client, before sending) refused the request shape (400).
 * - `unavailable`: nothing was applied: daemon down, capability missing/rejected, 5xx, a read
 *   that came back malformed or oversized.
 * - `unknown`: a write was sent and its answer never came (deadline, dropped connection, or a
 *   2xx whose body could not be read): it may have applied. Never retried.
 */
export type RemoteSignalsError = 'stale' | 'not_found' | 'invalid' | 'unavailable' | 'unknown'
export type RemoteSignalsResult<T> = { ok: true; value: T } | { ok: false; error: RemoteSignalsError }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/** Connection errors that prove the request never reached the daemon. */
const NOT_SENT_CODES = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'EADDRNOTAVAIL',
	'ENOENT',
])

/** The daemon answers every success as `{data}`; nothing else is accepted. */
function envelope<T extends z.ZodTypeAny>(schema: T) {
	return z.object({ data: schema }).strict()
}
const listEnvelope = envelope(remoteSignalListSchema)
const threadEnvelope = envelope(remoteSignalThreadResultSchema)

class DeadlineError extends Error {}
export class ResponseBodyError extends Error {}

function fail<T>(error: RemoteSignalsError): RemoteSignalsResult<T> {
	return { ok: false, error }
}

function validId(id: number): boolean {
	return Number.isSafeInteger(id) && id > 0
}

/** Loopback-only daemon origin: anything else would hand the Signals capability to another host. */
export function remoteSignalsDaemonOrigin(value: string): string {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error('Remote Signals daemon URL is invalid')
	}
	if (
		url.protocol !== 'http:' ||
		!LOOPBACK_HOSTS.has(url.hostname) ||
		url.username ||
		url.password ||
		(url.pathname !== '/' && url.pathname !== '') ||
		url.search ||
		url.hash
	)
		throw new Error('Remote Signals daemon URL must be a loopback http origin')
	return url.origin
}

/** The promise, or a rejection once `signal` aborts (shared with the Topics client). */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new DeadlineError())
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new DeadlineError())
		signal.addEventListener('abort', abort, { once: true })
		promise.then(
			value => {
				signal.removeEventListener('abort', abort)
				resolve(value)
			},
			error => {
				signal.removeEventListener('abort', abort)
				reject(error)
			},
		)
	})
}

/** The connection error proves the request never reached the daemon. */
export function notSent(error: unknown): boolean {
	for (let cursor: unknown = error, depth = 0; cursor && depth < 4; depth += 1) {
		const code = (cursor as { code?: unknown }).code
		if (typeof code === 'string' && NOT_SENT_CODES.has(code)) return true
		cursor = (cursor as { cause?: unknown }).cause
	}
	return false
}

/** Reads the body while counting actual bytes: a declared length is only an early refusal. */
export async function readCapped(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
	const bytes = await readCappedBytes(response, maxBytes, signal)
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		throw new ResponseBodyError('malformed')
	}
}

/** The body's bytes, counting actual bytes against `maxBytes` (a declared length is only an early refusal). */
export async function readCappedBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
	const declared = response.headers.get('Content-Length')
	if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
		await response.body?.cancel().catch(() => {})
		throw new ResponseBodyError('oversize')
	}
	const reader = response.body?.getReader()
	if (!reader) throw new ResponseBodyError('empty')
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await abortable(reader.read(), signal)
			if (done) break
			total += value.byteLength
			if (total > maxBytes) throw new ResponseBodyError('oversize')
			chunks.push(value)
		}
	} catch (error) {
		await reader.cancel().catch(() => {})
		throw error
	}
	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

function statusError(status: number): RemoteSignalsError {
	if (status === 409) return 'stale'
	if (status === 404) return 'not_found'
	if (status === 400) return 'invalid'
	return 'unavailable'
}

/**
 * The Remote host's only daemon client. It calls the fixed `/api/signals/remote/*` paths on
 * loopback with the Signals-only capability, and never anything else: no generic 7474 proxy,
 * no control token. Construction performs no IO; the capability is read per request.
 *
 * Every paired device polls the same host, so one list read is shared for SIGNALS_CACHE_MS and
 * concurrent asks join the single in-flight read. Writes invalidate it. Writes are never retried;
 * the only repeat is a request the daemon refused with 401 before any effect, sent once more with
 * a capability that changed on disk (rotation).
 */
export class RemoteSignals {
	private readonly origin: string
	private readonly readCapability: () => Promise<string>
	private readonly fetch: typeof fetch
	private readonly now: () => number
	private readonly cacheMs: number
	private readonly staleMs: number
	private readonly timeoutMs: number
	private readonly lifetime = new AbortController()
	private cached: { list: RemoteSignalList; readAt: number } | null = null
	private failedAt: number | null = null
	/** Moves on every write that may have applied, so an older read can neither be joined nor cached. */
	private generation = 0
	private inFlight: { generation: number; promise: Promise<RemoteSignalsResult<RemoteSignalList>> } | null = null

	constructor(
		options: {
			daemonUrl?: string
			readCapability?: () => Promise<string>
			fetch?: typeof fetch
			now?: () => number
			cacheMs?: number
			staleMs?: number
			timeoutMs?: number
		} = {},
	) {
		this.origin = remoteSignalsDaemonOrigin(
			options.daemonUrl ?? process.env.HELM_REMOTE_DAEMON_URL ?? 'http://localhost:7474',
		)
		const capabilityPath = process.env.HELM_REMOTE_SIGNALS_AUTH_FILE ?? join(homedir(), '.helm', 'remote-signals-token')
		this.readCapability = options.readCapability ?? (() => readLocalControlToken(capabilityPath))
		this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
		this.now = options.now ?? Date.now
		this.cacheMs = options.cacheMs ?? SIGNALS_CACHE_MS
		this.staleMs = Math.max(options.staleMs ?? SIGNALS_STALE_MS, this.cacheMs)
		this.timeoutMs = options.timeoutMs ?? SIGNALS_REQUEST_TIMEOUT_MS
	}

	dispose(): void {
		this.lifetime.abort()
		this.cached = null
		this.inFlight = null
	}

	async list(): Promise<RemoteSignalsResult<RemoteSignalList>> {
		if (this.lifetime.signal.aborted) return fail('unavailable')
		const now = this.now()
		const cached = this.cached
		if (cached && now - cached.readAt < this.cacheMs) return { ok: true, value: cached.list }
		// A failed read is not repeated per device poll either: the same window serves the fallback.
		if (this.failedAt !== null && now - this.failedAt < this.cacheMs) return this.fallback()
		let flight = this.inFlight
		if (!flight || flight.generation !== this.generation) {
			const generation = this.generation
			const promise = this.request('GET', DAEMON_SIGNALS_PATHS.list, undefined, SIGNALS_LIST_BYTES, false, listEnvelope)
				.then((result): RemoteSignalsResult<RemoteSignalList> => {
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

	async thread(id: number): Promise<RemoteSignalsResult<RemoteSignalThread>> {
		if (!validId(id)) return fail('invalid')
		const result = await this.request(
			'GET',
			DAEMON_SIGNALS_PATHS.thread(id),
			undefined,
			SIGNALS_THREAD_BYTES,
			false,
			threadEnvelope,
		)
		return result.ok ? { ok: true, value: result.value.data.thread } : result
	}

	reply(
		id: number,
		input: { text: string; expectedActivityAt: string },
	): Promise<RemoteSignalsResult<RemoteSignalThread>> {
		const body = daemonSignalReplySchema.safeParse(input)
		if (!validId(id) || !body.success) return Promise.resolve(fail('invalid'))
		return this.write(DAEMON_SIGNALS_PATHS.reply(id), body.data)
	}

	done(id: number, input: { expectedActivityAt: string }): Promise<RemoteSignalsResult<RemoteSignalThread>> {
		const body = daemonSignalDoneSchema.safeParse(input)
		if (!validId(id) || !body.success) return Promise.resolve(fail('invalid'))
		return this.write(DAEMON_SIGNALS_PATHS.done(id), body.data)
	}

	seen(id: number): Promise<RemoteSignalsResult<RemoteSignalThread>> {
		if (!validId(id)) return Promise.resolve(fail('invalid'))
		return this.write(DAEMON_SIGNALS_PATHS.seen(id), {})
	}

	private fallback(): RemoteSignalsResult<RemoteSignalList> {
		const cached = this.cached
		if (cached && this.now() - cached.readAt < this.staleMs) return { ok: true, value: cached.list }
		return fail('unavailable')
	}

	private async write(path: string, body: unknown): Promise<RemoteSignalsResult<RemoteSignalThread>> {
		const result = await this.request('POST', path, body, SIGNALS_THREAD_BYTES, true, threadEnvelope)
		// Whatever may have changed the daemon's threads makes the shared list out of date.
		if (result.ok || result.error === 'unknown' || result.error === 'stale') {
			this.generation += 1
			this.cached = null
			this.failedAt = null
		}
		return result.ok ? { ok: true, value: result.value.data.thread } : result
	}

	/**
	 * One operation under one absolute deadline: capability read, request and body. The
	 * capability never appears in a result or an error; failures collapse to outcome words.
	 */
	private async request<T extends z.ZodTypeAny>(
		method: 'GET' | 'POST',
		path: string,
		body: unknown,
		maxBytes: number,
		write: boolean,
		schema: T,
	): Promise<RemoteSignalsResult<z.infer<T>>> {
		if (this.lifetime.signal.aborted) return fail('unavailable')
		const controller = new AbortController()
		const abort = () => controller.abort()
		this.lifetime.signal.addEventListener('abort', abort, { once: true })
		const timer = setTimeout(abort, this.timeoutMs)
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
								Accept: 'application/json',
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
				let parsed: z.infer<T>
				try {
					const value = await readCapped(response, maxBytes, controller.signal)
					const result = schema.safeParse(value)
					if (!result.success) throw new ResponseBodyError('schema')
					parsed = result.data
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
