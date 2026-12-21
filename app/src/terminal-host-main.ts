// Electron main's view of the terminal host (docs/plans/terminal-host/proposal.md, src/terminal-host/).
//
// Routing is decided LIVE, per terminal: `host` only when this launch may use the live host at all
// (startupPolicy().terminalHost: the operator's own Helm, never a harness, side-by-side or isolated run) AND
// `helm terminal-host install` has written a valid installed marker. Until then nothing changes (`legacy`:
// Electron keeps starting dtach masters itself with `dtach -A`). The marker is re-read at most once a second,
// so an install takes effect without a Helm restart.
//
// With `host` routing a failure is never papered over: no `dtach -A` and no plain non-persistent shell. A
// definite failure (nothing was started) is TerminalHostUnavailable; a create whose answer never came is
// TerminalHostUncertain (a master MAY be running for that socket: re-check, never reap).
//
// Never log a create request: it carries the terminal's whole environment, Claude hook token included.

import { lstatSync, readFileSync } from 'node:fs'
import { TerminalHostClient, type TerminalHostError } from '../../src/terminal-host/client'
import {
	type CreateRequest,
	type CreateResponse,
	type HelloResponse,
	TERMINAL_HOST_PROTOCOL,
	type TerminalHostPaths,
	installedMarkerSchema,
} from '../../src/terminal-host/protocol'
import type { TerminalHostHealth, TerminalHostRouting, TerminalHostStatus } from './shared'

/** Message prefixes the renderer recognises (renderer/terminal-host-notice.tsx; design §9 ruling 148). */
export const TERMINAL_HOST_UNAVAILABLE_PREFIX = 'Terminal host unavailable: '
export const TERMINAL_HOST_UNCERTAIN_PREFIX = 'Terminal host did not confirm: '

export type TerminalHostFailureHealth = Extract<TerminalHostHealth, 'down' | 'no-fda' | 'incompatible'>

/** Definite: nothing was started for this request. */
export class TerminalHostUnavailable extends Error {
	readonly health: TerminalHostFailureHealth
	readonly definite = true
	constructor(health: TerminalHostFailureHealth, detail: string) {
		super(`${TERMINAL_HOST_UNAVAILABLE_PREFIX}${detail}`)
		this.name = 'TerminalHostUnavailable'
		this.health = health
	}
}

/** The create request may have started a master: callers re-check the socket, never treat it as "nothing ran". */
export class TerminalHostUncertain extends Error {
	constructor(detail: string) {
		super(`${TERMINAL_HOST_UNCERTAIN_PREFIX}${detail}`)
		this.name = 'TerminalHostUncertain'
	}
}

export function isTerminalHostUnavailable(error: unknown): error is TerminalHostUnavailable {
	return error instanceof TerminalHostUnavailable
}

export function isTerminalHostUncertain(error: unknown): error is TerminalHostUncertain {
	return error instanceof TerminalHostUncertain
}

// ---------- pty:spawn decisions under host routing (pure; app/src/main.ts spawnHostPty follows them) ----------

/**
 * What pty:spawn is starting: `fresh` = New terminal (a random id no other renderer knows until its row is
 * added), `restore` = a session the renderer already knows (a newer renderer may attach to it at any time),
 * `launch` = a `helm term open` id (fresh, but its row was added by TerminalOpener).
 */
export type HostSpawnKind = 'fresh' | 'restore' | 'launch'
export type HostSocketProbe = 'live' | 'dead' | 'unknown'
/** How the create went: the host's answer, or no answer and what the socket said afterwards. */
export type HostCreateOutcome = { answered: 'created' | 'existing' } | { uncertain: HostSocketProbe }

/** A master an unanswered create may still start is killed by its path now and again after these delays. */
export const HOST_UNCERTAIN_KILL_DELAYS_MS: readonly number[] = [0, 15_000, 45_000]

/**
 * A restored session: only a live socket is attached to directly. Dead or unclear goes through the host's create,
 * which itself answers `existing` for a live socket and replaces only a provably dead one (as `dtach -A` would).
 */
export function hostRestoreAction(probe: HostSocketProbe): 'attach' | 'create' {
	return probe === 'live' ? 'attach' : 'create'
}

