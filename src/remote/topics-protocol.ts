// Topics in Helm Remote: the one narrow wire between the daemon and the Remote host, and between the
// Remote host and the phone. See docs/remote/topics-v1.md.
//
// Pure zod + constants. The daemon builds `RemoteTopicList`/`RemoteTopicDetail` from its store and
// the observer (`src/topics/remote-projection.ts`), the Remote host re-validates every byte it reads
// from the daemon with these schemas before caching or serving, and the browser validates them again.
// No field carries a link ref that is not a GitHub pull request or a credential-free http(s) reference
// (a question's `links`, the topic's `references`: never doc paths, branch globs or task ids), a
// Signals id, an Okena id or a path: the phone sees only what it shows. Every string is plain
// untrusted text.

import { z } from 'zod'
import { ImageHeaderError, readImageHeader } from '../document-review/image-header.js'
import { signalAskLinkUrl } from '../signals/contract.js'
import {
	AGENT_MESSAGE_LIMITS,
	TOPIC_EVENT_KINDS,
	TOPIC_LIMITS,
	TOPIC_QUESTION_FOR,
	TOPIC_SLUG,
	TOPIC_STATUSES,
	TOPIC_TURNS,
} from '../topics/contract.js'
import { isLoopbackHost } from '../topics/embed-policy.js'
import { TOPIC_WRITE_KINDS, TOPIC_WRITE_MAX, topicWriteRefusal } from '../topics/write-rules.js'

/** Negotiated like every other optional Remote capability: no echoed header means no Topics view. */
export const TOPICS_HEADER = 'X-Helm-Topics'

/** Daemon routes the Remote host may call, and nothing else (no generic 7474 proxy). */
export const DAEMON_TOPICS_PATHS = {
	list: '/api/topics/remote',
	topic: (slug: string) => `/api/topics/remote/${slug}`,
	answer: (slug: string, questionId: number) => `/api/topics/remote/${slug}/questions/${questionId}/answer`,
	status: (slug: string) => `/api/topics/remote/${slug}/status`,
	write: (slug: string) => `/api/topics/remote/${slug}/write`,
	visualImage: (slug: string, id: number) => `/api/topics/remote/${slug}/visuals/${id}/image`,
} as const

/** Browser routes on the Remote host. */
export const REMOTE_TOPICS_PATHS = {
	list: '/v1/topics',
	topic: (slug: string) => `/v1/topics/${slug}`,
	answer: (slug: string, questionId: number) => `/v1/topics/${slug}/questions/${questionId}/answer`,
	status: (slug: string) => `/v1/topics/${slug}/status`,
	write: (slug: string) => `/v1/topics/${slug}/write`,
	visualImage: (slug: string, id: number) => `/v1/topics/${slug}/visuals/${id}/image`,
} as const

/** Body caps. An answer is ≤2000 UTF-16 units, ≤6000 UTF-8 bytes plus JSON escaping. */
export const TOPICS_REQUEST_BYTES = 16 * 1024
export const TOPICS_LIST_BYTES = 128 * 1024
export const TOPICS_DETAIL_BYTES = 192 * 1024
/** Every paired device polls the same host: one daemon read serves them all for this long. */
export const TOPICS_CACHE_MS = 3_000
export const TOPICS_REQUEST_TIMEOUT_MS = 8_000
/** Topics served in the list (not done; the daemon allows 200 open); `omitted` counts the rest. */
export const TOPICS_LIST_MAX = 100
/** Closed topics the list carries (newest first); `closedCount` counts them all. */
export const TOPICS_CLOSED_MAX = 30
/** Detail bounds: the phone reads the newest of each. */
export const TOPICS_EVENTS_MAX = 150
export const TOPICS_DECISIONS_MAX = 60
export const TOPICS_QUESTIONS_MAX = 60
/** Question ids one close may drop (TOPIC_LIMITS.openQuestions: every open question a topic can have). */
export const TOPICS_DROP_OPEN_MAX = 100
export const TOPICS_LIVE_MAX = 30
export const TOPICS_TEXT_MAX = 300
/** An agent's last message on the page: `AGENT_MESSAGE_LIMITS.chars` plus a reopened code fence. */
export const TOPICS_AGENT_MESSAGE_MAX = AGENT_MESSAGE_LIMITS.chars + 300
/** At most this many waiting worktrees carry their agent's message (the rest say only that it waits). */
export const TOPICS_AGENT_MESSAGES_MAX = 6
/** A reference's URL on the wire (the stored cap is 2048: longer ones are left out, never cut). */
export const TOPICS_URL_MAX = 2048
/**
 * Visuals a page carries (shown ones only, newest first; docs/plans/topics/visuals.md §7). The rest are on the Mac.
 * Every image costs one host request per phone, so the page stays well inside the host's rate limit.
 */
