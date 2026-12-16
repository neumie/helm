// Topic questions bound to an agent's terminal close by themselves when Jakub answers the agent there
// (Jakub 2026-12-16: "jo chci aby se to zavíralo samo").
//
// A question for Jakub asked with `helm topic ask --terminal|--deliver` names the asking agent's Okena terminal.
// Jakub mostly answers by writing to that agent directly, so the question stayed open for good. Every
// CHECK_MS this service reads the Claude Code session running in each such terminal (terminal-prompt-reader.ts)
// and, for every open question, takes the first of Jakub's prompts written after it was asked
// (terminal-prompts.ts says which prompts are his): the question is answered as Jakub with that prompt
// (TopicStore.answerFromTerminal, never typed back: the agent already has it), which emits `topic.answer` and
// closes the question's Signals ask. Only a transcript read back to before the question counts (coversQuestion):
// that proves the session already existed when it was asked (a new agent in the same pane never answers an
// earlier agent's question) and that the prompt taken really is the first one after it.
//
// Never throws; a failed read leaves the questions open for the next check. Ticks never overlap.

import type { DB } from '../db/client.js'
import { SIGNAL_ASK_ANSWERED_REASON } from '../signals/store.js'
import { log } from '../util/logger.js'
import type { TopicQuestion } from './contract.js'
import { closeQuestionAsk } from './signals-bridge.js'
import type { TerminalQuestion } from './store.js'
import type { TerminalPromptReader, TerminalTranscript } from './terminal-prompt-reader.js'
import { answeringPrompts } from './terminal-prompts.js'

export const CHECK_MS = 15_000

export interface TopicTerminalAnswersOptions {
	/** Called with each answered question's topic slug (the vault mirror); must not throw or wait. */
	onAnswered?: (slug: string) => void
	intervalMs?: number
	now?: () => Date
}

/**
 * Pure: whether every one of Jakub's prompts since the question was asked has been read from this transcript.
 * It also proves the session already existed then (it has an entry no later than the question): a new agent
 * in the same pane, or a question older than the part of a long transcript read after a restart, is left open.
 */
export function coversQuestion(transcript: TerminalTranscript, askedAt: string): boolean {
	const asked = Date.parse(askedAt)
	return Number.isFinite(asked) && transcript.coveredFrom !== null && transcript.coveredFrom <= asked
}

export class TopicTerminalAnswers {
	private timer: NodeJS.Timeout | null = null
	private running: Promise<TopicQuestion[]> | null = null
	private started = false
	private stopped = false

	constructor(
		private readonly db: DB,
		private readonly reader: TerminalPromptReader,
		private readonly options: TopicTerminalAnswersOptions = {},
	) {}

	start(): void {
		if (this.started) return
		this.started = true
		this.stopped = false
		void this.tick()
		this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? CHECK_MS)
		this.timer.unref()
	}

	async stop(): Promise<void> {
		this.started = false
		this.stopped = true
		if (this.timer) clearInterval(this.timer)
		this.timer = null
		await this.running?.catch(() => {})
	}

	/** One check (tests await it); a check already running is returned instead of a second one. */
	tick(): Promise<TopicQuestion[]> {
		if (this.running) return this.running
		this.running = this.check()
			.catch(err => {
				log.warn('topics', `Terminal answer check failed: ${err instanceof Error ? err.message : String(err)}`)
				return [] as TopicQuestion[]
			})
			.finally(() => {
				this.running = null
			})
		return this.running
	}

	private async check(): Promise<TopicQuestion[]> {
		const open = this.db.topics.openTerminalQuestions()
		if (open.length === 0) return []
		const byTerminal = new Map<string, TerminalQuestion[]>()
		for (const question of open) {
			const list = byTerminal.get(question.terminal)
			if (list) list.push(question)
			else byTerminal.set(question.terminal, [question])
		}
		const answered: TopicQuestion[] = []
		for (const [terminal, questions] of byTerminal) {
			if (this.stopped) break
			const transcript = await this.reader.read(terminal).catch(() => null)
			if (!transcript || transcript.prompts.length === 0) continue
			const eligible = questions.filter(
				question =>
					coversQuestion(transcript, question.askedAt) &&
					(question.session === null || question.session.toLowerCase() === transcript.sessionId.toLowerCase()),
			)
			for (const { question, prompt } of answeringPrompts(eligible, transcript.prompts)) {
				if (this.stopped) break
				const now = this.options.now?.() ?? new Date()
				const done = this.db.topics.answerFromTerminal(question.id, terminal, prompt.text, new Date(prompt.at), now)
				if (!done) continue
				closeQuestionAsk(this.db, done, now, 'jakub', SIGNAL_ASK_ANSWERED_REASON)
				answered.push(done)
				const slug = this.db.topics.get(done.topicId)?.slug
				log.info('topics', `Question #${done.id}${slug ? ` (${slug})` : ''} answered in its agent's terminal`)
				if (slug) {
					try {
						this.options.onAnswered?.(slug)
					} catch {
						// The answer is committed; the mirror never fails it.
					}
				}
			}
		}
		return answered
	}
}
