// A topic's visuals on its desktop page (docs/plans/topics/visuals.md §6, §9 ruling 147): images agents attached
// (shown through `blob:` URLs main reads from the daemon) and live pages (a <webview> in the app, an <iframe> in
// Storybook). A question's visuals sit beside it (two columns on a wide page, under it on a narrow one): images as
// thumbnails, live pages as small inert previews a click expands. The topic's own visuals are a compact list after
// For you; a page there opens only expanded. Shared by both: the image lightbox (TopicLightbox.tsx), a live page
// expanded over the whole topic page without moving its frame (TopicLiveFrame.tsx), hidden and replaced visuals
// folded under "N hidden" with Show again, and Hide on each of the topic's own.
import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import type { TopicDetail, TopicVisual } from '../../shared-helm'
import { IconBtn } from '../icon-button'
import { iconElement } from '../icons/Icon'
import { ICONS } from '../icons/icons'
import { GLYPH } from '../sidebar/ui'
import { TopicLightbox } from './TopicLightbox'
import { TopicLiveFrame } from './TopicLiveFrame'
import { age } from './model'
import type { TopicsService } from './services'
import { type VisualImageState, useVisualImage } from './use-visual-image'
import { TopicVisualsContext, type TopicVisualsContextValue, useTopicVisualsContext } from './visuals-context'
import {
	HIDDEN_VISUALS_SHOWN,
	type VisualGroups,
	groupVisuals,
	hiddenLabel,
	hiddenWhy,
	livePage,
	notEmbeddedSentence,
	openImageName,
	openPageName,
	questionTag,
	visualHost,
	visualTitle,
} from './visuals-model'

const glyph = {
	photo: iconElement(ICONS.photo),
	globe: iconElement(ICONS.globe),
	hide: iconElement(ICONS.hide),
	external: iconElement(ICONS.external),
}

/**
 * An image, or its quiet placeholder sized by the image's own aspect while it loads, or "Image not loaded" (in a
 * 56×42 list thumbnail only the photo glyph: the sentence would not fit; the button's name says it).
 */
function VisualImageBox({
	visual,
	image,
	compact = false,
}: {
	visual: TopicVisual
	image: VisualImageState
	compact?: boolean
}) {
	const size = visual.image
	return (
		<span
			className="topic-visual-img-box"
			data-phase={image.phase}
			style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
		>
			{image.phase === 'ready' ? (
				<img className="topic-visual-img" src={image.url} alt="" draggable={false} />
			) : image.phase === 'error' ? (
				<span className="topic-visual-img-problem" data-compact={compact || undefined}>
					{compact ? glyph.photo : 'Image not loaded'}
				</span>
			) : null}
		</span>
	)
}

/** Retry beside an image that did not load (outside the thumbnail button: a button inside a button is invalid). */
function ImageRetry({ visual }: { visual: TopicVisual }) {
	return visual.kind === 'image' && visual.image ? <ImageRetryButton visual={visual} /> : null
}

function ImageRetryButton({ visual }: { visual: TopicVisual }) {
	const { service, slug } = useTopicVisualsContext()
	const image = useVisualImage(service, slug, visual)
	if (image.phase !== 'error') return null
	return (
		<button type="button" className="topics-inline-btn topic-visual-retry" onClick={image.retry}>
			Retry
		</button>
	)
}

/** A thumbnail that opens the lightbox; `data-visual-thumb` puts it in the lightbox's page order. */
function ImageThumb({ visual, className, compact }: { visual: TopicVisual; className?: string; compact?: boolean }) {
	const { openImage, service, slug } = useTopicVisualsContext()
	const image = useVisualImage(service, slug, visual)
	const notLoaded = image.phase === 'error' ? ' (not loaded)' : ''
	return (
		<button
			type="button"
			className={`topic-visual-thumb${className ? ` ${className}` : ''}`}
			data-visual-thumb={visual.id}
			aria-label={`${openImageName(visual)}${notLoaded}`}
			title={`${visualTitle(visual)}${notLoaded ? ': image not loaded' : ''}`}
			onClick={() => openImage(visual)}
		>
			<VisualImageBox visual={visual} image={image} {...(compact ? { compact } : {})} />
		</button>
	)
}

