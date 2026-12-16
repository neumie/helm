// Where the Topics column offers "Brief me" (D45, open). Jakub 2026-12-16: „jak mam topics v sidebaru, tak tam
// chci mít možnost nějak kliknout a to ti pošle prompt ať mi vysvětlíš co vlastně v tom topicu aktuálně řešíme a co
// dál“. `tile`: an icon button on the tile, shown on hover and keyboard focus over its age; `page`: a quiet
// "Brief me" button in the topic page bar, before Close/Pause; `both` (default until the pick): the two together.
// The Proposals / D45 stories pass each value through `TopicsColumnProps.briefPlace`. Delete the losing values once picked.

export type TopicBriefPlace = 'tile' | 'page' | 'both'

export const DEFAULT_BRIEF_PLACE: TopicBriefPlace = 'both'

export const briefOnTile = (place: TopicBriefPlace): boolean => place !== 'page'
export const briefOnPage = (place: TopicBriefPlace): boolean => place !== 'tile'