export const TOPICS_VISUALS_MAX = 24
/** An image's bytes on the wire: the daemon's stored cap. */
export const TOPICS_IMAGE_BYTES = TOPIC_LIMITS.imageBytes
/** An image's pixels the phone decodes (iOS decode memory): the daemon's stored cap. */
export const TOPICS_IMAGE_PIXELS = TOPIC_LIMITS.imagePixels
/** One image read: longer than a page read, an image is up to 10 MB over the tailnet. */
export const TOPICS_IMAGE_TIMEOUT_MS = 20_000
/** Image bodies the host holds at once (each up to `TOPICS_IMAGE_BYTES`); the phone loads at most as many. */
export const TOPICS_IMAGE_CONCURRENCY = 3

const iso = z.string().min(1).max(40)
const line = (max: number) => z.string().max(max)
const slug = z.string().regex(TOPIC_SLUG)
const count = z.number().int().min(0).max(100_000)

export const remoteTopicSummarySchema = z
	.object({
		slug,
		title: line(TOPIC_LIMITS.title),
		area: line(TOPIC_LIMITS.area),
		status: z.enum(TOPIC_STATUSES),
		/** A snoozed topic comes back by itself at this time. Optional: older daemons send none. */
		snoozedUntil: iso.nullable().optional(),
		turn: z.enum(TOPIC_TURNS),
		/** Whose move in words ("You: 3 questions, 2 worktrees in Human"). */
		turnText: line(TOPICS_TEXT_MAX),
		next: line(TOPIC_LIMITS.next),
		updatedAt: iso,
		/** Open questions for Jakub plus open Signals asks filed for the topic. */
		questions: count,
		worktrees: count,
		/** Worktrees where an agent works right now. */
		working: count,
		/** Open (not merged, not closed) pull requests. */
		pullRequests: count,
		tasks: count,
	})
	.strict()
export type RemoteTopicSummary = z.infer<typeof remoteTopicSummarySchema>

/** `GET /api/topics/remote` (daemon) `data`. */
export const remoteTopicListSchema = z
	.object({
		generatedAt: iso,
		/** Not-done topics in the daemon's order (Jakub's move first, then newest update). */
		topics: z.array(remoteTopicSummarySchema).max(TOPICS_LIST_MAX),
		/** Topics left out by TOPICS_LIST_MAX; the phone says so, never silent. */
		omitted: count,
		/** When Helm last looked at worktrees, pull requests and tasks; null before the first look. */
		observedAt: iso.nullable(),
		/**
		 * Closed (done) topics, most recently closed first, at most TOPICS_CLOSED_MAX: the phone folds them
		 * under "N closed" at the end of the list. Optional: older daemons send none.
		 */
		closed: z.array(remoteTopicSummarySchema).max(TOPICS_CLOSED_MAX).optional(),
		/** Every closed topic, also those `closed` leaves out. */
		closedCount: count.optional(),
	})
	.strict()
export type RemoteTopicList = z.infer<typeof remoteTopicListSchema>