function HideButton({ visual, className }: { visual: TopicVisual; className?: string }) {
	const { setHidden } = useTopicVisualsContext()
	return (
		<IconBtn
			label={`Hide: ${visualTitle(visual)}`}
			className={`topic-visual-hide${className ? ` ${className}` : ''}`}
			onClick={() => void setHidden(visual, true)}
		>
			{glyph.hide}
		</IconBtn>
	)
}

function Problem({ visual }: { visual: TopicVisual }) {
	const { problems } = useTopicVisualsContext()
	const problem = problems.get(visual.id)
	return problem ? <output className="topic-visual-problem">{problem}</output> : null
}

/**
 * A page chip beside a question: it opens the page expanded over the topic page, or in the browser when it is off
 * the embed list (its tooltip and name say so: `Not embedded: … (Settings → Topics)`).
 */
function PageChip({ visual }: { visual: TopicVisual }) {
	const { openPage, open } = useTopicVisualsContext()
	const embeddable = livePage(visual)
	const why = notEmbeddedSentence(visualHost(visual.url))
	return (
		<button
			type="button"
			className="topic-visual-chip"
			data-kind="page"
			aria-label={embeddable ? openPageName(visual) : `Open in browser: ${visualTitle(visual)}. ${why}`}
			title={embeddable ? (visual.url ?? undefined) : `${why}. Opens in the browser.`}
			onClick={() => (embeddable ? openPage(visual) : open(visual.url ?? ''))}
		>
			<span className="topic-visual-chip-glyph" aria-hidden="true">
				{glyph.globe}
			</span>
			<span className="topic-visual-chip-label">{visualTitle(visual)}</span>
		</button>
	)
}

/** Hidden and replaced visuals, folded under "N hidden"; each can be shown again. */
function HiddenFold({ hidden }: { hidden: readonly TopicVisual[] }) {
	const { setHidden, now } = useTopicVisualsContext()
	const [open, setOpen] = useState(false)
	if (hidden.length === 0) return null
	return (
		<div className="topic-visual-hidden">
			<button type="button" className="topic-visual-hidden-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
				<span className="topics-closed-chevron" aria-hidden="true" data-open={open || undefined}>
					{GLYPH.chevronRight}
				</span>
				{hiddenLabel(hidden.length, hidden.length >= HIDDEN_VISUALS_SHOWN)}
			</button>
			{open ? (
				<ul className="topic-visual-hidden-list">
					{hidden.map(visual => (
						<li key={visual.id} className="topic-visual-hidden-row">
							<span className="topic-visual-row-glyph" aria-hidden="true">
								{visual.kind === 'image' ? glyph.photo : glyph.globe}
							</span>
							<span className="topic-visual-hidden-label">{visualTitle(visual)}</span>
							<span className="topics-dim">
								{[questionTag(visual), hiddenWhy(visual), age(visual.hiddenAt ?? visual.createdAt, now)]
									.filter(Boolean)
									.join(' · ')}
							</span>
							<button
								type="button"
								className="topics-inline-btn"
								aria-label={`Show again: ${visualTitle(visual)}`}
								onClick={() => void setHidden(visual, false)}
							>
								Show again
							</button>
							<Problem visual={visual} />
						</li>
					))}
				</ul>
			) : null}
		</div>
	)
}

interface FrameState {
	/** The inline frame expanded over the page (its visual id), null = none. */
	expanded: number | null
	setExpanded(id: number | null): void
	setHidden(visual: TopicVisual, hidden: boolean): Promise<string | null>
}

/** Beside a question: images as thumbnails and pages as small live previews, stacked. */
function QuestionBeside({ visuals, state }: { visuals: readonly TopicVisual[]; state: FrameState }) {
	return (
		<div className="topic-question-visuals">
			{visuals.map(visual =>
				visual.kind === 'image' ? (
					<span key={visual.id} className="topic-beside-image">
						<ImageThumb visual={visual} />
						<span className="topic-visual-tile-caption">
							<span className="topic-visual-tile-label">{visualTitle(visual)}</span>
							<ImageRetry visual={visual} />
						</span>
					</span>
				) : livePage(visual) ? (
					<TopicLiveFrame
						key={visual.id}
						visual={visual}
						preview
						expanded={state.expanded === visual.id}
						onExpandedChange={expanded => state.setExpanded(expanded ? visual.id : null)}
						onHide={() => void state.setHidden(visual, true)}
					/>
				) : (
					<PageChip key={visual.id} visual={visual} />
				),
			)}
		</div>
	)
}

