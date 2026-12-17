// Client for the terminal host control socket (protocol.ts). Used by Electron main and the CLI.
//
// Outcomes are three-valued on purpose. `unreachable` = the request provably never reached a host
// (nothing listening), so nothing was started. `uncertain` = the request was written but no complete
// answer came back: a `create` MAY have started a master, so callers must re-check the socket and never
// treat it as "nothing ran". `refused` = the host answered with an error code.

import { createConnection } from 'node:net'
import {
	type CreateRequest,
	type CreateResponse,
	type ErrorResponse,
	type HelloResponse,
	type HostErrorCode,
	type ListResponse,
	type LookupResponse,
	TERMINAL_HOST_LIMITS,
	TERMINAL_HOST_PROTOCOL,
	type TerminalHostRequest,
	createResponseSchema,
	errorResponseSchema,
	helloResponseSchema,
	listResponseSchema,
	lookupResponseSchema,
} from './protocol.js'

export type TerminalHostFailureKind = 'unreachable' | 'uncertain' | 'refused' | 'malformed'

export class TerminalHostError extends Error {
	readonly kind: TerminalHostFailureKind
	readonly code: HostErrorCode | null
	constructor(kind: TerminalHostFailureKind, message: string, code: HostErrorCode | null = null) {
		super(message)
		this.name = 'TerminalHostError'
		this.kind = kind
		this.code = code
	}
}

export function isTerminalHostError(error: unknown): error is TerminalHostError {
	return error instanceof TerminalHostError
}

export interface TerminalHostClientOptions {
	/** Control socket path (terminalHostPaths().control in production). */
	control: string
	/** Per request. `create` waits for dtach to start the master, so give it more. */
	timeoutMs?: number
	createTimeoutMs?: number
}

const NOT_LISTENING = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK', 'ENOTDIR'])

export class TerminalHostClient {
	readonly control: string
	readonly #timeoutMs: number
	readonly #createTimeoutMs: number

	constructor(options: TerminalHostClientOptions) {
		this.control = options.control
		this.#timeoutMs = options.timeoutMs ?? 3_000
		this.#createTimeoutMs = options.createTimeoutMs ?? 15_000
	}

	async hello(): Promise<HelloResponse> {
		// hello is answered whatever version the request names, so a client learns the host's protocol.
		return this.#parse(await this.#request({ v: TERMINAL_HOST_PROTOCOL, op: 'hello' }, this.#timeoutMs), r =>
			helloResponseSchema.parse(r),
		)
	}

	async create(request: Omit<CreateRequest, 'v' | 'op'>): Promise<CreateResponse> {
		const line = await this.#request({ v: TERMINAL_HOST_PROTOCOL, op: 'create', ...request }, this.#createTimeoutMs)
		return this.#parse(line, r => createResponseSchema.parse(r))
	}

	async lookup(socket: string): Promise<LookupResponse> {
		return this.#parse(await this.#request({ v: TERMINAL_HOST_PROTOCOL, op: 'lookup', socket }, this.#timeoutMs), r =>
			lookupResponseSchema.parse(r),
		)
	}

	async list(): Promise<ListResponse> {
		return this.#parse(await this.#request({ v: TERMINAL_HOST_PROTOCOL, op: 'list' }, this.#timeoutMs), r =>
			listResponseSchema.parse(r),
		)
	}

	#parse<T>(line: string, schema: (value: unknown) => T): T {
		let value: unknown
		try {
			value = JSON.parse(line)
		} catch {
			throw new TerminalHostError('malformed', 'The terminal host sent an unreadable answer.')
		}
		const failure = errorResponseSchema.safeParse(value)
		if (failure.success) throw refusal(failure.data)
		try {
			return schema(value)
		} catch {
			throw new TerminalHostError('malformed', 'The terminal host sent an answer this Helm does not understand.')
		}
	}

	#request(request: TerminalHostRequest, timeoutMs: number): Promise<string> {
		const payload = `${JSON.stringify(request)}\n`
		if (Buffer.byteLength(payload) > TERMINAL_HOST_LIMITS.requestBytes)
			return Promise.reject(new TerminalHostError('refused', 'The terminal request is too large.', 'invalid'))
		return new Promise((resolve, reject) => {
			let sent = false
			let settled = false
			const chunks: Buffer[] = []
			let size = 0
			const socket = createConnection({ path: this.control })
			const finish = (error: TerminalHostError | null, line?: string) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				socket.destroy()
				if (error) reject(error)
				else resolve(line ?? '')
			}
			const timer = setTimeout(() => {
				finish(
					sent
						? new TerminalHostError('uncertain', 'The terminal host did not answer in time.')
						: new TerminalHostError('unreachable', 'The terminal host did not accept the connection.'),
				)
			}, timeoutMs)
			socket.once('connect', () => {
				// Counted as sent from the first byte handed to the kernel: past this point a create may run.
				sent = true
				socket.write(payload)
			})
			socket.on('data', chunk => {
				size += chunk.length
				if (size > TERMINAL_HOST_LIMITS.responseBytes) {
					finish(new TerminalHostError('malformed', 'The terminal host answer is too large.'))
					return
				}
				chunks.push(chunk)
				const text = Buffer.concat(chunks).toString('utf8')
				const newline = text.indexOf('\n')
				if (newline >= 0) finish(null, text.slice(0, newline))
			})
			socket.once('error', (error: NodeJS.ErrnoException) => {
				if (!sent && error.code && NOT_LISTENING.has(error.code))
					finish(new TerminalHostError('unreachable', 'The terminal host is not running.'))
				else if (!sent)
					finish(new TerminalHostError('unreachable', `The terminal host is unreachable (${error.code ?? 'error'}).`))
				else finish(new TerminalHostError('uncertain', 'The connection to the terminal host broke before it answered.'))
			})
			socket.once('end', () => {
				if (!settled)
					finish(
						sent
							? new TerminalHostError('uncertain', 'The terminal host closed the connection without an answer.')
							: new TerminalHostError('unreachable', 'The terminal host closed the connection.'),
					)
			})
		})
	}
}

function refusal(error: ErrorResponse): TerminalHostError {
	// `uncertain` from the host itself means a master may be running: keep it uncertain for the caller.
	if (error.code === 'uncertain') return new TerminalHostError('uncertain', error.message, error.code)
	return new TerminalHostError('refused', error.message, error.code)
}
