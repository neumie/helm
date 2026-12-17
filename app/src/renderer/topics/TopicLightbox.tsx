// The image lightbox of a topic page (docs/plans/topics/visuals.md §6): one image contained over the whole topic page,
// its label, who attached it and when, and ‹ › (← →) over every shown image of the page in page order. Esc, Close or
// a click beside the image closes it; Tab stays inside; focus goes back to the thumbnail that opened it.
import { useEffect, useId, useRef, useState } from 'react'
import type { TopicVisual } from '../../shared-helm'
import { Btn } from '../button'
import { IconBtn } from '../icon-button'
import { iconElement } from '../icons/Icon'
import { ICONS } from '../icons/icons'
import { age } from './model'
import { usePageOverlay } from './page-overlay'
import { useVisualImage } from './use-visual-image'
import { useTopicVisualsContext } from './visuals-context'
import { visualTitle } from './visuals-model'

const glyph = {
	previous: iconElement(ICONS.previous),
	next: iconElement(ICONS.next),
	close: iconElement(ICONS.close),
	hide: iconElement(ICONS.hide),
}

const FOCUSABLE = 'button:not([disabled]), [href], input, textarea, select, [tabindex]:not([tabindex="-1"])'

function LightboxImage({ visual }: { visual: TopicVisual }) {
	const { service, slug } = useTopicVisualsContext()
	const image = useVisualImage(service, slug, visual)
	const size = visual.image
	if (image.phase === 'ready')
		return <img className="topic-lightbox-img" src={image.url} alt={visualTitle(visual)} draggable={false} />
	return (
		<div
			className="topic-lightbox-placeholder"
			style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
			data-phase={image.phase}
		>
			{image.phase === 'error' ? (
				<p className="topic-visual-problem">
					Image not loaded.{' '}
					<Btn tone="quiet" sm onClick={image.retry}>
						Retry
					</Btn>
				</p>
			) : null}
		</div>
	)
}

export function TopicLightbox({
	images,
	start,
	onClose,
}: {
	/** Every shown image of the page, in page order. */
	images: readonly TopicVisual[]
	/** The image it opens at (its id). */
	start: number
	onClose(): void
}) {
	const { pageRef, now, setHidden } = useTopicVisualsContext()
	const [index, setIndex] = useState(() =>
		Math.max(
			0,
			images.findIndex(image => image.id === start),
		),
	)
	const [problem, setProblem] = useState<string | null>(null)
	const rootRef = useRef<HTMLDivElement>(null)
	const titleId = useId()
	usePageOverlay(pageRef, true)
	const count = images.length
	const visual = images[Math.min(index, count - 1)]
	const step = (by: number) => {
		if (count < 2) return
		setProblem(null)
		setIndex(current => (current + by + count) % count)
	}
	const stepRef = useRef(step)
	stepRef.current = step
	const closeRef2 = useRef(onClose)
	closeRef2.current = onClose
	// What opened it (the thumbnail), read while rendering: an effect that runs twice (StrictMode) would read the
	// lightbox's own Close the second time.
	const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null))

	useEffect(() => {
		rootRef.current?.querySelector<HTMLElement>('.topic-lightbox-close')?.focus({ preventScroll: true })
		/** The topic page it covers (the lightbox included); the left column and the rest of Helm are not covered. */
		const covered = (node: EventTarget | Element | null): boolean =>
			node === null || node === document.body || (node instanceof Node && (pageRef.current?.contains(node) ?? false))
		const onKey = (event: KeyboardEvent) => {
			// Keys typed elsewhere (the column's search field) are theirs.
			if (event.defaultPrevented || !covered(event.target)) return
			if (event.key === 'Escape') {
				event.preventDefault()
				event.stopPropagation()
				closeRef2.current()
			} else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
				event.preventDefault()
				event.stopPropagation()
				stepRef.current(event.key === 'ArrowLeft' ? -1 : 1)
			} else if (event.key === 'Tab') {
				const items = [...(rootRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])]
				const first = items[0]
				const last = items[items.length - 1]
				if (!first || !last) return
				const active = document.activeElement
				if (event.shiftKey && (active === first || !rootRef.current?.contains(active))) {
					event.preventDefault()
					last.focus()
				} else if (!event.shiftKey && (active === last || !rootRef.current?.contains(active))) {
					event.preventDefault()
					first.focus()
				}
			}
		}
		// Focus stays in the lightbox while it is on the page it covers: a live page behind it (an iframe or webview
		// of the same topic page) may focus itself while it loads, which would send ← → Esc to that page instead.
		// Focus Jakub moves out of the page (the column's search field) stays where he put it.
		const keep = () => {
			const active = document.activeElement
			if (!rootRef.current || rootRef.current.contains(active) || active === document.body) return
			if (active !== null && covered(active))
				rootRef.current.querySelector<HTMLElement>('.topic-lightbox-close')?.focus({ preventScroll: true })
		}
		const onBlur = () => requestAnimationFrame(keep)
		window.addEventListener('keydown', onKey, true)
		window.addEventListener('blur', onBlur)
		document.addEventListener('focusin', keep, true)
		return () => {
			window.removeEventListener('keydown', onKey, true)
			window.removeEventListener('blur', onBlur)
			document.removeEventListener('focusin', keep, true)
			// Back to the thumbnail, unless Jakub already put the keys somewhere else (outside the page).
			const active = document.activeElement
			const elsewhere = active !== null && active !== document.body && !covered(active)
			if (opener?.isConnected && !elsewhere) requestAnimationFrame(() => opener.focus({ preventScroll: true }))
		}
	}, [opener, pageRef])

	if (!visual) return null
	const hide = async () => {
		const result = await setHidden(visual, true)
		if (result) setProblem(result)
		else if (count <= 1) onClose()
	}
	const meta = [visual.by, age(visual.createdAt, now), count > 1 ? `${index + 1} of ${count}` : '']
		.filter(Boolean)
		.join(' · ')
	return (
		// biome-ignore lint/a11y/useSemanticElements: an overlay inside the topic page (it covers the page, not the window); a modal <dialog> would cover the terminals too
		<div ref={rootRef} className="topic-lightbox" role="dialog" aria-modal="true" aria-labelledby={titleId}>
			<div className="topic-lightbox-bar">
				<span className="topic-lightbox-title" id={titleId}>
					{visualTitle(visual)}
				</span>
				<span className="topic-lightbox-meta">{meta}</span>
				{problem ? <output className="topic-visual-problem">{problem}</output> : null}
				<span className="topic-live-fill" />
				<IconBtn label={`Hide: ${visualTitle(visual)}`} onClick={() => void hide()}>
					{glyph.hide}
				</IconBtn>
				<IconBtn label="Close" className="topic-lightbox-close" onClick={onClose}>
					{glyph.close}
				</IconBtn>
			</div>
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the keys are ← → and Esc on the dialog */}
			<div
				className="topic-lightbox-stage"
				onClick={event => {
					if (event.target === event.currentTarget) onClose()
				}}
			>
				{count > 1 ? (
					<IconBtn label="Previous image" className="topic-lightbox-step" onClick={() => step(-1)}>
						{glyph.previous}
					</IconBtn>
				) : null}
				<LightboxImage key={visual.id} visual={visual} />
				{count > 1 ? (
					<IconBtn label="Next image" className="topic-lightbox-step" onClick={() => step(1)}>
						{glyph.next}
					</IconBtn>
				) : null}
			</div>
		</div>
	)
}
