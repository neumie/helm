// Typing an answer into the asking agent's terminal (docs/live-events.md). A Topic question asked
// with `helm topic ask --terminal` (or `--deliver`) names the asking agent's Okena terminal; when
// someone else (Jakub in Helm, on the phone or in Signals, or another agent) answers or drops it,
// TopicStore marks the question's delivery `pending` in the same write. This service wakes on the
// live event (no timer polls the table), takes each pending delivery once and sends it through
// Okena's prompt API (`POST /v1/claude/terminals/{id}/prompt`, the same path as the agent dock's
// Reply and `okena claude prompt`): Okena types it in, or holds it until the agent's turn ends.
// Never types anything else, never sends twice: a delivery that may have landed is `unconfirmed`.
//
// Outcomes: 2xx → `delivered` / `queued` (Okena's own word). 409 (no Claude session detected, a
// dialog open) → retried on a backoff, then `failed`. 404 in every profile → `failed` (the terminal
// is gone). Okena not running → retried, then `failed`. Any other transport error → `unconfirmed`.
//
// An agent that moved: agents get restarted in a new Okena terminal with `claude --resume <session>`, which
// keeps the Claude session id. A question asked with `--deliver` remembers that session, so before typing
// Helm looks it up (Okena's `GET /v1/claude/sessions/{id}`, as `okena claude find`, then Claude Code's own
// session registry, which also sees panes Okena's hooks never reached) and types into the terminal that runs
// it now; the outcome names that terminal and the store moves the question's binding there. A session found
// nowhere is retried (the agent may be resuming right now), then `failed` with the reason. Never typed into
// a terminal the registry shows running another session.

import { oneLine } from '../agent-dock/text.js'
import { OKENA_NOT_CONFIGURED } from '../extensions/okena/client.js'
import { RESTARTED_WHILE_SENDING, type TopicDeliveryJob, type TopicDeliveryOutcome } from '../topics/store.js'
import { log } from '../util/logger.js'
import { LIVE_EVENT_JAKUB, authorKey } from './contract.js'
import type { LiveEventStore } from './store.js'

/** The part of OkenaClient this needs (tests pass a fake). */
export interface OkenaPromptClient {
	postClaudePrompt(terminalId: string, text: string, opts?: { timeoutMs?: number }): Promise<unknown>
	/** `GET /v1/claude/terminals/{id}` (404: not in this profile); checks which Claude session runs there. */
	getClaudeSession(terminalId: string, opts?: { timeoutMs?: number }): Promise<unknown>
	/** `GET /v1/claude/sessions/{id}` (404: no pane in this profile runs it, as Okena's hooks see it). */
	findClaudeSession?(sessionId: string, opts?: { timeoutMs?: number }): Promise<unknown>
}

/**
 * Claude Code's own session registry (`createClaudeTerminalReader`): which Okena terminal runs a Claude session,
 * read from the processes themselves. Okena knows only sessions whose hooks reach it.
 */
export interface ClaudeSessionLocator {
	/** The Okena terminal running this Claude session now; null when none Helm can see. */
	terminalOf(sessionId: string): Promise<string | null>
	/** The Claude session running in this Okena terminal now; null when none or unknown. */
	sessionOf(terminalId: string): Promise<string | null>
}

/** The part of TopicStore this needs. */
export interface DeliveryStore {
	dueDeliveries(now: Date, limit?: number): TopicDeliveryJob[]
	nextDeliveryAt(): Date | null
	claimDelivery(questionId: number): boolean
	finishDelivery(questionId: number, outcome: TopicDeliveryOutcome, now: Date): void
	recoverDeliveries(now: Date): Pick<TopicDeliveryJob, 'questionId' | 'terminal'>[]
}

export interface TopicAnswerDeliveryOptions {
	store: DeliveryStore
	events: Pick<LiveEventStore, 'subscribe'>
	/** One client per Okena profile, the active one first (a terminal lives in one of them). */
	clients(): OkenaPromptClient[]
	/** Finds an asking agent that moved to another terminal (Claude Code's session registry). */
	sessions?: ClaudeSessionLocator
	/** After a final outcome other than typed/queued (`failed`, `unconfirmed`): the job and why. Must not throw. */
	onUndelivered?(job: Pick<TopicDeliveryJob, 'questionId' | 'terminal'>, outcome: TopicDeliveryOutcome): void
	now?: () => Date
	/** Waits before each retry; after the last one the delivery fails. */
	retryDelaysMs?: readonly number[]
}

/** About 33 minutes in all: long enough for an agent to finish a turn or Okena to start. */
export const DELIVERY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000] as const
/**
 * An agent busy in a pane Okena has no hooks for (restarted with `claude --resume`, never by `okena claude start`):
 * Okena cannot queue a prompt there (409 "Claude is busy and Okena's hooks are not attached"), but types it once
 * the agent is idle. So Helm asks again every minute, without using up a try, for up to 12 hours after the answer.
 * Typing into the busy pane itself (okena send + Enter) is never done: with no hooks nobody knows whether a
 * permission dialog is open, and Enter would answer it.
 */
