// Answers Jakub gave on his phone (Helm Remote → daemon, `replyVia: 'remote'`) typed into the
// asking agent by Helm on the Mac (docs/remote/signals-v1.md, seam 3). Remote has no PTY or agent
// authority; this is the only path from a phone answer to a terminal, and it is the desktop's own:
// the same target rule (`askDeliveryTarget`), the same prompt (`replyPrompt`, so the ask resolver
// recognises it by its marker) and the same dock act/prompt paths with their CAS checks.
//
// Every tick (non-overlapping, ~5 s) reads the open agent asks and takes each phone answer that has
// no claim and no `replied` route newer than it:
//   1. its agent in the dock must take a prompt now; otherwise it stays pending for a later tick;
//   2. claim it (`POST /signals/:id/reply-claim`): the daemon gives a reply to one claimer once, so
//      a restart, a second Helm or an unconfirmed send never types it twice;
//   3. type it through the dock, one delivery at a time;
//   4. `sent` → `routed {how:'replied', replyAt}`. `replied` means typed into OR queued for the agent
//      (wire `replyState`): a working agent's answer is held by Okena or Helm's hub until its turn
//      ends (`delivery: 'queued'|'channel'`), exactly like the desktop `r` path records it. The
//      receipt names the reply it delivered, so the daemon refuses it (409, dropped here) once a
//      newer answer replaced that one, and never marks the newer answer delivered.
//      An outcome known to have typed nothing (`refused`: a CAS or precondition refusal before any
//      POST; `failed`: Okena answered with an error or the connection never opened, act.ts
//      `dockPostFailure`) → release the claim and retry later with a backoff; `unconfirmed` (it may
//      have landed) → stays claimed, never retried.
//   A claim POST that got no answer at all (timeout, dropped connection) may have been applied: it is
//   remembered as ambiguous, and later ticks re-read the thread and release a claim made during that
//   request (nothing was typed for it in this process), so the answer becomes pending again.
//
// Quit (`stop`, awaited from before-quit with a bound) drains the tick in flight, then tries once to
// hand back owed releases/receipts and ambiguous claims. Memory only: no answer text is logged or
// stored here (log lines name thread ids and reasons).

import { isHeldDelivery } from '../../src/agent-dock/dock-vocabulary'
import type {
	AgentDockActRequest,
	AgentDockActResult,
	AgentDockPromptRequest,
	AgentDockSnapshot,
} from './agent-dock/model'
import type { HelmResult, SignalThread, SignalsSnapshot } from './shared-helm'
import { askDeliveryTarget, askReplyRequest, replyPrompt } from './signals-delivery'

/** A phone user waits for this: a tick every 5 s. */
export const REMOTE_REPLY_TICK_MS = 5_000
/** Backoff after a delivery typed nothing (doubles per attempt): a refusal retries soon, a failure later. */
export const REMOTE_REPLY_REFUSED_BACKOFF_MS = 5_000
export const REMOTE_REPLY_FAILED_BACKOFF_MS = 30_000
export const REMOTE_REPLY_BACKOFF_MAX_MS = 10 * 60_000
/** Quit waits at most this long for the tick in flight and the owed hand-backs. */
export const REMOTE_REPLY_STOP_MS = 2_000
/**
 * An ambiguous claim is ours only when the daemon stamped it no earlier than this before our
 * request began (one clock: the daemon runs on this Mac) and no later than this after it failed (a
 * request the daemon handled after the client gave up).
 */
export const REMOTE_REPLY_CLAIM_SLACK_MS = 1_000
export const REMOTE_REPLY_CLAIM_LATE_MS = 30_000
const MEMORY_MAX = 256

/** The dock as main holds it (agent-dock-main.ts): never an IPC channel. */
export interface RemoteReplyDock {
	snapshot(): AgentDockSnapshot | null
	act(request: AgentDockActRequest): Promise<AgentDockActResult>
	prompt(request: AgentDockPromptRequest): Promise<AgentDockActResult>
}

