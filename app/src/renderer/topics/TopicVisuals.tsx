// A topic's visuals on its desktop page (docs/plans/topics/visuals.md §6, D47 open): images agents attached (shown
// through `blob:` URLs main reads from the daemon) and live pages (a <webview> in the app, an <iframe> in Storybook).
// Where they sit is D47 (visuals-layout.ts): `section`, `stage` or `beside`. What every layout shares: the image
// lightbox (TopicLightbox.tsx), a live page expanded over the whole topic page without moving its frame
// (TopicLiveFrame.tsx), hidden and replaced visuals folded under "N hidden" with Show again, and Hide on each visual.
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
import { TopicLiveFrame, TopicPageLink } from './TopicLiveFrame'
import { age } from './model'
import type { TopicsService } from './services'
import { useVisualImage } from './use-visual-image'
import { TopicVisualsContext, type TopicVisualsContextValue, useTopicVisualsContext } from './visuals-context'
import type { TopicVisualsLayout } from './visuals-layout'
import {
	type VisualGroups,
	groupVisuals,
	hiddenLabel,
	hiddenWhy,
	livePage,
	newestLivePage,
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
	show: iconElement(ICONS.show),
	external: iconElement(ICONS.external),
}

/** An image, or its quiet placeholder sized by the image's own aspect while it loads, or "Image not loaded". */
function VisualImageBox({ visual, fit = 'cover' }: { visual: TopicVisual; fit?: 'cover' | 'contain' }) {
	const { service, slug } = useTopicVisualsContext()
	const image = useVisualImage(service, slug, visual)
	const size = visual.image
	return (
		<span
			className="topic-visual-img-box"
			data-fit={fit}
			data-phase={image.phase}
			style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined}
		>
			{image.phase === 'ready' ? (
				<img className="topic-visual-img" src={image.url} alt="" draggable={false} />
			) : image.phase === 'error' ? (
				<span className="topic-visual-img-problem">Image not loaded</span>
			) : null}
		</span>
	)
}

