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

import { oneLine } from '../agent-dock/text.js'
import { OKENA_NOT_CONFIGURED } from '../extensions/okena/client.js'
import type { TopicDeliveryJob, TopicDeliveryOutcome } from '../topics/store.js'
import { log } from '../util/logger.js'
import { LIVE_EVENT_JAKUB, authorKey } from './contract.js'
import type { LiveEventStore } from './store.js'

/** The part of OkenaClient this needs (tests pass a fake). */
export interface OkenaPromptClient {
	postClaudePrompt(terminalId: string, text: string, opts?: { timeoutMs?: number }): Promise<unknown>
	/** `GET /v1/claude/terminals/{id}` (404: not in this profile); checks which Claude session runs there. */
	getClaudeSession(terminalId: string, opts?: { timeoutMs?: number }): Promise<unknown>
}

/** The part of TopicStore this needs. */
export interface DeliveryStore {
	dueDeliveries(now: Date, limit?: number): TopicDeliveryJob[]
	nextDeliveryAt(): Date | null
	claimDelivery(questionId: number): boolean
	finishDelivery(questionId: number, outcome: TopicDeliveryOutcome, now: Date): void
	recoverDeliveries(now: Date): number
}

export interface TopicAnswerDeliveryOptions {
	store: DeliveryStore
	events: Pick<LiveEventStore, 'subscribe'>
	/** One client per Okena profile, the active one first (a terminal lives in one of them). */
	clients(): OkenaPromptClient[]
	now?: () => Date
	/** Waits before each retry; after the last one the delivery fails. */
	retryDelaysMs?: readonly number[]
}

/** About 33 minutes in all: long enough for an agent to finish a turn or Okena to start. */
export const DELIVERY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000] as const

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
): Promise<TopicDeliveryOutcome> {
	const text = deliveryPrompt(job)
	let busy: string | null = null
	let notRunning: string | null = null
	let refused: string | null = null
	let missing = 0
	for (const client of clients) {
		// The asking agent's own session only: never type it into another agent that took the pane over.
		if (job.session) {
			let current: unknown
			try {
				current = await client.getClaudeSession(job.terminal, { timeoutMs: POST_TIMEOUT_MS })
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
				return {
					state: 'failed',
					detail: 'Another Claude session runs in that terminal now (the asking agent is gone or was cleared)',
				}
		}
		try {
			const answer = await client.postClaudePrompt(job.terminal, text, { timeoutMs: POST_TIMEOUT_MS })
			return { state: deliveryWord(answer), detail: null }
		} catch (error) {
			const status = (error as { status?: unknown } | null)?.status
			if (status === 404) {
				missing += 1
				continue
			}
			if (status === 409) {
				busy = errorReason(error)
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
			return { state: 'unconfirmed', detail: `No answer from Okena: ${errorReason(error)}` }
		}
	}
	const retry = (detail: string): TopicDeliveryOutcome => {
		const wait = retryDelaysMs[job.attempts]
		return wait === undefined
			? { state: 'failed', detail }
			: { state: 'retry', detail, at: new Date(now.getTime() + wait) }
	}
	if (busy !== null) return retry(`The agent could not take it yet: ${busy}`)
	if (refused !== null) return retry(refused)
	if (notRunning !== null) return retry(notRunning)
	if (missing > 0) return { state: 'failed', detail: `Okena has no open terminal ${job.terminal} (closed?)` }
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
		if (recovered > 0)
			log.warn('topics', `${recovered} answer deliveries were in flight at restart (marked unconfirmed)`)
		this.unsubscribe = this.options.events.subscribe(() => this.kick())
		this.kick()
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
					outcome = await deliverOnce(job, this.options.clients(), this.now(), this.options.retryDelaysMs)
				} catch (error) {
					outcome = { state: 'unconfirmed', detail: errorReason(error) }
				}
				this.options.store.finishDelivery(job.questionId, outcome, this.now())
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
