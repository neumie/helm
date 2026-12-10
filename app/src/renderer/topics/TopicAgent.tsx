// Whose move a topic is, readable at a glance on a tile and in a topic page's header, desktop and Helm
// Remote alike (design-system §3.31, §9 ruling 133). A tile always says it in the same place, the right
// end of its title row, in one short word: `You`, `Agent`, `Others`, `Quiet`, `Unknown` (Okena could not
// be read), with the shared ActivityIndicator in place of the glyph while an agent works. The page header
// keeps the daemon's full words ("Agent working · Helm akce témat", the Okena terminal it works in).
import type { ReactNode } from 'react'
import type { TopicTurn } from '../../shared-helm'
import { ActivityIndicator } from '../activity-indicator'

/** The daemon's idle text when Okena could not be read for a topic that follows branches. */
export const AGENTS_UNKNOWN_TEXT = 'Agent state unavailable'

/** The tile's short word when Okena could not be read: agents are unknown, never "Quiet". */
export const AGENTS_UNKNOWN_WORD = 'Unknown'

export function agentsUnknown(turn: TopicTurn, text: string): boolean {
	return turn === 'idle' && text === AGENTS_UNKNOWN_TEXT
}

export function TopicAgentLabel({
	turn,
	text,
	title,
	working,
	glyph,
	className,
}: {
	turn: TopicTurn
	/** What the label says: a tile's short word or the page header's full turn text. */
	text: string
	/** The full turn text as a tooltip when `text` is the short word. */
	title?: string
	/** An agent works right now (Okena lifecycle): the indicator runs instead of the turn glyph. */
	working: boolean
	/** The surface's own turn glyph for the not-working case. */
	glyph: ReactNode
	className: string
}) {
	const unknown = agentsUnknown(turn, title ?? text)
	return (
		<span
			className={className}
			data-turn={turn}
			data-agent={working ? 'working' : unknown ? 'unknown' : undefined}
			title={title}
		>
			{working ? <ActivityIndicator label="Agent working" className="topic-agent-indicator" /> : glyph}{' '}
			<span className="topic-agent-text">{text}</span>
		</span>
	)
}
