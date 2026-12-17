// A question for Jakub lives in its Topic and is also filed as a Signals agent ask (key
// `topic:<slug>:q<id>`). The Signals lists hide those asks (`isTopicQuestionAsk`, Jakub 2026-12-09:
// he reads them in Topics), but the ask stays for the CLI and the answer path. Answering in either closes both:
// a reply to the ask answers the question and closes the ask; answering or dropping the question in
// Topics closes the ask. Closing the ask without a reply leaves the question open in its Topic.
// The ask carries the question's references (`helm topic ask --link`) as its links.
import { oneLine } from '../agent-dock/text.js'
import type { DB } from '../db/client.js'
import { SIGNAL_LIMITS, type SignalThread } from '../signals/contract.js'
import { log } from '../util/logger.js'
import type { Topic, TopicQuestion } from './contract.js'
import { questionIdLabel, topicIdLabel } from './topic-id.js'

/** The Signals ask key of a Topic question. */
export function topicQuestionAskKey(slug: string, questionId: number): string {
	return `topic:${slug}:q${questionId}`
}

/** Closed reason words used when Topics closed the ask (shown in Done today). */
export const TOPIC_ASK_ANSWERED_NOTE = 'answered in Topics'
export const TOPIC_ASK_DROPPED_NOTE = 'question dropped in Topics'

/**
 * File (or refresh) the Signals ask that carries a question for Jakub and remember it on the
 * question. Best effort: when Signals refuses (too many open asks) the question stays in its Topic
 * without an ask, and null is returned.
 */
export function fileQuestionAsk(db: DB, topic: Topic, question: TopicQuestion, now: Date): SignalThread | null {
	if (question.for !== 'jakub' || question.state !== 'open') return null
	const firstLine = question.text.split('\n', 1)[0] ?? question.text
	const title = oneLine(firstLine, SIGNAL_LIMITS.askTitle)
	const rest = question.text === firstLine && firstLine.length <= SIGNAL_LIMITS.askTitle ? '' : question.text
	const context = [
		`Topic: ${topicIdLabel(topic)} ${topic.title}`,
		`Question ${questionIdLabel(question)}`,
		question.source ? `From: ${question.source}` : '',
	]
		.filter(Boolean)
		.join(' · ')
	const body = [rest, context].filter(Boolean).join('\n\n')
	try {
		const { thread } = db.signals.upsertAsk(
			{
				key: topicQuestionAskKey(topic.slug, question.id),
				title,
				body: body.slice(0, SIGNAL_LIMITS.askBody),
				from: question.askedBy || 'agent',
				topic: topic.slug,
				// The question's references (Storybook stories, a spec): the same rule, the same cap.
				links: question.links.map(link => link.url).slice(0, SIGNAL_LIMITS.askLinks),
			},
			now,
		)
		db.topics.setQuestionSignal(question.id, thread.id)
		return thread
	} catch {
		return null
	}
}

/**
 * A question asked again with references: put the merged links on its existing ask and nothing else.
 * Title, body and state stay as they are (a renamed topic must not renew a done ask or move a seen one
 * back to new), so the store only refreshes the links in place.
 */
export function refreshQuestionAskLinks(db: DB, topic: Topic, question: TopicQuestion, now: Date): void {
	if (question.signalId === null) return
	const thread = db.signals.get(question.signalId)
	if (!thread || thread.threadKey !== `agent:${topicQuestionAskKey(topic.slug, question.id)}`) return
	try {
		db.signals.upsertAsk(
			{
				key: topicQuestionAskKey(topic.slug, question.id),
				title: thread.title,
				...(thread.body !== null ? { body: thread.body } : {}),
				from: question.askedBy || 'agent',
				topic: topic.slug,
				links: question.links.map(link => link.url).slice(0, SIGNAL_LIMITS.askLinks),
			},
			now,
		)
	} catch {
		// Best effort, like filing: the question keeps its references in Topics either way.
	}
}

