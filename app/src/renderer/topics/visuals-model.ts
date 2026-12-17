// Pure helpers for a topic's visuals on the desktop page (docs/plans/topics/visuals.md §6): which are shown where,
// their one-line names and the honest sentences a live page says when it cannot show. No DOM, no React.
import { questionIdLabel } from '../../../../src/topics/topic-id.js'
import type { TopicVisual } from '../../shared-helm'

/** A page's host as written (`localhost:6006`), '' when it has no parsable URL. */
export function visualHost(url: string | null): string {
	if (!url) return ''
	try {
		return new URL(url).host
	} catch {
		return ''
	}
}

/** What a visual is called on one line: its label, else a page's host, else "Image" / "Live page". */
export function visualTitle(visual: TopicVisual): string {
	if (visual.label.trim() !== '') return visual.label
	if (visual.kind === 'page') return visualHost(visual.url) || 'Live page'
	return 'Image'
}

/** A page Helm can show live here: on the embed list now, with a URL. */
export function livePage(visual: TopicVisual): boolean {
	return visual.kind === 'page' && visual.embeddable && visual.url !== null
}

export interface VisualGroups {
	/** Every shown visual, newest first (the daemon's order). */
	shown: TopicVisual[]
	/** Hidden by hand or replaced, newest first. */
	hidden: TopicVisual[]
	/** Shown visuals of a question that is on the page, by question id, newest first. */
	byQuestion: Map<number, TopicVisual[]>
	/** Shown visuals of the topic, plus those of a question that is not on the page (answered meanwhile). */
	topic: TopicVisual[]
}

/** Splits a detail's visuals: a question's go with it when it is on the page, the rest are the topic's. */
export function groupVisuals(visuals: readonly TopicVisual[], onPage: ReadonlySet<number>): VisualGroups {
	const shown = visuals.filter(visual => visual.hiddenAt === null)
	const hidden = visuals.filter(visual => visual.hiddenAt !== null)
	const byQuestion = new Map<number, TopicVisual[]>()
	const topic: TopicVisual[] = []
	for (const visual of shown) {
		if (visual.questionId !== null && onPage.has(visual.questionId)) {
			const list = byQuestion.get(visual.questionId) ?? []
			list.push(visual)
			byQuestion.set(visual.questionId, list)
		} else topic.push(visual)
	}
	return { shown, hidden, byQuestion, topic }
}

/** How many hidden visuals a topic detail carries at most (`TOPIC_LIMITS.hiddenVisualsShown`; more exist beyond). */
export const HIDDEN_VISUALS_SHOWN = 30

/** `3 hidden`; `30+ hidden` when the detail holds as many as it carries (there may be more). */
export const hiddenLabel = (count: number, more = false): string => `${count}${more ? '+' : ''} hidden`

/** Why a hidden visual is folded away. */
export function hiddenWhy(visual: TopicVisual): string {
	return visual.replacedBy !== null ? `replaced by #${visual.replacedBy}` : 'hidden'
}

export const loadingSentence = (host: string): string => `Loading ${host || 'the page'}…`

export const unreachableSentence = (host: string): string =>
	`Not reachable: nothing answers at ${host || 'this address'}. Is it running?`

export const notEmbeddedSentence = (host: string): string =>
	`Not embedded: ${host || 'this host'} is not on the embed list (Settings → Topics)`

/** "Open image: Login screen", the name of a thumbnail button. */
export const openImageName = (visual: TopicVisual): string => `Open image: ${visualTitle(visual)}`

/** "Open live page: localhost:6006". */
export const openPageName = (visual: TopicVisual): string => `Open live page: ${visualTitle(visual)}`

/** A question's visuals as the tag a topic-level row carries when its question is not on the page. */
export const questionTag = (visual: TopicVisual): string =>
	visual.questionId === null ? '' : questionIdLabel(visual.questionId)
