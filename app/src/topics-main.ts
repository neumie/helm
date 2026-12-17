// The Topics column's main-process side: reads `/api/topics` only while some window shows the
// column (every 5 s, single flight, pushes only on change), reads one topic on demand, saves
// Jakub's answer to a topic question (the daemon request carries the local control token, so it is
// recorded as Jakub's and closes the question's Signals ask), writes his own note or decision on a topic (what should
// happen; the dispatcher wakes on its live event), closes/pauses/reopens a topic as his, and opens a topic's links in the
// browser: its pull requests and the http(s)/mailto links written in its Markdown text. No Okena, no process, no file access. A side-by-side (read-only) Helm refuses every write.
//
// Visuals (docs/plans/topics/visuals.md §6): an image visual's bytes are read from the daemon here (bounded, the
// declared type must be PNG/JPEG/WebP and the magic bytes must agree) and handed to the renderer, which shows them
// through a `blob:` URL; Jakub hides or shows a visual as his. Live pages: every detail read records the page
// URLs it carried that pass the embed allowlist (GET /api/topics/embed-policy); topic-embed.ts lets a `<webview>`
// attach only to such a URL, and only to hosts on the current allowlist.

import { TOPIC_LIMITS } from '../../src/topics/contract'
import { embedHostAllowed, embedHostEntry, embeddablePageUrl } from '../../src/topics/embed-policy'
import { sniffTopicImage } from '../../src/topics/visual-files'
import {
	TOPIC_WRITE_UNCONFIRMED,
	isTopicWriteKind,
	topicKeptText,
	topicWriteRefusal,
} from '../../src/topics/write-rules'
import { parseExternalHttpUrl } from './external-url'
import {
	TOPICS_IPC,
	type TopicBriefResult,
	type TopicVisualBytes,
	type TopicWriteAs,
	type TopicWriteResult,
	type TopicsBridgeState,
} from './shared'
import type {
	HelmResult,
	TopicDecision,
	TopicDetail,
	TopicEvent,
	TopicFindResult,
	TopicImageType,
	TopicQuestion,
	TopicStatus,
	TopicVisual,
	TopicsSnapshot,
} from './shared-helm'
import { type TopicBriefDock, TopicBriefs } from './topic-brief'

