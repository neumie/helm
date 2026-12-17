// Covering the topic page (an expanded live page, the image lightbox): the page is the scroll container, so an overlay
// positioned in it would scroll away with its content. While one is open the page stops scrolling and the overlay sits
// at the scroll offset it had (`--topic-overlay-top`), exactly over the visible page. CSS only moves the overlay: an
// expanded frame stays where it is in the DOM (moving a frame reloads it).
import { type RefObject, useLayoutEffect } from 'react'

const open = new WeakMap<HTMLElement, number>()

function enter(page: HTMLElement): void {
	const count = open.get(page) ?? 0
	if (count === 0) {
		page.style.setProperty('--topic-overlay-top', `${page.scrollTop}px`)
		page.dataset.overlay = 'true'
	}
	open.set(page, count + 1)
}

function leave(page: HTMLElement): void {
	const count = (open.get(page) ?? 1) - 1
	open.set(page, count)
	if (count > 0) return
	delete page.dataset.overlay
	page.style.removeProperty('--topic-overlay-top')
}

/** While `active`, the topic page holds still under an overlay (topics.css `.topics-page[data-overlay]`). */
export function usePageOverlay(pageRef: RefObject<HTMLElement | null>, active: boolean): void {
	useLayoutEffect(() => {
		const page = pageRef.current
		if (!active || !page) return
		enter(page)
		return () => leave(page)
	}, [pageRef, active])
}
