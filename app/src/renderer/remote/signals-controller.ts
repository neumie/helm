// Signals in Helm Remote (docs/remote/signals-v1.md): the phone's read model over the host's
// `RemoteSignalThread` projection, plus the one controller that polls it and admits writes.
// Pure helpers first (they mirror the desktop column's rules in app/src/renderer/signals/model.ts
// on the narrower Remote type), then `RemoteSignalsController` and its React hook.
import { useEffect, useState, useSyncExternalStore } from 'react'
import type {
	RemoteSignalHealth,
	RemoteSignalThread,
	RemoteSignalsResponse,
} from '../../../../src/remote/signals-protocol.js'
import { SIGNAL_LIMITS, type SignalKind, signalAskLinkUrl } from '../../../../src/signals/contract.js'
import { signalBodyPreview, signalPlainText } from '../signals/signal-markdown.js'
import { RemoteAccessError, RemoteSignalsError, type RemoteTransport } from './transport.js'

// ---------- pure presentation rules ----------

/** The desktop column's glyph vocabulary (§3.25): the kind decides it, never the age. */
export const SIGNAL_GLYPH: Record<SignalKind, string> = {
	review: '◇',
	comments: '○',
	ci: '✗',
	mention: '»',
	sentry: '!',
	mail: '@',
	ask: '?',
	dm: '@',
	thread: '○',
	answer: '↳',
}

const KIND_WORD: Record<SignalKind, string> = {
	review: 'Review request',
	comments: 'Comments',
	ci: 'CI failing',
	mention: 'Mention',
	sentry: 'Sentry alert',
	mail: 'Mail',
	ask: 'Agent ask',
	dm: 'Direct message',
	thread: 'Thread reply',
	answer: 'Agent answer',
}

const SOURCE_LABEL = { github: 'GitHub', mail: 'Mail', agent: 'Agents', slack: 'Slack' } as const

/** Jakub's answer to an ask, in UTF-16 units: `SIGNAL_LIMITS.reply`, which the daemon enforces. */
export const SIGNAL_REPLY_MAX = SIGNAL_LIMITS.reply

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const MUTED_REASON = 'sender muted'

export const signalTime = (iso: string | null | undefined): number => {
	const value = iso ? Date.parse(iso) : Number.NaN
	return Number.isFinite(value) ? value : 0
}

export const isAgentAnswer = (thread: Pick<RemoteSignalThread, 'source' | 'kind'>): boolean =>
	thread.source === 'agent' && thread.kind === 'answer'

export const isAgentAsk = (thread: Pick<RemoteSignalThread, 'source' | 'kind'>): boolean =>
	thread.source === 'agent' && thread.kind === 'ask'

export const kindWord = (thread: RemoteSignalThread): string => KIND_WORD[thread.kind]

export type RemoteSignalSection = 'needs' | 'managed' | 'snoozed' | 'done'

/** Which section lists a thread, or null (done more than a day ago, or muted to Filtered mail). */
export function remoteSignalSection(thread: RemoteSignalThread, now: number): RemoteSignalSection | null {
	if (thread.state === 'snoozed') return 'snoozed'
	if (thread.state === 'done')
		return now - signalTime(thread.updatedAt) <= DAY && thread.closedReason !== MUTED_REASON ? 'done' : null
	return thread.owner === 'managed' ? 'managed' : 'needs'
}

export interface RemoteSignalSections {
	needs: RemoteSignalThread[]
	managed: RemoteSignalThread[]
	snoozed: RemoteSignalThread[]
	done: RemoteSignalThread[]
}

/** Newest activity first within each section, then id, as the desktop column orders them. */
export function remoteSignalSections(threads: readonly RemoteSignalThread[], now: number): RemoteSignalSections {
	const sections: RemoteSignalSections = { needs: [], managed: [], snoozed: [], done: [] }
	const sorted = [...threads].sort((a, b) => signalTime(b.lastActivityAt) - signalTime(a.lastActivityAt) || b.id - a.id)
	for (const thread of sorted) {
		const section = remoteSignalSection(thread, now)
		if (section) sections[section].push(thread)
	}
	return sections
}