export const TOPICS_POLL_MS = 5_000
export const TOPICS_UNREACHABLE = 'Helm daemon is not reachable'
const ANSWER_MAX = 4_000
/** The daemon cuts a longer query anyway (TOPIC_QUERY_MAX in src/topics/search.ts). */
const FIND_QUERY_MAX = 200
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const STATUSES: readonly TopicStatus[] = ['active', 'paused', 'done']
const isStatus = (value: unknown): value is TopicStatus => STATUSES.includes(value as TopicStatus)
/** Open questions one close may drop: every one a topic can have (TOPIC_LIMITS.openQuestions). */
const DROP_OPEN_MAX = 100
const isQuestionIds = (value: unknown): value is number[] =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.length <= DROP_OPEN_MAX &&
	value.every(id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
/** `mailto:` with one plain address and nothing else (no query: no prefilled subject, body or copies). */
const MAILTO = /^mailto:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/
/** How long an image read may take, and the most it may carry (the daemon keeps nothing larger). */
export const TOPIC_IMAGE_TIMEOUT_MS = 10_000
export const TOPIC_IMAGE_MAX_BYTES = TOPIC_LIMITS.imageBytes
/** The embed allowlist is read again on every detail read, and by the poll when it is older than this. */
export const TOPIC_EMBED_POLICY_MS = 10_000
/** Page URLs main handed out in topic details; a `<webview>` may attach only to one of them. Oldest go first. */
export const TOPIC_ISSUED_EMBEDS_MAX = 200
/** Hosts kept from the daemon's embed policy (built-in plus Settings, which keeps at most 50). */
const EMBED_POLICY_HOSTS_MAX = 100
const IMAGE_TYPES: Readonly<Record<string, TopicImageType>> = {
	'image/png': 'png',
	'image/jpeg': 'jpeg',
	'image/webp': 'webp',
}
const isVisualId = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function mapResult<T, U>(result: HelmResult<T>, map: (data: T) => U): HelmResult<U> {
	if (result.data !== undefined) return { data: map(result.data) }
	return { error: result.error ?? 'Request failed', ...(result.status === undefined ? {} : { status: result.status }) }
}

export type TopicsRequest = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => Promise<HelmResult<T>>

/** A daemon binary GET's answer: the body (at most the limit) with its status and content type, or why not. */
export type TopicsBytesResponse =
	| { status: number; contentType: string | null; bytes: Uint8Array }
	| { error: string; status?: number }

/** Daemon `/api` binary GET (createDaemonBytesRequest): never a rejection. */
export type TopicsBytesRequest = (
	path: string,
	limits: { maxBytes: number; timeoutMs: number },
) => Promise<TopicsBytesResponse>

const ERROR_BODY_MAX = 4_096

/**
 * Daemon `/api` binary GETs for topic images: no redirects, a deadline, and a streamed byte cap (a body past the
 * cap is refused, never cut). A non-2xx answer gives the daemon's `{ error }` text. Reads need no token.
 */
export function createDaemonBytesRequest(
	daemonUrl: string,
	options: { fetch?: typeof fetch } = {},
): TopicsBytesRequest {
	const baseUrl = daemonUrl.replace(/\/$/, '')
	const doFetch = options.fetch ?? fetch
	return async (path, limits) => {
		try {
			const res = await doFetch(`${baseUrl}/api${path}`, {
				method: 'GET',
				redirect: 'error',
				signal: AbortSignal.timeout(limits.timeoutMs),
			})
			if (!res.ok) {
				const text = new TextDecoder().decode(await readCapped(res, ERROR_BODY_MAX, true))
				let error = `API error: ${res.status}`
				try {
					const json = JSON.parse(text) as { error?: unknown }
					if (typeof json.error === 'string') error = json.error
				} catch {}
				return { error, status: res.status }
			}
			const declared = Number(res.headers.get('content-length'))
			if (Number.isFinite(declared) && declared > limits.maxBytes) {
				await res.body?.cancel().catch(() => {})
				return { error: 'The image is larger than Helm shows.', status: 413 }
			}
			const bytes = await readCapped(res, limits.maxBytes, false)
			if (bytes === null) return { error: 'The image is larger than Helm shows.', status: 413 }
			return { status: res.status, contentType: res.headers.get('content-type'), bytes }
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) }
		}
	}
}

/** The body, at most `max` bytes: past it null (or, with `cut`, the first `max` bytes). */
async function readCapped(res: Response, max: number, cut: true): Promise<Uint8Array>
async function readCapped(res: Response, max: number, cut: false): Promise<Uint8Array | null>
async function readCapped(res: Response, max: number, cut: boolean): Promise<Uint8Array | null> {
	const reader = res.body?.getReader()
	if (!reader) return new Uint8Array(0)
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			if (total + value.byteLength > max) {
				await reader.cancel().catch(() => {})
				if (!cut) return null
				chunks.push(value.subarray(0, max - total))
				total = max
				break
			}
			chunks.push(value)
			total += value.byteLength
		}
	} finally {
		reader.releaseLock()
	}
	const out = new Uint8Array(total)
	let at = 0
	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.byteLength
	}
	return out
}

export interface TopicsTimers {
	setTimeout(callback: () => void, ms: number): unknown
	clearTimeout(handle: unknown): void
}

export interface TopicsMainOptions {
	/** Daemon `/api` request (createSignalsDaemonRequest: control token on writes, read-only refusal). */
	request: TopicsRequest
	/** Daemon `/api` binary GET for image visuals (createDaemonBytesRequest). Absent: images are not shown. */
	requestBytes?: TopicsBytesRequest
	/** Current profile token AND the main window's renderer. */
	acceptsIpc(sender: unknown, profileToken: unknown): boolean
	publish(state: TopicsBridgeState): void
	openExternal(url: string): Promise<void>
	readOnly: boolean
	readOnlyError?: string
	/**
	 * The agent dock, for "Brief me" (topic-brief.ts): the dispatcher's terminal is typed into through it.
	 * Null or absent: the dock is off in this run and the action says so.
	 */
	dock?: TopicBriefDock | null
	now?: () => number
	timers?: TopicsTimers
}

