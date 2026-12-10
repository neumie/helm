// How a topic's decisions and a tile's counts read, desktop and Helm Remote alike. Production uses the
// defaults; the Proposals / D40 and D41 stories wrap the real column in other values so Jakub can pick
// (docs/plans/design-system/spec.md § Open decisions). Delete the losing values once he has.
import { createContext, useContext } from 'react'

/**
 * A decision (or an answer in the history) with the question it settles:
 * `context-above`: the question dim on its own line, the decision under it in full colour (default);
 * `context-below`: the decision first, the question dim under it ("On: …");
 * `labeled`: two labelled rows, Question / Decision.
 */
export type TopicDecisionStyle = 'context-above' | 'context-below' | 'labeled'

/**
 * A tile's count line: `words` ("4 questions · 1 worktree · 1 PR", default); `actionable` (only what waits
 * on Jakub: "4 questions for you"); `glyph-words` (the old glyphs with a word: "? 4 questions · ⎇ 1 worktree").
 */
export type TopicTileMetaStyle = 'words' | 'actionable' | 'glyph-words'

export interface TopicPresentation {
	decision: TopicDecisionStyle
	tileMeta: TopicTileMetaStyle
}

export const DEFAULT_TOPIC_PRESENTATION: TopicPresentation = { decision: 'context-above', tileMeta: 'words' }

export const TopicPresentationContext = createContext<TopicPresentation>(DEFAULT_TOPIC_PRESENTATION)

export function useTopicPresentation(): TopicPresentation {
	return useContext(TopicPresentationContext)
}
