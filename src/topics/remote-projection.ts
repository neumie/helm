// What Helm Remote (the phone) gets of Topics: the daemon's topics projected to the narrow wire in
// src/remote/topics-protocol.ts. Pure: no store, no clock of its own. docs/remote/topics-v1.md.
//
// Drops everything the phone does not show and must not hold: link refs other than GitHub pull
// requests and credential-free http(s) references (a question's `links` and the topic's `url` links;
// meetings, doc paths, branch globs and task ids are never served), task ids and URLs,
// Signals ids, hand-set turn flags and resolved questions. Every string is re-bounded to its schema
// bound (with an ellipsis) so the schemas always accept the result, and the serialized result stays
// under the host's byte caps: a topic that would not fit the list is left out and counted, a detail
// that would not fit loses its oldest history first, never a field cut mid-way.

import { boundText, oneLine } from '../agent-dock/text.js'
import {
	type RemoteTopicDetail,
	type RemoteTopicEvent,
	type RemoteTopicList,
	type RemoteTopicQuestion,
	type RemoteTopicReference,
	type RemoteTopicSummary,
	type RemoteTopicVisual,
	TOPICS_AGENT_MESSAGES_MAX,
	TOPICS_AGENT_MESSAGE_MAX,
	TOPICS_CLOSED_MAX,
	TOPICS_DECISIONS_MAX,
	TOPICS_DETAIL_BYTES,
	TOPICS_DROP_OPEN_MAX,
	TOPICS_EVENTS_MAX,
	TOPICS_IMAGE_BYTES,
	TOPICS_IMAGE_PIXELS,
	TOPICS_LIST_BYTES,
	TOPICS_LIST_MAX,
	TOPICS_LIVE_MAX,
	TOPICS_QUESTIONS_MAX,
	TOPICS_TEXT_MAX,
	TOPICS_URL_MAX,
	TOPICS_VISUALS_MAX,
	remoteTopicVisualUrl,
} from '../remote/topics-protocol.js'
import { signalAskLinkUrl } from '../signals/contract.js'
import {
	TOPIC_EVENT_KINDS,
	TOPIC_LIMITS,
	TOPIC_SLUG,
	type TopicDetail,
	type TopicLink,
	type TopicLive,
	type TopicQuestionLink,
	type TopicSummary,
	type TopicVisual,
	columnTurn,
} from './contract.js'

/** Room left in the list byte cap for the `{"data":…}` envelope and the counters. */
const LIST_ENVELOPE_BYTES = 2 * 1024
/** Room left in the detail byte cap for the `{"data":{"topic":…}}` envelope. */
const DETAIL_ENVELOPE_BYTES = 1024
const ISO_MAX = 40
const COUNT_MAX = 100_000
const UNAVAILABLE_MAX = 8
const UNAVAILABLE_TEXT = 40
/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
/** The only link a phone gets: a plain GitHub pull request URL. */
const PULL_REQUEST_URL = /^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/pull\/[1-9]\d{0,8}$/

const line = (value: string | null | undefined, max: number): string =>
	typeof value === 'string' ? oneLine(value.replace(BIDI, ''), max) : ''

/** Multi-line text (a question, a decision, the state): line breaks kept, bounded. */
const text = (value: string | null | undefined, max: number): string => {
	if (typeof value !== 'string') return ''
	return boundText(value.replace(BIDI, '').replace(/\r\n|[\r\u2028\u2029]/g, '\n'), max).trim()
}

const iso = (value: string | null | undefined, fallback: string): string =>
	typeof value === 'string' && value.length > 0 && value.length <= ISO_MAX ? value : fallback

const count = (value: number): number => (Number.isSafeInteger(value) && value > 0 ? Math.min(value, COUNT_MAX) : 0)

const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')

const time = (value: string): number => {
	const parsed = Date.parse(value)
	return Number.isFinite(parsed) ? parsed : 0
}

/** A pull request still to land: not merged, not closed (unknown counts as open). */
const openPullRequest = (state: TopicLive['pullRequests'][number]['state']): boolean =>
	state !== 'merged' && state !== 'closed'

/** The tile's counts, the same as the desktop's (`tileCounts`) plus agents working right now. */
export function remoteTopicCounts(
	topic: TopicSummary,
): Pick<RemoteTopicSummary, 'questions' | 'worktrees' | 'working' | 'pullRequests' | 'tasks'> {
	return {
		questions: count(topic.counts.questionsForJakub + topic.live.asks),
		worktrees: count(topic.live.worktrees.length),
		working: count(topic.live.worktrees.filter(worktree => worktree.working).length),
		pullRequests: count(topic.live.pullRequests.filter(pr => openPullRequest(pr.state)).length),
		tasks: count(topic.live.tasks.length),
	}
}