export interface TopicsIpc {
	on(channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void): unknown
	handle(channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => unknown): unknown
}

/**
 * A link a topic may open in the browser, else null: a bounded credential-free http(s) URL (its pull
 * requests and links in its Markdown text, like any terminal link Helm hands to the browser) or a
 * `mailto:` to one plain address. Never file, javascript, data or custom schemes.
 */
export function topicOpenableUrl(value: unknown): string | null {
	if (typeof value === 'string' && MAILTO.test(value)) return value
	return parseExternalHttpUrl(value)
}

function isSnapshot(value: unknown): value is TopicsSnapshot {
	return value !== null && typeof value === 'object' && Array.isArray((value as { topics?: unknown }).topics)
}

function plain(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 300)
}

export class TopicsMain {
	private readonly options: TopicsMainOptions
	private readonly timers: TopicsTimers
	private readonly now: () => number
	private readonly visible = new Set<unknown>()
	private readonly watched = new WeakSet<object>()
	private state: TopicsBridgeState = { snapshot: null, error: null, at: null }
	private lastComparable = ''
	private timer: unknown = null
	private reading: Promise<void> | null = null
	private again = false
	private stopped = false
	private readonly briefs: TopicBriefs
	/** The daemon's embed allowlist as last read (null: never read; then only the built-in hosts count). */
	private embedHosts: string[] | null = null
	private embedHostsAt = Number.NEGATIVE_INFINITY
	private embedPolicyRead: Promise<void> | null = null
	/** Page URLs (normalized) handed out in topic details, oldest first. */
	private readonly issuedEmbeds = new Set<string>()

	constructor(options: TopicsMainOptions) {
		this.options = options
		this.briefs = new TopicBriefs({
			request: (method, path) => this.call(method, path),
			dock: options.dock ?? null,
			readOnly: options.readOnly,
			now: options.now,
		})
		this.timers = options.timers ?? {
			setTimeout: (callback, ms) => {
				const handle = setTimeout(callback, ms)
				handle.unref?.()
				return handle
			},
			clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
		}
		this.now = options.now ?? Date.now
	}

	getState(): TopicsBridgeState {
		return this.state
	}

	isPolling(): boolean {
		return this.visible.size > 0 && !this.stopped
	}

	setVisible(sender: unknown, visible: boolean): void {
		if (this.stopped) return
		const was = this.visible.size > 0
		if (visible) {
			this.visible.add(sender)
			this.watchDestroyed(sender)
		} else this.visible.delete(sender)
		const is = this.visible.size > 0
		if (!was && is) void this.refresh()
		else if (was && !is) this.clearTimer()
	}

	forget(sender: unknown): void {
		this.setVisible(sender, false)
	}

	refresh(): Promise<void> {
		if (this.stopped) return Promise.resolve()
		if (this.reading) {
			this.again = true
			return this.reading
		}
		this.clearTimer()
		this.reading = this.readLoop().finally(() => {
			this.reading = null
			this.schedule()
		})
		return this.reading
	}

	async detail(slug: unknown): Promise<HelmResult<TopicDetail>> {
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		// The allowlist is read with every detail, so a page just allowed in Settings embeds at once.
		const [result] = await Promise.all([this.call<TopicDetail>('GET', `/topics/${slug}`), this.readEmbedPolicy(true)])
		if (result.data !== undefined) this.issueEmbeds(result.data)
		return result
	}

