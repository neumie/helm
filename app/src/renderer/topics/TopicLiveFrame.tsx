// A live page on the topic page (docs/plans/topics/visuals.md §6): an Electron <webview> in the app (main hardens it in
// app/src/topic-embed.ts: partition `topic-embed`, no preload, sandboxed, allowlisted URLs only), a plain <iframe> in
// Storybook and browser tests (TopicsService.embedFrame). A quiet toolbar names it (label, host) with Expand, Open in
// browser and Hide. Expanding covers the whole topic page by CSS alone: the frame node never moves, so it never
// reloads; while expanded it is a modal over that page (Tab and Esc stay with it, the rest of Helm keeps its keys).
// It says what it is doing instead of showing an empty frame: "Loading localhost:6006…", or "Not reachable: nothing
// answers at localhost:6006. Is it running?" with Retry and Open in browser. Callers show only pages on the embed
// list (`livePage`); a page off it is a chip or a list row that opens the browser.
import { type Ref, useCallback, useEffect, useRef, useState } from 'react'
import { TOPIC_EMBED_PARTITION } from '../../shared'
import type { TopicVisual } from '../../shared-helm'
import { Btn } from '../button'
import { IconBtn } from '../icon-button'
import { iconElement } from '../icons/Icon'
import { ICONS } from '../icons/icons'
import { usePageOverlay } from './page-overlay'
import { useTopicVisualsContext } from './visuals-context'
import { loadingSentence, openPageName, unreachableSentence, visualHost, visualTitle } from './visuals-model'

/** What the renderer uses of Electron's <webview> element. */
interface WebviewElement extends HTMLElement {
	reload(): void
}

interface DidFailLoadEvent extends Event {
	errorCode: number
	errorDescription: string
	isMainFrame: boolean
}

/** Electron's `ERR_ABORTED`: a navigation replaced by another, not a failure. */
const ERR_ABORTED = -3

/** An <iframe> (Storybook) that has not loaded and whose server did not answer by then reads as unreachable. */
const IFRAME_LOAD_TIMEOUT_MS = 8_000

type FrameState = 'loading' | 'loaded' | 'unreachable'

const FOCUSABLE =
	'button:not([disabled]), [href], input, textarea, select, iframe, webview, [tabindex]:not([tabindex="-1"])'

const glyph = {
	globe: iconElement(ICONS.globe),
	expand: iconElement(ICONS.expand),
	collapse: iconElement(ICONS.collapse),
	external: iconElement(ICONS.external),
	hide: iconElement(ICONS.hide),
}

export interface TopicLiveFrameProps {
	visual: TopicVisual
	/** Covers the whole topic page (the frame stays where it is). */
	expanded: boolean
	onExpandedChange(expanded: boolean): void
	/**
	 * A small live preview tile beside a question: the page drawn at twice its size and scaled down, inert; a click
	 * expands it (the same frame, unscaled).
	 */
	preview?: boolean
	/** Jakub hides it (Hide in the toolbar: a preview shows its toolbar only expanded); absent = no Hide. */
	onHide?(): void
	className?: string
}