export const DELIVERY_BUSY_RETRY_MS = 60_000
export const DELIVERY_BUSY_WAIT_MS = 12 * 60 * 60_000
/** Okena's 409 for a busy pane without hooks (okena-remote-server routes/claude.rs, `ClaudeRemoteError::Busy`). */
const OKENA_BUSY = /\bbusy\b.*hooks are not attached/i

const PROMPT_MAX = 6000
const POST_TIMEOUT_MS = 10_000

/** Errors that prove the request never reached Okena (nothing was sent). */
const NOT_SENT_CODES = new Set([
	OKENA_NOT_CONFIGURED,
	'ECONNREFUSED',
	'ENOENT',
	'ENOTDIR',
	'EACCES',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'EADDRNOTAVAIL',
])

function errorCode(error: unknown): string | undefined {
	const own = (error as { code?: unknown } | null)?.code
	if (typeof own === 'string') return own
	const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code
	return typeof cause === 'string' ? cause : undefined
}

function errorReason(error: unknown): string {
	const reason = (error as { reason?: unknown } | null)?.reason
	if (typeof reason === 'string' && reason.trim()) return oneLine(reason, 200)
	return oneLine(error instanceof Error ? error.message : String(error), 200)
}

/** Agent text inside the fence can never close it. */
function fenced(text: string): string {
	return text.replace(/<\/external/gi, '</ external')
}

/** What is typed into the asking agent's terminal. */
export function deliveryPrompt(job: TopicDeliveryJob): string {
	// Only Helm writes as Jakub (the routes refuse the name from anyone without the control token).
	const byJakub = authorKey(job.resolvedBy) === authorKey(LIVE_EVENT_JAKUB)
	const who = byJakub ? 'Jakub' : 'Someone other than Jakub'
	const what = job.state === 'dropped' ? 'dropped' : 'answered'
	const lines = [
		`${who} ${what} your question #${job.questionId} in Helm topic "${job.topicSlug}" (helm topic show ${job.topicSlug}).`,
		'<external>',
		`Topic: ${fenced(oneLine(job.topicTitle, 200))}`,
		`Your question: ${fenced(job.question)}`,
		...(byJakub ? [] : [`Written by: ${fenced(oneLine(job.resolvedBy, 80) || 'unknown')}`]),
		'</external>',
	]
	const body = job.answer ?? ''
	if (job.state === 'dropped')
		lines.push(body ? `Reason: ${byJakub ? body : `<external>${fenced(body)}</external>`}` : 'No reason given.')
	else if (byJakub) lines.push('Answer:', body)
	else lines.push('Answer:', '<external>', fenced(body), '</external>')
	const text = lines.join('\n')
	return text.length <= PROMPT_MAX
		? text
		: `${text.slice(0, PROMPT_MAX - 40)}\n… (cut; helm topic show ${job.topicSlug})`
}

const TERMINAL = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/

/** `af689e19`: a terminal id short enough to read in a sentence. */
function shortTerminal(id: string): string {
	return id.slice(0, 8)
}

/**
 * The Okena terminal running this Claude session now: Okena's own lookup in each profile first, then Claude
 * Code's session registry. Null when neither sees it. Never throws.
 */
export async function findSessionTerminal(
	sessionId: string,
	clients: OkenaPromptClient[],
	sessions?: ClaudeSessionLocator,
): Promise<string | null> {
	for (const client of clients) {
		if (!client.findClaudeSession) continue
		try {
			const found = await client.findClaudeSession(sessionId, { timeoutMs: POST_TIMEOUT_MS })
			const terminal = (found as { terminal_id?: unknown; session_id?: unknown } | null)?.terminal_id
			const session = (found as { session_id?: unknown } | null)?.session_id
			if (typeof terminal === 'string' && TERMINAL.test(terminal) && (session === undefined || session === sessionId)) {
				// Okena trusts its hooks' last word, which outlives a killed claude: when the process-attested
				// registry shows another session in that terminal now, the registry wins.
				const there = await sessions?.sessionOf(terminal.toLowerCase()).catch(() => null)
				if (typeof there === 'string' && there !== sessionId) break
				return terminal.toLowerCase()
			}
		} catch {
			// 404 (not in this profile), Okena down: the next profile, then the registry.
		}
	}
	const found = await sessions?.terminalOf(sessionId).catch(() => null)
	return typeof found === 'string' && TERMINAL.test(found) ? found.toLowerCase() : null
}

