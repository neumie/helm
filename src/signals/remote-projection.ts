// What Helm Remote (the phone) gets of Signals: the daemon's threads projected to the narrow wire in
// src/remote/signals-protocol.ts. Pure: no store, no clock of its own. docs/remote/signals-v1.md.
//
// Drops everything the phone does not show and must not hold: thread keys, Okena terminal ids,
// full refs, repo/number/branch, the routed agent (except as `replyAgent` once a reply was typed
// in), Mail `message:` links and the sources' own health detail (fixed words per status instead).
// Every string is re-bounded to its schema bound (with an ellipsis),
// so `remoteSignalListSchema.parse` always accepts the result, and the serialized list stays under
// the host's byte cap: a row that would not fit is left out and counted, never cut mid-field.

import { boundText, excerptLine, oneLine } from '../agent-dock/text.js'
import {
	type RemoteReplyState,
	type RemoteSignalHealth,
	type RemoteSignalList,
	type RemoteSignalThread,
	SIGNALS_DONE_MAX,
	SIGNALS_HEALTH_DETAIL_MAX,
	SIGNALS_LIST_BYTES,
	SIGNALS_OPEN_MAX,
	SIGNALS_PREVIEW_MAX,
	SIGNALS_THREAD_BYTES,
	SIGNALS_UNCONFIRMED_MS,
} from '../remote/signals-protocol.js'
import {
	SIGNAL_LIMITS,
	SIGNAL_POLL_SOURCES,
	type SignalPollSource,
	type SignalSourceHealth,
	type SignalThread,
	isTopicQuestionAsk,
	signalAskLinkUrl,
} from './contract.js'
import { SIGNAL_MUTED_REASON } from './store.js'

/** Done today: done at most this long ago (`updatedAt`), as the desktop's Done today. */
export const REMOTE_DONE_WINDOW_MS = 24 * 60 * 60 * 1000
/** Room left in the list byte cap for the `{"data":…}` envelope, sources and counters. */
const LIST_ENVELOPE_BYTES = 8 * 1024
/** Room left in the single-thread byte cap for the `{"data":{"thread":…}}` envelope. */
const THREAD_ENVELOPE_BYTES = 1024
/**
 * An ask's body in the list (the page shows it until the single read brings the whole body): the
 * opening, so fifty long asks never crowd other threads out of the list's byte cap.
 */
export const REMOTE_LIST_ASK_BODY = 1000
const ISO_MAX = 40
/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[‎‏‪-‮⁦-⁩]/g
const SLACK_HOST = /^[a-z0-9][a-z0-9-]*\.slack\.com$/

const line = (value: string | null | undefined, max: number): string =>
	typeof value === 'string' ? oneLine(value.replace(BIDI, ''), max) : ''

const lineOrNull = (value: string | null | undefined, max: number): string | null => {
	const text = line(value, max)
	return text === '' ? null : text
}

/** Multi-line text (an ask's body, Jakub's reply): line breaks kept, bounded, null when empty. */
const text = (value: string | null | undefined, max: number): string | null => {
	if (typeof value !== 'string') return null
	const bounded = boundText(value.replace(BIDI, '').replace(/\r\n|[\r\u2028\u2029]/g, '\n'), max).trim()
	return bounded === '' ? null : bounded
}

const isoOrNull = (value: string | null | undefined): string | null =>
	typeof value === 'string' && value.length > 0 && value.length <= ISO_MAX ? value : null

const iso = (value: string | null | undefined, fallback: string): string => isoOrNull(value) ?? fallback

const time = (value: string | null | undefined): number => {
	const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
	return Number.isFinite(parsed) ? parsed : 0
}

const byActivity = (a: SignalThread, b: SignalThread): number =>
	time(b.lastActivityAt) - time(a.lastActivityAt) || b.id - a.id

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')

/**
 * An agent body without a first line that only repeats its title (agents often open the body with the
 * title as a bold Markdown line: `**Servisy?**` under the title `Servisy?` or `**Servisy?**`), so a
 * row's preview shows what the body adds. Emphasis and heading marks are ignored in the comparison.
 */
