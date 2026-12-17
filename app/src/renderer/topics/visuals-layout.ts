// Where a topic page shows its visuals (D47, open). Jakub 2026-12-17: „chci abych tam viděl nějaký UI co dělá,
// nebo abych si tam mohl proklikat třeba storybook a tak.“ `section` (default until the pick): a "Visuals" section
// after For you, the newest live page inline, images as a thumbnail grid, a question's visuals under its text.
// `stage`: one large stage under the header with a filmstrip of every shown visual; questions get chips that put
// theirs on the stage. `beside`: visuals beside the question they illustrate (two columns on a wide page), the
// topic's own as a compact list; a live page opens only expanded. The Proposals / D47 stories pass each value
// through `TopicsColumnProps.visualsLayout`. Delete the losing values once picked.

export type TopicVisualsLayout = 'section' | 'stage' | 'beside'

export const DEFAULT_TOPIC_VISUALS_LAYOUT: TopicVisualsLayout = 'section'