/** Okena's answer word for a 2xx prompt. */
function deliveryWord(answer: unknown): 'delivered' | 'queued' {
	const delivery = (answer as { delivery?: unknown } | null)?.delivery
	return delivery === 'queued' || delivery === 'channel' ? 'queued' : 'delivered'
}

/** One attempt across every profile → the outcome (or `retry` with when). */
export async function deliverOnce(
	job: TopicDeliveryJob,
	clients: OkenaPromptClient[],
	now: Date,
	retryDelaysMs: readonly number[] = DELIVERY_RETRY_DELAYS_MS,
	sessions?: ClaudeSessionLocator,
): Promise<TopicDeliveryOutcome> {
	const text = deliveryPrompt(job)
	// A retry that has run out of tries fails where the agent was last looked for (set once it is found).
	let where: string | null = null
	const retry = (detail: string): TopicDeliveryOutcome => {
		const wait = retryDelaysMs[job.attempts]
		if (wait !== undefined) return { state: 'retry', detail, at: new Date(now.getTime() + wait) }
		return where ? { state: 'failed', detail, terminal: where } : { state: 'failed', detail }
	}
	// Where the asking agent runs now: its session may have moved to another terminal (`claude --resume`).
	let terminal = job.terminal
	let found: string | null = null
	if (job.session) {
		found = await findSessionTerminal(job.session, clients, sessions)
		if (found !== null) terminal = found
		else {
			// Found nowhere: never type into the old terminal when the registry shows another session there.
			const there = await sessions?.sessionOf(job.terminal).catch(() => null)
			if (typeof there === 'string' && there !== job.session)
				return retry(
					`The asking agent's Claude session ${job.session} runs in no Okena terminal now (terminal ${shortTerminal(job.terminal)} runs another session)`,
				)
		}
	}
	const moved = terminal !== job.terminal
	if (moved) where = terminal
	const landed = (state: 'delivered' | 'queued' | 'unconfirmed', detail: string | null): TopicDeliveryOutcome => {
		if (!moved) return { state, detail }
		const where = `the asking agent moved to terminal ${shortTerminal(terminal)} (was ${shortTerminal(job.terminal)})`
		return { state, detail: detail ? `${detail}; ${where}` : `${where[0]?.toUpperCase()}${where.slice(1)}`, terminal }
	}
	const failed = (detail: string): TopicDeliveryOutcome =>
		moved ? { state: 'failed', detail, terminal } : { state: 'failed', detail }
	let busy: string | null = null
	let waitIdle = false
	let notRunning: string | null = null
	let refused: string | null = null
	let missing = 0
	for (const client of clients) {
		// The asking agent's own session only: never type it into another agent that took the pane over.
		if (job.session) {
			let current: unknown
			try {
				current = await client.getClaudeSession(terminal, { timeoutMs: POST_TIMEOUT_MS })
			} catch (error) {
				const status = (error as { status?: unknown } | null)?.status
				if (status === 404) {
					missing += 1
					continue
				}
				const code = errorCode(error)
				if (typeof status === 'number') refused = `Okena refused it (${status}): ${errorReason(error)}`
				else if (code !== undefined && NOT_SENT_CODES.has(code))
					notRunning = code === OKENA_NOT_CONFIGURED ? 'Okena is not running' : `Okena unreachable (${code})`
				else refused = `Okena did not answer: ${errorReason(error)}`
				continue
			}
			const session = (current as { session_id?: unknown } | null)?.session_id
			if (typeof session === 'string' && session !== job.session)
				return failed(
					moved
						? `Another Claude session runs in terminal ${shortTerminal(terminal)} now, where the asking agent was found`
						: 'Another Claude session runs in that terminal now (the asking agent is gone or was cleared)',
				)
		}
		try {
			const answer = await client.postClaudePrompt(terminal, text, { timeoutMs: POST_TIMEOUT_MS })
			return landed(deliveryWord(answer), null)
		} catch (error) {
			const status = (error as { status?: unknown } | null)?.status
			if (status === 404) {
				missing += 1
				continue
			}
			if (status === 409) {
				busy = errorReason(error)
				if (OKENA_BUSY.test(busy)) waitIdle = true
				continue
			}
			// Any other refusal typed nothing: try the other profiles, then retry (a stale token, Okena starting).
			if (typeof status === 'number') {
				refused = `Okena refused it (${status}): ${errorReason(error)}`
				continue
			}
			const code = errorCode(error)
			if (code !== undefined && NOT_SENT_CODES.has(code)) {
				notRunning = code === OKENA_NOT_CONFIGURED ? 'Okena is not running' : `Okena unreachable (${code})`
				continue
			}
			// It may have reached Okena: never send it again.
			return landed('unconfirmed', `No answer from Okena: ${errorReason(error)}`)
		}
	}
	if (busy !== null && waitIdle) {
		// Busy with no hooks: wait for it to finish (see DELIVERY_BUSY_WAIT_MS).
		const answered = Date.parse(job.resolvedAt)
		const waited = Number.isFinite(answered) ? now.getTime() - answered : 0
		if (waited < DELIVERY_BUSY_WAIT_MS)
			return {
				state: 'retry',
				detail: `Waiting for the agent to finish its work: ${busy}`,
				at: new Date(now.getTime() + DELIVERY_BUSY_RETRY_MS),
				waiting: true,
			}
		return failed(
			`The agent stayed busy for ${Math.round(DELIVERY_BUSY_WAIT_MS / 3_600_000)} hours and Okena cannot queue it (no hooks)`,
		)
	}
	if (busy !== null) return retry(`The agent could not take it yet: ${busy}`)
	if (refused !== null) return retry(refused)
	if (notRunning !== null) return retry(notRunning)
	if (missing > 0) {
		// Without a session there is nothing to look for elsewhere: the terminal was the only address.
		if (!job.session) return { state: 'failed', detail: `Okena has no open terminal ${job.terminal} (closed?)` }
		// The agent may be resuming in another terminal right now: look again on the next try.
		return retry(
			found === null
				? `Okena has no open terminal ${job.terminal} and the asking agent's Claude session ${job.session} runs in no other terminal`
				: `Okena has no open terminal ${terminal} (where the asking agent's session ${job.session} was found)`,
		)
	}
	return retry('Okena is not running')
}