	/**
	 * An image visual's bytes, read from the daemon: at most `TOPIC_IMAGE_MAX_BYTES` in `TOPIC_IMAGE_TIMEOUT_MS`,
	 * the declared type PNG, JPEG or WebP, and the bytes' own signature the same type. A read: allowed in a
	 * read-only Helm too.
	 */
	async visualImage(slug: unknown, visualId: unknown): Promise<HelmResult<TopicVisualBytes>> {
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (!isVisualId(visualId)) return { error: 'Not a visual.', status: 400 }
		const requestBytes = this.options.requestBytes
		if (!requestBytes) return { error: 'This Helm cannot show topic images.', status: 503 }
		let response: TopicsBytesResponse
		try {
			response = await requestBytes(`/topics/${slug}/visuals/${visualId}/image`, {
				maxBytes: TOPIC_IMAGE_MAX_BYTES,
				timeoutMs: TOPIC_IMAGE_TIMEOUT_MS,
			})
		} catch (error) {
			return { error: plain(error instanceof Error ? error.message : String(error)) }
		}
		if ('error' in response) {
			if (response.status === undefined) return { error: TOPICS_UNREACHABLE }
			return { error: plain(response.error), status: response.status }
		}
		if (response.status < 200 || response.status > 299)
			return { error: `API error: ${response.status}`, status: response.status }
		const mime = (response.contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
		const type = IMAGE_TYPES[mime]
		if (type === undefined) return { error: 'The daemon sent something that is not an image Helm shows.', status: 502 }
		const bytes = response.bytes
		if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > TOPIC_IMAGE_MAX_BYTES)
			return { error: 'The daemon sent an unreadable image.', status: 502 }
		if (sniffTopicImage(bytes) !== type)
			return { error: 'The image bytes do not match the type the daemon declared.', status: 502 }
		return { data: { type, bytes } }
	}

	/** Hides (or shows again) a visual as Jakub (the control token; `by: 'Jakub'` is refused without it). */
	async setVisualHidden(slug: unknown, visualId: unknown, hidden: unknown): Promise<HelmResult<TopicVisual>> {
		if (this.options.readOnly)
			return { error: this.options.readOnlyError ?? 'This Helm cannot change topics.', status: 403 }
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (!isVisualId(visualId)) return { error: 'Not a visual.', status: 400 }
		if (typeof hidden !== 'boolean') return { error: 'Not a hide or show.', status: 400 }
		const result = await this.call<TopicVisual>('POST', `/topics/${slug}/visuals/${visualId}/hidden`, {
			hidden,
			by: 'Jakub',
		})
		void this.refresh()
		return result
	}

	/**
	 * Whether a `<webview>` may load this page: a URL main handed out in a topic detail that is still on the
	 * current embed allowlist (compared normalized, as the daemon stores it).
	 */
	isIssuedEmbed(url: unknown): boolean {
		const page = embeddablePageUrl(url, this.currentEmbedHosts())
		return page !== null && this.issuedEmbeds.has(page)
	}

	/** Whether a frame of an embedded page may load from this host (the current allowlist). */
	isEmbedHost(host: string): boolean {
		return embedHostAllowed(host, this.currentEmbedHosts())
	}

	/** The embed allowlist as last read from the daemon (the built-in hosts only before the first read). */
	currentEmbedHosts(): string[] {
		return this.embedHosts ?? []
	}

	async answer(slug: unknown, questionId: unknown, text: unknown): Promise<HelmResult<TopicQuestion>> {
		if (this.options.readOnly)
			return { error: this.options.readOnlyError ?? 'This Helm cannot change topics.', status: 403 }
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (typeof questionId !== 'number' || !Number.isSafeInteger(questionId) || questionId <= 0)
			return { error: 'Not a question.', status: 400 }
		if (typeof text !== 'string' || text.trim() === '') return { error: 'The answer is empty.', status: 400 }
		if (text.length > ANSWER_MAX) return { error: `At most ${ANSWER_MAX} characters.`, status: 400 }
		const result = await this.call<TopicQuestion>('POST', `/topics/${slug}/questions/${questionId}/answer`, { text })
		void this.refresh()
		return result
	}

