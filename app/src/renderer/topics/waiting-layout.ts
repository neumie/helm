// Where topics waiting on others sit in the Topics list (D43, open; desktop and Helm Remote alike). Jakub
// 2026-12-10: „Když ten topic čeká na někoho jinýho než na mě/agenta, tak by to mělo být nějak separé, protože s tím
// nemůžu nic moc dělat.“ `fold` (default) is a collapsed "N waiting on others · review, JVS" fold above "N paused";
// `section` is an always-open quiet "Waiting on others" section after the areas, one line per topic; `area` keeps
// each in its area, after a dim "Waiting on others" label at the area's end. The Proposals / D43 stories wrap the
// real list in the other values. Delete the losing values once picked.
import { createContext, useContext } from 'react'

export type TopicWaitingLayout = 'fold' | 'section' | 'area'

export const TopicWaitingLayoutContext = createContext<TopicWaitingLayout>('fold')

export function useTopicWaitingLayout(): TopicWaitingLayout {
	return useContext(TopicWaitingLayoutContext)
}
