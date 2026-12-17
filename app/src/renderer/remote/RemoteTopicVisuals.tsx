// A topic's visuals on the phone (docs/plans/topics/visuals.md §7, docs/remote/topics-v1.md; D47 phone variants in
// topic-visuals-layout.ts): images agents attached, shown from `blob:` URLs the controller made from bytes the host
// checked (never a path, never Cache Storage), and live pages, which the phone only links (a page on the Mac's
// loopback has no link: "Live page on the Mac"). A tap opens an image full screen in a native modal <dialog>
// (swipe or arrows, Escape or Close). No history entry: Back still leaves the topic, as before.
import { type PointerEvent, useLayoutEffect, useRef } from 'react'
import type { RemoteTopicDetail, RemoteTopicVisual } from '../../../../src/remote/topics-protocol.js'
import { Btn } from '../button.js'
import { iconElement } from '../icons/Icon.js'
import { ICONS } from '../icons/icons.js'
import { GLYPH, IconBtn } from '../sidebar/ui.js'
import type { RemoteTopicVisualsLayout } from './topic-visuals-layout.js'
import { type TopicImage, topicVisualKey } from './topics-controller.js'

const PREVIOUS = iconElement(ICONS.previous)
const NEXT = iconElement(ICONS.next)
const GLOBE = iconElement(ICONS.globe)

type Images = ReadonlyMap<string, TopicImage>
export type RemoteImageVisual = RemoteTopicVisual & { kind: 'image' }

/** Opens the viewer on `items[index]`; `opener` gets focus back when it closes. */
export type OpenVisual = (items: RemoteImageVisual[], index: number, opener: HTMLElement) => void

const isImage = (visual: RemoteTopicVisual): visual is RemoteImageVisual => visual.kind === 'image'

/**
 * The topic's own visuals and each shown question's (a visual tied to a question the page does not show, answered
 * meanwhile, belongs to the topic), in the order the host sent them (newest first).
 */
export function splitRemoteTopicVisuals(topic: RemoteTopicDetail): {
	topic: RemoteTopicVisual[]
	byQuestion: ReadonlyMap<number, RemoteTopicVisual[]>
} {
	const shown = new Set(topic.questions.map(question => question.id))
	const own: RemoteTopicVisual[] = []
	const byQuestion = new Map<number, RemoteTopicVisual[]>()
	for (const visual of topic.visuals ?? []) {
		if (visual.question !== undefined && shown.has(visual.question)) {
			const list = byQuestion.get(visual.question) ?? []
			list.push(visual)
			byQuestion.set(visual.question, list)
		} else own.push(visual)
	}
	return { topic: own, byQuestion }
}

const imageLabel = (visual: RemoteTopicVisual): string => visual.label || 'Image'

function host(url: string): string {
	try {
		return new URL(url).host
	} catch {
		return ''
	}
}

function Thumb({
	slug,
	visual,
	images,
	size,
	onOpen,
	onRetry,
}: {
	slug: string
	visual: RemoteImageVisual
	images: Images
	size: 'grid' | 'strip' | 'small'
	onOpen: (opener: HTMLElement) => void
	onRetry: (key: string) => void
}) {
	const key = topicVisualKey(slug, visual)
	const image = images.get(key)
	const label = imageLabel(visual)
	const failed = image?.status === 'failed'
	return (
		<button
			type="button"
			className={`remote-topic-thumb remote-topic-thumb-${size}`}
			data-visual={visual.id}
			data-image={image?.status ?? 'loading'}
			aria-label={failed ? `${label}: not loaded. Retry` : label}
			title={label}
			onClick={event => (failed ? onRetry(key) : onOpen(event.currentTarget))}
		>
			<span className="remote-topic-thumb-frame">
				{image?.status === 'ready' && image.url ? (
					<img src={image.url} alt="" draggable={false} />
				) : (
					<span className="remote-topic-thumb-state">{failed ? 'Retry' : 'Loading…'}</span>
				)}
			</span>
			{size === 'small' ? null : (
				<span className="remote-topic-thumb-label" aria-hidden="true">
					{label}
				</span>
			)}
		</button>
	)
}

function PageRows({ pages }: { pages: readonly RemoteTopicVisual[] }) {
	if (pages.length === 0) return null
	return (
		<ul className="remote-topic-pages" aria-label="Live pages">
			{pages.map(page => (
				<li key={page.id} className="remote-topic-pages-item" data-visual={page.id}>
					<span className="remote-topic-pages-glyph" aria-hidden="true">
						{GLOBE}
					</span>
					{page.url ? (
						<a
							className="remote-topic-pages-label"
							href={page.url}
							target="_blank"
							rel="noopener noreferrer"
							title={page.url}
						>
							{page.label || host(page.url)}
						</a>
					) : (
						<span className="remote-topic-pages-label">{page.label || 'Live page'}</span>
					)}
					<span className="remote-topic-pages-detail">{page.url ? host(page.url) : 'Live page on the Mac'}</span>
				</li>
			))}
		</ul>
	)
}

