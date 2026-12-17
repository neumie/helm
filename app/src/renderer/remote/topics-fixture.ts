// An in-memory Topics host for stories and browser tests (Storybook only, never production): the
// desktop column's fixture topics (topics/topics-fixtures.ts) as the Remote host would serve them.
// The daemon's own projection is src/topics/remote-projection.ts; this one only feeds the fixture.
import type {
	RemoteTopicDetail,
	RemoteTopicResponse,
	RemoteTopicSummary,
	RemoteTopicsResponse,
} from '../../../../src/remote/topics-protocol.js'
import type { TopicDecision, TopicDetail, TopicEvent } from '../../shared-helm'
import { snoozeDay, tileCounts } from '../topics/model.js'
import { WAITING_AGENT_MESSAGE, topicDetailFixtures } from '../topics/topics-fixtures.js'
import { RemoteTopicsError, type RemoteTransport } from './transport.js'

export interface TopicsFixtureOptions {
	hostEpoch?: string
	latencyMs?: number
	readOnly?: boolean
	unsupported?: boolean
	empty?: boolean
	/** The next answer is refused as stale (the question was answered elsewhere). */
	stale?: boolean
	/** The next answer applies but its response is lost. */
	unknown?: boolean
	/**
	 * Údržba's Human worktree with its agent waiting (as the desktop fixture): `message` its last message,
	 * `unread` none could be read. Without `okenaUrl` the page has no Open Okena link.
	 */
	agentWaits?: 'message' | 'unread'
	/** The host's `topics.okenaWebUrl`. */
	okenaUrl?: string
}

export interface TopicsFixtureAnswer {
	slug: string
	questionId: number
	text: string
	hostEpoch: string
}

const EPOCH = '00000000-0000-4000-8000-0000000000aa'
const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/
/** The daemon serves only credential-free http(s) references (remote-projection.ts); fixtures are plain. */
const WEB = /^https?:\/\/[^\s@]+$/

function summary(detail: TopicDetail): RemoteTopicSummary {
	const counts = tileCounts(detail)
	return {
		slug: detail.slug,
		title: detail.title,
		area: detail.area,
		status: detail.status,
		...(detail.status === 'paused' && detail.snoozedUntil ? { snoozedUntil: detail.snoozedUntil } : {}),
		turn: detail.turn.turn,
		turnText: detail.turn.text,
		next: detail.next,
		updatedAt: detail.updatedAt,
		questions: counts.questions,
		worktrees: counts.worktrees,
		working: detail.live.worktrees.filter(worktree => worktree.working).length,
		pullRequests: counts.prs,
		tasks: counts.tasks,
	}
}

function detailOf(detail: TopicDetail, okenaUrl?: string): RemoteTopicDetail {
	const head = summary(detail)
	return {
		slug: head.slug,
		title: head.title,
		area: head.area,
		status: head.status,
		...(head.snoozedUntil ? { snoozedUntil: head.snoozedUntil } : {}),
		turn: head.turn,
		turnText: head.turnText,
		next: head.next,
		updatedAt: head.updatedAt,
		state: detail.state,
		waitingOn: detail.waitingOn,
		counts: {
			questions: head.questions,
			worktrees: head.worktrees,
			working: head.working,
			pullRequests: head.pullRequests,
			tasks: head.tasks,
		},
		questions: detail.questions
			.filter(question => question.state === 'open')
			.map(question => ({
				id: question.id,
				text: question.text,
				for: question.for,
				source: question.source,
				askedBy: question.askedBy,
				askedAt: question.askedAt,
				links: (question.links ?? []).filter(link => WEB.test(link.url)),
			})),
		decisions: detail.decisions.map(decision => ({
			text: decision.text,
			...(decision.question ? { question: decision.question } : {}),
			...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
			by: decision.by,
			at: decision.at,
			source: decision.source,
		})),
		events: [...detail.events].reverse().map(event => ({
			id: event.id,
			at: event.at,
			kind: event.kind,
			text: event.text,
			...(event.context ? { context: event.context } : {}),
			source: event.source,
		})),
		worktrees: detail.live.worktrees.map(worktree => ({
			name: worktree.name,
			branch: worktree.branch,
			repo: worktree.repo,
			column: worktree.column,
			attention: worktree.columnTurn === 'jakub',
			working: worktree.working,
			...(worktree.message !== undefined ? { message: worktree.message } : {}),
		})),
		pullRequests: detail.live.pullRequests
			.filter(pr => PULL_REQUEST.test(pr.url))
			.map(pr => ({
				url: pr.url,
				repo: pr.repo,
				number: pr.number,
				title: pr.title,
				state: pr.state,
				draft: pr.draft,
			})),
		tasks: detail.live.tasks.map(task => ({ title: task.title, status: task.status })),
		unavailable: detail.live.unavailable,
		references: detail.links
			.filter(link => link.kind === 'url' && WEB.test(link.ref))
			.map(link => ({ url: link.ref, label: link.label })),
		...(okenaUrl && detail.live.worktrees.some(worktree => worktree.message !== undefined) ? { okenaUrl } : {}),
	}
}