/** One topic's list row, or null when it has no servable slug. */
export function projectRemoteTopicSummary(topic: TopicSummary, generatedAt: string): RemoteTopicSummary | null {
	if (!TOPIC_SLUG.test(topic.slug)) return null
	return {
		slug: topic.slug,
		title: line(topic.title, TOPIC_LIMITS.title),
		area: line(topic.area, TOPIC_LIMITS.area),
		status: topic.status,
		...(topic.status === 'paused' && topic.snoozedUntil && topic.snoozedUntil.length <= ISO_MAX
			? { snoozedUntil: topic.snoozedUntil }
			: {}),
		turn: topic.turn.turn,
		turnText: line(topic.turn.text, TOPICS_TEXT_MAX),
		next: line(topic.next, TOPIC_LIMITS.next),
		updatedAt: iso(topic.updatedAt, generatedAt),
		...remoteTopicCounts(topic),
	}
}

/** Jakub's move first, then the newest update. */
function byTurnThenUpdate(a: TopicSummary, b: TopicSummary): number {
	const mine = (topic: TopicSummary) => (topic.turn.turn === 'jakub' ? 0 : 1)
	return mine(a) - mine(b) || time(b.updatedAt) - time(a.updatedAt) || b.id - a.id
}

export interface RemoteTopicListInput {
	/** Topics as the routes summarize them, done ones too (they go to `closed`). */
	topics: readonly TopicSummary[]
	observedAt: string | null
	now: Date
}

/** `GET /api/topics/remote`: not-done topics, Jakub's move first, capped and counted; then the closed ones. */
export function projectRemoteTopicList(input: RemoteTopicListInput): RemoteTopicList {
	const generatedAt = input.now.toISOString()
	const open = input.topics.filter(topic => topic.status !== 'done').sort(byTurnThenUpdate)
	let budget = TOPICS_LIST_BYTES - LIST_ENVELOPE_BYTES
	const topics: RemoteTopicSummary[] = []
	for (const topic of open) {
		if (topics.length === TOPICS_LIST_MAX) break
		const projected = projectRemoteTopicSummary(topic, generatedAt)
		if (projected === null) continue
		const size = bytes(projected) + 1
		if (size > budget) continue
		budget -= size
		topics.push(projected)
	}
	// Closed topics after the open ones, most recently closed first, in what the budget leaves.
	const done = input.topics
		.filter(topic => topic.status === 'done')
		.sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || b.id - a.id)
	const closed: RemoteTopicSummary[] = []
	for (const topic of done) {
		if (closed.length === TOPICS_CLOSED_MAX) break
		const projected = projectRemoteTopicSummary(topic, generatedAt)
		if (projected === null) continue
		const size = bytes(projected) + 1
		if (size > budget) continue
		budget -= size
		closed.push(projected)
	}
	const observedAt = input.observedAt
	return {
		generatedAt,
		topics,
		omitted: count(open.length - topics.length),
		closed,
		closedCount: count(done.length),
		observedAt:
			typeof observedAt === 'string' && observedAt.length > 0 && observedAt.length <= ISO_MAX ? observedAt : null,
	}
}

/** A web reference the phone may open, or null: the URL must pass the Signals ask rule unchanged. */
function reference(url: string, label: string): RemoteTopicReference | null {
	if (url.length > TOPICS_URL_MAX || signalAskLinkUrl(url) !== url) return null
	return { url, label: line(label, TOPIC_LIMITS.linkLabel) }
}

function questionReferences(links: readonly TopicQuestionLink[] | undefined): RemoteTopicReference[] {
	const out: RemoteTopicReference[] = []
	for (const link of links ?? []) {
		if (out.length === TOPIC_LIMITS.questionLinks) break
		const projected = reference(link.url, link.label)
		if (projected) out.push(projected)
	}
	return out
}

/** The topic's web references: its `url` links only (meeting share links and doc paths stay on the desktop). */
export function topicReferences(links: readonly TopicLink[]): RemoteTopicReference[] {
	const out: RemoteTopicReference[] = []
	for (const link of links) {
		if (out.length === TOPICS_LIVE_MAX) break
		if (link.kind !== 'url') continue
		const projected = reference(link.ref, link.label)
		if (projected) out.push(projected)
	}
	return out
}

function projectQuestions(detail: TopicDetail, generatedAt: string): RemoteTopicQuestion[] {
	const open = detail.questions.filter(question => question.state === 'open' && positive(question.id))
	// Over the cap, Jakub's own questions are kept first (they are the ones he can answer here).
	const kept = new Set(
		[...open.filter(question => question.for === 'jakub'), ...open.filter(question => question.for !== 'jakub')]
			.slice(0, TOPICS_QUESTIONS_MAX)
			.map(question => question.id),
	)
	return open
		.filter(question => kept.has(question.id))
		.sort((a, b) => time(a.askedAt) - time(b.askedAt) || a.id - b.id)
		.map(question => ({
			id: question.id,
			text: text(question.text, TOPIC_LIMITS.question),
			for: question.for,
			source: line(question.source, TOPIC_LIMITS.source),
			askedBy: line(question.askedBy, TOPIC_LIMITS.by),
			askedAt: iso(question.askedAt, generatedAt),
			links: questionReferences(question.links),
		}))
}