/** The page's "Visuals" section: the topic's own images (grid or strip) and live pages. */
export function RemoteTopicVisuals({
	slug,
	visuals,
	images,
	layout,
	onOpen,
	onRetry,
}: {
	slug: string
	visuals: readonly RemoteTopicVisual[]
	images: Images
	layout: RemoteTopicVisualsLayout
	onOpen: OpenVisual
	onRetry: (key: string) => void
}) {
	if (visuals.length === 0) return null
	const shots = visuals.filter(isImage)
	const pages = visuals.filter(visual => visual.kind === 'page')
	return (
		<section className="remote-topic-block remote-topic-visuals" aria-label="Visuals" data-layout={layout}>
			<h3 className="remote-section-heading">
				Visuals <span className="remote-topic-count">{visuals.length}</span>
			</h3>
			{shots.length > 0 && (
				<ul
					className={layout === 'strip' ? 'remote-topic-visual-strip' : 'remote-topic-visual-grid'}
					aria-label="Images"
				>
					{shots.map((visual, index) => (
						<li key={visual.id}>
							<Thumb
								slug={slug}
								visual={visual}
								images={images}
								size={layout}
								onOpen={opener => onOpen(shots, index, opener)}
								onRetry={onRetry}
							/>
						</li>
					))}
				</ul>
			)}
			<PageRows pages={pages} />
		</section>
	)
}

/** A question's own visuals, under its text: small thumbnails and its live pages. */
export function RemoteQuestionVisuals({
	slug,
	visuals,
	images,
	onOpen,
	onRetry,
}: {
	slug: string
	visuals: readonly RemoteTopicVisual[] | undefined
	images: Images
	onOpen: OpenVisual
	onRetry: (key: string) => void
}) {
	if (!visuals || visuals.length === 0) return null
	const shots = visuals.filter(isImage)
	const pages = visuals.filter(visual => visual.kind === 'page')
	return (
		<div className="remote-topic-question-visuals">
			{shots.length > 0 && (
				<ul className="remote-topic-visual-row" aria-label="Images for this question">
					{shots.map((visual, index) => (
						<li key={visual.id}>
							<Thumb
								slug={slug}
								visual={visual}
								images={images}
								size="small"
								onOpen={opener => onOpen(shots, index, opener)}
								onRetry={onRetry}
							/>
						</li>
					))}
				</ul>
			)}
			<PageRows pages={pages} />
		</div>
	)
}

/** A horizontal swipe this far (CSS px) moves to the next or previous image. */
const SWIPE = 48

/**
 * One image full screen in a native modal dialog (its own focus scope; the page behind is inert). Arrows, a swipe
 * or ←/→ move through `items` (wrapping), Escape or Close leave; the caller returns focus to the opener.
 */
export function RemoteTopicLightbox({
	slug,
	items,
	index,
	images,
	onIndex,
	onClose,
	onRetry,
}: {
	slug: string
	items: readonly RemoteImageVisual[]
	index: number
	images: Images
	onIndex: (index: number) => void
	onClose: () => void
	onRetry: (key: string) => void
}) {
	const dialog = useRef<HTMLDialogElement>(null)
	const swipe = useRef<{ x: number; y: number; id: number } | null>(null)
	const visual = items[index] ?? items[0]
	useLayoutEffect(() => {
		const element = dialog.current
		if (!element) return
		if (!element.open) {
			if (typeof element.showModal === 'function') element.showModal()
			else element.setAttribute('open', '')
		}
		element.querySelector<HTMLButtonElement>('.remote-topic-lightbox-close')?.focus()
		return () => {
			if (element.open && typeof element.close === 'function') element.close()
		}
	}, [])
	if (!visual) return null
	const key = topicVisualKey(slug, visual)
	const image = images.get(key)
	const label = imageLabel(visual)
	const many = items.length > 1
	const step = (by: number) => {
		if (many) onIndex((index + by + items.length) % items.length)
	}
	const down = (event: PointerEvent<HTMLDivElement>) => {
		if (event.isPrimary) swipe.current = { x: event.clientX, y: event.clientY, id: event.pointerId }
	}
	const up = (event: PointerEvent<HTMLDivElement>) => {
		const start = swipe.current
		swipe.current = null
		if (!start || start.id !== event.pointerId) return
		const dx = event.clientX - start.x
		const dy = event.clientY - start.y
		if (Math.abs(dx) >= SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1)
	}
	return (
		<dialog
			ref={dialog}
			className="remote-topic-lightbox"
			aria-label={label}
			onCancel={event => {
				event.preventDefault()
				onClose()
			}}
			onKeyDown={event => {
				if (event.key === 'ArrowRight') step(1)
				else if (event.key === 'ArrowLeft') step(-1)
				else return
				event.preventDefault()
			}}
		>
			<div className="remote-topic-lightbox-bar">
				<p className="remote-topic-lightbox-title">
					<span className="remote-topic-lightbox-label">{label}</span>
					{many && (
						<span className="remote-topic-lightbox-count">
							{index + 1} of {items.length}
						</span>
					)}
				</p>
				<IconBtn className="remote-topic-lightbox-close" label="Close" onClick={onClose}>
					{GLYPH.close}
				</IconBtn>
			</div>
			<div
				className="remote-topic-lightbox-stage"
				data-image={image?.status ?? 'loading'}
				onPointerDown={down}
				onPointerUp={up}
				onPointerCancel={() => {
					swipe.current = null
				}}
			>
				{image?.status === 'ready' && image.url ? (
					<img src={image.url} alt={label} draggable={false} width={visual.width} height={visual.height} />
				) : image?.status === 'failed' ? (
					<p className="remote-note">
						This image could not be loaded.{' '}
						<Btn tone="ghost" sm onClick={() => onRetry(key)}>
							Retry
						</Btn>
					</p>
				) : (
					<p className="remote-note">Loading the image…</p>
				)}
			</div>
			{many && (
				<div className="remote-topic-lightbox-nav">
					<IconBtn label="Previous image" onClick={() => step(-1)}>
						{PREVIOUS}
					</IconBtn>
					<IconBtn label="Next image" onClick={() => step(1)}>
						{NEXT}
					</IconBtn>
				</div>
			)}
		</dialog>
	)
}
