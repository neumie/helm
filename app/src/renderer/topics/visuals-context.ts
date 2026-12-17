// What every visual on one topic page shares (TopicVisuals.tsx provides it per open topic): the service and slug to
// read images and hide visuals with, how live pages are shown, the page element overlays cover, and the page-level
// actions (open the lightbox at an image, open a page expanded over the topic page).
import { type RefObject, createContext, useContext } from 'react'
import type { TopicVisual } from '../../shared-helm'
import type { TopicsService } from './services'

export interface TopicVisualsContextValue {
	service: TopicsService
	slug: string
	now: number
	/** `webview` in the app, `iframe` in Storybook and browser tests (TopicsService.embedFrame). */
	mode: TopicsService['embedFrame']
	/** Opens a URL in the browser (main checks it again). */
	open(url: string): void
	/** The topic page (the scroll container overlays cover). */
	pageRef: RefObject<HTMLElement | null>
	onEmbedEscape(listener: () => void): () => void
	/** Review fixtures only: every live page shows its unreachable state at once. */
	unreachablePages: boolean
	/** Hides (or shows again) a visual as Jakub; resolves to the problem, or null. */
	setHidden(visual: TopicVisual, hidden: boolean): Promise<string | null>
	/** The last hide/show problem per visual (shown quietly beside it). */
	problems: ReadonlyMap<number, string>
	/** The image lightbox at this image (its order: every shown image thumbnail on the page). */
	openImage(visual: TopicVisual): void
	/** A live page expanded over the topic page (mounted for as long as it is open). */
	openPage(visual: TopicVisual): void
}

export const TopicVisualsContext = createContext<TopicVisualsContextValue | null>(null)

export function useTopicVisualsContext(): TopicVisualsContextValue {
	const value = useContext(TopicVisualsContext)
	if (!value) throw new Error('A topic visual outside its topic page')
	return value
}
