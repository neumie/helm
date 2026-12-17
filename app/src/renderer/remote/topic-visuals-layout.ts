// How the phone's topic page shows its visuals (D47, open). Jakub 2026-12-17: „chci abych tam viděl nějaký UI co
// dělá, nebo abych si tam mohl proklikat třeba storybook a tak.“ `grid` (default until the pick): a "Visuals"
// section after For you, images as a two-column thumbnail grid, live pages as link rows; a question's images as
// small thumbnails under its text. `strip`: the same section as one horizontal scroll-snap strip of thumbnails.
// Both open an image full screen (swipe or arrows, Close). The Proposals / D47 Phone stories pass each value
// through `RemoteTopicVisualsLayoutContext`. Delete the losing values once picked.
import { createContext } from 'react'

export type RemoteTopicVisualsLayout = 'grid' | 'strip'

export const DEFAULT_REMOTE_TOPIC_VISUALS_LAYOUT: RemoteTopicVisualsLayout = 'grid'

/** Set by the D47 stories around `RemoteWorkspace`; production renders the default. */
export const RemoteTopicVisualsLayoutContext = createContext<RemoteTopicVisualsLayout>(
	DEFAULT_REMOTE_TOPIC_VISUALS_LAYOUT,
)