function bodyAfterTitle(body: string, title: string): string {
	const words = (text: string) =>
		text
			.replace(/[*_`~#>]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
	const lines = body.split(/\r\n|[\n\r\u2028\u2029]/)
	const first = lines.findIndex(line => line.trim() !== '')
	const line = first >= 0 ? (lines[first] ?? '') : ''
	return line !== '' && words(line.slice(0, 1000)) === words(title) ? lines.slice(first + 1).join('\n') : body
}

/** A done thread listed under Done today: done within 24 hours and not closed by muting its sender. */

export function remoteDoneToday(thread: SignalThread, now: Date): boolean {
	return (
		thread.state === 'done' &&
		now.getTime() - time(thread.updatedAt) <= REMOTE_DONE_WINDOW_MS &&
		thread.closedReason !== SIGNAL_MUTED_REASON
	)
}

/** The reply was typed into the asking agent at or after it was written. */
function replyTypedIn(thread: SignalThread): boolean {
	if (thread.reply === null || thread.routedHow !== 'replied') return false
	const routed = time(thread.routedAt)
	const written = time(thread.replyAt)
	return routed > 0 && written > 0 && routed >= written
}

/**
 * Where Jakub's answer to an ask is (see `REMOTE_REPLY_STATES`), at `now`: a claim younger than
 * `SIGNALS_UNCONFIRMED_MS` is `sending`, an older one never confirmed is `unconfirmed`.
 */
export function remoteReplyState(thread: SignalThread, now: Date): RemoteReplyState {
	if (thread.source !== 'agent' || thread.kind !== 'ask' || thread.reply === null || thread.replyAt === null)
		return 'none'
	if (replyTypedIn(thread)) return 'replied'
	if (thread.replyVia !== 'remote' || thread.askTerminal === null) return 'saved'
	// Claimed: Helm on the Mac is typing it, or could not confirm it landed. Never taken again; an
	// unreadable claim time counts as old.
	const claimedAt = thread.replyClaimedAt ?? null
	if (claimedAt !== null) {
		const age = now.getTime() - Date.parse(claimedAt)
		return Number.isFinite(age) && age < SIGNALS_UNCONFIRMED_MS ? 'sending' : 'unconfirmed'
	}
	// Unclaimed and closed: nothing types it any more; the agent can still read it.
	return thread.state === 'done' ? 'saved' : 'pending'
}

/** The thread's own page, only when a phone can open it: GitHub or a Slack archive link. */
export function remotePhoneUrl(value: string | null | undefined): string | null {
	const link = signalAskLinkUrl(value)
	if (link === null) return null
	let url: URL
	try {
		url = new URL(link)
	} catch {
		return null
	}
	if (url.protocol !== 'https:' || url.port !== '') return null
	const host = url.hostname.toLowerCase()
	if (host === 'github.com') return url.pathname.length > 1 ? link : null
	if (SLACK_HOST.test(host)) return url.pathname.startsWith('/archives/') ? link : null
	return null
}

export interface RemoteThreadOptions {
	/** The single-thread read: an answer's body too (the list leaves it out). */
	full?: boolean
	/** A Done today row in the list: heads only, no body. */
	head?: boolean
}

/** One thread as the phone gets it. */
export function projectRemoteSignalThread(
	thread: SignalThread,
	generatedAt: string,
	options: RemoteThreadOptions = {},
): RemoteSignalThread {
	const agent = thread.source === 'agent'
	const ask = agent && thread.kind === 'ask'
	const replyState = remoteReplyState(thread, new Date(generatedAt))
	const withBody = agent && !options.head && (options.full || ask)
	const body = withBody
		? text(thread.body, ask && !options.full ? REMOTE_LIST_ASK_BODY : SIGNAL_LIMITS.answerBody)
		: null
	const preview =
		agent && typeof thread.body === 'string'
			? excerptLine(bodyAfterTitle(thread.body, thread.title), SIGNALS_PREVIEW_MAX)
			: ''
	const links = agent
		? thread.links.filter(link => signalAskLinkUrl(link) !== null).slice(0, SIGNAL_LIMITS.askLinks)
		: []
	const choices: string[] = []
	if (ask) {
		for (const choice of thread.choices ?? []) {
			const value = line(choice, SIGNAL_LIMITS.askChoice)
			if (value !== '' && !choices.includes(value)) choices.push(value)
			if (choices.length === SIGNAL_LIMITS.askChoices) break
		}
	}
	return {
		id: thread.id,
		source: thread.source,
		kind: thread.kind,
		ref: line(thread.ref, SIGNAL_LIMITS.ref),
		title: line(thread.title, SIGNAL_LIMITS.title),
		head: line(thread.head, SIGNAL_LIMITS.head),
		actor: lineOrNull(thread.actor, SIGNAL_LIMITS.actor),
		state: thread.state,
		owner: thread.owner,
		snoozedUntil: isoOrNull(thread.snoozedUntil),
		lastActivityAt: iso(thread.lastActivityAt, generatedAt),
		updatedAt: iso(thread.updatedAt, generatedAt),
		closedReason: lineOrNull(thread.closedReason, 120),
		closedBy: thread.closedBy ?? null,
		managedBy: lineOrNull(thread.managedBy, SIGNAL_LIMITS.agent),
		note: lineOrNull(thread.note, SIGNAL_LIMITS.note),
		preview: preview === '' ? null : preview,
		body,
		links,
		choices,
		reply: ask ? text(thread.reply, SIGNAL_LIMITS.reply) : null,
		replyAt: ask ? isoOrNull(thread.replyAt) : null,
		replyState,
		replyAgent: replyState === 'replied' ? lineOrNull(thread.routedAgent, SIGNAL_LIMITS.agent) : null,
		url: remotePhoneUrl(thread.url),
		canReply: ask && thread.state !== 'done',
	}
}

/**
 * A single-thread read within `SIGNALS_THREAD_BYTES`: links are dropped from the end while it does
 * not fit (every other field is bounded well below the cap).
 */
export function projectRemoteSignalThreadResult(thread: SignalThread, generatedAt: string): RemoteSignalThread {
	const projected = projectRemoteSignalThread(thread, generatedAt, { full: true })
	const budget = SIGNALS_THREAD_BYTES - THREAD_ENVELOPE_BYTES
	while (projected.links.length > 0 && bytes(projected) > budget) projected.links.pop()
	return projected
}

const SOURCE_NAME: Record<SignalPollSource, string> = { github: 'GitHub', mail: 'Mail', slack: 'Slack' }

/**
 * The phone's words for a source's health: fixed per status, never the daemon's own detail (that is
 * free-form gh/osascript/Slack text and can name paths, accounts or mailboxes).
 */
export function remoteHealthDetail(source: SignalPollSource, status: SignalSourceHealth['status']): string | null {
	const name = SOURCE_NAME[source]
	switch (status) {
		case 'ok':
			return null
		case 'needs_permission':
			return 'Needs permission on the Mac'
		case 'unavailable':
			return `${name} is not available`
		case 'error':
			return `${name} could not be read`
		case 'disabled':
			return 'Off'
	}
}

function projectHealth(health: SignalSourceHealth): RemoteSignalHealth {
	return {
		source: health.source,
		status: health.status,
		detail: lineOrNull(remoteHealthDetail(health.source, health.status), SIGNALS_HEALTH_DETAIL_MAX),
		lastOkAt: isoOrNull(health.lastOkAt),
	}
}

export interface RemoteSignalListInput {
	/** Not-done threads (any order; at most what the store lists). */
	open: readonly SignalThread[]
	/** Every not-done thread the store holds, for `omitted` (≥ `open.length`). */
	openTotal?: number
	/** Done threads; only Done today rows are served. */
	done: readonly SignalThread[]
	sources: readonly SignalSourceHealth[]
	filteredCount: number
	now: Date
}

/** `GET /api/signals/remote`: not-done threads newest first, then Done today heads. */
export function projectRemoteSignalList(input: RemoteSignalListInput): RemoteSignalList {
	const generatedAt = input.now.toISOString()
	// A Topic question's ask is answered in Topics, never listed in Signals (isTopicQuestionAsk).
	const notDone = input.open.filter(thread => thread.state !== 'done')
	const hidden = notDone.filter(isTopicQuestionAsk).length
	const open = notDone.filter(thread => !isTopicQuestionAsk(thread)).sort(byActivity)
	const done = input.done
		.filter(thread => !isTopicQuestionAsk(thread) && remoteDoneToday(thread, input.now))
		.sort(byActivity)
	const sources = input.sources
		.filter(health => (SIGNAL_POLL_SOURCES as readonly string[]).includes(health.source))
		.slice(0, SIGNAL_POLL_SOURCES.length)
		.map(projectHealth)
	let budget = SIGNALS_LIST_BYTES - LIST_ENVELOPE_BYTES - bytes(sources)
	const threads: RemoteSignalThread[] = []
	let served = 0
	for (const thread of open) {
		if (served === SIGNALS_OPEN_MAX) break
		const projected = projectRemoteSignalThread(thread, generatedAt)
		const size = bytes(projected) + 1
		if (size > budget) continue
		budget -= size
		threads.push(projected)
		served += 1
	}
	const total = Math.max(open.length, (input.openTotal ?? 0) - hidden)
	let listedDone = 0
	for (const thread of done) {
		if (listedDone === SIGNALS_DONE_MAX) break
		const projected = projectRemoteSignalThread(thread, generatedAt, { head: true })
		const size = bytes(projected) + 1
		if (size > budget) continue
		budget -= size
		threads.push(projected)
		listedDone += 1
	}
	return {
		generatedAt,
		threads,
		sources,
		omitted: Math.max(0, total - served),
		filteredCount: Number.isSafeInteger(input.filteredCount) && input.filteredCount > 0 ? input.filteredCount : 0,
	}
}