export function TopicLiveFrame({
	visual,
	expanded,
	onExpandedChange,
	preview = false,
	onHide,
	className,
}: TopicLiveFrameProps) {
	const { mode, open, pageRef, onEmbedEscape, unreachablePages } = useTopicVisualsContext()
	const url = visual.url ?? ''
	const host = visualHost(url)
	const title = visualTitle(visual)
	const [state, setState] = useState<FrameState>(unreachablePages ? 'unreachable' : 'loading')
	const [attempt, setAttempt] = useState(0)
	const rootRef = useRef<HTMLDivElement>(null)
	const frameRef = useRef<HTMLElement>(null)
	const failed = useRef(false)
	const opener = useRef<HTMLElement | null>(null)
	// The latest callbacks, so a parent's new function (the page re-renders every 30 s) never re-runs the expanded
	// effect, whose cleanup gives the focus back to the opener.
	const change = useRef(onExpandedChange)
	change.current = onExpandedChange
	const escapes = useRef(onEmbedEscape)
	escapes.current = onEmbedEscape
	// What opened it, read on the render that expands it: never in the effect, which StrictMode runs twice (the second
	// run would read the frame's own Collapse), and never cleared there for the same reason.
	const wasExpanded = useRef(false)
	if (expanded && !wasExpanded.current)
		opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
	wasExpanded.current = expanded
	usePageOverlay(pageRef, expanded)

	// The webview reports its own loads (main frame only; an aborted navigation is a replaced one, not a failure).
	useEffect(() => {
		const node = frameRef.current
		if (mode !== 'webview' || !node || unreachablePages) return
		const start = () => {
			failed.current = false
			setState('loading')
		}
		const finish = () => {
			if (!failed.current) setState('loaded')
		}
		const fail = (event: Event) => {
			const failure = event as DidFailLoadEvent
			if (failure.errorCode === ERR_ABORTED || failure.isMainFrame === false) return
			failed.current = true
			setState('unreachable')
		}
		node.addEventListener('did-start-loading', start)
		node.addEventListener('did-finish-load', finish)
		node.addEventListener('did-fail-load', fail)
		return () => {
			node.removeEventListener('did-start-loading', start)
			node.removeEventListener('did-finish-load', finish)
			node.removeEventListener('did-fail-load', fail)
		}
	}, [mode, unreachablePages])

	// An iframe cannot tell a refused connection from a page (Chromium loads its error page and fires `load`), so in
	// iframe mode (Storybook, browser tests) a no-cors request asks whether anything answers at the address.
	const [iframeLoaded, setIframeLoaded] = useState(false)
	/** Whether the current probe heard an answer (a refused connection rejects it). */
	const probe = useRef<() => boolean>(() => false)
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry signal
	useEffect(() => {
		if (mode !== 'iframe' || unreachablePages || url === '') return
		let alive = true
		let answered = false
		setIframeLoaded(false)
		setState('loading')
		const timer = window.setTimeout(() => {
			if (alive && !answered) setState('unreachable')
		}, IFRAME_LOAD_TIMEOUT_MS)
		fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(IFRAME_LOAD_TIMEOUT_MS) }).then(
			() => {
				answered = true
				if (alive) setState(current => (current === 'unreachable' ? current : 'loading'))
			},
			() => {
				answered = true
				if (alive) setState('unreachable')
			},
		)
		probe.current = () => answered
		return () => {
			alive = false
			window.clearTimeout(timer)
		}
	}, [mode, url, attempt, unreachablePages])
	useEffect(() => {
		if (mode !== 'iframe' || !iframeLoaded) return
		// Loaded once the server answered too; poll briefly for the probe if the frame was faster.
		const check = () => {
			if (probe.current()) setState(current => (current === 'unreachable' ? current : 'loaded'))
			else timer = window.setTimeout(check, 100)
		}
		let timer = window.setTimeout(check, 0)
		return () => window.clearTimeout(timer)
	}, [mode, iframeLoaded])

	const retry = useCallback(() => {
		if (unreachablePages) return
		failed.current = false
		setState('loading')
		if (mode === 'webview') (frameRef.current as WebviewElement | null)?.reload()
		else setAttempt(value => value + 1)
	}, [mode, unreachablePages])

	const setExpanded = useCallback((next: boolean) => change.current(next), [])

	// Expanded: a modal over the topic page. Esc in it (or on the page it covers) collapses it before the page's own
	// Esc closes the page; so does Esc pressed inside the guest page (main tells the renderer). Focus goes to Collapse,
	// Tab cycles through the bar and the frame, focus that lands on the covered page comes back, and on collapse it
	// returns to the opener. Keys and focus outside the topic page (the column's search field) are left alone.
	useEffect(() => {
		if (!expanded) return
		const root = rootRef.current
		const collapse = () => root?.querySelector<HTMLElement>('.topic-live-collapse')?.focus({ preventScroll: true })
		if (!root?.contains(document.activeElement)) collapse()
		const covered = (node: EventTarget | Element | null): boolean =>
			node === null || node === document.body || (node instanceof Node && (pageRef.current?.contains(node) ?? false))
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || !covered(event.target)) return
			if (event.key === 'Escape') {
				event.preventDefault()
				event.stopPropagation()
				change.current(false)
			} else if (event.key === 'Tab' && root) {
				const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(item => !item.hidden)
				const first = items[0]
				const last = items[items.length - 1]
				if (!first || !last) return
				const active = document.activeElement
				if (event.shiftKey && (active === first || !root.contains(active))) {
					event.preventDefault()
					last.focus()
				} else if (!event.shiftKey && (active === last || !root.contains(active))) {
					event.preventDefault()
					first.focus()
				}
			}
		}
		const keep = () => {
			const active = document.activeElement
			if (!root || root.contains(active) || active === null || active === document.body) return
			if (covered(active)) collapse()
		}
		window.addEventListener('keydown', onKey, true)
		document.addEventListener('focusin', keep, true)
		const unsubscribe = escapes.current(() => change.current(false))
		return () => {
			window.removeEventListener('keydown', onKey, true)
			document.removeEventListener('focusin', keep, true)
			unsubscribe()
			const back = opener.current
			const active = document.activeElement
			const elsewhere = active !== null && active !== document.body && !covered(active)
			if (back?.isConnected && !elsewhere) requestAnimationFrame(() => back.focus({ preventScroll: true }))
		}
	}, [expanded, pageRef])

	// A preview is a picture of the page: no keys, no clicks, nothing a screen reader walks into (`inert`, which the
	// frame keeps across expanding: toggling it never reloads the page).
	const still = preview && !expanded
	const frame =
		mode === 'webview' ? (
			<webview
				ref={frameRef as Ref<HTMLWebViewElement>}
				className="topic-live-frame"
				partition={TOPIC_EMBED_PARTITION}
				src={url}
				title={title}
				inert={still}
				aria-hidden={still || undefined}
			/>
		) : (
			<iframe
				key={attempt}
				ref={frameRef as Ref<HTMLIFrameElement>}
				className="topic-live-frame"
				src={url}
				title={title}
				inert={still}
				aria-hidden={still || undefined}
				tabIndex={still ? -1 : undefined}
				sandbox="allow-scripts allow-same-origin allow-forms"
				referrerPolicy="no-referrer"
				onLoad={() => setIframeLoaded(true)}
				onError={() => setState('unreachable')}
			/>
		)
	return (
		<div
			ref={rootRef}
			className={`topic-live${className ? ` ${className}` : ''}`}
			data-expanded={expanded ? 'true' : undefined}
			data-preview={preview ? 'true' : undefined}
			data-state={state}
			data-visual={visual.id}
			role={expanded ? 'dialog' : undefined}
			aria-modal={expanded ? true : undefined}
			aria-label={expanded ? `Live page: ${title}` : undefined}
			tabIndex={-1}
		>
			<div className="topic-live-bar">
				<span className="topic-live-glyph" aria-hidden="true">
					{glyph.globe}
				</span>
				<span className="topic-live-label" title={title}>
					{title}
				</span>
				{host && host !== title ? <span className="topic-live-host">{host}</span> : null}
				<span className="topic-live-fill" />
				<IconBtn
					label={expanded ? 'Collapse' : 'Expand'}
					className="topic-live-collapse"
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? glyph.collapse : glyph.expand}
				</IconBtn>
				<IconBtn label="Open in browser" onClick={() => open(url)}>
					{glyph.external}
				</IconBtn>
				{onHide ? (
					<IconBtn label={`Hide: ${title}`} onClick={onHide}>
						{glyph.hide}
					</IconBtn>
				) : null}
			</div>
			<div className="topic-live-viewport">
				{frame}
				{state === 'loaded' ? null : (
					<div className="topic-live-cover" aria-live="polite">
						{state === 'loading' ? (
							<p className="topic-live-note topics-dim">{loadingSentence(host)}</p>
						) : (
							<div className="topic-live-unreachable">
								<p className="topic-live-note">{unreachableSentence(host)}</p>
								{preview && !expanded ? null : (
									<p className="topic-live-actions">
										<Btn tone="quiet" sm onClick={retry}>
											Retry
										</Btn>
										<Btn tone="ghost" sm onClick={() => open(url)}>
											Open in browser
										</Btn>
									</p>
								)}
							</div>
						)}
					</div>
				)}
				{/* Kept mounted while expanded (only hidden), so collapsing returns focus to this very button. */}
				{preview ? (
					<button
						type="button"
						className="topic-live-preview-hit"
						aria-label={openPageName(visual)}
						hidden={expanded}
						onClick={() => setExpanded(true)}
					/>
				) : null}
			</div>
			{preview && !expanded ? (
				<span className="topic-live-caption">
					<span className="topic-live-label">{title}</span>
					{host && host !== title ? <span className="topics-dim"> · {host}</span> : null}
				</span>
			) : null}
		</div>
	)
}
