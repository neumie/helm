// Topic text on screen (design §3.31): every Markdown field of a topic through one component
// (topic-markdown.ts), and the state folded when it is long. Shared by the desktop topic page
// (Topics.tsx) and Helm Remote's topic page (remote/RemoteTopics.tsx); each surface passes its class
// and where links go.
import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Btn } from '../button'
import { type TopicLinks, topicMarkdown } from './topic-markdown'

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