export interface RemoteReplyTimers {
	setTimeout(callback: () => void, ms: number): unknown
	clearTimeout(handle: unknown): void
}

export interface SignalsRemoteRepliesOptions {
	/** Daemon `/api` requests with the local control token (signals-main.ts createSignalsDaemonRequest). */
	request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HelmResult<T>>
	dock: RemoteReplyDock
	now?: () => number
	timers?: RemoteReplyTimers
	intervalMs?: number
	log?: (message: string) => void
}

const realTimers: RemoteReplyTimers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const time = (iso: string | null | undefined): number => {
	const value = iso ? Date.parse(iso) : Number.NaN
	return Number.isFinite(value) ? value : Number.NaN
}

/** A phone answer waiting for Helm: an open agent ask, answered from Remote, unclaimed, not yet delivered. */
export function remoteReplyPending(thread: SignalThread): boolean {
	if (thread.source !== 'agent' || thread.kind !== 'ask' || thread.state === 'done') return false
	if (thread.replyVia !== 'remote' || thread.reply === null || !thread.replyAt) return false
	if (thread.replyClaimedAt !== null && thread.replyClaimedAt !== undefined) return false
	if (!thread.askTerminal) return false
	const replyAt = time(thread.replyAt)
	if (!Number.isFinite(replyAt)) return false
	if (thread.routedHow === 'replied' && time(thread.routedAt) >= replyAt) return false
	return true
}

/** Whether a dock outcome typed nothing (act.ts / okena-claude-source.ts: refusals before the POST, POST errors Okena answered). */
export function remoteReplyNotTyped(result: AgentDockActResult): 'refused' | 'failed' | null {
	const status = result.outcome.status
	return status === 'refused' || status === 'failed' ? status : null
}

/** Bounded insertion-ordered map: the oldest key goes first. */
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
	map.delete(key)
	map.set(key, value)
	while (map.size > MEMORY_MAX) map.delete(map.keys().next().value as K)
}

interface Claimed {
	id: number
	replyAt: string
}

interface Routed extends Claimed {
	agent: string
}

/** A claim POST that got no answer: the daemon may hold it, between `sentAt` and `settledAt`. */
interface AmbiguousClaim extends Claimed {
	sentAt: number
	settledAt: number
}

export class SignalsRemoteReplies {
	private readonly now: () => number
	private readonly timers: RemoteReplyTimers
	private readonly interval: number
	private running = false
	private timer: unknown = null
	private ticking: Promise<void> | null = null
	/** Set by `stop()` until the next `start()`: a second stop returns the same promise. */
	private stopping: Promise<void> | null = null
	private again = false
	/** Per `id|replyAt`: why it waits (logged once per change). */
	private readonly waiting = new Map<string, string>()
	/** Per `id|replyAt`: no attempt before `notBefore` after a delivery typed nothing. */
	private readonly backoff = new Map<string, { attempts: number; notBefore: number }>()
	/** Claims to give back (a release that did not reach the daemon yet). */
	private readonly releases = new Map<string, Claimed>()
	/** Delivered replies whose `routed` receipt did not reach the daemon yet. */
	private readonly receipts = new Map<string, Routed>()
	/** Claims whose POST got no answer: re-read and released when the daemon applied them. */
	private readonly ambiguous = new Map<string, AmbiguousClaim>()
	/** Per `id|replyAt`: the dock was asked to type it (whatever came back). Such a claim is never released blind. */
	private readonly attempted = new Map<string, true>()

	constructor(private readonly options: SignalsRemoteRepliesOptions) {
		this.now = options.now ?? (() => Date.now())
		this.timers = options.timers ?? realTimers
		this.interval = options.intervalMs ?? REMOTE_REPLY_TICK_MS
	}

	start(): void {
		if (this.running) return
		this.running = true
		this.stopping = null
		void this.tick()
	}