	/**
	 * Closes, pauses or reopens a topic as Jakub (the control token makes the daemon write it as his).
	 * `from` is the status the page showed: the daemon refuses (409) when the topic moved meanwhile. `dropOpen`
	 * (closing only): the open questions the page showed, dropped with the close; the daemon refuses a close
	 * that would leave any other open question behind.
	 */
	async setStatus(
		slug: unknown,
		status: unknown,
		from: unknown,
		dropOpen: unknown = null,
	): Promise<HelmResult<TopicDetail>> {
		if (this.options.readOnly)
			return { error: this.options.readOnlyError ?? 'This Helm cannot change topics.', status: 403 }
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (!isStatus(status) || !isStatus(from) || status === from) return { error: 'Not a status change.', status: 400 }
		if (dropOpen !== null && dropOpen !== undefined && (status !== 'done' || !isQuestionIds(dropOpen)))
			return { error: 'Not questions to drop.', status: 400 }
		const result = await this.call<TopicDetail>('POST', `/topics/${slug}`, {
			status,
			expectStatus: from,
			...(dropOpen ? { dropOpen } : {}),
		})
		void this.refresh()
		return result
	}

	/**
	 * Snoozes a topic as Jakub: paused until `until` (an ISO time; null = paused with no date). The daemon
	 * checks the time (later than now, at most a year); `from` as for setStatus.
	 */
	async snooze(slug: unknown, until: unknown, from: unknown): Promise<HelmResult<TopicDetail>> {
		if (this.options.readOnly)
			return { error: this.options.readOnlyError ?? 'This Helm cannot change topics.', status: 403 }
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (!isStatus(from) || from === 'done') return { error: 'Not a snooze.', status: 400 }
		if (until !== null && (typeof until !== 'string' || until.length > 40 || !Number.isFinite(Date.parse(until))))
			return { error: 'Not a time.', status: 400 }
		const result = await this.call<TopicDetail>('POST', `/topics/${slug}`, {
			status: 'paused',
			until,
			expectStatus: from,
		})
		void this.refresh()
		return result
	}

	/**
	 * Jakub writes what should happen on a topic: a history note (`topic.note`) or a decision
	 * (`topic.decision`), recorded as his (the control token). The dispatcher wakes on either event.
	 */
	async write(slug: unknown, text: unknown, as: unknown): Promise<HelmResult<TopicWriteResult>> {
		if (this.options.readOnly)
			return { error: this.options.readOnlyError ?? 'This Helm cannot change topics.', status: 403 }
		if (typeof slug !== 'string' || !SLUG.test(slug)) return { error: 'Not a topic.', status: 400 }
		if (!isTopicWriteKind(as)) return { error: 'Not a note or a decision.', status: 400 }
		if (typeof text !== 'string') return { error: 'Nothing written.', status: 400 }
		// The daemon would cut longer text with "…" without saying so: refuse it here instead. What goes is the text the
		// store keeps (marks, controls, trailing spaces and blank runs already folded), so the daemon's own length check
		// sees what the refusal measured.
		const refused = topicWriteRefusal(text, as)
		if (refused !== null) return { error: refused || 'Nothing written.', status: 400 }
		const trimmed = topicKeptText(text).trim()
		const kind: TopicWriteAs = as
		// `by: 'Jakub'`: the control token makes the daemon write it as Jakub; without the token the daemon refuses the
		// name (400) instead of recording Jakub's words under the default author.
		const result: HelmResult<TopicWriteResult> =
			kind === 'note'
				? mapResult(
						await this.call<TopicEvent>('POST', `/topics/${slug}/log`, { text: trimmed, kind: 'note', by: 'Jakub' }),
						event => ({
							as: 'note',
							event,
						}),
					)
				: mapResult(
						await this.call<TopicDecision>('POST', `/topics/${slug}/decisions`, { text: trimmed, by: 'Jakub' }),
						decision => ({
							as: 'decision',
							decision,
						}),
					)
		void this.refresh()
		// No daemon status = no answer (timeout, dropped connection): it may have been recorded.
		if (result.error !== undefined && result.status === undefined) return { error: TOPIC_WRITE_UNCONFIRMED }
		return result
	}

