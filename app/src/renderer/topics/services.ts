import { TOPIC_WRITE_UNCONFIRMED } from '../../../../src/topics/write-rules.js'
// What the Topics column reads and does, as an injected service: production wraps the preload bridge
// (window.helm.topics); stories and browser tests pass the in-memory fixture (topics-fixtures.ts).
import type {
	AgentDockApi,
	TopicBriefResult,
	TopicVisualBytes,
	TopicWriteAs,
	TopicWriteResult,
	TopicsApi,
	TopicsBridgeState,
} from '../../shared'
import type {
	HelmResult,
	TopicDetail,
	TopicFindResult,
	TopicQuestion,
	TopicStatus,
	TopicVisual,
	TopicWorktreeTerminal,
} from '../../shared-helm'

/** "Show in Okena": done, or why not (one quiet line under the worktree). */
export type TopicRevealResult = { ok: true; note?: string } | { ok: false; detail: string }

export interface TopicsService {
	getState(): TopicsBridgeState
	subscribe(listener: () => void): () => void
	/** The column is (not) on screen: main reads the daemon only while it is. */
	setVisible(visible: boolean): void
	detail(slug: string): Promise<HelmResult<TopicDetail>>
	answer(slug: string, questionId: number, text: string): Promise<HelmResult<TopicQuestion>>
	open(url: string): Promise<HelmResult<true>>
	/** Close, pause or reopen as Jakub; `from` = the status shown (refused when it moved meanwhile). */
	setStatus(slug: string, status: TopicStatus, from: TopicStatus, dropOpen?: number[]): Promise<HelmResult<TopicDetail>>
	/** Snooze as Jakub: paused until `until` (null = no date); `from` as for setStatus. */
	snooze(slug: string, until: string | null, from: TopicStatus): Promise<HelmResult<TopicDetail>>
	/** Jakub writes what should happen: a history note (`topic.note`) or a decision (`topic.decision`). */
	write(slug: string, text: string, as: TopicWriteAs): Promise<HelmResult<TopicWriteResult>>
	/** Focus a worktree agent's Okena terminal and raise Okena (the agent dock's reveal: focus only, never input). */
	reveal(terminal: TopicWorktreeTerminal): Promise<TopicRevealResult>
	/** "Brief me": ask the dispatcher agent for a brief on the topic (typed into its terminal by main). */
	brief(slug: string): Promise<TopicBriefResult>
	/** Topics found by id (HELM·7), a question's number (Q187) or words, best first (the column's search). */
	find(query: string): Promise<HelmResult<TopicFindResult>>
	/** An image visual's bytes, for a `blob:` URL the caller owns (and revokes). */
	visualImage(slug: string, visualId: number): Promise<HelmResult<TopicVisualBytes>>
	/** Hide (or show again) a visual as Jakub. */
	setVisualHidden(slug: string, visualId: number, hidden: boolean): Promise<HelmResult<TopicVisual>>
	/**
	 * What shows a live page: Electron's `<webview>` in the app (main hardens it, app/src/topic-embed.ts), a
	 * plain `<iframe>` in Storybook and browser tests (no webview there).
	 */
	embedFrame: 'webview' | 'iframe'
	/** Escape pressed inside an embedded live page (the app only; the keys come back to the page). */
	onEmbedEscape(listener: () => void): () => void
}

/** A rejected brief invoke says nothing about whether main typed it. */
export const BRIEF_NOT_CONFIRMED = 'Not confirmed: check the dispatcher’s terminal before asking again.'

/** Without the agent dock (a run with it off) nothing can focus Okena. */
export const REVEAL_UNAVAILABLE = 'Okena terminals cannot be shown in this run.'

const INITIAL: TopicsBridgeState = { snapshot: null, error: null, at: null }

const failure = (error: unknown): { error: string } => ({
	error: error instanceof Error ? error.message : String(error),
})

export function createTopicsService(
	api: TopicsApi,
	dock?: Pick<AgentDockApi, 'reveal'>,
): TopicsService & { dispose(): void } {
	let state = INITIAL
	const listeners = new Set<() => void>()
	const set = (next: TopicsBridgeState) => {
		state = next
		for (const listener of listeners) listener()
	}
	const unsubscribe = api.onSnapshot(set)
	void api
		.subscribe()
		.then(set)
		.catch(error => set({ ...state, error: failure(error).error }))
	return {
		getState: () => state,
		subscribe(listener) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		setVisible: visible => api.setVisible(visible),
		detail: slug => api.detail(slug).catch(failure),
		answer: (slug, id, text) => api.answer(slug, id, text).catch(failure),
		open: url => api.open(url).catch(failure),
		setStatus: (slug, status, from, dropOpen) => api.setStatus(slug, status, from, dropOpen).catch(failure),
		snooze: (slug, until, from) => api.snooze(slug, until, from).catch(failure),
		// A rejected invoke says nothing about whether main sent it: never a plain "not sent".
		find: query => api.find(query).catch(failure),
		write: (slug, text, as) => api.write(slug, text, as).catch(() => ({ error: TOPIC_WRITE_UNCONFIRMED })),
		brief: slug => api.brief(slug).catch(() => ({ ok: false, error: BRIEF_NOT_CONFIRMED, uncertain: true })),
		visualImage: (slug, id) => api.visualImage(slug, id).catch(failure),
		setVisualHidden: (slug, id, hidden) => api.setVisualHidden(slug, id, hidden).catch(failure),
		embedFrame: 'webview',
		onEmbedEscape: listener => api.onEmbedEscape(listener),
		reveal: async terminal => {
			if (!dock) return { ok: false, detail: REVEAL_UNAVAILABLE }
			try {
				// The dock's session key: `<okena profile>:<terminal id>`; main re-reads Okena before focusing.
				const result = await dock.reveal(`${terminal.profile}:${terminal.id}`)
				return result.ok ? (result.note ? { ok: true, note: result.note } : { ok: true }) : result
			} catch (error) {
				return { ok: false, detail: failure(error).error }
			}
		},
		dispose: unsubscribe,
	}
}