/**
 * Waits on Jakub: in Needs you, not an answer (an answer waits on nothing) and not an ask he
 * already answered. The Remote projection carries no routing, so a GitHub/Mail/Slack thread
 * handed to an agent from the desktop still counts here until it leaves Needs you.
 */
export function waitsOnJakub(thread: RemoteSignalThread, now: number): boolean {
	if (remoteSignalSection(thread, now) !== 'needs' || isAgentAnswer(thread)) return false
	return !(isAgentAsk(thread) && thread.replyState !== 'none')
}

export function remoteNeedsYouCount(threads: readonly RemoteSignalThread[], now: number): number {
	return threads.filter(thread => waitsOnJakub(thread, now)).length
}

/**
 * A count as the phone shows it: the served rows only, so `N+` when the host left rows out
 * (`omitted`, or the Done today cap). Never a number the host did not send.
 */
export function signalCountText(count: number, more: boolean): string {
	return more ? `${count}+` : String(count)
}

/** `now`, `8m`, `2h05m`, `3d` (the desktop column's `formatAgo`). */
export function formatSignalAgo(ms: number): string {
	const minutes = Math.floor(Math.max(0, ms) / MINUTE)
	if (minutes < 1) return 'now'
	if (minutes < 60) return `${minutes}m`
	if (minutes < 24 * 60) {
		const hours = Math.floor(minutes / 60)
		const rest = minutes % 60
		return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, '0')}m`
	}
	return `${Math.floor(minutes / (24 * 60))}d`
}

/** Local clock time `9:00` / `13:40`. */
export function signalClock(at: number): string {
	const date = new Date(at)
	return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Control/bidi characters out, whitespace folded to one line, bounded. */
export function signalLine(text: string, max: number): string {
	const plain = text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
		.replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

/** Untrusted multi-line text: controls and bidi overrides out, line breaks kept. */
export function signalBody(text: string): string {
	return (
		text
			// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
			.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '')
			.replace(/\n{3,}/g, '\n\n')
			.trim()
	)
}

const linkCount = (count: number): string => (count === 1 ? '1 link' : `${count} links`)

/**
 * A row's title on one line: an agent writes Markdown (`**Servisy:** …`), shown there as plain words;
 * the whole body renders as Markdown only on the thread's page. Other sources' titles stay as they are.
 */
export function signalTitleLine(thread: RemoteSignalThread): string {
	return signalLine(thread.source === 'agent' ? signalPlainText(thread.title) : thread.title, 300)
}

/** The dim line under a row's title: an agent thread's preview (and link count), else its head. */
export function signalPreview(thread: RemoteSignalThread): string | null {
	if (thread.source === 'agent') {
		const preview = thread.preview ? signalBodyPreview(thread.preview, thread.title) : ''
		const parts = [preview ? signalLine(preview, 200) : '']
		if (thread.links.length > 0) parts.push(linkCount(thread.links.length))
		const text = parts.filter(Boolean).join(' · ')
		return text === '' ? null : text
	}
	const head = signalLine(thread.head, 300)
	return head === '' || head === signalLine(thread.title, 300) ? null : head
}

/** How a done row got done, after its ref (the desktop column's `doneReason`, in its words). */
export function signalDoneWord(thread: RemoteSignalThread): string {
	const reason = thread.closedReason
	if (thread.source === 'agent' && reason === 'answered in the terminal') return 'answered'
	if (thread.source === 'agent' && reason === 'closed by the agent')
		return thread.reply ? 'answered' : 'closed by agent'
	if (reason?.startsWith('no longer unread in the inbox')) return 'read in Mail'
	if (thread.source === 'slack' && reason === 'answered in Slack') return 'answered in Slack'
	if (reason?.startsWith('read or answered in Slack')) return 'read in Slack'
	if (reason !== null) return thread.source === 'agent' ? 'gone' : `gone from ${SOURCE_LABEL[thread.source]}`
	if (thread.closedBy === 'jakub') return isAgentAnswer(thread) ? 'read' : 'dismissed'
	if (thread.closedBy === 'agent' || thread.owner === 'managed' || thread.note !== null)
		return thread.managedBy ? `closed by ${signalLine(thread.managedBy, 80)}` : 'closed by agent'
	return 'marked done'
}

const REPLY_ROW_WORD: Record<RemoteSignalThread['replyState'], (ago: string) => string> = {
	none: () => '',
	saved: ago => `saved ${ago}`,
	pending: () => 'pending',
	sending: () => 'sending',
	unconfirmed: () => 'not confirmed',
	// Typed into the terminal or queued for after the agent's turn: sent, not necessarily read.
	replied: ago => `✓ sent ${ago}`,
}

/** The row's right-hand words: age, or a receipt for an answered ask. */
export function signalRowAge(thread: RemoteSignalThread, now: number): { text: string; receipt: boolean } {
	const section = remoteSignalSection(thread, now)
	if (section === 'done') return { text: signalClock(signalTime(thread.updatedAt)), receipt: false }
	if (section === 'snoozed') {
		const until = signalTime(thread.snoozedUntil)
		return { text: until ? `until ${signalClock(until)}` : 'snoozed', receipt: false }
	}
	if (isAgentAsk(thread) && thread.replyState !== 'none') {
		const ago = formatSignalAgo(now - signalTime(thread.replyAt))
		return { text: REPLY_ROW_WORD[thread.replyState](ago), receipt: true }
	}
	return { text: formatSignalAgo(now - signalTime(thread.lastActivityAt)), receipt: false }
}

/** Where Jakub's answer is, in words (docs/remote/signals-v1.md § Delivering a phone answer). */
export function signalReplyWords(thread: RemoteSignalThread): string | null {
	switch (thread.replyState) {
		case 'pending':
			return `Saved. Helm on your Mac types it into ${signalLine(thread.ref, 80)}.`
		case 'sending':
			return `Helm on your Mac is typing it into ${signalLine(thread.ref, 80)}.`
		case 'unconfirmed':
			return `Not confirmed. Check ${signalLine(thread.ref, 80)}'s terminal before answering again.`
		case 'replied':
			// Typed in, or queued for the agent until its turn ends: sent, never "read".
			return thread.replyAgent ? `✓ Sent to ${signalLine(thread.replyAgent, 80)}` : '✓ Sent'
		case 'saved':
			return 'Saved on the thread'
		default:
			return null
	}
}