export type HostUncertainAction =
	/** The socket answers: attach to it. */
	| { action: 'attach' }
	/** Nothing to attach to. `kill`: kill by the captured path now and later (HOST_UNCERTAIN_KILL_DELAYS_MS).
	 *  `report` (launch only): `uncertain` = the CLI hears it may run; `failed` = a definite failure. */
	| { action: 'fail'; kill: boolean; report: 'uncertain' | 'failed' | null }

/**
 * A create that got no answer, after re-probing its socket. A restored session is never killed (a newer renderer
 * may own it); a fresh or launch id belongs to this call alone, so whatever starts late for it is killed.
 */
export function hostUncertainAction(kind: HostSpawnKind, probe: HostSocketProbe): HostUncertainAction {
	if (probe === 'live') return { action: 'attach' }
	if (kind === 'restore') return { action: 'fail', kill: false, report: null }
	return {
		action: 'fail',
		kill: true,
		report: kind === 'launch' ? (probe === 'unknown' ? 'uncertain' : 'failed') : null,
	}
}

/**
 * The profile/gate changed while the host created the master. `kill`: kill it by its captured path. `warn`: a
 * fresh id answered `existing` (nothing of ours is there): log loudly and touch nothing. A restored session is
 * never killed: a newer renderer may already have attached to it.
 */
export function hostAbandonAction(kind: HostSpawnKind, outcome: HostCreateOutcome): 'kill' | 'keep' | 'warn' {
	if (kind === 'restore') return 'keep'
	if ('answered' in outcome) return outcome.answered === 'created' ? 'kill' : 'warn'
	// No answer but the socket answers: a random id nobody else knows, so the master is this call's.
	return outcome.uncertain === 'live' ? 'kill' : 'keep'
}

/**
 * Whether a claimed warm shell may serve this spawn: its master must come from the routing in force now (a shell
 * warmed before an install or uninstall would hand out the other kind of master).
 */
export function warmOriginMatches(hostMade: boolean, routing: TerminalHostRouting): boolean {
	return hostMade === (routing === 'host')
}

/** The parts of TerminalHostClient main uses (tests inject a fake). */
export interface TerminalHostClientLike {
	hello(): Promise<HelloResponse>
	create(request: Omit<CreateRequest, 'v' | 'op'>): Promise<CreateResponse>
}

export type TerminalHostCreateInput = Omit<CreateRequest, 'v' | 'op'>

export interface TerminalHostMainOptions {
	/** startupPolicy().terminalHost. false: always `legacy`, the live host is never contacted. */
	enabled: boolean
	paths: Pick<TerminalHostPaths, 'installed' | 'control'>
	client?: TerminalHostClientLike
	/** The installed marker's text, or null when there is none. Default: a bounded regular-file read. */
	readMarker?: (path: string) => string | null
	now?: () => number
	log?: (message: string) => void
	/** Background recheck while unhealthy (default 30 s). Tests pass their own scheduler. */
	schedule?: (callback: () => void, ms: number) => { cancel(): void }
}

export interface TerminalHostMain {
	routing(): TerminalHostRouting
	/** Legacy routing: null. Host routing: the healthy hello, else throws TerminalHostUnavailable. */
	ensureReady(): Promise<HelloResponse | null>
	/** Host routing only (callers check routing() first). */
	create(input: TerminalHostCreateInput): Promise<CreateResponse>
	status(): TerminalHostStatus
	/** The notice's Retry: ask the host now (host routing only; a healthy answer is reused for 5 s) and say how it went. */
	retry(): Promise<TerminalHostStatus>
	onChange(listener: (status: TerminalHostStatus) => void): () => void
	/** Log the routing once and start the background health check. */
	start(): void
	dispose(): void
}

const MARKER_MAX_BYTES = 64 * 1024
const MARKER_CACHE_MS = 1_000
const HEALTHY_CACHE_MS = 5_000
const RECHECK_MS = 30_000

/** The marker's text when it is a plain regular file of sane size; null when absent or anything else. */
export function readMarkerFile(path: string): string | null {
	try {
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.size > MARKER_MAX_BYTES) return null
		return readFileSync(path, 'utf8')
	} catch {
		return null
	}
}

type MarkerState = 'installed' | 'not-installed' | 'invalid-marker'

