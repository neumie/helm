// What the Topics column reads and does, as an injected service: production wraps the preload bridge
// (window.helm.topics); stories and browser tests pass the in-memory fixture (topics-fixtures.ts).
import type { TopicsApi, TopicsBridgeState } from '../../shared'
import type { HelmResult, TopicDetail, TopicQuestion, TopicStatus } from '../../shared-helm'

export interface TopicsService {
	getState(): TopicsBridgeState
	subscribe(listener: () => void): () => void
	/** The column is (not) on screen: main reads the daemon only while it is. */
	setVisible(visible: boolean): void
	detail(slug: string): Promise<HelmResult<TopicDetail>>
	answer(slug: string, questionId: number, text: string): Promise<HelmResult<TopicQuestion>>
	open(url: string): Promise<HelmResult<true>>
	/** Close, pause or reopen as Jakub; `from` = the status shown (refused when it moved meanwhile). */
	setStatus(slug: string, status: TopicStatus, from: TopicStatus): Promise<HelmResult<TopicDetail>>
	/** Snooze as Jakub: paused until `until` (null = no date); `from` as for setStatus. */
	snooze(slug: string, until: string | null, from: TopicStatus): Promise<HelmResult<TopicDetail>>
}

const INITIAL: TopicsBridgeState = { snapshot: null, error: null, at: null }

const failure = (error: unknown): { error: string } => ({
	error: error instanceof Error ? error.message : String(error),
})

export function createTopicsService(api: TopicsApi): TopicsService & { dispose(): void } {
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
		setStatus: (slug, status, from) => api.setStatus(slug, status, from).catch(failure),
		snooze: (slug, until, from) => api.snooze(slug, until, from).catch(failure),
		dispose: unsubscribe,
	}
}