/**
 * The thread's own page when a phone can open it: https GitHub or a Slack archive link. Every link
 * is re-checked here although the host already filtered it; anything else opens nothing.
 */
export function signalPage(thread: RemoteSignalThread): { url: string; label: string } | null {
	const url = safeSignalLink(thread.url)
	if (!url) return null
	const host = new URL(url).hostname.toLowerCase()
	if (url.startsWith('https://') && host === 'github.com') return { url, label: 'Open on GitHub' }
	if (url.startsWith('https://') && host.endsWith('.slack.com')) return { url, label: 'Open on Slack' }
	return null
}

/** `signalAskLinkUrl`: literal http(s) prefix, no credentials, shown authority = parsed host. */
export function safeSignalLink(value: string | null | undefined): string | null {
	return signalAskLinkUrl(value)
}

/** A link as a line a phone can read: host and path, no scheme. */
export function signalLinkLabel(url: string): string {
	return signalLine(url.replace(/^https?:\/\//, ''), 120)
}

/** Opens in a new tab with no opener; never from text that did not pass `safeSignalLink`. */
export function openSignalLink(value: string | null | undefined): boolean {
	const url = safeSignalLink(value)
	if (!url) return false
	window.open(url, '_blank', 'noopener,noreferrer')
	return true
}

/** The words with nothing open: `Listening to …` only while every source answered. */
export function remoteRestingWords(sources: readonly RemoteSignalHealth[]): {
	listening: boolean
	title: string
	detail: string
} {
	const ok = sources.filter(source => source.status === 'ok')
	if (ok.length === 0 || !sources.every(source => source.status === 'ok' || source.status === 'disabled'))
		return { listening: false, title: 'Not every source answered', detail: 'The lines below say which one.' }
	const what = ok.flatMap(source => RESTING_WHAT[source.source])
	return {
		listening: true,
		title: `Listening to ${spokenList(ok.map(source => SOURCE_LABEL[source.source]))}`,
		detail: `New ${spokenList(what)} ${what.length === 1 && what[0] === 'mail' ? 'shows' : 'show'} up here.`,
	}
}

const RESTING_WHAT: Record<RemoteSignalHealth['source'], readonly string[]> = {
	github: ['reviews', 'comments', 'failed CI', 'mentions'],
	mail: ['mail'],
	slack: ['Slack messages'],
}

function spokenList(words: readonly string[]): string {
	return words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

/** One dim line per source that is on but not ok; never an all-clear from missing data. */
export function remoteHealthLines(sources: readonly RemoteSignalHealth[]): string[] {
	if (sources.length > 0 && sources.every(source => source.status === 'disabled'))
		return [`${spokenList(sources.map(source => SOURCE_LABEL[source.source]))} are off on the Mac.`]
	const lines: string[] = []
	for (const source of sources) {
		if (source.status === 'ok' || source.status === 'disabled') continue
		const label = SOURCE_LABEL[source.source]
		// Fixed words per status: the daemon's detail is a fixed phrase too, and some omit the source.
		lines.push(
			source.status === 'needs_permission'
				? `${label} needs permission on the Mac`
				: source.status === 'unavailable'
					? `${label} is not available`
					: `${label} could not be read`,
		)
	}
	return lines
}

// ---------- controller ----------

/** List refresh while Signals is the shown destination, and for the drawer count otherwise. */
export const SIGNALS_SHOWN_POLL_MS = 5_000
export const SIGNALS_BADGE_POLL_MS = 20_000

export type SignalWriteKind = 'reply' | 'done'

/** One thread's latest write. `sending` and `unknown` both refuse a new write on that thread. */
export interface SignalWrite {
	kind: SignalWriteKind
	status: 'sending' | 'sent' | 'failed' | 'unknown'
	/** The answer text sent (reply only), kept so a failure can give it back. */
	text?: string
	/** What the phone says about it; null while sending. */
	message: string | null
	/** `stale`: the thread changed, so its new state must be read before anything else. */
	reason?: string
}

export interface RemoteSignalsState {
	/** `unsupported`: no capability (no Signals destination at all). */
	status: 'unsupported' | 'loading' | 'ready' | 'unavailable' | 'access-ended'
	/** The last good list read (null before the first). */
	response: RemoteSignalsResponse | null
	/** The latest list read failed; the threads shown are the last known ones. */
	stale: boolean
	/** The list merged with the newer thread a write returned, until the list catches up. */
	threads: readonly RemoteSignalThread[]
	/** Single-thread reads (full bodies), by id. */
	details: ReadonlyMap<number, RemoteSignalThread>
	writes: ReadonlyMap<number, SignalWrite>
	/** This device may close and mark seen. A write refused as `forbidden` turns it off. */
	canAnswer: boolean
	/** This device may also send an answer to an ask (grant `answer` and `prompt`). */
	canReply: boolean
}

const INITIAL: RemoteSignalsState = {
	status: 'loading',
	response: null,
	stale: false,
	threads: [],
	details: new Map(),
	writes: new Map(),
	canAnswer: false,
	canReply: false,
}

export interface SignalsClock {
	set(callback: () => void, ms: number): ReturnType<typeof setTimeout>
	clear(timer: ReturnType<typeof setTimeout>): void
	hidden(): boolean
}

const browserClock: SignalsClock = {
	// Arrow wrappers: a native timer called with this object as `this` throws `Illegal invocation`.
	set: (callback, ms) => setTimeout(callback, ms),
	clear: timer => clearTimeout(timer),
	hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
}

const sameList = (a: RemoteSignalsResponse | null, b: RemoteSignalsResponse): boolean =>
	!!a && JSON.stringify({ ...a, generatedAt: '' }) === JSON.stringify({ ...b, generatedAt: '' })

function failureWords(
	kind: SignalWriteKind,
	error: unknown,
): { status: 'failed' | 'unknown'; message: string; reason: string } {
	const reason =
		error instanceof RemoteSignalsError ? error.reason : error instanceof RemoteAccessError ? '' : 'unknown'
	const not = kind === 'reply' ? 'Not sent' : 'Not closed'
	switch (reason) {
		case 'unknown':
			return {
				status: 'unknown',
				reason,
				message: `Not confirmed — check before ${kind === 'reply' ? 'answering' : 'closing'} again`,
			}
		case 'stale':
			return { status: 'failed', reason, message: 'The ask changed. Read it again.' }
		case 'stale_target':
			return { status: 'failed', reason: 'stale', message: 'Helm Remote restarted. Read it again.' }
		case 'not_found':
			return { status: 'failed', reason, message: `${not}: this signal is gone.` }
		case 'forbidden':
			return { status: 'failed', reason, message: 'This device can only read Signals.' }
		case 'unavailable':
			return { status: 'failed', reason, message: `${not}: Helm on your Mac is unavailable.` }
		default:
			return { status: 'failed', reason: reason || 'invalid', message: `${not}. Read it again before retrying.` }
	}
}

/**
 * Polls the host's Signals list (5 s while shown, 20 s for the drawer count, nothing while the page
 * is hidden), reads one thread when it opens, and admits writes. Reads never overlap and every
 * result is fenced by a generation, so a late answer from a stopped poll never repaints. 401, and
 * 403 or 404 on the list, retire it for good. Writes are single-flight per thread, admitted
 * synchronously against this mutable record (never a render-captured value), and never retried.
 */
export class RemoteSignalsController {
	private state: RemoteSignalsState
	private listeners = new Set<() => void>()
	private generation = 0
	private running: AbortController | null = null
	private again = false
	private timer: ReturnType<typeof setTimeout> | undefined
	private connected = false
	private shown = false
	private retired = false
	/**
	 * A thread a write or single read returned, shown over the list until a list read that started
	 * after it lands (writes invalidate the host's shared list cache, so that read includes them).
	 */
	private overrides = new Map<number, { thread: RemoteSignalThread; seq: number }>()
	private readStarts = 0
	private details = new Map<number, RemoteSignalThread>()
	private writes = new Map<number, SignalWrite>()
	private drafts = new Map<number, string>()
	private seenAsked = new Set<string>()
	private detailReads = new Map<number, AbortController>()
	/**
	 * Per thread: moves whenever a write on it is admitted or settles. A single-thread read or a
	 * seen result that began before the latest move may describe the thread from before that write,
	 * so it never replaces the write's result.
	 */
	private writeEpochs = new Map<number, number>()

	constructor(
		private transport: RemoteTransport,
		private clock: SignalsClock = browserClock,
	) {
		this.state = transport.signals ? INITIAL : { ...INITIAL, status: 'unsupported' }
	}

	getSnapshot = (): RemoteSignalsState => this.state
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	/** Starts polling; the returned function stops it (StrictMode may connect twice). */
	connect(): () => void {
		this.connected = true
		this.schedule(0)
		return () => {
			this.connected = false
			this.stop()
		}
	}

	setShown(shown: boolean): void {
		if (this.shown === shown) return
		this.shown = shown
		if (!this.connected) return
		// Opening the destination reads now; leaving it slows the next read down.
		this.stop()
		this.schedule(0)
	}

	/** visibilitychange: a hidden page reads nothing; coming back reads at once. */
	setHidden(hidden: boolean): void {
		if (!this.connected) return
		this.stop()
		if (!hidden) this.schedule(0)
	}

	refresh(): void {
		if (!this.connected || this.retired) return
		if (this.running) {
			this.again = true
			return
		}
		this.stop()
		this.schedule(0)
	}

	draft(id: number): string {
		return this.drafts.get(id) ?? ''
	}

	setDraft(id: number, text: string): void {
		if (text === '') this.drafts.delete(id)
		else this.drafts.set(id, text.slice(0, SIGNAL_REPLY_MAX))
	}

	/** The thread as the phone should show it: the freshest copy, with the full body when read. */
	thread(id: number): RemoteSignalThread | null {
		const listed = this.state.threads.find(thread => thread.id === id)
		const detail = this.details.get(id)
		if (!listed) return detail ?? null
		// The list carries an answer without its body and an ask's body only up to its opening
		// (REMOTE_LIST_ASK_BODY); the single read of the same activity has the whole body.
		if (
			detail &&
			detail.lastActivityAt === listed.lastActivityAt &&
			detail.body !== null &&
			detail.body !== listed.body
		)
			return { ...listed, body: detail.body }
		return listed
	}

	/** A thread opened: read its full body, and mark a new agent thread seen once. */
	open(id: number): void {
		if (this.retired) return
		this.readThread(id)
		const thread = this.thread(id)
		if (!thread || thread.source !== 'agent' || thread.state !== 'new' || !this.state.canAnswer) return
		const key = `${id}:${thread.lastActivityAt}`
		if (this.seenAsked.has(key) || !this.transport.seenSignal || !this.state.response) return
		this.seenAsked.add(key)
		const hostEpoch = this.state.response.hostEpoch
		const epoch = this.writeEpoch(id)
		void this.transport
			.seenSignal(id, { hostEpoch }, new AbortController().signal)
			.then(result => {
				if (this.retired || this.state.response?.hostEpoch !== result.hostEpoch) return
				// An answer or Done sent meanwhile has the newer copy; the next list read has both.
				if (this.writeEpoch(id) !== epoch) return
				this.override(result.thread)
				this.republish()
			})
			.catch(error => this.refused(error))
	}

	/**
	 * After `unknown`: read what actually happened before anything can be sent again. Only a read
	 * that succeeded, for this host, and was shown lifts the fence; anything else keeps it.
	 */
	check(id: number): void {
		const write = this.writes.get(id)
		if (!write || write.status !== 'unknown') return
		this.readThread(id, ok => {
			const current = this.writes.get(id)
			if (this.retired || current?.status !== 'unknown') return
			if (ok) this.writes.delete(id)
			else
				this.writes.set(id, {
					...current,
					message: `Still not confirmed — check before ${current.kind === 'reply' ? 'answering' : 'closing'} again`,
				})
			this.republish()
		})
		this.refresh()
	}

	/** Dismisses a settled write's words (the receipt stays on the thread itself). */
	forget(id: number): void {
		const write = this.writes.get(id)
		if (!write || write.status === 'sending' || write.status === 'unknown') return
		this.writes.delete(id)
		this.republish()
	}

	/**
	 * Saves `text` as Jakub's answer. Returns false when not admitted (another write on this
	 * thread is in flight or unconfirmed, the thread cannot be answered, or the text is empty);
	 * otherwise the outcome once settled. The draft is cleared only on success.
	 */
	reply(id: number, text: string): false | Promise<SignalWrite> {
		const answer = text.trim()
		const thread = this.thread(id)
		if (!answer || answer.length > SIGNAL_REPLY_MAX || !thread?.canReply) return false
		return this.write(id, 'reply', thread, answer)
	}

	/** Closes a thread (an ask, an answer once read, or any open row). */
	done(id: number): false | Promise<SignalWrite> {
		const thread = this.thread(id)
		if (!thread || thread.state === 'done') return false
		return this.write(id, 'done', thread)
	}

	private write(
		id: number,
		kind: SignalWriteKind,
		thread: RemoteSignalThread,
		text?: string,
	): false | Promise<SignalWrite> {
		const response = this.state.response
		const supported = kind === 'reply' ? !!this.transport.replySignal : !!this.transport.closeSignal
		const current = this.writes.get(id)
		// Synchronous single-flight admission against the mutable record.
		if (
			this.retired ||
			!response ||
			!this.state.canAnswer ||
			(kind === 'reply' && !this.state.canReply) ||
			!supported ||
			current?.status === 'sending' ||
			current?.status === 'unknown'
		)
			return false
		const pending: SignalWrite = { kind, status: 'sending', message: null, ...(text ? { text } : {}) }
		this.writes.set(id, pending)
		this.bumpWriteEpoch(id)
		this.republish()
		const hostEpoch = response.hostEpoch
		const expectedActivityAt = thread.lastActivityAt
		const request =
			kind === 'reply'
				? this.transport.replySignal?.(
						id,
						{ text: text ?? '', expectedActivityAt, hostEpoch },
						new AbortController().signal,
					)
				: this.transport.closeSignal?.(id, { expectedActivityAt, hostEpoch }, new AbortController().signal)
		return (request ?? Promise.reject(new RemoteSignalsError(404, 'unsupported'))).then(
			result => {
				const settled: SignalWrite = {
					kind,
					status: 'sent',
					message: kind === 'done' ? `Closed ${signalLine(result.thread.ref, 80)}` : null,
					...(text ? { text } : {}),
				}
				// Access ended (or a newer write took over): nothing repaints a retired view.
				if (this.retired || this.writes.get(id) !== pending) return settled
				this.bumpWriteEpoch(id)
				this.override(result.thread)
				this.writes.set(id, settled)
				if (kind === 'reply' && this.drafts.get(id)?.trim() === text) this.drafts.delete(id)
				this.republish()
				this.refresh()
				return settled
			},
			error => {
				const words = failureWords(kind, error)
				const settled: SignalWrite = { kind, ...words, ...(text ? { text } : {}) }
				if (this.retired || this.writes.get(id) !== pending) return settled
				this.bumpWriteEpoch(id)
				// Keep what was typed: a failed quick answer leaves the field as it was.
				if (error instanceof RemoteAccessError && error.status === 401) {
					this.retire()
					return settled
				}
				if (words.reason === 'forbidden')
					this.state =
						kind === 'reply' ? { ...this.state, canReply: false } : { ...this.state, canAnswer: false, canReply: false }
				this.writes.set(id, settled)
				this.republish()
				if (words.reason === 'stale' || words.reason === 'not_found') {
					this.readThread(id)
					this.refresh()
				}
				return settled
			},
		)
	}

	/**
	 * Reads one thread. `after(ok)` runs once the read settles unaborted: `ok` only when its result
	 * was for this host, began after the thread's latest write moved, and was stored and shown.
	 */
	private readThread(id: number, after?: (ok: boolean) => void): void {
		const read = this.transport.signalThread
		if (!read || this.retired) {
			after?.(false)
			return
		}
		this.detailReads.get(id)?.abort()
		const controller = new AbortController()
		this.detailReads.set(id, controller)
		const epoch = this.writeEpoch(id)
		let ok = false
		let again = false
		void read(id, controller.signal)
			.then(result => {
				if (controller.signal.aborted || this.retired) return
				if (this.state.response && result.hostEpoch !== this.state.response.hostEpoch) return
				if (this.writeEpoch(id) !== epoch) {
					// Began before a write on this thread moved: it may predate it. Read once more.
					again = true
					return
				}
				this.details.set(id, result.thread)
				this.override(result.thread)
				this.republish()
				ok = true
			})
			.catch(error => {
				if (!controller.signal.aborted) this.refused(error)
			})
			.finally(() => {
				if (this.detailReads.get(id) === controller) this.detailReads.delete(id)
				if (controller.signal.aborted) return
				if (again && !this.retired) this.readThread(id, after)
				else after?.(ok)
			})
	}

	private writeEpoch(id: number): number {
		return this.writeEpochs.get(id) ?? 0
	}

	private bumpWriteEpoch(id: number): void {
		this.writeEpochs.set(id, this.writeEpoch(id) + 1)
	}

	/** Never replaces a held copy with one the daemon stamped earlier (an older read or seen). */
	private override(thread: RemoteSignalThread): void {
		const held = this.overrides.get(thread.id)?.thread
		if (held && signalTime(thread.updatedAt) < signalTime(held.updatedAt)) return
		this.overrides.set(thread.id, { thread, seq: this.readStarts })
	}

	private refused(error: unknown): void {
		if (error instanceof RemoteAccessError && error.status === 401) this.retire()
	}

	private retire(): void {
		this.retired = true
		this.stop()
		for (const read of this.detailReads.values()) read.abort()
		this.detailReads.clear()
		this.overrides.clear()
		this.details.clear()
		// A write still in flight settles into nothing: its result must not repaint the retired view.
		this.writes.clear()
		this.state = { ...INITIAL, status: 'access-ended', writes: new Map() }
		this.emit()
	}

	private stop(): void {
		this.generation++
		this.running?.abort()
		this.running = null
		this.again = false
		if (this.timer !== undefined) this.clock.clear(this.timer)
		this.timer = undefined
	}

	private schedule(delay: number): void {
		if (!this.connected || this.retired || this.state.status === 'unsupported' || this.timer !== undefined) return
		if (this.running || this.clock.hidden()) return
		this.timer = this.clock.set(() => {
			this.timer = undefined
			void this.read()
		}, delay)
	}

	private async read(): Promise<void> {
		const read = this.transport.signals
		if (!read || this.running || !this.connected || this.retired) return
		const generation = this.generation
		const controller = new AbortController()
		this.running = controller
		const started = ++this.readStarts
		try {
			const response = await read(controller.signal)
			if (generation !== this.generation) return
			let dropped = false
			for (const [id, override] of this.overrides)
				if (override.seq < started) {
					this.overrides.delete(id)
					dropped = true
				}
			const unchanged =
				!dropped && sameList(this.state.response, response) && !this.state.stale && this.state.status === 'ready'
			if (unchanged) return
			// The host's grant decides; a write refused as forbidden is corrected by this read too.
			this.state = {
				...this.state,
				status: 'ready',
				response,
				stale: false,
				canAnswer: response.canAnswer,
				canReply: response.canReply,
			}
			this.republish()
		} catch (error) {
			if (generation !== this.generation) return
			const status = error instanceof RemoteAccessError ? error.status : 0
			if (status === 401 || status === 403) {
				this.retire()
				return
			}
			if (status === 404) {
				// No route, no capability, or no read grant: there is no Signals destination.
				this.state = { ...INITIAL, status: 'unsupported' }
				this.emit()
				return
			}
			this.state = { ...this.state, status: this.state.response ? 'ready' : 'unavailable', stale: true }
			this.emit()
		} finally {
			if (this.running === controller) this.running = null
			if (generation === this.generation) {
				const again = this.again
				this.again = false
				this.schedule(again ? 0 : this.shown ? SIGNALS_SHOWN_POLL_MS : SIGNALS_BADGE_POLL_MS)
			}
		}
	}

	private republish(): void {
		const listed = this.state.response?.threads ?? []
		const ids = new Set(listed.map(thread => thread.id))
		const threads = listed.map(thread => this.overrides.get(thread.id)?.thread ?? thread)
		for (const [id, override] of this.overrides) if (!ids.has(id)) threads.push(override.thread)
		this.state = {
			...this.state,
			threads,
			details: new Map(this.details),
			writes: new Map(this.writes),
		}
		this.emit()
	}

	private emit(): void {
		for (const listener of this.listeners) listener()
	}
}

/**
 * One controller per transport, polling while mounted: fast while `shown`, slow for the drawer
 * count otherwise, and not at all while the page is hidden.
 */
export function useRemoteSignals(
	transport: RemoteTransport,
	shown: boolean,
): { state: RemoteSignalsState; controller: RemoteSignalsController } {
	const [controller] = useState(() => new RemoteSignalsController(transport))
	const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
	useEffect(() => {
		const disconnect = controller.connect()
		const onVisibility = () => controller.setHidden(document.visibilityState === 'hidden')
		document.addEventListener('visibilitychange', onVisibility)
		return () => {
			document.removeEventListener('visibilitychange', onVisibility)
			disconnect()
		}
	}, [controller])
	useEffect(() => controller.setShown(shown), [controller, shown])
	return { state, controller }
}
