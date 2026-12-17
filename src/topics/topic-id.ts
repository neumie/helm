// A topic's readable id and a question's number, as Helm shows them and as people type them (Jakub
// 2026-12-16: „jestli topicům nedát nějaký human readable ids, abych je rychle mohl hledat“; D46 picked
// `HELM·7` + `Q187`, §9 ruling 145). A topic's id is its area's code and its number within that code,
// both given once when the topic is created (migration 54 gave them to the older topics in creation order)
// and never changed: moving a topic to another area keeps its id. A question's id is its database number,
// unique across every topic. Import-free: the daemon, the CLI and the renderer share it.

/** The separator Helm prints between a topic id's code and number: `HELM·7`. */
export const TOPIC_ID_SEPARATOR = '·'

/** At most this many letters in an area code. */
export const AREA_CODE_MAX = 5

/** The code of a topic with no area (or no letters in it). */
export const NO_AREA_CODE = 'T'

/**
 * Pure: an area's code. Its letters, accents dropped, uppercase: the whole word up to five letters
 * (`JVS`, `HELM`, `PSYON`), else the first four (`Osobní` → `OSOB`). No letters → `T`. A bare `Q` would read
 * as a question number, so it becomes `QQ`.
 */
export function areaCode(area: string): string {
	const letters = area
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toUpperCase()
		.replace(/[^A-Z]/g, '')
	if (letters === '') return NO_AREA_CODE
	const code = letters.length <= AREA_CODE_MAX ? letters : letters.slice(0, 4)
	return code === 'Q' ? 'QQ' : code
}

/** `HELM·7`: a topic's readable id; '' when it has none (an older daemon sends no `code`/`seq`). */
export function topicIdLabel(topic: { code?: string; seq?: number }): string {
	return topic.code && topic.seq ? `${topic.code}${TOPIC_ID_SEPARATOR}${topic.seq}` : ''
}

/** `Q187`: a question's readable id (its number is unique across every topic). */
export function questionIdLabel(question: { id: number } | number): string {
	return `Q${typeof question === 'number' ? question : question.id}`
}

export interface TopicIdParts {
	code: string
	seq: number
}

/**
 * A topic id as typed: `HELM·7`, `helm7`, `helm-7`, `helm 7`, `HELM.7` → `{code: 'HELM', seq: 7}`; null when it is
 * not one. A `Q` code is never a topic's (areaCode), so `Q187` stays a question number.
 */
export function parseTopicIdLabel(text: string): TopicIdParts | null {
	const match = /^([a-z]{1,5})[\s·.\-_:/]*([1-9]\d{0,8})$/i.exec(text.trim())
	if (!match?.[1] || !match[2]) return null
	const code = match[1].toUpperCase()
	if (code === 'Q') return null
	return { code, seq: Number(match[2]) }
}

/** A question number as typed: `Q187`, `q187`, `#187`, `187` → 187; null when it is not one. */
export function parseQuestionIdLabel(text: string): number | null {
	const match = /^(?:q\s*|#\s*)?([1-9]\d{0,15})$/i.exec(text.trim())
	if (!match?.[1]) return null
	const id = Number(match[1])
	return Number.isSafeInteger(id) ? id : null
}

/**
 * Slugs that would read as an id (`helm7`, `jvs-12`, `q187`) or name a route (`find`, `remote`,
 * `embed-policy`): never a new topic's slug, so a typed id always means one thing.
 */
export function reservedTopicSlug(slug: string): boolean {
	return (
		slug === 'find' ||
		slug === 'remote' ||
		slug === 'embed-policy' ||
		parseTopicIdLabel(slug) !== null ||
		parseQuestionIdLabel(slug) !== null
	)
}

/** What a search compares a whole query with, separators and case aside: the readable id and the slug. */
export function topicRefs(topic: { code?: string; seq?: number; slug: string }): string[] {
	const id = topicIdLabel(topic)
	return id ? [id, topic.slug] : [topic.slug]
}
