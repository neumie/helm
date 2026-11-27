// Signals in Helm Remote: the one narrow wire between the daemon and the Remote host, and between
// the Remote host and the phone. See docs/remote/signals-v1.md.
//
// Pure zod + constants. The daemon builds `RemoteSignalList`/`RemoteSignalThread` from its store
// (`src/signals/remote-projection.ts`), the Remote host re-validates every byte it reads from the
// daemon with these schemas before caching or serving, and the browser validates them again.
// No field here carries a terminal id, thread key, Okena/agent-dock identity, mail `message:`
// link, path or credential: the phone sees only what it shows.

import { z } from 'zod'
import {
	SIGNAL_CLOSERS,
	SIGNAL_KINDS,
	SIGNAL_LIMITS,
	SIGNAL_OWNERS,
	SIGNAL_SOURCES,
	SIGNAL_STATES,
} from '../signals/contract.js'

/** Negotiated like every other optional Remote capability: no echoed header means no Signals view. */
export const SIGNALS_HEADER = 'X-Helm-Signals'

/** Daemon routes the Remote host may call, and nothing else (no generic 7474 proxy). */
export const DAEMON_SIGNALS_PATHS = {
	list: '/api/signals/remote',
	thread: (id: number) => `/api/signals/remote/${id}`,
	reply: (id: number) => `/api/signals/remote/${id}/reply`,
	done: (id: number) => `/api/signals/remote/${id}/done`,
	seen: (id: number) => `/api/signals/remote/${id}/seen`,
} as const

/** Browser routes on the Remote host. */
export const REMOTE_SIGNALS_PATHS = {
	list: '/v1/signals',
	thread: (id: number) => `/v1/signals/${id}`,
	reply: (id: number) => `/v1/signals/${id}/reply`,
	done: (id: number) => `/v1/signals/${id}/done`,
	seen: (id: number) => `/v1/signals/${id}/seen`,
} as const

/** Body caps. A reply is ≤2000 UTF-16 units, ≤6000 UTF-8 bytes plus JSON escaping. */
export const SIGNALS_REQUEST_BYTES = 16 * 1024
export const SIGNALS_LIST_BYTES = 224 * 1024
export const SIGNALS_THREAD_BYTES = 48 * 1024
/** Every paired device polls the same host: one daemon read serves them all for this long. */
export const SIGNALS_CACHE_MS = 3_000
export const SIGNALS_REQUEST_TIMEOUT_MS = 8_000
/** Not-done threads served (the daemon list holds up to 300); `omitted` counts the rest. */
export const SIGNALS_OPEN_MAX = 120
/** Done today rows served (heads only). */
export const SIGNALS_DONE_MAX = 30
/** A one-line preview of an agent thread's body for the list's third line. */
export const SIGNALS_PREVIEW_MAX = 200
/** Health detail is one plain line. */
export const SIGNALS_HEALTH_DETAIL_MAX = 160

const iso = z.string().min(1).max(40)
const line = (max: number) => z.string().max(max)

/**
 * Where Jakub's answer to an ask is:
 * - `none`: no answer yet.
 * - `saved`: on the thread; the agent reads it with `helm signal show` (no terminal, or answered
 *   from the desktop while the agent could not take it).
 * - `pending`: answered from Remote; Helm on the Mac types it into the asking agent's terminal.
 * - `sending`: Helm on the Mac took it and is typing it (claimed less than
 *   `SIGNALS_UNCONFIRMED_MS` ago).
 * - `unconfirmed`: Helm on the Mac took it longer ago than that and never confirmed it landed
 *   (a lost response, an unconfirmed send). Never retried on its own; Jakub may answer again,
 *   which replaces it.
 * - `replied`: typed into (or queued for) the asking agent's terminal.
 */
export const REMOTE_REPLY_STATES = ['none', 'saved', 'pending', 'sending', 'unconfirmed', 'replied'] as const
export type RemoteReplyState = (typeof REMOTE_REPLY_STATES)[number]
/** A claim older than this with no `replied` route is shown as `unconfirmed`. */
export const SIGNALS_UNCONFIRMED_MS = 60_000

export const remoteSignalThreadSchema = z
	.object({
		id: z.number().int().positive(),
		source: z.enum(SIGNAL_SOURCES),
		kind: z.enum(SIGNAL_KINDS),
		ref: line(SIGNAL_LIMITS.ref),
		title: line(SIGNAL_LIMITS.title),
		head: line(SIGNAL_LIMITS.head),
		actor: line(SIGNAL_LIMITS.actor).nullable(),
		state: z.enum(SIGNAL_STATES),
		owner: z.enum(SIGNAL_OWNERS),
		snoozedUntil: iso.nullable(),
		/** The compare-and-set token for every write: a renewed ask (new question) moves it. */
		lastActivityAt: iso,
		/** Done time for Done today. */
		updatedAt: iso,
		closedReason: line(120).nullable(),
		closedBy: z.enum(SIGNAL_CLOSERS).nullable(),
		managedBy: line(SIGNAL_LIMITS.agent).nullable(),
		note: line(SIGNAL_LIMITS.note).nullable(),
		/** Agent threads: first body line, control/bidi stripped. Null for GitHub/Mail/Slack. */
		preview: line(SIGNALS_PREVIEW_MAX).nullable(),
		/**
		 * Agent threads: the body, line breaks kept, plain untrusted text. In the list an ask carries
		 * its whole body (≤1000) so it can be answered from the list; an answer (≤4000) carries null
		 * there and its body only from the single-thread read.
		 */
		body: line(SIGNAL_LIMITS.answerBody).nullable(),
		/** Agent asks: http(s) links, each passing `signalAskLinkUrl`; [] otherwise. */
		links: z.array(line(SIGNAL_LIMITS.url)).max(SIGNAL_LIMITS.askLinks),
		/** Agent asks: quick answers; [] otherwise. */
		choices: z.array(line(SIGNAL_LIMITS.askChoice)).max(SIGNAL_LIMITS.askChoices),
		reply: line(SIGNAL_LIMITS.reply).nullable(),
		replyAt: iso.nullable(),
		replyState: z.enum(REMOTE_REPLY_STATES),
		/** Display name of the agent a replied answer was typed into. */
		replyAgent: line(SIGNAL_LIMITS.agent).nullable(),
		/**
		 * The thread's own page, only when it opens on a phone: https://github.com/… or
		 * https://<workspace>.slack.com/archives/…. Mail `message:` links are never served.
		 */
		url: line(SIGNAL_LIMITS.url).nullable(),
		/** An open agent ask (not an answer, not done). */
		canReply: z.boolean(),
	})
	.strict()
