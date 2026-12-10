// Whose move a topic is, readable at a glance on a tile and in a topic page's header, desktop and Helm
// Remote alike (design-system §3.31). An agent working on the topic is never "Quiet": the daemon's turn
// text names it ("Agent working · Helm akce témat", the Okena terminal it works in) and the shared
// ActivityIndicator runs beside it; when Okena could not be read the text says so ("Agent state
// unavailable") instead of claiming nobody works. Where a tile shows it is open as D36; production
// renders the default.
import { type ReactNode, createContext } from 'react'
import type { TopicTurn } from '../../shared-helm'
import { ActivityIndicator } from '../activity-indicator'

/** D36: the agent on its own line under the title (A) or in the title row, replacing the turn word (B). */
export type TopicAgentPlace = 'line' | 'head'
export const TopicAgentPlaceContext = createContext<TopicAgentPlace>('line')

/** The daemon's idle text when Okena could not be read for a topic that follows branches. */
export const AGENTS_UNKNOWN_TEXT = 'Agent state unavailable'

/** The tile/head shows the agent (or that agents are unknown) rather than the plain turn word. */
export function showsAgent(turn: TopicTurn, text: string): boolean {
	return turn === 'agent' || (turn === 'idle' && text === AGENTS_UNKNOWN_TEXT)
}

export function TopicAgentLabel({
	turn,
	text,
	working,
	glyph,
	className,
}: {
	turn: TopicTurn
	text: string
	/** An agent works right now (Okena lifecycle): the indicator runs instead of the turn glyph. */
	working: boolean
	/** The surface's own turn glyph for the not-working case. */
	glyph: ReactNode
	className: string
}) {
	const unknown = turn === 'idle' && text === AGENTS_UNKNOWN_TEXT
	return (
		<span className={className} data-turn={turn} data-agent={working ? 'working' : unknown ? 'unknown' : undefined}>
			{working ? <ActivityIndicator label="Agent working" className="topic-agent-indicator" /> : glyph}{' '}
			<span className="topic-agent-text">{text}</span>
		</span>
	)
}
