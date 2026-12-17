// The Topics column's main-process side: reads `/api/topics` only while some window shows the
// column (every 5 s, single flight, pushes only on change), reads one topic on demand, saves
// Jakub's answer to a topic question (the daemon request carries the local control token, so it is
// recorded as Jakub's and closes the question's Signals ask), writes his own note or decision on a topic (what should
// happen; the dispatcher wakes on its live event), closes/pauses/reopens a topic as his, and opens a topic's links in the
// browser: its pull requests and the http(s)/mailto links written in its Markdown text. No Okena, no process, no file access. A side-by-side (read-only) Helm refuses every write.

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
	TopicQuestion,
	TopicStatus,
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

function mapResult<T, U>(result: HelmResult<T>, map: (data: T) => U): HelmResult<U> {
	if (result.data !== undefined) return { data: map(result.data) }
	return { error: result.error ?? 'Request failed', ...(result.status === undefined ? {} : { status: result.status }) }
}

export type TopicsRequest = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => Promise<HelmResult<T>>

export interface TopicsTimers {
	setTimeout(callback: () => void, ms: number): unknown
	clearTimeout(handle: unknown): void
}

export interface TopicsMainOptions {
	/** Daemon `/api` request (createSignalsDaemonRequest: control token on writes, read-only refusal). */
	request: TopicsRequest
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
		return this.call<TopicDetail>('GET', `/topics/${slug}`)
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
			const [result] = await Promise.all([this.call<TopicsSnapshot>('GET', '/topics?all=1'), this.briefs.readTarget()])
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
