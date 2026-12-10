// Topic text on screen (design §3.31): every Markdown field of a topic through one component
// (topic-markdown.ts), the state folded when it is long, and references (a question's `--link`, the
// topic's web links and documents) as one list. Shared by the desktop topic page (Topics.tsx) and Helm
// Remote's topic page (remote/RemoteTopics.tsx); each surface passes its class and where links go.
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Btn } from '../button'
import type { TopicReferenceItem } from './model'
import { type TopicLinks, topicMarkdown, topicReferenceLink } from './topic-markdown'

export function TopicText({
	text,
	className,
	links,
}: {
	text: string
	/** The surface's Markdown class (`topics-md`, `remote-topic-md`). */
	className: string
	links: TopicLinks
}) {
	return useMemo(() => topicMarkdown(text, className, links), [text, className, links])
}

/**
 * The topic's state, folded to eight lines with a fade and Show all when it is longer (D30 A, §9
 * ruling 129): a short state shows whole with no control. Show all / Show less toggles it
 * (`aria-expanded` on the button, which controls the body).
 */
export function TopicState({
	text,
	className,
	links,
	compactToggle = true,
}: {
	text: string
	className: string
	links: TopicLinks
	/** The toggle as a small quiet button (desktop); false = the regular height (touch). */
	compactToggle?: boolean
}) {
	const [open, setOpen] = useState(false)
	const [overflows, setOverflows] = useState(false)
	const body = useRef<HTMLDivElement>(null)
	const id = useId()
	// Measure while folded: does the text overflow the clip? Width changes
	// (a narrower window, the 800px Remote split) can fold or unfold it, so a ResizeObserver re-measures.
	// biome-ignore lint/correctness/useExhaustiveDependencies: text changes the measured content
	useLayoutEffect(() => {
		const element = body.current
		if (!element || open) return
		const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1)
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(element)
		return () => observer.disconnect()
	}, [open, text])
	if (text.trim() === '') return null
	const folded = !open
	return (
		<div
			className={`${className}-state`}
			data-folded={folded ? 'true' : undefined}
			data-overflows={overflows ? 'true' : undefined}
		>
			<div ref={body} id={id} className={`${className}-state-body`}>
				<TopicText text={text} className={className} links={links} />
			</div>
			{overflows || open ? (
				<Btn
					tone="ghost"
					sm={compactToggle}
					className={`${className}-state-toggle`}
					ariaExpanded={open}
					ariaControls={id}
					onClick={() => setOpen(value => !value)}
				>
					{open ? 'Show less' : 'Show all'}
				</Btn>
			) : null}
		</div>
	)
}

/**
 * References as a list: a glyph, the label as a link (or text for a vault path or meeting title) with
 * the whole address as its tooltip, and the dim detail (the host, the path). `{className}` styles it,
 * `{className}-…` its parts.
 */
export function TopicReferences({
	items,
	className,
	links,
	label,
}: {
	items: readonly TopicReferenceItem[]
	className: string
	links: TopicLinks
	/** The list's accessible name ("References", "Links for this question"). */
	label: string
}) {
	if (items.length === 0) return null
	return (
		<ul className={className} aria-label={label}>
			{items.map(item => (
				<li key={item.key} className={`${className}-item`}>
					<span className={`${className}-glyph`} aria-hidden="true">
						{item.glyph}
					</span>
					{item.url ? (
						topicReferenceLink(item.url, links, item.label, { className: `${className}-label`, title: item.url })
					) : (
						<span className={`${className}-label`}>{item.label}</span>
					)}
					{item.detail ? <span className={`${className}-detail`}>{item.detail}</span> : null}
				</li>
			))}
		</ul>
	)
}
