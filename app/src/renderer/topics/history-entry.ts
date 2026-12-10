// Where a topic page offers its hidden history (D42, open; desktop and Helm Remote alike). The history is never
// shown on load (Jakub 2026-12-10: „to history může být celý úplně nějak schovaný, ale musím se k tomu mít možnost
// nějak dostat“); `bottom` (default) is a quiet "› History 12" row closing the page that unfolds it in place;
// `header` is a quiet "History 12" button beside the status actions that opens it at the end of the page and
// scrolls there. The Proposals / D42 stories wrap the real page in `header`. Delete the losing value once picked.
import { createContext, useContext } from 'react'

export type TopicHistoryEntry = 'bottom' | 'header'

export const TopicHistoryEntryContext = createContext<TopicHistoryEntry>('bottom')

export function useTopicHistoryEntry(): TopicHistoryEntry {
	return useContext(TopicHistoryEntryContext)
}