function projectEvents(detail: TopicDetail, generatedAt: string): RemoteTopicEvent[] {
	return [...detail.events]
		.filter(event => positive(event.id) && (TOPIC_EVENT_KINDS as readonly string[]).includes(event.kind))
		.sort((a, b) => time(b.at) - time(a.at) || b.id - a.id)
		.slice(0, TOPICS_EVENTS_MAX)
		.map(event => ({
			id: event.id,
			at: iso(event.at, generatedAt),
			kind: event.kind,
			text: text(event.text, TOPIC_LIMITS.eventText),
			...optionalText('context', text(event.context, TOPIC_LIMITS.questionContext)),
			source: line(event.source, TOPIC_LIMITS.source),
		}))
}

const SHA256 = /^[0-9a-f]{64}$/
const IMAGE_TYPES: readonly string[] = ['png', 'jpeg', 'webp']

/**
 * The topic's shown visuals for the phone (docs/plans/topics/visuals.md §7), newest first, at most
 * `TOPICS_VISUALS_MAX`: images with their size and hash (the phone fetches the bytes through the host, never a
 * path), pages with their URL only when it is a plain reference off this machine (a `localhost` page is the
 * phone itself there: it stays a dim "Live page on the Mac"). Hidden and replaced visuals stay on the Mac.
 */
export function projectRemoteTopicVisuals(visuals: readonly TopicVisual[] | undefined): RemoteTopicVisual[] {
	const out: RemoteTopicVisual[] = []
	const shown = [...(visuals ?? [])]
		.filter(visual => visual.hiddenAt === null && positive(visual.id))
		.sort((a, b) => time(b.createdAt) - time(a.createdAt) || b.id - a.id)
	for (const visual of shown) {
		if (out.length === TOPICS_VISUALS_MAX) break
		const head = {
			id: visual.id,
			label: line(visual.label, TOPIC_LIMITS.visualLabel),
			...(visual.questionId !== null && positive(visual.questionId) ? { question: visual.questionId } : {}),
		}
		if (visual.kind === 'image') {
			const image = visual.image
			if (
				!image ||
				!IMAGE_TYPES.includes(image.type) ||
				!SHA256.test(image.sha256) ||
				!positive(image.width) ||
				!positive(image.height) ||
				!positive(image.bytes) ||
				image.bytes > TOPICS_IMAGE_BYTES ||
				image.width * image.height > TOPICS_IMAGE_PIXELS
			)
				continue
			out.push({
				...head,
				kind: 'image',
				width: image.width,
				height: image.height,
				bytes: image.bytes,
				sha256: image.sha256,
			})
		} else if (visual.kind === 'page') {
			const url = typeof visual.url === 'string' && remoteTopicVisualUrl(visual.url) ? visual.url : null
			out.push({ ...head, kind: 'page', ...(url ? { url } : {}) })
		}
	}
	return out
}

/** `{ [key]: value }` only when there is a value: older hosts' strict schemas know no such key. */
function optionalText<K extends string>(key: K, value: string): Partial<Record<K, string>> {
	return value ? ({ [key]: value } as Record<K, string>) : {}
}

/** `GET /api/topics/remote/:slug`: one topic's page, within `TOPICS_DETAIL_BYTES`. Null for a bad slug. */
/**
 * The phone's Okena address: `topics.okenaWebUrl` when it is a credential-free http(s) URL (the same rule as
 * an ask's links), else none.
 */
export function remoteOkenaUrl(value: string | undefined): string | null {
	const url = value?.trim() ? signalAskLinkUrl(value.trim()) : null
	return url && url.length <= TOPICS_URL_MAX ? url : null
}