/**
 * A reference the phone may open in a new tab: a credential-free absolute http(s) URL that passes the
 * Signals ask rule exactly (checked again here and in the browser), and its one-line label.
 */
export const remoteTopicReferenceSchema = z
	.object({
		url: z
			.string()
			.max(TOPICS_URL_MAX)
			.refine(value => signalAskLinkUrl(value) === value, 'A credential-free http(s) URL'),
		label: line(TOPIC_LIMITS.linkLabel),
	})
	.strict()
export type RemoteTopicReference = z.infer<typeof remoteTopicReferenceSchema>

export const remoteTopicQuestionSchema = z
	.object({
		id: z.number().int().positive(),
		text: line(TOPIC_LIMITS.question),
		for: z.enum(TOPIC_QUESTION_FOR),
		source: line(TOPIC_LIMITS.source),
		askedBy: line(TOPIC_LIMITS.by),
		askedAt: iso,
		/** What to look at before answering (`helm topic ask --link`). Optional: older daemons send none. */
		links: z.array(remoteTopicReferenceSchema).max(TOPIC_LIMITS.questionLinks).optional(),
	})
	.strict()
export type RemoteTopicQuestion = z.infer<typeof remoteTopicQuestionSchema>

export const remoteTopicDecisionSchema = z
	.object({
		text: line(TOPIC_LIMITS.decision),
		/** What was being decided. Optional: sent only when said; older daemons send none. */
		question: line(TOPIC_LIMITS.questionContext).optional(),
		/** Who decided when not the writer (`by`). Optional, as `question`. */
		decidedBy: line(TOPIC_LIMITS.by).optional(),
		by: line(TOPIC_LIMITS.by),
		at: iso,
		source: line(TOPIC_LIMITS.source),
	})
	.strict()

export const remoteTopicEventSchema = z
	.object({
		id: z.number().int().positive(),
		at: iso,
		kind: z.enum(TOPIC_EVENT_KINDS),
		text: line(TOPIC_LIMITS.eventText),
		/** The question an answer or a decision replies to. Optional: sent only when there is one. */
		context: line(TOPIC_LIMITS.questionContext).optional(),
		source: line(TOPIC_LIMITS.source),
	})
	.strict()
export type RemoteTopicEvent = z.infer<typeof remoteTopicEventSchema>

export const remoteTopicWorktreeSchema = z
	.object({
		name: line(TOPICS_TEXT_MAX),
		branch: line(255),
		repo: line(TOPICS_TEXT_MAX),
		/** The Okena status board column ("Human", "Agent"), null when none. */
		column: line(60).nullable(),
		/** The column means it is Jakub's move. */
		attention: z.boolean(),
		working: z.boolean(),
		/**
		 * Its agent waits for Jakub (attention, nobody working): its last message as bounded Markdown, null
		 * when unreadable. Optional: sent only while it waits; older daemons send none.
		 */
		message: z
			.object({ text: line(TOPICS_AGENT_MESSAGE_MAX), clipped: z.boolean() })
			.strict()
			.nullable()
			.optional(),
	})
	.strict()

export const remoteTopicPullRequestSchema = z
	.object({
		/** Always https://github.com/<owner>/<repo>/pull/<n>. */
		url: line(300),
		repo: line(TOPICS_TEXT_MAX),
		number: z.number().int().positive(),
		title: line(TOPICS_TEXT_MAX),
		state: z.enum(['open', 'merged', 'closed']).nullable(),
		draft: z.boolean(),
	})
	.strict()

export const remoteTopicTaskSchema = z.object({ title: line(TOPICS_TEXT_MAX), status: line(80) }).strict()

const SHA256 = /^[0-9a-f]{64}$/
/** A page the phone may link: not on this machine (`localhost` on the phone is the phone) and a plain reference. */
export function remoteTopicVisualUrl(value: string): boolean {
	if (value.length > TOPICS_URL_MAX || signalAskLinkUrl(value) !== value) return false
	try {
		return !isLoopbackHost(new URL(value).hostname)
	} catch {
		return false
	}
}

