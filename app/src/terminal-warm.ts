/** One prestarted ordinary shell, so New terminal does not wait out login startup. */

const PRELUDE_MAX_CHARS = 64_000

export interface WarmProcess {
	resize(cols: number, rows: number): void
	kill(): void
	onData(listener: (data: string) => void): () => void
	onExit(listener: (exitCode: number) => void): () => void
}

export interface WarmSpawn {
	sessionId: string
	proc: WarmProcess
}

export interface WarmClaim {
	sessionId: string
	proc: WarmProcess
	prelude: string
}

export interface Cancellable {
	cancel(): void
}

export interface TerminalWarmPoolOptions {
	enabled(): boolean
	cwd(): string
	profileToken(): string
	/**
	 * Start one unclaimed shell. Asynchronous when the terminal host creates its master (terminal-host-main.ts):
	 * the pool then holds an in-flight start that discard() cancels; a start finishing after that is killed.
	 */
	spawn(cwd: string, profileToken: string): WarmSpawn | Promise<WarmSpawn>
	killSession(sessionId: string): void
	/** Fired after startup output has been quiet. The shell is claimable only then. */
	scheduleReady(callback: () => void): Cancellable
	/** Avoid respawn loops when a prestarted shell exits immediately. */
	scheduleRetry(callback: () => void): Cancellable
}

interface WarmEntry {
	sessionId: string
	proc: WarmProcess
	profileToken: string
	cwd: string
	buffer: string
	ready: boolean
	discarded: boolean
	stopData: () => void
	stopExit: () => void
	readyTimer: Cancellable | null
}

/**
 * Keeps at most one unclaimed login shell. It is not a user terminal: discard
 * kills it, and only a claim makes it eligible for the session registry.
 */
interface WarmPending {
	cancelled: boolean
}

export class TerminalWarmPool {
	#current: WarmEntry | null = null
	/** An asynchronous spawn still running: never a second one beside it. */
	#pending: WarmPending | null = null
	#retry: Cancellable | null = null
	/** Spawned by this pool and not yet claimed. Startup restore must not adopt these. */
	readonly #unclaimed = new Set<string>()
	readonly #options: TerminalWarmPoolOptions

	constructor(options: TerminalWarmPoolOptions) {
		this.#options = options
	}

	ensure(): void {
		if (this.#current || this.#pending || this.#retry || !this.#options.enabled()) return
		const cwd = this.#options.cwd()
		const profileToken = this.#options.profileToken()
		let spawned: WarmSpawn | Promise<WarmSpawn>
		try {
			spawned = this.#options.spawn(cwd, profileToken)
		} catch {
			return
		}
		if (!isPromise(spawned)) {
			this.#adopt(spawned, cwd, profileToken)
			return
		}
		const pending: WarmPending = { cancelled: false }
		this.#pending = pending
		spawned.then(
			result => {
				if (this.#pending === pending) this.#pending = null
				if (pending.cancelled) {
					// discard() ran meanwhile: this shell was never handed out and never will be.
					this.#kill(result.proc, result.sessionId)
					this.#unclaimed.delete(result.sessionId)
					return
				}
				this.#adopt(result, cwd, profileToken)
			},
			() => {
				// Nothing to adopt. The id the spawn reserved stays hidden from restore: a master may still appear.
				if (this.#pending === pending) this.#pending = null
			},
		)
	}

	#adopt(spawned: WarmSpawn, cwd: string, profileToken: string): void {
		const entry: WarmEntry = {
			sessionId: spawned.sessionId,
			proc: spawned.proc,
			profileToken,
			cwd,
			buffer: '',
			ready: false,
			discarded: false,
			stopData: () => {},
			stopExit: () => {},
			readyTimer: null,
		}
		entry.stopData = spawned.proc.onData(data => {
			if (entry.discarded) return
			entry.buffer = appendBounded(entry.buffer, data)
			entry.ready = false
			entry.readyTimer?.cancel()
			entry.readyTimer = this.#options.scheduleReady(() => {
				if (!entry.discarded && this.#current === entry) entry.ready = true
			})
		})
		entry.stopExit = spawned.proc.onExit(() => {
			if (this.#current === entry) this.#current = null
			if (!entry.discarded) this.#scheduleRetry()
		})
		this.#unclaimed.add(entry.sessionId)
		this.#current = entry
	}

	/** Hide this id before its socket exists, so a concurrent restore cannot adopt it. */
	reserveUnclaimed(sessionId: string): void {
		this.#unclaimed.add(sessionId)
	}

	/** Live warm shells are not user terminals until New terminal claims one. */
	/** A reserved id whose start definitely created nothing (the terminal host refused it): restore may see it again. */
	releaseUnclaimed(sessionId: string): void {
		if (this.#current?.sessionId === sessionId) return
		this.#unclaimed.delete(sessionId)
	}

	unclaimedSessionIds(): readonly string[] {
		return [...this.#unclaimed]
	}

	claim(profileToken: string, cwd: string): WarmClaim | null {
		const entry = this.#current
		if (!entry) {
			this.ensure()
			return null
		}
		if (entry.profileToken !== profileToken || entry.cwd !== cwd) {
			this.discard()
			this.ensure()
			return null
		}
		if (!entry.ready) return null
		this.#current = null
		this.#unclaimed.delete(entry.sessionId)
		this.#stop(entry)
		this.ensure()
		return { sessionId: entry.sessionId, proc: entry.proc, prelude: entry.buffer }
	}

	/** Kill the unclaimed shell (and cancel one still starting). A claimed process is the caller's. */
	discard(): void {
		this.#retry?.cancel()
		this.#retry = null
		if (this.#pending) {
			this.#pending.cancelled = true
			this.#pending = null
		}
		const entry = this.#current
		this.#current = null
		if (!entry) return
		entry.discarded = true
		this.#stop(entry)
		this.#kill(entry.proc, entry.sessionId)
	}

	#kill(proc: WarmProcess, sessionId: string): void {
		try {
			proc.kill()
		} catch {
			// already exited
		}
		try {
			this.#options.killSession(sessionId)
		} catch {
			// best-effort; the client kill still detached or exited
		}
	}

	#scheduleRetry(): void {
		if (this.#retry || this.#current || !this.#options.enabled()) return
		this.#retry = this.#options.scheduleRetry(() => {
			this.#retry = null
			this.ensure()
		})
	}

	#stop(entry: WarmEntry): void {
		entry.readyTimer?.cancel()
		entry.stopData()
		entry.stopExit()
	}
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
	return typeof (value as { then?: unknown } | null)?.then === 'function'
}

function appendBounded(buffer: string, data: string): string {
	const next = buffer + data
	return next.length > PRELUDE_MAX_CHARS ? next.slice(-PRELUDE_MAX_CHARS) : next
}

export default { TerminalWarmPool }
