// How a topic page lays out what waits on Jakub and what is live (open as D37, design-system §3.31). Shared by the
// desktop page (Topics.tsx) and Helm Remote's (RemoteTopics.tsx); the recommended `column` ships as the default and
// the Proposals / D37 stories set the others. The phone has one column either way: `rail` reads as `column` there.
import { createContext } from 'react'

export type TopicPageLayout = 'column' | 'rail' | 'grouped'

export const TopicPageLayoutContext = createContext<TopicPageLayout>('column')