/**
 * A visual on the phone (docs/plans/topics/visuals.md §7): an image the phone fetches through the host
 * (`width`/`height`/`bytes`/`sha256`, never a URL), or a live page, which the phone only links (`url`, only when its
 * host is not the Mac itself; a page on `localhost` is "on the Mac", no link). `question`: the question it was
 * attached to (open when attached; it may be answered or dropped since), sent only when there is one. Shown (not
 * hidden) visuals only.
 */
export const remoteTopicVisualSchema = z
	.object({
		id: z.number().int().positive(),
		kind: z.enum(['image', 'page']),
		label: line(TOPIC_LIMITS.visualLabel),
		question: z.number().int().positive().optional(),
		width: z.number().int().positive().max(TOPIC_LIMITS.imagePixels).optional(),
		height: z.number().int().positive().max(TOPIC_LIMITS.imagePixels).optional(),
		bytes: z.number().int().positive().max(TOPICS_IMAGE_BYTES).optional(),
		sha256: z.string().regex(SHA256).optional(),
		url: z.string().max(TOPICS_URL_MAX).refine(remoteTopicVisualUrl, 'A credential-free http(s) URL').optional(),
	})
	.strict()
	.superRefine((value, context) => {
		const image = [value.width, value.height, value.bytes, value.sha256]
		if (value.kind === 'image') {
			if (image.some(field => field === undefined) || value.url !== undefined)
				context.addIssue({ code: 'custom', message: 'An image has its size and hash, never a URL' })
			else if ((value.width ?? 0) * (value.height ?? 0) > TOPICS_IMAGE_PIXELS)
				context.addIssue({ code: 'custom', message: 'Over the phone pixel cap' })
		} else if (image.some(field => field !== undefined))
			context.addIssue({ code: 'custom', message: 'A page has no image fields' })
	})
export type RemoteTopicVisual = z.infer<typeof remoteTopicVisualSchema>

/** The image types a topic keeps, as served: the type the host and the phone sniffed from the bytes. */
export const REMOTE_TOPIC_IMAGE_MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const
export type RemoteTopicImageType = keyof typeof REMOTE_TOPIC_IMAGE_MIME

/**
 * What an image visual's bytes are, from the bytes alone (never a name or a declared type): PNG, JPEG or WebP with
 * a readable header within `TOPICS_IMAGE_PIXELS` and `TOPICS_IMAGE_BYTES`, else null. Pure (no node:, no DOM): the
 * Remote host checks every body before serving it and the phone again before it decodes.
 */
export function sniffRemoteTopicImage(
	bytes: Uint8Array,
): { type: RemoteTopicImageType; width: number; height: number } | null {
	if (bytes.length === 0 || bytes.length > TOPICS_IMAGE_BYTES) return null
	const at = (index: number) => bytes[index] ?? -1
	const ascii = (from: number, text: string) =>
		[...text].every((char, index) => at(from + index) === char.charCodeAt(0))
	let type: RemoteTopicImageType | null = null
	if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => at(index) === byte)) type = 'png'
	else if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) type = 'jpeg'
	else if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) type = 'webp'
	if (type === null) return null
	try {
		const header = readImageHeader(bytes, type)
		if (header.width * header.height > TOPICS_IMAGE_PIXELS) return null
		return { type, width: header.width, height: header.height }
	} catch (error) {
		if (error instanceof ImageHeaderError) return null
		throw error
	}
}

const remoteTopicCountsSchema = z
	.object({ questions: count, worktrees: count, working: count, pullRequests: count, tasks: count })
	.strict()