	/**
	 * Stops the loop (no new delivery starts). Resolves once the tick in flight settled and owed
	 * releases, receipts and ambiguous claims were tried once more, or after `boundMs`, whichever
	 * comes first: quit never waits longer than that.
	 */
	stop(boundMs: number = REMOTE_REPLY_STOP_MS): Promise<void> {
		if (this.stopping) return this.stopping
		this.running = false
		if (this.timer !== null) this.timers.clearTimeout(this.timer)
		this.timer = null
		let expired = false
		let handle: unknown = null
		const bound = new Promise<void>(resolve => {
			handle = this.timers.setTimeout(() => {
				expired = true
				resolve()
			}, boundMs)
		})
		const work = (async () => {
			if (this.ticking) await this.ticking
			if (!expired) await this.flushOwed(() => !expired)
		})().catch(error =>
			this.options.log?.(`remote replies on stop: ${error instanceof Error ? error.message : String(error)}`),
		)
		this.stopping = Promise.race([work, bound]).finally(() => {
			expired = true
			this.timers.clearTimeout(handle)
		})
		return this.stopping
	}

	/** Look now (a tick already running reruns once after it). */
	poke(): void {
		if (!this.running) return
		if (this.ticking) this.again = true
		else void this.tick()
	}

	/** One pass (tests; the loop calls it). Never overlaps: a call during a tick returns that tick. */
	tick(): Promise<void> {
		if (this.ticking) return this.ticking
		if (this.timer !== null) this.timers.clearTimeout(this.timer)
		this.timer = null
		this.ticking = this.pass()
			.catch(error => this.options.log?.(`remote replies: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				this.ticking = null
				if (!this.running) return
				if (this.again) {
					this.again = false
					void this.tick()
					return
				}
				this.timer = this.timers.setTimeout(() => {
					this.timer = null
					void this.tick()
				}, this.interval)
			})
		return this.ticking
	}

	private async pass(): Promise<void> {
		if (!this.running) return
		await this.flushOwed(() => this.running)
		if (!this.running) return
		const listed = await this.options.request<SignalsSnapshot>('GET', '/signals?source=agent&state=new,seen,snoozed')
		// Daemon down or refusing: nothing to do until it answers again.
		if (!this.running || 'error' in listed) return
		const pending = listed.data.threads
			.filter(remoteReplyPending)
			.sort((a, b) => time(a.replyAt) - time(b.replyAt) || a.id - b.id)
		const live = new Set(pending.map(thread => key(thread.id, thread.replyAt as string)))
		for (const owed of this.waiting.keys()) if (!live.has(owed)) this.waiting.delete(owed)
		for (const thread of pending) {
			if (!this.running) return
			await this.deliver(thread)
		}
	}

	/** Claims released and receipts recorded late (the daemon was down when they were due), then ambiguous claims. */
	private async flushOwed(live: () => boolean): Promise<void> {
		for (const [owed, claim] of [...this.releases]) {
			if (!live()) return
			if (await this.release(claim)) this.releases.delete(owed)
		}
		for (const [owed, receipt] of [...this.receipts]) {
			if (!live()) return
			if (await this.record(receipt)) this.receipts.delete(owed)
		}
		for (const [owed, claim] of [...this.ambiguous]) {
			if (!live()) return
			if (await this.settleAmbiguous(claim)) this.ambiguous.delete(owed)
		}
	}

	/**
	 * A claim POST got no answer. Re-read the thread: if the daemon holds a claim for that same reply,
	 * stamped while our request was out, and Helm typed nothing for it in this process, release it so
	 * the answer is pending again. True once nothing more is owed for it.
	 */
	private async settleAmbiguous(claim: AmbiguousClaim): Promise<boolean> {
		const owed = key(claim.id, claim.replyAt)
		// The dock was asked to type it: it may have landed, so the claim is never handed back blind.
		if (this.attempted.has(owed)) return true
		const read = await this.options.request<SignalThread>('GET', `/signals/${claim.id}`)
		if ('error' in read) return read.status === 404 || read.status === 400
		const thread = read.data
		// A newer answer (it cleared the claim), no claim (ours never landed: an ordinary pending
		// answer again) or delivered meanwhile: nothing to give back.
		if (thread.reply === null || thread.replyVia !== 'remote' || time(thread.replyAt) !== time(claim.replyAt))
			return true
		if (thread.replyClaimedAt === null || thread.replyClaimedAt === undefined) return true
		if (thread.routedHow === 'replied' && time(thread.routedAt) >= time(claim.replyAt)) return true
		const claimedAt = time(thread.replyClaimedAt)
		if (
			!Number.isFinite(claimedAt) ||
			claimedAt < claim.sentAt - REMOTE_REPLY_CLAIM_SLACK_MS ||
			claimedAt > claim.settledAt + REMOTE_REPLY_CLAIM_LATE_MS
		) {
			this.options.log?.(`phone answer to ask #${claim.id} is claimed outside our lost claim; left alone`)
			return true
		}
		if (!(await this.release(claim))) return false
		this.options.log?.(`released the claim on the phone answer to ask #${claim.id} whose answer was lost`)
		return true
	}

	private wait(thread: SignalThread, reason: string): void {
		const owed = key(thread.id, thread.replyAt as string)
		if (this.waiting.get(owed) === reason) return
		remember(this.waiting, owed, reason)
		this.options.log?.(`phone answer to ask #${thread.id} waits: ${reason}`)
	}

	private async deliver(thread: SignalThread): Promise<void> {
		const replyAt = thread.replyAt as string
		const owed = key(thread.id, replyAt)
		const backoff = this.backoff.get(owed)
		if (backoff && this.now() < backoff.notBefore) return
		const ready = this.target(thread)
		if ('waits' in ready) return this.wait(thread, ready.waits)

		const sentAt = this.now()
		const claimed = await this.options.request<SignalThread>('POST', `/signals/${thread.id}/reply-claim`, { replyAt })
		if ('error' in claimed) {
			if (claimed.status === undefined) {
				// No answer (timeout, dropped connection): the daemon may have applied it. Checked on later ticks.
				remember(this.ambiguous, owed, { id: thread.id, replyAt, sentAt, settledAt: this.now() })
				this.options.log?.(`claim of the phone answer to ask #${thread.id} got no answer: ${claimed.error}`)
				return
			}
			// 409: someone else claimed it, the answer changed or it was delivered; the next read shows which.
			if (claimed.status !== 409)
				this.options.log?.(`could not claim the phone answer to ask #${thread.id}: ${claimed.error}`)
			return
		}
		this.ambiguous.delete(owed)
		const claim: Claimed = { id: thread.id, replyAt }
		const fresh = claimed.data
		if (fresh.reply === null || time(fresh.replyAt) !== time(replyAt)) {
			// The daemon answered for another reply than the one claimed: never type it, hand it back.
			this.options.log?.(`claimed phone answer to ask #${thread.id} changed meanwhile; released`)
			return this.giveBack(claim)
		}
		// The dock may have moved during the claim: decide again, on the thread as claimed.
		const now = this.running ? this.target(fresh) : { waits: 'Helm is quitting' }
		if ('waits' in now) {
			this.wait(fresh, now.waits)
			return this.giveBack(claim)
		}
		const prompt = replyPrompt(fresh, fresh.reply)
		const built = askReplyRequest(now.target, prompt)
		if (!built) return this.giveBack(claim)
		let result: AgentDockActResult
		remember(this.attempted, owed, true)
		try {
			result =
				built.kind === 'act'
					? await this.options.dock.act(built.request)
					: await this.options.dock.prompt(built.request)
		} catch (error) {
			// The dock never throws; if it did, the answer may have landed: keep the claim.
			result = {
				ok: false,
				outcome: { status: 'unconfirmed', detail: error instanceof Error ? error.message : String(error) },
			}
		}
		const outcome = result.outcome
		if (outcome.status === 'sent') {
			this.backoff.delete(owed)
			this.waiting.delete(owed)
			const receipt: Routed = { ...claim, agent: now.target.name }
			// Held until the agent's turn ends still counts as replied (wire: typed into or queued for).
			const held = isHeldDelivery(outcome.delivery)
			this.options.log?.(
				`${held ? 'queued' : 'typed'} the phone answer to ask #${thread.id} ${held ? 'for' : 'into'} ${now.target.name}`,
			)
			if (!(await this.record(receipt))) remember(this.receipts, owed, receipt)
			return
		}
		const notTyped = remoteReplyNotTyped(result)
		if (notTyped) {
			const attempts = (this.backoff.get(owed)?.attempts ?? 0) + 1
			const base = notTyped === 'refused' ? REMOTE_REPLY_REFUSED_BACKOFF_MS : REMOTE_REPLY_FAILED_BACKOFF_MS
			const delay = Math.min(REMOTE_REPLY_BACKOFF_MAX_MS, base * 2 ** Math.min(attempts - 1, 16))
			remember(this.backoff, owed, { attempts, notBefore: this.now() + delay })
			this.wait(fresh, `${now.target.name} took nothing (${outcomeReason(result)})`)
			return this.giveBack(claim)
		}
		// Unconfirmed: it may have been typed. The claim stays, so it is never typed twice.
		this.backoff.delete(owed)
		this.waiting.delete(owed)
		this.options.log?.(`phone answer to ask #${thread.id}: delivery to ${now.target.name} not confirmed; kept claimed`)
	}

	/** Who takes the answer now, or why it waits. */
	private target(
		thread: SignalThread,
	): { target: NonNullable<ReturnType<typeof askDeliveryTarget>> } | { waits: string } {
		const snapshot = this.options.dock.snapshot()
		if (!snapshot) return { waits: 'the agent dock is off' }
		const target = askDeliveryTarget(thread, snapshot)
		if (!target) return { waits: 'its terminal is not in the agent dock' }
		if (!target.delivery)
			return {
				waits:
					target.blocked === 'item'
						? `${target.name} has something open in the dock`
						: `${target.name} is ${target.status}`,
			}
		return { target }
	}

	private async giveBack(claim: Claimed): Promise<void> {
		if (!(await this.release(claim))) remember(this.releases, key(claim.id, claim.replyAt), claim)
	}

	/** True once the daemon no longer holds this claim for Helm (released, or 409: nothing to release). */
	private async release(claim: Claimed): Promise<boolean> {
		const result = await this.options.request<SignalThread>('POST', `/signals/${claim.id}/reply-claim/release`, {
			replyAt: claim.replyAt,
		})
		if (!('error' in result) || result.status === 409 || result.status === 404 || result.status === 400) return true
		// Logged once; a release still owed is retried every tick.
		if (!this.releases.has(key(claim.id, claim.replyAt)))
			this.options.log?.(`could not release the phone answer to ask #${claim.id}: ${result.error}`)
		return false
	}

	/**
	 * True once the `replied` receipt is on the thread, or the thread no longer takes it: 409 means the
	 * reply it delivered was replaced by a newer one (that one is still to be delivered), so it is dropped.
	 */
	private async record(receipt: Routed): Promise<boolean> {
		const result = await this.options.request<SignalThread>('POST', `/signals/${receipt.id}/routed`, {
			agent: receipt.agent,
			how: 'replied',
			replyAt: receipt.replyAt,
		})
		if ('error' in result && result.status === 409)
			this.options.log?.(`reply receipt on ask #${receipt.id} dropped: a newer answer replaced the one delivered`)
		if (!('error' in result) || result.status === 404 || result.status === 400 || result.status === 409) return true
		if (!this.receipts.has(key(receipt.id, receipt.replyAt)))
			this.options.log?.(`could not record the reply receipt on ask #${receipt.id}: ${result.error}`)
		return false
	}
}

const key = (id: number, replyAt: string): string => `${id}|${replyAt}`

/** A refusal reason or failure, for the log (Okena/dock text, never answer text). */
function outcomeReason(result: AgentDockActResult): string {
	const outcome = result.outcome
	if (outcome.status === 'refused') return `refused: ${outcome.reason}`
	if (outcome.status === 'failed' || outcome.status === 'unconfirmed') return `${outcome.status}: ${outcome.detail}`
	return outcome.status
}