export function markerState(text: string | null): MarkerState {
	if (text === null) return 'not-installed'
	try {
		return installedMarkerSchema.safeParse(JSON.parse(text)).success ? 'installed' : 'invalid-marker'
	} catch {
		return 'invalid-marker'
	}
}

/**
 * A client failure by its shape, not its class: the error crosses module boundaries (tests load the shared client
 * once as ESM and once through the app's CommonJS graph), and an unrecognised error is treated as uncertain anyway.
 */
function hostError(error: unknown): TerminalHostError | null {
	if (!(error instanceof Error) || error.name !== 'TerminalHostError') return null
	const kind = (error as { kind?: unknown }).kind
	return kind === 'unreachable' || kind === 'uncertain' || kind === 'refused' || kind === 'malformed'
		? (error as TerminalHostError)
		: null
}

export function createTerminalHostMain(options: TerminalHostMainOptions): TerminalHostMain {
	const now = options.now ?? Date.now
	const readMarker = options.readMarker ?? readMarkerFile
	const log = options.log ?? (message => console.log(`[helm] ${message}`))
	const schedule =
		options.schedule ??
		((callback: () => void, ms: number) => {
			const timer = setTimeout(callback, ms)
			timer.unref?.()
			return { cancel: () => clearTimeout(timer) }
		})
	let client = options.client ?? null
	const hostClient = (): TerminalHostClientLike => {
		client ??= new TerminalHostClient({ control: options.paths.control })
		return client
	}

	let marker: { at: number; state: MarkerState } | null = null
	let flipQueued = false
	const currentMarker = (): MarkerState => {
		const at = now()
		if (marker && at - marker.at < MARKER_CACHE_MS && at >= marker.at) return marker.state
		const previous = marker?.state ?? null
		marker = { at, state: markerState(readMarker(options.paths.installed)) }
		// An install or uninstall seen by any reader (a spawn's routing() included) is announced at once, so the warm
		// pool drops a shell made under the other routing. Deferred: never re-enter a listener from inside routing().
		if (previous !== null && previous !== marker.state && !flipQueued && !disposed) {
			flipQueued = true
			queueMicrotask(() => {
				flipQueued = false
				if (!disposed) publish()
			})
		}
		return marker.state
	}
	const routing = (): TerminalHostRouting => (options.enabled && currentMarker() === 'installed' ? 'host' : 'legacy')

	// Health of the last hello (host routing only).
	let health: { state: TerminalHostHealth; detail: string | null; hello: HelloResponse | null; at: number } | null =
		null
	let helloRunning: Promise<HelloResponse> | null = null
	const listeners = new Set<(status: TerminalHostStatus) => void>()
	let lastPublished = ''
	let recheck: { cancel(): void } | null = null
	let disposed = false

	const status = (): TerminalHostStatus => {
		if (!options.enabled)
			return {
				routing: 'legacy',
				health: 'legacy',
				legacyReason: 'disabled',
				detail: null,
				fda: null,
				build: null,
				checkedAt: null,
			}
		const marked = currentMarker()
		if (marked !== 'installed')
			return {
				routing: 'legacy',
				health: 'legacy',
				legacyReason: marked,
				detail: null,
				fda: null,
				build: null,
				checkedAt: null,
			}
		return {
			routing: 'host',
			health: health?.state ?? 'unknown',
			legacyReason: null,
			detail: health?.detail ?? null,
			fda: health?.hello?.fda ?? null,
			build: health?.hello?.build ?? null,
			checkedAt: health ? new Date(health.at).toISOString() : null,
		}
	}

	const publish = () => {
		const next = status()
		const key = JSON.stringify({ ...next, checkedAt: null })
		if (key === lastPublished) return
		lastPublished = key
		for (const listener of listeners) {
			try {
				listener(next)
			} catch {
				// a listener's failure never affects terminals
			}
		}
	}

	const record = (state: TerminalHostHealth, detail: string | null, hello: HelloResponse | null) => {
		health = { state, detail, hello, at: now() }
		publish()
		if (state !== 'ok') armRecheck()
	}

	const failure = (state: TerminalHostFailureHealth, detail: string): TerminalHostUnavailable => {
		record(state, detail, null)
		return new TerminalHostUnavailable(state, detail)
	}

	const ensureReady = async (): Promise<HelloResponse | null> => {
		if (routing() !== 'host') return null
		if (health?.state === 'ok' && health.hello && now() - health.at < HEALTHY_CACHE_MS && now() >= health.at)
			return health.hello
		helloRunning ??= hostClient()
			.hello()
			.finally(() => {
				helloRunning = null
			})
		let hello: HelloResponse
		try {
			hello = await helloRunning
		} catch (error) {
			const detail = hostError(error)?.message ?? 'The terminal host could not be asked.'
			throw failure('down', detail)
		}
		if (hello.protocol !== TERMINAL_HOST_PROTOCOL)
			throw failure(
				'incompatible',
				`The terminal host speaks protocol ${hello.protocol}, this Helm speaks ${TERMINAL_HOST_PROTOCOL}. Reinstall it with helm terminal-host install.`,
			)
		if (hello.fda === 'denied')
			throw failure(
				'no-fda',
				'The terminal host has no Full Disk Access. Grant it in System Settings, then run helm doctor --probe.',
			)
		record('ok', hello.fda === 'unknown' ? (hello.fdaDetail ?? 'Full Disk Access could not be checked.') : null, hello)
		return hello
	}

	const create = async (input: TerminalHostCreateInput): Promise<CreateResponse> => {
		// Never contact the live host from a launch (or install state) that does not route through it.
		if (routing() !== 'host') throw new Error('Terminal host routing is not active.')
		await ensureReady()
		try {
			return await hostClient().create(input)
		} catch (thrown) {
			const error = hostError(thrown)
			if (!error) throw new TerminalHostUncertain('The terminal host request failed unexpectedly.')
			if (error.kind === 'unreachable') throw failure('down', error.message)
			if (error.kind === 'refused') {
				if (error.code === 'version') throw failure('incompatible', error.message)
				// The host answered: it is up, it only refused this request. Nothing was started.
				throw new TerminalHostUnavailable('down', error.message)
			}
			// 'uncertain' | 'malformed': the request reached the host and a master MAY be running.
			throw new TerminalHostUncertain(error.message)
		}
	}

	function armRecheck(): void {
		if (recheck || disposed) return
		recheck = schedule(() => {
			recheck = null
			if (disposed) return
			if (routing() !== 'host') {
				publish()
				return
			}
			void ensureReady().catch(() => undefined)
		}, RECHECK_MS)
	}

	return {
		routing,
		ensureReady,
		create,
		status,
		retry: async () => {
			if (!disposed) await ensureReady().catch(() => undefined)
			return status()
		},
		onChange: listener => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		start: () => {
			const current = status()
			if (current.routing === 'host') log('terminals start through the terminal host')
			else if (current.legacyReason === 'disabled')
				log('terminals start in-process (dtach -A): this launch never uses the live terminal host')
			else if (current.legacyReason === 'invalid-marker')
				log('terminals start in-process (dtach -A): the terminal host install marker is unreadable')
			else log('terminals start in-process (dtach -A): the terminal host is not installed')
			lastPublished = JSON.stringify({ ...current, checkedAt: null })
			if (current.routing === 'host') void ensureReady().catch(() => undefined)
			else if (options.enabled) {
				// Notice an install without a restart (routing itself is evaluated live on every spawn).
				const watch = () => {
					recheck = schedule(() => {
						recheck = null
						if (disposed) return
						publish()
						if (routing() === 'host') void ensureReady().catch(() => undefined)
						else watch()
					}, RECHECK_MS)
				}
				watch()
			}
		},
		dispose: () => {
			disposed = true
			recheck?.cancel()
			recheck = null
			listeners.clear()
		},
	}
}

export default {
	createTerminalHostMain,
	readMarkerFile,
	markerState,
	TerminalHostUnavailable,
	TerminalHostUncertain,
	isTerminalHostUnavailable,
	isTerminalHostUncertain,
	TERMINAL_HOST_UNAVAILABLE_PREFIX,
	TERMINAL_HOST_UNCERTAIN_PREFIX,
	HOST_UNCERTAIN_KILL_DELAYS_MS,
	hostRestoreAction,
	hostUncertainAction,
	hostAbandonAction,
	warmOriginMatches,
}