/** `GET /api/topics/remote/:slug` (daemon) `data`. */
export const remoteTopicDetailSchema = z
	.object({
		slug,
		title: line(TOPIC_LIMITS.title),
		area: line(TOPIC_LIMITS.area),
		status: z.enum(TOPIC_STATUSES),
		/** A snoozed topic comes back by itself at this time. Optional: older daemons send none. */
		snoozedUntil: iso.nullable().optional(),
		turn: z.enum(TOPIC_TURNS),
		turnText: line(TOPICS_TEXT_MAX),
		next: line(TOPIC_LIMITS.next),
		updatedAt: iso,
		state: line(TOPIC_LIMITS.state),
		waitingOn: line(TOPIC_LIMITS.waitingOn),
		/** The summary's counts, so the page and the tile agree. */
		counts: remoteTopicCountsSchema,
		/** Open questions only, oldest first. */
		questions: z.array(remoteTopicQuestionSchema).max(TOPICS_QUESTIONS_MAX),
		/**
		 * Every open question's id, sent only when `questions` leaves some out (over the count or byte cap):
		 * closing the topic drops exactly these, so a page that could not show them all can still close it.
		 * Optional (protocol 78): older daemons send none.
		 */
		openQuestionIds: z.array(z.number().int().positive()).max(TOPICS_DROP_OPEN_MAX).optional(),
		/** Newest first. */
		decisions: z.array(remoteTopicDecisionSchema).max(TOPICS_DECISIONS_MAX),
		/** Newest first. */
		events: z.array(remoteTopicEventSchema).max(TOPICS_EVENTS_MAX),
		worktrees: z.array(remoteTopicWorktreeSchema).max(TOPICS_LIVE_MAX),
		pullRequests: z.array(remoteTopicPullRequestSchema).max(TOPICS_LIVE_MAX),
		tasks: z.array(remoteTopicTaskSchema).max(TOPICS_LIVE_MAX),
		/** Sources Helm could not read this time ("Okena", "GitHub"). */
		unavailable: z.array(line(40)).max(8),
		/**
		 * The topic's web references (`helm topic link … url`): still sent, but the page no longer renders
		 * them since Jakub 2026-12-17 (design §9 ruling 132); the first thing dropped over the byte cap.
		 * Optional: older daemons send none.
		 */
		references: z.array(remoteTopicReferenceSchema).max(TOPICS_LIVE_MAX).optional(),
		/**
		 * Where the phone opens Okena (`topics.okenaWebUrl`, credential-free http(s)): linked when an agent
		 * waits. Optional: sent only when set and some agent waits; older daemons send none.
		 */
		okenaUrl: line(TOPICS_URL_MAX).optional(),
		/**
		 * Images and live pages agents attached (docs/plans/topics/visuals.md §7), newest first, shown ones only.
		 * Optional: sent only when there is one; older hosts' strict schemas reject the key, so deploy the daemon and
		 * the Remote host together.
		 */
		visuals: z.array(remoteTopicVisualSchema).max(TOPICS_VISUALS_MAX).optional(),
	})
	.strict()
export type RemoteTopicDetail = z.infer<typeof remoteTopicDetailSchema>

/** `GET /v1/topics` (Remote host → phone). */
export const remoteTopicsResponseSchema = remoteTopicListSchema
	.extend({
		hostEpoch: z.string().uuid(),
		/** This device may answer a question for Jakub (grant operation `answer`). */
		canAnswer: z.boolean(),
	})
	.strict()
export type RemoteTopicsResponse = z.infer<typeof remoteTopicsResponseSchema>

/** `GET /v1/topics/:slug` and the answer's result (Remote host → phone). */
export const remoteTopicResponseSchema = z
	.object({ hostEpoch: z.string().uuid(), canAnswer: z.boolean(), topic: remoteTopicDetailSchema })
	.strict()
export type RemoteTopicResponse = z.infer<typeof remoteTopicResponseSchema>

/** Daemon answer body: recorded as Jakub's (the phone is Jakub) and closes the question's Signals ask. */
export const daemonTopicAnswerSchema = z.object({ text: z.string().trim().min(1).max(TOPIC_LIMITS.answer) }).strict()
/** Daemon answer result `data`: the topic after the answer. */
export const remoteTopicAnswerResultSchema = z.object({ topic: remoteTopicDetailSchema }).strict()