export type RemoteSignalThread = z.infer<typeof remoteSignalThreadSchema>

export const remoteSignalHealthSchema = z
	.object({
		source: z.enum(['github', 'mail', 'slack']),
		status: z.enum(['ok', 'disabled', 'unavailable', 'needs_permission', 'error']),
		detail: line(SIGNALS_HEALTH_DETAIL_MAX).nullable(),
		lastOkAt: iso.nullable(),
	})
	.strict()
export type RemoteSignalHealth = z.infer<typeof remoteSignalHealthSchema>

/** `GET /api/signals/remote` (daemon) `data`. */
export const remoteSignalListSchema = z
	.object({
		generatedAt: iso,
		/** Not-done threads (newest activity first) then up to SIGNALS_DONE_MAX done-today rows. */
		threads: z.array(remoteSignalThreadSchema).max(SIGNALS_OPEN_MAX + SIGNALS_DONE_MAX),
		sources: z.array(remoteSignalHealthSchema).max(3),
		/** Not-done threads left out by SIGNALS_OPEN_MAX; the phone says so, never silent. */
		omitted: z.number().int().min(0),
		filteredCount: z.number().int().min(0),
	})
	.strict()
export type RemoteSignalList = z.infer<typeof remoteSignalListSchema>

/** `GET /v1/signals` (Remote host → phone). */
export const remoteSignalsResponseSchema = remoteSignalListSchema
	.extend({
		hostEpoch: z.string().uuid(),
		/** This device may close and mark seen (grant operation `answer`). */
		canAnswer: z.boolean(),
		/**
		 * This device may also send an answer to an ask (grant operations `answer` AND `prompt`): the
		 * answer is typed into the asking agent's terminal, which is a prompt in effect.
		 */
		canReply: z.boolean(),
	})
	.strict()
export type RemoteSignalsResponse = z.infer<typeof remoteSignalsResponseSchema>

/** `GET /api/signals/remote/:id` (daemon) `data` and every write's result `data`. */
export const remoteSignalThreadResultSchema = z.object({ thread: remoteSignalThreadSchema }).strict()
export type RemoteSignalThreadResult = z.infer<typeof remoteSignalThreadResultSchema>

/** Remote host → phone for a single thread or a write. */
export const remoteSignalThreadResponseSchema = remoteSignalThreadResultSchema
	.extend({ hostEpoch: z.string().uuid() })
	.strict()
export type RemoteSignalThreadResponse = z.infer<typeof remoteSignalThreadResponseSchema>

/**
 * Daemon write bodies. `expectedActivityAt` is the `lastActivityAt` the phone showed: a thread
 * renewed since (an agent asking something new) answers 409, so an answer never lands on a
 * question Jakub did not read.
 */
export const daemonSignalReplySchema = z
	.object({ text: z.string().trim().min(1).max(SIGNAL_LIMITS.reply), expectedActivityAt: iso })
	.strict()
export const daemonSignalDoneSchema = z.object({ expectedActivityAt: iso }).strict()

/** Browser write bodies: the daemon body plus the host epoch the phone read. */
export const remoteSignalReplyRequestSchema = daemonSignalReplySchema.extend({ hostEpoch: z.string().uuid() }).strict()
export type RemoteSignalReplyRequest = z.infer<typeof remoteSignalReplyRequestSchema>
export const remoteSignalDoneRequestSchema = daemonSignalDoneSchema.extend({ hostEpoch: z.string().uuid() }).strict()
export type RemoteSignalDoneRequest = z.infer<typeof remoteSignalDoneRequestSchema>
export const remoteSignalSeenRequestSchema = z.object({ hostEpoch: z.string().uuid() }).strict()
export type RemoteSignalSeenRequest = z.infer<typeof remoteSignalSeenRequestSchema>

/**
 * Remote write outcome words the phone shows. `unknown` = the daemon may have applied it (timeout
 * after send); the phone never retries it on its own.
 */
export const REMOTE_SIGNAL_WRITE_ERRORS = ['stale', 'not_found', 'forbidden', 'unavailable', 'unknown'] as const
export type RemoteSignalWriteError = (typeof REMOTE_SIGNAL_WRITE_ERRORS)[number]