/** After Jakub replied to a Signals ask: answer its Topic question (if any) and close the ask. */
export function answerQuestionFromSignal(db: DB, thread: SignalThread, now: Date): TopicQuestion | null {
	if (thread.source !== 'agent' || thread.reply === null) return null
	const question = db.topics.questionBySignal(thread.id)
	if (!question || question.state !== 'open') return null
	// Only the ask this bridge filed for that very question (its reserved `topic:` key) answers it.
	const topic = db.topics.get(question.topicId)
	if (!topic || thread.threadKey !== `agent:${topicQuestionAskKey(topic.slug, question.id)}`) return null
	const answered = db.topics.answer(question.id, thread.reply, 'Jakub', now)
	if (thread.state !== 'done') db.signals.done(thread.id, undefined, now, 'jakub')
	return answered
}

/**
 * After a Topic question was answered or dropped: close its Signals ask, if still open. `note` replaces the
 * default closed reason (an answer given in the asking agent's terminal closes it as answered there).
 */
export function closeQuestionAsk(
	db: DB,
	question: TopicQuestion,
	now: Date,
	by: 'jakub' | 'agent',
	note?: string,
): void {
	if (question.signalId === null) return
	const thread = db.signals.get(question.signalId)
	if (!thread || thread.state === 'done') return
	const reason = note ?? (question.state === 'dropped' ? TOPIC_ASK_DROPPED_NOTE : TOPIC_ASK_ANSWERED_NOTE)
	db.signals.done(thread.id, reason, now, by)
}

/**
 * After an answer to a question bound to the asking agent's terminal could not be typed in (`failed`) or may not
 * have been (`unconfirmed`): one Signals row says so (kind `answer`, from `helm`, key `delivery:<slug>:q<id>`),
 * shown in Needs you and on the topic, so Jakub can tell the agent himself. The question's own ask stays closed
 * (it is answered, and Topics owns it). Next to the `topic.delivery` live event and the question's delivery line
 * in `helm topic show`. Best effort: never throws.
 */
export function noteUndeliveredAnswer(
	db: DB,
	questionId: number,
	outcome: { state: 'failed' | 'unconfirmed'; detail: string | null },
	terminal: string,
	now: Date,
): SignalThread | null {
	try {
		const question = db.topics.question(questionId)
		if (!question) return null
		const topic = db.topics.get(question.topicId)
		if (!topic) return null
		// Closing a topic drops its open questions and tells their agents: a notice that did not land is not
		// something Jakub needs to pass on (he closed the topic), so it never becomes a Signals row.
		if (topic.status === 'done' && question.state === 'dropped') return null
		const failed = outcome.state === 'failed'
		const title = oneLine(
			`${failed ? 'Answer not delivered' : 'Answer may not have reached the agent'}: ${questionIdLabel(question)} ${oneLine(question.text, 120)}`,
			SIGNAL_LIMITS.askTitle,
		)
		const body = [
			failed
				? `Helm could not type the answer to ${question.askedBy || 'the asking agent'} into its terminal; tell it yourself.`
				: `Okena did not confirm the answer reached ${question.askedBy || 'the asking agent'}; check its terminal.`,
			outcome.detail ? `Why: ${outcome.detail}` : '',
			`Terminal: ${terminal}`,
			`Topic: ${topicIdLabel(topic)} ${topic.title}`,
			question.answer ? `Answer (${question.state}):\n${question.answer}` : `Question ${question.state}.`,
		]
			.filter(Boolean)
			.join('\n\n')
		const { thread } = db.signals.upsertAsk(
			{
				kind: 'answer',
				key: `delivery:${topic.slug}:q${question.id}`,
				title,
				body: body.slice(0, SIGNAL_LIMITS.answerBody),
				from: 'helm',
				topic: topic.slug,
			},
			now,
		)
		return thread
	} catch (error) {
		// The delivery outcome stays on the question and in the live event either way.
		log.warn(
			'topics',
			`No Signals row for the undelivered answer to Q${questionId}: ${(error as Error)?.message ?? error}`,
		)
		return null
	}
}