/** Browser answer body: the daemon body plus the host epoch the phone read. */
export const remoteTopicAnswerRequestSchema = daemonTopicAnswerSchema.extend({ hostEpoch: z.string().uuid() }).strict()
export type RemoteTopicAnswerRequest = z.infer<typeof remoteTopicAnswerRequestSchema>

/**
 * Daemon status body: close, pause or reopen the topic as Jakub. `from` is the status the phone showed:
 * the daemon refuses (409, `stale`) when the topic is no longer in it, so a tap never undoes a change
 * made elsewhere meanwhile.
 */
export const daemonTopicStatusSchema = z
	.object({
		status: z.enum(TOPIC_STATUSES),
		from: z.enum(TOPIC_STATUSES),
		/** Snooze: with `status: paused`, the time the topic comes back by itself; null = a plain pause. */
		until: iso
			.refine(value => /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)))
			.nullable()
			.optional(),
		/**
		 * Close and drop these open questions (the ones the page showed): without it a topic with open questions
		 * is refused (409). Another open question still refuses, never dropped unseen.
		 */
		dropOpen: z
			.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))
			.min(1)
			.max(TOPICS_DROP_OPEN_MAX)
			.optional(),
	})
	.strict()
export type DaemonTopicStatus = z.infer<typeof daemonTopicStatusSchema>
/** Daemon status result `data`: the topic after the change. */
export const remoteTopicStatusResultSchema = z.object({ topic: remoteTopicDetailSchema }).strict()

/** Browser status body: the daemon body plus the host epoch the phone read. */
export const remoteTopicStatusRequestSchema = daemonTopicStatusSchema.extend({ hostEpoch: z.string().uuid() }).strict()
export type RemoteTopicStatusRequest = z.infer<typeof remoteTopicStatusRequestSchema>

/**
 * Daemon write body: what Jakub writes on the topic page himself (§9 ruling 143), recorded as his. `note` = a history
 * note (live event `topic.note`), `decision` = a decision (`topic.decision`). Text the store would cut with "…" (over
 * the characters or lines it keeps, src/topics/write-rules.ts) is refused (400), never cut.
 */
const topicWriteFields = {
	// The raw bound only caps the work: bidi marks and controls the store drops do not count against what it keeps.
	text: z
		.string()
		.trim()
		.min(1)
		.max(TOPIC_WRITE_MAX * 4),
	as: z.enum(TOPIC_WRITE_KINDS),
}
const withinLines = (value: { text: string; as: (typeof TOPIC_WRITE_KINDS)[number] }) =>
	topicWriteRefusal(value.text, value.as) === null
const tooManyLines = { message: 'Empty, or more than the store keeps whole', path: ['text'] }
export const daemonTopicWriteSchema = z.object(topicWriteFields).strict().refine(withinLines, tooManyLines)
export type DaemonTopicWrite = z.infer<typeof daemonTopicWriteSchema>
/** Daemon write result `data`: the topic after the entry. */
export const remoteTopicWriteResultSchema = z.object({ topic: remoteTopicDetailSchema }).strict()

/** Browser write body: the daemon body plus the host epoch the phone read. */
export const remoteTopicWriteRequestSchema = z
	.object({ ...topicWriteFields, hostEpoch: z.string().uuid() })
	.strict()
	.refine(withinLines, tooManyLines)
export type RemoteTopicWriteRequest = z.infer<typeof remoteTopicWriteRequestSchema>

/**
 * Remote write outcome words the phone shows. `stale` = the question is no longer open (answered or
 * dropped elsewhere); `unknown` = the daemon may have applied it (timeout after send); the phone
 * never retries it on its own.
 */
export const REMOTE_TOPIC_WRITE_ERRORS = ['stale', 'not_found', 'forbidden', 'unavailable', 'unknown'] as const
export type RemoteTopicWriteError = (typeof REMOTE_TOPIC_WRITE_ERRORS)[number]