/**
 * Gives `transport` the Topics members over an in-memory host. Returns the answers it received and
 * switches for the next answer.
 */
export function enableTopicsFixture(transport: RemoteTransport, options: TopicsFixtureOptions = {}) {
	const hostEpoch = options.hostEpoch ?? EPOCH
	const latency = options.latencyMs ?? 150
	let details = options.empty ? [] : topicDetailFixtures(Date.now())
	const waiting = options.agentWaits
		? details.find(item => item.slug === 'udrzba')?.live.worktrees.find(item => item.column === 'Human')
		: undefined
	if (waiting)
		waiting.message = options.agentWaits === 'message' ? { text: WAITING_AGENT_MESSAGE, clipped: false } : null
	const answers: TopicsFixtureAnswer[] = []
	const statusChanges: {
		slug: string
		status: string
		from: string
		hostEpoch: string
		until?: string | null
		dropOpen?: number[]
	}[] = []
	const writes: { slug: string; text: string; as: 'note' | 'decision'; hostEpoch: string }[] = []
	const next = { stale: options.stale === true, unknown: options.unknown === true }
	const timers = new Set<ReturnType<typeof setTimeout>>()

	if (options.unsupported) {
		for (const member of ['topics', 'topic', 'answerTopic', 'setTopicStatus', 'writeTopic'] as const)
			Reflect.deleteProperty(transport, member)
		return { answers, statusChanges, writes, next, dispose: () => {} }
	}

	const wait = (signal: AbortSignal) =>
		new Promise<void>((resolve, reject) => {
			if (latency <= 0) return resolve()
			const timer = setTimeout(() => {
				timers.delete(timer)
				resolve()
			}, latency)
			timers.add(timer)
			signal.addEventListener('abort', () => {
				clearTimeout(timer)
				reject(new DOMException('Aborted', 'AbortError'))
			})
		})
	const find = (slug: string) => {
		const detail = details.find(value => value.slug === slug)
		if (!detail) throw new RemoteTopicsError(404, 'not_found')
		return detail
	}
	const canAnswer = options.readOnly !== true

	transport.topics = async signal => {
		await wait(signal)
		const closed = details
			.filter(detail => detail.status === 'done')
			.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		const value: RemoteTopicsResponse = {
			generatedAt: new Date().toISOString(),
			topics: details.filter(detail => detail.status !== 'done').map(summary),
			omitted: 0,
			closed: closed.map(summary),
			closedCount: closed.length,
			observedAt: new Date().toISOString(),
			hostEpoch,
			canAnswer,
		}
		return value
	}
	transport.topic = async (slug, signal) => {
		await wait(signal)
		return { hostEpoch, canAnswer, topic: detailOf(find(slug), options.okenaUrl) } satisfies RemoteTopicResponse
	}
	transport.answerTopic = async (slug, questionId, request, signal) => {
		answers.push({ slug, questionId, text: request.text, hostEpoch: request.hostEpoch })
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		const detail = find(slug)
		const question = detail.questions.find(value => value.id === questionId)
		if (!question) throw new RemoteTopicsError(404, 'not_found')
		const at = new Date().toISOString()
		const answer = (state: 'answered') => {
			details = details.map(value =>
				value.slug !== slug
					? value
					: {
							...value,
							updatedAt: at,
							counts: { ...value.counts, questionsForJakub: Math.max(0, value.counts.questionsForJakub - 1) },
							questions: value.questions.map(item =>
								item.id === questionId
									? { ...item, state, answer: request.text, resolvedAt: at, resolvedBy: 'Jakub' }
									: item,
							),
							events: [
								...value.events,
								{
									id: Math.max(0, ...value.events.map(event => event.id)) + 1,
									topicId: value.id,
									kind: 'answer' as const,
									at,
									text: request.text,
									context: question.text,
									source: 'Jakub',
								},
							],
						},
			)
		}
		if (next.stale) {
			next.stale = false
			answer('answered')
			throw new RemoteTopicsError(409, 'stale')
		}
		if (question.state !== 'open' || question.for !== 'jakub') throw new RemoteTopicsError(409, 'stale')
		answer('answered')
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: detailOf(find(slug), options.okenaUrl) }
	}
	transport.setTopicStatus = async (slug, request, signal) => {
		statusChanges.push({
			slug,
			status: request.status,
			from: request.from,
			hostEpoch: request.hostEpoch,
			...(request.until === undefined ? {} : { until: request.until }),
			...(request.dropOpen === undefined ? {} : { dropOpen: request.dropOpen }),
		})
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		const detail = find(slug)
		if (detail.status !== request.from) throw new RemoteTopicsError(409, 'stale')
		// The daemon's close guard: every open question goes with the close, or nothing changes (409).
		const closing = request.status === 'done'
		if (
			closing &&
			detail.questions.some(question => question.state === 'open' && !request.dropOpen?.includes(question.id))
		)
			throw new RemoteTopicsError(409, 'stale')
		const at = new Date().toISOString()
		const snoozedUntil = request.status === 'paused' ? (request.until ?? null) : null
		const text =
			request.status === 'done'
				? 'Topic closed'
				: snoozedUntil
					? `Topic snoozed until ${snoozeDay(snoozedUntil)}`
					: request.status === 'paused'
						? 'Topic paused'
						: request.from === 'paused'
							? 'Topic resumed'
							: 'Topic reopened'
		details = details.map(value =>
			value.slug !== slug
				? value
				: {
						...value,
						status: request.status,
						updatedAt: at,
						snoozedUntil,
						questions: closing
							? value.questions.map(question =>
									question.state === 'open'
										? { ...question, state: 'dropped' as const, answer: 'topic closed', resolvedAt: at }
										: question,
								)
							: value.questions,
						turn:
							request.status === 'done'
								? { turn: 'idle' as const, text: 'Closed', manual: false }
								: request.status === 'paused'
									? {
											turn: 'idle' as const,
											text: snoozedUntil ? `Snoozed until ${snoozeDay(snoozedUntil)}` : 'Paused',
											manual: false,
										}
									: value.turn.text === 'Closed' || value.status === 'paused'
										? { turn: 'idle' as const, text: 'Quiet', manual: false }
										: value.turn,
						events: [
							...value.events,
							{
								id: Math.max(0, ...value.events.map(event => event.id)) + 1,
								topicId: value.id,
								kind: 'state' as const,
								at,
								text,
								context: '',
								source: 'Jakub',
							},
						],
					},
		)
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: detailOf(find(slug), options.okenaUrl) }
	}
	transport.writeTopic = async (slug, request, signal) => {
		writes.push({ slug, text: request.text, as: request.as, hostEpoch: request.hostEpoch })
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		find(slug)
		const at = new Date().toISOString()
		details = details.map(value => {
			if (value.slug !== slug) return value
			const event: TopicEvent = {
				id: Math.max(0, ...value.events.map(item => item.id)) + 1,
				topicId: value.id,
				kind: request.as,
				at,
				text: request.text,
				context: '',
				source: 'Jakub',
			}
			const decision: TopicDecision = {
				id: Math.max(0, ...value.decisions.map(item => item.id)) + 1,
				topicId: value.id,
				text: request.text,
				question: '',
				questionId: null,
				decidedBy: '',
				by: 'Jakub',
				at,
				source: '',
				createdAt: at,
			}
			return {
				...value,
				updatedAt: at,
				events: [...value.events, event],
				...(request.as === 'decision'
					? {
							decisions: [decision, ...value.decisions],
							counts: { ...value.counts, decisions: value.counts.decisions + 1 },
						}
					: {}),
			}
		})
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: detailOf(find(slug), options.okenaUrl) }
	}
	return {
		answers,
		statusChanges,
		writes,
		next,
		dispose: () => {
			for (const timer of timers) clearTimeout(timer)
			timers.clear()
		},
	}
}

export type TopicsFixture = ReturnType<typeof enableTopicsFixture>