	/**
	 * "Brief me": asks the dispatcher agent to explain the topic (topic-brief.ts). The column's dispatcher
	 * view is refreshed after it, so a target that turned out missing shows at once.
	 */
	async brief(slug: unknown): Promise<TopicBriefResult> {
		const result = await this.briefs.brief(slug)
		this.publishDispatcher()
		return result
	}

	/** Topics found by id, a question's number or words (the column's search); the daemon does the matching. */
	async find(query: unknown): Promise<HelmResult<TopicFindResult>> {
		if (typeof query !== 'string') return { error: 'Not a search.', status: 400 }
		const text = query.trim().slice(0, FIND_QUERY_MAX)
		if (text === '') return { data: { query: '', hits: [] } }
		return this.call<TopicFindResult>('GET', `/topics/find?q=${encodeURIComponent(text)}`)
	}

	async open(url: unknown): Promise<HelmResult<true>> {
		const safe = topicOpenableUrl(url)
		if (!safe) return { error: 'Only web and mail links open from Topics.', status: 400 }
		try {
			await this.options.openExternal(safe)
			return { data: true }
		} catch (error) {
			return { error: plain(error instanceof Error ? error.message : String(error)) }
		}
	}

	registerIpc(ipc: TopicsIpc): void {
		const refused = { error: 'This window cannot use Topics for the current profile.', status: 409 }
		ipc.on(TOPICS_IPC.setVisible, (event, visible, profileToken) => {
			if (!this.options.acceptsIpc(event.sender, profileToken)) return
			this.setVisible(event.sender, visible === true)
		})
		ipc.handle(TOPICS_IPC.subscribe, (event, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken)
				? this.getState()
				: { snapshot: null, error: refused.error, at: null },
		)
		ipc.handle(TOPICS_IPC.detail, (event, slug, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.detail(slug) : refused,
		)
		ipc.handle(TOPICS_IPC.answer, (event, slug, id, text, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.answer(slug, id, text) : refused,
		)
		ipc.handle(TOPICS_IPC.open, (event, url, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.open(url) : refused,
		)
		ipc.handle(TOPICS_IPC.setStatus, (event, slug, status, from, dropOpen, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.setStatus(slug, status, from, dropOpen) : refused,
		)
		ipc.handle(TOPICS_IPC.snooze, (event, slug, until, from, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.snooze(slug, until, from) : refused,
		)
		ipc.handle(TOPICS_IPC.write, (event, slug, text, as, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.write(slug, text, as) : refused,
		)
		ipc.handle(TOPICS_IPC.brief, (event, slug, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken)
				? this.brief(slug)
				: ({ ok: false, error: refused.error } satisfies TopicBriefResult),
		)
		ipc.handle(TOPICS_IPC.find, (event, query, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.find(query) : refused,
		)
		ipc.handle(TOPICS_IPC.visualImage, (event, slug, visualId, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.visualImage(slug, visualId) : refused,
		)
		ipc.handle(TOPICS_IPC.visualHidden, (event, slug, visualId, hidden, profileToken) =>
			this.options.acceptsIpc(event.sender, profileToken) ? this.setVisualHidden(slug, visualId, hidden) : refused,
		)
	}

	stop(): void {
		this.stopped = true
		this.clearTimer()
		this.visible.clear()
	}

	private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HelmResult<T>> {
		try {
			const result = await this.options.request<T>(method, path, body)
			if (result.data === undefined && result.status === undefined) return { error: TOPICS_UNREACHABLE }
			if (result.data !== undefined) return { data: result.data }
			return {
				error: plain(result.error ?? 'Request failed'),
				...(result.status === undefined ? {} : { status: result.status }),
			}
		} catch (error) {
			return { error: plain(error instanceof Error ? error.message : String(error)) }
		}
	}

	private async readLoop(): Promise<void> {
		do {
			this.again = false
			const previous = this.state
			// Closed topics too: the column folds them under "N closed" at the end of the list.
			const [result] = await Promise.all([
				this.call<TopicsSnapshot>('GET', '/topics?all=1'),
				this.briefs.readTarget(),
				this.readEmbedPolicy(false),
			])
			if (this.stopped) return
			const dispatcher = this.briefs.view()
			if (result.data !== undefined && isSnapshot(result.data))
				this.setState({ snapshot: result.data, error: null, at: this.now(), dispatcher })
			else
				this.setState({
					snapshot: previous.snapshot,
					error: result.data !== undefined ? 'Helm daemon sent unreadable topics.' : result.error,
					at: previous.at,
					dispatcher,
				})
		} while (this.again && !this.stopped)
	}

	/**
	 * Reads the embed allowlist (`GET /topics/embed-policy`) when forced (a detail read) or, from the poll, when
	 * older than `TOPIC_EMBED_POLICY_MS`; one read at a time. A failed read keeps the last list: it was the configuration a moment ago.
	 */
	private readEmbedPolicy(force: boolean): Promise<void> {
		if (this.embedPolicyRead) return this.embedPolicyRead
		// The poll keeps it fresh only while some page was handed out (nothing else asks the list).
		if (!force && (this.issuedEmbeds.size === 0 || this.now() - this.embedHostsAt < TOPIC_EMBED_POLICY_MS))
			return Promise.resolve()
		this.embedPolicyRead = this.call<{ hosts?: unknown }>('GET', '/topics/embed-policy')
			.then(result => {
				const hosts = result.data?.hosts
				if (!Array.isArray(hosts)) return
				const kept: string[] = []
				for (const raw of hosts) {
					if (kept.length >= EMBED_POLICY_HOSTS_MAX) break
					const entry = typeof raw === 'string' ? embedHostEntry(raw) : null
					if (entry !== null && !kept.includes(entry)) kept.push(entry)
				}
				this.embedHosts = kept
				this.embedHostsAt = this.now()
			})
			.finally(() => {
				this.embedPolicyRead = null
			})
		return this.embedPolicyRead
	}

	/** Records the page URLs of a detail read that pass the current allowlist (bounded; newest kept). */
	private issueEmbeds(detail: TopicDetail): void {
		const visuals: unknown = (detail as { visuals?: unknown }).visuals
		if (!Array.isArray(visuals)) return
		const hosts = this.currentEmbedHosts()
		for (const visual of visuals as Partial<TopicVisual>[]) {
			// The daemon's verdict counts too (it refuses its own port; topics/visuals.md §3).
			if (visual?.kind !== 'page' || visual.embeddable !== true) continue
			const page = embeddablePageUrl(visual.url, hosts)
			if (page === null) continue
			this.issuedEmbeds.delete(page)
			this.issuedEmbeds.add(page)
		}
		while (this.issuedEmbeds.size > TOPIC_ISSUED_EMBEDS_MAX) {
			const oldest = this.issuedEmbeds.values().next().value
			if (oldest === undefined) break
			this.issuedEmbeds.delete(oldest)
		}
	}

	/** The dispatcher view changed outside a poll (after a brief request): publish it now. */
	private publishDispatcher(): void {
		if (this.stopped) return
		this.setState({ ...this.state, dispatcher: this.briefs.view() })
	}

	private setState(state: TopicsBridgeState): void {
		this.state = state
		const comparable = JSON.stringify({ error: state.error, snapshot: state.snapshot, dispatcher: state.dispatcher })
		if (comparable === this.lastComparable) return
		this.lastComparable = comparable
		this.options.publish(state)
	}

	private schedule(): void {
		if (this.stopped || this.visible.size === 0 || this.timer !== null) return
		this.timer = this.timers.setTimeout(() => {
			this.timer = null
			void this.refresh()
		}, TOPICS_POLL_MS)
	}

	private clearTimer(): void {
		if (this.timer === null) return
		this.timers.clearTimeout(this.timer)
		this.timer = null
	}

	private watchDestroyed(sender: unknown): void {
		if (sender === null || typeof sender !== 'object' || this.watched.has(sender)) return
		const once = (sender as { once?(event: 'destroyed', listener: () => void): unknown }).once
		if (typeof once !== 'function') return
		this.watched.add(sender)
		once.call(sender, 'destroyed', () => this.forget(sender))
	}
}
