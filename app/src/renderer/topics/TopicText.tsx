// Topic text on screen (design §3.31): every Markdown field of a topic through one component
// (topic-markdown.ts), the state folded when it is long, and references (a question's `--link`, the
// topic's web links and documents) as one list. Shared by the desktop topic page (Topics.tsx) and Helm
// Remote's topic page (remote/RemoteTopics.tsx); each surface passes its class and where links go.
import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Btn } from '../button'
import type { TopicReferenceItem } from './model'
import { type TopicLinks, topicMarkdown, topicReferenceLink } from './topic-markdown'

/**
 * How a long state is folded (D30): `lines` clips it to a few lines with a fade and Show all,
 * `first` shows its first block (paragraph, list, heading) and Show all, `none` shows it whole.
 */
export type TopicStateFold = 'lines' | 'first' | 'none'

/** The fold both surfaces use; the D30 Proposals stories override it. */
export const TopicStateFoldContext = createContext<TopicStateFold>('lines')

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
 * The topic's state. Folded (see TopicStateFold) only when it is longer than the fold: a short
 * state shows whole with no control. Show all / Show less toggles it (`aria-expanded` on the
 * button, which controls the body).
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
	const fold = useContext(TopicStateFoldContext)
	const [open, setOpen] = useState(false)
	const [overflows, setOverflows] = useState(false)
	const body = useRef<HTMLDivElement>(null)
	const id = useId()
	// Measure while folded: the clip (lines) or the blocks after the first (first). Width changes
	// (a narrower window, the 800px Remote split) can fold or unfold it, so a ResizeObserver re-measures.
	// biome-ignore lint/correctness/useExhaustiveDependencies: text changes the measured content
	useLayoutEffect(() => {
		const element = body.current
		if (!element || fold === 'none' || open) return
		const measure = () => {
			if (fold === 'first') {
				const root = element.firstElementChild
				setOverflows((root?.childElementCount ?? 0) > 1)
			} else setOverflows(element.scrollHeight > element.clientHeight + 1)
		}
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(element)
		return () => observer.disconnect()
	}, [fold, open, text])
	if (text.trim() === '') return null
	const folded = fold !== 'none' && !open
	return (
		<div
			className={`${className}-state`}
			data-fold={fold}
			data-folded={folded ? 'true' : undefined}
			data-overflows={overflows ? 'true' : undefined}
		>
			<div ref={body} id={id} className={`${className}-state-body`}>
				<TopicText text={text} className={className} links={links} />
			</div>
			{fold !== 'none' && (overflows || open) ? (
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
 * Where the topic's references sit on its page (D33): `section` = their own References section at the
 * top, under the header (A, the default); `row` = one References line in the header beside Next (B);
 * `side` = the first section beside the history, before For you (C; on the phone after For you).
 */
export type TopicReferencesPlace = 'section' | 'row' | 'side'

/** The place both surfaces use; the D33 Proposals stories override it. */
export const TopicReferencesContext = createContext<TopicReferencesPlace>('section')

/**
 * References as a list: a glyph, the label as a link (or text for a vault path or meeting title) with
 * the whole address as its tooltip, and the dim detail (the host, the path). `inline` lays them on one
 * wrapping line instead (the header row). `{className}` styles it, `{className}-…` its parts.
 */
export function TopicReferences({
	items,
	className,
	links,
	inline = false,
	label,
}: {
	items: readonly TopicReferenceItem[]
	className: string
	links: TopicLinks
	inline?: boolean
	/** The list's accessible name ("References", "Links for this question"). */
	label: string
}) {
	if (items.length === 0) return null
	return (
		<ul className={className} data-inline={inline ? 'true' : undefined} aria-label={label}>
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