/** The service: wakes on live events and at the next retry, sends what is due, one at a time. */
export class TopicAnswerDelivery {
	private unsubscribe: (() => void) | null = null
	private timer: NodeJS.Timeout | null = null
	private running: Promise<void> | null = null
	private again = false
	private stopped = true

	constructor(private readonly options: TopicAnswerDeliveryOptions) {}

	start(): void {
		if (!this.stopped) return
		this.stopped = false
		const now = this.now()
		const recovered = this.options.store.recoverDeliveries(now)
		if (recovered.length > 0)
			log.warn('topics', `${recovered.length} answer deliveries were in flight at restart (marked unconfirmed)`)
		for (const job of recovered) this.undelivered(job, { state: 'unconfirmed', detail: RESTARTED_WHILE_SENDING })
		this.unsubscribe = this.options.events.subscribe(() => this.kick())
		this.kick()
	}

	private undelivered(job: Pick<TopicDeliveryJob, 'questionId' | 'terminal'>, outcome: TopicDeliveryOutcome): void {
		try {
			this.options.onUndelivered?.(job, outcome)
		} catch (error) {
			log.warn('topics', `Could not mark question #${job.questionId} undelivered: ${errorReason(error)}`)
		}
	}

	async stop(): Promise<void> {
		this.stopped = true
		this.unsubscribe?.()
		this.unsubscribe = null
		if (this.timer) clearTimeout(this.timer)
		this.timer = null
		await this.running?.catch(() => {})
	}

	/** Send what is due now (tests await it). */
	kick(): Promise<void> {
		if (this.stopped) return Promise.resolve()
		if (this.running) {
			this.again = true
			return this.running
		}
		this.running = this.drain().finally(() => {
			this.running = null
			if (this.again && !this.stopped) {
				this.again = false
				void this.kick()
			} else this.arm()
		})
		return this.running
	}

	private now(): Date {
		return this.options.now?.() ?? new Date()
	}

	private async drain(): Promise<void> {
		for (;;) {
			this.again = false
			const due = this.options.store.dueDeliveries(this.now())
			if (due.length === 0) return
			for (const job of due) {
				if (this.stopped) return
				if (!this.options.store.claimDelivery(job.questionId)) continue
				let outcome: TopicDeliveryOutcome
				try {
					outcome = await deliverOnce(
						job,
						this.options.clients(),
						this.now(),
						this.options.retryDelaysMs,
						this.options.sessions,
					)
				} catch (error) {
					outcome = { state: 'unconfirmed', detail: errorReason(error) }
				}
				this.options.store.finishDelivery(job.questionId, outcome, this.now())
				if (outcome.state === 'failed' || outcome.state === 'unconfirmed') this.undelivered(job, outcome)
				log.info(
					'topics',
					`Answer to question #${job.questionId} (${job.topicSlug}) → ${outcome.state}${outcome.detail ? `: ${outcome.detail}` : ''}`,
				)
			}
		}
	}

	/** One timer for the next waiting retry. */
	private arm(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = null
		if (this.stopped) return
		const next = this.options.store.nextDeliveryAt()
		if (!next) return
		const wait = Math.max(1000, Math.min(next.getTime() - this.now().getTime(), 2 ** 31 - 1))
		this.timer = setTimeout(() => {
			this.timer = null
			void this.kick()
		}, wait)
		this.timer.unref?.()
	}
}