/** The topic's own visuals as a compact list after For you. */
function TopicVisualList({ groups }: { groups: VisualGroups }) {
	const { openPage, open, now } = useTopicVisualsContext()
	if (groups.topic.length === 0 && groups.hidden.length === 0) return null
	return (
		<section className="topics-section topic-visuals" aria-label="Visuals">
			<h3 className="topics-heading">
				<span>Visuals</span>
				<span className="topics-heading-count">{groups.topic.length}</span>
			</h3>
			<ul className="topic-visual-list">
				{groups.topic.map(visual => (
					<li key={visual.id} className="topic-visual-list-row" data-kind={visual.kind}>
						{visual.kind === 'image' ? (
							<ImageThumb visual={visual} className="topic-visual-thumb-row" compact />
						) : (
							<button
								type="button"
								className="topic-visual-page-tile"
								aria-label={livePage(visual) ? openPageName(visual) : `Open in browser: ${visualTitle(visual)}`}
								onClick={() => (livePage(visual) ? openPage(visual) : open(visual.url ?? ''))}
							>
								{glyph.globe}
							</button>
						)}
						<span className="topic-visual-list-text">
							<span className="topic-visual-row-label" title={visualTitle(visual)}>
								{questionTag(visual) ? <span className="topics-id">{questionTag(visual)} </span> : null}
								{visualTitle(visual)}
							</span>
							<span className="topic-visual-row-detail">
								{[visual.kind === 'page' ? visualHost(visual.url) : visual.by, age(visual.createdAt, now)]
									.filter(Boolean)
									.join(' · ')}
								{visual.kind === 'page' && !visual.embeddable ? ' · not on the embed list (Settings → Topics)' : ''}
							</span>
							<Problem visual={visual} />
						</span>
						<ImageRetry visual={visual} />
						{visual.kind === 'page' && visual.url ? (
							<IconBtn label="Open in browser" onClick={() => open(visual.url ?? '')}>
								{glyph.external}
							</IconBtn>
						) : null}
						<HideButton visual={visual} />
					</li>
				))}
			</ul>
			<HiddenFold hidden={groups.hidden} />
		</section>
	)
}

export interface TopicVisualsOptions {
	detail: TopicDetail | null
	slug: string
	service: TopicsService
	now: number
	pageRef: RefObject<HTMLElement | null>
	open(url: string): void
	/** Reads the topic again (after a visual was hidden or shown). */
	reload(): Promise<void>
	/** Questions on the page (their visuals go with them); the rest of a question's visuals are the topic's. */
	onPage: ReadonlySet<number>
	/** Review fixtures only: every live page unreachable at once. */
	unreachablePages?: boolean
	/** Review fixtures only: open on first read (the first image's lightbox, or the first live page expanded). */
	initialVisual?: 'lightbox' | 'expanded'
}

export interface TopicVisualsView {
	context: TopicVisualsContextValue
	/** The topic's own visuals (the compact list and the hidden fold), after For you. */
	section: ReactNode
	/** A question's visuals, beside it. */
	forQuestion(questionId: number): ReactNode
	/** Overlays over the whole page: the lightbox, a live page opened expanded. */
	overlays: ReactNode
}