export function projectRemoteTopicDetail(
	detail: TopicDetail,
	now: Date,
	options: { okenaWebUrl?: string } = {},
): RemoteTopicDetail | null {
	const generatedAt = now.toISOString()
	const summary = projectRemoteTopicSummary(detail, generatedAt)
	if (summary === null) return null
	const { questions, worktrees, working, pullRequests, tasks, ...head } = summary
	// Messages carried so far (TOPICS_AGENT_MESSAGES_MAX): a page about many waiting agents stays bounded.
	let messages = 0
	const projected: RemoteTopicDetail = {
		...head,
		state: text(detail.state, TOPIC_LIMITS.state),
		waitingOn: line(detail.waitingOn, TOPIC_LIMITS.waitingOn),
		counts: { questions, worktrees, working, pullRequests, tasks },
		questions: projectQuestions(detail, generatedAt),
		decisions: [...detail.decisions]
			.sort((a, b) => time(b.at) - time(a.at) || b.id - a.id)
			.slice(0, TOPICS_DECISIONS_MAX)
			.map(decision => ({
				text: text(decision.text, TOPIC_LIMITS.decision),
				...optionalText('question', text(decision.question, TOPIC_LIMITS.questionContext)),
				...optionalText('decidedBy', line(decision.decidedBy, TOPIC_LIMITS.by)),
				by: line(decision.by, TOPIC_LIMITS.by),
				at: iso(decision.at, generatedAt),
				source: line(decision.source, TOPIC_LIMITS.source),
			})),
		events: projectEvents(detail, generatedAt),
		worktrees: detail.live.worktrees.slice(0, TOPICS_LIVE_MAX).map(worktree => {
			const attention = columnTurn(worktree.column) === 'jakub'
			const working = worktree.working === true
			const waits = attention && !working && worktree.message !== undefined
			let message: { text: string; clipped: boolean } | null = null
			if (waits && worktree.message && messages < TOPICS_AGENT_MESSAGES_MAX) {
				const said = text(worktree.message.text, TOPICS_AGENT_MESSAGE_MAX)
				if (said) {
					messages += 1
					message = { text: said, clipped: worktree.message.clipped === true }
				}
			}
			return {
				name: line(worktree.name, TOPICS_TEXT_MAX),
				branch: line(worktree.branch, 255),
				repo: line(worktree.repo, TOPICS_TEXT_MAX),
				column: line(worktree.column, 60) || null,
				attention,
				working,
				...(waits ? { message } : {}),
			}
		}),
		pullRequests: detail.live.pullRequests
			.filter(pr => typeof pr.url === 'string' && PULL_REQUEST_URL.test(pr.url) && positive(pr.number))
			.slice(0, TOPICS_LIVE_MAX)
			.map(pr => ({
				url: pr.url,
				repo: line(pr.repo, TOPICS_TEXT_MAX),
				number: pr.number,
				title: line(pr.title, TOPICS_TEXT_MAX),
				state: pr.state === 'open' || pr.state === 'merged' || pr.state === 'closed' ? pr.state : null,
				draft: pr.draft === true,
			})),
		tasks: detail.live.tasks.slice(0, TOPICS_LIVE_MAX).map(task => ({
			title: line(task.title, TOPICS_TEXT_MAX),
			status: line(task.status, 80),
		})),
		unavailable: detail.live.unavailable
			.map(source => line(source, UNAVAILABLE_TEXT))
			.filter(source => source !== '')
			.slice(0, UNAVAILABLE_MAX),
		references: topicReferences(detail.links),
	}
	const okenaUrl = remoteOkenaUrl(options.okenaWebUrl)
	if (okenaUrl && projected.worktrees.some(worktree => worktree.message !== undefined)) projected.okenaUrl = okenaUrl
	const visuals = projectRemoteTopicVisuals(detail.visuals)
	if (visuals.length > 0) projected.visuals = visuals
	// Over the byte cap: the topic's references go first (still sent, but the page no longer shows them since
	// Jakub 2026-12-17, design §9 ruling 132), then the oldest history, the oldest decisions, the oldest visuals,
	// the newest questions' references, then the newest questions (open questions are what the page is for).
	// Each array entry costs its own bytes plus at most one comma.
	// Every open question's id rides along when the page cannot carry them all (see below): reserve its bytes.
	const openIds = detail.questions
		.filter(question => question.state === 'open' && positive(question.id))
		.map(question => question.id)
		.slice(0, TOPICS_DROP_OPEN_MAX)
	const budget =
		TOPICS_DETAIL_BYTES - DETAIL_ENVELOPE_BYTES - (openIds.length > 0 ? bytes({ openQuestionIds: openIds }) : 0)
	let size = bytes(projected)
	const references = projected.references ?? []
	const questionLinks = [...projected.questions].reverse().map(question => question.links ?? [])
	const trimmed = [references, projected.events, projected.decisions, projected.visuals ?? [], ...questionLinks]
	for (const list of trimmed as unknown[][]) {
		while (size > budget && list.length > 0) size -= bytes(list.pop()) + 1
	}
	while (size > budget && projected.questions.length > 0) size -= bytes(projected.questions.pop()) + 1
	if (projected.visuals?.length === 0) Reflect.deleteProperty(projected, 'visuals')
	// Questions the page could not carry still close with the topic: closing drops exactly these.
	if (openIds.length > projected.questions.length) projected.openQuestionIds = openIds
	return projected
}