/** Retry beside an image that did not load (outside the thumbnail button: a button inside a button is invalid). */
/** Retry beside an image that did not load (a page visual has no image to retry). */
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
function ImageThumb({ visual, className }: { visual: TopicVisual; className?: string }) {
	const { openImage } = useTopicVisualsContext()
	return (
		<button
			type="button"
			className={`topic-visual-thumb${className ? ` ${className}` : ''}`}
			data-visual-thumb={visual.id}
			aria-label={openImageName(visual)}
			title={visualTitle(visual)}
			onClick={() => openImage(visual)}
		>
			<VisualImageBox visual={visual} />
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

/** A page chip under a question: it opens the page expanded over the topic page. */
function PageChip({ visual, onClick }: { visual: TopicVisual; onClick?(): void }) {
	const { openPage, open } = useTopicVisualsContext()
	const embeddable = livePage(visual)
	return (
		<button
			type="button"
			className="topic-visual-chip"
			data-kind="page"
			aria-label={embeddable ? openPageName(visual) : `Open in browser: ${visualTitle(visual)}`}
			title={visual.url ?? undefined}
			onClick={() => (onClick ? onClick() : embeddable ? openPage(visual) : open(visual.url ?? ''))}
		>
			<span className="topic-visual-chip-glyph" aria-hidden="true">
				{glyph.globe}
			</span>
			<span className="topic-visual-chip-label">{visualTitle(visual)}</span>
		</button>
	)
}

/** An image chip under a question (D47 `stage`): it puts the image on the stage. */
function ImageChip({ visual, onClick }: { visual: TopicVisual; onClick(): void }) {
	return (
		<button
			type="button"
			className="topic-visual-chip"
			data-kind="image"
			aria-label={`Show on the stage: ${visualTitle(visual)}`}
			onClick={onClick}
		>
			<span className="topic-visual-chip-glyph" aria-hidden="true">
				{glyph.photo}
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
				{hiddenLabel(hidden.length)}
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

/** A grid tile: the thumbnail, then its label on one dim line with Hide. */
function GridTile({ visual }: { visual: TopicVisual }) {
	return (
		<li className="topic-visual-tile">
			<ImageThumb visual={visual} />
			<span className="topic-visual-tile-caption">
				<span className="topic-visual-tile-label" title={visualTitle(visual)}>
					{questionTag(visual) ? <span className="topics-id">{questionTag(visual)} </span> : null}
					{visualTitle(visual)}
				</span>
				<ImageRetry visual={visual} />
				<HideButton visual={visual} />
			</span>
			<Problem visual={visual} />
		</li>
	)
}

/** A page that is not the live one (D47 `section`): globe, label, host, Show live. */
function PageRow({ visual, onShowLive }: { visual: TopicVisual; onShowLive(): void }) {
	const { open, setHidden } = useTopicVisualsContext()
	if (!livePage(visual))
		return (
			<li className="topic-visual-row-link">
				<TopicPageLink visual={visual} onHide={() => void setHidden(visual, true)} />
				<Problem visual={visual} />
			</li>
		)
	return (
		<li className="topic-visual-row" data-kind="page">
			<span className="topic-visual-row-glyph" aria-hidden="true">
				{glyph.globe}
			</span>
			<span className="topic-visual-row-label" title={visual.url ?? undefined}>
				{questionTag(visual) ? <span className="topics-id">{questionTag(visual)} </span> : null}
				{visualTitle(visual)}
			</span>
			<span className="topic-visual-row-detail">{visualHost(visual.url)}</span>
			<button type="button" className="topics-inline-btn" onClick={onShowLive}>
				Show live
			</button>
			<IconBtn label="Open in browser" onClick={() => open(visual.url ?? '')}>
				{glyph.external}
			</IconBtn>
			<HideButton visual={visual} />
			<Problem visual={visual} />
		</li>
	)
}

interface LayoutState {
	/** The inline frame expanded over the page (its visual id), null = none. */
	expanded: number | null
	setExpanded(id: number | null): void
}

function useHidePage(visual: TopicVisual | null): (() => void) | undefined {
	const { setHidden } = useTopicVisualsContext()
	return visual ? () => void setHidden(visual, true) : undefined
}

/** D47 A · `section`: the topic's visuals after For you. */
function SectionLayout({ groups, state }: { groups: VisualGroups; state: LayoutState }) {
	const pages = groups.topic.filter(visual => visual.kind === 'page')
	const images = groups.topic.filter(visual => visual.kind === 'image')
	const [liveId, setLiveId] = useState<number | null>(null)
	const live = pages.find(visual => visual.id === liveId && livePage(visual)) ?? newestLivePage(pages)
	const onHideLive = useHidePage(live)
	const others = pages.filter(visual => visual !== live)
	if (groups.topic.length === 0 && groups.hidden.length === 0) return null
	return (
		<section className="topics-section topic-visuals" data-layout="section" aria-label="Visuals">
			<h3 className="topics-heading">
				<span>Visuals</span>
				<span className="topics-heading-count">{groups.topic.length}</span>
			</h3>
			{live ? (
				<TopicLiveFrame
					key={live.id}
					visual={live}
					expanded={state.expanded === live.id}
					onExpandedChange={expanded => state.setExpanded(expanded ? live.id : null)}
					{...(onHideLive ? { onHide: onHideLive } : {})}
				/>
			) : null}
			{live ? <Problem visual={live} /> : null}
			{others.length > 0 ? (
				<ul className="topic-visual-rows">
					{others.map(visual => (
						<PageRow key={visual.id} visual={visual} onShowLive={() => setLiveId(visual.id)} />
					))}
				</ul>
			) : null}
			{images.length > 0 ? (
				<ul className="topic-visual-grid">
					{images.map(visual => (
						<GridTile key={visual.id} visual={visual} />
					))}
				</ul>
			) : null}
			<HiddenFold hidden={groups.hidden} />
		</section>
	)
}

/** D47 A · under a question: small thumbnails and page chips. */
function QuestionInline({ visuals }: { visuals: readonly TopicVisual[] }) {
	const images = visuals.filter(visual => visual.kind === 'image')
	const pages = visuals.filter(visual => visual.kind === 'page')
	return (
		<div className="topic-question-visuals" data-layout="section">
			{images.map(visual => (
				<span key={visual.id} className="topic-question-thumb">
					<ImageThumb visual={visual} className="topic-visual-thumb-small" />
					<ImageRetry visual={visual} />
				</span>
			))}
			{pages.map(visual => (
				<PageChip key={visual.id} visual={visual} />
			))}
		</div>
	)
}

/** D47 B · `stage`: one large stage under the header and a filmstrip of every shown visual. */
function StageLayout({
	groups,
	state,
	stageId,
	setStageId,
	stageRef,
}: {
	groups: VisualGroups
	state: LayoutState
	stageId: number | null
	setStageId(id: number): void
	stageRef: RefObject<HTMLElement | null>
}) {
	const { openImage, now } = useTopicVisualsContext()
	const shown = groups.shown
	const current = shown.find(visual => visual.id === stageId) ?? shown[0] ?? null
	const onHide = useHidePage(current)
	if (!current && groups.hidden.length === 0) return null
	return (
		<section ref={stageRef} className="topics-section topic-visuals" data-layout="stage" aria-label="Visuals">
			<h3 className="topics-heading">
				<span>Visuals</span>
				<span className="topics-heading-count">{shown.length}</span>
			</h3>
			{current ? (
				<div className="topic-stage">
					{current.kind === 'page' ? (
						<TopicLiveFrame
							key={current.id}
							visual={current}
							expanded={state.expanded === current.id}
							onExpandedChange={expanded => state.setExpanded(expanded ? current.id : null)}
							{...(onHide ? { onHide } : {})}
						/>
					) : (
						<>
							<button
								type="button"
								className="topic-stage-image"
								data-visual-stage={current.id}
								aria-label={openImageName(current)}
								onClick={() => openImage(current)}
							>
								<VisualImageBox visual={current} fit="contain" />
							</button>
							<span className="topic-stage-caption">
								<span className="topic-stage-label">
									{questionTag(current) ? <span className="topics-id">{questionTag(current)} </span> : null}
									{visualTitle(current)}
								</span>
								<span className="topics-dim">
									{[current.by, age(current.createdAt, now)].filter(Boolean).join(' · ')}
								</span>
								<ImageRetry visual={current} />
								<span className="topic-live-fill" />
								<HideButton visual={current} />
							</span>
						</>
					)}
					<Problem visual={current} />
				</div>
			) : null}
			{shown.length > 1 ? (
				<ul className="topic-filmstrip" aria-label="All visuals">
					{shown.map(visual => (
						<li key={visual.id}>
							<button
								type="button"
								className="topic-film-item"
								data-kind={visual.kind}
								data-visual-thumb={visual.kind === 'image' ? visual.id : undefined}
								aria-pressed={visual === current}
								aria-label={`Show on the stage: ${visualTitle(visual)}`}
								title={visualTitle(visual)}
								onClick={() => setStageId(visual.id)}
							>
								{visual.kind === 'image' ? (
									<VisualImageBox visual={visual} />
								) : (
									<span className="topic-film-page">
										<span aria-hidden="true">{glyph.globe}</span>
										<span className="topic-film-host">{visualTitle(visual)}</span>
									</span>
								)}
							</button>
						</li>
					))}
				</ul>
			) : null}
			<HiddenFold hidden={groups.hidden} />
		</section>
	)
}

/** D47 B · under a question: chips that put the visual on the stage. */
function QuestionChips({ visuals, onStage }: { visuals: readonly TopicVisual[]; onStage(visual: TopicVisual): void }) {
	return (
		<div className="topic-question-visuals" data-layout="stage">
			{visuals.map(visual =>
				visual.kind === 'image' ? (
					<ImageChip key={visual.id} visual={visual} onClick={() => onStage(visual)} />
				) : (
					<PageChip key={visual.id} visual={visual} onClick={() => onStage(visual)} />
				),
			)}
		</div>
	)
}

/** D47 C · beside a question: images as thumbnails and pages as small live previews, stacked. */
function QuestionBeside({ visuals, state }: { visuals: readonly TopicVisual[]; state: LayoutState }) {
	return (
		<div className="topic-question-visuals" data-layout="beside">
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
					/>
				) : (
					<PageChip key={visual.id} visual={visual} />
				),
			)}
		</div>
	)
}

/** D47 C · the topic's own visuals as a compact list. */
function ListLayout({ groups }: { groups: VisualGroups }) {
	const { openPage, open, now } = useTopicVisualsContext()
	if (groups.topic.length === 0 && groups.hidden.length === 0) return null
	return (
		<section className="topics-section topic-visuals" data-layout="beside" aria-label="Visuals">
			<h3 className="topics-heading">
				<span>Visuals</span>
				<span className="topics-heading-count">{groups.topic.length}</span>
			</h3>
			<ul className="topic-visual-list">
				{groups.topic.map(visual => (
					<li key={visual.id} className="topic-visual-list-row" data-kind={visual.kind}>
						{visual.kind === 'image' ? (
							<ImageThumb visual={visual} className="topic-visual-thumb-row" />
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
								{visual.kind === 'page' && !visual.embeddable ? ' · not on the embed list' : ''}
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
	layout: TopicVisualsLayout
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
	/** D47 `stage`: the stage, before For you. */
	before: ReactNode
	/** D47 `section` / `beside`: the Visuals section, after For you. */
	section: ReactNode
	/** A question's visuals, under its text (or beside it). */
	forQuestion(questionId: number): ReactNode
	/** Overlays over the whole page: the lightbox, a live page opened expanded. */
	overlays: ReactNode
}

/** Everything a topic page shows of its visuals, for the D47 layout in use. */
export function useTopicVisuals({
	detail,
	slug,
	service,
	layout,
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
	const [stageId, setStageId] = useState<number | null>(null)
	const stageRef = useRef<HTMLElement>(null)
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

	const context = useMemo<TopicVisualsContextValue>(
		() => ({
			service,
			slug,
			now,
			mode: service.embedFrame,
			open,
			pageRef,
			onEmbedEscape: listener => service.onEmbedEscape(listener),
			unreachablePages,
			setHidden,
			problems,
			openImage,
			openPage,
		}),
		[service, slug, now, open, pageRef, unreachablePages, setHidden, problems, openImage, openPage],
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

	// A visual that left the page (hidden, replaced, another topic) closes what showed it.
	useEffect(() => {
		const ids = new Set(groups.shown.map(visual => visual.id))
		if (expanded !== null && !ids.has(expanded)) setExpanded(null)
		if (overlayId !== null && !ids.has(overlayId)) setOverlayId(null)
	}, [groups, expanded, overlayId])

	const state: LayoutState = { expanded, setExpanded }
	const onStage = useCallback((visual: TopicVisual) => {
		setStageId(visual.id)
		requestAnimationFrame(() => stageRef.current?.scrollIntoView({ block: 'nearest' }))
	}, [])

	const before =
		layout === 'stage' ? (
			<StageLayout groups={groups} state={state} stageId={stageId} setStageId={setStageId} stageRef={stageRef} />
		) : null
	const section =
		layout === 'section' ? (
			<SectionLayout groups={groups} state={state} />
		) : layout === 'beside' ? (
			<ListLayout groups={groups} />
		) : null
	const forQuestion = (questionId: number): ReactNode => {
		const list = groups.byQuestion.get(questionId)
		if (!list || list.length === 0) return null
		if (layout === 'stage') return <QuestionChips visuals={list} onStage={onStage} />
		if (layout === 'beside') return <QuestionBeside visuals={list} state={state} />
		return <QuestionInline visuals={list} />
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
					className="topic-live-overlay"
				/>
			) : null}
			{lightbox && lightboxImages.length > 0 ? (
				<TopicLightbox images={lightboxImages} start={lightbox.start} onClose={() => setLightbox(null)} />
			) : null}
		</>
	)
	return { context, before, section, forQuestion, overlays }
}

export { TopicVisualsContext }