/** Everything a topic page shows of its visuals. */
export function useTopicVisuals({
	detail,
	slug,
	service,
	now,
	pageRef,
	open,
	reload,
	onPage,
	unreachablePages = false,
	initialVisual,
}: TopicVisualsOptions): TopicVisualsView {
	const visuals = detail?.visuals ?? []
	const groups = useMemo(() => groupVisuals(visuals, onPage), [visuals, onPage])
	const [expanded, setExpanded] = useState<number | null>(null)
	const [overlayId, setOverlayId] = useState<number | null>(null)
	const [lightbox, setLightbox] = useState<{ start: number; order: number[] } | null>(null)
	const [problems, setProblems] = useState<ReadonlyMap<number, string>>(new Map())
	const reloadRef = useRef(reload)
	reloadRef.current = reload

	const setHidden = useCallback(
		async (visual: TopicVisual, hidden: boolean): Promise<string | null> => {
			setProblems(current => {
				if (!current.has(visual.id)) return current
				const next = new Map(current)
				next.delete(visual.id)
				return next
			})
			const result = await service.setVisualHidden(slug, visual.id, hidden)
			if (result.data) {
				await reloadRef.current()
				return null
			}
			const problem = `${hidden ? 'Not hidden' : 'Not shown'}: ${result.error ?? 'Helm did not answer.'}`
			setProblems(current => new Map(current).set(visual.id, problem))
			return problem
		},
		[service, slug],
	)

	const openImage = useCallback(
		(visual: TopicVisual) => {
			const order = [
				...new Set(
					[...(pageRef.current?.querySelectorAll<HTMLElement>('[data-visual-thumb]') ?? [])].map(node =>
						Number(node.dataset.visualThumb),
					),
				),
			]
			if (!order.includes(visual.id)) order.unshift(visual.id)
			setLightbox({ start: visual.id, order })
		},
		[pageRef],
	)
	const openPage = useCallback((visual: TopicVisual) => setOverlayId(visual.id), [])
	// Stable across the page's 30 s re-render: a new function would re-subscribe an expanded frame's Esc.
	const onEmbedEscape = useCallback((listener: () => void) => service.onEmbedEscape(listener), [service])

	const context = useMemo<TopicVisualsContextValue>(
		() => ({
			service,
			slug,
			now,
			mode: service.embedFrame,
			open,
			pageRef,
			onEmbedEscape,
			unreachablePages,
			setHidden,
			problems,
			openImage,
			openPage,
		}),
		[service, slug, now, open, pageRef, onEmbedEscape, unreachablePages, setHidden, problems, openImage, openPage],
	)

	// Review fixtures: open once the topic has been read and the visuals are on the page.
	const opened = useRef(false)
	useLayoutEffect(() => {
		if (!initialVisual || opened.current || !detail || groups.shown.length === 0) return
		opened.current = true
		if (initialVisual === 'lightbox') {
			const first = pageRef.current?.querySelector<HTMLElement>('[data-visual-thumb]')
			const visual = groups.shown.find(item => item.id === Number(first?.dataset.visualThumb))
			if (visual) openImage(visual)
			return
		}
		const inline = pageRef.current?.querySelector<HTMLElement>('.topic-live[data-visual]')
		const id = Number(inline?.dataset.visual)
		if (inline && Number.isFinite(id)) setExpanded(id)
		else {
			const page = groups.shown.find(livePage)
			if (page) setOverlayId(page.id)
		}
	}, [initialVisual, detail, groups, pageRef, openImage])

	// A visual that left the page (hidden, replaced, another topic) closes what showed it; the lightbox closes once
	// none of its images is left (else it would come back by itself when one is shown again).
	useEffect(() => {
		const ids = new Set(groups.shown.map(visual => visual.id))
		if (expanded !== null && !ids.has(expanded)) setExpanded(null)
		if (overlayId !== null && !ids.has(overlayId)) setOverlayId(null)
		if (
			lightbox !== null &&
			!lightbox.order.some(id => groups.shown.some(visual => visual.id === id && visual.kind === 'image'))
		)
			setLightbox(null)
	}, [groups, expanded, overlayId, lightbox])

	const state: FrameState = { expanded, setExpanded, setHidden }
	const section = <TopicVisualList groups={groups} />
	const forQuestion = (questionId: number): ReactNode => {
		const list = groups.byQuestion.get(questionId)
		if (!list || list.length === 0) return null
		return <QuestionBeside visuals={list} state={state} />
	}

	const lightboxImages = lightbox
		? lightbox.order
				.map(id => groups.shown.find(visual => visual.id === id && visual.kind === 'image'))
				.filter((visual): visual is TopicVisual => visual !== undefined)
		: []
	const overlayVisual = overlayId === null ? null : (groups.shown.find(visual => visual.id === overlayId) ?? null)
	const overlays = (
		<>
			{overlayVisual ? (
				<TopicLiveFrame
					key={`overlay-${overlayVisual.id}`}
					visual={overlayVisual}
					expanded
					onExpandedChange={next => {
						if (!next) setOverlayId(null)
					}}
					onHide={() => void setHidden(overlayVisual, true)}
					className="topic-live-overlay"
				/>
			) : null}
			{lightbox && lightboxImages.length > 0 ? (
				<TopicLightbox images={lightboxImages} start={lightbox.start} onClose={() => setLightbox(null)} />
			) : null}
		</>
	)
	return { context, section, forQuestion, overlays }
}

export { TopicVisualsContext }
