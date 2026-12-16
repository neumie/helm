// Where the topic page offers Jakub's own field for what should happen (D44, open). Jakub 2026-12-16: „když tady
// mam topic, tak nevím kam mam psát rozhodnutí. já tam potřebuju něco kde budu moct psát co se má stát“.
// `head` (default until the pick): an always-visible field in the header, under the state and Next;
// `bottom`: a composer held at the bottom of the page while it scrolls;
// `next`: a quiet "Write what should happen" row beside Next that opens the field in place.
// The Proposals / D44 stories pass each value through `TopicsColumnProps.composerPlace`. Delete the losing values once picked.

export type TopicComposerPlace = 'head' | 'bottom' | 'next'
